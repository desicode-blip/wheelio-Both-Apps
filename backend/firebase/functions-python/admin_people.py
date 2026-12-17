"""Admin home, customers, Captain directory, and invitations."""

import hashlib
import re
from collections import Counter
from uuid import uuid4

from firebase_admin import firestore

from account_lifecycle import invite_ref, write_captain
from admin_reviews import DOCUMENT_KINDS, checked_id, valid_payout
from dispatch import as_timestamp, query
from evidence import IMAGE_TYPES
from geohash import encode
from locations import DomainError, bounded_text, limited_text, operations_config, valid_position, whole_number
from payroll import captain_features, ist_day, normal_phone, release_app_booking, unstarted
from reviewer import millis

_STAMP, _DELETE = firestore.SERVER_TIMESTAMP, firestore.DELETE_FIELD


def _count(collection):
    rows = collection.count().get()
    return int(rows[0][0].value) if rows else 0


def _digits(value):
    return re.sub(r"[^0-9]", "", str(value or ""))


def _localities(places):
    found = {}
    for place in places:
        for key in ("societyName", "area"):
            value = (place.get(key) or "").strip()
            if value:
                found.setdefault(value.lower(), value)
    return list(found.values())


def _customer(row, offline=False):
    person = row.to_dict()
    if offline:
        if person.get("status") == "deleted":
            return None
        return {"id": row.id, "kind": "offline", "name": person.get("name") or "", "phone": person.get("phone") or "",
                "localities": _localities([{"societyName": person.get("societyName")}]), "city": "",
                "createdAt": millis(person.get("createdAt")), "status": person.get("status") or "active"}
    if "customer" not in (person.get("roles") or ["customer"]) or person.get("deletionStatus") == "completed" or person.get("deletingRole") == "customer":
        return None
    places = person.get("savedPlaces") or []
    return {"id": row.id, "kind": "app", "name": person.get("customerName", person.get("name")) or "", "phone": person.get("phone") or "",
            "localities": _localities(places), "city": (places[0].get("city") or "") if places else "", "createdAt": millis(person.get("createdAt"))}


def list_customers(db, data):
    model = data.get("model")
    phone = _digits(data.get("phone"))[-10:]
    if data.get("phone") and len(phone) < 3:
        raise DomainError("invalid-argument", "Type at least 3 digits of the phone number.")
    area, pattern = ((data.get(key) or "").strip().lower() for key in ("locality", "query"))
    rows = query(db, "users", ("roles", "array_contains", "customer")).limit(5000).get()
    app = [item for row in rows if (item := _customer(row))]
    offline = [] if model == "marketplace" else [item for row in db.collection("payrollCustomers").limit(5000).get() if (item := _customer(row, True))]
    all_customers = [*app, *offline]
    places = {}
    for customer in all_customers:
        for name in customer["localities"]:
            entry = places.setdefault(name.lower(), {"name": name, "count": 0})
            entry["count"] += 1
    matches = [person for person in all_customers if (not phone or phone in _digits(person["phone"])) and (
        not area or any(area == value.lower() for value in person["localities"])
    ) and (not pattern or pattern in person["name"].lower() or (_digits(pattern) or "\0") in _digits(person["phone"]))]
    matches.sort(key=lambda person: person.get("createdAt") or 0, reverse=True)
    start = max(0, int(data["offset"])) if whole_number(data.get("offset")) else 0
    caps = ("employment", "==", "payroll") if model == "payroll" else ("approved", "==", True)
    return {"total": len(all_customers), "appCustomers": len(app), "offlineCustomers": len(offline), "matched": len(matches),
            "customers": matches[start:start + 100], "nextOffset": start + 100 if start + 100 < len(matches) else None,
            "localities": sorted(places.values(), key=lambda value: (-value["count"], value["name"].casefold())),
            "captains": {"approved": _count(query(db, "captains", caps)), "awaitingReview": _count(query(db, "captains", ("kycStatus", "==", "underReview")))},
            "statusCounts": dict(Counter(person["status"] for person in offline)), "truncated": len(rows) >= 5000}


def _orders(db, uid):
    result = []
    for row in query(db, "orders", ("customerId", "==", uid)).limit(60).get():
        item = row.to_dict()
        result.append({"id": row.id, "ref": item.get("ref") or row.id, **{key: item.get(key) or "" for key in (
            "status", "day", "vehicleName", "plate", "societyName")}, "startHour": item.get("startHour"),
            "pricePaise": item.get("pricePaise", item.get("basePricePaise")),
            "createdAt": millis(item.get("createdAt")) or millis(item.get("slotStart"))})
    return sorted(result, key=lambda item: item["createdAt"] or 0, reverse=True)[:30]


def get_customer(db, data):
    uid = checked_id(data.get("id"), "Choose a customer.", 128)
    offline = data.get("kind") == "offline"
    row = db.document(f"{'payrollCustomers' if offline else 'users'}/{uid}").get()
    person = _customer(row, offline) if row.exists else None
    if not person:
        raise DomainError("not-found", "This customer was not found.")
    record = row.to_dict()
    if offline:
        person.update({"tower": record.get("tower") or "", "flat": record.get("flat") or "", "notes": record.get("notes") or "",
                       "vehicles": [{"name": item.get("name") or item.get("kind") or "", "plate": item.get("plate") or ""}
                                    for item in record.get("vehicles") or []], "monthlyPricePaise": record.get("monthlyPricePaise"),
                       "startDate": record.get("startDate") or "", "appLinked": bool(record.get("appUid"))})
    else:
        person.update({"email": record.get("email") or "", "freeWashes": record.get("freeWashes") or 0,
                       "places": [{key: item.get(key) or "" for key in ("societyName", "area", "city", "tower", "floor", "parking")}
                                  for item in record.get("savedPlaces") or []]})
    return {"customer": person, "orders": _orders(db, "payroll_" + uid if offline else uid)}


def captain_directory(db, now):
    day, config = ist_day(now), operations_config(db)
    totals, done = Counter(), Counter()
    for row in query(db, "orders", ("day", "==", day)).limit(2000).get():
        order = row.to_dict()
        uid = order.get("captainId")
        if uid and order.get("status") not in ("cancelled", "pendingPayment", "expired"):
            totals[uid] += 1
            done[uid] += int(order.get("status") in ("completed", "photosReady") or bool(order.get("completedAt")))
    societies = {entry["id"]: entry for entry in config.get("societies") or []}
    rows = db.collection("captains").limit(1000).get()
    result = []
    for row in rows:
        person = row.to_dict()
        if person.get("deletionStatus"):
            continue
        mode, status = person.get("employment") or "marketplace", person.get("kycStatus") or "notSubmitted"
        online, approved = person.get("online") is True, person.get("approved") is True
        places = [societies[uid] for uid in person.get("societyIds") or person.get("requestedSocietyIds") or [] if uid in societies]
        area = person.get("serviceArea") or {}
        flags = ((person.get("deactivated") is True, "deactivated"), (bool(person.get("pausedAt")), "paused"),
                 (person.get("pendingSignIn") is True, "invited"), (approved, "online" if online else "active"))
        result.append({"id": row.id, "code": person.get("captainCode") or "CA-" + re.sub(r"[^A-Za-z0-9]", "", row.id)[:6].upper(),
                       "name": person.get("name") or "", "phone": person.get("phone") or "", "status": next((state for enabled, state in flags if enabled), status),
                       "kycStatus": status, "employment": mode, "online": online, "approved": approved, "pendingSignIn": person.get("pendingSignIn") is True,
                       "area": area.get("label", ", ".join(place["name"] for place in places)),
                       "localities": list(dict.fromkeys(filter(None, (area.get("label"), *(place.get("area") for place in places), *(place.get("name") for place in places))))),
                       "radiusKm": area.get("radiusKm"), "today": {"total": totals[row.id], "done": done[row.id]},
                       "submittedAt": millis(person.get("submittedAt")), "updatedAt": millis(person.get("updatedAt"))})
    return {"today": day, "paymentMode": config.get("paymentMode") or "test", "captains": sorted(result, key=lambda item: (item["name"] or "~").casefold()),
            "capped": len(rows) >= 1000}


def _profile_for(db, phone):
    rows = query(db, "users", ("phone", "==", phone)).limit(2).get()
    return rows[0].reference if rows else None


def _usable(profile, role):
    if profile.get("deletionStatus") == "completed":
        raise DomainError("failed-precondition", "This number deleted its WashKrew account. They can sign up again in the app.")
    if profile.get("deletionStatus") or profile.get("deletingRole"):
        raise DomainError("failed-precondition", "This phone number’s account is being deleted. Try again after the deletion finishes.")
    if (profile.get("deletedRoles") or {}).get(role):
        raise DomainError("failed-precondition", f"This number deleted its {role.capitalize()} account. They can sign up again in the app.")
    return profile


def create_customer(db, reviewer, data, now):
    name, phone = bounded_text(data.get("name"), 2, 80, "the name"), normal_phone(data.get("phone"))
    account = _profile_for(db, phone)
    ref = account or invite_ref(db, "customer", phone)

    @firestore.transactional
    def create(tx):
        snapshot = ref.get(transaction=tx)
        audit = {"kind": "customer", "reviewer": reviewer["email"], "createdAt": _STAMP}
        if account is None:
            if snapshot.exists:
                raise DomainError("already-exists", "This number was already added. They become a customer when they first sign in to the app.")
            tx.create(ref, {"role": "customer", "phone": phone, "name": name, "createdBy": reviewer["email"], "createdAt": _STAMP})
            audit["invited"] = True
        else:
            person = _usable(snapshot.to_dict() or {}, "customer")
            roles = person.get("roles") or ["customer"]
            if "customer" in roles:
                raise DomainError("already-exists", "This phone number already has a customer account. Search for it on Customers.")
            fields = {"roles": [*roles, "customer"], "customerName": name, "customerAddedBy": reviewer["email"], "updatedAt": _STAMP}
            if "captain" in roles and "captainName" not in person:
                fields["captainName"] = person.get("name") or ""
            tx.update(ref, fields)
            audit.update({"accountId": ref.id, "newAccount": False})
        tx.create(db.collection("adminAdditions").document(), audit)

    create(db.transaction())
    return {"id": account.id if account else None, "invited": account is None, "newAccount": account is None}


def _invite_key(phone):
    return "inv_" + hashlib.sha256(f"washkrew-invite:{phone}".encode()).hexdigest()[:24]


def _areas(config, data):
    values = data.get("societyIds")
    if isinstance(values, list) and any(not isinstance(uid, str) for uid in values):
        raise DomainError("invalid-argument", "Choose societies from the list.")
    ids = list(dict.fromkeys(values)) if isinstance(values, list) else []
    if len(ids) > 50:
        raise DomainError("invalid-argument", "Choose at most 50 societies.")
    choices = {entry["id"]: entry for entry in config.get("societies") or [] if entry.get("active") is not False}
    if not choices.keys() >= set(ids):
        raise DomainError("invalid-argument", "Choose societies from the list.")
    raw = list(data.get("areas")) if isinstance(data.get("areas"), list) else []
    if data.get("areaLabel"):
        raw.append({"label": data["areaLabel"], **(data.get("areaPlace") or {})})
    if len(raw) > 50:
        raise DomainError("invalid-argument", "Add at most 50 areas.")
    places = {}
    for area in raw:
        area = area if isinstance(area, dict) else {}
        label = bounded_text(area.get("label"), 2, 120, "the area name")
        mapped = "latitude" in area or "longitude" in area
        if mapped and not valid_position(area):
            raise DomainError("invalid-argument", "Choose the area again from the suggestions.")
        places.setdefault(label.lower(), {"label": label, **({key: area[key] for key in ("latitude", "longitude")} if mapped else {}),
                                         **({"city": limited_text(area["city"], 80)} if isinstance(area.get("city"), str) and area["city"] else {})})
    if not places and not ids:
        raise DomainError("invalid-argument", "Enter the Captain’s area.")
    return ids, [choices[uid] for uid in ids], list(places.values())


def _payout(data):
    data = data if isinstance(data, dict) else {}
    if data.get("method") == "upi":
        result = {"method": "upi", "upi": bounded_text(data.get("upi"), 3, 100, "the UPI ID")}
        if not valid_payout(result):
            raise DomainError("invalid-argument", "Check the UPI ID (like name@bank).")
    elif data.get("method") == "bank":
        result = {"method": "bank", "accountNumber": re.sub(r"\s", "", str(data.get("accountNumber") or ""))}
        if not valid_payout(result):
            raise DomainError("invalid-argument", "Check the bank account number (9 to 18 digits).")
        ifsc = (data.get("ifsc") or "").strip().upper()
        if ifsc:
            if not re.fullmatch(r"[A-Z]{4}0[A-Z0-9]{6}", ifsc):
                raise DomainError("invalid-argument", "Check the IFSC code.")
            result["ifsc"] = ifsc
    else:
        raise DomainError("invalid-argument", "Choose UPI or bank account for payouts.")
    return result


def create_captain(db, evidence, reviewer, data, now):
    phone = normal_phone(data.get("phone"))
    account = _profile_for(db, phone)
    identifier = account.id if account else _invite_key(phone)
    ref, invite = db.document(f"captains/{identifier}"), invite_ref(db, "captain", phone)
    exists = "This phone number already has a Captain account. Find them on Captains." if account else "This number was already added as a Captain. Find them on Captains."
    if data.get("prepare") is True:
        if ref.get().exists or (not account and invite.get().exists):
            raise DomainError("already-exists", exists)
        return {"kycKey": identifier}
    name, employment = bounded_text(data.get("name"), 2, 80, "the name"), data.get("employment")
    if employment not in ("marketplace", "payroll"):
        raise DomainError("invalid-argument", "Choose Payroll or Marketplace.")
    payout = _payout(data.get("payout"))
    if data.get("identityChecked") is not True:
        raise DomainError("failed-precondition", "Confirm you have checked this person’s identity before adding them.")
    config = operations_config(db)
    ids, societies, places = _areas(config, data)
    label = places[0]["label"] if places else ", ".join(filter(None, (societies[0]["name"], societies[0].get("area"))))
    radius = data.get("radiusKm")
    if radius is not None and (not whole_number(radius) or not 1 <= radius <= 10):
        raise DomainError("invalid-argument", "Choose a radius from 1 to 10 km.")
    positions = [*places, *(entry.get("location") for entry in societies)]
    center = next((point for point in positions if valid_position(point)), None)
    area = None
    if center and radius:
        area = {"center": {key: center[key] for key in ("latitude", "longitude")}, "radiusKm": radius, "label": label,
                "geohash": encode(center["latitude"], center["longitude"], 10), "version": 1}
    documents = data.get("documents") if isinstance(data.get("documents"), list) else []
    if any(kind not in DOCUMENT_KINDS for kind in documents):
        raise DomainError("invalid-argument", "Check the uploaded documents.")
    documents = list(dict.fromkeys(documents))
    for kind in documents:
        metadata = evidence.metadata(f"kyc/{identifier}/{kind}.jpg") or {}
        if metadata.get("contentType") not in IMAGE_TYPES:
            raise DomainError("failed-precondition", "An uploaded document is missing. Upload it again.")
    record = {"name": name, "phone": phone, "approved": True, "kycStatus": "approved", "online": False, "societyIds": ids,
              "requestedSocietyIds": ids, "rating": 0, "ratingCount": 0, "completedWashes": 0, "activeJobCount": 0,
              "paymentMode": config.get("paymentMode") or "test", "employment": employment, "features": captain_features(employment),
              "payout": payout, "upi": payout.get("upi") or "", "adminArea": {"label": label, "radiusKm": radius, "societyIds": ids, "places": places},
              "addedByAdmin": {"by": reviewer["email"], "identityChecked": True}, "approvedBy": reviewer["email"],
              "reviewReason": "Added and approved by WashKrew admin.", "reviewIssues": [], "reviewedBy": reviewer["email"]}
    if area:
        record.update({"serviceArea": area, "areaPreference": {"mode": "serviceArea"}})
    if documents:
        record["adminDocuments"] = documents
    review_id = str(uuid4())

    @firestore.transactional
    def add(tx):
        old = ref.get(transaction=tx)
        audit = {"kind": "captain", "employment": employment, "reviewer": reviewer["email"], "createdAt": _STAMP}
        if account:
            profile = _usable(account.get(transaction=tx).to_dict() or {}, "captain")
            if old.exists:
                raise DomainError("already-exists", exists)
            roles = profile.get("roles") or ["customer"]
            fields = {"roles": list(dict.fromkeys([*roles, "captain"])), "captainName": name, "updatedAt": _STAMP}
            if "customer" in roles and "customerName" not in profile:
                fields["customerName"] = profile.get("name") or ""
            tx.update(account, fields)
            write_captain(tx, db, identifier, record, reviewer, review_id, config)
            audit.update({"accountId": identifier, "newAccount": False})
        else:
            existing = invite.get(transaction=tx)
            same = query(db, "captains", ("phone", "==", phone)).limit(1).get(transaction=tx)
            if old.exists or existing.exists or same:
                raise DomainError("already-exists", exists)
            tx.create(invite, {"role": "captain", "phone": phone, "name": name, "captainId": identifier,
                               "reviewer": reviewer, "createdBy": reviewer["email"], "createdAt": _STAMP})
            write_captain(tx, db, identifier, {**record, "pendingSignIn": True, "kycKey": identifier}, reviewer, review_id, config, notify=False)
            audit.update({"invited": True, "captainId": identifier})
        tx.create(db.document(f"adminAdditions/{review_id}"), audit)

    add(db.transaction())
    return {"id": identifier, "invited": not bool(account), **({"pending": True} if not account else {}),
            "employment": employment, "areaSet": bool(area or employment == "payroll")}


def _past_places(locations, captains, societies):
    records = {}
    skip = {(item.get("name") or "").strip().lower() for item in societies}

    def add(name, area, city, point):
        label = (name or "").strip()
        if len(label) < 2 or label.lower() in skip:
            return
        records.setdefault(label.lower(), {"name": label, "area": area or "", "city": city or "",
                                           **({key: point[key] for key in ("latitude", "longitude")} if valid_position(point) else {})})

    for item in locations:
        if item.get("active") is not False:
            add(item.get("name"), item.get("area"), item.get("city"), item.get("location"))
    for person in captains:
        for place in (person.get("adminArea") or {}).get("places") or []:
            add(place.get("label"), "", place.get("city"), place)
        service = person.get("serviceArea") or {}
        if service.get("label"):
            add(service["label"], "", "", service.get("center"))
    return list(records.values())[:500]


def _upgrade_invites(db, invites, config):
    for row in invites:
        record = row.to_dict()
        if record.get("role") != "captain" or record.get("captainId") or not record.get("captain"):
            continue
        key = _invite_key(record["phone"])
        target = db.document(f"captains/{key}")

        @firestore.transactional
        def upgrade(tx):
            invite = row.reference.get(transaction=tx).to_dict()
            current = target.get(transaction=tx)
            if not invite or invite.get("captainId"):
                return
            if not current.exists:
                details = {**record["captain"], "phone": record["phone"], "kycKey": record["captain"].get("kycKey") or key, "pendingSignIn": True}
                write_captain(tx, db, key, details, record.get("reviewer") or {"email": record.get("createdBy")},
                              str(uuid4()), config, notify=False)
            tx.update(row.reference, {"captainId": key})

        upgrade(db.transaction())


def get_home(db, now):
    config, day = operations_config(db), ist_day(now)
    model = "payroll" if config.get("operatingModel") == "payroll" else "marketplace"
    payroll = model == "payroll"
    staff = {row.id: row.to_dict() for row in query(db, "captains", ("approved", "==", True)).limit(1000).get()}
    invites = db.collection("adminInvites").limit(500).get()
    _upgrade_invites(db, invites, config)
    orders = query(db, "orders", ("day", "==", day)).limit(1000).get()
    jobs = []
    for row in orders:
        order = row.to_dict()
        offline = order.get("operatingModel") == "payroll"
        if (offline and not payroll) or order.get("status") in ("expired", "pendingPayment"):
            continue
        captain, status = order.get("captainId"), order.get("status")
        if status == "cancelled":
            state = "cancelled"
        elif order.get("finishedAt") or status in ("photosReady", "approved", "completed"):
            state = "done"
        elif status in ("disputed", "missed"):
            state = "problem"
        elif not captain:
            state = "unassigned"
        else:
            state = "active" if order.get("arrivedAt") or status in ("onTheWay", "washing") else "assigned"
        jobs.append({"id": row.id, "ref": order.get("ref") or row.id, "state": state, "status": status or "",
                     "startHour": order.get("plannedHour") if order.get("plannedHour") is not None else order.get("startHour"), "endHour": order.get("endHour"),
                     "customer": order.get("customerFirstName") or "", "plate": order.get("plate") or "", "vehicle": order.get("vehicleName") or "",
                     "place": ", ".join(filter(None, (order.get("societyName"), order.get("area")))), "captainId": captain,
                     "captain": (staff.get(captain, {}).get("name") or "Captain") if captain else None,
                     "source": "plan" if offline else "app", "paid": None if offline else order.get("pricePaise")})
    jobs.sort(key=lambda value: (value["startHour"] if value["startHour"] is not None else 99, value["ref"].casefold()))
    counts = Counter(row["state"] for row in jobs)
    bills = [row.to_dict() for row in query(db, "payrollBills", ("month", "==", day[:7])).limit(1000).get() if row.to_dict().get("status") != "paid"] if payroll else []
    team = [person for person in staff.values() if not person.get("deactivated") and not person.get("deletionStatus") and (person.get("employment") or "marketplace") == model]
    societies = config.get("societies") or []
    locations = [row.to_dict() for row in db.collection("coverageLocations").limit(400).get()]
    return {"model": model, "today": day, "counts": {
        "customers": _count(query(db, "payrollCustomers", ("status", "==", "active"))) if payroll else _count(query(db, "users", ("roles", "array_contains", "customer"))),
        "captains": sum(not item.get("pausedAt") for item in team), "online": sum(item.get("online") is True for item in team), "paused": sum(bool(item.get("pausedAt")) for item in team),
        "awaitingReview": _count(query(db, "captains", ("kycStatus", "==", "underReview"))), "jobs": len(jobs) - counts["cancelled"],
        "unassigned": counts["unassigned"], "active": counts["active"] + counts["assigned"], "done": counts["done"],
        "problems": counts["problem"], "cancelled": counts["cancelled"],
        "payrollAlerts": _count(query(db, "payrollAlerts", ("read", "==", False))) if payroll else 0,
        "invitedCaptains": sum(row.to_dict().get("role") == "captain" for row in invites),
        "invitedCustomers": sum(row.to_dict().get("role") == "customer" for row in invites), "paymentsDue": len(bills),
        "paymentsDuePaise": sum(max(0, (bill.get("amountPaise") or 0) - (bill.get("paidPaise") or 0)) for bill in bills),
    }, "jobs": jobs[:200], "moreJobs": max(0, len(jobs) - 200),
        "societies": [{"id": item["id"], **{key: item.get(key) or "" for key in ("name", "area", "city")},
                       "mapped": valid_position(item.get("location"))} for item in societies if item.get("active") is not False],
        "places": _past_places(locations, staff.values(), societies)}


def set_captain_access(db, reviewer, data, now):
    uid, action = checked_id(data.get("captainId"), "Choose a Captain.", 128), data.get("action")
    if action not in ("pause", "resume", "deactivate", "delete"):
        raise DomainError("invalid-argument", "Choose pause, resume, deactivate or delete.")
    ref = db.document(f"captains/{uid}")
    closed = action in ("deactivate", "delete")
    notice_ref = db.collection("notifications").document()
    planned_reset = {"captainId": None, "captain": None, "status": "planned", "planSeq": None, "plannedMinute": None,
                     "plannedHour": None, "updatedAt": _STAMP}

    @firestore.transactional
    def change(tx):
        person = ref.get(transaction=tx).to_dict()
        if person is None:
            raise DomainError("not-found", "This Captain no longer exists.")
        jobs = query(db, "orders", ("captainId", "==", uid), ("status", "in", ("planned", "onTheWay", "washing", "photosReady"))).limit(400).get(transaction=tx) if action != "resume" else []
        if closed and person.get("pendingSignIn") is True:
            for job in jobs:
                if unstarted(job.to_dict()):
                    tx.update(job.reference, planned_reset)
            tx.delete(invite_ref(db, "captain", person["phone"]))
            tx.delete(ref)
            tx.create(db.collection("adminAdditions").document(), {"kind": "captainRemoved", "captainId": uid, "beforeSignIn": True,
                                                                       "reviewer": reviewer["email"], "createdAt": _STAMP})
            return {"status": "removed"}, []
        if closed and any(job.to_dict().get("status") in ("onTheWay", "washing", "photosReady")
                          and not (job.to_dict().get("operatingModel") == "payroll" and unstarted(job.to_dict())) for job in jobs):
            raise DomainError("failed-precondition", "This Captain has a job in progress. Wait for it to finish or move it to someone else first.")
        payroll, app = [], []
        if action != "resume":
            for job in jobs:
                current = job.to_dict()
                if current.get("status") == "onTheWay" and not current.get("arrivedAt"):
                    if current.get("operatingModel") == "payroll":
                        payroll.append(job.reference)
                    elif current.get("paymentStatus") == "captured" and current.get("captainEmployment") == "payroll":
                        app.append(job.id)
        if action == "pause":
            if not person.get("approved"):
                raise DomainError("failed-precondition", "Only an approved Captain can be paused.")
            fields = {} if person.get("pausedAt") else {"workStatus": "blocked", "pausedFrom": person.get("workStatus") or "active",
                      "pausedAt": as_timestamp(now), "pausedBy": reviewer["email"], "online": False, "workStatusReason": "Paused by WashKrew"}
            note, result = ("blocked", "Your work is paused", "WashKrew has paused new jobs for now. We will contact you."), {"status": "paused"}
        elif action == "resume":
            if not person.get("pausedAt") or person.get("deactivated"):
                raise DomainError("failed-precondition", "This Captain is not paused.")
            fields = {"workStatus": person.get("pausedFrom") or "active", "pausedFrom": _DELETE, "pausedAt": _DELETE, "pausedBy": _DELETE,
                      "workStatusReason": "Resumed by WashKrew"}
            note, result = ("levelUp", "You can take jobs again", "WashKrew has resumed your work. Go online to get jobs."), {"status": "approved"}
        else:
            fields = {"approved": False, "deactivated": True, "deactivatedAt": as_timestamp(now), "deactivatedBy": reviewer["email"],
                      "kycStatus": "deactivated", "workStatus": "blocked", "online": False, "workStatusReason": "Deactivated by WashKrew"}
            note, result = ("blocked", "Your Captain account is closed", "WashKrew has closed your Captain account. Contact info@washkrew.com with questions."), {"status": "deactivated"}
        if fields:
            tx.create(notice_ref, {"recipientId": uid, "role": "captain", "kind": note[0], "title": note[1], "body": note[2], "read": False, "createdAt": _STAMP})
        if payroll:
            fields["activeJobCount"] = max(0, (person.get("activeJobCount") or 0) - len(payroll))
        if fields:
            tx.update(ref, {**fields, "updatedAt": _STAMP})
        for job in payroll:
            tx.update(job, {**planned_reset, "releasedFrom": uid})
        if action == "delete":
            identity = hashlib.sha256(f"admin:{uid}:{round(now * 1000)}".encode()).hexdigest()
            reference = "DEL-" + str(uuid4()).upper()
            tx.create(db.document(f"accountDeletionRequests/{identity}"), {
                "reference": reference, "name": person.get("name") or "Captain", "phone": person.get("phone") or "", "email": "",
                "reason": "Deleted from the admin portal by " + reviewer["email"], "role": "captain", "source": "admin portal", "status": "new",
                "createdAt": as_timestamp(now), "acknowledgeBy": as_timestamp(now + 2 * 86400), "dueAt": as_timestamp(now + 90 * 86400),
                "updatedAt": as_timestamp(now), "version": 1,
            })
            result["deletionReference"] = reference
        return {**result, "releasedJobs": len(payroll)}, app

    result, jobs = change(db.transaction())
    for order_id in jobs:
        result["releasedJobs"] += int(release_app_booking(db, order_id, uid, "Captain paused", now))
    return result
