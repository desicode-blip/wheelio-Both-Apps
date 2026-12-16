"""Preparing legacy top-ups with a leased gateway order."""

import re
from uuid import uuid4

from firebase_admin import firestore

from credits import money, valid_customer
from dispatch import as_timestamp, seconds
from locations import DomainError, document_hash
from razorpay import payment_provider

_STAMP = firestore.SERVER_TIMESTAMP
_DYNAMIC = "customerAtTopupV1"
_METHODS = ("card", "upi", "netbanking", "wallet")


def _reference(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", value):
        raise DomainError("invalid-argument", "Invalid wallet payment reference.")
    return value


def _convenience_fees():
    return {
        "label": "Payment gateway fee", "message": "Gateway fee is added once. The order amount becomes usable wallet credit.",
        "rules": [{"method": method, "fee": {"payee": "customer", "percentage_value": "100"}} for method in _METHODS],
    }


def create_wallet_topup(db, providers, uid, data, now):
    request = _reference(data.get("requestId"))
    amount = data.get("amountPaise")
    if not money(amount) or not 100 <= amount <= 1000000:
        raise DomainError("invalid-argument", "Choose an amount from ₹1 to ₹10,000.")
    topup_id = "wt_" + document_hash(f"{uid}:{request}")
    ref = db.document(f"walletTopups/{topup_id}")
    lease = str(uuid4())

    @firestore.transactional
    def prepare(tx):
        old = ref.get(transaction=tx).to_dict()
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        user = db.document(f"users/{uid}").get(transaction=tx).to_dict() or {}
        state = db.document(f"customerState/{uid}").get(transaction=tx)
        if config.get("paymentBalanceMode") == "refundCouponsV1" or config.get("walletTopupsEnabled") is False:
            raise DomainError("failed-precondition", "WashKrew no longer offers wallet top-ups. Check the status of any earlier payment from its booking or contact support.")
        if not user.get("name") or not valid_customer(user, require_role=user.get("roles") is not None):
            raise DomainError("failed-precondition", "Complete your Customer account first.")
        mode, merchant = config.get("paymentMode"), config.get("paymentMerchant")
        if mode not in ("test", "live") or (mode == "live" and merchant != "washkrew"):
            raise DomainError("failed-precondition", "Wallet payments are not configured.")
        if old is not None:
            if old.get("customerId") != uid or old.get("amountPaise") != amount:
                raise DomainError("failed-precondition", "Reopen the original wallet payment before retrying.")
            if old.get("paymentStatus") == "captured" or old.get("razorpayOrderId"):
                return old
            if seconds(old.get("checkoutLeaseUntil")) > now:
                raise DomainError("aborted", "Your wallet payment is being prepared. Please wait.")
            tx.update(ref, {"checkoutLease": lease, "checkoutLeaseUntil": as_timestamp(now + 30)})
            return old
        dynamic = config.get("walletTopupFeePolicy") == _DYNAMIC
        if dynamic and config.get("walletFeeMerchantReady") is not True:
            raise DomainError("failed-precondition", "Wallet top-ups are temporarily unavailable while Razorpay enables gateway fees. Existing credit and direct booking payments still work.")
        pending = (state.to_dict() or {}).get("pendingTopupId")
        if pending:
            earlier = db.document(f"walletTopups/{_reference(pending)}").get(transaction=tx).to_dict() or {}
            if earlier.get("paymentStatus") != "captured" and seconds(earlier.get("paymentExpiresAt")) > now:
                raise DomainError("already-exists", "Check your pending wallet payment before adding more money.")
        order = {
            "customerId": uid, "requestId": request, "amountPaise": amount, "currency": "INR",
            "paymentMode": mode, "paymentMerchant": merchant or "trustkeyper", "paymentPolicy": "no-credit-card-checkout",
            "status": "pending", "paymentStatus": "unpaid", "createdAt": as_timestamp(now),
            "paymentExpiresAt": as_timestamp(now + 900), "checkoutLease": lease, "checkoutLeaseUntil": as_timestamp(now + 30),
        }
        if dynamic:
            order["feePolicy"] = _DYNAMIC
        tx.create(ref, order)
        tx.set(state.reference, {"pendingTopupId": topup_id}, merge=True)
        return order

    order = prepare(db.transaction())
    if order.get("paymentStatus") == "captured":
        return {
            "topupId": topup_id, "amountPaise": order["amountPaise"], "creditedPaise": order.get("creditedPaise") or 0,
            "paidAmountPaise": order.get("paidAmountPaise"), "gatewayFeePaise": order.get("gatewayFeePaise"),
            "status": order["status"], "paymentStatus": "captured", "refundStatus": order.get("refundStatus") or "none", "paid": True,
        }
    if seconds(order.get("paymentExpiresAt")) <= now:
        raise DomainError("failed-precondition", "This wallet payment expired. Check its status before starting another.")
    provider = payment_provider(providers, order["paymentMode"], order["paymentMerchant"])
    provider_id = order.get("razorpayOrderId")
    if not provider_id:
        fees = _convenience_fees() if order.get("feePolicy") == _DYNAMIC else None
        try:
            created = provider.create_order(amount, topup_id, topup_id, convenience_fees=fees)
            rules = (created.get("convenience_fee_config") or {}).get("rules") or []
            if fees:
                confirmed = {rule.get("method") for rule in rules if (rule.get("fee") or {}).get("payee") == "customer"
                             and (rule.get("fee") or {}).get("percentage_value") == "100"}
                if not confirmed.issuperset(_METHODS):
                    raise DomainError("failed-precondition", "The payment gateway has not confirmed the top-up fee. Contact support before paying.")
        except Exception:
            @firestore.transactional
            def release(tx):
                current = ref.get(transaction=tx).to_dict() or {}
                if current.get("checkoutLease") == lease:
                    tx.update(ref, {"checkoutLeaseUntil": as_timestamp(0)})

            release(db.transaction())
            raise
        provider_id = created.get("id")
        if not isinstance(provider_id, str) or not re.fullmatch(r"order_[A-Za-z0-9_-]+", provider_id) or (
            created.get("amount") != amount or created.get("currency") != "INR"
        ):
            raise DomainError("internal", "Wallet payment could not be prepared.")

        @firestore.transactional
        def link(tx):
            current = ref.get(transaction=tx).to_dict() or {}
            if current.get("checkoutLease") != lease or current.get("razorpayOrderId"):
                raise DomainError("aborted", "Reopen your wallet payment.")
            tx.update(ref, {"razorpayOrderId": provider_id, "checkoutLeaseUntil": as_timestamp(0),
                            "nextPaymentCheckAt": as_timestamp(now + 120), "updatedAt": _STAMP})
            tx.create(db.document(f"paymentOrders/{provider_id}"), {
                "kind": "walletTopup", "topupId": topup_id, "customerId": uid,
                "paymentMode": order["paymentMode"], "paymentMerchant": order["paymentMerchant"],
            })

        link(db.transaction())
    return {"topupId": topup_id, "purpose": "walletTopup", "keyId": provider.key_id, "orderId": provider_id,
            "amount": amount, "feePolicy": order.get("feePolicy"), "currency": "INR", "testMode": order["paymentMode"] == "test"}
