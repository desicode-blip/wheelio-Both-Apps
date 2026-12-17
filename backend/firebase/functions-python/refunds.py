"""Leased Razorpay refunds using the original payment merchant."""

from uuid import uuid4

from firebase_admin import firestore

from dispatch import as_timestamp, document_id, query, seconds
from locations import DomainError
from razorpay import PaymentProviderError, payment_provider

_STAMP = firestore.SERVER_TIMESTAMP
_DELETE = firestore.DELETE_FIELD


def _source_ref(db, refund, order_id):
    return db.document(f"{'walletTopups' if refund.get('topupId') else 'orders'}/{order_id}")


def apply_refund(db, order_id, refund, now, lease=None):
    ref = db.document(f"refunds/{document_id(order_id)}")
    if not refund.get("id") or refund.get("status") not in ("pending", "processed", "failed"):
        raise DomainError("internal", "Refund verification failed.")

    @firestore.transactional
    def apply(tx):
        order = ref.get(transaction=tx).to_dict() or {}
        if (
            not order or refund.get("payment_id") != order.get("paymentId") or refund.get("amount") != order.get("amount")
            or (order.get("providerRefundId") and order["providerRefundId"] != refund["id"])
        ):
            raise DomainError("internal", "Refund verification failed.")
        if order.get("status") == "processed" or (lease and order.get("lease") != lease):
            return
        status = {"processed": "processed", "failed": "needsReview", "pending": "submitted"}[refund["status"]]
        tx.update(ref, {
            "status": status, "providerRefundId": refund["id"], "leaseUntil": as_timestamp(0),
            "lastErrorCode": _DELETE, "lastErrorStatus": _DELETE, "updatedAt": _STAMP,
            "nextAttemptAt": as_timestamp(now + 300) if status == "submitted" else _DELETE,
        })
        tx.update(_source_ref(db, order, order_id), {
            "refundStatus": "delayed" if status == "needsReview" else status,
            "refundIssue": "providerFailed" if status == "needsReview" else _DELETE,
            "refundAmountPaise": order["amount"], "providerRefundId": refund["id"], "updatedAt": _STAMP,
        })

    apply(db.transaction())


def process_refund(db, providers, order_id, now, *, check_status=False):
    ref = db.document(f"refunds/{document_id(order_id)}")
    lease = str(uuid4())

    @firestore.transactional
    def take_lease(tx):
        refund = ref.get(transaction=tx).to_dict() or {}
        if (
            not refund or refund.get("status") in ("processed", "needsReview")
            or (check_status and not refund.get("providerRefundId")) or seconds(refund.get("leaseUntil")) > now
            or (not check_status and seconds(refund.get("nextAttemptAt")) > now)
        ):
            return None
        attempts = (refund.get("attempts") or 0) + 1
        tx.update(ref, {"status": "processing", "attempts": attempts, "lease": lease,
                        "leaseUntil": as_timestamp(now + 60), "updatedAt": _STAMP})
        return {**refund, "attempts": attempts}

    refund = take_lease(db.transaction())
    if refund is None:
        return
    source = _source_ref(db, refund, order_id)
    if refund["amount"] == 0:
        @firestore.transactional
        def clear_empty(tx):
            current = ref.get(transaction=tx).to_dict() or {}
            if current.get("lease") == lease and current.get("status") != "processed":
                tx.update(ref, {"status": "processed", "leaseUntil": as_timestamp(0), "nextAttemptAt": _DELETE, "updatedAt": _STAMP})
                tx.update(source, {"refundStatus": "processed", "refundIssue": _DELETE, "refundAmountPaise": 0, "updatedAt": _STAMP})

        clear_empty(db.transaction())
        return
    try:
        order = source.get().to_dict() or {}
        provider = payment_provider(providers, order.get("paymentMode") or refund.get("paymentMode") or "test",
                                    order.get("paymentMerchant") or refund.get("paymentMerchant"))
        if refund.get("providerRefundId"):
            verified = provider.fetch_refund(refund["providerRefundId"])
        else:
            request_id = f"wh_{order_id}"
            verified = provider.find_refund(refund["paymentId"], request_id)
            if verified is None:
                verified = provider.refund(refund["paymentId"], refund["amount"], request_id)
        apply_refund(db, order_id, verified, now, lease)
    except Exception as error:
        provider_error = isinstance(error, PaymentProviderError)
        invalid = isinstance(error, DomainError)
        rejected = provider_error and 400 <= error.status < 500 and error.status not in (409, 429)
        error_code = error.code if provider_error else "VERIFICATION_FAILED" if invalid else "PROVIDER_ERROR"
        error_status = error.status if provider_error else 0
        delay = min(3600, 300 * 2 ** min(refund["attempts"] - 1, 4))

        @firestore.transactional
        def fail(tx):
            current = ref.get(transaction=tx).to_dict() or {}
            if current.get("lease") != lease or current.get("status") == "processed":
                return
            tx.update(ref, {
                "status": "needsReview" if invalid else "retry", "leaseUntil": as_timestamp(0),
                "nextAttemptAt": _DELETE if invalid else as_timestamp(now + delay),
                "lastErrorCode": error_code, "lastErrorStatus": error_status, "updatedAt": _STAMP,
            })
            tx.update(source, {
                "refundStatus": "delayed", "refundIssue": "verificationFailed" if invalid else "providerRejected" if rejected else "providerUnavailable",
                "updatedAt": _STAMP,
            })

        fail(db.transaction())
        raise


def verify_refund_event(db, providers, refund, mode, merchant, now):
    refund_id = document_id(refund.get("id"), "refund")
    pending = query(db, "refunds", ("providerRefundId", "==", refund_id)).limit(1).get()
    if not pending:
        return
    record = pending[0]
    expected = record.to_dict()
    order = _source_ref(db, expected, record.id).get().to_dict() or {}
    if (
        order.get("paymentMode") != mode or (order.get("paymentMerchant") or "trustkeyper") != merchant
        or refund.get("payment_id") != expected.get("paymentId") or refund.get("amount") != expected.get("amount")
    ):
        raise DomainError("permission-denied", "Refund does not match this booking.")
    provider = payment_provider(providers, mode, merchant)
    apply_refund(db, record.id, provider.fetch_refund(refund_id), now)
