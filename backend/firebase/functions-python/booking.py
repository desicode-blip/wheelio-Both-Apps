"""Server-priced booking creation and leased Razorpay checkout."""

import re
from datetime import datetime
from uuid import uuid4

from firebase_admin import firestore

from availability import IST
from booking_policy import cancellation_policy, checkout_identity, requires_quote, wallet_price
from cancellation import abandon_checkout
from catalog import DEFAULT_WASH_PRICES, area_price, care_fields, monthly_plan, resolve_place, vehicle_types, wash_tier
from coupon_checkout import prepare_reservation
from credits import change_credits, money, wallet_credits, wallet_ref
from dispatch import as_timestamp, document_id, read_capacity, seconds, window_bounds
from locations import DomainError, area_policy, bounded_text, document_hash, metres_between, valid_position
from payment_capture import platform_commission, settle_booking
from razorpay import payment_provider

_STAMP = firestore.SERVER_TIMESTAMP
_EARNINGS = ("netGatewayV1", "netGatewayPlusPlatformV1")


def _text_option(data, key, minimum, maximum, label):
    return bounded_text("" if data.get(key) is None and minimum == 0 else data.get(key), minimum, maximum, label)


def _day_windows(config, data, now):
    requested = data.get("windows")
    if requested is None:
        requested = [{"startHour": data.get("startHour"), "endHour": data.get("endHour")}]
    if not isinstance(requested, list) or not 1 <= len(requested) <= 12 or ("anyTime" in data and type(data["anyTime"]) is not bool):
        raise DomainError("invalid-argument", "Choose available time windows.")
    slots = []
    for entry in requested:
        if not isinstance(entry, dict) or not all(type(entry.get(key)) in (int, float) for key in ("startHour", "endHour")):
            raise DomainError("invalid-argument", "Choose available time windows.")
        window = next((slot for slot in config.get("slotWindows") or [] if slot.get("startHour") == entry.get("startHour")
                       and slot.get("endHour") == entry.get("endHour")), None)
        if window is None:
            raise DomainError("invalid-argument", "Choose available time windows.")
        try:
            start, end = window_bounds(data["day"], window)
        except ValueError:
            raise DomainError("invalid-argument", "Choose a future slot within 60 days.") from None
        if end <= now or start > now + 60 * 86400:
            raise DomainError("invalid-argument", "Choose a future slot within 60 days.")
        slots.append({key: window[key] for key in ("startHour", "endHour")})
    slots.sort(key=lambda slot: slot["startHour"])
    if len({slot["startHour"] for slot in slots}) != len(slots):
        raise DomainError("invalid-argument", "Choose each time window once.")
    return slots


def _load_price(config, vehicle_kind, address, data, test, now):
    base = next((entry for entry in vehicle_types(config) if entry.get("kind") == vehicle_kind and entry.get("active") is not False), None)
    if not base:
        raise DomainError("failed-precondition", "This vehicle or society is not currently available.")
    sell = config
    if test:
        sell = {**config, "washTiers": True, "monthlyPlans": True,
                "washPrices": config["washPrices"] if config.get("washPrices") is not None else DEFAULT_WASH_PRICES}
    vehicle, tier = wash_tier(sell, base, data)
    plan = monthly_plan(sell, vehicle, data, datetime.fromtimestamp(now, IST).date())
    pay_policy = config.get("captainEarningsPolicy")
    price = vehicle.get("pricePaise")
    fixed = vehicle.get("captainPayPaise")
    if plan:
        price = plan["pricePaise"]
        if not test and pay_policy not in _EARNINGS and money(fixed) and fixed > price // plan["totalVisits"]:
            raise DomainError("failed-precondition", "Pricing is not configured.")
    elif not tier and data.get("areaPricing") is True and address:
        price, _ = area_price(config.get("marketplaceAreaPrices"), address, vehicle_kind, price)
    if not money(price) or price < 100 or ((pay_policy not in _EARNINGS or data.get("useFreeWash") is True) and (not money(fixed) or fixed > price)):
        raise DomainError("failed-precondition", "Pricing is not configured.")
    return {**vehicle, "baseKind": base.get("baseKind") or vehicle_kind, "pricePaise": price}, tier, plan


def _manual_address(db, tx, uid, society, data):
    identifier = document_id(data.get("addressKey"))
    request = db.document(f"addressRequests/{document_hash(f'{uid}:{identifier}')}").get(transaction=tx).to_dict() or {}
    if request.get("status") != "approved" or request.get("societyId") != society["id"]:
        raise DomainError("failed-precondition", "This address is awaiting service approval.")
    mapping = db.document(f"serviceAddresses/{identifier}").get(transaction=tx).to_dict() or {}
    address = request["address"]
    canonical = (
        society["name"].strip().lower() == address["name"].strip().lower()
        and society.get("pincode") == address.get("pincode")
        and (society.get("city") or "Hyderabad").lower() == address["city"].lower()
    )
    if not canonical and not (mapping.get("approved") is True and mapping.get("societyId") == society["id"]):
        raise DomainError("failed-precondition", "This address is no longer served. Check availability again.")
    return address


def _fund_booking(db, tx, uid, data, config, booking_id, base, wallet, now_ms):
    coupon_mode = config.get("paymentBalanceMode") == "refundCouponsV1"
    if coupon_mode:
        if config.get("refundCouponsReady") is not True or (config.get("cancellationPolicy") or {}).get("kind") != "couponByTime" or (
            config.get("captainEarningsPolicy") != "netGatewayPlusPlatformV1" or config.get("platformFeeBps") != 300
        ):
            raise DomainError("failed-precondition", "Refund coupons are not ready yet. Please contact support.")
        if data.get("refundCouponPolicyVersion") != 1 or type(data.get("refundCouponPolicyVersion")) is bool:
            raise DomainError("failed-precondition", "Update the Customer app to review the current single-use refund-coupon rules before booking.")
        if data.get("useCredit") is True or data.get("useFreeWash") is True or data.get("paymentChoice") == "wallet":
            raise DomainError("failed-precondition", "WashKrew uses refund coupons instead of a wallet. Update the app and review this booking.")
        wallet = {"creditPaise": 0, "creditLots": [], "creditLotVersion": 1, "freeWashes": 0}
    else:
        migrated = round(seconds(config.get("walletExpiryStartedAt")) * 1000) or now_ms
        wallet = {**wallet, **wallet_credits(wallet, now_ms, migrated)}
        if data.get("couponCode") or data.get("paymentChoice") == "coupon":
            raise DomainError("failed-precondition", "Coupon checkout is not enabled yet.")
    if data.get("useFreeWash") and (wallet.get("freeWashes") or 0) <= 0:
        raise DomainError("failed-precondition", "Your free-wash balance changed. Review this booking again.")
    pricing = wallet_price(base, wallet, not coupon_mode and data.get("useFreeWash") is True, not coupon_mode and data.get("useCredit") is True)
    coupon_fields, write_coupon = {}, lambda: None
    if coupon_mode and data.get("couponCode"):
        coupon_fields, write_coupon = prepare_reservation(db, tx, uid, booking_id, data, base, config["paymentMode"], now_ms)
        pricing["pricePaise"] = coupon_fields["cashDuePaise"]
    choice = data.get("paymentChoice")
    if "paymentChoice" in data and choice not in (("coupon", "razorpay") if coupon_mode else ("wallet", "razorpay")):
        raise DomainError("invalid-argument", "Choose an available payment option.")
    if coupon_mode and ((choice == "coupon") != bool(coupon_fields)):
        raise DomainError("failed-precondition", "Apply your coupon again, or choose Razorpay without a coupon.")
    if choice == "wallet" and (pricing["pricePaise"] != 0 or pricing["freeWashUsed"]):
        raise DomainError("failed-precondition", "Your wallet balance is insufficient. Top up and review this booking again.")
    if choice == "razorpay" and pricing["creditUsedPaise"] > 0:
        raise DomainError("failed-precondition", "Choose wallet to use credit, or pay the full amount through Razorpay.")
    if "expectedAmountPaise" in data and (type(data["expectedAmountPaise"]) is bool or data["expectedAmountPaise"] != pricing["pricePaise"]):
        raise DomainError("failed-precondition", "Your price or balance changed. Review this booking again.")
    balance, spent = change_credits(wallet, now_ms, spend=pricing["creditUsedPaise"])
    return coupon_mode, pricing, coupon_fields, write_coupon, balance, spent, wallet.get("freeWashes") or 0


def create_booking(db, providers, uid, data, now):
    request_id = document_id(data.get("requestId"), "booking request")
    identifier = document_hash(f"{uid}:{request_id}")
    ref = db.document(f"orders/{identifier}")
    plate = bounded_text(data.get("plate"), 6, 15, "vehicle number").upper().replace(" ", "")
    if not re.fullmatch(r"[A-Z0-9]{6,12}", plate):
        raise DomainError("invalid-argument", "Check the vehicle number.")
    society_id = document_id(data.get("societyId"), "society")
    vehicle_kind = document_id(data.get("vehicleKind"), "vehicle type")
    info = {
        "tower": _text_option(data, "tower", 0, 100, "tower"), "floor": _text_option(data, "floor", 1, 30, "parking floor"),
        "parking": _text_option(data, "parking", 0, 80, "parking slot"), "note": _text_option(data, "note", 0, 500, "notes"),
    }
    if data.get("washKind") not in ("dryDusting", "wetOutside", "wetOutsideDryInside"):
        raise DomainError("invalid-argument", "Choose an available wash.")
    day = data.get("day")
    if not isinstance(day, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
        raise DomainError("invalid-argument", "Choose a date.")
    identity = checkout_identity(data)
    pending_ref = db.document(f"customerState/{uid}")
    if data.get("replaceUnpaidCheckout") is True:
        pending = (pending_ref.get().to_dict() or {}).get("pendingBookingId")
        if pending and pending != identifier:
            abandon_checkout(db, providers, uid, {"bookingId": pending}, now)
    config_ref, profile_ref = db.document("config/operations"), db.document(f"users/{uid}")
    timestamp, stamp_ms = as_timestamp(now), round(now * 1000)

    @firestore.transactional
    def save(tx):
        old = ref.get(transaction=tx).to_dict()
        if old is not None:
            if old.get("customerId") != uid:
                raise DomainError("permission-denied", "This booking is not yours.")
            if old.get("requestIdentity") != identity:
                raise DomainError("failed-precondition", "This checkout belongs to different booking details. Review this booking and start a fresh payment.")
            if old.get("status") == "cancelled":
                raise DomainError("failed-precondition", "This checkout was cancelled. Review this booking and start a fresh payment.")
            return {"bookingId": identifier, "status": old["status"], "amount": old["pricePaise"]}
        config = config_ref.get(transaction=tx).to_dict() or {}
        user = profile_ref.get(transaction=tx).to_dict() or {}
        test = data.get("testBooking") is True
        mode, merchant = config.get("paymentMode"), config.get("paymentMerchant")
        if mode == "live" and merchant != "washkrew":
            raise DomainError("failed-precondition", "New live bookings require the separate WashKrew merchant.")
        if merchant and merchant not in ("washkrew", "trustkeyper"):
            raise DomainError("failed-precondition", "The booking merchant is not configured.")
        if user.get("deletionStatus"):
            raise DomainError("permission-denied", "This account is being deleted.")
        if (user.get("deletedRoles") or {}).get("customer") or user.get("deletingRole") == "customer":
            raise DomainError("permission-denied", "Log in with a fresh SMS code to create your Customer account again.")
        if not config.get("bookingsEnabled"):
            raise DomainError("failed-precondition", "Bookings are not open yet. Please try again once service starts.")
        name = user.get("customerName", user.get("name"))
        if not name:
            raise DomainError("failed-precondition", "Save your name first.")
        if test:
            testers = db.document("privateConfig/testBookings").get(transaction=tx).to_dict() or {}
            if testers.get("enabled") is False or uid not in (testers.get("uids") or []):
                raise DomainError("permission-denied", "Test bookings are for the WashKrew team.")
            if data.get("couponCode") or data.get("useCredit") is True or data.get("useFreeWash") is True or data.get("paymentChoice") not in (None, "", "razorpay"):
                raise DomainError("failed-precondition", "Test bookings skip payment. Remove the coupon and try again.")
        society = resolve_place(db, config, society_id, tx)
        vehicle, tier, plan = _load_price(config, vehicle_kind, society, data, test, now)
        position = data.get("vehiclePosition")
        area = area_policy(config)
        if area and (
            not valid_position((society or {}).get("location")) or not valid_position(position) or metres_between(position, society["location"]) > 250
        ):
            raise DomainError("failed-precondition", "Confirm the parking location on the map again.")
        if not society:
            raise DomainError("failed-precondition", "This vehicle or society is not currently available.")
        windows = _day_windows(config, data, now)
        pending = (pending_ref.get(transaction=tx).to_dict() or {}).get("pendingBookingId")
        if pending:
            previous = db.document(f"orders/{pending}").get(transaction=tx).to_dict() or {}
            if previous.get("status") == "pendingPayment" and seconds(previous.get("paymentExpiresAt")) > now:
                raise DomainError("already-exists", "Finish or cancel your pending payment before starting another booking.")
        coverage = {key: position[key] for key in ("latitude", "longitude")} if valid_position(position) else None
        coverage_fields = {"coveragePolicy": "captainAreaV1", "coverageLocation": coverage} if area else {}
        capacity_order = {
            "customerId": uid, "day": day, "paymentMode": mode, "societyId": society_id,
            "area": society.get("area"), **coverage_fields,
        }
        slots, available, _ = read_capacity(db, tx, identifier, capacity_order, config, windows, now)
        selected = next((i for i, fits in enumerate(available) if fits), None)
        if selected is None:
            raise DomainError("resource-exhausted", "No captain capacity is available in those time windows. Choose another time.")
        window = windows[selected]
        start, end = window_bounds(day, window)
        if mode not in ("test", "live"):
            raise DomainError("failed-precondition", "Payment mode is not configured.")
        wallet = wallet_ref(db, uid, mode).get(transaction=tx)
        base = vehicle["pricePaise"]
        coupon_mode, pricing, coupon, write_coupon, balance, spent, free = _fund_booking(
            db, tx, uid, data, config, identifier, base, wallet.to_dict() or {}, stamp_ms,
        )
        address = _manual_address(db, tx, uid, society, data) if data.get("addressKey") and not area else {}
        policy = cancellation_policy(config)
        if "earlyCreditBps" in policy and data.get("cancellationPolicyVersion") != 2:
            raise DomainError("failed-precondition", "Update the Customer app to review the current cancellation and wallet-expiry terms before booking.")
        accepted = data.get("acceptedCancellationPolicy")
        if requires_quote(policy) and (not isinstance(accepted, dict) or any(accepted.get(key) != value for key, value in policy.items())):
            raise DomainError("failed-precondition", "Reopen the latest app and review the cancellation terms before paying.")
        extra = care_fields(data, windows)
        pay_policy = config.get("captainEarningsPolicy")
        fee_bps = config.get("platformFeeBps")
        earnings = {}
        if pay_policy in _EARNINGS:
            earnings["captainEarningsPolicy"] = pay_policy
            if pay_policy == "netGatewayPlusPlatformV1":
                earnings["platformFeeBps"] = fee_bps
        captain_pay = vehicle.get("captainPayPaise")
        if pay_policy in _EARNINGS and not pricing["freeWashUsed"]:
            captain_pay = base - (platform_commission(base, fee_bps) if pay_policy == "netGatewayPlusPlatformV1" else 0)
        _, last_end = window_bounds(day, windows[-1])
        tx.create(ref, {
            "customerId": uid, "customerFirstName": name.split(" ")[0], "captainId": None, "requestIdentity": identity,
            "aiPhotoConsent": {"customer": {"allowed": False, "version": "vehicle-after-photos-toggle-v2",
                                            "revision": 0, "state": "notGiven", "recordedAt": timestamp}},
            "ref": f"WH-{identifier[:8].upper()}", "status": "pendingPayment", "paymentStatus": "unpaid", **coverage_fields,
            "vehicleKind": vehicle_kind, "vehicleName": vehicle["name"], "vehicleBaseKind": vehicle["baseKind"], "plate": plate,
            "societyId": society_id, "societyName": address.get("name", society["name"]), "area": address.get("area", society.get("area", "")),
            "city": address.get("city", society.get("city") or "Hyderabad"), "pincode": address.get("pincode", society.get("pincode") or ""),
            "manualAddress": bool(address), "addressKey": data.get("addressKey") if address else None,
            **info, "washKind": data["washKind"], "day": day, **window, "vehiclePosition": coverage,
            "slotStart": as_timestamp(start), "slotEnd": as_timestamp(end), "retentionDueAt": as_timestamp(end + 90 * 86400),
            "slotKey": slots[selected].id, "requestedWindows": windows, "anyTime": data.get("anyTime") is True, **extra, **tier,
            **({"plan": plan} if plan else {}), **({"testBooking": True} if test else {}), "lastSlotEnd": as_timestamp(last_end),
            **pricing, "creditReservedLots": spent, "basePricePaise": base, "cancellationPolicy": policy,
            **({"paymentBalanceMode": "refundCouponsV1"} if coupon_mode else {}),
            **({"couponId": coupon["couponId"], "couponReservedPaise": coupon["amountPaise"],
                "couponForfeitPaise": coupon["forfeitPaise"], "couponReleased": False} if coupon else {}),
            "walletReserved": pricing["freeWashUsed"] or pricing["creditUsedPaise"] > 0, "walletReleased": False,
            "captainPayPaise": captain_pay, **earnings, "currency": "INR", "paymentMode": mode, "paymentMerchant": merchant or "trustkeyper",
            "paymentPolicy": config.get("paymentPolicy"), "checkoutPresentation": config.get("checkoutPresentation"),
            "checkoutConfigId": None if config.get("checkoutPresentation") == "allNonCredit" else config.get("checkoutConfigId"),
            "paymentExpiresAt": as_timestamp(now + 900), "capacityReserved": False, "evidence": {}, "createdAt": timestamp, "updatedAt": _STAMP,
        })
        write_coupon()
        if not coupon_mode and (wallet.exists or pricing["freeWashUsed"] or pricing["creditUsedPaise"] > 0):
            tx.set(wallet.reference, {"customerId": uid, "paymentMode": mode, "freeWashes": max(0, free - pricing["freeWashUsed"]),
                                      **balance, "updatedAt": _STAMP}, merge=True)
        tx.set(pending_ref, {"pendingBookingId": identifier}, merge=True)
        return {"bookingId": identifier, "status": "pendingPayment", "amount": pricing["pricePaise"]}

    return save(db.transaction())


def create_checkout(db, providers, uid, data, now):
    if "booking" in data:
        if "bookingId" in data or not isinstance(data["booking"], dict):
            raise DomainError("invalid-argument", "Provide one booking to prepare.")
        data = create_booking(db, providers, uid, data["booking"], now)
    identifier = document_id(data.get("bookingId"))
    ref = db.document(f"orders/{identifier}")
    lease = str(uuid4())

    @firestore.transactional
    def prepare(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if order.get("customerId") != uid:
            raise DomainError("permission-denied", "This booking is not yours.")
        if order.get("paymentStatus") == "captured":
            return order
        if order.get("status") != "pendingPayment" or seconds(order.get("paymentExpiresAt")) <= now:
            raise DomainError("failed-precondition", "This payment window expired. Create a new booking.")
        if order.get("razorpayOrderId"):
            return order
        if seconds(order.get("checkoutLeaseUntil")) > now:
            raise DomainError("aborted", "Checkout is being prepared. Please try again shortly.")
        tx.update(ref, {"checkoutLease": lease, "checkoutLeaseUntil": as_timestamp(now + 30), "updatedAt": _STAMP})
        return order

    order = prepare(db.transaction())
    if order.get("paymentStatus") == "captured":
        return {"bookingId": identifier, "paid": True}
    if order["pricePaise"] == 0 or order.get("testBooking") is True:
        @firestore.transactional
        def finish(tx):
            latest = ref.get(transaction=tx).to_dict() or {}
            config = db.document("config/operations").get(transaction=tx).to_dict() or {}
            if latest.get("paymentStatus") == "captured":
                return True
            test = latest.get("testBooking") is True
            coupon = (latest.get("couponReservedPaise") or 0) > 0
            if latest.get("customerId") != uid or latest.get("status") != "pendingPayment" or (
                not test and (latest.get("pricePaise") != 0 or (not latest.get("walletReserved") and not coupon))
            ) or seconds(latest.get("paymentExpiresAt")) <= now:
                raise DomainError("failed-precondition", "Review or reopen this booking.")
            return settle_booking(db, tx, ref, latest, config, None, False, 0, now, source="test" if test else "coupon" if coupon else "wallet")

        if not finish(db.transaction()):
            message = "That test slot is no longer available. Choose another time." if order.get("testBooking") else "That time is no longer available. Your coupon is available for another booking."
            raise DomainError("resource-exhausted", message)
        return {"bookingId": identifier, "paid": True}
    mode, merchant = order.get("paymentMode"), order.get("paymentMerchant") or "trustkeyper"
    if mode == "live" and merchant != "washkrew":
        raise DomainError("failed-precondition", "New checkout on the historical shared live merchant is disabled. Contact support.")
    provider = payment_provider(providers, mode, merchant)
    provider_id = order.get("razorpayOrderId")
    if not provider_id:
        created = provider.create_order(order["pricePaise"], order["ref"], identifier, checkout_config=order.get("checkoutConfigId"))
        provider_id = created.get("id")
        if not isinstance(provider_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", provider_id) or (
            created.get("amount") != order["pricePaise"] or created.get("currency") != "INR"
        ):
            raise DomainError("internal", "Checkout could not be prepared.")

        @firestore.transactional
        def link(tx):
            latest = ref.get(transaction=tx).to_dict() or {}
            if latest.get("checkoutLease") != lease or latest.get("status") != "pendingPayment":
                raise DomainError("aborted", "Booking changed while preparing payment.")
            tx.update(ref, {"razorpayOrderId": provider_id, "nextPaymentCheckAt": as_timestamp(now + 120),
                            "checkoutLeaseUntil": as_timestamp(0), "updatedAt": _STAMP})
            tx.set(db.document(f"paymentOrders/{provider_id}"), {"bookingId": identifier, "paymentMode": mode, "paymentMerchant": merchant})

        link(db.transaction())
    return {"bookingId": identifier, "keyId": provider.key_id, "orderId": provider_id, "amount": order["pricePaise"],
            "currency": "INR", "name": "WashKrew", "testMode": mode == "test", "checkoutConfigId": order.get("checkoutConfigId")}
