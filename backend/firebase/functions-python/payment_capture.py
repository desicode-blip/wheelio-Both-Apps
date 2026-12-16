"""Verify Razorpay captures and commit paid booking state and offers atomically."""

from firebase_admin import firestore

from credits import (
    change_credits, credit_expiry, migrate_after_commit, money, prepare_complete_coupon,
    restore_wallet, valid_customer, wallet_ref,
)
from dispatch import (
    as_timestamp, booking_event, capacity_lock, document_id, prepare_offers, query,
    read_capacity, seconds, touch_lock, window_bounds,
)
from locations import DomainError, document_hash
from notifications import save_notice
from razorpay import PaymentProviderError, accepts_funding, payment_provider
from refunds import process_refund

_STAMP = firestore.SERVER_TIMESTAMP
_DELETE = firestore.DELETE_FIELD
_EARNINGS = ("netGatewayV1", "netGatewayPlusPlatformV1")
_COUPON_POLICY = {
    "kind": "couponByTime", "creditMinutes": 5, "cutoffMinutes": 120, "lateCreditBps": 5000,
    "earlyFeeRule": "gatewayOnly", "lateFeeRule": "percentThenFee", "useRule": "singleUse", "unusedRule": "forfeit",
}


def _earnings(order, fee):
    policy = order.get("captainEarningsPolicy")
    if policy not in _EARNINGS or order.get("freeWashUsed"):
        return {}
    base = order.get("basePricePaise")
    if not money(base):
        raise DomainError("failed-precondition", "The wash value needs support review.")
    if not money(fee) or fee > order["pricePaise"]:
        raise DomainError("failed-precondition", "The gateway is still confirming its fee. Check the payment again.")
    commission = 0
    if policy == "netGatewayPlusPlatformV1":
        points = order.get("platformFeeBps")
        if not money(points) or points > 10000:
            raise DomainError("failed-precondition", "The wash commission needs configuration review.")
        commission = (int(base) * int(points) + 5000) // 10000
    if base < fee + commission:
        raise DomainError("failed-precondition", "The wash fees exceed its value. Contact support.")
    return {"captainPayPaise": base - fee - commission, "gatewayFeePaise": fee, "platformFeePaise": commission}


def _service_failure(order):
    policy = order.get("cancellationPolicy") or {}
    kind = policy.get("kind")
    cash = order["pricePaise"]
    if kind == "couponByTime":
        if any(policy.get(key) != value for key, value in _COUPON_POLICY.items()):
            raise DomainError("failed-precondition", "The refund-coupon policy is not configured.")
        coupon = 0 if order.get("couponReleased") else (order.get("couponReservedPaise") or 0)
        fee = order.get("gatewayFeePaise", 0 if cash == 0 else None)
        if not all(map(money, (cash, coupon, fee))) or fee > cash or not money(cash + coupon):
            raise DomainError("failed-precondition", "The gateway fee or funding is still being verified. Please check again.")
        return {"kind": "couponRequest", "phase": "serviceFailure", "couponPaise": cash + coupon - fee,
                "paidValuePaise": cash + coupon, "gatewayFeePaise": fee, "cancellationFeePaise": 0}
    if kind != "walletByTime":
        return None
    benefit = {"phase": "serviceFailure", "freeWashes": 0, "cashRefundPaise": 0, "feePaise": 0}
    if order.get("freeWashUsed"):
        return {**benefit, "kind": "walletRestored", "creditPaise": 0}
    total = cash + (0 if order.get("walletReleased") else (order.get("creditUsedPaise") or 0))
    return {**benefit, "kind": "credit", "creditPaise": total, "restoreReserved": False}


def _refund_request(db, tx, ref, order, benefit, now):
    request = db.document(f"refundRequests/{ref.id}")
    if request.get(transaction=tx).exists:
        return lambda: None
    modern = benefit["kind"] == "couponRequest"
    amount = benefit["couponPaise"] if modern else benefit["creditPaise"]
    if not money(amount):
        raise DomainError("failed-precondition", "The refund amount needs support review.")
    status = "pending" if amount > 0 else "ineligible"
    paid = benefit["paidValuePaise"] if modern else order["pricePaise"] + (
        0 if order.get("walletReleased") else (order.get("creditUsedPaise") or 0)
    )

    def write():
        tx.create(request, {
            "customerId": order["customerId"], "captainId": order.get("captainId"), "orderId": ref.id,
            "bookingRef": order["ref"], "paymentMode": order["paymentMode"],
            "paymentMerchant": order.get("paymentMerchant") or "trustkeyper", "amountPaise": amount,
            "paidValuePaise": paid, "gatewayFeePaise": benefit.get("gatewayFeePaise") if modern else order.get("gatewayFeePaise"),
            "calculation": "couponByTime" if modern else "savedHistoricalEntitlement",
            "phase": benefit.get("phase") or "historical", "reason": "serviceUnavailable", "serviceFailure": True,
            "status": status, "requestedAt": as_timestamp(now), "createdAt": as_timestamp(now), "updatedAt": _STAMP,
        })
        tx.update(ref, {"refundRequestId": request.id, "refundRequestStatus": status, "refundCouponAmountPaise": amount})

    return write


def _plan_visits(db, ref, order, windows, payment_id, fee, now):
    plan = order["plan"]
    total, days = plan["pricePaise"], plan["dates"]
    count = len(days)
    amounts, spare = divmod(int(total), count)
    fees, fee_spare = divmod(int(fee or 0), count)
    reset = {"razorpayOrderId", "nextPaymentCheckAt", "checkoutLease", "checkoutLeaseUntil", "paymentExpiresAt", "capacityCaptainId", "bookedAt"}
    base = {key: value for key, value in order.items() if key not in reset}
    later = []
    first = {}
    for index, day in enumerate(days):
        amount = amounts + (spare if index == 0 else 0)
        values = {"pricePaise": amount, "basePricePaise": amount}
        earnings = _earnings({**order, **values}, fees + (fee_spare if index == 0 else 0))
        fields = {"captainPayPaise": order.get("captainPayPaise"), **values, **earnings,
                  "planId": ref.id, "planVisit": index + 1, "planVisits": count, "planPricePaise": total}
        if index == 0:
            first = fields
            continue
        uid = document_hash(f"{ref.id}:visit:{index}")
        start, end = window_bounds(day, windows[0])
        _, last_end = window_bounds(day, windows[-1])
        later.append((db.document(f"orders/{uid}"), {
            **base, **fields, **windows[0], "ref": f"WH-{uid[:8].upper()}", "requestIdentity": f"{order['requestIdentity']}:visit:{index}",
            "day": day, "slotStart": as_timestamp(start), "slotEnd": as_timestamp(end), "lastSlotEnd": as_timestamp(last_end),
            "retentionDueAt": as_timestamp(last_end + 90 * 86400), "slotKey": None,
            "status": "scheduled", "paymentStatus": "captured", "paymentSource": "razorpay", "razorpayPaymentId": payment_id,
            "capacityReserved": False, "captainId": None, "walletReserved": False, "walletReleased": False,
            "creditUsedPaise": 0, "creditReservedLots": [], "freeWashUsed": False, "evidence": {},
            "createdAt": as_timestamp(now), "updatedAt": as_timestamp(now),
        }))
    return first, later


def _settle_booking(db, tx, ref, order, config, payment_id, rejected, fee, now):
    earnings = {} if rejected else _earnings(order, fee)
    order = {**order, **earnings}
    uid, mode = order["customerId"], order["paymentMode"]
    pending = db.document(f"customerState/{uid}").get(transaction=tx)
    wallet = wallet_ref(db, uid, mode).get(transaction=tx)
    windows = order.get("requestedWindows")
    if windows is None:
        windows = [{"startHour": order["startHour"], "endHour": order["endHour"]}]
    slots, available, captains = read_capacity(db, tx, ref.id, order, config, windows, now)
    selected = next((index for index, fits in enumerate(available)
                     if fits and window_bounds(order["day"], windows[index])[1] > now), None)
    reserve = (
        not rejected and order["status"] == "pendingPayment" and seconds(order.get("paymentExpiresAt")) > now
        and config.get("bookingsEnabled") is True and selected is not None
    )
    stamp_ms = round(now * 1000)
    coupon_released, coupon_write = prepare_complete_coupon(db, tx, ref.id, order, stamp_ms, not rejected)
    received = order["pricePaise"]
    updates, later = _plan_visits(db, ref, order, windows, payment_id, fee, now) if reserve and order.get("plan") else ({}, [])
    order = {**order, **updates}
    lock = None
    write_offers = lambda: None
    benefit = None
    write_refund_request = None
    cash_refund = False
    if reserve:
        slot, window, captain_id = slots[selected], windows[selected], captains[selected]
        start, end = window_bounds(order["day"], window)
        lock = capacity_lock(db, tx, captain_id, order, window) if captain_id else None
        booked = {**window, "slotKey": slot.id, "slotStart": as_timestamp(start), "slotEnd": as_timestamp(end)}
        if captain_id:
            booked["capacityCaptainId"] = captain_id
        write_offers = prepare_offers(db, tx, ref.id, {**order, **booked}, config, now)
        updates.update({**booked, "bookedAt": as_timestamp(now)})
    else:
        benefit = _service_failure(order) if not rejected else None
        cash_refund = not benefit and order["pricePaise"] > 0
        updates.update({
            "cancellationReason": "paymentMethodNotAllowed" if rejected else "slotUnavailable",
            "refundStatus": "queued" if cash_refund else "none",
            "refundAmountPaise": order["pricePaise"] if cash_refund else 0, "walletReleased": bool(order.get("walletReserved")),
        })
        if benefit:
            updates.update({"cancellationBenefit": benefit, "cancellationFeePaise": 0})
            if benefit["kind"] == "couponRequest" or (
                benefit["kind"] == "credit" and config.get("paymentBalanceMode") == "refundCouponsV1"
            ):
                write_refund_request = _refund_request(db, tx, ref, order, benefit, now)

    touch_lock(tx, lock)
    coupon_write()
    status = "searching" if reserve else "cancelled"
    tx.update(ref, {
        **earnings, **updates, **({"couponReleased": True} if coupon_released else {}),
        "status": status, "paymentStatus": "captured", "paymentSource": "razorpay", "razorpayPaymentId": payment_id,
        "capacityReserved": reserve, "nextPaymentCheckAt": _DELETE, "updatedAt": _STAMP,
    })
    tx.set(db.document(f"payments/{ref.id}"), {
        "customerId": uid, "paymentId": payment_id, "source": "razorpay", "amount": received,
        "currency": "INR", "status": "captured", "updatedAt": _STAMP,
    })
    if (pending.to_dict() or {}).get("pendingBookingId") == ref.id:
        tx.set(pending.reference, {"pendingBookingId": None}, merge=True)
    if reserve:
        tx.set(slot.reference, {"reserved": ((slot.to_dict() or {}).get("reserved") or 0) + 1}, merge=True)
    elif write_refund_request:
        write_refund_request()
    else:
        restore_wallet(tx, wallet, order, benefit or {}, stamp_ms)
    if cash_refund:
        tx.set(db.document(f"refunds/{ref.id}"), {
            "bookingId": ref.id, "customerId": uid, "paymentId": payment_id, "amount": order["pricePaise"],
            "paymentMode": mode, "paymentMerchant": order.get("paymentMerchant") or "trustkeyper", "status": "queued", "createdAt": _STAMP,
        })
    booking_event(tx, ref, "paymentCaptured", status=status)
    write_offers()
    for visit_ref, visit in later:
        tx.set(visit_ref, visit)


def capture_wallet_topup(db, payment, mapping, mode, merchant, now):
    topup_id = document_id(mapping.get("topupId"))
    ref = db.document(f"walletTopups/{topup_id}")

    @firestore.transactional
    def capture(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        credit, paid = order.get("amountPaise"), payment.get("amount")
        dynamic = order.get("feePolicy") == "customerAtTopupV1"
        fee = payment.get("fee") if dynamic else 0
        if (
            not money(paid) or not money(credit) or not money(fee) or paid - fee != credit or order.get("paymentMode") != mode
            or order.get("paymentMerchant") != merchant or payment.get("order_id") != order.get("razorpayOrderId") or payment.get("currency") != "INR"
        ):
            raise DomainError("permission-denied", "Wallet payment or gateway fee does not match.")
        payment_id = document_id(payment.get("id"), "payment")
        if order.get("paymentStatus") == "captured":
            if order.get("razorpayPaymentId") != payment_id:
                raise DomainError("already-exists", "This wallet payment is already confirmed.")
            return
        uid = order["customerId"]
        wallet = wallet_ref(db, uid, mode).get(transaction=tx)
        profile = db.document(f"users/{uid}").get(transaction=tx).to_dict() or {}
        pending = db.document(f"customerState/{uid}").get(transaction=tx)
        allowed = valid_customer(profile, require_role=False) and accepts_funding(payment, order.get("paymentPolicy"))
        stamp_ms = round(now * 1000)
        fields = {}
        if dynamic:
            fields["gatewayFeePaise"] = fee
        if allowed:
            balance, _ = change_credits(wallet.to_dict() or {}, stamp_ms, add=credit)
            tx.set(wallet.reference, {"customerId": uid, "paymentMode": mode, **balance, "updatedAt": _STAMP}, merge=True)
            fields["creditExpiresAt"] = as_timestamp(credit_expiry(stamp_ms) / 1000)
        else:
            tx.create(db.document(f"refunds/{topup_id}"), {
                "topupId": topup_id, "customerId": uid, "paymentId": payment_id, "amount": paid,
                "paymentMode": mode, "paymentMerchant": merchant, "status": "queued", "createdAt": _STAMP,
            })
        tx.update(ref, {
            **fields, "paymentStatus": "captured", "paidAmountPaise": paid, "razorpayPaymentId": payment_id,
            "status": "credited" if allowed else "refundPending", "refundStatus": "none" if allowed else "queued",
            "creditedPaise": credit if allowed else 0, "capturedAt": as_timestamp(now), "nextPaymentCheckAt": _DELETE, "updatedAt": _STAMP,
        })
        tx.create(db.document(f"payments/{topup_id}"), {
            "customerId": uid, "source": "walletTopup", "paymentId": payment_id, "amount": paid,
            "currency": "INR", "status": "captured", "updatedAt": _STAMP,
        })
        if (pending.to_dict() or {}).get("pendingTopupId") == topup_id:
            tx.set(pending.reference, {"pendingTopupId": None}, merge=True)

    capture(db.transaction())
    if mapping.get("customerId"):
        migrate_after_commit(db, mapping["customerId"], mode, round(now * 1000))


def _payment_mapping(db, provider_order_id):
    return db.document(f"paymentOrders/{document_id(provider_order_id)}").get().to_dict()


def capture_payment(db, payment, mode, merchant, now):
    if payment.get("status") != "captured":
        return
    merchant = merchant or "trustkeyper"
    mapping = _payment_mapping(db, payment.get("order_id"))
    if not mapping:
        raise DomainError("not-found", "Unknown payment order.")
    if (mapping.get("paymentMerchant") or "trustkeyper") != merchant or mapping.get("paymentMode") not in (None, mode):
        raise DomainError("permission-denied", "Payment merchant or mode does not match.")
    if mapping.get("kind") == "walletTopup":
        return capture_wallet_topup(db, payment, mapping, mode, merchant, now)
    ref = db.document(f"orders/{document_id(mapping.get('bookingId'))}")
    payment_id = document_id(payment.get("id"), "payment")

    @firestore.transactional
    def capture(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        if (
            not order or order.get("paymentMode") != mode or (order.get("paymentMerchant") or "trustkeyper") != merchant
            or payment.get("order_id") != order.get("razorpayOrderId") or not money(payment.get("amount"))
            or payment["amount"] != order.get("planPricePaise", order.get("pricePaise")) or payment.get("currency") != order.get("currency")
        ):
            raise DomainError("permission-denied", "Payment amount or order does not match.")
        legacy_customer = order.get("customerId") if order.get("walletReserved") else None
        if order.get("paymentStatus") == "captured":
            if order.get("razorpayPaymentId") != payment_id:
                raise DomainError("already-exists", "This booking already has a captured payment.")
            return legacy_customer
        accepted = accepts_funding(payment, order.get("paymentPolicy"))
        fee = payment.get("fee")
        if order.get("captainEarningsPolicy") in _EARNINGS and accepted and (not money(fee) or fee > order["pricePaise"]):
            raise DomainError("failed-precondition", "The payment provider is still confirming its fee. Check this payment again.")
        _settle_booking(db, tx, ref, order, config, payment_id, not accepted, fee, now)
        return legacy_customer

    uid = capture(db.transaction())
    if uid:
        migrate_after_commit(db, uid, mode, round(now * 1000))


def check_payment(db, providers, uid, data, now, *, verify=False, topup=False):
    identifier = data.get("topupId") if topup else data.get("bookingId")
    order_id = document_id(identifier)
    ref = db.document(f"{'walletTopups' if topup else 'orders'}/{order_id}")
    order = ref.get().to_dict() or {}
    if order.get("customerId") != uid:
        label = "wallet payment" if topup else "booking"
        raise DomainError("permission-denied", f"This {label} is not yours.")
    provider_id, mode, merchant = order.get("razorpayOrderId"), order.get("paymentMode"), order.get("paymentMerchant")
    if verify or (provider_id and order.get("paymentStatus") != "captured") or topup:
        provider = payment_provider(providers, mode, merchant)
        if verify:
            payment_id = document_id(data.get("paymentId"), "payment")
            if not provider_id or data.get("orderId") != provider_id or not provider.verify(provider_id, payment_id, data.get("signature")):
                raise DomainError("permission-denied", "Wallet payment verification failed." if topup else "Payment verification failed.")
            payment = provider.payment(payment_id)
            if payment.get("order_id") != provider_id or payment.get("id") != payment_id:
                raise DomainError("permission-denied", "Payment amount or order does not match.")
            capture_payment(db, payment, mode, merchant, now)
        elif provider_id and order.get("paymentStatus") != "captured":
            for payment in provider.order_payments(provider_id):
                capture_payment(db, payment, mode, merchant, now)
    if not verify and not topup and order.get("status") == "cancelled" and order.get("paymentStatus") == "captured":
        try:
            process_refund(db, providers, order_id, now, check_status=True)
        except PaymentProviderError:
            pass
    latest = ref.get().to_dict()
    result = {"topupId" if topup else "bookingId": order_id, "status": latest["status"], "paymentStatus": latest["paymentStatus"]}
    if not verify or topup:
        result["refundStatus"] = latest.get("refundStatus") or "none"
    if topup:
        result.update({"amountPaise": latest["amountPaise"], "creditedPaise": latest.get("creditedPaise") or 0,
                       "paidAmountPaise": latest.get("paidAmountPaise"), "gatewayFeePaise": latest.get("gatewayFeePaise")})
    return result


def capture_provider_event(db, providers, payment_id, provider_order_id, mode, merchant, now):
    if provider_order_id:
        mapping = _payment_mapping(db, provider_order_id)
        if not mapping:
            return
        if mapping.get("paymentMode") not in (None, mode) or (mapping.get("paymentMerchant") or "trustkeyper") != merchant:
            raise DomainError("permission-denied", "Payment merchant or mode does not match.")
    provider = payment_provider(providers, mode, merchant)
    verified = provider.payment(document_id(payment_id, "payment"))
    if verified.get("order_id") and _payment_mapping(db, verified["order_id"]):
        capture_payment(db, verified, mode, merchant, now)


def payment_failed_notice(db, payment, mode):
    payment_id, provider_order_id = payment.get("id"), payment.get("order_id")
    if not isinstance(payment_id, str) or not isinstance(provider_order_id, str):
        return
    results = query(db, "orders", ("razorpayOrderId", "==", provider_order_id)).limit(1).get()
    if not results:
        return
    snapshot = results[0]
    order = snapshot.to_dict()
    if order.get("status") == "pendingPayment" and order.get("paymentStatus") != "captured" and order.get("paymentMode") in (None, mode):
        save_notice(db, f"{payment_id}:paymentFailed", {
            "recipientId": order["customerId"], "role": "customer", "kind": "paymentFailed", "category": "payments",
            "orderId": snapshot.id, "returnOnly": True, "title": "Payment didn’t go through",
            "body": "Tap to go back to WashKrew and try again.",
        })
