"""Cancel bookings without releasing funds or reserving capacity twice."""

from firebase_admin import firestore

from booking_policy import cancellation_benefit, cancellation_quote, service_failure_benefit
from credits import migrate_after_commit, money, prepare_complete_coupon, restore_wallet, wallet_ref
from dispatch import booking_event, document_id, query, seconds
from locations import DomainError, operations_config
from payment_capture import check_payment, prepare_refund_request

_STAMP = firestore.SERVER_TIMESTAMP
_CANCELLABLE = ("pendingPayment", "scheduled", "searching", "onTheWay")


def get_cancellation_quote(db, uid, data, now):
    order_id = document_id(data.get("orderId"))
    order = db.document(f"orders/{order_id}").get().to_dict() or {}
    if order.get("customerId") != uid:
        raise DomainError("permission-denied", "This booking is not yours.")
    if order.get("status") not in _CANCELLABLE:
        raise DomainError("failed-precondition", "This booking can no longer be cancelled.")
    if order.get("testBooking") is True:
        return {"quote": None}
    coupons = operations_config(db).get("paymentBalanceMode") == "refundCouponsV1"
    return {"quote": cancellation_quote(order_id, order, now, coupons)}


def cancel_booking(db, uid, data, now, *, expired=False, payment_expired=False, abandoned=False):
    order_id = document_id(data.get("orderId"))
    ref = db.document(f"orders/{order_id}")

    @firestore.transactional
    def cancel(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        if order.get("customerId") != uid:
            raise DomainError("permission-denied", "This booking is not yours.")
        status, captured = order["status"], order.get("paymentStatus") == "captured"
        if status == "cancelled" or (abandoned and (status != "pendingPayment" or captured)):
            return None
        if payment_expired and (status != "pendingPayment" or seconds(order.get("paymentExpiresAt")) > now):
            return None
        if expired and (seconds(order.get("slotEnd")) > now or order.get("arrivedAt")):
            return None
        if status not in _CANCELLABLE:
            raise DomainError("failed-precondition", "Contact support to cancel a wash that has started.")
        test = order.get("testBooking") is True
        coupons = config.get("paymentBalanceMode") == "refundCouponsV1"
        benefit = None
        if not test:
            if expired:
                benefit = service_failure_benefit(order)
            elif not payment_expired and not abandoned:
                benefit = cancellation_benefit(order, now)
                quote = cancellation_quote(order_id, order, now, coupons)
                if quote and data.get("confirmation") != quote["confirmation"]:
                    raise DomainError("failed-precondition", "Cancellation terms have changed. Review the amounts and confirm again.")
        default_fee = config.get("cancellationFeePaise") if not expired and status == "onTheWay" and benefit is None else 0
        fields = benefit or {}
        fee = 0 if test else fields.get("cancellationFeePaise", fields.get("feePaise", default_fee))
        fee_limit = order["pricePaise"]
        if fields.get("kind") == "couponRequest":
            fee_limit = fields["paidValuePaise"]
        elif fields.get("restoreReserved") is False:
            fee_limit += order.get("creditUsedPaise") or 0
        if not money(fee) or fee > fee_limit:
            raise DomainError("failed-precondition", "Cancellation terms are not configured. Contact support.")
        mode = order["paymentMode"]
        slot = db.document(f"slotCapacity/{order['slotKey']}").get(transaction=tx) if order.get("capacityReserved") else None
        captain = db.document(f"captains/{order['captainId']}").get(transaction=tx) if order.get("captainId") else None
        offers = query(db, "jobOffers", ("orderId", "==", order_id)).get(transaction=tx)
        wallet = wallet_ref(db, uid, mode).get(transaction=tx)
        pending = db.document(f"customerState/{uid}").get(transaction=tx)
        released, release_coupon = (False, lambda: None) if captured else prepare_complete_coupon(db, tx, order_id, order, round(now * 1000), False)
        refund_review = None
        if fields.get("kind") == "couponRequest" or (coupons and fields.get("kind") == "credit"):
            refund_review = prepare_refund_request(
                db, tx, ref, order, fields, now, service_failure=expired,
                reason="serviceUnavailable" if expired else "customerCancellation",
            )
        amount = 0
        if captured and not test:
            amount = fields.get("cashRefundPaise", 0) if benefit else order["pricePaise"] - fee
        reason = "customerCancelled"
        if abandoned:
            reason = "checkoutAbandoned"
        elif payment_expired:
            reason = "paymentExpired"
        elif expired:
            reason = "slotExpired"
        tx.update(ref, {
            "status": "cancelled", "cancelledAt": _STAMP, "capacityReserved": False, "walletReleased": bool(order.get("walletReserved")),
            **({"cancellationBenefit": benefit} if benefit else {}), "cancellationReason": reason, "refundStatus": "queued" if amount > 0 else "none",
            "refundAmountPaise": amount, "cancellationFeePaise": fee, "updatedAt": _STAMP,
            **({"couponReleased": True} if released else {}),
        })
        if refund_review:
            refund_review()
        else:
            restore_wallet(tx, wallet, order, fields, round(now * 1000))
        release_coupon()
        if (pending.to_dict() or {}).get("pendingBookingId") == order_id:
            tx.set(pending.reference, {"pendingBookingId": None}, merge=True)
        if slot is not None:
            tx.set(slot.reference, {"reserved": max(0, (slot.to_dict() or {}).get("reserved", 1) - 1)}, merge=True)
        if captain is not None and captain.exists:
            tx.update(captain.reference, {"activeJobCount": max(0, captain.to_dict().get("activeJobCount", 1) - 1), "updatedAt": _STAMP})
        for offer in offers:
            tx.update(offer.reference, {"status": "withdrawn", "closedReason": "cancelled", "updatedAt": _STAMP})
        if amount > 0:
            tx.set(db.document(f"refunds/{order_id}"), {
                "bookingId": order_id, "customerId": uid, "paymentId": order.get("razorpayPaymentId"), "amount": amount,
                "paymentMode": mode, "paymentMerchant": order.get("paymentMerchant") or "trustkeyper", "status": "queued", "createdAt": _STAMP,
            })
        booking_event(tx, ref, "customerCancelled", status="cancelled")
        return mode if not refund_review and order.get("walletReserved") else None

    legacy = cancel(db.transaction())
    if legacy:
        migrate_after_commit(db, uid, legacy, round(now * 1000))
    return {"ok": True}


def abandon_checkout(db, providers, uid, data, now):
    pending = data.get("bookingId")
    if pending is None:
        pending = (db.document(f"customerState/{uid}").get().to_dict() or {}).get("pendingBookingId")
    if not pending:
        return {"checkoutCancelled": False}
    order_id = document_id(pending)
    ref = db.document(f"orders/{order_id}")
    order = ref.get().to_dict() or {}
    if order.get("customerId") != uid:
        raise DomainError("permission-denied", "This booking is not yours.")
    if order.get("razorpayOrderId") and order.get("paymentStatus") != "captured":
        check_payment(db, providers, uid, {"bookingId": order_id}, now)
    cancel_booking(db, uid, {"orderId": order_id}, now, abandoned=True)
    latest = ref.get().to_dict()
    return {"bookingId": order_id, "status": latest["status"], "paymentStatus": latest["paymentStatus"],
            "checkoutCancelled": latest["status"] == "cancelled" and latest["paymentStatus"] != "captured"}
