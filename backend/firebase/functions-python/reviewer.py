"""The shared Firebase identity and allowlist boundary for operator actions."""

from datetime import datetime

from locations import DomainError, finite_number


def require_reviewer(db, uid, token, now, *, fresh=False):
    if not uid:
        raise DomainError("unauthenticated", "Sign in with your approved Google account.")
    email = token.get("email")
    email = email.strip().lower() if isinstance(email, str) else ""
    if token.get("email_verified") is not True or (token.get("firebase") or {}).get("sign_in_provider") != "google.com":
        raise DomainError("permission-denied", "Use a verified Google account approved for Captain reviews.")
    config = db.document("privateConfig/captainReviewers").get().to_dict() or {}
    if email not in (config.get("emails") or []):
        raise DomainError("permission-denied", "This Google account does not have Captain review access.")
    previous = token.get("auth_time")
    if fresh and (not finite_number(previous) or not now - 1800 <= previous <= now + 60):
        raise DomainError("failed-precondition", "Verify your Google session again before recording a review.")
    return {"uid": uid, "email": email}


def snapshot_version(snapshot, default=""):
    instant = snapshot.update_time
    if instant is None:
        return default
    seconds = int(instant.timestamp())
    nanos = getattr(instant, "nanosecond", instant.microsecond * 1000)
    return f"{seconds}:{nanos}"


def millis(instant):
    return int(instant.timestamp() * 1000) if isinstance(instant, datetime) else None
