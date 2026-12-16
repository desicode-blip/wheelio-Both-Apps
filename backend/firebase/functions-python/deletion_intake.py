"""Public website intake for requests reviewed by an operator."""

import hashlib
import re
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from firebase_admin import firestore

from locations import DomainError, js_length, limited_text


def _key(value):
    return hashlib.sha256(value.encode()).hexdigest()


def request_deletion(db, data, client_ip, now):
    if data.get("website") or isinstance(data.get("website"), (list, dict)):
        return {"reference": None}
    limits = {"phone": 20, "name": 120, "email": 160, "reason": 1000}
    fields = {key: limited_text(value.strip(), limit) if isinstance(value := data.get(key), str) else ""
              for key, limit in limits.items()}
    phone, name, email = fields["phone"], fields["name"], fields["email"]
    role = data.get("role")
    if (
        role not in ("customer", "captain", "both") or js_length(name) < 2
        or not re.fullmatch(r"\+91[6-9][0-9]{9}", phone)
        or (email and not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email))
    ):
        raise DomainError("invalid-argument", "Check the account type, name, mobile number and email.")
    day, hour = int(now // 86400), int(now // 3600)
    created_at = datetime.fromtimestamp(now, UTC)
    ref = db.document(f"accountDeletionRequests/{_key(f'{phone}:{role}:{day}')}")
    rate_refs = [db.document(f"deletionRequestLimits/{_key(value)}")
                 for value in (f"ip:{client_ip}:{hour}", f"phone:{phone}:{day}")]

    @firestore.transactional
    def submit(transaction):
        old = ref.get(transaction=transaction)
        counts = [(rate.get(transaction=transaction).to_dict() or {}).get("count", 0) for rate in rate_refs]
        if old.exists:
            return {"reference": old.get("reference")}
        if counts[0] >= 5 or counts[1] >= 2:
            raise DomainError("resource-exhausted", "Too many requests. Please contact info@washkrew.com.")
        reference = "DEL-" + str(uuid4()).upper()
        transaction.create(ref, {
            **fields, "role": role, "reference": reference, "source": "washkrew.com/delete-account", "status": "new",
            "createdAt": created_at, "updatedAt": created_at, "acknowledgeBy": created_at + timedelta(days=2),
            "dueAt": created_at + timedelta(days=90), "version": 1,
        })
        for rate, count in zip(rate_refs, counts, strict=True):
            transaction.set(rate, {"count": count + 1, "expiresAt": created_at + timedelta(days=2)})
        return {"reference": reference}

    return submit(db.transaction())
