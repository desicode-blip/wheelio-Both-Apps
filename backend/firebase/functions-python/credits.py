"""Legacy wallet obligations and owner-bound coupon accounting."""

import hashlib
import logging
from collections import Counter
from datetime import UTC, datetime
from secrets import token_hex

from firebase_admin import firestore

from dispatch import as_timestamp, seconds
from locations import DomainError, operations_config, whole_number

_STAMP = firestore.SERVER_TIMESTAMP


def money(value):
    return whole_number(value) and 0 <= value <= 9_007_199_254_740_991


def credit_expiry(at):
    day = datetime.fromtimestamp(at / 1000, UTC)
    try:
        return round(day.replace(year=day.year + 1).timestamp() * 1000)
    except ValueError:
        return round(day.replace(year=day.year + 1, day=28).timestamp() * 1000)


def wallet_credits(wallet, now, legacy_start=None):
    balance = wallet.get("creditPaise", 0)
    if not money(balance):
        raise DomainError("failed-precondition", "Wallet balance needs support review.")
    lots = wallet.get("creditLots")
    if wallet.get("creditLotVersion") != 1:
        start = now if legacy_start is None else legacy_start
        lots = [{"amountPaise": balance, "addedAt": start, "expiresAt": credit_expiry(start)}] if balance else []
    if not isinstance(lots, list) or any(
        not isinstance(lot, dict) or not money(lot.get("amountPaise")) or lot["amountPaise"] <= 0
        or not whole_number(lot.get("addedAt")) or not whole_number(lot.get("expiresAt")) or lot["expiresAt"] <= lot["addedAt"]
        for lot in lots
    ) or sum(lot["amountPaise"] for lot in lots) != balance:
        raise DomainError("failed-precondition", "Wallet credits need support review.")
    active = sorted((dict(lot) for lot in lots if lot["expiresAt"] > now), key=lambda lot: (lot["expiresAt"], lot["addedAt"]))
    expired = sum(lot["amountPaise"] for lot in lots if lot["expiresAt"] <= now)
    return {"creditLotVersion": 1, "creditLots": active, "creditPaise": balance - expired,
            "expiredCreditPaise": (wallet.get("expiredCreditPaise") or 0) + expired, "nextExpiryAt": active[0]["expiresAt"] if active else None}


def change_credits(wallet, now, *, add=0, spend=0, restore=(), legacy_start=None):
    state = wallet_credits(wallet, now, legacy_start)
    if not money(add) or not money(spend) or spend > state["creditPaise"] or not money(state["creditPaise"] + add):
        raise DomainError("failed-precondition", "Wallet amount needs support review.")
    spent, remaining = [], Counter()
    for lot in state["creditLots"]:
        used = min(spend, lot["amountPaise"])
        spend -= used
        if used:
            spent.append({**lot, "amountPaise": used})
        if used < lot["amountPaise"]:
            remaining[(lot["expiresAt"], lot["addedAt"])] += lot["amountPaise"] - used
    for lot in restore:
        if not money(lot.get("amountPaise")) or not lot["amountPaise"] or not whole_number(lot.get("addedAt")) or not whole_number(lot.get("expiresAt")):
            raise DomainError("failed-precondition", "Reserved wallet credits need support review.")
        if lot["expiresAt"] > now:
            remaining[(lot["expiresAt"], lot["addedAt"])] += lot["amountPaise"]
        else:
            state["expiredCreditPaise"] += lot["amountPaise"]
    if add:
        remaining[(credit_expiry(now), now)] += add
    state["creditLots"] = [{"amountPaise": remaining[key], "addedAt": key[1], "expiresAt": key[0]} for key in sorted(remaining)]
    state["creditPaise"] = sum(remaining.values())
    state["nextExpiryAt"] = state["creditLots"][0]["expiresAt"] if remaining else None
    return state, spent


def wallet_ref(db, uid, mode):
    return db.document(f"wallets/{uid}_{mode}")


def get_wallet(db, uid, now):
    config = operations_config(db)
    mode = config.get("paymentMode", "undefined")
    ref = wallet_ref(db, uid, mode)

    @firestore.transactional
    def read(tx):
        wallet = ref.get(transaction=tx).to_dict() or {}
        profile = db.document(f"users/{uid}").get(transaction=tx).to_dict()
        if profile is None or (profile.get("roles") is not None and "customer" not in profile["roles"]):
            raise DomainError("permission-denied", "Complete your Customer account first.")
        state = wallet_credits(wallet, now, round(seconds(config.get("walletExpiryStartedAt")) * 1000) or now)
        tx.set(ref, {"customerId": uid, "paymentMode": mode, **state, "updatedAt": _STAMP}, merge=True)
        return state

    return read(db.transaction())


def restore_wallet(tx, wallet, order, benefit, now):
    reserved = order.get("walletReserved") and not order.get("walletReleased")
    free = int(bool(reserved and order.get("freeWashUsed"))) + (benefit.get("freeWashes") or 0)
    restore = reserved and benefit.get("restoreReserved") is not False
    credit = ((order.get("creditUsedPaise") or 0) if restore else 0) + (benefit.get("creditPaise") or 0)
    lots = (order.get("creditReservedLots") or []) if restore else []
    if free or credit:
        old = wallet.to_dict() or {}
        state, _ = change_credits(old, now, add=credit - sum(lot["amountPaise"] for lot in lots), restore=lots)
        tx.set(wallet.reference, {"customerId": order["customerId"], "paymentMode": order["paymentMode"],
                                  "freeWashes": (old.get("freeWashes") or 0) + free, **state, "updatedAt": _STAMP}, merge=True)


def coupon_id(code):
    return hashlib.sha256(code.encode()).hexdigest()


def coupon_balance(coupon, now):
    available, reserved, spent, expired = (coupon.get("availablePaise"), coupon.get("reservedPaise", 0),
                                          coupon.get("spentPaise", 0), coupon.get("expiredPaise", 0))
    face = coupon.get("faceValuePaise")
    expiry = coupon.get("expiresAt")
    if not all(map(money, (face, available, reserved, spent, expired))) or face != available + reserved + spent + expired or not isinstance(expiry, datetime):
        raise DomainError("failed-precondition", "This coupon needs support review.")
    expiry_ms = round(seconds(expiry) * 1000)
    if expiry_ms <= now:
        expired += available
        available = 0
    return {"availablePaise": available, "reservedPaise": reserved, "spentPaise": spent, "expiredPaise": expired}, expiry_ms


def migrate_legacy_value(db, uid, mode, now):
    config = operations_config(db)
    if config.get("paymentBalanceMode") != "refundCouponsV1" or config.get("refundCouponsReady") is not True:
        return {"converted": 0}
    mode = mode or config.get("paymentMode")
    if mode not in ("test", "live"):
        raise DomainError("failed-precondition", "The payment mode is not configured.")
    ref = wallet_ref(db, uid, mode)

    @firestore.transactional
    def convert(tx):
        wallet = ref.get(transaction=tx).to_dict()
        user = db.document(f"users/{uid}").get(transaction=tx).to_dict() or {}
        if wallet is None or not valid_customer(user):
            return {"converted": 0}
        begin = config.get("walletExpiryStartedAt")
        value = wallet_credits(wallet, now, round(seconds(begin) * 1000) if begin is not None else now)
        free = wallet.get("freeWashes") or 0
        if not money(free) or len(value["creditLots"]) + free > 400:
            raise DomainError("failed-precondition", "Existing prepaid value needs an operations review before conversion.")
        if not value["creditPaise"] and not free:
            return {"converted": 0}
        price = max((vehicle["pricePaise"] for vehicle in config.get("vehicleTypes") or []
                     if vehicle.get("active") is not False and money(vehicle.get("pricePaise"))), default=0)
        if free and not price:
            raise DomainError("failed-precondition", "Existing free washes need a valid service catalog before conversion.")
        amounts = [(lot["amountPaise"], lot["expiresAt"], "legacyPrepaidValue") for lot in value["creditLots"]]
        amounts += [(price, credit_expiry(now), "legacyFreeWash")] * int(free)
        sequence = (wallet.get("couponMigrationSequence") or 0) + 1
        migration_id, ids = f"{ref.id}_{sequence}", []
        for amount, expires, source in amounts:
            token = token_hex(8).upper()
            code = f"WK-{token[:8]}-{token[8:]}"
            identifier = coupon_id(code)
            ids.append(identifier)
            tx.create(db.document(f"coupons/{identifier}"), {
                "code": code, "customerId": uid, "paymentMode": mode, "status": "active",
                "faceValuePaise": amount, "availablePaise": amount, "reservedPaise": 0, "spentPaise": 0, "expiredPaise": 0,
                "useRule": "singleUse", "unusedRule": "forfeit", "issuedAt": as_timestamp(now / 1000),
                "expiresAt": as_timestamp(expires / 1000), "source": source, "sourceMigrationId": migration_id,
            })
        tx.create(db.document(f"couponMigrations/{migration_id}"), {
            "customerId": uid, "paymentMode": mode, "sourceCreditPaise": value["creditPaise"], "sourceFreeWashes": free,
            "sourceCreditLots": value["creditLots"], "couponIds": ids, "createdAt": _STAMP,
        })
        tx.set(ref, {
            "creditPaise": 0, "creditLots": [], "creditLotVersion": 1, "freeWashes": 0, "nextExpiryAt": None,
            "expiredCreditPaise": value["expiredCreditPaise"], "couponMigrationSequence": sequence, "couponMigratedAt": _STAMP,
        }, merge=True)
        return {"converted": len(ids), "prepaidPaise": value["creditPaise"], "freeWashes": free}

    return convert(db.transaction())


def valid_customer(profile, *, require_role=True):
    return (
        bool(profile) and (not require_role or "customer" in (profile.get("roles") or []))
        and not profile.get("deletionStatus") and not (profile.get("deletedRoles") or {}).get("customer")
        and profile.get("deletingRole") != "customer"
    )


def migrate_after_commit(db, uid, mode, now):
    try:
        migrate_legacy_value(db, uid, mode, now)
    except Exception:
        try:
            db.document(f"couponMigrationIssues/{uid}_{mode}").set(
                {"customerId": uid, "paymentMode": mode, "status": "needsReview", "updatedAt": _STAMP}, merge=True,
            )
        except Exception as error:
            logging.error("Legacy coupon migration needs review", extra={"code": type(error).__name__})


def prepare_complete_coupon(db, tx, order_id, order, now, captured):
    if (order.get("couponReservedPaise") or 0) <= 0:
        return False, lambda: None
    ref = db.document(f"couponReservations/{order_id}")
    hold = ref.get(transaction=tx).to_dict() or {}
    customer_id = order["customerId"]
    if hold.get("customerId") != customer_id or hold.get("couponId") != order.get("couponId") or hold.get("amountPaise") != order["couponReservedPaise"]:
        raise DomainError("failed-precondition", "This coupon reservation needs support review.")
    if hold.get("status") != "reserved":
        return hold.get("status") == "released", lambda: None
    coupon_ref = db.document(f"coupons/{hold['couponId']}")
    coupon = coupon_ref.get(transaction=tx).to_dict() or {}
    if coupon.get("customerId") != customer_id or coupon.get("paymentMode") != order["paymentMode"] or coupon.get("expiresAt") != hold.get("expiresAt"):
        raise DomainError("failed-precondition", "The coupon reservation could not be confirmed.")
    balance, expiry = coupon_balance(coupon, now)
    available, reserved, spent, expired = (balance["availablePaise"], balance["reservedPaise"], balance["spentPaise"], balance["expiredPaise"])
    amount = hold.get("heldPaise", hold["amountPaise"])
    if not money(amount) or not 0 < amount <= reserved:
        raise DomainError("failed-precondition", "The coupon reservation needs support review.")
    stale = expiry <= now
    if captured:
        spent += amount
    elif stale:
        expired += amount
    else:
        available += amount

    def write():
        tx.update(coupon_ref, {"availablePaise": available, "reservedPaise": reserved - amount, "spentPaise": spent, "expiredPaise": expired})
        tx.update(ref, {"status": "captured" if captured else "released"})

    return not captured, write
