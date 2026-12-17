"""Preview and reserve a server-issued, single-use refund coupon."""

import re

from catalog import area_price, resolve_place, vehicle_types
from credits import coupon_balance, coupon_id, money, valid_customer
from dispatch import seconds
from locations import DomainError, operations_config


def normalize_coupon_code(value):
    code = value.strip().upper().replace(" ", "") if isinstance(value, str) else ""
    if not re.fullmatch(r"WK-[A-F0-9]{8}-[A-F0-9]{8}", code):
        raise DomainError("invalid-argument", "Enter a valid coupon code.")
    return code


def _reservation(coupon, now, price):
    if not money(price) or price <= 0:
        raise DomainError("failed-precondition", "Review the wash price before applying a coupon.")
    balance, expiry = coupon_balance(coupon, now)
    held = balance["availablePaise"]
    if coupon.get("status") != "active" or held <= 0:
        raise DomainError("failed-precondition", "This coupon has no usable value or has expired.")
    if coupon.get("useRule") != "singleUse" or coupon.get("unusedRule") != "forfeit":
        raise DomainError("failed-precondition", "This coupon needs support review.")
    applied = min(price, held)
    cash = price - applied
    if 0 < cash < 100:
        raise DomainError("failed-precondition", "This coupon leaves less than the ₹1 gateway minimum. Choose another wash; the coupon has not been used.")
    return {"amountPaise": applied, "heldPaise": held, "forfeitPaise": held - applied, "cashDuePaise": cash}, balance, expiry


def _owned(coupon, uid, mode):
    if coupon.get("customerId") != uid or coupon.get("paymentMode") != mode:
        raise DomainError("not-found", "This coupon is unavailable for your account.")


def preview_coupon(db, uid, data, now):
    profile = db.document(f"users/{uid}").get().to_dict() or {}
    if not valid_customer(profile):
        raise DomainError("permission-denied", "Complete your Customer account before using coupons.")
    code = normalize_coupon_code(data.get("code"))
    identifier = coupon_id(code)
    coupon = db.document(f"coupons/{identifier}").get().to_dict() or {}
    config = operations_config(db)
    _owned(coupon, uid, config.get("paymentMode"))
    vehicle = next((item for item in vehicle_types(config) if item.get("kind") == data.get("vehicleKind") and item.get("active") is not False), {})
    kind, price = vehicle.get("kind"), vehicle.get("pricePaise")
    place = data.get("societyId")
    if kind and data.get("areaPricing") is True and isinstance(place, str):
        address = resolve_place(db, config, place)
        if address:
            price, _ = area_price(config.get("marketplaceAreaPrices"), address, kind, price)
    if not kind or not money(price) or price < 100:
        raise DomainError("failed-precondition", "Review the current wash price.")
    expected, balance, expiry = _reservation(coupon, now, price)
    issued = coupon.get("issuedAt")
    return {
        "id": identifier, "code": coupon["code"], "availablePaise": balance["availablePaise"], "reservedPaise": balance["reservedPaise"],
        "spentPaise": balance["spentPaise"], "faceValuePaise": coupon["faceValuePaise"], "expiresAt": expiry,
        "status": "available", "issuedAt": round(seconds(issued) * 1000) if issued is not None else None,
        "sourceRequestId": coupon.get("sourceRequestId"), "appliedPaise": expected["amountPaise"], "cashDuePaise": expected["cashDuePaise"],
        "forfeitPaise": expected["forfeitPaise"], "vehicleKind": kind, "basePricePaise": price,
    }


def prepare_reservation(db, tx, uid, booking_id, data, price, mode, now):
    normalized = normalize_coupon_code(data.get("couponCode"))
    coupon_ref = db.document(f"coupons/{coupon_id(normalized)}")
    coupon = coupon_ref.get(transaction=tx).to_dict() or {}
    _owned(coupon, uid, mode)
    hold_ref = db.document(f"couponReservations/{booking_id}")
    if hold_ref.get(transaction=tx).exists:
        raise DomainError("failed-precondition", "Reopen the original booking to continue its coupon reservation.")
    value, balance, _ = _reservation(coupon, now, price)
    if "expectedCouponPaise" in data and data["expectedCouponPaise"] != value["amountPaise"]:
        raise DomainError("failed-precondition", "The coupon value changed. Apply it again before paying.")
    if value["forfeitPaise"] > 0 and data.get("acceptedCouponForfeitPaise") != value["forfeitPaise"]:
        raise DomainError("failed-precondition", "Review and confirm the unused coupon value that will be lost before paying.")

    def write():
        tx.update(coupon_ref, {"availablePaise": 0, "reservedPaise": balance["reservedPaise"] + value["heldPaise"],
                               "expiredPaise": balance["expiredPaise"]})
        tx.create(hold_ref, {
            "customerId": uid, "bookingId": booking_id, "couponId": coupon_ref.id, "amountPaise": value["amountPaise"],
            "heldPaise": value["heldPaise"], "forfeitPaise": value["forfeitPaise"], "status": "reserved", "expiresAt": coupon["expiresAt"],
        })

    return {**value, "couponId": coupon_ref.id}, write
