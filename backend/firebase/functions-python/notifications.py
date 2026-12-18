"""Booking and offer notifications with private inbox and FCM delivery."""

from collections import Counter
from datetime import datetime, timedelta, timezone
import logging

from firebase_admin import firestore, messaging
from google.cloud.firestore_v1.base_query import FieldFilter

from locations import document_hash

_IST = timezone(timedelta(hours=5, minutes=30))
_TITLES = {
    "searching": "Booking confirmed", "onTheWay": "Captain assigned", "washing": "Wash started",
    "photosReady": "Your wash photos are ready", "approved": "Wash approved", "cancelled": "Booking cancelled",
    "disputed": "Wash problem received",
}
_BODIES = {
    "searching": "We’re finding a captain for your wash.", "onTheWay": "Your captain is on the way.",
    "washing": "Washing has started. Photos when it is done.",
    "photosReady": "Photos are ready. Approve the wash or tell us if something is wrong.",
    "approved": "Your wash has been approved.",
    "autoApproved": "The review deadline passed and your wash was approved.",
    "cancelled": "Open the booking to check your cancellation and refund.",
    "disputed": "We’ve got your report and are checking the photos.",
    "vehicleHelp": "Open your booking to reply to your captain.",
    "vehicleHelpAnswered": "Open the job to see the owner’s reply.",
    "refund": "Open your booking for the verified refund status.",
}


def order_notices(before, after):
    notes = []
    customer, captain = after.get("customerId"), after.get("captainId")
    status = after.get("status")

    def add(recipient, role, kind, title, **fields):
        if recipient:
            notes.append({"recipientId": recipient, "role": role, "kind": kind, "title": title, **fields})

    if before.get("status") != status and status in _TITLES:
        kind, title, overrides = status, _TITLES[status], {}
        if status == "approved" and after.get("approvalSource") == "automatic":
            kind, title = "autoApproved", "Wash approved at midnight"
        if status == "searching" and before.get("status") == "pendingPayment":
            title = "Payment received · booking confirmed"
            overrides = {"returnOnly": True, "body": "Tap to go back to WashKrew. We’re finding a captain for your wash."}
        elif status == "cancelled" and after.get("refundRequestId"):
            overrides = {"body": "Open the booking to follow the admin-reviewed refund coupon request."}
        elif status == "cancelled" and (after.get("cancellationPolicy") or {}).get("kind") == "walletByTime" and after.get("cancellationBenefit"):
            overrides = {"body": "Open your booking to check the cancellation outcome and wallet credit."}
        add(customer, "customer", kind, title, **overrides)
        if status in ("cancelled", "approved", "disputed") and not (status == "cancelled" and after.get("operatingModel") == "payroll"):
            add(captain, "captain", status, _TITLES[status])
    refund = after.get("refundStatus")
    if before.get("refundStatus") != refund and refund in ("processed", "delayed"):
        add(customer, "customer", "refund", "Refund processed" if refund == "processed" else "Refund update")
    previous_help, help_request = before.get("vehicleHelp") or {}, after.get("vehicleHelp") or {}
    if previous_help.get("requestedAt") != help_request.get("requestedAt") and help_request.get("status") == "waiting":
        add(customer, "customer", "vehicleHelp", "Your captain cannot find your vehicle")
    if previous_help.get("status") != help_request.get("status") and help_request.get("status") == "answered":
        add(captain, "captain", "vehicleHelpAnswered", "Your owner replied")
    if not before.get("noShowChecking") and after.get("noShowChecking"):
        add(customer, "customer", "washStatusCheck", "We’re checking your wash")
        add(captain, "captain", "slotEnded", "Your wash window ended")
    outcome = (after.get("dispute") or {}).get("outcome")
    if (before.get("dispute") or {}).get("outcome") != outcome and outcome in ("upheld", "rejected"):
        add(customer, "customer", "disputeDecision", "Your report has an update")
    for notice in notes:
        notice.setdefault("body", _BODIES.get(notice["kind"], "Open WashKrew for the latest booking details."))
    return notes


def _clock(minute):
    hour, mins = divmod(int(minute), 60)
    return f"{(hour % 12) or 12}:{mins:02d} {'AM' if hour < 12 else 'PM'}"


def _team_job(order):
    return order.get("operatingModel") == "payroll" or order.get("captainEmployment") == "payroll"


def _at(order):
    minute = order.get("plannedMinute")
    if isinstance(minute, int) and not isinstance(minute, bool) and 0 <= minute < 1440:
        return minute
    hour = order.get("startHour")
    return hour * 60 if isinstance(hour, int) and not isinstance(hour, bool) and 0 <= hour < 24 else None


def schedule_notices(before, after, today, tomorrow):
    """18 Dec 2026 (Aman): a payroll Captain hears (sound + notification) when a job is added
    to their calendar, moved to another time, or taken off it. Only today's and tomorrow's
    jobs ring, so placing a whole month of visits does not send 30 alerts."""
    if not (_team_job(before) or _team_job(after)):
        return []
    was, now = before.get("captainId"), after.get("captainId")
    status = after.get("status")
    notes = []

    def add(recipient, order, change, title, body):
        day = order.get("day")
        if not recipient or day not in (today, tomorrow):
            return
        when = "today" if day == today else "tomorrow"
        minute = _at(order)
        plate = order.get("plate") or ""
        at = f" at {_clock(minute)}" if minute is not None else ""
        notes.append({"recipientId": recipient, "role": "captain", "kind": "planChanged", "change": change, "day": day,
                      "plannedMinute": minute, "plate": plate, "title": title,
                      "body": body.format(plate=plate, when=when, at=at).replace("  ", " ").strip()})

    if was != now:
        if was and before.get("status") not in ("cancelled", "missed"):
            add(was, before, "removed", "Job removed from your plan", "{plate} {when}{at} is no longer yours.")
        if now and status not in ("cancelled", "missed", "photosReady", "approved"):
            add(now, after, "added", "New job added to your plan", "{plate} {when}{at}.")
        return notes
    if not now or status in ("photosReady", "approved", "missed"):
        return notes
    if status == "cancelled" and before.get("status") != "cancelled":
        # A plain cancellation already tells the Captain ("cancelled"); a payroll plan change says it here.
        if after.get("operatingModel") == "payroll":
            add(now, before, "removed", "Job removed from your plan", "{plate} {when}{at} was cancelled.")
        return notes
    if status == "cancelled":
        return notes
    if before.get("day") != after.get("day") or _at(before) != _at(after):
        if before.get("day") != after.get("day"):
            add(now, before, "removed", "Job moved off this day", "{plate} {when}{at} moved to another day.")
        add(now, after, "moved", "Job time changed", "{plate} is now {when}{at}.")
    return notes


def save_notice(db, key, notice):
    ref = db.document(f"notifications/{document_hash(key)}")

    @firestore.transactional
    def save(transaction):
        if not ref.get(transaction=transaction).exists:
            transaction.create(ref, {**notice, "read": False, "createdAt": firestore.SERVER_TIMESTAMP})

    save(db.transaction())


def save_job_offer(db, event_id, offer, now):
    if offer.get("status") != "pending" or not isinstance(offer.get("expiresAt"), datetime) or offer["expiresAt"] <= now:
        return
    save_notice(db, event_id, {
        "recipientId": offer["captainId"], "role": "captain", "kind": "offer", "orderId": offer["orderId"],
        "offerExpiresAt": offer["expiresAt"], "title": "New wash offer",
        "body": "Open WashKrew Captain to review this offer before it expires.",
    })


def _category(role, kind):
    if role == "captain":
        if kind in ("approved", "disputed", "payoutSent", "upiChanged"):
            return "money"
        if kind in ("levelUp", "probation"):
            return "level"
        return "account" if kind in ("blocked", "phoneChanged") else "jobs"
    if kind in ("refund", "paymentPending"):
        return "payments"
    if kind in ("phoneChanged", "account"):
        return "account"
    return "offers" if kind == "offer" else "bookings"


def push_tone(notice, prefs, now, legacy_enabled):
    """Return the chosen tone, or None when delivery is disabled."""
    if prefs.get("enabled") is False or legacy_enabled is False or notice.get("deletedAt"):
        return None
    role, kind = notice.get("role"), notice.get("kind")
    if role == "captain" and kind in ("offer", "planChanged"):
        tone = prefs.get("jobAlertSound")
        return tone if tone in ("loud", "normal", "off") else "loud"
    category = notice.get("category") or _category(role, kind)
    mute_until = prefs.get("mutedUntil")
    if category in (prefs.get("offCategories") or []) or (
        type(mute_until) in (int, float) and mute_until > now.timestamp() * 1000
    ):
        return None
    hour = now.astimezone(_IST).hour
    quiet = prefs.get("quietHours") is True and (hour >= 22 or hour < 7)
    return "off" if prefs.get("soundOn") is False or quiet else "normal"


def _message(notice, tokens, tone):
    data = {"orderId": notice.get("orderId") or "", "role": notice["role"]}
    if notice.get("returnOnly"):
        data["returnOnly"] = "1"
    sound = None if tone == "off" else "job_alert.wav" if tone == "loud" else "default"
    android = messaging.AndroidNotification(
        channel_id="job_alerts" if tone == "loud" else None,
        sound="job_alert" if tone == "loud" else sound,
    )
    return messaging.MulticastMessage(
        tokens=tokens, notification=messaging.Notification(title=notice["title"], body=notice["body"]), data=data,
        apns=messaging.APNSConfig(headers={"apns-priority": "10"}, payload=messaging.APNSPayload(messaging.Aps(sound=sound))),
        android=messaging.AndroidConfig(priority="high", notification=android),
    )


def send_inbox_push(db, notification_id, notice, now, send=messaging.send_each_for_multicast):
    expiry = notice.get("offerExpiresAt")
    if isinstance(expiry, datetime) and expiry <= now:
        return
    role, uid = notice.get("role"), notice.get("recipientId")
    if role not in ("customer", "captain") or not uid:
        return
    profile = db.document(f"users/{uid}").get().to_dict() or {}
    prefs = (profile.get("notificationPreferences") or {}).get(role) or {}
    tone = push_tone(notice, prefs, now, profile.get(f"{role}PushEnabled"))
    if tone is None:
        return
    snapshots = db.collection("deviceTokens").where(filter=FieldFilter("uid", "==", uid)).stream()
    devices = [(doc.reference, data["token"]) for doc in snapshots if (data := doc.to_dict()).get("role") == role
               and isinstance(data.get("token"), str) and data["token"]][:50]
    if not devices:
        return
    try:
        response = send(_message(notice, [token for _, token in devices], tone))
        errors = Counter()
        sent = 0
        for index, (ref, _) in enumerate(devices):
            result = response.responses[index] if index < len(response.responses) else None
            if result and result.success:
                sent += 1
                continue
            error = result.exception if result else None
            if isinstance(error, messaging.UnregisteredError):
                errors["unregistered"] += 1
                ref.delete()
            elif isinstance(error, (messaging.ThirdPartyAuthError, messaging.SenderIdMismatchError)):
                errors["configuration"] += 1
            else:
                errors["provider" if error else "incomplete-response"] += 1
        if errors:
            logging.error("Push provider rejected deliveries; inbox entry retained", extra={
                "notificationId": notification_id, "role": role, "sent": sent, "failed": sum(errors.values()), "errors": dict(errors),
            })
    except Exception as error:
        logging.error("Push delivery failed; inbox entry retained", extra={"code": type(error).__name__})
        raise RuntimeError("Push delivery failed") from None
