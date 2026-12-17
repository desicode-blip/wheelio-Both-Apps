"""Role-scoped account registration, invitations, and recoverable deletion."""

import logging
import re
from uuid import uuid4

from firebase_admin import auth as admin_auth, firestore

from credits import coupon_balance, wallet_credits, wallet_ref
from dispatch import as_timestamp, query, seconds, signal
from locations import DomainError, area_policy, bounded_text, finite_number, js_length

_STAMP = firestore.SERVER_TIMESTAMP
_DELETE = firestore.DELETE_FIELD
_OPEN = ("pendingPayment", "scheduled", "searching", "onTheWay", "washing", "photosReady", "disputed")
_REFERENCES = (
    ("walletTopups", "customerId", False), ("paymentOrders", "customerId", False), ("washRequests", "customerId", True),
    ("coupons", "customerId", False), ("couponReservations", "customerId", False), ("refundRequests", "customerId", False),
    ("couponMigrations", "customerId", False), ("couponMigrationIssues", "customerId", False), ("payments", "customerId", False),
    ("refunds", "customerId", False), ("earnings", "captainId", False), ("payoutRecords", "captainId", False),
    ("supportTickets", "customerId", False), ("notifications", "recipientId", True), ("deviceTokens", "uid", True),
    ("addressRequests", "customerId", True), ("documentDownloads", "customerId", True),
)


def batch_update(db, writes):
    batch, count = db.batch(), 0
    for ref, fields in writes:
        if fields is None:
            batch.delete(ref)
        else:
            batch.update(ref, fields)
        count += 1
        if count == 400:
            batch.commit()
            batch, count = db.batch(), 0
    if count:
        batch.commit()


def _roles(profile, captain_exists):
    roles = profile.get("roles")
    return (["customer", "captain"] if captain_exists else ["customer"]) if roles is None else roles


def _protect_customer_finances(db, tx, uid, now):
    topups = query(db, "walletTopups", ("customerId", "==", uid)).get(transaction=tx)
    wallet = wallet_ref(db, uid, "live").get(transaction=tx).to_dict() or {}
    coupons = query(db, "coupons", ("customerId", "==", uid)).get(transaction=tx)
    requests = query(db, "refundRequests", ("customerId", "==", uid)).get(transaction=tx)
    config = db.document("config/operations").get(transaction=tx).to_dict() or {}
    for row in requests:
        request = row.to_dict()
        if request.get("paymentMode") == "live" and request.get("status") == "pending":
            raise DomainError("failed-precondition", "Resolve your pending refund requests before deleting this account.")
    for row in coupons:
        coupon = row.to_dict()
        if coupon.get("paymentMode") == "live":
            balance, _ = coupon_balance(coupon, round(now * 1000))
            if balance["reservedPaise"] > 0 or balance["availablePaise"] > 0:
                raise DomainError("failed-precondition", "Use your remaining refund coupons or contact support before deleting this account.")
    topups = [row.to_dict() for row in topups]
    if any(topup.get("paymentStatus") != "captured" and seconds(topup.get("paymentExpiresAt")) > now for topup in topups):
        raise DomainError("failed-precondition", "Check your pending wallet payment before deleting this account.")
    value = wallet_credits(wallet, round(now * 1000))["creditPaise"]
    if (config.get("paymentBalanceMode") == "refundCouponsV1" and (value > 0 or (wallet.get("freeWashes") or 0) > 0)) or (
        value > 0 and any(topup.get("status") == "credited" for topup in topups)
    ):
        raise DomainError("failed-precondition", "Resolve your remaining prepaid value with support before deleting this account.")


def delete_account(db, evidence, uid, data, now, *, preserve_identity=False, delete_user=admin_auth.delete_user):
    role = "customer" if data.get("role") is None else data["role"]
    if role not in ("customer", "captain"):
        raise DomainError("invalid-argument", "Choose the app account to delete.")
    if data.get("confirm") is not True:
        raise DomainError("invalid-argument", "Confirm account deletion first.")
    user_ref, captain_ref = db.document(f"users/{uid}"), db.document(f"captains/{uid}")
    attempt = str(uuid4())

    @firestore.transactional
    def prepare(tx):
        profile = user_ref.get(transaction=tx).to_dict()
        captain = captain_ref.get(transaction=tx)
        if profile is None:
            raise DomainError("failed-precondition", "This account is not available.")
        if profile.get("deletionStatus") == "completed":
            return {"completed": True, "identityDeleted": True}
        if (profile.get("deletedRoles") or {}).get(role) and profile.get("deletingRole") != role:
            return {"completed": True, "identityDeleted": False}
        field = "customerId" if role == "customer" else "captainId"
        orders = query(db, "orders", (field, "==", uid)).get(transaction=tx)
        if any(row.to_dict().get("status") in _OPEN for row in orders):
            raise DomainError("failed-precondition", "Finish or cancel your open bookings and resolve reports before deleting your account.")
        if role == "customer":
            _protect_customer_finances(db, tx, uid, now)
        if seconds(profile.get("deletionLeaseUntil")) > now:
            raise DomainError("aborted", "Account removal is finishing. Try again shortly.")
        if profile.get("deletingRole") not in (None, role):
            raise DomainError("failed-precondition", "Wait for the other app account deletion to finish.")
        remaining = [value for value in _roles(profile, captain.exists) if value != role]
        started = profile.get("deletionStartedAt") or as_timestamp(now)
        tx.update(user_ref, {"deletingRole": role, "deletionStartedAt": started, "deletionAttempt": attempt,
                             "deletionLeaseUntil": as_timestamp(now + 180), "updatedAt": _STAMP,
                             **({"deletionStatus": "pending"} if not remaining else {})})
        if role == "captain" and captain.exists:
            tx.update(captain_ref, {"approved": False, "online": False, "deletionStatus": "pending", "updatedAt": _STAMP})
        return {"remaining": remaining, "started": started}

    deletion = prepare(db.transaction())
    if deletion.get("completed"):
        return {"ok": True, "deleted": True, "role": role, "identityDeleted": deletion["identityDeleted"]}
    remaining = deletion["remaining"]
    try:
        _remove_account_records(db, evidence, uid, role, remaining, captain_ref)
        if not remaining and not preserve_identity:
            try:
                delete_user(uid)
            except admin_auth.UserNotFoundError:
                pass

        @firestore.transactional
        def finish(tx):
            current = user_ref.get(transaction=tx).to_dict() or {}
            if current.get("deletionAttempt") != attempt:
                raise DomainError("aborted", "Account removal is finishing. Try again shortly.")
            if remaining:
                tx.update(user_ref, {
                    "roles": remaining, f"deletedRoles.{role}": as_timestamp(now), "deletingRole": _DELETE, f"{role}PhotoPath": _DELETE,
                    f"{role}PushEnabled": False, f"notificationPreferences.{role}": _DELETE, f"{role}Name": _DELETE,
                    "deletionStartedAt": _DELETE, "deletionAttempt": _DELETE, "deletionLeaseUntil": _DELETE, "updatedAt": _STAMP,
                    **({"savedPlaces": _DELETE, "freeWashes": _DELETE} if role == "customer" else {}),
                })
            else:
                tx.set(user_ref, {"deletionStatus": "completed", "deletionStartedAt": deletion["started"],
                                  "deletedAt": as_timestamp(now), "updatedAt": _STAMP})

        finish(db.transaction())
        return {"ok": True, "deleted": True, "role": role, "identityDeleted": not remaining and not preserve_identity}
    except Exception:
        @firestore.transactional
        def release(tx):
            latest = user_ref.get(transaction=tx).to_dict() or {}
            if latest.get("deletionAttempt") == attempt:
                tx.update(user_ref, {"deletionAttempt": _DELETE, "deletionLeaseUntil": _DELETE})

        try:
            release(db.transaction())
        except Exception as error:
            logging.error("Account cleanup lease could not be released (%s)", type(error).__name__)
        raise


def _remove_account_records(db, evidence, uid, role, remaining, captain_ref):
    personal = {
        "customerId": {
            "customerId": None, "customerFirstName": "Former customer", "plate": "", "tower": "", "floor": "", "parking": "", "note": "",
            "customerPhotos": {}, "customerMedia": {}, "customerDeletedAt": _STAMP,
        },
        "captainId": {
            "captainId": None, "captain": {"id": "deleted", "name": "Former captain", "rating": 0, "washes": 0}, "captainDeletedAt": _STAMP,
        },
    }
    role_field = "customerId" if role == "customer" else "captainId"
    for field, fields in personal.items():
        if remaining and field != role_field:
            continue
        orders = query(db, "orders", (field, "==", uid)).get()
        for offset in range(0, len(orders), 20):
            group = orders[offset:offset + 20]
            if field == "customerId":
                for row in group:
                    evidence.delete_prefix(f"orders/{row.id}/customer/")
                    evidence.delete_prefix(f"orders/{row.id}/problems/")
            batch_update(db, ((row.reference, fields) for row in group))
    for collection, field, remove in _REFERENCES:
        rows = query(db, collection, (field, "==", uid)).stream()
        selected = (row for row in rows if not remaining or (
            (row.to_dict().get("role") or "customer") == role if collection in ("notifications", "deviceTokens", "supportTickets") else field == role_field
        ))
        fields = None if remove else {field: None, "accountDeletedAt": _STAMP, **({"note": ""} if collection in ("supportTickets", "refundRequests") else {})}
        batch_update(db, ((row.reference, fields) for row in selected))
    evidence.delete_prefix(f"profiles/{uid}/{role}.jpg")
    if role == "captain":
        captain = captain_ref.get().to_dict() or {}
        evidence.delete_prefix(f"kyc/{uid}/")
        evidence.delete_prefix(f"identity/{uid}/")
        key = captain.get("kycKey")
        if isinstance(key, str) and re.fullmatch(r"inv_[a-f0-9]{24}", key):
            evidence.delete_prefix(f"kyc/{key}/")
        for name in ("identityChecks", "jobOffers"):
            snapshots = query(db, name, ("captainId", "==", uid)).get()
            batch_update(db, ((row.reference, None) for row in snapshots))
        db.recursive_delete(captain_ref)
        db.recursive_delete(db.document(f"captainApplications/{uid}"))
    else:
        batch_update(db, ((wallet_ref(db, uid, "test"), None), (wallet_ref(db, uid, "live"), None),
                          (db.document(f"customerState/{uid}"), None)))
    if not remaining:
        evidence.delete_prefix(f"profiles/{uid}/")
        db.document(f"supportState/{uid}").delete()


def resume_pending_deletions(db, evidence, now):
    pending = query(db, "users", ("deletingRole", "in", ("customer", "captain"))).limit(2).get()
    for row in pending:
        user = row.to_dict()
        if seconds(user.get("deletionLeaseUntil")) > now:
            continue
        try:
            delete_account(db, evidence, row.id, {"confirm": True, "role": user["deletingRole"]}, now)
        except DomainError:
            continue


def invite_ref(db, role, phone):
    return db.document(f"adminInvites/{role}_{phone}")


def captain_welcome(tx, db, uid, record, identity):
    payroll = record.get("employment") == "payroll"
    tx.create(db.document(f"notifications/{identity}"), {
        "recipientId": uid, "role": "captain", "category": "account", "kind": "applicationReview",
        "title": "You’re approved! Welcome to WashKrew",
        "body": "Open WashKrew Captain to see the jobs planned for you." if payroll else
                "Open WashKrew Captain, confirm your area and hours, and go online to get jobs near you.",
        "read": False, "createdAt": _STAMP,
    })


def write_captain(tx, db, uid, record, reviewer, review_id, config, *, notify=True):
    ref = db.document(f"captains/{uid}")
    area = record.get("serviceArea")
    tx.set(ref, {
        **record, **({"serviceArea": {**area, "updatedAt": _STAMP}} if area else {}),
        "addedByAdmin": {**(record.get("addedByAdmin") or {}), "at": _STAMP}, "payoutReviewedAt": _STAMP,
        "approvedAt": _STAMP, "reviewedAt": _STAMP, "createdAt": _STAMP, "updatedAt": _STAMP,
    })
    tx.create(ref.collection("applicationReviews").document(review_id), {
        "decision": "approve", "reason": "Added and approved by WashKrew admin.", "issues": [], "societyIds": record.get("societyIds") or [],
        "reviewer": reviewer, "addedByAdmin": True, "identityReviewed": True, "payoutReviewed": True, "createdAt": _STAMP,
    })
    if notify:
        captain_welcome(tx, db, uid, record, review_id)
    if area_policy(config) and area:
        signal(db, tx)


def _invite_link(db, tx, role, invite):
    if role != "captain" or not (invite or {}).get("captainId"):
        return None
    temp = invite["captainId"]
    ref = db.document(f"captains/{temp}")
    return {
        "temp": ref.get(transaction=tx), "reviews": ref.collection("applicationReviews").get(transaction=tx),
        "jobs": query(db, "orders", ("captainId", "==", temp)).limit(400).get(transaction=tx),
        "leave": query(db, "payrollLeave", ("captainId", "==", temp)).limit(100).get(transaction=tx),
        "regulars": query(db, "payrollCustomers", ("regularCaptains", "array_contains", temp)).limit(200).get(transaction=tx),
    }


def _apply_invite(db, tx, uid, role, invite, link, captain, config):
    record = invite.to_dict()
    tx.delete(invite.reference)
    audit = {}
    if link and link["temp"].exists:
        temp = link["temp"]
        values = {key: value for key, value in temp.to_dict().items() if key not in ("pendingSignIn", "createdAt")}
        if not captain.exists:
            values["createdAt"] = temp.to_dict().get("createdAt") or _STAMP
        tx.set(captain.reference, {**values, "phone": record["phone"], "linkedAt": _STAMP, "linkedFrom": temp.id, "updatedAt": _STAMP}, merge=True)
        for review in link["reviews"]:
            tx.set(captain.reference.collection("applicationReviews").document(review.id), review.to_dict())
            tx.delete(review.reference)
        for job in link["jobs"]:
            summary = job.to_dict().get("captain")
            tx.update(job.reference, {"captainId": uid, **({"captain": {**summary, "id": uid}} if summary else {}), "updatedAt": _STAMP})
        for leave in link["leave"]:
            fields = leave.to_dict()
            tx.set(db.document(f"payrollLeave/{uid}_{fields['day']}"), {**fields, "captainId": uid})
            tx.delete(leave.reference)
        for customer in link["regulars"]:
            current = customer.to_dict()
            regular = {key: {**item, "captainId": uid} if item.get("captainId") == temp.id else item
                       for key, item in (current.get("regular") or {}).items()}
            tx.update(customer.reference, {"regular": regular, "regularCaptains": [
                uid if value == temp.id else value for value in current.get("regularCaptains") or []
            ], "updatedAt": _STAMP})
        tx.delete(temp.reference)
        captain_welcome(tx, db, uid, values, str(uuid4()))
        audit = {"linkedFrom": temp.id, "jobsMoved": len(link["jobs"])}
    elif role == "captain" and not captain.exists and record.get("captain"):
        reviewer = record.get("reviewer") or {"email": record.get("createdBy")}
        write_captain(tx, db, uid, {**record["captain"], "phone": record["phone"]}, reviewer, str(uuid4()), config)
    tx.create(db.collection("adminAdditions").document(), {"kind": role, "accountId": uid, "inviteUsed": True, **audit, "createdAt": _STAMP})


def link_payroll_customer(db, uid, phone):
    matches = query(db, "payrollCustomers", ("phone", "==", phone)).limit(1).get()
    if not matches:
        return
    match = matches[0]
    if match.to_dict().get("appUid") == uid:
        return

    @firestore.transactional
    def link(tx):
        user = db.document(f"users/{uid}").get(transaction=tx)
        tx.update(match.reference, {"appUid": uid, "appLinkedAt": _STAMP})
        if user.exists:
            tx.update(user.reference, {"payrollCustomerId": match.id})

    link(db.transaction())
    jobs = query(db, "orders", ("payrollCustomerId", "==", match.id)).limit(1000).get()
    batch_update(db, ((row.reference, {"appCustomerId": uid}) for row in jobs if row.to_dict().get("appCustomerId") != uid))


def register_account(db, evidence, uid, token, data, now):
    role = data.get("role")
    if role not in ("customer", "captain"):
        raise DomainError("invalid-argument", "Invalid account type.")
    name = bounded_text(data.get("name") if data.get("name") is not None else "", 0, 80, "your name")
    phone = token["phone_number"]
    ref, captain_ref = db.document(f"users/{uid}"), db.document(f"captains/{uid}")
    previous = ref.get().to_dict() or {}

    def recent(since):
        auth_at = token.get("auth_time")
        return finite_number(auth_at) and now - 300 <= auth_at <= now + 60 and auth_at >= int(seconds(since))

    resumed = bool(previous.get("deletingRole"))
    fresh_message = "Log in with a fresh SMS code to create this app account again."
    if resumed:
        if not recent(previous.get("deletionStartedAt") or previous.get("updatedAt")):
            raise DomainError("failed-precondition", fresh_message)
        delete_account(db, evidence, uid, {"confirm": True, "role": previous["deletingRole"]}, now, preserve_identity=True)

    @firestore.transactional
    def register(tx):
        profile = ref.get(transaction=tx)
        captain = captain_ref.get(transaction=tx)
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        invite = invite_ref(db, role, phone).get(transaction=tx)
        invited = invite.to_dict() or {}
        link = _invite_link(db, tx, role, invited)
        using_invite = invite.exists and (role != "captain" or not captain.exists or (link and link["temp"].exists))
        old = profile.to_dict() or {}
        reset = old.get("deletionStatus") == "completed"
        deleted = (old.get("deletedRoles") or {}).get(role)
        if old.get("deletingRole") or old.get("deletionStatus") == "pending":
            raise DomainError("failed-precondition", "Account removal is finishing. Try again shortly.")
        if (reset and not resumed and not recent(old.get("deletedAt"))) or (deleted and not recent(deleted)):
            raise DomainError("failed-precondition", fresh_message)
        roles = _roles(old, captain.exists) if profile.exists and not reset else []
        new_role = role not in roles or bool(deleted)
        role_name_key = f"{role}Name"
        current_captain = captain.to_dict() or {}
        role_name = name or ((invited.get("name") or "") if new_role and using_invite else (
            "" if new_role else old.get(role_name_key) or (current_captain.get("name") if role == "captain" else old.get("name")) or ""
        ))
        fields = {"phone": phone, "roles": list(dict.fromkeys([*roles, role])), role_name_key: role_name, "updatedAt": _STAMP}
        if not profile.exists or reset:
            tx.set(ref, {**fields, "name": role_name, "email": token.get("email") or "", "freeWashes": 0, "createdAt": _STAMP})
        else:
            legacy_names = {}
            if "customer" in roles and "customerName" not in old:
                legacy_names["customerName"] = old.get("name") or ""
            if "captain" in roles and "captainName" not in old:
                legacy_names["captainName"] = current_captain.get("name") or old.get("name") or ""
            tx.update(ref, {**legacy_names, **fields, **({"name": name} if name and all(value == role for value in roles) else {}),
                            f"deletedRoles.{role}": _DELETE})
        if using_invite:
            _apply_invite(db, tx, uid, role, invite, link, captain, config)
        elif role == "captain" and not captain.exists:
            tx.set(captain_ref, {"name": role_name, "phone": phone, "approved": False, "kycStatus": "notSubmitted", "online": False,
                                 "societyIds": [], "rating": 0, "ratingCount": 0, "completedWashes": 0, "activeJobCount": 0,
                                 "paymentMode": config.get("paymentMode") or "test", "createdAt": _STAMP, "updatedAt": _STAMP})
        elif role == "captain" and (name or (js_length(role_name.strip()) >= 2 and js_length((current_captain.get("name") or "").strip()) < 2)):
            tx.update(captain_ref, {"name": name or role_name, "updatedAt": _STAMP})
        return {"uid": uid, "name": role_name, "accountCreated": new_role, "needsName": js_length(role_name.strip()) < 2}

    result = register(db.transaction())
    if role == "customer":
        try:
            link_payroll_customer(db, uid, phone)
        except Exception as error:
            logging.error("Payroll customer link failed (%s)", type(error).__name__)
    return result
