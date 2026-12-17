"""Customer saved places, verified phone changes and per-booking consent."""

import re

from firebase_admin import firestore

from dispatch import as_timestamp, document_id
from evidence import IMAGE_TYPES, media_accepted
from locations import DomainError, bounded_text, document_hash, operations_config, valid_position, whole_number

_STAMP = firestore.SERVER_TIMESTAMP
_PHOTO_CONSENT = "vehicle-after-photos-toggle-v2"


def save_profile_photo(db, evidence, uid, data):
    role, remove = data.get("role"), data.get("remove")
    if role not in ("customer", "captain") or type(remove) is not bool:
        raise DomainError("invalid-argument", "Choose your app profile.")
    path = None if remove else f"profiles/{uid}/{role}.jpg"
    if path and not media_accepted(evidence.metadata(path), IMAGE_TYPES, 8):
        raise DomainError("invalid-argument", "Choose a profile photo smaller than 8 MB.")
    db.document(f"users/{uid}").update({f"{role}PhotoPath": path, "updatedAt": _STAMP})
    return {"path": path}


def sync_verified_phone(db, uid, phone):
    ref = db.document(f"users/{uid}")
    captain = db.document(f"captains/{uid}")

    @firestore.transactional
    def synchronize(tx):
        profile = ref.get(transaction=tx).to_dict()
        current_captain = captain.get(transaction=tx)
        if profile is None:
            raise DomainError("failed-precondition", "Complete your account first.")
        if profile.get("phone") == phone:
            return
        tx.update(ref, {"phone": phone, "updatedAt": _STAMP})
        if current_captain.exists:
            tx.update(captain, {"phone": phone, "updatedAt": _STAMP})
        for role in ("customer", "captain") if current_captain.exists else ("customer",):
            notice_id = document_hash(f"{uid}:phone:{phone}:{role}")
            tx.set(db.document(f"notifications/{notice_id}"), {
                "recipientId": uid, "role": role, "kind": "phoneChanged", "category": "account", "title": "Phone number changed",
                "body": "Your verified mobile number was updated.", "read": False, "createdAt": _STAMP,
            })

    synchronize(db.transaction())
    return {"ok": True, "phone": phone}


def save_customer_place(db, uid, data):
    location_id = document_id(data.get("societyId"))
    if location_id.startswith("loc_"):
        society = db.document(f"coverageLocations/{location_id}").get().to_dict()
    else:
        config = operations_config(db)
        society = next((item for item in config.get("societies") or [] if item.get("id") == location_id and item.get("active")), None)
    if society is None:
        raise DomainError("failed-precondition", "Choose a served society.")
    position = data.get("vehiclePosition")
    place = {
        "societyId": society["id"], "societyName": society["name"], "area": society.get("area") or "",
        "city": society.get("city") or "", "pincode": society.get("pincode") or "",
        "tower": bounded_text(data.get("tower") if data.get("tower") is not None else "", 0, 100, "tower"),
        "floor": bounded_text(data.get("floor") if data.get("floor") is not None else "", 0, 50, "floor"),
        "parking": bounded_text(data.get("parking") if data.get("parking") is not None else "", 0, 50, "parking"),
        "vehiclePosition": {key: position[key] for key in ("latitude", "longitude")} if valid_position(position) else None,
    }
    place["id"] = document_hash(":".join(place[key] for key in ("societyId", "tower", "floor", "parking")))
    ref = db.document(f"users/{uid}")

    @firestore.transactional
    def save(tx):
        profile = ref.get(transaction=tx).to_dict()
        if profile is None:
            raise DomainError("failed-precondition", "Complete your account first.")
        previous = [item for item in (profile.get("savedPlaces") or []) if item.get("id") != place["id"]]
        tx.update(ref, {"savedPlaces": [place, *previous[:19]], "updatedAt": _STAMP})

    save(db.transaction())
    return {"place": place}


def set_booking_photo_ai(db, uid, data, now):
    order_id, enabled, expected = data.get("orderId"), data.get("enabled"), data.get("expectedRevision")
    if (
        not isinstance(order_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", order_id)
        or type(enabled) is not bool or data.get("policyVersion") != _PHOTO_CONSENT
        or not whole_number(expected) or not 0 <= expected <= 9_007_199_254_740_991
    ):
        raise DomainError("invalid-argument", "Open the booking and use its current AI photo setting.")
    ref = db.document(f"orders/{order_id}")

    @firestore.transactional
    def set_consent(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("customerId") != uid:
            raise DomainError("permission-denied", "Only this booking’s Customer can change its AI setting.")
        if order.get("paymentStatus") != "captured" or order.get("status") not in ("searching", "onTheWay", "washing"):
            raise DomainError("failed-precondition", "Change the AI setting after payment and before the Captain sends the wash photos.")
        choice = (order.get("aiPhotoConsent") or {}).get("customer") or {}
        revision = choice.get("revision")
        revision = int(revision) if whole_number(revision) and abs(revision) <= 9_007_199_254_740_991 else 0
        current = choice.get("allowed") is True and choice.get("version") == _PHOTO_CONSENT
        started = bool((order.get("photoReview") or {}).get("aiSentAt"))
        if current is enabled:
            return {"enabled": current, "revision": revision, "checkMayHaveStarted": started}
        if enabled and expected != revision:
            raise DomainError("aborted", "The AI setting changed on another device. Refresh this booking and try again.")
        tx.update(ref, {"aiPhotoConsent.customer": {
            "allowed": enabled, "version": _PHOTO_CONSENT, "revision": revision + 1,
            "state": "allowed" if enabled else "declined", "recordedAt": as_timestamp(now),
        }, "photoReview": None})
        return {"enabled": enabled, "revision": revision + 1, "checkMayHaveStarted": started}

    return set_consent(db.transaction())
