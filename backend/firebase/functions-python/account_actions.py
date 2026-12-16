"""Support tickets and role-scoped notification settings."""

import re
from datetime import UTC, datetime

from firebase_admin import firestore
from google.cloud.firestore_v1.base_query import FieldFilter

from locations import DomainError, bounded_text, document_hash

_ROLES = ("customer", "captain")
_CATEGORIES = {"customer": ("bookings", "payments", "offers"), "captain": ("jobs", "money", "level")}


def _reference(value):
    value = bounded_text(value, 1, 100, "reference")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise DomainError("invalid-argument", "Invalid reference.")
    return value


def _seconds(value):
    if isinstance(value, datetime):
        return value.timestamp()
    return value / 1000 if type(value) in (int, float) else 0


def create_support_request(db, uid, data, now):
    request_id = _reference(data.get("requestId"))
    kind = data.get("kind")
    note = bounded_text(data.get("note"), 5, 1000, "your message")
    if kind not in ("booking", "payment", "phoneChange", "accountDeletion", "other"):
        raise DomainError("invalid-argument", "Choose a support topic.")
    ref = db.document(f"supportTickets/{document_hash(f'{uid}:{request_id}')}")
    state = db.document(f"supportState/{uid}")
    reference = "SUP-" + ref.id.upper()

    @firestore.transactional
    def create(transaction):
        old = ref.get(transaction=transaction)
        rate = state.get(transaction=transaction).to_dict() or {}
        if old.exists:
            return
        if _seconds(rate.get("lastRequestAt")) > now - 60:
            raise DomainError("resource-exhausted", "Your previous request is saved. Wait one minute before sending another.")
        role = data.get("role")
        transaction.set(ref, {
            "customerId": uid, "role": "customer" if role is None else role, "reference": reference,
            "kind": kind, "note": note, "status": "open", "createdAt": firestore.SERVER_TIMESTAMP,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        })
        transaction.set(state, {"lastRequestAt": datetime.fromtimestamp(now, UTC)})

    create(db.transaction())
    return {"requestId": ref.id, "reference": reference, "status": "open"}


def register_push_token(db, uid, data):
    token = bounded_text(data.get("token"), 20, 4096, "notification registration")
    role = data.get("role")
    if role not in _ROLES:
        raise DomainError("invalid-argument", "Invalid app.")
    ref = db.document(f"users/{uid}")

    @firestore.transactional
    def register(transaction):
        profile = ref.get(transaction=transaction).to_dict() or {}
        if profile.get(f"{role}PushEnabled") is not True:
            raise DomainError("permission-denied", "Enable notifications first.")
        transaction.set(db.document(f"deviceTokens/{document_hash(token)}"), {
            "uid": uid, "token": token, "role": role, "updatedAt": firestore.SERVER_TIMESTAMP,
        })

    register(db.transaction())
    return {"ok": True}


def set_push_preference(db, uid, data):
    role, enabled = data.get("role"), data.get("enabled")
    if role not in _ROLES or type(enabled) is not bool:
        raise DomainError("invalid-argument", "Choose a notification preference.")
    ref = db.document(f"users/{uid}")

    @firestore.transactional
    def update(transaction):
        profile = ref.get(transaction=transaction)
        devices = [] if enabled else db.collection("deviceTokens").where(filter=FieldFilter("uid", "==", uid)).get(transaction=transaction)
        if not profile.exists:
            raise DomainError("failed-precondition", "Complete your account first.")
        transaction.update(ref, {f"{role}PushEnabled": enabled, "updatedAt": firestore.SERVER_TIMESTAMP})
        for device in devices:
            if (device.to_dict() or {}).get("role") == role:
                transaction.delete(device.reference)

    update(db.transaction())
    return {"ok": True}


def remove_push_token(db, uid, data):
    token = bounded_text(data.get("token"), 20, 4096, "notification registration")
    ref = db.document(f"deviceTokens/{document_hash(token)}")

    @firestore.transactional
    def remove(transaction):
        device = ref.get(transaction=transaction).to_dict() or {}
        if device.get("uid") == uid:
            transaction.delete(ref)

    remove(db.transaction())
    return {"ok": True}


def read_notification(db, uid, data):
    action, identifiers = data.get("action"), data.get("notificationIds")
    action = "read" if action is None else action
    identifiers = [data.get("notificationId")] if identifiers is None else identifiers
    if action not in ("read", "unread", "delete") or not isinstance(identifiers, list) or not 1 <= len(identifiers) <= 100:
        raise DomainError("invalid-argument", "Choose up to 100 notifications.")
    refs = [db.document(f"notifications/{value}") for value in dict.fromkeys(map(_reference, identifiers))]

    @firestore.transactional
    def update(transaction):
        notifications = [(ref.get(transaction=transaction).to_dict() or {}) for ref in refs]
        if any(note.get("recipientId") != uid for note in notifications):
            raise DomainError("permission-denied", "This update is not yours.")
        fields = {"deletedAt": firestore.SERVER_TIMESTAMP, "read": True} if action == "delete" else {"read": action == "read"}
        for ref in refs:
            transaction.update(ref, fields)

    update(db.transaction())
    return {"ok": True}


def save_notification_preferences(db, uid, data, now):
    role = data.get("role")
    enabled, sound, quiet = data.get("enabled"), data.get("soundOn"), data.get("quietHours")
    categories, muted = data.get("offCategories"), data.get("mutedUntil")
    job_sound = data.get("jobAlertSound")
    job_sound = "loud" if job_sound is None else job_sound
    mute_valid = ("mutedUntil" in data and muted is None) or (
        type(muted) in (int, float) and 0 <= muted <= (now + 31 * 86400) * 1000 and muted == int(muted)
    )
    if (
        role not in _ROLES or any(type(value) is not bool for value in (enabled, sound, quiet))
        or not isinstance(categories, list) or len(categories) > 3
        or any(category not in _CATEGORIES[role] for category in categories)
        or len(set(categories)) != len(categories) or job_sound not in ("loud", "normal", "off") or not mute_valid
    ):
        raise DomainError("invalid-argument", "Check your notification settings.")
    fields = {"enabled": enabled, "soundOn": sound, "quietHours": quiet, "mutedUntil": muted, "offCategories": categories}
    if role == "captain":
        fields["jobAlertSound"] = job_sound
    ref = db.document(f"users/{uid}")

    @firestore.transactional
    def update(transaction):
        if not ref.get(transaction=transaction).exists:
            raise DomainError("failed-precondition", "Complete your account first.")
        transaction.update(ref, {
            f"notificationPreferences.{role}": fields, f"{role}PushEnabled": enabled,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        })

    update(db.transaction())
    return {"ok": True}
