"""Booking identity and the cancellation terms saved on each order."""

import hashlib
import json
import math
from datetime import datetime
from decimal import Decimal

from credits import money
from dispatch import seconds
from locations import DomainError, document_hash

COUPON_POLICY = {
    "kind": "couponByTime", "creditMinutes": 5, "cutoffMinutes": 120, "lateCreditBps": 5000,
    "earlyFeeRule": "gatewayOnly", "lateFeeRule": "percentThenFee", "useRule": "singleUse", "unusedRule": "forfeit",
}
_QUOTED = ("walletByTime", "refundThenCredit", "couponByTime")


def wire_json(value):
    """Serialize the JSON values covered by the original JavaScript hash."""
    if type(value) is float:
        if not math.isfinite(value):
            return "null"
        if value == 0:
            return "0"
        if 1e-6 <= abs(value) < 1e21:
            output = format(Decimal(str(value)), "f")
            return output.rstrip("0").rstrip(".") if "." in output else output
        base, power = repr(value).split("e")
        base = base.removesuffix(".0")
        return f"{base}e{int(power):+d}"
    if isinstance(value, dict):
        return "{" + ",".join(f"{wire_json(key)}:{wire_json(item)}" for key, item in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ",".join(map(wire_json, value)) + "]"
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def checkout_identity(data):
    requested = data.get("windows")
    if requested is None:
        requested = [{"startHour": data.get("startHour"), "endHour": data.get("endHour")}]
    windows = None
    if isinstance(requested, list):
        windows = [[window.get("startHour"), window.get("endHour")] if isinstance(window, dict) else [None, None] for window in requested]
        windows.sort(key=lambda pair: pair[0] if type(pair[0]) in (int, float) else 0)
    plate = data.get("plate")
    values = {"plate": plate.upper().replace(" ", "") if isinstance(plate, str) else ""}
    for key in ("vehicleKind", "washKind", "societyId", "tower", "floor", "parking", "note", "day"):
        if key in ("tower", "parking", "note"):
            values[key] = "" if data.get(key) is None else data[key]
        elif key in data:
            values[key] = data[key]
    values["windows"] = windows
    for key in ("anyTime", "useFreeWash", "useCredit"):
        values[key] = data.get(key) is True
    for key in ("paymentChoice", "expectedAmountPaise", "addressKey"):
        values[key] = data.get(key)
    if "couponCode" in data or "expectedCouponPaise" in data:
        code = data.get("couponCode")
        values["couponCode"] = code.strip().upper() if isinstance(code, str) else None
        values["expectedCouponPaise"] = data.get("expectedCouponPaise")
        values["acceptedCouponForfeitPaise"] = 0 if data.get("acceptedCouponForfeitPaise") is None else data["acceptedCouponForfeitPaise"]
    if "serviceLevel" in data or "coverage" in data:
        values.update({key: data.get(key) for key in ("serviceLevel", "coverage")})
    plan = data.get("plan")
    if plan is not None:
        plan = plan if isinstance(plan, dict) else {}
        days = plan.get("weekdays")
        values["plan"] = {"frequency": plan.get("frequency"), "weekdays": sorted(days, key=wire_json) if isinstance(days, list) else None,
                          "start": plan.get("start")}
    position = data.get("vehiclePosition")
    values["vehiclePosition"] = {key: position[key] for key in ("latitude", "longitude") if key in position} if isinstance(position, dict) else None
    return hashlib.sha256(wire_json(values).encode()).hexdigest()


def wallet_price(base, wallet, use_free, use_credit):
    if use_free and money(wallet.get("freeWashes")) and wallet["freeWashes"] > 0:
        return {"pricePaise": 0, "freeWashUsed": True, "creditUsedPaise": 0}
    balance = wallet.get("creditPaise")
    used = min(balance, base) if use_credit and money(balance) else 0
    if 0 < base - used < 100:
        used = max(0, base - 100)
    return {"pricePaise": base - used, "freeWashUsed": False, "creditUsedPaise": used}


def coupon_policy(policy):
    if any(policy.get(key) != value for key, value in COUPON_POLICY.items()):
        raise DomainError("failed-precondition", "The refund-coupon policy is not configured.")
    return COUPON_POLICY.copy()


def cancellation_policy(config):
    policy = config.get("cancellationPolicy") or {}
    kind = policy.get("kind")
    if kind == "couponByTime":
        return coupon_policy(policy)
    if kind not in ("walletByTime", "refundThenCredit", "wallet"):
        return {"kind": "refund"}
    bounds = {"lateCreditBps": 10000}
    if kind == "walletByTime":
        bounds.update({"creditMinutes": 60, "cutoffMinutes": 1440})
        if "earlyCreditBps" in policy:
            bounds["earlyCreditBps"] = 10000
        if policy.get("serviceFailure") != "wallet":
            raise DomainError("failed-precondition", "Cancellation policy is not configured.")
    elif kind == "refundThenCredit":
        bounds["refundMinutes"] = 60
    else:
        bounds["freeWashMinutes"] = 60
    if any(not money(policy.get(key)) or policy[key] > maximum for key, maximum in bounds.items()):
        raise DomainError("failed-precondition", "Cancellation policy is not configured.")
    result = {"kind": kind, **{key: policy[key] for key in bounds}}
    if kind == "walletByTime":
        result["serviceFailure"] = "wallet"
    return result


def requires_quote(policy):
    return (policy or {}).get("kind") in _QUOTED


def _wallet_benefit(returned, phase, total):
    return {"kind": "credit", "phase": phase, "freeWashes": 0, "creditPaise": returned,
            "cashRefundPaise": 0, "feePaise": total - returned, "restoreReserved": False}


def coupon_benefit(order, now, service_failure):
    policy = coupon_policy(order.get("cancellationPolicy") or {})
    cash = order["pricePaise"]
    applied = 0 if order.get("couponReleased") else (order.get("couponReservedPaise") or 0)
    fee = order.get("gatewayFeePaise")
    if fee is None and cash == 0:
        fee = 0
    if not all(map(money, (cash, applied, fee))) or fee > cash or not money(cash + applied):
        raise DomainError("failed-precondition", "The gateway fee or funding is still being verified. Please check again.")
    total = cash + applied
    if service_failure:
        phase, returned = "serviceFailure", total - fee
    else:
        confirmed, start = order.get("bookedAt"), order.get("slotStart")
        if not isinstance(confirmed, datetime) or not isinstance(start, datetime) or now < seconds(confirmed):
            raise DomainError("failed-precondition", "The cancellation timing could not be verified.")
        if now - seconds(confirmed) <= policy["creditMinutes"] * 60:
            phase, returned = "grace", total - fee
        elif now <= seconds(start) - policy["cutoffMinutes"] * 60:
            phase, returned = "partial", max(0, total * policy["lateCreditBps"] // 10000 - fee)
        else:
            phase, returned = "noCoupon", 0
    return {"kind": "couponRequest", "phase": phase, "couponPaise": returned, "paidValuePaise": total,
            "gatewayFeePaise": fee, "cancellationFeePaise": total - fee - returned}


def service_failure_benefit(order):
    if order.get("paymentStatus") != "captured":
        return None
    kind = (order.get("cancellationPolicy") or {}).get("kind")
    if kind == "couponByTime":
        return coupon_benefit(order, 0, True)
    if kind != "walletByTime":
        return None
    if order.get("freeWashUsed"):
        return {"kind": "walletRestored", "phase": "serviceFailure", "freeWashes": 0, "creditPaise": 0,
                "cashRefundPaise": 0, "feePaise": 0}
    amount = order["pricePaise"] + (0 if order.get("walletReleased") else (order.get("creditUsedPaise") or 0))
    return _wallet_benefit(amount, "serviceFailure", amount)


def cancellation_benefit(order, now):
    if order.get("paymentStatus") != "captured":
        return None
    policy = order.get("cancellationPolicy") or {}
    kind = policy.get("kind")
    cash, credit = order["pricePaise"], order.get("creditUsedPaise") or 0
    total = cash + credit
    if kind == "couponByTime":
        return coupon_benefit(order, now, False)
    if kind in ("walletByTime", "refundThenCredit") and order.get("freeWashUsed"):
        return {"kind": "walletRestored", "freeWashes": 0, "creditPaise": 0, "cashRefundPaise": 0, "feePaise": 0}
    if kind == "walletByTime":
        if not isinstance(order.get("bookedAt"), datetime) or not isinstance(order.get("slotStart"), datetime) or not money(total):
            raise DomainError("failed-precondition", "Cancellation timing could not be confirmed. Please retry.")
        if now - seconds(order["bookedAt"]) <= policy["creditMinutes"] * 60:
            return _wallet_benefit(total * policy.get("earlyCreditBps", 10000) // 10000, "fullCredit", total)
        if now <= seconds(order["slotStart"]) - policy["cutoffMinutes"] * 60:
            return _wallet_benefit(total * policy["lateCreditBps"] // 10000, "partialCredit", total)
        return _wallet_benefit(0, "noCredit", total)
    if kind == "refundThenCredit":
        start = order.get("bookedAt") or order.get("createdAt")
        if start is None or now - seconds(start) <= policy["refundMinutes"] * 60:
            return {"kind": "refund", "freeWashes": 0, "creditPaise": credit, "cashRefundPaise": cash,
                    "feePaise": 0, "restoreReserved": False}
        result = _wallet_benefit(total * policy["lateCreditBps"] // 10000, "partialCredit", total)
        del result["phase"]
        return result
    if kind == "wallet":
        if cash == 0:
            return {"kind": "walletRestored", "freeWashes": 0, "creditPaise": 0}
        created = order.get("createdAt")
        if created is None or now - seconds(created) <= policy["freeWashMinutes"] * 60:
            return {"kind": "freeWash", "freeWashes": 1, "creditPaise": 0}
        return {"kind": "credit", "freeWashes": 0, "creditPaise": math.floor(cash * policy["lateCreditBps"] / 1000000 + 0.5) * 100}
    return None


def cancellation_quote(order_id, order, now, coupon_destination):
    benefit = cancellation_benefit(order, now)
    policy = order.get("cancellationPolicy") or {}
    if not requires_quote(policy) or not benefit:
        return None
    mode = benefit["kind"]
    if mode == "couponRequest" or (mode == "credit" and coupon_destination):
        historic = mode == "credit"
        values = {
            "orderId": order_id, "kind": "couponRequest", "phase": benefit.get("phase", "historical"),
            "couponPaise": benefit["creditPaise"] if historic else benefit["couponPaise"],
            "paidValuePaise": order["pricePaise"] + (order.get("creditUsedPaise") or 0) if historic else benefit["paidValuePaise"],
            "gatewayFeePaise": 0 if historic else benefit["gatewayFeePaise"],
            "feePaise": benefit.get("feePaise", 0) if historic else benefit["cancellationFeePaise"],
            "cashRefundPaise": 0, "walletCreditPaise": 0, "freeWashesRestored": 0,
        }
        if historic:
            values["historicalEntitlement"] = True
    else:
        values = {"orderId": order_id, "kind": mode}
        if benefit.get("phase"):
            values["phase"] = benefit["phase"]
        values.update({"cashRefundPaise": benefit.get("cashRefundPaise", 0), "walletCreditPaise": benefit.get("creditPaise", 0),
                       "feePaise": benefit.get("feePaise", 0), "freeWashesRestored": int(bool(order.get("freeWashUsed")))})
    quote = {**values, "confirmation": document_hash(wire_json(values)), "currency": "INR"}
    if policy["kind"] == "refundThenCredit" and values["kind"] != "couponRequest":
        at = seconds(order.get("bookedAt") or order.get("createdAt"))
        return {**quote, "refundMinutes": policy["refundMinutes"], "refundDeadlineAt": round(at * 1000) + policy["refundMinutes"] * 60000}
    if "creditMinutes" not in policy or "cutoffMinutes" not in policy:
        return {**quote, "fullCreditDeadlineAt": None, "creditCutoffAt": None}
    return {**quote, "creditMinutes": policy["creditMinutes"], "cutoffMinutes": policy["cutoffMinutes"],
            "fullCreditDeadlineAt": round(seconds(order.get("bookedAt")) * 1000) + policy["creditMinutes"] * 60000,
            "creditCutoffAt": round(seconds(order.get("slotStart")) * 1000) - policy["cutoffMinutes"] * 60000}
