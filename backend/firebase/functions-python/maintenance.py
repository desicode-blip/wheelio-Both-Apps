"""Scheduled reconciliation, dispatch and lifecycle recovery."""

import logging

from firebase_admin import firestore

import payroll
from account_lifecycle import resume_pending_deletions
from cancellation import cancel_booking
from dispatch import (
    _payroll_pick, as_timestamp, assignment_fields, booking_event, can_take_jobs, capacity_lock, dispatch,
    prepare_offers, query, read_capacity, seconds, touch_lock, window_bounds,
)
from locations import DomainError
from payment_capture import capture_payment
from photo_workflows import cleanup_identity_checks
from razorpay import payment_provider
from refunds import process_refund
from wash import approve_wash, check_booking_deadline

_STAMP = firestore.SERVER_TIMESTAMP
_DELETE = firestore.DELETE_FIELD


def reconcile_payment(db, providers, ref, now):
    order = ref.get().to_dict() or {}
    order_id = order.get("razorpayOrderId")
    mode, merchant = order.get("paymentMode"), order.get("paymentMerchant")
    if order_id and order.get("paymentStatus") != "captured":
        for payment in payment_provider(providers, mode, merchant).order_payments(order_id):
            if payment.get("status") == "captured":
                capture_payment(db, payment, mode, merchant, now)

    @firestore.transactional
    def schedule(tx):
        current = ref.get(transaction=tx).to_dict()
        if current is None or current.get("razorpayOrderId") != order_id:
            return
        if current.get("paymentStatus") == "captured" or now - seconds(current.get("createdAt")) > 2 * 86400:
            if "nextPaymentCheckAt" in current:
                tx.update(ref, {"nextPaymentCheckAt": _DELETE})
        elif order_id:
            tx.update(ref, {"nextPaymentCheckAt": as_timestamp(now + 300)})

    schedule(db.transaction())


def activate_plan_visit(db, ref, now):
    @firestore.transactional
    def activate(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("status") != "scheduled" or order.get("paymentStatus") != "captured":
            return "skip"
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        requested = order.get("requestedWindows")
        if requested is None:
            requested = [{"startHour": order["startHour"], "endHour": order["endHour"]}]
        windows = [window for window in requested if window_bounds(order["day"], window)[1] > now]
        if not windows:
            return "expired"
        start, end = window_bounds(order["day"], windows[0])
        if start - now > 36 * 3600 or config.get("bookingsEnabled") is not True:
            return "wait"
        timing = {**windows[0], "slotStart": as_timestamp(start), "slotEnd": as_timestamp(end)}
        previous_id = order.get("captainId")
        previous = db.document(f"captains/{previous_id}").get(transaction=tx) if previous_id else None
        previous_data = (previous.to_dict() or {}) if previous else {}
        leave = db.document(f"payrollLeave/{previous_id}_{order['day']}").get(transaction=tx) if previous_id else None
        activation = {"slotKey": None, "capacityReserved": False, "bookedAt": as_timestamp(now), "updatedAt": _STAMP}
        if (previous_data.get("employment") == "payroll" and can_take_jobs(previous_data)
                and not previous_data.get("pausedAt") and not previous_data.get("deactivated") and not leave.exists):
            tx.update(ref, {**timing, **activation, "status": "onTheWay"})
            booking_event(tx, ref, "planVisitActivated", status="onTheWay", captainId=previous_id)
            return "assigned"
        excluded = [*(order.get("payrollExcluded") or []), *([previous_id] if previous_id else [])]
        fresh = {**order, **timing, "status": "searching", "captainId": None, "payrollExcluded": excluded}
        pick = _payroll_pick(db, tx, ref.id, fresh, now)
        if pick:
            captain = pick.to_dict()
            if previous_data:
                tx.update(previous.reference, {"activeJobCount": max(0, (previous_data.get("activeJobCount") or 1) - 1), "updatedAt": _STAMP})
            tx.update(ref, {**timing, **activation, **assignment_fields(pick.id, captain, "auto")})
            tx.update(pick.reference, {"activeJobCount": (captain.get("activeJobCount") or 0) + 1, "updatedAt": _STAMP})
            booking_event(tx, ref, "planVisitActivated", status="onTheWay", captainId=pick.id)
            return "assigned"
        slots, available, choices = read_capacity(db, tx, ref.id, order, config, windows, now)
        index = next((index for index, free in enumerate(available) if free), None)
        if index is None:
            return "wait"
        window, slot, choice = windows[index], slots[index], choices[index]
        start, end = window_bounds(order["day"], window)
        selected = {**window, "slotKey": slot.id, "slotStart": as_timestamp(start), "slotEnd": as_timestamp(end)}
        lock = capacity_lock(db, tx, choice, order, window) if choice else None
        offers = prepare_offers(db, tx, ref.id, {**order, **selected, "captainId": None}, config, now)
        touch_lock(tx, lock)
        if previous_data:
            tx.update(previous.reference, {"activeJobCount": max(0, (previous_data.get("activeJobCount") or 1) - 1), "updatedAt": _STAMP})
        cleared = {"captainId": None, "captain": None, "captainEmployment": _DELETE} if previous_id else {}
        tx.update(ref, {
            **cleared, **selected, **({"capacityCaptainId": choice} if choice else {}),
            "status": "searching", "capacityReserved": True, "bookedAt": as_timestamp(now), "updatedAt": _STAMP,
        })
        tx.set(slot.reference, {"reserved": ((slot.to_dict() or {}).get("reserved") or 0) + 1}, merge=True)
        booking_event(tx, ref, "planVisitActivated", status="searching")
        offers()
        return "searching"

    outcome = activate(db.transaction())
    if outcome == "expired":
        order = ref.get().to_dict() or {}
        if order.get("status") == "scheduled":
            cancel_booking(db, order["customerId"], {"orderId": ref.id}, now, expired=True)
            return "refunded"
    return outcome


def _attempt(message, handler):
    try:
        handler()
    except Exception as error:
        logging.error("%s (%s)", message, type(error).__name__)


def maintain_bookings(db, evidence, providers, now):
    _attempt("Account cleanup needs a retry", lambda: resume_pending_deletions(db, evidence, now))
    _attempt("Private identity cleanup needs a retry", lambda: cleanup_identity_checks(db, evidence, now))
    for name in ("orders", "walletTopups"):
        due = query(db, name, ("nextPaymentCheckAt", "<=", as_timestamp(now))).order_by("nextPaymentCheckAt").limit(20).get()
        for row in due:
            _attempt("Scheduled payment reconciliation needs a retry", lambda: reconcile_payment(db, providers, row.reference, now))
    planned = query(db, "orders", ("status", "==", "scheduled"), ("day", "in", payroll.days_around(now, 6, 2))).limit(200).get()
    for row in planned:
        _attempt("Plan visit activation needs a retry", lambda: activate_plan_visit(db, row.reference, now))
    for row in query(db, "orders", ("status", "==", "searching")).limit(200).get():
        _attempt("Scheduled dispatch needs a retry", lambda: dispatch(db, row.id, now))
    for row in query(db, "refunds", ("status", "in", ["queued", "retry", "processing", "submitted"])).limit(50).get():
        _attempt("Scheduled refund needs a retry", lambda: process_refund(db, providers, row.id, now))
    for row in query(db, "orders", ("status", "==", "pendingPayment")).limit(200).get():
        order = row.to_dict()
        expiry = seconds(order.get("paymentExpiresAt"))
        if expiry and expiry < now:
            _attempt("Expired checkout cleanup needs a retry",
                     lambda: cancel_booking(db, order["customerId"], {"orderId": row.id}, now, payment_expired=True))
    stalled = query(db, "orders", ("status", "in", ["searching", "onTheWay"]), ("day", "in", payroll.days_around(now, 6, 0))).limit(200).get()
    for row in stalled:
        order = row.to_dict()
        deadline = (order.get("lastSlotEnd") or order.get("slotEnd")) if order.get("status") == "searching" else order.get("slotEnd")
        if deadline and seconds(deadline) < now:
            try:
                check_booking_deadline(db, row.id, now)
            except DomainError:
                continue
    _attempt("Payroll sweep needs a retry", lambda: payroll.sweep_jobs(db, now))
    for row in query(db, "orders", ("status", "==", "photosReady")).limit(200).get():
        deadline = seconds(row.to_dict().get("autoApproveAt"))
        if deadline and deadline <= now:
            try:
                approve_wash(db, None, {"orderId": row.id}, now, automatic=True)
            except DomainError:
                continue
