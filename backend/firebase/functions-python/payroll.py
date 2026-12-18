"""Payroll operating settings, customer plans, billing and job planning."""

import calendar
import logging
import re
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta
from uuid import uuid4

from firebase_admin import firestore
from google.api_core.exceptions import AlreadyExists

from account_lifecycle import batch_update
from availability import IST, _covers
from credits import money
from dispatch import as_timestamp, assignment_fields, booking_event, dispatch, query, seconds, window_bounds
from locations import DomainError, bounded_text, finite_number, metres_between, operations_config, valid_position, whole_number
from reviewer import millis

_STAMP, _DELETE = firestore.SERVER_TIMESTAMP, firestore.DELETE_FIELD
_MODELS = ("marketplace", "payroll")
_FEATURE_NAMES = ("customerSelfSignup", "inAppPayment", "openJobOffers", "adminCustomers", "monthlyUpiBilling", "dayPlanner", "missedJobSweep")
MODEL_FEATURES = {model: {key: (index < 3) == (model == "marketplace") for index, key in enumerate(_FEATURE_NAMES)} for model in _MODELS}
DEFAULT_REMINDER = "Hi {name}, your WashKrew car care for {month} is ₹{amount}. Please pay to UPI {upi}: {link}. Thank you!"
_APP_PLANNER = ("scheduled", "searching", "onTheWay", "washing", "photosReady", "approved", "disputed", "cancelled")


def captain_features(model):
    payroll = model == "payroll"
    return {"jobOffers": not payroll, "perJobEarnings": not payroll, "latePenalties": False,
            "plannedJobs": payroll, "cantDoButton": payroll, "customerWhatsAppPhotos": payroll}


def normal_phone(value):
    digits = re.sub(r"[^0-9]", "", str(value if value is not None else ""))
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    if not re.fullmatch(r"[6-9][0-9]{9}", digits):
        raise DomainError("invalid-argument", "Enter a 10-digit Indian mobile number.")
    return "+91" + digits


def _text(value, maximum, label):
    return bounded_text(value if value is not None else "", 0, maximum, label)


def doc_id(value, label="reference"):
    value = bounded_text(value, 1, 120, label)
    if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise DomainError("invalid-argument", f"Invalid {label}.")
    return value


def _day(value):
    try:
        if isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
            date.fromisoformat(value)
            return value
    except ValueError:
        pass
    raise DomainError("invalid-argument", "Choose a date.")


def _month(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", value) or value.startswith("0000"):
        raise DomainError("invalid-argument", "Choose a month.")
    return value


def ist_day(now):
    return datetime.fromtimestamp(now, IST).date().isoformat()


def add_days(day, count):
    return (date.fromisoformat(day) + timedelta(days=count)).isoformat()


def days_around(now, back, ahead):
    today = ist_day(now)
    return [add_days(today, delta) for delta in range(-back, ahead + 1)]


def plate_key(plate):
    return re.sub(r"[^A-Za-z0-9]", "", plate).upper()


def _settings(db):
    return db.document("privateConfig/payroll").get().to_dict() or {}


def _require_payroll(db):
    config = operations_config(db)
    if config.get("operatingModel") != "payroll":
        raise DomainError("failed-precondition", "Switch the operating model to Payroll first.")
    return config


def _plain(record):
    return {key: millis(value) if isinstance(value, datetime) else value for key, value in record.items()}


def set_operating_model(db, reviewer, data, now):
    model = data.get("model")
    note = _text(data.get("note"), 500, "the change note")
    if model not in _MODELS:
        raise DomainError("invalid-argument", "Choose Payroll or Marketplace.")
    ref = db.document("config/operations")

    @firestore.transactional
    def switch(tx):
        previous = (ref.get(transaction=tx).to_dict() or {}).get("operatingModel") or "marketplace"
        if previous == model:
            return
        tx.set(ref, {"operatingModel": model, "features": MODEL_FEATURES[model], "operatingModelChangedAt": _STAMP}, merge=True)
        tx.create(db.collection("operatingModelChanges").document(), {"from": previous, "to": model, "note": note, "reviewer": reviewer, "createdAt": _STAMP})

    switch(db.transaction())
    return {"model": model, "features": MODEL_FEATURES[model]}


def get_overview(db):
    config, settings = operations_config(db), _settings(db)
    model = config.get("operatingModel") or "marketplace"
    staff = query(db, "captains", ("approved", "==", True)).limit(200).get()
    return {"model": model, "features": MODEL_FEATURES.get(model), "settings": {
        "upiId": settings.get("upiId") or "", "payeeName": settings.get("payeeName") or "WashKrew", "billingDay": settings.get("billingDay") or 1,
        "reminderTemplate": settings.get("reminderTemplate") or DEFAULT_REMINDER, "alertEmails": settings.get("alertEmails") or [],
        "alertWhatsApp": settings.get("alertWhatsApp") or [], "workdayEndHour": config.get("workdayEndHour") or 23,
    }, "societies": [{"id": entry["id"], "name": entry["name"], "area": entry.get("area") or "", "city": entry.get("city") or "Hyderabad",
                      "state": entry.get("state") or "", "workdayEndHour": entry.get("workdayEndHour")} for entry in config.get("societies") or []],
        "captains": [{"id": row.id, "name": item.get("name") or "Captain", "employment": item.get("employment") or "marketplace"}
                     for row in staff if (item := row.to_dict())]}


def save_settings(db, reviewer, data, now):
    upi = bounded_text(data.get("upiId"), 3, 100, "the UPI ID")
    if not re.fullmatch(r"[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9.-]{1,64}", upi):
        raise DomainError("invalid-argument", "Enter a UPI ID like name@bank.")
    name = bounded_text(data.get("payeeName"), 2, 80, "the payee name")
    day, end = data.get("billingDay"), data.get("workdayEndHour")
    if not whole_number(day) or not 1 <= day <= 28:
        raise DomainError("invalid-argument", "Choose a billing day from 1 to 28.")
    reminder = bounded_text(data.get("reminderTemplate", DEFAULT_REMINDER), 10, 600, "the reminder message")
    if not whole_number(end) or not 12 <= end <= 24:
        raise DomainError("invalid-argument", "Choose a workday end from 12 noon to midnight.")
    values = data.get("alertEmails")
    emails = [str(value).strip().lower() for value in values if str(value).strip()] if isinstance(values, list) else []
    if len(emails) > 5 or any(not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", address) for address in emails):
        raise DomainError("invalid-argument", "Check the alert email addresses.")
    values = data.get("alertWhatsApp")
    whatsapp = [normal_phone(value) for value in values if value] if isinstance(values, list) else []
    if len(whatsapp) > 5:
        raise DomainError("invalid-argument", "Add at most 5 WhatsApp numbers.")
    batch = db.batch()
    batch.set(db.document("privateConfig/payroll"), {"upiId": upi, "payeeName": name, "billingDay": day, "reminderTemplate": reminder,
              "alertEmails": emails, "alertWhatsApp": whatsapp, "updatedBy": reviewer["email"], "updatedAt": _STAMP}, merge=True)
    batch.set(db.document("config/operations"), {"workdayEndHour": end}, merge=True)
    batch.commit()
    return {"ok": True}


def set_captain_employment(db, reviewer, data, now):
    uid, employment = doc_id(data.get("captainId"), "Captain"), data.get("employment")
    if employment not in _MODELS:
        raise DomainError("invalid-argument", "Choose Payroll or Marketplace.")
    ref = db.document(f"captains/{uid}")

    @firestore.transactional
    def switch(tx):
        captain = ref.get(transaction=tx).to_dict() or {}
        if not captain.get("approved"):
            raise DomainError("failed-precondition", "Approve this Captain before choosing payroll.")
        tx.update(ref, {"employment": employment, "features": captain_features(employment), "employmentChangedAt": _STAMP,
                        "employmentChangedBy": reviewer["email"], "updatedAt": _STAMP})

    switch(db.transaction())
    jobs = query(db, "orders", ("captainId", "==", uid)).limit(300).get()
    updated = 0
    for job in jobs:
        order = job.to_dict()
        if order.get("operatingModel") == "payroll" or order.get("status") not in ("onTheWay", "washing") or order.get("captainEmployment") == employment:
            continue

        @firestore.transactional
        def update(tx):
            fresh = job.reference.get(transaction=tx).to_dict() or {}
            current = ref.get(transaction=tx).to_dict() or {}
            if fresh.get("captainId") != uid or fresh.get("operatingModel") == "payroll" or fresh.get("status") not in ("onTheWay", "washing") or current.get("employment") != employment:
                return 0
            tx.update(job.reference, {"captainEmployment": employment, "updatedAt": _STAMP})
            return 1

        updated += update(db.transaction())
    return {"employment": employment, "features": captain_features(employment), "openJobsUpdated": updated}


def list_customers(db, data):
    status = data.get("status")
    filters = (("status", "==", status),) if status in ("active", "paused", "stopped") else ()
    rows = query(db, "payrollCustomers", *filters).limit(500).get()
    return {"customers": sorted(({"id": row.id, **_plain(row.to_dict())} for row in rows), key=lambda item: item["name"].casefold())}


def list_bills(db, data):
    _require_payroll(db)
    month = _month(data.get("month"))
    year, month_number = map(int, month.split("-"))
    end = f"{month}-{calendar.monthrange(year, month_number)[1]:02}"
    settings = _settings(db)
    active = query(db, "payrollCustomers", ("status", "==", "active")).limit(500).get()
    rows = query(db, "payrollBills", ("month", "==", month)).limit(1000)
    existing = {row.id for row in rows.get()}
    for row in active:
        customer = row.to_dict()
        identifier = f"{row.id}_{month}"
        if customer.get("startDate", "") > end or identifier in existing or (one_time(customer) and not customer.get("startDate", "").startswith(month)):
            continue
        try:
            db.document(f"payrollBills/{identifier}").create({
                "customerId": row.id, "month": month, "amountPaise": customer["monthlyPricePaise"], "paidPaise": 0, "status": "due",
                "dueOn": f"{month}-{int(settings.get('billingDay') or 1):02}", "payments": [], "reminders": [], "createdAt": _STAMP, "updatedAt": _STAMP,
            })
        except AlreadyExists:
            continue
    customers = {row.id: row.to_dict() for row in db.collection("payrollCustomers").limit(500).get()}
    pending = Counter()
    for row in query(db, "payrollBills", ("status", "in", ("due", "partial"))).limit(1000).get():
        bill = row.to_dict()
        if bill["month"] < month:
            pending[bill["customerId"]] += bill["amountPaise"] - bill["paidPaise"]
    bills = []
    for row in rows.get():
        bill = row.to_dict()
        customer = customers.get(bill["customerId"], {})
        reminders = bill.get("reminders") or []
        bills.append({
            "id": row.id, "customerId": bill["customerId"], "name": customer.get("name") or "—",
            "phone": customer.get("phone") or "", "societyName": customer.get("societyName") or "",
            "flat": " ".join(filter(None, (customer.get("tower"), customer.get("flat")))), "month": month,
            **{key: bill.get(key) for key in ("amountPaise", "paidPaise", "status", "dueOn")},
            "earlierDuePaise": pending[bill["customerId"]], "lastRemindedAt": millis(reminders[-1].get("at")) if reminders else None,
            "payments": [{**payment, "at": millis(payment.get("at"))} for payment in bill.get("payments") or []],
        })
    return {"month": month, "upiId": settings.get("upiId") or "", "payeeName": settings.get("payeeName") or "WashKrew",
            "reminderTemplate": settings.get("reminderTemplate") or DEFAULT_REMINDER, "bills": sorted(bills, key=lambda item: item["name"].casefold())}


def record_payment(db, reviewer, data, now):
    bill_id, amount = doc_id(data.get("billId"), "bill"), data.get("amountPaise")
    if not money(amount) or amount < 100:
        raise DomainError("invalid-argument", "Enter the amount received.")
    try:
        paid_on = _day(data.get("paidOn"))
    except DomainError:
        raise DomainError("invalid-argument", "Choose the payment date.") from None
    upi = _text(data.get("upiRef"), 40, "the UPI reference")
    ref = db.document(f"payrollBills/{bill_id}")
    duplicate = db.document("payrollPaymentRefs/" + re.sub(r"[^A-Za-z0-9_-]", "_", upi)) if upi else None

    @firestore.transactional
    def record(tx):
        bill = ref.get(transaction=tx).to_dict() or {}
        if not bill:
            raise DomainError("not-found", "This bill no longer exists.")
        payments = bill.get("payments") or []
        if duplicate and (duplicate.get(transaction=tx).exists or any(payment.get("upiRef") == upi for payment in payments)):
            raise DomainError("already-exists", "This UPI reference is already recorded.")
        owed = bill["amountPaise"] - bill["paidPaise"]
        if owed <= 0:
            raise DomainError("failed-precondition", "This bill is already fully paid.")
        if amount > owed:
            raise DomainError("invalid-argument", f"This is more than what is due (₹{owed / 100:g}). Enter at most that amount.")
        if duplicate:
            tx.create(duplicate, {"billId": bill_id, "amountPaise": amount, "recordedBy": reviewer["email"], "createdAt": _STAMP})
        paid = bill["paidPaise"] + amount
        status = "paid" if paid >= bill["amountPaise"] else "partial"
        tx.update(ref, {"paidPaise": paid, "status": status, "payments": [*payments, {
            "amountPaise": amount, "paidOn": paid_on, "upiRef": upi, "recordedBy": reviewer["email"], "at": as_timestamp(now),
        }], "updatedAt": _STAMP})
        return {"status": status, "paidPaise": paid}

    return record(db.transaction())


def mark_reminder(db, reviewer, data, now):
    ref = db.document(f"payrollBills/{doc_id(data.get('billId'), 'bill')}")

    @firestore.transactional
    def mark(tx):
        bill = ref.get(transaction=tx).to_dict()
        if bill is None:
            raise DomainError("not-found", "This bill no longer exists.")
        tx.update(ref, {"reminders": [*(bill.get("reminders") or [])[-19:], {"by": reviewer["email"], "at": as_timestamp(now)}], "updatedAt": _STAMP})

    mark(db.transaction())
    return {"ok": True}


def payroll_alert(db, kind, order_id, day, message, now, *, key=None):
    settings = _settings(db)
    identifier = f"{kind}_{key or order_id}"
    ref = db.document(f"payrollAlerts/{identifier}")
    subject = {"late": "Job running late", "movedNextDay": "Job moved to next day", "reassigned": "Job reassigned", "cantDo": "Captain can't do a job"}
    batch = db.batch()
    batch.create(ref, {"kind": kind, "orderId": order_id, "day": day, "message": message, "read": False, "createdAt": as_timestamp(now)})
    for address in settings.get("alertEmails") or []:
        batch.create(db.collection("mail").document(), {"to": address, "message": {"subject": "WashKrew: " + subject.get(kind, "WashKrew alert"),
                     "text": message}, "alertId": identifier, "createdAt": _STAMP})
    for number in settings.get("alertWhatsApp") or []:
        batch.create(db.collection("whatsappOutbox").document(), {"to": number, "text": "WashKrew: " + message, "alertId": identifier,
                                                                 "status": "pending", "createdAt": _STAMP})
    try:
        batch.commit()
    except AlreadyExists:
        pass


def list_alerts(db, data):
    filters = (("read", "==", False),) if data.get("unreadOnly") is True else ()
    rows = query(db, "payrollAlerts", *filters).order_by("createdAt", direction="DESCENDING").limit(100).get()
    return {"alerts": [{"id": row.id, **_plain(row.to_dict())} for row in rows]}


def mark_alert_read(db, data):
    db.document(f"payrollAlerts/{doc_id(data.get('alertId'), 'alert')}").update({"read": True})
    return {"ok": True}


def _job_id(uid, plate, day):
    return f"pr_{uid}_{plate_key(plate)}_{day.replace('-', '')}"


def _society(config, identifier):
    return next((value for value in config.get("societies") or [] if value.get("id") == identifier), {})


def _midnight(day):
    return datetime.combine(date.fromisoformat(day), time(), IST).timestamp()


def _workday_end(config, society, order):
    hour = next((item["workdayEndHour"] for item in (order, society, config) if item.get("workdayEndHour") is not None), 23)
    return hour if whole_number(hour) and 0 < hour <= 24 else 23


def _job_fields(config, uid, customer, vehicle, day):
    plan = customer["plan"]
    start, finish = window_bounds(day, plan)
    society = _society(config, customer.get("societyId"))
    return {
        "operatingModel": "payroll", "payrollCustomerId": uid, "customerId": f"payroll_{uid}",
        "customerFirstName": customer["name"].split(" ")[0], "captainId": None, "captain": None,
        "customerWhatsApp": customer["phone"], "appCustomerId": customer.get("appUid"),
        "ref": f"WP-{uid[3:9].upper()}-{day[5:].replace('-', '')}", "status": "planned", "paymentStatus": "monthlyPackage",
        "paymentMode": config.get("paymentMode") or "live", "captainPayPaise": 0, "currency": "INR",
        "vehicleKind": vehicle["vehicleKind"], "vehicleName": vehicle.get("name") or vehicle["vehicleKind"], "plate": vehicle["plate"],
        "societyId": customer.get("societyId"), "societyName": customer["societyName"], "tower": " · ".join(filter(None, (customer.get("tower"), customer.get("flat")))),
        "floor": vehicle.get("floor") or "", "parking": vehicle.get("parking") or "", "note": customer.get("notes") or "",
        "washKind": plan["washKind"], "day": day, "startHour": plan["startHour"], "endHour": plan["endHour"], "planWeekdays": plan["weekdays"], "oneTime": plan.get("oneTime") is True,
        "slotStart": as_timestamp(start), "slotEnd": as_timestamp(finish), "lastSlotEnd": as_timestamp(finish),
        "workdayEndAt": as_timestamp(_midnight(day) + _workday_end(config, society, {}) * 3600), "retentionDueAt": as_timestamp(finish + 90 * 86400),
        "evidence": {}, "capacityReserved": False, "createdAt": _STAMP, "updatedAt": _STAMP,
    }


def unstarted(order):
    return order.get("status") in ("planned", "onTheWay") and not order.get("arrivedAt")


def is_app_booking(order):
    return order.get("operatingModel") != "payroll" and order.get("paymentStatus") == "captured"


def _app_unstarted(order):
    return is_app_booking(order) and order.get("status") in ("searching", "onTheWay") and not order.get("arrivedAt")


def _if_present(db, collection, uid, tx):
    return db.document(f"{collection}/{uid}").get(transaction=tx) if uid else None


def _change_count(tx, snapshot, change, default=0):
    if snapshot is not None and snapshot.exists:
        count = snapshot.to_dict().get("activeJobCount", default)
        tx.update(snapshot.reference, {"activeJobCount": max(0, count + change), "updatedAt": _STAMP})


def _plan_one(db, tx, ref, captain_id, planned_minute, by, *, sibling=False):
    order = ref.get(transaction=tx).to_dict()
    if not order:
        raise DomainError("not-found", "This payroll job no longer exists.")
    is_app = order.get("operatingModel") != "payroll"
    scheduled = is_app and is_app_booking(order) and order.get("status") == "scheduled"
    eligible = (_app_unstarted(order) or scheduled) if is_app else unstarted(order)
    if not eligible:
        if sibling:
            return "started"
        raise DomainError("failed-precondition", "The Captain has already started this job." if order.get("arrivedAt") or order.get("status") in ("washing", "photosReady", "approved") or not is_app else "This booking can no longer be moved.")
    captain = _if_present(db, "captains", captain_id, tx)
    leave = db.document(f"payrollLeave/{captain_id}_{order['day']}").get(transaction=tx) if captain_id else None
    previous_id = order.get("captainId")
    previous = _if_present(db, "captains", previous_id, tx) if previous_id != captain_id else None
    offers = query(db, "jobOffers", ("orderId", "==", ref.id)).get(transaction=tx) if is_app else []
    if captain_id:
        if not captain.exists:
            raise DomainError("not-found", "This Captain no longer exists.")
        profile = captain.to_dict()
        if profile.get("employment") != "payroll":
            raise DomainError("failed-precondition", "Only payroll Captains can be planned.")
        if profile.get("approved") is not True or profile.get("deactivated"):
            raise DomainError("failed-precondition", "This Captain is not active. Choose another Captain.")
        if profile.get("pausedAt") or profile.get("workStatus") == "blocked":
            raise DomainError("failed-precondition", "This Captain is paused. Resume them on Captains first.")
        if leave.exists:
            if sibling:
                return "leave"
            raise DomainError("failed-precondition", "This Captain is on leave that day.")
    _change_count(tx, previous, -1, 1)
    fields = {"plannedMinute": planned_minute, "plannedHour": planned_minute // 60 if planned_minute is not None else None,
              "planSeq": None, "plannedBy": by, "updatedAt": _STAMP}
    actor = f"admin:{by}" if "@" in by else by
    if captain_id and previous_id != captain_id:
        assignment = assignment_fields(captain_id, captain.to_dict(), actor)
        if not is_app:
            assignment = {key: value for key, value in assignment.items() if key not in ("assignedBy", "captainEmployment", "capacityCaptainId")}
        if scheduled:
            assignment["status"] = "scheduled"
        fields.update(assignment)
        _change_count(tx, captain, 1)
    elif not captain_id and (is_app or previous_id):
        fields.update({"captainId": None, "captain": None, "status": ("scheduled" if scheduled else "searching") if is_app else "planned"})
        if is_app:
            fields.update({"capacityCaptainId": None, "captainEmployment": _DELETE, "autoAssign": False, "assignedBy": actor})
    tx.update(ref, fields)
    if captain_id:
        for offer in offers:
            if offer.to_dict().get("status") == "pending":
                tx.update(offer.reference, {"status": "withdrawn", "closedReason": "assigned", "updatedAt": _STAMP})
    if is_app:
        booking_event(tx, ref, "captainAssigned" if captain_id else "captainUnassigned", captainId=captain_id, by=actor)
    return True


def one_time(customer):
    """18 Dec 2026 (Aman): a one-time job is washed once, on its start date, and billed once."""
    return (customer.get("plan") or {}).get("oneTime") is True


def washes_on(customer, day):
    if customer.get("startDate", "") > day:
        return False
    if one_time(customer):
        return customer.get("startDate") == day
    return date.fromisoformat(day).isoweekday() in (customer.get("plan") or {}).get("weekdays", [])


def _generate_customer_day(db, config, uid, customer, day):
    if customer.get("status") != "active" or not washes_on(customer, day):
        return 0
    created = 0
    for vehicle in customer.get("vehicles") or []:
        ref = db.document(f"orders/{_job_id(uid, vehicle['plate'], day)}")
        fields = _job_fields(config, uid, customer, vehicle, day)

        @firestore.transactional
        def ensure(tx):
            old = ref.get(transaction=tx).to_dict()
            if old is None:
                tx.create(ref, fields)
                return True
            if old.get("status") == "cancelled" and old.get("cancelledByEdit") is True:
                tx.set(ref, {**fields, "cancelledByEdit": False, "cancelledReason": None})
                return True
            return False

        if not ensure(db.transaction()):
            continue
        created += 1
        regular = (customer.get("regular") or {}).get(plate_key(vehicle["plate"])) or {}
        if regular.get("captainId"):
            @firestore.transactional
            def assign(tx):
                return _plan_one(db, tx, ref, regular["captainId"], regular.get("minute"), "regular", sibling=True)

            try:
                assign(db.transaction())
            except DomainError:
                pass
    return created


def generate_day(db, day, config=None):
    config = operations_config(db) if config is None else config
    if config.get("operatingModel") != "payroll":
        return 0
    rows = query(db, "payrollCustomers", ("status", "==", "active")).limit(500).get()
    return sum(_generate_customer_day(db, config, row.id, row.to_dict(), day) for row in rows)


def generate_month(db, now):
    today = ist_day(now)
    through, old = add_days(today, 30), _settings(db).get("generatedThrough")
    if old and old >= through:
        return 0
    first = add_days(old, 1) if old and old >= today else today
    days = (date.fromisoformat(through) - date.fromisoformat(first)).days
    config = operations_config(db)
    created = sum(generate_day(db, add_days(first, offset), config) for offset in range(days + 1))
    db.document("privateConfig/payroll").set({"generatedThrough": through}, merge=True)
    return created


def _relink(db, uid, phone):
    customer = db.document(f"payrollCustomers/{uid}")
    record = customer.get().to_dict() or {}
    users = query(db, "users", ("phone", "==", phone)).limit(1).get()
    user = users[0] if users else None
    person = user.to_dict() if user else {}
    app_uid = user.id if user and "customer" in person.get("roles", ["customer"]) and not person.get("deletionStatus") and not (
        (person.get("deletedRoles") or {}).get("customer") or person.get("deletingRole") == "customer"
    ) else None
    before = record.get("appUid")
    if before == app_uid:
        return
    customer.update({"appUid": app_uid, "appLinkedAt": _STAMP if app_uid else None})
    if before:
        previous = db.document(f"users/{before}")
        if previous.get().exists:
            previous.update({"payrollCustomerId": _DELETE})
    if app_uid:
        user.reference.update({"payrollCustomerId": uid})
    jobs = query(db, "orders", ("payrollCustomerId", "==", uid)).limit(1000).get()
    batch_update(db, ((row.reference, {"appCustomerId": app_uid}) for row in jobs if row.to_dict().get("appCustomerId") != app_uid))


def save_customer(db, reviewer, data, now):
    config = _require_payroll(db)
    uid = doc_id(data["id"], "customer") if data.get("id") else "pc_" + uuid4().hex[:16]
    amount, status = data.get("monthlyPricePaise"), data.get("status", "active")
    if not money(amount) or not 100 <= amount <= 10000000:
        raise DomainError("invalid-argument", "Enter the monthly package price.")
    try:
        first = _day(data.get("startDate"))
    except DomainError:
        raise DomainError("invalid-argument", "Choose the start date.") from None
    if status not in ("active", "paused", "stopped"):
        raise DomainError("invalid-argument", "Choose the customer status.")
    society = _society(config, data.get("societyId"))
    place = data.get("location")
    if place is not None and not valid_position(place):
        raise DomainError("invalid-argument", "Choose the society again from the suggestions.")
    vehicles = data.get("vehicles")
    if not isinstance(vehicles, list) or not 1 <= len(vehicles) <= 6 or any(not isinstance(vehicle, dict) for vehicle in vehicles):
        raise DomainError("invalid-argument", "Add 1 to 6 vehicles.")
    vehicles = [{
        "plate": bounded_text(vehicle.get("plate"), 4, 15, "the number plate").upper(),
        "vehicleKind": bounded_text(vehicle.get("vehicleKind", "car"), 2, 30, "the vehicle type"), "name": _text(vehicle.get("name"), 60, "the vehicle name"),
        "parking": _text(vehicle.get("parking"), 60, "the parking slot"), "floor": _text(vehicle.get("floor"), 30, "the parking floor"),
    } for vehicle in vehicles]
    plan = data.get("plan") or {}
    once = plan.get("oneTime") is True
    weekdays = [date.fromisoformat(first).isoweekday()] if once else plan.get("weekdays")
    if not isinstance(weekdays, list) or not weekdays or any(not whole_number(day) or not 1 <= day <= 7 for day in weekdays):
        raise DomainError("invalid-argument", "Choose the wash days.")
    if once and first < ist_day(now) and not data.get("id"):
        raise DomainError("invalid-argument", "A one-time job needs today or a later date.")
    start, end = plan.get("startHour"), plan.get("endHour")
    if not whole_number(start) or not whole_number(end) or not 0 <= start < end <= 24:
        raise DomainError("invalid-argument", "Choose a valid time window.")
    values = {"name": bounded_text(data.get("name"), 2, 80, "the name"), "phone": normal_phone(data.get("phone")),
              "societyId": society.get("id"), "societyName": society.get("name") or bounded_text(data.get("societyName"), 2, 100, "the society"),
              "vehicles": vehicles, "plan": {"weekdays": sorted(set(weekdays)), "startHour": start, "endHour": end,
                                            "washKind": bounded_text(plan.get("washKind", "wetOutside"), 2, 40, "the wash type"), "oneTime": once},
              "monthlyPricePaise": amount, "startDate": first, "status": status, "updatedBy": reviewer["email"], "updatedAt": _STAMP}
    for key, limit, label in (("tower", 40, "the tower"), ("flat", 40, "the flat"), ("area", 120, "the area"), ("city", 80, "the city"),
                              ("pincode", 6, "the pincode"), ("packageName", 80, "the package"), ("notes", 1000, "the notes")):
        values[key] = _text(data.get(key), limit, label)
    if place is not None:
        values["location"] = {key: place[key] for key in ("latitude", "longitude")}
    ref = db.document(f"payrollCustomers/{uid}")

    @firestore.transactional
    def save(tx):
        existing = ref.get(transaction=tx)
        if data.get("id") and not existing.exists:
            raise DomainError("not-found", "This customer no longer exists.")
        matches = query(db, "payrollCustomers", ("phone", "==", values["phone"])).limit(2).get(transaction=tx)
        if any(row.id != uid for row in matches):
            raise DomainError("already-exists", "A customer with this phone number already exists.")
        tx.set(ref, {**values, **({"createdBy": reviewer["email"], "createdAt": _STAMP} if not existing.exists else {})}, merge=True)

    save(db.transaction())
    _relink(db, uid, values["phone"])
    today = ist_day(now)
    counts = _reconcile_customer(db, uid, values, config, today) if data.get("id") else {"updated": 0, "removed": 0}
    customer = ref.get().to_dict()
    created = sum(_generate_customer_day(db, config, uid, customer, add_days(today, offset)) for offset in range(31))
    placed = _place_new_jobs(db, reviewer, uid, customer, data.get("placeOn"), first)
    return {"id": uid, **counts, "created": created, **placed}


def _place_new_jobs(db, reviewer, uid, customer, place_on, day):
    """18 Dec 2026 (Aman): an order made by clicking a time on a Captain's calendar lands there.
    Every vehicle's job on that day goes to that Captain, 20 minutes apart from the clicked time;
    a repeating customer's later visits follow the same Captain and time."""
    if not isinstance(place_on, dict) or not place_on.get("captainId"):
        return {}
    captain_id = doc_id(place_on["captainId"], "Captain")
    minute = place_on.get("minute")
    if not whole_number(minute) or not 0 <= minute <= 1439:
        raise DomainError("invalid-argument", "Choose a time on the calendar.")
    placed, problems = 0, []
    for index, vehicle in enumerate(customer.get("vehicles") or []):
        ref = db.document(f"orders/{_job_id(uid, vehicle['plate'], day)}")
        if not ref.get().exists:
            continue
        at = min(minute + 20 * index, 1439)

        @firestore.transactional
        def plan(tx):
            return _plan_one(db, tx, ref, captain_id, at, reviewer["email"])

        try:
            plan(db.transaction())
            placed += 1
            if not one_time(customer):
                assign_series(db, ref, captain_id, at, reviewer["email"])
        except DomainError as error:
            problems.append(str(error))
    return {"placed": placed, "placeProblems": problems}


def _reconcile_customer(db, uid, customer, config, today):
    vehicles = {plate_key(item["plate"]): item for item in customer["vehicles"]}
    result = {"updated": 0, "removed": 0}
    jobs = query(db, "orders", ("payrollCustomerId", "==", uid)).limit(500).get()
    keys = ("customerFirstName", "customerWhatsApp", "vehicleKind", "vehicleName", "plate", "societyId", "societyName", "tower", "floor",
            "parking", "note", "washKind", "startHour", "endHour", "slotStart", "slotEnd", "lastSlotEnd")
    for row in jobs:
        original = row.to_dict()
        if original.get("day", "") < today or not unstarted(original):
            continue

        @firestore.transactional
        def update(tx):
            order = row.reference.get(transaction=tx).to_dict() or {}
            if not unstarted(order):
                return None
            vehicle = vehicles.get(plate_key(order.get("plate") or ""))
            day = order["day"]
            keep = customer["status"] == "active" and vehicle and (order.get("carriedFrom") or (
                washes_on(customer, day)
            ))
            if not keep:
                previous = _if_present(db, "captains", order.get("captainId"), tx)
                _change_count(tx, previous, -1, 1)
                tx.update(row.reference, {"status": "cancelled", "captainId": None, "captain": None, "cancelledByEdit": True,
                          "cancelledReason": "Customer plan changed" if customer["status"] == "active" else f"Customer {customer['status']}",
                          "cancelledAt": _STAMP, "updatedAt": _STAMP})
                return "removed"
            fields = _job_fields(config, uid, customer, vehicle, day)
            tx.update(row.reference, {**{key: fields[key] for key in keys}, "updatedAt": _STAMP})
            return "updated"

        category = update(db.transaction())
        if category:
            result[category] += 1
    return result


def _series_key(order):
    if order.get("planId") and (order.get("planVisits") or 0) > 1:
        return "planId", order["planId"]
    if order.get("payrollCustomerId"):
        return "payrollCustomerId", order["payrollCustomerId"]
    return None


def assign_series(db, ref, captain, minute, by):
    order = ref.get().to_dict() or {}
    key = _series_key(order)
    if not key:
        return {"series": 0, "skipped": []}
    last = add_days(order["day"], 31)
    candidates = query(db, "orders", (key[0], "==", key[1])).limit(300).get()
    visits = sorted(((row, item) for row in candidates if (item := row.to_dict()).get("day", "") > order["day"]
                     and item["day"] <= last and item.get("status") != "cancelled"
                     and (key[0] != "payrollCustomerId" or plate_key(item.get("plate") or "") == plate_key(order.get("plate") or ""))),
                    key=lambda pair: pair[1]["day"])
    count, skipped = 0, []
    for row, item in visits:
        @firestore.transactional
        def assign(tx):
            return _plan_one(db, tx, row.reference, captain, minute, by, sibling=True)

        try:
            result = assign(db.transaction())
            count += int(result is True)
            if result == "leave":
                skipped.append(item["day"])
        except Exception as error:
            skipped.append(item["day"])
            logging.error("Payroll visit planning failed (%s)", type(error).__name__)
    if key[0] == "payrollCustomerId":
        customer = db.document(f"payrollCustomers/{key[1]}")

        @firestore.transactional
        def record(tx):
            data = customer.get(transaction=tx).to_dict()
            if data is None:
                return
            regular = dict(data.get("regular") or {})
            plate = plate_key(order.get("plate") or "")
            if captain:
                regular[plate] = {"captainId": captain, "minute": minute}
            else:
                regular.pop(plate, None)
            tx.update(customer, {"regular": regular, "regularCaptains": list(dict.fromkeys(value["captainId"] for value in regular.values())),
                                 "updatedAt": _STAMP})

        record(db.transaction())
    return {"series": count, "skipped": skipped}


def assign_job(db, reviewer, data, now):
    order = doc_id(data.get("orderId"), "job")
    captain = doc_id(data["captainId"], "Captain") if data.get("captainId") else None
    minute = data.get("plannedMinute")
    if minute is None and data.get("plannedHour") is not None:
        hour = data["plannedHour"]
        minute = hour * 60 if whole_number(hour) else -1
    if minute is not None and (not whole_number(minute) or not 0 <= minute <= 1439):
        raise DomainError("invalid-argument", "Drop the job on a time.")
    ref = db.document(f"orders/{order}")

    @firestore.transactional
    def plan(tx):
        return _plan_one(db, tx, ref, captain, minute, reviewer["email"])

    plan(db.transaction())
    return {"ok": True, **(assign_series(db, ref, captain, minute, reviewer["email"]) if data.get("series") is True else {})}


def parking_level(parking):
    value = str(parking or "").strip().lower()
    basement = re.match(r"(?:basement|base|b)\s*-?\s*([0-9]+)|-\s*([0-9]+)", value)
    if basement:
        return "B" + str(int(basement.group(1) or basement.group(2)))
    if re.match(r"(?:ground|g\b|g\s*-|g[0-9]|gf)", value):
        return "G"
    if re.match(r"(?:stilt|s\b|s\s*-)", value):
        return "S"
    podium = re.match(r"(?:podium|p|level|l|floor|f)\s*-?\s*([0-9]+)", value)
    return "P" + str(int(podium[1])) if podium else ""


def _has_map_area(captain):
    area = captain.get("serviceArea") or {}
    radius = area.get("radiusKm")
    return valid_position(area.get("center")) and finite_number(radius) and 1 <= radius <= 10


def _covers_job(captain, order, config):
    places = (captain.get("adminArea") or {}).get("places") or []
    societies = captain.get("societyIds") or []
    if not societies and not places and not _has_map_area(captain):
        return True
    if order.get("societyId") in societies:
        return True
    society = _society(config, order.get("societyId"))
    at = next((value for value in (order.get("coverageLocation"), order.get("vehiclePosition"), society.get("location")) if valid_position(value)), None)
    if at and _covers(captain, at):
        return True
    name = (order.get("societyName") or "").strip().lower()
    for place in places:
        label = (place.get("label") or "").strip().lower()
        head = label.split(",")[0].strip()
        if (name and label and (name in label or len(head) >= 3 and head in name)) or (at and valid_position(place) and metres_between(place, at) <= 3000):
            return True
    return False


def _planner_job(snapshot, captains, config):
    order = snapshot.to_dict()
    app = order.get("operatingModel") != "payroll"
    keys = ("day", "status", "captainId", "plate", "vehicleName", "societyName", "tower", "parking", "washKind", "startHour",
            "endHour", "plannedHour", "carriedFrom", "planSeq", "plannedMinute", "planVisits")
    result = {"id": snapshot.id, **{key: order.get(key) for key in keys}, "customerName": order.get("customerFirstName"),
              "source": "app" if app else "plan", "arrivedAt": millis(order.get("arrivedAt")), "finishedAt": millis(order.get("finishedAt")),
              "lateAlerted": order.get("lateAlerted") is True, "level": parking_level(order.get("parking")),
              "recurring": bool(_series_key(order)) and not order.get("oneTime"), "oneTime": order.get("oneTime") is True, "weekdays": order.get("planWeekdays", (order.get("plan") or {}).get("weekdays")),
              "coveredBy": [captain.id for captain in captains if _covers_job(captain.to_dict(), order, config)]}
    if app:
        result.update({key: order.get(key) for key in ("pricePaise", "planVisit", "assignedBy")})
    return result


def _day_orders(db, day, limit=500):
    return query(db, "orders", ("day", "==", day), ("operatingModel", "==", "payroll")).limit(limit)


def _staff(db):
    return query(db, "captains", ("employment", "==", "payroll")).limit(100).get()


def _leave(db, day):
    return {row.to_dict()["captainId"] for row in query(db, "payrollLeave", ("day", "==", day)).limit(100).get()}


def get_day(db, data, now):
    config = _require_payroll(db)
    day = _day(data.get("day"))
    if day >= ist_day(now):
        generate_day(db, day, config)
    captains = [row for row in _staff(db) if row.to_dict().get("approved") is True and not row.to_dict().get("deactivated")]
    away = _leave(db, day)
    jobs = _day_orders(db, day).get()
    jobs.extend(row for row in query(db, "orders", ("day", "==", day)).limit(1000).get()
                if is_app_booking(row.to_dict()) and row.to_dict().get("status") in _APP_PLANNER)
    staff = []
    for row in captains:
        item = row.to_dict()
        places = (item.get("adminArea") or {}).get("places") or []
        societies = item.get("societyIds") or []
        names = [value for code in societies if (value := _society(config, code).get("name"))]
        names.extend(place["label"] for place in places)
        staff.append({"id": row.id, "name": item.get("name") or "Captain", "onLeave": row.id in away,
                      "paused": bool(item.get("pausedAt") or item.get("workStatus") == "blocked"), "pendingSignIn": item.get("pendingSignIn") is True,
                      "hasArea": bool(places or societies or _has_map_area(item)),
                      "areaLabel": ", ".join(names[:3]) or (item.get("serviceArea") or {}).get("label") or ""})
    return {"day": day, "captains": staff, "jobs": [_planner_job(row, captains, config) for row in jobs]}


def get_captain_month(db, data):
    config = _require_payroll(db)
    month, uid = _month(data.get("month")), doc_id(data.get("captainId"), "Captain")
    captain = db.document(f"captains/{uid}").get()
    if not captain.exists:
        raise DomainError("not-found", "This Captain no longer exists.")
    jobs = query(db, "orders", ("captainId", "==", uid)).limit(1500).get()
    rows = [_planner_job(row, [captain], config) for row in jobs if (row.to_dict().get("day") or "").startswith(month) and row.to_dict().get("status") != "cancelled"]
    rows.sort(key=lambda item: (item["day"], item["plannedMinute"] if item["plannedMinute"] is not None else (item["startHour"] or 0) * 60))
    leave = query(db, "payrollLeave", ("captainId", "==", uid)).limit(400).get()
    return {"month": month, "captain": {"id": uid, "name": captain.to_dict().get("name") or "Captain"},
            "leaveDays": [day for row in leave if isinstance(day := row.to_dict().get("day"), str) and day.startswith(month)], "jobs": rows}


def _group(job):
    return (job.get("societyName") or "", parking_level(job.get("parking")))


def _route_rank(level):
    if level.startswith("B"):
        return -int(level[1:])
    if level.startswith("P"):
        return int(level[1:])
    return {"G": 0, "S": 0.5}.get(level, 99)


def smart_plan(jobs, staff, duration=20):
    groups = defaultdict(list)
    for job in jobs:
        groups[_group(job)].append(job)
    plan = {captain["id"]: list(captain.get("existing") or []) for captain in staff}
    fixed_ids = {job["id"] for existing in plan.values() for job in existing}
    societies = {uid: {_group(job)[0] for job in existing} for uid, existing in plan.items()}
    ordered = sorted(groups.items(), key=lambda entry: (-len(entry[1]), min(job.get("startHour") or 0 for job in entry[1])))
    for (society, _), group in ordered:
        if plan:
            captain = min(plan, key=lambda uid: len(plan[uid]) - (2 if society in societies[uid] else 0))
            plan[captain].extend(group)
            societies[captain].add(society)
    result = []
    for uid, mine in plan.items():
        openings = {}
        for job in mine:
            group = _group(job)
            openings[group] = min(openings.get(group, 99), job.get("startHour") or 0)

        def rank(job):
            society, level = _group(job)
            found = re.search(r"([0-9]+)\D*$", job.get("parking") or "")
            return (openings[(society, level)], society.casefold(), _route_rank(level),
                    (job.get("tower") or "").casefold(), int(found[1]) if found else 0, job.get("startHour") or 0)

        mine.sort(key=rank)
        reserved = [(job["plannedMinute"], job["plannedMinute"] + duration) for job in mine
                    if job["id"] in fixed_ids and whole_number(job.get("plannedMinute"))]
        clock = min([1440, *(job.get("startHour", 6) * 60 for job in mine)])
        timed = []
        for job in mine:
            existing = job.get("plannedMinute")
            if job["id"] in fixed_ids and whole_number(existing):
                timed.append((existing, job, True))
                continue
            clock = max(clock, (job.get("startHour") or 0) * 60)
            while (next_free := next((end for start, end in reserved if clock < end and clock + duration > start), None)) is not None:
                clock = next_free
            timed.append((clock, job, False))
            reserved.append((clock, clock + duration))
            clock += duration
        for sequence, (at, job, kept) in enumerate(sorted(timed, key=lambda row: row[0]), 1):
            if kept and job.get("planSeq") == sequence:
                continue
            end = job.get("endHour")
            result.append({"id": job["id"], "captainId": uid, "planSeq": sequence, "plannedMinute": at, "plannedHour": min(23, at // 60),
                           "late": end is not None and at + duration > end * 60, "kept": kept})
    return result


def smart_plan_day(db, reviewer, data, now):
    _require_payroll(db)
    day = _day(data.get("day"))
    away = _leave(db, day)
    selected = data.get("captainIds")
    only = {doc_id(uid, "Captain") for uid in selected} if isinstance(selected, list) else None
    duration = data.get("minutesPerJob")
    duration = duration if whole_number(duration) and 5 <= duration <= 120 else 20
    staff = {row.id: person for row in _staff(db) if (person := row.to_dict()).get("approved") is True and (
        not person.get("deactivated") and not person.get("pausedAt") and row.id not in away and person.get("workStatus") != "blocked"
        and (only is None or row.id in only)
    )}
    if not staff:
        raise DomainError("failed-precondition", "No payroll Captain is free that day.")
    jobs = [{"id": row.id, **row.to_dict()} for row in _day_orders(db, day).get() if unstarted(row.to_dict())]
    to_plan = [job for job in jobs if not job.get("captainId") or data.get("replanAll") is True and job["captainId"] in staff]
    ids = {job["id"] for job in to_plan}
    fixed = [job for job in jobs if job.get("captainId") and job["id"] not in ids]
    fixed.extend({"id": row.id, **row.to_dict()} for row in query(db, "orders", ("day", "==", day)).limit(1000).get()
                 if _app_unstarted(row.to_dict()) and row.to_dict().get("captainId") in staff)
    lookup = {job["id"]: job for job in [*jobs, *fixed]}
    result = smart_plan(to_plan, [{"id": uid, "existing": [job for job in fixed if job.get("captainId") == uid]} for uid in staff], duration)
    summary = []
    for uid, profile in staff.items():
        work = [entry for entry in result if entry["captainId"] == uid]
        if work:
            @firestore.transactional
            def update(tx):
                entries = [(entry, db.document(f"orders/{entry['id']}").get(transaction=tx)) for entry in work]
                captain = _if_present(db, "captains", uid, tx)
                person = captain.to_dict() or {}
                leave = db.document(f"payrollLeave/{uid}_{day}").get(transaction=tx)
                if leave.exists or not person.get("approved") or person.get("pausedAt") or person.get("workStatus") == "blocked" or person.get("employment") != "payroll":
                    return
                previous = {old: _if_present(db, "captains", old, tx) for old in {
                    snapshot.to_dict().get("captainId") for _, snapshot in entries if snapshot.exists
                } if old and old != uid}
                deltas = Counter()
                for entry, snapshot in entries:
                    order = snapshot.to_dict() or {}
                    if not unstarted(order) or order.get("operatingModel") != "payroll":
                        continue
                    updates = {"planSeq": entry["planSeq"], "updatedAt": _STAMP}
                    old = order.get("captainId")
                    if old != uid:
                        fields = assignment_fields(uid, person, "auto")
                        updates.update({key: fields[key] for key in ("captainId", "captain", "status", "assignedAt")})
                        if old:
                            deltas[old] -= 1
                        deltas[uid] += 1
                    if not entry["kept"]:
                        updates.update({"plannedMinute": entry["plannedMinute"], "plannedHour": entry["plannedHour"],
                                        "plannedBy": "smart plan · " + reviewer["email"]})
                    tx.update(snapshot.reference, updates)
                _change_count(tx, captain, deltas[uid])
                for name, old in previous.items():
                    _change_count(tx, old, deltas[name])

            update(db.transaction())
        places = list(dict.fromkeys(" ".join(filter(None, _group(lookup[entry["id"]]))) for entry in work))
        summary.append({"id": uid, "name": profile.get("name") or "Captain", "jobs": len(work), "places": places})
    late = [" ".join(filter(None, (lookup[item["id"]].get("customerFirstName"), lookup[item["id"]].get("plate"))))
            for item in result if item["late"] and not item["kept"]]
    return {"planned": len(to_plan), "late": len(late), "lateJobs": late, "captains": summary}


def release_app_booking(db, order_id, uid, reason, now):
    ref = db.document(f"orders/{order_id}")

    @firestore.transactional
    def release(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if not _app_unstarted(order) or order.get("captainEmployment") != "payroll" or order.get("captainId") != uid or order.get("status") != "onTheWay":
            return False
        previous = _if_present(db, "captains", uid, tx)
        _change_count(tx, previous, -1, 1)
        tx.update(ref, {"captainId": None, "captain": None, "capacityCaptainId": None, "captainEmployment": _DELETE, "status": "searching",
                        "payrollExcluded": firestore.ArrayUnion([uid]), "releasedFrom": uid, "releaseReason": reason,
                        "plannedHour": None, "plannedMinute": None, "planSeq": None, "updatedAt": _STAMP})
        booking_event(tx, ref, "captainUnassigned", captainId=uid, reason=reason, by="payrollRelease")
        return True

    released = release(db.transaction())
    if released:
        try:
            dispatch(db, order_id, now)
        except Exception as error:
            logging.error("Released app booking needs dispatch (%s)", type(error).__name__)
    return released


def _move_to_next_day(db, ref, reason, now):
    config = operations_config(db)

    @firestore.transactional
    def move(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if not unstarted(order) or order.get("operatingModel") != "payroll":
            return None
        day = add_days(order["day"], 1)
        customer, plate = order.get("payrollCustomerId"), order.get("plate")
        regular = db.document(f"orders/{_job_id(customer, plate, day)}").get(transaction=tx) if customer and plate else None
        merged = regular is not None and regular.exists and regular.to_dict().get("status") not in ("cancelled", "missed")
        carry = (order.get("carryCount") or 0) + 1
        target = regular.id if merged else re.sub(r"_c[0-9]+$", "", ref.id) + f"_c{carry}"
        previous = _if_present(db, "captains", order.get("captainId"), tx)
        _change_count(tx, previous, -1, 1)
        tx.update(ref, {"status": "missed", "missedReason": reason, "missedAt": _STAMP, "carriedTo": target, "updatedAt": _STAMP,
                        **({"mergedIntoNextVisit": True} if merged else {})})
        if not merged:
            old = {key: value for key, value in order.items() if key not in ("captainId", "captain", "arrivedAt", "assignedAt", "lateAlerted", "reassignedFrom",
                                                                         "reassignReason", "carriedTo")}
            start, end = window_bounds(day, order)
            end_hour = _workday_end(config, _society(config, order.get("societyId")), order)
            tx.create(db.document(f"orders/{target}"), {**old, "day": day, "status": "planned", "captainId": None, "captain": None,
                      "carriedFrom": ref.id, "carryCount": carry, "slotStart": as_timestamp(start), "slotEnd": as_timestamp(end),
                      "lastSlotEnd": as_timestamp(end), "workdayEndAt": as_timestamp(_midnight(day) + end_hour * 3600),
                      "evidence": {}, "createdAt": _STAMP, "updatedAt": _STAMP})
        return target, merged, day, order

    result = move(db.transaction())
    if not result:
        return None
    target, merged, day, order = result
    description = f"{order.get('customerFirstName', '')} ({order.get('plate', '')})"
    text = f"{description} was missed: {reason}. A wash is already planned for {day}, so no extra visit was added." if merged else (
        f"{description} moved to {day}: {reason}."
    )
    payroll_alert(db, "movedNextDay", ref.id if merged else target, day, text + " Tell the customer on WhatsApp.", now)
    return target


def _reassign_job(db, order_id, reason, excluded, now):
    ref = db.document(f"orders/{order_id}")
    order = ref.get().to_dict() or {}
    if not unstarted(order) or order.get("operatingModel") != "payroll":
        return {"outcome": "skipped"}
    if now < seconds(order.get("workdayEndAt")):
        day = order["day"]
        off = _leave(db, day) | {excluded or order.get("captainId")}
        load = Counter(row.to_dict().get("captainId") for row in _day_orders(db, day).get())
        options = [row for row in _staff(db) if row.id not in off and row.to_dict().get("approved") and row.to_dict().get("workStatus") != "blocked"]
        candidate = min(options, key=lambda row: load[row.id], default=None)
        if candidate:
            @firestore.transactional
            def assign(tx):
                fresh = ref.get(transaction=tx).to_dict() or {}
                if not unstarted(fresh) or fresh.get("captainId") != order.get("captainId"):
                    return False
                if _plan_one(db, tx, ref, candidate.id, None, "auto", sibling=True) is not True:
                    return False
                tx.update(ref, {"reassignedFrom": fresh.get("captainId"), "reassignReason": reason})
                return True

            if assign(db.transaction()):
                label = candidate.to_dict().get("name") or "another Captain"
                payroll_alert(db, "reassigned", order_id, day, f"{order.get('customerFirstName', '')} ({order.get('plate', '')}) moved to {label}: {reason}.",
                              now, key=f"{order_id}_{candidate.id}")
                return {"outcome": "reassigned", "captainId": candidate.id}
    return {"outcome": "nextDay", "orderId": _move_to_next_day(db, ref, reason, now)}


def cant_do(db, uid, data, now):
    order_id = doc_id(data.get("orderId"), "job")
    reason = bounded_text(data.get("reason", "Captain could not do it"), 2, 200, "the reason")
    ref = db.document(f"orders/{order_id}")
    order = ref.get().to_dict() or {}
    app = is_app_booking(order) and order.get("captainEmployment") == "payroll"
    if order.get("captainId") != uid or (not app and order.get("operatingModel") != "payroll"):
        raise DomainError("permission-denied", "This job is not yours.")
    if not unstarted(order) or (app and order.get("status") != "onTheWay"):
        raise DomainError("failed-precondition", "You have already started this job.")
    name = (order.get("captain") or {}).get("name") or "Captain"
    target = f"app booking {order.get('ref') or ''}" if app else order.get("customerFirstName") or ""
    description = f"{name} can't do {target} ({order.get('plate') or ''}): {reason}."
    payroll_alert(db, "cantDo", order_id, order["day"], description + (" It was sent to another Captain." if app else ""), now, key=f"{order_id}_{uid}")
    if app:
        release_app_booking(db, order_id, uid, "Captain said: " + reason, now)
        captain = (ref.get().to_dict() or {}).get("captainId")
        return {"outcome": "reassigned", "captainId": captain} if captain else {"outcome": "offered"}
    return _reassign_job(db, order_id, "Captain said: " + reason, uid, now)


def set_leave(db, data, now):
    uid, day = doc_id(data.get("captainId"), "Captain"), _day(data.get("day"))
    ref = db.document(f"payrollLeave/{uid}_{day}")
    if data.get("onLeave") is not True:
        ref.delete()
        return {"reassigned": 0}
    ref.set({"captainId": uid, "day": day, "createdAt": _STAMP})
    jobs = query(db, "orders", ("captainId", "==", uid), ("day", "==", day)).limit(100).get()
    count = 0
    for row in jobs:
        order = row.to_dict()
        if order.get("operatingModel") == "payroll" and unstarted(order):
            _reassign_job(db, row.id, "Captain on leave", uid, now)
            count += 1
        else:
            count += int(release_app_booking(db, row.id, uid, "Captain on leave", now))
    return {"reassigned": count}


def sweep_jobs(db, now):
    config = operations_config(db)
    if config.get("operatingModel") != "payroll":
        return {"late": 0, "missed": 0}
    today = ist_day(now)
    generate_day(db, today, config)
    generate_day(db, add_days(today, 1), config)
    generate_month(db, now)
    rows = query(db, "orders", ("operatingModel", "==", "payroll"), ("status", "in", ("planned", "onTheWay", "washing")),
                 ("day", "in", days_around(now, 6, 0))).limit(500).get()
    late, missed = 0, 0
    for row in rows:
        order = row.to_dict()
        if seconds(order.get("workdayEndAt")) <= now:
            if order.get("status") != "washing" and _move_to_next_day(db, row.reference, "not finished by the end of the workday", now):
                missed += 1
        elif not order.get("lateAlerted") and not order.get("arrivedAt") and seconds(order.get("slotEnd")) <= now:
            name = (order.get("captain") or {}).get("name")
            due = f"{order.get('startHour')}:00 to {order.get('endHour')}:00"
            note = f"{order.get('customerFirstName')} ({order.get('plate')}) is past its {due} window and not started"
            note += f" ({name})." if name else ", no Captain assigned."
            payroll_alert(db, "late", row.id, order["day"], note + " It still counts if done today.", now)
            row.reference.update({"lateAlerted": True, "updatedAt": _STAMP})
            late += 1
    return {"late": late, "missed": missed}


def photo_link(db, evidence, uid, data, now):
    order_id, stage = doc_id(data.get("orderId"), "job"), data.get("stage")
    if stage not in ("before", "after"):
        raise DomainError("invalid-argument", "Choose before or after.")
    ref = db.document(f"orders/{order_id}")
    order = ref.get().to_dict() or {}
    if order.get("operatingModel") != "payroll" or order.get("captainId") != uid:
        raise DomainError("permission-denied", "This job is not yours.")
    first = (order.get("evidence") or {}).get(f"{stage}_0") or {}
    expected = f"orders/{order_id}/{uid}/{stage}_0.jpg"
    if first.get("path") != expected:
        raise DomainError("failed-precondition", f"Upload the {stage} photos first.")
    phone = order.get("customerWhatsApp")
    if not phone:
        raise DomainError("failed-precondition", "This customer has no WhatsApp number. Ask admin to add it.")
    url = evidence.signed_url(expected, first.get("generation"))
    details = f"WashKrew: {stage.capitalize()} wash photo of your {order.get('vehicleName') or 'vehicle'} {order.get('plate') or ''}. "
    message = details + ("Your wash is done. " if stage == "after" else "") + url
    ref.update({f"whatsappPhotos.{stage}": as_timestamp(now), "updatedAt": _STAMP})
    return {"phone": phone, "text": message, "url": url}
