"""Human review for Captain applications, wash reports and account requests."""

import hashlib
import re
from datetime import datetime
from secrets import token_hex
from uuid import uuid4

from firebase_admin import auth as admin_auth, firestore
from google.cloud.firestore_v1.field_path import FieldPath

from account_lifecycle import delete_account
from booking_policy import coupon_benefit, service_failure_benefit
from credits import change_credits, coupon_id, credit_expiry, migrate_after_commit, money, valid_customer, wallet_ref
from dispatch import as_timestamp, booking_event, query, seconds, signal
from evidence import AUDIO_TYPES, IMAGE_TYPES, media_accepted
from locations import DomainError, area_policy, bounded_text, js_length, operations_config, whole_number
from payment_capture import prepare_refund_request
from razorpay import payment_provider
from reviewer import millis, snapshot_version

_STAMP, _DELETE = firestore.SERVER_TIMESTAMP, firestore.DELETE_FIELD
DOCUMENT_KINDS = ("aadhaar", "pan", "selfie", "bank")


def checked_id(value, message, maximum=100):
    if not isinstance(value, str) or not re.fullmatch(rf"[A-Za-z0-9_-]{{1,{maximum}}}", value):
        raise DomainError("invalid-argument", message)
    return value


def kyc_folder(uid, captain):
    key = captain.get("kycKey")
    return key if isinstance(key, str) and re.fullmatch(r"inv_[a-f0-9]{24}", key) else uid


def _captain_summary(snapshot):
    captain = snapshot.to_dict()
    return {"id": snapshot.id, "name": captain.get("name") or "", "phone": captain.get("phone") or "",
            "status": captain.get("kycStatus") or "notSubmitted", "approved": captain.get("approved") is True,
            "paused": bool(captain.get("pausedAt")), "deactivated": captain.get("deactivated") is True,
            "employment": captain.get("employment") or "marketplace", "paymentMode": captain.get("paymentMode") or "test",
            "submittedAt": millis(captain.get("submittedAt")), "updatedAt": millis(captain.get("updatedAt")), "version": snapshot_version(snapshot)}


def list_captain_applications(db, reviewer, data):
    status = data.get("status", "underReview")
    if status not in ("all", "notSubmitted", "underReview", "changesRequested", "approved", "deactivated"):
        raise DomainError("invalid-argument", "Choose an application status.")
    mode = operations_config(db).get("paymentMode") or "test"
    employment = data.get("employment")
    if employment == "payroll":
        rows = query(db, "captains", ("employment", "==", "payroll")).limit(100).get()
        summaries = [_captain_summary(row) for row in rows]
        applications = sorted((item for item in summaries if status == "all" or item["status"] == status), key=lambda item: item["name"].casefold())
        return {"reviewer": reviewer["email"], "paymentMode": mode, "applications": applications, "nextCursor": None}
    filtering = () if status == "all" else (("kycStatus", "==", status),)
    document_id = FieldPath.document_id()
    index = query(db, "captains", *filtering).order_by(document_id)
    if data.get("cursor"):
        cursor = checked_id(data["cursor"], "Choose a Captain application.", 128)
        index = index.start_after({document_id: db.document(f"captains/{cursor}")})
    rows = index.limit(31).get()
    applications = [_captain_summary(row) for row in rows[:30] if employment != "marketplace" or row.to_dict().get("employment") != "payroll"]
    return {"reviewer": reviewer["email"], "paymentMode": mode, "applications": applications, "nextCursor": rows[29].id if len(rows) > 30 else None}


def get_captain_application(db, evidence, data):
    uid = checked_id(data.get("captainId"), "Choose a Captain application.", 128)
    snapshot = db.document(f"captains/{uid}").get()
    captain = snapshot.to_dict() or {}
    if not snapshot.exists or captain.get("deletionStatus"):
        raise DomainError("not-found", "This Captain application is unavailable.")
    config = operations_config(db)
    folder, area = kyc_folder(uid, captain), captain.get("serviceArea")
    photos = [{"kind": kind, "available": media_accepted(evidence.metadata(f"kyc/{folder}/{kind}.jpg"), IMAGE_TYPES, 8)} for kind in DOCUMENT_KINDS]
    history = snapshot.reference.collection("applicationReviews").order_by("createdAt", direction="DESCENDING").limit(10).get()
    history = [{"id": row.id, "decision": item.get("decision"), "reason": item.get("reason"),
                "reviewer": (item.get("reviewer") or {}).get("email"), "createdAt": millis(item.get("createdAt")),
                "societyIds": item.get("societyIds") or []} for row in history if (item := row.to_dict())]
    training = config.get("training") or {}
    version = training.get("version")
    current = bool(version and version == captain.get("trainingVersion"))
    return {
        **_captain_summary(snapshot), "workStatus": captain.get("workStatus"), "online": captain.get("online") is True,
        "coveragePolicy": config.get("coveragePolicy"),
        "serviceArea": {key: area.get(key) for key in ("label", "radiusKm")} if area else None,
        "requestedSocietyIds": captain.get("requestedSocietyIds") or [], "societyIds": captain.get("societyIds") or [],
        "societies": [{"id": s["id"], "name": s["name"], "area": s.get("area") or ""} for s in config.get("societies") or [] if s.get("active")],
        "payout": captain.get("payout") or ({"method": "upi", "upi": captain["upi"]} if captain.get("upi") else None),
        "workingSlots": captain.get("workingSlots"), "workingDays": captain.get("workingDays"), "workingWindows": captain.get("workingWindows") or [],
        "photos": [photo for photo in photos if photo["kind"] != "pan" or photo["available"]],
        "training": {"enabled": training.get("enabled") is True or (training.get("enabled") is not False and training.get("required") is True),
                     "required": training.get("required") is True, "configured": bool(version), "version": version,
                     "completed": current and bool(captain.get("trainingCompletedAt")), "quizPassed": current and bool(captain.get("quizPassedAt"))},
        "reviewReason": captain.get("reviewReason") or "", "reviewIssues": captain.get("reviewIssues") or [],
        "paymentModeConfigured": config.get("paymentMode") or "test", "history": history,
    }


def captain_application_photo(db, evidence, data, now):
    uid = checked_id(data.get("captainId"), "Choose a Captain application.", 128)
    kind = data.get("kind")
    if kind not in DOCUMENT_KINDS:
        raise DomainError("invalid-argument", "Choose an application photo.")
    captain = db.document(f"captains/{uid}").get().to_dict() or {}
    if not captain or captain.get("deletionStatus"):
        raise DomainError("not-found", "This application is unavailable.")
    path = f"kyc/{kyc_folder(uid, captain)}/{kind}.jpg"
    meta = evidence.metadata(path)
    if not media_accepted(meta, IMAGE_TYPES, 8):
        raise DomainError("not-found", "This photo has not been uploaded or is no longer available.")
    return path, meta


def valid_payout(payout):
    if payout.get("method") == "upi":
        return bool(re.fullmatch(r"[A-Za-z0-9._-]+@[A-Za-z0-9.-]+", payout.get("upi") or ""))
    return payout.get("method") == "bank" and bool(re.fullmatch(r"[0-9]{9,18}", payout.get("accountNumber") or ""))


def review_captain_application(db, evidence, reviewer, data, now):
    uid = checked_id(data.get("captainId"), "Choose a Captain application.", 128)
    decision, expected = data.get("decision"), data.get("expectedVersion")
    if uid == reviewer["uid"]:
        raise DomainError("permission-denied", "Another authorized reviewer must review your application.")
    if decision not in ("approve", "requestChanges"):
        raise DomainError("invalid-argument", "Choose approve or request corrections.")
    reason = data.get("reason")
    reason = reason.strip() if isinstance(reason, str) else ""
    if not 5 <= js_length(reason) <= 1000:
        raise DomainError("invalid-argument", "Write a review note of 5–1000 characters.")
    if not isinstance(expected, str) or not expected:
        raise DomainError("invalid-argument", "Refresh the application before reviewing it.")
    issues = [] if data.get("issues") is None else data["issues"]
    if not isinstance(issues, list) or len(issues) > 3 or any(value not in ("aadhaar", "selfie", "payout") for value in issues):
        raise DomainError("invalid-argument", "Choose the items that need correction.")
    approved = decision == "approve"
    if not approved and not issues:
        raise DomainError("invalid-argument", "Choose at least one item to correct.")
    if approved and (data.get("identityReviewed") is not True or data.get("payoutReviewed") is not True):
        raise DomainError("failed-precondition", "Review the identity photos and payout details before approving.")
    meta = [evidence.metadata(f"kyc/{uid}/{kind}.jpg") for kind in ("aadhaar", "selfie")] if approved else []
    ref = db.document(f"captains/{uid}")
    review_id = str(uuid4())

    @firestore.transactional
    def review(tx):
        row = ref.get(transaction=tx)
        captain = row.to_dict() or {}
        profile = db.document(f"users/{uid}").get(transaction=tx).to_dict()
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        if not captain or profile is None or captain.get("deletionStatus") or profile.get("deletionStatus") or profile.get("deletingRole") == "captain":
            raise DomainError("failed-precondition", "This Captain account is unavailable.")
        if captain.get("kycRetentionStatus") == "purging" or captain.get("kycStatus") != "underReview" or captain.get("approved") is True:
            raise DomainError("failed-precondition", "Only a submitted application awaiting review can be decided.")
        if snapshot_version(row) != expected:
            raise DomainError("aborted", "The application changed. Refresh and review the latest details.")
        societies = [] if data.get("societyIds") is None else data["societyIds"]
        fields = {}
        if approved:
            if any(not media_accepted(photo, IMAGE_TYPES, 8) for photo in meta):
                raise DomainError("failed-precondition", "Both identity and selfie uploads are required.")
            mode = config.get("paymentMode")
            if mode not in ("test", "live") or captain.get("paymentMode") != mode:
                raise DomainError("failed-precondition", "The application belongs to another payment mode. Review configuration first.")
            if not area_policy(config):
                allowed = {s["id"] for s in config.get("societies") or [] if s.get("active")}
                if not isinstance(societies, list) or not 1 <= len(societies) <= 10 or any(
                    not isinstance(value, str) or value not in allowed or value not in (captain.get("requestedSocietyIds") or []) for value in societies
                ) or len(set(societies)) != len(societies):
                    raise DomainError("invalid-argument", "Choose active societies requested by this Captain.")
            payout = captain.get("payout") or {"method": "upi", "upi": captain.get("upi")}
            if not valid_payout(payout):
                raise DomainError("failed-precondition", "Valid payout details are required before approval.")
            training = config.get("training") or {}
            if training.get("required") and (not training.get("version") or captain.get("trainingVersion") != training["version"] or not captain.get("trainingCompletedAt") or not captain.get("quizPassedAt")):
                raise DomainError("failed-precondition", "The current approved training and quiz must be completed first.")
            fields = {"societyIds": societies, "approvedAt": _STAMP, "approvedBy": reviewer["email"],
                      "retentionDueAt": as_timestamp(now + 90 * 86400), "payoutReviewedAt": _STAMP}
        tx.update(ref, {**fields, "approved": approved, "kycStatus": "approved" if approved else "changesRequested", "online": False,
                        "reviewReason": reason, "reviewIssues": [] if approved else list(dict.fromkeys(issues)),
                        "reviewedAt": _STAMP, "reviewedBy": reviewer["email"], "updatedAt": _STAMP})
        signal(db, tx)
        tx.create(ref.collection("applicationReviews").document(review_id), {
            "decision": decision, "reason": reason, "issues": [] if approved else issues, "societyIds": societies if approved else [],
            "reviewer": reviewer, "previousVersion": expected, "identityReviewed": data.get("identityReviewed") is True,
            "payoutReviewed": data.get("payoutReviewed") is True, "createdAt": _STAMP,
        })
        tx.create(db.document(f"notifications/{review_id}"), {
            "recipientId": uid, "role": "captain", "category": "account", "kind": "applicationReview",
            "title": "You’re approved! Welcome to WashKrew" if approved else "Your application needs corrections",
            "body": "Congratulations! Open WashKrew Captain and go online to start getting jobs near you." if approved else reason,
            "read": False, "createdAt": _STAMP,
        })

    review(db.transaction())
    return {"ok": True, "decision": decision, "captainId": uid, "reviewId": review_id}


def list_identity_reviews(db, now):
    rows = query(db, "identityChecks", ("status", "==", "review")).limit(50).get()
    return {"checks": [{"id": row.id, "captainId": check["captainId"], "expiresAt": millis(check["expiresAt"]), "model": check.get("model") or ""}
                       for row in rows if seconds((check := row.to_dict()).get("expiresAt")) > now]}


def review_captain_identity(db, reviewer, data, now):
    order_id = checked_id(data.get("orderId"), "Invalid booking.")
    note = data.get("reason")
    accepted = data.get("accept")
    if type(accepted) is not bool or not isinstance(note, str) or js_length(note.strip()) < 3 or js_length(note) > 500:
        raise DomainError("invalid-argument", "Record the human review and reason.")
    ref, order_ref = db.document(f"identityChecks/{order_id}"), db.document(f"orders/{order_id}")

    @firestore.transactional
    def review(tx):
        check = ref.get(transaction=tx).to_dict() or {}
        order = order_ref.get(transaction=tx).to_dict() or {}
        if not check or check.get("captainId") == reviewer["uid"]:
            raise DomainError("permission-denied", "Another authorized reviewer must check this selfie.")
        if check.get("status") != "review" or order.get("captainId") != check.get("captainId") or order.get("status") != "onTheWay" or seconds(check.get("expiresAt")) < now:
            raise DomainError("failed-precondition", "Review a current identity-check case first.")
        tx.update(ref, {"status": "manualAccepted" if accepted else "retake", "reviewReason": note,
                        "reviewedAt": _STAMP, "reviewer": reviewer["email"]})
        tx.update(order_ref, {"identityStatus": "verified" if accepted else "retake", "updatedAt": _STAMP})

    review(db.transaction())
    return {"ok": True}


def identity_review_photo(db, evidence, data, now):
    order_id = checked_id(data.get("orderId"), "Choose an identity check.")
    check = db.document(f"identityChecks/{order_id}").get().to_dict() or {}
    path = check.get("path")
    if check.get("status") != "review" or seconds(check.get("expiresAt")) <= now or not isinstance(path, str) or not re.fullmatch(
        r"identity/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/[a-f0-9-]+\.jpg", path,
    ):
        raise DomainError("not-found", "This identity check is no longer available.")
    meta = evidence.metadata(path)
    if not meta or meta.get("contentType") not in IMAGE_TYPES:
        raise DomainError("not-found", "The selfie is no longer available.")
    return path, meta


def evidence_files(order_id, order):
    files = [(f"customer/{angle}.jpg", path) for angle, path in (order.get("customerPhotos") or {}).items()]
    files += [(f"captain/{side}.jpg", entry.get("path")) for side, entry in (order.get("evidence") or {}).items()]
    dispute = order.get("dispute") or {}
    files += [(f"problem/{index}.jpg", path) for index, path in enumerate(dispute.get("photos") or [], start=1)]
    reply = (dispute.get("captainResponse") or {}).get("path")
    if reply:
        files.append(("captain/response.m4a", reply))
    if len(files) > 16 or any(not isinstance(path, str) or not path.startswith(f"orders/{order_id}/") or ".." in path or
                              not re.fullmatch(r"(?:(?:(?:customer|captain)/[a-z0-9_]+|problem/[0-9]+)\.jpg|captain/response\.m4a)", name)
                              for name, path in files):
        raise DomainError("failed-precondition", "Invalid evidence record.")
    return files


def list_wash_reports(db):
    reports = []
    for row in query(db, "orders", ("status", "==", "disputed")).limit(50).get():
        order = row.to_dict()
        dispute = order.get("dispute")
        if dispute:
            reports.append({
                "id": row.id, "version": snapshot_version(row), "reference": order.get("ref"), "paymentMode": order.get("paymentMode"),
                "kind": dispute.get("kind"), "note": dispute.get("note"), "outcome": dispute.get("outcome"), "createdAt": millis(dispute.get("createdAt")),
                "captainId": order.get("captainId"), "customerId": order.get("customerId"), "basePricePaise": order.get("basePricePaise", order.get("pricePaise")),
                "decisionNote": dispute.get("decisionNote") or "", "media": [name for name, _ in evidence_files(row.id, order)],
            })
    return {"reports": reports}


def wash_report_photo(db, evidence, data, now):
    order_id = checked_id(data.get("orderId"), "Choose a wash report.")
    order = db.document(f"orders/{order_id}").get().to_dict() or {}
    if not order.get("dispute") or order.get("status") != "disputed":
        raise DomainError("not-found", "This report is no longer awaiting review.")
    name = data.get("name")
    path = next((path for filename, path in evidence_files(order_id, order) if filename == name), None)
    if path is None:
        raise DomainError("not-found", "Choose evidence attached to this report.")
    voice = name.endswith(".m4a")
    meta = evidence.metadata(path)
    if not media_accepted(meta, AUDIO_TYPES if voice else IMAGE_TYPES, 20 if voice else 8):
        raise DomainError("not-found", "This evidence is not available.")
    return path, meta


def review_wash_report(db, reviewer, data, now):
    order_id = checked_id(data.get("orderId"), "Choose a wash report.")
    outcome, expected = data.get("outcome"), data.get("expectedVersion")
    ref = db.document(f"orders/{order_id}")
    initial = ref.get().to_dict() or {}
    if not initial or reviewer["uid"] in (initial.get("customerId"), initial.get("captainId")):
        raise DomainError("permission-denied", "Another authorized reviewer must review this wash.")
    if data.get("evidenceReviewed") is not True or not isinstance(expected, str):
        raise DomainError("failed-precondition", "Review the evidence and refresh this report before deciding.")
    note = bounded_text(data.get("note"), 5, 1000, "review decision")
    if outcome not in ("upheld", "rejected", "damagePriority"):
        raise DomainError("invalid-argument", "Choose an explicit review decision and bonus.")

    @firestore.transactional
    def decide(tx):
        snapshot = ref.get(transaction=tx)
        order = snapshot.to_dict() or {}
        dispute = order.get("dispute") or {}
        if not dispute:
            raise DomainError("failed-precondition", "This booking has no problem report.")
        if reviewer["uid"] in (order.get("customerId"), order.get("captainId")):
            raise DomainError("permission-denied", "Another authorized reviewer must review this wash.")
        if dispute.get("outcome") == outcome and outcome in ("upheld", "rejected"):
            return None
        if expected and expected != snapshot_version(snapshot):
            raise DomainError("aborted", "This report changed. Refresh and review the latest evidence.")
        if order.get("status") != "disputed" or dispute.get("outcome") not in ("underReview", "damagePriority"):
            raise DomainError("failed-precondition", "This report is already resolved.")
        uid, mode = order["customerId"], order["paymentMode"]
        captain_ref = db.document(f"captains/{order['captainId']}")
        captain = captain_ref.get(transaction=tx).to_dict()
        wallet = wallet_ref(db, uid, mode).get(transaction=tx)
        refund = db.document(f"refunds/{order_id}").get(transaction=tx)
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        compensable = outcome == "upheld" and not order.get("testBooking")
        benefit = service_failure_benefit(order) if compensable else None
        if benefit and refund.exists:
            raise DomainError("failed-precondition", "A payment refund already exists. Review its status before returning wallet credit.")
        review = None
        if benefit and (benefit["kind"] == "couponRequest" or (benefit["kind"] == "credit" and config.get("paymentBalanceMode") == "refundCouponsV1")):
            review = prepare_refund_request(db, tx, ref, order, benefit, now, service_failure=True, reason="washProblemUpheld")
        restore = outcome == "upheld" and order.get("walletReserved") and not order.get("walletReleased")
        fields = {"status": {"upheld": "disputeUpheld", "rejected": "approved", "damagePriority": "disputed"}[outcome],
                  "dispute": {**dispute, "outcome": outcome, "decisionNote": note, "creditsAwarded": 0, "decidedAt": _STAMP}, "updatedAt": _STAMP}
        cash = order["pricePaise"] if compensable and not benefit else 0
        if outcome == "upheld":
            fields.update({"refundStatus": "queued" if cash else "none", "refundAmountPaise": cash,
                           "walletReleased": bool(order.get("walletReserved"))})
            if benefit:
                fields.update({"cancellationBenefit": benefit, "cancellationFeePaise": 0})
        tx.update(ref, fields)
        terminal = outcome != "damagePriority"
        tx.set(db.document(f"supportTickets/{order_id}"), {
            "status": "resolved" if terminal else "open", **({"closedAt": as_timestamp(now)} if terminal else {}),
            "decision": outcome, "decisionNote": note, "updatedAt": _STAMP,
        }, merge=True)
        if terminal:
            tx.set(db.document(f"earnings/{order_id}"), {"status": "voided" if outcome == "upheld" else "approved", "updatedAt": _STAMP}, merge=True)
            if captain is not None and not order.get("approvedAt"):
                tx.update(captain_ref, {"activeJobCount": max(0, captain.get("activeJobCount", 1) - 1),
                                        **({"completedWashes": (captain.get("completedWashes") or 0) + 1} if outcome == "rejected" else {}), "updatedAt": _STAMP})
        legacy = None
        if outcome == "upheld":
            if not review and (restore or (benefit or {}).get("creditPaise")):
                old = wallet.to_dict() or {}
                added = (benefit.get("creditPaise") or 0) if benefit else (order.get("creditUsedPaise") or 0) if restore else 0
                state, _ = change_credits(old, round(now * 1000), add=added)
                tx.set(wallet.reference, {"customerId": uid, "paymentMode": mode, "freeWashes": (old.get("freeWashes") or 0) + int(bool(restore and order.get("freeWashUsed"))),
                                          **state, "updatedAt": _STAMP}, merge=True)
                legacy = (uid, mode)
            if cash and not refund.exists:
                tx.set(refund.reference, {"bookingId": order_id, "customerId": uid, "paymentId": order.get("razorpayPaymentId"),
                                          "amount": cash, "paymentMode": mode, "paymentMerchant": order.get("paymentMerchant") or "trustkeyper",
                                          "status": "queued", "createdAt": _STAMP})
        if review:
            review()
        booking_event(tx, ref, "disputeReviewed", outcome=outcome)
        tx.create(ref.collection("reviews").document(), {"outcome": outcome, "note": note, "reviewer": reviewer, "evidenceReviewed": True, "createdAt": _STAMP})
        return legacy

    legacy = decide(db.transaction())
    if legacy:
        migrate_after_commit(db, *legacy, round(now * 1000))
    return {"ok": True}


def list_refund_requests(db, data):
    status = data.get("status") or "pending"
    if status not in ("pending", "ineligible", "issued", "declined", "all"):
        raise DomainError("invalid-argument", "Choose a refund status.")
    unique = FieldPath.document_id()
    filters = () if status == "all" else (("status", "==", status),)
    rows = query(db, "refundRequests", *filters).order_by("createdAt", direction="DESCENDING").order_by(unique, direction="DESCENDING").limit(30)
    cursor = data.get("cursor")
    if cursor:
        if not isinstance(cursor, dict) or not whole_number(cursor.get("at")):
            raise DomainError("invalid-argument", "Refresh refund requests.")
        uid = checked_id(cursor.get("id"), "Choose a refund request.")
        rows = rows.start_after({"createdAt": as_timestamp(cursor["at"] / 1000), unique: db.document(f"refundRequests/{uid}")})
    snapshots = rows.get()
    fields = ("bookingRef", "paymentMode", "status", "phase", "reason", "amountPaise", "paidValuePaise", "gatewayFeePaise", "calculation")
    requests = []
    for row in snapshots:
        record = row.to_dict()
        requests.append({"id": row.id, "version": snapshot_version(row), **{key: record.get(key) for key in fields},
                         "createdAt": millis(record.get("createdAt")), "note": record.get("note") or "", "couponCode": record.get("couponCode")})
    return {"requests": requests, "nextCursor": {"at": requests[-1]["createdAt"], "id": requests[-1]["id"]} if len(requests) == 30 else None}


def review_refund_request(db, providers, reviewer, data, now):
    identifier = checked_id(data.get("requestId"), "Choose a refund request.")
    decision, expected = data.get("decision"), data.get("expectedVersion")
    note = data.get("note")
    if decision not in ("issue", "decline") or not isinstance(note, str) or not 5 <= js_length(note.strip()) <= 1000 or (
        not isinstance(expected, str) or data.get("confirm") is not True
    ):
        raise DomainError("invalid-argument", "Confirm the refund decision and add a clear review note.")
    note = note.strip()
    ref = db.document(f"refundRequests/{identifier}")
    initial = ref.get().to_dict() or {}
    if not initial:
        raise DomainError("not-found", "This refund request is unavailable.")
    if reviewer["uid"] in (initial.get("customerId"), initial.get("captainId")):
        raise DomainError("permission-denied", "Another authorised reviewer must decide this refund.")
    uid = initial.get("customerId")
    if not uid:
        raise DomainError("failed-precondition", "The Customer account is unavailable for a coupon.")
    order_id = checked_id(initial.get("orderId"), "Choose a refund request.")
    order_ref = db.document(f"orders/{order_id}")
    original = order_ref.get().to_dict() or {}
    if decision == "issue" and initial.get("status") != "issued" and (original.get("pricePaise") or 0) > 0:
        provider = payment_provider(providers, original.get("paymentMode"), original.get("paymentMerchant"))
        payment = provider.payment(original["razorpayPaymentId"])
        if payment.get("status") != "captured" or payment.get("id") != original.get("razorpayPaymentId") or (
            payment.get("order_id") != original.get("razorpayOrderId") or payment.get("amount") != original["pricePaise"]
            or payment.get("currency") != "INR" or (payment.get("amount_refunded") or 0) > 0
        ):
            raise DomainError("failed-precondition", "The original payment is not available to back a coupon. Review any bank refund first.")
    value = token_hex(8).upper()
    code = f"WK-{value[:8]}-{value[8:]}"
    coupon = db.document(f"coupons/{coupon_id(code)}")
    status = "issued" if decision == "issue" else "declined"

    @firestore.transactional
    def decide(tx):
        snapshot = ref.get(transaction=tx)
        request = snapshot.to_dict() or {}
        order = order_ref.get(transaction=tx).to_dict() or {}
        bank = db.document(f"refunds/{order_id}").get(transaction=tx)
        profile = db.document(f"users/{uid}").get(transaction=tx).to_dict() or {}
        if request.get("status") == status:
            return {"ok": True, **({"couponId": request.get("couponId"), "alreadyIssued": True} if decision == "issue" else {})}
        if not valid_customer(profile):
            raise DomainError("failed-precondition", "The Customer account is unavailable for a coupon. Review the account before deciding.")
        if not request or not order or request.get("customerId") != uid or order.get("customerId") != uid or (
            order.get("status") not in ("cancelled", "disputeUpheld") or order.get("paymentStatus") != "captured" or bank.exists
            or order.get("refundStatus") not in ("none", None)
        ):
            raise DomainError("failed-precondition", "The booking or its refund needs a manual financial review.")
        if expected != snapshot_version(snapshot) or request.get("status") not in ("pending", "ineligible"):
            raise DomainError("aborted", "This refund request changed. Refresh before deciding.")
        amount = request.get("amountPaise")
        if request.get("calculation") == "couponByTime" and coupon_benefit(order, seconds(request.get("requestedAt")), request.get("serviceFailure") is True)["couponPaise"] != amount:
            raise DomainError("failed-precondition", "The refund calculation changed. Review the booking before issuing a coupon.")
        coupon_fields, order_fields = {}, {}
        if decision == "issue":
            if not money(amount) or amount <= 0:
                raise DomainError("failed-precondition", "There is no eligible value to issue as a coupon.")
            tx.create(coupon, {"code": code, "customerId": uid, "paymentMode": request["paymentMode"], "status": "active",
                               "faceValuePaise": amount, "availablePaise": amount, "reservedPaise": 0, "spentPaise": 0, "expiredPaise": 0,
                               "useRule": "singleUse", "unusedRule": "forfeit", "issuedAt": as_timestamp(now),
                               "expiresAt": as_timestamp(credit_expiry(round(now * 1000)) / 1000), "source": "refundRequest",
                               "sourceRequestId": identifier, "sourceOrderId": order_id})
            coupon_fields = {"couponId": coupon.id, "couponCode": code}
            order_fields = {"refundCouponId": coupon.id}
        tx.update(ref, {**coupon_fields, "status": status, "note": note, "reviewer": reviewer, "reviewedAt": _STAMP, "updatedAt": _STAMP})
        tx.update(order_ref, {**order_fields, "refundRequestStatus": status, "refundDecisionNote": note, "updatedAt": _STAMP})
        tx.create(ref.collection("reviews").document(), {"decision": decision, "note": note, "reviewer": reviewer, "createdAt": _STAMP})
        notice = hashlib.sha256(f"refund-coupon:{identifier}:{status}".encode()).hexdigest()
        tx.set(db.document(f"notifications/{notice}"), {
            "recipientId": uid, "role": "customer", "orderId": order_id, "category": "payments", "kind": "refundCoupon",
            "title": "Your refund coupon is ready" if status == "issued" else "Refund request reviewed",
            "body": "Open Coupons to view your private, single-use coupon." if status == "issued" else note, "read": False, "createdAt": _STAMP,
        })
        return {"ok": True, **({"couponId": coupon.id} if decision == "issue" else {})}

    return decide(db.transaction())


def _identity_for_phone(phone):
    try:
        return admin_auth.get_user_by_phone_number(phone).uid
    except admin_auth.UserNotFoundError:
        return None


def list_deletion_requests(db, data):
    status = data.get("status")
    if status and status not in ("all", "new", "acknowledged", "verified", "processing", "completed", "declined"):
        raise DomainError("invalid-argument", "Choose a request status.")
    field = FieldPath.document_id()
    filters = (("status", "==", status),) if status and status != "all" else ()
    rows = query(db, "accountDeletionRequests", *filters).order_by(field)
    if data.get("cursor"):
        cursor = data["cursor"]
        if not isinstance(cursor, str) or not re.fullmatch(r"[a-f0-9]{64}", cursor):
            raise DomainError("invalid-argument", "Refresh the request list.")
        rows = rows.start_after({field: db.document(f"accountDeletionRequests/{cursor}")})
    snapshots = rows.limit(31).get()
    result = []
    for row in snapshots[:30]:
        values = row.to_dict()
        result.append({"id": row.id, **{key: millis(value) if isinstance(value, datetime) else value for key, value in values.items()}})
    return {"requests": result, "nextCursor": snapshots[29].id if len(snapshots) > 30 else None}


def review_deletion_request(db, evidence, reviewer, data, now, *, identity_for_phone=_identity_for_phone):
    identifier, version, status, note = data.get("id"), data.get("version"), data.get("status"), data.get("note")
    if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{64}", identifier) or not whole_number(version) or (
        status not in ("acknowledged", "verified", "completed", "declined") or not isinstance(note, str)
        or js_length(note.strip()) < 5 or js_length(note) > 1000
    ):
        raise DomainError("invalid-argument", "Select a request and record your review note.")
    ref = db.document(f"accountDeletionRequests/{identifier}")
    lease = str(uuid4())
    verified = None
    if status == "verified":
        request = ref.get().to_dict()
        if request is None:
            raise DomainError("not-found", "Request not found.")
        verified = identity_for_phone(request["phone"])
    note = note.strip()

    @firestore.transactional
    def record(tx):
        request = ref.get(transaction=tx).to_dict()
        if request is None:
            raise DomainError("not-found", "Request not found.")
        if request.get("version") != version:
            raise DomainError("aborted", "This request changed. Refresh before reviewing.")
        current = request.get("status")
        if current in ("completed", "declined"):
            raise DomainError("failed-precondition", "This request is already closed.")
        if seconds(request.get("leaseUntil")) > now:
            raise DomainError("aborted", "Cleanup is already running. Refresh shortly.")
        patch = {"status": "processing" if status == "completed" else status, "version": version + 1,
                 "reviewer": reviewer["email"], "note": note, "updatedAt": as_timestamp(now)}
        if status == "verified":
            if current not in ("acknowledged", "verified", "processing") or data.get("ownershipConfirmed") is not True:
                raise DomainError("failed-precondition", "Acknowledge first, contact the registered number and confirm ownership. Never ask for an SMS code.")
            patch.update({"verifiedBy": reviewer["email"], "verifiedUid": verified, "verifiedAt": as_timestamp(now)})
        if status == "completed":
            if current not in ("verified", "processing") or not request.get("verifiedBy") or now - seconds(request.get("verifiedAt")) > 7 * 86400 or data.get("confirmDeletion") is not True:
                raise DomainError("failed-precondition", "Verify ownership first, then explicitly confirm permanent deletion.")
            patch.update({"lease": lease, "leaseUntil": as_timestamp(now + 240)})
        if status == "acknowledged" and current != "new":
            raise DomainError("failed-precondition", "Only new requests can be acknowledged.")
        if status == "declined":
            patch["closedAt"] = as_timestamp(now)
        tx.update(ref, patch)
        tx.create(ref.collection("reviews").document(), {"reviewer": reviewer["email"], "action": status, "note": note, "createdAt": as_timestamp(now)})
        return request

    request = record(db.transaction())
    if status != "completed":
        return {"ok": True}
    try:
        uid = identity_for_phone(request["phone"])
        if uid != request.get("verifiedUid"):
            raise DomainError("failed-precondition", "This number now has a different account. Verify ownership again.")
        if uid:
            profile = db.document(f"users/{uid}")
            user = profile.get().to_dict() or {}
            if user.get("phone") != request["phone"] and not user.get("deletionStatus"):
                raise DomainError("failed-precondition", "Registered account details changed. Verify ownership again.")
            for role in ("customer", "captain") if request.get("role") == "both" else (request.get("role"),):
                current = profile.get().to_dict() or {}
                if current.get("deletionStatus") == "completed":
                    break
                if (current.get("deletedRoles") or {}).get(role) or (current.get("roles") is not None and role not in current["roles"]):
                    continue
                delete_account(db, evidence, uid, {"role": role, "confirm": True}, now)
        ref.update({"status": "completed", "closedAt": as_timestamp(now), "updatedAt": as_timestamp(now),
                    "lease": _DELETE, "leaseUntil": _DELETE, "version": firestore.Increment(1)})
    except Exception:
        ref.update({"lease": _DELETE, "leaseUntil": _DELETE})
        raise
    return {"ok": True}
