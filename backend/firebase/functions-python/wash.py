"""Assigned wash progression, evidence, rating and support reports."""

import hashlib
import math
from datetime import datetime, timedelta
from uuid import uuid4

from firebase_admin import firestore

from availability import IST
from booking_policy import wire_json
from cancellation import cancel_booking
from dispatch import as_timestamp, booking_event, document_id, seconds
from evidence import AUDIO_TYPES, IMAGE_TYPES, VIDEO_TYPES, media_accepted, photo_mode_enabled, post_json
from locations import DomainError, bounded_text, document_hash, finite_number, js_length, operations_config, valid_position, whole_number

_STAMP = firestore.SERVER_TIMESTAMP
_ACTIVE = ("searching", "onTheWay", "washing", "photosReady", "disputed")
CONSENT_VERSION = "vehicle-after-photos-toggle-v2"
LEGACY_CONSENT = "vehicle-after-photos-v1"


def photo_fingerprint(order):
    evidence = order.get("evidence") or {}
    parts = []
    for side in range(4):
        photo = evidence.get(f"after_{side}") or {}
        timestamp = photo.get("uploadedAt")
        parts.append([photo.get("path"), photo.get("generation"), round(seconds(timestamp) * 1000) if isinstance(timestamp, datetime) else None])
    return hashlib.sha256(wire_json(parts).encode()).hexdigest()


def customer_photo_consent(order):
    consent = (order.get("aiPhotoConsent") or {}).get("customer") or {}
    return consent.get("allowed") is True and consent.get("version") == CONSENT_VERSION


def photo_ai_choice(data):
    if "aiPhotoConsent" not in data:
        return {"allowed": False, "version": CONSENT_VERSION, "state": "notGiven"}
    version = data.get("aiPhotoConsentVersion")
    allowed = data.get("aiPhotoConsent")
    if type(allowed) is bool and version == LEGACY_CONSENT:
        return {"allowed": False, "version": CONSENT_VERSION, "state": "legacyClient"}
    if type(allowed) is not bool or version != CONSENT_VERSION:
        raise DomainError("invalid-argument", "Review the current optional Google AI photo permission.")
    return {"allowed": allowed, "version": CONSENT_VERSION, "state": "allowed" if allowed else "declined"}


def _payroll_wash(order, captain):
    return captain.get("employment") == "payroll" or order.get("captainEmployment") == "payroll" or order.get("operatingModel") == "payroll"


def _photo_configuration(db):
    return db.document("privateConfig/photoChecks").get().to_dict() or {}


def day_deadline(now):
    day = datetime.fromtimestamp(now, IST)
    next_day = (day + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return next_day.timestamp() - 60


def update_progress(db, evidence, uid, data, now):
    order_id, action = document_id(data.get("orderId")), data.get("action")
    ref = db.document(f"orders/{order_id}")
    before = ref.get().to_dict() or {}
    if before.get("captainId") != uid:
        raise DomainError("permission-denied", "This job is not yours.")

    def completed(order):
        status = order.get("status")
        if action == "arrived":
            return bool(order.get("arrivedAt")) and status in _ACTIVE
        if action == "noteHeard":
            return bool(order.get("noteHeard")) and status in _ACTIVE
        if action == "start":
            return status in ("washing", "photosReady", "approved", "disputed")
        return action == "finish" and status in ("photosReady", "approved", "disputed")

    if completed(before):
        return {"ok": True}
    checks = _photo_configuration(db) if action in ("start", "finish") else {}
    if checks.get("enabled") and not photo_mode_enabled(checks, before.get("paymentMode")):
        raise DomainError("failed-precondition", "Photo checks need operations setup for this booking mode.")

    def early(order):
        return action in ("arrived", "start", "finish") and seconds(order.get("slotStart")) > now

    def early_allowed(order):
        return data.get("early") is True and datetime.fromtimestamp(now, IST).date() == datetime.fromtimestamp(seconds(order.get("slotStart")), IST).date()

    if early(before) and not early_allowed(before):
        raise DomainError("failed-precondition", "This booking window has not opened yet.")
    tapped = data.get("tappedAt")
    recorded_at = as_timestamp(tapped / 1000) if whole_number(tapped) and now - 12 * 3600 <= tapped / 1000 <= now else _STAMP
    if action in ("start", "finish"):
        stage = "before" if action == "start" else "after"
        for side in range(4):
            photo = (before.get("evidence") or {}).get(f"{stage}_{side}") or {}
            expected = f"orders/{order_id}/{uid}/{stage}_{side}.jpg"
            metadata = evidence.metadata(expected) if photo.get("path") == expected else None
            if metadata is None:
                raise DomainError("failed-precondition", f"Upload all four {stage} photos first.")
            if photo.get("generation") and metadata.get("generation") != photo["generation"]:
                raise DomainError("failed-precondition", "A photo changed after registration. Upload and check it again.")

    @firestore.transactional
    def progress(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("captainId") != uid:
            raise DomainError("permission-denied", "This job is not yours.")
        if completed(order):
            return
        if early(order) and not early_allowed(order):
            raise DomainError("failed-precondition", "This booking window has not opened yet.")
        status, fields = order.get("status"), {"updatedAt": _STAMP}
        early_notice = early(order) and not order.get("startedEarly")
        if early_notice:
            fields["startedEarly"] = True
        if action == "arrived" and status == "onTheWay":
            fields["arrivedAt"] = recorded_at
        elif action == "start" and status == "onTheWay" and order.get("arrivedAt"):
            if any((before.get("evidence") or {}).get(f"before_{side}") != (order.get("evidence") or {}).get(f"before_{side}") for side in range(4)):
                raise DomainError("failed-precondition", "A photo changed after registration. Upload and check it again.")
            fields.update({"status": "washing", "startedAt": recorded_at})
        elif action == "finish" and status == "washing":
            captain = db.document(f"captains/{uid}").get(transaction=tx).to_dict() or {}
            fingerprint = photo_fingerprint(order)
            if photo_fingerprint(before) != fingerprint:
                raise DomainError("failed-precondition", "The after photos changed. Review and send them again.")
            if data.get("skipPhotoAi") is True or not customer_photo_consent(order):
                choice = photo_ai_choice(data) if data.get("skipPhotoAi") is True else {
                    "allowed": False, "version": CONSENT_VERSION, "state": "notRequestedCustomerOff",
                }
                if data.get("skipPhotoAi") is True and (choice["allowed"] or data.get("aiPhotoConsentVersion") != CONSENT_VERSION):
                    raise DomainError("invalid-argument", "Choose Send without AI to send these photos for Customer review.")
                fields.update({
                    "photoReview": {"fingerprint": fingerprint, "status": "manualReview", "issues": [],
                                    "reason": "captainSentWithoutAi", "checkedAt": _STAMP},
                    "aiPhotoConsent.captain": {**choice, "recordedAt": _STAMP},
                })
            elif checks.get("aiEnabled") and photo_mode_enabled(checks, order.get("paymentMode")):
                review = order.get("photoReview") or {}
                if not review or review.get("status") == "checking" or review.get("fingerprint") != fingerprint:
                    raise DomainError("failed-precondition", "Check the current after photos before sending.")
                if (review.get("issues") or review.get("status") not in ("checked", "manualReview")) and data.get("acknowledgePhotoIssues") is not True:
                    raise DomainError("failed-precondition", "Review the photo warnings before sending.")
            fields.update({"status": "photosReady", "finishedAt": recorded_at, "photoIssuesAcknowledged": data.get("acknowledgePhotoIssues") is True,
                           "autoApproveAt": as_timestamp(day_deadline(now))})
            payroll = _payroll_wash(order, captain)
            tx.set(db.document(f"earnings/{order_id}"), {
                "captainId": uid, "orderId": order_id, "paymentMode": order["paymentMode"], "amount": 0 if payroll else order["captainPayPaise"],
                **({"payroll": True, "paidTo": "company"} if payroll else {}), "status": "awaitingApproval", "createdAt": _STAMP, "updatedAt": _STAMP,
            })
        elif action == "noteHeard" and status in _ACTIVE:
            fields["noteHeard"] = True
        else:
            raise DomainError("failed-precondition", "This action is not available at the current wash stage.")
        if early_notice:
            tx.set(db.document(f"notifications/{document_hash(f'{order_id}:early')}"), {
                "recipientId": order["customerId"], "role": "customer", "kind": "captainEarly", "orderId": order_id,
                "title": "Your Captain is early", "body": "Your Captain reached before your booked time and is starting the wash now.",
                "read": False, "createdAt": _STAMP,
            })
        tx.update(ref, fields)
        booking_event(tx, ref, action, status=fields.get("status", status), captainId=uid)

    progress(db.transaction())
    return {"ok": True}


def record_wash_evidence(db, evidence, photo_service, uid, data):
    order_id, stage, side = document_id(data.get("orderId")), data.get("stage"), data.get("side")
    if stage not in ("before", "after") or not whole_number(side) or not 0 <= side <= 3:
        raise DomainError("invalid-argument", "Invalid photo angle.")
    path = f"orders/{order_id}/{uid}/{stage}_{int(side)}.jpg"
    ref = db.document(f"orders/{order_id}")
    status = "onTheWay" if stage == "before" else "washing"

    def authorize(order):
        if order.get("captainId") != uid or order.get("status") != status:
            raise DomainError("permission-denied", "Photos cannot be changed at this wash stage.")
        return order

    order = authorize(ref.get().to_dict() or {})
    meta = evidence.metadata(path)
    if not media_accepted(meta, IMAGE_TYPES, 8):
        raise DomainError("invalid-argument", "Upload an image smaller than 8 MB.")
    checks = _photo_configuration(db)
    enabled = photo_mode_enabled(checks, order.get("paymentMode"))
    if checks.get("enabled") and not enabled:
        raise DomainError("failed-precondition", "Photo checks need operations setup for this booking mode.")
    entry = {"path": path, "uploadedAt": _STAMP}
    if meta.get("generation"):
        entry["generation"] = meta["generation"]
    if enabled:
        try:
            note = photo_service.quality(evidence.read(path, meta.get("generation"))).get("issue")
        except Exception:
            note = "notChecked"
        if note:
            entry["photoIssue"] = note

    @firestore.transactional
    def save(tx):
        authorize(ref.get(transaction=tx).to_dict() or {})
        tx.update(ref, {f"evidence.{stage}_{int(side)}": entry, "updatedAt": _STAMP})

    save(db.transaction())
    return {"path": path}


def record_customer_media(db, evidence, uid, data, *, photo=False):
    order_id = document_id(data.get("orderId"))
    ref = db.document(f"orders/{order_id}")
    if photo:
        angle = data.get("angle")
        if angle not in ("front", "back", "left", "right"):
            raise DomainError("invalid-argument", "Invalid photo angle.")
        path = f"orders/{order_id}/customer/{angle}.jpg"
        meta = evidence.metadata(path)
        if not media_accepted(meta, IMAGE_TYPES, 8, allow_empty=True):
            raise DomainError("invalid-argument", "Choose a photo smaller than 8 MB.")
    else:
        kind, duration = data.get("kind"), data.get("seconds")
        if kind not in ("vehicle", "note_audio", "note_video") or not whole_number(duration) or not 1 <= duration <= 30:
            raise DomainError("invalid-argument", "Choose a recording of up to 30 seconds.")
        path = f"orders/{order_id}/customer/{kind}"
        meta = evidence.metadata(path)
        if not media_accepted(meta, AUDIO_TYPES if kind == "note_audio" else VIDEO_TYPES, 20):
            raise DomainError("invalid-argument", "Upload a supported recording smaller than 20 MB.")

    @firestore.transactional
    def save(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("customerId") != uid or order.get("status") != "pendingPayment":
            raise DomainError("permission-denied", "These vehicle photos are locked." if photo else "These recordings are locked.")
        if photo:
            message = {f"customerPhotos.{angle}": path}
        else:
            media = dict(order.get("customerMedia") or {})
            if kind in ("note_audio", "note_video"):
                media.pop("note_video" if kind == "note_audio" else "note_audio", None)
            media[kind] = {"path": path, "contentType": meta["contentType"], "seconds": duration}
            message = {"customerMedia": media}
        tx.update(ref, {**message, "updatedAt": _STAMP})

    save(db.transaction())
    return {"path": path}


def google_arrival(key, origin, target):
    response = post_json("https://routes.googleapis.com/directions/v2:computeRoutes", {
        "origin": {"location": {"latLng": origin}}, "destination": {"location": {"latLng": target}},
        "travelMode": "DRIVE", "routingPreference": "TRAFFIC_AWARE", "units": "METRIC",
    }, timeout=8, headers={"X-Goog-Api-Key": key, "X-Goog-FieldMask": "routes.duration,routes.distanceMeters"})
    route = response["routes"][0]
    duration = float(route["duration"].removesuffix("s"))
    distance = route.get("distanceMeters")
    if not 0 <= duration <= 86400 or not finite_number(distance) or distance < 0:
        raise ValueError("No usable route.")
    return math.ceil(duration), distance


def update_location(db, routes, uid, data, now):
    order_id = document_id(data.get("orderId"))
    if not valid_position(data):
        raise DomainError("invalid-argument", "Invalid location.")
    ref = db.document(f"orders/{order_id}")
    tracking = ref.collection("tracking").document("current")
    config = operations_config(db)
    attempt = str(uuid4())
    position = {key: data[key] for key in ("latitude", "longitude")}

    @firestore.transactional
    def record(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        previous = tracking.get(transaction=tx).to_dict() or {}
        if order.get("captainId") != uid or order.get("status") not in ("onTheWay", "washing"):
            raise DomainError("permission-denied", "Location sharing is only available during your assigned job.")
        if now - seconds(previous.get("updatedAt")) < 5:
            return None
        accuracy = data.get("accuracy")
        tx.set(tracking, {**position, "accuracy": max(0, accuracy) if finite_number(accuracy) else None, "updatedAt": _STAMP})
        target = order.get("vehiclePosition")
        if target is None:
            target = next((place.get("location") for place in (config.get("societies") or []) if place.get("id") == order.get("societyId")), None)
        if routes and order["status"] == "onTheWay" and valid_position(target) and now - seconds(order.get("arrivalAttemptAt")) >= 90:
            tx.update(ref, {"arrivalAttemptAt": as_timestamp(now), "arrivalAttempt": attempt})
            return target
        return None

    destination = record(db.transaction())
    if destination:
        try:
            duration, distance = routes(position, destination)
            if not whole_number(duration) or not 0 <= duration <= 86400:
                raise ValueError("Invalid route.")
            fields = {"arrivalEstimateAt": as_timestamp(now + duration), "arrivalUpdatedAt": as_timestamp(now),
                      "arrivalDistanceMetres": distance, "arrivalStatus": "available"}
        except Exception:
            fields = {"arrivalStatus": "unavailable", "arrivalEstimateAt": firestore.DELETE_FIELD}

        @firestore.transactional
        def update(tx):
            latest = ref.get(transaction=tx).to_dict() or {}
            if latest.get("captainId") == uid and latest.get("status") == "onTheWay" and not latest.get("arrivedAt") and latest.get("arrivalAttempt") == attempt:
                tx.update(ref, fields)

        update(db.transaction())
    return {"ok": True}


def approve_wash(db, uid, data, now, *, automatic=False):
    order_id = document_id(data.get("orderId"))
    ref = db.document(f"orders/{order_id}")

    @firestore.transactional
    def approve(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if not order or (not automatic and order.get("customerId") != uid):
            raise DomainError("permission-denied", "This booking is not yours.")
        if order["status"] == "approved":
            return
        if order["status"] != "photosReady":
            raise DomainError("failed-precondition", "The wash is not ready for approval.")
        if automatic and (not order.get("autoApproveAt") or seconds(order["autoApproveAt"]) > now):
            raise DomainError("failed-precondition", "The review window has not ended.")
        captain_ref = db.document(f"captains/{order['captainId']}")
        captain = captain_ref.get(transaction=tx).to_dict() or {}
        earnings_ref = db.document(f"earnings/{order_id}")
        earnings = earnings_ref.get(transaction=tx).to_dict()
        payroll = _payroll_wash(order, {}) or (earnings.get("payroll") is True if earnings is not None else _payroll_wash(order, captain))
        tx.update(ref, {"status": "approved", "approvalSource": "automatic" if automatic else "customer",
                        "approvedAt": _STAMP, "updatedAt": _STAMP})
        tx.update(captain_ref, {"completedWashes": (captain.get("completedWashes") or 0) + 1,
                               "activeJobCount": max(0, captain.get("activeJobCount", 1) - 1), "updatedAt": _STAMP})
        tx.set(earnings_ref, {
            "captainId": order["captainId"], "orderId": order_id, "paymentMode": order["paymentMode"],
            "amount": 0 if payroll else order["captainPayPaise"], "status": "approved", "updatedAt": _STAMP,
            **({"payroll": True, "paidTo": "company"} if payroll else {}),
        }, merge=True)
        booking_event(tx, ref, "autoApproved" if automatic else "customerApproved", status="approved")

    approve(db.transaction())
    return {"ok": True}


def rate_wash(db, uid, data):
    order_id, stars, tags = document_id(data.get("orderId")), data.get("stars"), data.get("tags")
    if not whole_number(stars) or not 1 <= stars <= 5:
        raise DomainError("invalid-argument", "Choose 1 to 5 stars.")
    tags = [] if tags is None else tags
    if not isinstance(tags, list) or len(tags) > 5 or any(tag not in ("Spotless", "On time", "Polite", "Missed a spot", "Late") for tag in tags) or len(set(tags)) != len(tags):
        raise DomainError("invalid-argument", "Choose the available rating tags.")
    ref = db.document(f"orders/{order_id}")

    @firestore.transactional
    def rate(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("customerId") != uid or order.get("status") != "approved":
            raise DomainError("permission-denied", "Only the customer can rate an approved wash.")
        if order.get("rating"):
            raise DomainError("already-exists", "This wash has already been rated.")
        captain_ref = db.document(f"captains/{order['captainId']}")
        captain = captain_ref.get(transaction=tx).to_dict() or {}
        count, total = (captain.get("ratingCount") or 0) + 1, (captain.get("ratingSum") or 0) + stars
        tx.update(ref, {"rating": stars, "ratingTags": tags, "updatedAt": _STAMP})
        tx.update(captain_ref, {"ratingCount": count, "ratingSum": total, "rating": total / count, "updatedAt": _STAMP})

    rate(db.transaction())
    return {"ok": True}


def report_wash_problem(db, evidence, uid, data, now):
    order_id, kind = document_id(data.get("orderId")), document_id(data.get("kind"))
    note = bounded_text(data.get("note") if data.get("note") is not None else "", 0, 1000, "problem description")
    if kind not in ("notClean", "damage", "wrongVehicle", "noShow"):
        raise DomainError("invalid-argument", "Choose a problem.")
    count = 0 if data.get("photoCount") is None else data["photoCount"]
    if not whole_number(count) or not 0 <= count <= 3:
        raise DomainError("invalid-argument", "Add up to three problem photos.")
    ref = db.document(f"orders/{order_id}")
    prior = ref.get().to_dict() or {}
    if prior.get("customerId") != uid:
        raise DomainError("permission-denied", "This booking is not yours.")
    if count == 0 and js_length(note) < 5:
        raise DomainError("invalid-argument", "Describe the problem or add a clear photo before sending the report.")
    reference = f"SUP-{order_id.upper()}"

    def same_report(order):
        report = order.get("dispute") or {}
        return report.get("kind") == kind and report.get("note") == note and len(report.get("photos") or []) == count

    if same_report(prior):
        return {"ok": True, "reference": reference}
    photos = []
    for index in range(int(count)):
        path = f"orders/{order_id}/problems/{uid}_{index}.jpg"
        if not media_accepted(evidence.metadata(path), IMAGE_TYPES, 8):
            raise DomainError("invalid-argument", "Upload each problem photo before sending the report.")
        photos.append(path)

    @firestore.transactional
    def report(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("customerId") == uid and same_report(order):
            return
        if order.get("customerId") != uid or order.get("mediaRetentionStatus") or order.get("status") not in ("photosReady", "approved"):
            raise DomainError("permission-denied", "A problem cannot be opened for this booking.")
        tx.update(ref, {"status": "disputed", "dispute": {"kind": kind, "note": note, "photos": photos,
                  "outcome": "damagePriority" if kind == "damage" else "underReview", "createdAt": as_timestamp(now)}, "updatedAt": _STAMP})
        tx.set(db.document(f"supportTickets/{order_id}"), {
            "customerId": uid, "reference": reference, "orderId": order_id, "captainId": order.get("captainId"), "kind": kind,
            "note": note, "photos": photos, "priority": "damage" if kind == "damage" else "normal", "status": "open", "createdAt": _STAMP,
        })
        tx.set(db.document(f"earnings/{order_id}"), {"status": "onHold", "updatedAt": _STAMP}, merge=True)
        booking_event(tx, ref, "problemReported", status="disputed")

    report(db.transaction())
    return {"ok": True, "reference": reference}


def record_dispute_response(db, evidence, uid, data):
    order_id, duration = document_id(data.get("orderId")), data.get("seconds")
    ref = db.document(f"orders/{order_id}")
    order = ref.get().to_dict() or {}
    if order.get("captainId") != uid or order.get("status") != "disputed":
        raise DomainError("permission-denied", "Only the assigned captain can respond to an open report.")
    if not whole_number(duration) or not 1 <= duration <= 30:
        raise DomainError("invalid-argument", "Record a response of up to 30 seconds.")
    path = f"orders/{order_id}/dispute_response/{uid}.m4a"
    meta = evidence.metadata(path)
    if not media_accepted(meta, AUDIO_TYPES, 20):
        raise DomainError("invalid-argument", "Upload the voice response first.")

    @firestore.transactional
    def save(tx):
        latest = ref.get(transaction=tx).to_dict() or {}
        if latest.get("captainId") != uid or latest.get("status") != "disputed":
            raise DomainError("failed-precondition", "This report has already moved on.")
        tx.update(ref, {"dispute.captainResponse": {"path": path, "seconds": duration, "contentType": meta["contentType"], "createdAt": _STAMP},
                        "updatedAt": _STAMP})

    save(db.transaction())
    return {"ok": True}


def update_vehicle_help(db, uid, data, now):
    order_id, action, answer = document_id(data.get("orderId")), data.get("action"), data.get("value")
    available = ("empty", "differentVehicle", "floor") if action == "request" else ("other_floor", "outside", "not_here")
    if action not in ("request", "answer") or answer not in available:
        raise DomainError("invalid-argument", "Choose one of the displayed answers.")
    if action == "answer" and answer == "not_here":
        return cancel_booking(db, uid, {"orderId": order_id}, now)
    ref = db.document(f"orders/{order_id}")

    @firestore.transactional
    def respond(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("status") != "onTheWay" or order.get("captainId" if action == "request" else "customerId") != uid:
            raise DomainError("permission-denied", "This action is not available for this booking.")
        previous = order.get("vehicleHelp") or {}
        if action == "answer" and previous.get("status") != "waiting":
            raise DomainError("failed-precondition", "Your captain has no open vehicle request.")
        update = {"status": "waiting", "reason": answer, "requestedAt": as_timestamp(now)} if action == "request" else {
            **previous, "status": "answered", "answer": answer, "answeredAt": as_timestamp(now),
        }
        tx.update(ref, {"vehicleHelp": update, "updatedAt": _STAMP})
        booking_event(tx, ref, "vehicleHelpRequested" if action == "request" else "vehicleHelpAnswered", answer=answer)

    respond(db.transaction())
    return {"ok": True}


def check_booking_deadline(db, order_id, now):
    ref = db.document(f"orders/{document_id(order_id)}")
    order = ref.get().to_dict() or {}
    status = order.get("status")
    if order.get("operatingModel") == "payroll" and status != "photosReady":
        return
    if status == "photosReady" and order.get("autoApproveAt") and seconds(order["autoApproveAt"]) <= now:
        return approve_wash(db, None, {"orderId": order_id}, now, automatic=True)
    if status == "searching" and seconds(order.get("lastSlotEnd") or order.get("slotEnd")) <= now:
        return cancel_booking(db, order["customerId"], {"orderId": order_id}, now, expired=True)
    if status != "onTheWay" or seconds(order.get("slotEnd")) > now:
        return
    deadline = day_deadline(seconds(order.get("slotEnd")))
    if now >= deadline:
        return cancel_booking(db, order["customerId"], {"orderId": order_id}, now, expired=True)

    @firestore.transactional
    def suspect(tx):
        latest = ref.get(transaction=tx).to_dict() or {}
        if latest.get("status") == "onTheWay":
            tx.update(ref, {"noShowChecking": True, "runningLateMinutes": max(1, math.ceil((now - seconds(latest.get("slotEnd"))) / 60)),
                            "noShowCancelAt": as_timestamp(deadline), "updatedAt": _STAMP})
            if not latest.get("noShowChecking"):
                booking_event(tx, ref, "washStatusCheck")

    suspect(db.transaction())
