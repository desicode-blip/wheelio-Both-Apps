"""Transactional Captain selection, job offers and first-valid-claim assignment."""

import logging
import re
from collections import Counter
from datetime import UTC, date, datetime, time, timedelta
from random import uniform
from time import monotonic, sleep

from firebase_admin import firestore
from google.api_core.exceptions import Aborted, DeadlineExceeded
from google.cloud.firestore_v1.base_query import FieldFilter

from availability import BLOCKED, IST, _covers, _legacy_area_fits, _nearby_captains, _works, area_choices
from locations import DomainError, bounded_text, document_hash, metres_between, valid_position, whole_number

_STAMP = firestore.SERVER_TIMESTAMP
_ACTIVE = ("onTheWay", "washing", "photosReady")


def document_id(value, label="reference"):
    value = bounded_text(value, 1, 100, label)
    if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise DomainError("invalid-argument", f"Invalid {label}.")
    return value


def query(db, collection, *filters):
    result = db.collection(collection)
    for field, comparison, value in filters:
        result = result.where(filter=FieldFilter(field, comparison, value))
    return result


def seconds(value):
    if isinstance(value, datetime):
        return value.timestamp()
    return value / 1000 if type(value) in (int, float) else 0


def as_timestamp(value):
    return datetime.fromtimestamp(value, UTC)


def window_bounds(day, window):
    start = datetime.combine(date.fromisoformat(day), time(), IST).timestamp()
    return (start + window["startHour"] * 3600, start + window["endHour"] * 3600)


def signal(db, tx):
    tx.set(db.document("availabilitySignals/current"), {"revision": firestore.Increment(1), "updatedAt": _STAMP}, merge=True)


def booking_event(tx, ref, kind, **details):
    tx.create(ref.collection("events").document(), {"type": kind, **details, "createdAt": _STAMP})


def slot_ref(db, society, day, hour, mode):
    prefix = "live:" if mode == "live" else ""
    hour = int(hour) if whole_number(hour) else hour
    key = document_hash(f"{prefix}{society}:{day}:{hour}")
    return db.document(f"slotCapacity/{key}")


def capacity_lock(db, tx, uid, order, window):
    hour = window["startHour"]
    hour = int(hour) if whole_number(hour) else hour
    key = document_hash(f"{uid}:{order['paymentMode']}:{order['day']}:{hour}")
    return db.document(f"captainCapacity/{key}").get(transaction=tx)


def touch_lock(tx, lock):
    if lock is not None:
        tx.set(lock.reference, {"revision": firestore.Increment(1)}, merge=True)


def can_take_jobs(captain):
    return captain.get("approved") and captain.get("workStatus") not in BLOCKED


def market_ready(captain):
    return can_take_jobs(captain) and captain.get("employment") != "payroll"


def _captain_fits(captain, order, config):
    if order.get("coveragePolicy") == "captainAreaV1":
        return _covers(captain, order.get("coverageLocation"))
    society_id = order.get("societyId")
    society = next((entry for entry in config.get("societies") or [] if entry.get("id") == society_id), {})
    return _legacy_area_fits(captain, society_id, {**society, "area": order.get("area")})


def _works_order(captain, order, now, *, whole=None):
    day = date.fromisoformat(order["day"])
    midnight = datetime.combine(day, time(), IST).timestamp()
    if whole is None:
        whole = order.get("coveragePolicy") == "captainAreaV1"
    return _works(captain, order, day, (now - midnight) / 60, whole)


def _overlap(first, second):
    return seconds(first.get("slotStart")) < seconds(second.get("slotEnd")) and seconds(first.get("slotEnd")) > seconds(second.get("slotStart"))


def _capacity_captain(order):
    uid = order.get("captainId")
    return order.get("capacityCaptainId") if uid is None else uid


def _capacity_conflict(other, order, uid):
    return (
        other.get("capacityReserved") and other.get("status") not in ("cancelled", "approved")
        and other.get("paymentMode") == order.get("paymentMode") and _capacity_captain(other) == uid
        and _overlap(other, order)
    )


def _job_limit_met(captain, count):
    limit = captain.get("jobLimit")
    return whole_number(limit) and limit > 0 and count >= limit


def _captain_summary(uid, captain):
    return {"id": uid, "name": (captain.get("name") or "Captain").split(" ")[0],
            "rating": captain.get("rating") or 0, "washes": captain.get("completedWashes") or 0}


def assignment_fields(uid, captain, assigned_by):
    return {
        "captainId": uid, "capacityCaptainId": uid, "captain": _captain_summary(uid, captain),
        "captainEmployment": "payroll" if captain.get("employment") == "payroll" else "marketplace",
        "status": "onTheWay", "assignedAt": _STAMP, "assignedBy": assigned_by, "updatedAt": _STAMP,
    }


def _payroll_pick(db, tx, order_id, order, now):
    if order.get("operatingModel") == "payroll" or order.get("autoAssign") is False:
        return None
    staff = query(db, "captains", ("employment", "==", "payroll")).limit(100).get(transaction=tx)
    leave = query(db, "payrollLeave", ("day", "==", order["day"])).limit(100).get(transaction=tx)
    same_day = query(db, "orders", ("day", "==", order["day"])).get(transaction=tx)
    away = {row.to_dict()["captainId"] for row in leave}
    jobs = [row.to_dict() for row in same_day if row.id != order_id and row.to_dict().get("status") != "cancelled"]
    load = Counter(job.get("captainId") for job in jobs)
    ongoing = Counter(job.get("captainId") for job in jobs if job.get("status") in _ACTIVE and _overlap(job, order))

    def qualifies(row):
        uid, captain = row.id, row.to_dict()
        if (
            not can_take_jobs(captain) or captain.get("deactivated") or captain.get("pausedAt")
            or uid in away or uid == order.get("customerId") or uid in (order.get("payrollExcluded") or [])
        ):
            return False
        covers = (order.get("coveragePolicy") == "captainAreaV1" and _covers(captain, order.get("coverageLocation"))) or (
            order.get("societyId") in (captain.get("societyIds") or [])
        )
        mode, booking_mode = captain.get("paymentMode"), order.get("paymentMode")
        cap = captain.get("windowCapacity")
        cap = cap if whole_number(cap) and cap > 0 else 6
        return (
            covers and (not mode or not booking_mode or mode == booking_mode)
            and not _job_limit_met(captain, load[uid]) and _works_order(captain, order, now, whole=False)
            and ongoing[uid] < cap
        )

    return min((row for row in staff if qualifies(row)),
               key=lambda row: (row.id != order.get("capacityCaptainId"), load[row.id]), default=None)


def _offer_query(db, order_id):
    return query(db, "jobOffers", ("orderId", "==", order_id))


def prepare_offers(db, tx, order_id, order, config, now, *, check_payroll=True):
    if check_payroll and _payroll_pick(db, tx, order_id, order, now) is not None:
        return lambda: None
    if order.get("coveragePolicy") == "captainAreaV1":
        candidates = _nearby_captains(db, order.get("coverageLocation"), tx)
    else:
        captains = query(db, "captains", ("approved", "==", True), ("online", "==", True),
                         ("societyIds", "array_contains", order["societyId"])).get(transaction=tx)
        candidates = [(row.id, row.to_dict()) for row in captains]
    offers = _offer_query(db, order_id).get(transaction=tx)
    prior = {row.to_dict()["captainId"]: row.to_dict() for row in offers}
    bookings = [(row.id, row.to_dict()) for row in query(db, "orders", ("day", "==", order["day"])).get(transaction=tx)]
    assigned = Counter(job["captainId"] for _, job in bookings if job.get("captainId") and job.get("status") != "cancelled")
    eligible = {}
    for uid, captain in candidates:
        if (
            market_ready(captain) and captain.get("online")
            and not _job_limit_met(captain, assigned[uid]) and uid != order.get("customerId")
            and uid not in (order.get("payrollExcluded") or []) and captain.get("paymentMode") == order.get("paymentMode")
            and _works_order(captain, order, now) and _captain_fits(captain, order, config)
            and not any(other_id != order_id and _capacity_conflict(job, order, uid) for other_id, job in bookings)
        ):
            eligible[uid] = captain
    ttl = config.get("offerTtlSeconds")
    expires = as_timestamp(now + (ttl if whole_number(ttl) and ttl >= 30 else 60))
    society = next((entry for entry in config.get("societies") or [] if entry.get("id") == order.get("societyId")), {})
    position = order.get("coverageLocation") or society.get("location")

    def write():
        for snapshot in offers:
            old = snapshot.to_dict()
            if old.get("status") == "pending" and old.get("captainId") not in eligible:
                tx.delete(snapshot.reference)
        for uid, captain in eligible.items():
            old = prior.get(uid)
            if old and (old.get("status") != "pending" or seconds(old.get("expiresAt")) > now):
                continue
            captain_position = captain.get("position")
            distance = metres_between(captain_position, position) if valid_position(captain_position) and valid_position(position) else None
            fields = ("societyId", "societyName", "area", "vehicleKind", "vehicleName", "washKind",
                      "captainPayPaise", "paymentMode", "slotStart", "slotEnd")
            offer = {key: order[key] for key in fields if key in order}
            for key in ("vehicleProfile", "careRoutine", "minuteWindows", "testBooking"):
                if order.get(key):
                    offer[key] = order[key]
            if order.get("planId"):
                offer.update({key: order[key] for key in ("planId", "planVisit", "planVisits") if key in order})
            if order.get("serviceLevel"):
                offer.update({key: order[key] for key in ("serviceLevel", "coverage") if key in order})
            offer.update({
                "orderId": order_id, "captainId": uid, "distanceMetres": distance, "status": "pending",
                "requestedWindows": order.get("requestedWindows") or [], "anyTime": order.get("anyTime") is True,
                "expiresAt": expires, "createdAt": as_timestamp(now),
            })
            tx.set(db.document(f"jobOffers/{document_hash(f'{order_id}:{uid}')}"), offer)

    return write


def read_capacity(db, tx, order_id, order, config, windows, now):
    """Read the same per-slot or per-Captain capacity used by the app."""
    slots = [slot_ref(db, order["societyId"], order["day"], window["startHour"], order["paymentMode"]).get(transaction=tx)
             for window in windows]
    if order.get("coveragePolicy") == "captainAreaV1":
        nearby = _nearby_captains(db, order.get("coverageLocation"), tx)
        day = date.fromisoformat(order["day"])
        midnight = datetime.combine(day, time(), IST).timestamp()
        jobs = query(db, "orders", ("day", "==", order["day"])).get(transaction=tx)
        orders = [row.to_dict() if row.id != order_id else {**row.to_dict(), "capacityReserved": False} for row in jobs]
        choices = area_choices(nearby, orders, order.get("paymentMode"), order.get("customerId"), windows, day, midnight, now)
        return slots, [uid is not None for uid in choices], choices
    approved = query(db, "captains", ("approved", "==", True), ("societyIds", "array_contains", order["societyId"])).get(transaction=tx)
    cap = config.get("capacityPerSlot")
    available = []
    for window, snapshot in zip(windows, slots, strict=True):
        selection = {**order, **window}
        count = sum(
            row.id != order.get("customerId") and market_ready(captain)
            and captain.get("paymentMode") == order.get("paymentMode") and _works_order(captain, selection, now)
            and _captain_fits(captain, selection, config)
            for row in approved if (captain := row.to_dict())
        )
        reserved = (snapshot.to_dict() or {}).get("reserved") or 0
        available.append(reserved < (min(count, cap) if whole_number(cap) else count))
    return slots, available, [None] * len(windows)


def _advance_window(db, ref, now):
    @firestore.transactional
    def advance(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("status") != "searching" or seconds(order.get("slotEnd")) > now:
            return
        windows = [window for window in order.get("requestedWindows") or [] if window_bounds(order["day"], window)[1] > now]
        if not windows:
            return
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        slots, eligible, captains = read_capacity(db, tx, ref.id, order, config, windows, now)
        index = next((i for i, fits in enumerate(eligible) if fits), None)
        if index is None:
            return
        window, slot, uid = windows[index], slots[index], captains[index]
        old = db.document(f"slotCapacity/{order['slotKey']}").get(transaction=tx)
        offers = _offer_query(db, ref.id).get(transaction=tx)
        lock = capacity_lock(db, tx, uid, order, window) if uid else None
        touch_lock(tx, lock)
        start, end = window_bounds(order["day"], window)
        assignment = {"capacityCaptainId": uid} if uid else {}
        tx.update(ref, {**assignment, **window, "slotKey": slot.id, "slotStart": as_timestamp(start),
                        "slotEnd": as_timestamp(end), "updatedAt": _STAMP})
        if order.get("capacityReserved"):
            tx.set(old.reference, {"reserved": max(0, (old.to_dict() or {}).get("reserved", 1) - 1)}, merge=True)
        tx.set(slot.reference, {"reserved": (slot.to_dict() or {}).get("reserved", 0) + 1}, merge=True)
        for offer in offers:
            tx.delete(offer.reference)
        booking_event(tx, ref, "windowUpdated")

    advance(db.transaction())


def dispatch(db, order_id, now):
    ref = db.document(f"orders/{document_id(order_id)}")
    _advance_window(db, ref, now)

    @firestore.transactional
    def select(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        if order.get("status") != "searching" or order.get("paymentStatus") != "captured" or seconds(order.get("slotEnd")) <= now:
            return None
        pick = _payroll_pick(db, tx, order_id, order, now) if not order.get("captainId") else None
        if pick is None:
            prepare_offers(db, tx, order_id, order, config, now, check_payroll=bool(order.get("captainId")))()
            return None
        offers = _offer_query(db, order_id).get(transaction=tx)
        captain = pick.to_dict()
        tx.update(ref, assignment_fields(pick.id, captain, "auto"))
        tx.update(pick.reference, {"activeJobCount": (captain.get("activeJobCount") or 0) + 1, "updatedAt": _STAMP})
        for offer in offers:
            if offer.to_dict().get("status") == "pending":
                tx.update(offer.reference, {"status": "withdrawn", "closedReason": "assigned", "updatedAt": _STAMP})
        booking_event(tx, ref, "captainAssigned", captainId=pick.id, status="onTheWay", by="payrollAuto")
        return pick.id

    uid = select(db.transaction())
    if uid:
        try:
            _assign_series(db, ref, uid)
        except Exception as error:
            logging.error("Plan series assignment failed", extra={"code": type(error).__name__})


def _assign_series(db, ref, uid):
    order = ref.get().to_dict() or {}
    plan_id = order.get("planId")
    if not plan_id or (order.get("planVisits") or 0) <= 1:
        return
    last = (date.fromisoformat(order["day"]) + timedelta(days=31)).isoformat()
    siblings = query(db, "orders", ("planId", "==", plan_id)).limit(300).get()
    upcoming = sorted((row for row in siblings if order["day"] < row.to_dict().get("day", "") <= last),
                      key=lambda row: row.to_dict()["day"])

    @firestore.transactional
    def assign(tx, sibling_ref):
        visit = sibling_ref.get(transaction=tx).to_dict() or {}
        scheduled = visit.get("status") == "scheduled"
        if visit.get("paymentStatus") != "captured" or visit.get("arrivedAt") or (
            not scheduled and visit.get("status") not in ("searching", "onTheWay")
        ):
            return
        next_ref = db.document(f"captains/{uid}")
        captain = next_ref.get(transaction=tx).to_dict() or {}
        leave = db.document(f"payrollLeave/{uid}_{visit['day']}").get(transaction=tx)
        previous = visit.get("captainId")
        previous = db.document(f"captains/{previous}").get(transaction=tx) if previous and previous != uid else None
        offers = _offer_query(db, sibling_ref.id).get(transaction=tx)
        if not captain.get("approved") or captain.get("employment") != "payroll" or captain.get("pausedAt") or captain.get("deactivated") or captain.get("workStatus") == "blocked" or leave.exists:
            return
        if previous is not None and previous.exists:
            count = previous.to_dict().get("activeJobCount", 1)
            tx.update(previous.reference, {"activeJobCount": max(0, count - 1), "updatedAt": _STAMP})
        if visit.get("captainId") != uid:
            fields = assignment_fields(uid, captain, "auto")
            if scheduled:
                fields["status"] = "scheduled"
            tx.update(sibling_ref, fields)
            tx.update(next_ref, {"activeJobCount": captain.get("activeJobCount", 0) + 1, "updatedAt": _STAMP})
        tx.update(sibling_ref, {"plannedHour": None, "plannedMinute": None, "planSeq": None, "plannedBy": "auto", "updatedAt": _STAMP})
        for offer in offers:
            if offer.to_dict().get("status") == "pending":
                tx.update(offer.reference, {"status": "withdrawn", "closedReason": "assigned", "updatedAt": _STAMP})
        booking_event(tx, sibling_ref, "captainAssigned", captainId=uid, by="auto")

    for row in upcoming:
        try:
            assign(db.transaction(), row.reference)
        except Exception as error:
            logging.error("Plan visit assignment failed", extra={"code": type(error).__name__})


def refresh_captain_offers(db, uid, now):
    captain = db.document(f"captains/{uid}").get().to_dict() or {}
    pending = query(db, "jobOffers", ("captainId", "==", uid), ("status", "==", "pending")).stream()
    orders = dict.fromkeys(row.to_dict()["orderId"] for row in pending)
    if can_take_jobs(captain) and captain.get("online"):
        searching = query(db, "orders", ("status", "==", "searching")).select(("coveragePolicy", "coverageLocation", "societyId"))
        for row in searching.stream():
            order = row.to_dict()
            fits = _covers(captain, order.get("coverageLocation")) if order.get("coveragePolicy") == "captainAreaV1" else (
                order.get("societyId") in (captain.get("societyIds") or [])
            )
            if fits:
                orders[row.id] = None
    for order_id in orders:
        dispatch(db, order_id, now)


def claim_job(db, uid, data, now):
    order_id = document_id(data.get("orderId"))
    ref = db.document(f"orders/{order_id}")
    started = monotonic()

    @firestore.transactional
    def claim(tx):
        current_time = now + monotonic() - started
        order = ref.get(transaction=tx).to_dict() or {}
        snapshot = db.document(f"captains/{uid}").get(transaction=tx)
        captain = snapshot.to_dict() or {}
        offer = db.document(f"jobOffers/{document_hash(f'{order_id}:{uid}')}").get(transaction=tx).to_dict() or {}
        offers = _offer_query(db, order_id).get(transaction=tx)
        if order.get("captainId") == uid and order.get("status") in _ACTIVE:
            return
        area = order.get("coveragePolicy") == "captainAreaV1"
        covers = _covers(captain, order.get("coverageLocation")) if area else order.get("societyId") in (captain.get("societyIds") or [])
        if not market_ready(captain) or not captain.get("online") or not covers or captain.get("paymentMode") != order.get("paymentMode"):
            raise DomainError("permission-denied", "You are not available for this booking.")
        if order.get("customerId") == uid or order.get("status") != "searching" or order.get("paymentStatus") != "captured":
            raise DomainError("failed-precondition", "This job is no longer available.")
        if seconds(order.get("slotEnd")) <= current_time or not _works_order(captain, order, current_time) or seconds(offer.get("slotStart")) != seconds(order.get("slotStart")):
            raise DomainError("failed-precondition", "This time window is no longer available.")
        active = query(db, "orders", ("captainId", "==", uid), ("status", "in", _ACTIVE)).get(transaction=tx)
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        if not _captain_fits(captain, order, config):
            raise DomainError("failed-precondition", "This job is outside your saved area preference.")
        if whole_number(captain.get("jobLimit")) and captain["jobLimit"] > 0:
            today = query(db, "orders", ("captainId", "==", uid), ("day", "==", order["day"])).get(transaction=tx)
            if _job_limit_met(captain, sum(row.to_dict().get("status") != "cancelled" for row in today)):
                raise DomainError("failed-precondition", "Your configured daily job limit is reached.")
        if any(_overlap(row.to_dict(), order) for row in active):
            raise DomainError("failed-precondition", "You already have a job in this time window.")
        if offer.get("status") != "pending" or seconds(offer.get("expiresAt")) <= current_time:
            raise DomainError("deadline-exceeded", "This offer expired.")
        lock = None
        if area:
            lock = capacity_lock(db, tx, uid, order, order)
            bookings = query(db, "orders", ("day", "==", order["day"])).get(transaction=tx)
            if any(row.id != order_id and _capacity_conflict(row.to_dict(), order, uid) for row in bookings):
                raise DomainError("failed-precondition", "Your capacity in this time window is already reserved.")
        touch_lock(tx, lock)
        fields = {"capacityCaptainId": uid} if area else {}
        tx.update(ref, {**fields, "captainId": uid, "captain": _captain_summary(uid, captain),
                        "status": "onTheWay", "assignedAt": _STAMP, "updatedAt": _STAMP})
        tx.update(snapshot.reference, {"activeJobCount": (captain.get("activeJobCount") or 0) + 1, "lastSeenAt": _STAMP, "updatedAt": _STAMP})
        for offer_row in offers:
            status = "accepted" if offer_row.to_dict().get("captainId") == uid else "withdrawn"
            tx.update(offer_row.reference, {"status": status, "closedReason": "assigned", "updatedAt": _STAMP})
        booking_event(tx, ref, "captainAssigned", captainId=uid, status="onTheWay")

    # A read-lock upgrade can abort both simultaneous attempts. Start a new
    # transaction after a short randomized delay and recheck the updated offer.
    for attempt in range(3):
        try:
            claim(db.transaction(max_attempts=2))
            return {"orderId": order_id, "status": "onTheWay"}
        except (Aborted, DeadlineExceeded):
            pass
        except ValueError as error:
            if not isinstance(error.__cause__, Aborted):
                raise
        if attempt < 2:
            sleep(uniform(0.1, 0.35) * (attempt + 1))
    raise DomainError("aborted", "This job is being updated. Try accepting again.")


def reject_job(db, uid, data):
    order_id = document_id(data.get("orderId"))
    ref = db.document(f"jobOffers/{document_hash(f'{order_id}:{uid}')}")

    @firestore.transactional
    def reject(tx):
        offer = ref.get(transaction=tx).to_dict() or {}
        if offer.get("captainId") != uid:
            raise DomainError("permission-denied", "This offer is not yours.")
        if offer.get("status") == "pending":
            tx.update(ref, {"status": "rejected", "updatedAt": _STAMP})

    reject(db.transaction())
    return {"ok": True}
