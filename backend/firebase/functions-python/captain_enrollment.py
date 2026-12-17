"""Captain payout details, training, and application submission."""

import re
from uuid import uuid4

from firebase_admin import firestore

from booking_policy import wire_json
from dispatch import as_timestamp, seconds
from evidence import IMAGE_TYPES, media_accepted
from locations import DomainError, area_policy, bounded_text, document_hash, finite_number, js_length, operations_config, valid_position, whole_number

_STAMP = firestore.SERVER_TIMESTAMP
_DELETE = firestore.DELETE_FIELD
_QUIZ = "wash-safety-1"
_ANSWERS = (0, 0, 1, 0, 0)
_UPI = re.compile(r"[A-Za-z0-9._-]+@[A-Za-z0-9.-]+")


def training_config(config):
    settings = config.get("training") or {}
    if settings.get("enabled") is False:
        raise DomainError("failed-precondition", "Training and quizzes are currently disabled. Your application requires admin approval.")
    videos = settings.get("videos")
    if not settings.get("version") or not isinstance(videos, list) or len(videos) != 3 or any(
        not isinstance(v, dict) or not isinstance(v.get("url"), str) or not v["url"].startswith("https://")
        or not finite_number(v.get("seconds")) or not 10 <= v["seconds"] <= 3600 for v in videos
    ):
        raise DomainError("failed-precondition", "Approved training videos are awaiting publication.")
    return settings


def start_training(db, uid, data, now):
    training = training_config(operations_config(db))
    index = data.get("index")
    if not whole_number(index) or not 0 <= index <= 2:
        raise DomainError("invalid-argument", "Choose a training video.")
    index = int(index)
    video, session = training["videos"][index], str(uuid4())
    captain = db.document(f"captains/{uid}")
    ref = captain.collection("training").document(str(index))

    @firestore.transactional
    def start(tx):
        profile = captain.get(transaction=tx)
        prior = ref.get(transaction=tx).to_dict() or {}
        if not profile.exists:
            raise DomainError("failed-precondition", "Complete your Captain profile first.")
        watched = min(prior.get("watchedSeconds") or 0, video["seconds"]) if prior.get("version") == training["version"] else 0
        tx.set(ref, {"version": training["version"], "session": session, "watchedSeconds": watched, "positionSeconds": watched,
                     "lastHeartbeatAt": as_timestamp(now), "expiresAt": as_timestamp(now + 21600)})
        return watched

    return {"watchedSeconds": start(db.transaction()), "session": session, "version": training["version"], **video}


def record_training_progress(db, uid, data, now):
    training = training_config(operations_config(db))
    index, position = data.get("index"), data.get("positionSeconds")
    if not whole_number(index) or not 0 <= index <= 2 or not finite_number(position) or position < 0:
        raise DomainError("invalid-argument", "Invalid training progress.")
    index = int(index)
    captain = db.document(f"captains/{uid}")
    ref = captain.collection("training").document(str(index))

    @firestore.transactional
    def heartbeat(tx):
        previous = ref.get(transaction=tx).to_dict() or {}
        profile = captain.get(transaction=tx).to_dict()
        if profile is None or not previous or previous.get("session") != data.get("session") or previous.get("version") != training["version"] or seconds(previous.get("expiresAt")) < now:
            raise DomainError("failed-precondition", "Reopen this training video to continue.")
        elapsed = max(0, now - seconds(previous.get("lastHeartbeatAt")))
        advanced = max(0, position - previous["positionSeconds"])
        duration = training["videos"][index]["seconds"]
        credit = min(advanced, elapsed, 15) if advanced <= elapsed + 2 else 0
        watched = min(duration, previous["watchedSeconds"] + credit)
        done = watched >= duration - 2 and position >= duration - 2
        videos = list(profile.get("trainingVideos") or []) if profile.get("trainingVersion") == training["version"] else []
        if done and index not in videos:
            videos.append(index)
        tx.update(ref, {"watchedSeconds": watched, "positionSeconds": min(position, duration), "lastHeartbeatAt": as_timestamp(now), "completed": done})
        result = {"trainingVersion": training["version"], "trainingVideos": videos}
        result.update({"trainingCompletedAt": as_timestamp(now)} if len(videos) == 3 else {"trainingCompletedAt": _DELETE, "quizPassedAt": _DELETE})
        tx.update(captain, result)
        return {"watchedSeconds": watched, "completed": done}

    return heartbeat(db.transaction())


def submit_quiz(db, uid, data, now):
    training = training_config(operations_config(db))
    answers = data.get("answers")
    if data.get("version") != _QUIZ or not isinstance(answers, list) or len(answers) != 5 or any(type(answer) not in (int, float) or answer not in (0, 1) for answer in answers):
        raise DomainError("invalid-argument", "Reopen the quiz and answer all five questions.")
    ref = db.document(f"captains/{uid}")

    @firestore.transactional
    def grade(tx):
        captain = ref.get(transaction=tx).to_dict() or {}
        if not captain.get("trainingCompletedAt") or captain.get("trainingVersion") != training["version"] or len(set(captain.get("trainingVideos") or [])) != 3:
            raise DomainError("failed-precondition", "Finish the approved training videos before taking the quiz.")
        if now - seconds(captain.get("quizAttemptAt")) < 10:
            raise DomainError("resource-exhausted", "Please wait a moment before trying the quiz again.")
        score = sum(expected == actual for expected, actual in zip(_ANSWERS, answers, strict=True))
        passed = score >= 4
        tx.update(ref, {"quizVersion": _QUIZ, "quizScore": score, "quizAttemptAt": as_timestamp(now),
                        "quizPassedAt": as_timestamp(now) if passed else _DELETE})
        tx.create(ref.collection("trainingAttempts").document(), {
            "version": _QUIZ, "trainingVersion": training["version"], "answers": answers, "score": score, "passed": passed, "createdAt": _STAMP,
        })
        return {"score": score, "passed": passed}

    return grade(db.transaction())


def save_payout(db, uid, data, authenticated_at, now):
    method = data.get("method")
    if method == "upi":
        address = bounded_text(data.get("upi"), 3, 100, "payout UPI")
        if not _UPI.fullmatch(address):
            raise DomainError("invalid-argument", "Check your UPI ID.")
        payout = {"method": "upi", "upi": address}
    elif method == "bank":
        account = bounded_text(data.get("accountNumber"), 9, 18, "bank account").replace(" ", "")
        if not re.fullmatch(r"[0-9]{9,18}", account):
            raise DomainError("invalid-argument", "Check your account number.")
        payout = {"method": "bank", "accountNumber": account}
    else:
        raise DomainError("invalid-argument", "Choose UPI or bank account.")
    ref = db.document(f"captains/{uid}")

    @firestore.transactional
    def save(tx):
        captain = ref.get(transaction=tx).to_dict()
        if captain is None:
            raise DomainError("failed-precondition", "Complete your Captain account first.")
        if captain.get("approved") and (not finite_number(authenticated_at) or not -60 <= now - authenticated_at <= 300):
            raise DomainError("failed-precondition", "Verify the code sent to your current mobile number before changing payouts.")
        tx.update(ref, {"payout": {**payout, "status": "pendingVerification"}, "upi": payout.get("upi", ""), "updatedAt": _STAMP})
        if captain.get("approved"):
            notice_id = document_hash(f"{uid}:payout:{wire_json(payout)}")
            tx.set(db.document(f"notifications/{notice_id}"), {
                "recipientId": uid, "role": "captain", "kind": "upiChanged", "category": "money", "title": "Payout details updated",
                "body": "Your new payout details are saved for verification.", "read": False, "createdAt": _STAMP,
            })

    save(db.transaction())
    return {"ok": True, "status": "pendingVerification"}


def submit_application(db, evidence, uid, data):
    config = operations_config(db)
    ref = db.document(f"captains/{uid}")
    current = ref.get().to_dict() or {}
    if current.get("deactivated"):
        raise DomainError("permission-denied", "This Captain account was closed by WashKrew. Contact info@washkrew.com.")
    requested = data.get("societyIds") or []
    if not isinstance(requested, list) or any(not isinstance(item, str) for item in requested):
        raise DomainError("invalid-argument", "Choose available societies.")
    societies = list(dict.fromkeys(requested))
    if not area_policy(config):
        allowed = {entry["id"] for entry in config.get("societies") or [] if entry.get("active")}
        if not 1 <= len(societies) <= 10 or not allowed.issuperset(societies):
            raise DomainError("invalid-argument", "Choose available societies.")
    if not current.get("name") or js_length(current["name"].strip()) < 2:
        raise DomainError("failed-precondition", "Complete your name before submitting your application.")
    coverage = current.get("serviceArea") or {}
    radius = coverage.get("radiusKm")
    if area_policy(config) and (not valid_position(coverage.get("center")) or not finite_number(radius) or not 1 <= radius <= 10):
        raise DomainError("failed-precondition", "Choose your serving area and working hours first.")
    payout = current.get("payout")
    if payout is None:
        payout = {"method": "upi", "upi": bounded_text(data.get("upi"), 3, 100, "payout UPI"), "status": "pendingVerification"}
    if payout.get("method") == "upi" and not _UPI.fullmatch(payout.get("upi") or ""):
        raise DomainError("invalid-argument", "Check your UPI ID.")
    for kind in ("aadhaar", "selfie"):
        if not media_accepted(evidence.metadata(f"kyc/{uid}/{kind}.jpg"), IMAGE_TYPES, 8):
            raise DomainError("failed-precondition", "Upload your identity and selfie.")

    @firestore.transactional
    def submit(tx):
        profile = ref.get(transaction=tx).to_dict() or {}
        if profile.get("approved") or profile.get("kycStatus") not in ("notSubmitted", "changesRequested"):
            raise DomainError("failed-precondition", "Your application is already under review.")
        if (config.get("training") or {}).get("required"):
            training = training_config(config)
            if profile.get("trainingVersion") != training["version"] or not profile.get("trainingCompletedAt") or not profile.get("quizPassedAt"):
                raise DomainError("failed-precondition", "Finish the approved training videos and quiz first.")
        tx.update(ref, {"requestedSocietyIds": societies, "payout": payout, "upi": payout.get("upi", ""),
                        "paymentMode": config["paymentMode"], "kycStatus": "underReview", "submittedAt": _STAMP, "updatedAt": _STAMP})

    submit(db.transaction())
    return {"status": "underReview"}
