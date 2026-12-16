"""Server-owned Razorpay REST calls and signature verification."""

import base64
import hashlib
import hmac
import json
import re
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from locations import DomainError


class PaymentProviderError(Exception):
    def __init__(self, status, code=None):
        super().__init__(f"Payment provider request failed ({status}).")
        self.status = status
        valid = ("BAD_REQUEST_ERROR", "SERVER_ERROR", "GATEWAY_ERROR", "AUTHENTICATION_ERROR", "RATE_LIMIT_EXCEEDED")
        self.code = code if code in valid else "PROVIDER_ERROR"


def signature_matches(message, signature, secret):
    if not isinstance(signature, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", signature):
        return False
    expected = hmac.digest(secret.encode(), message, hashlib.sha256)
    return hmac.compare_digest(expected, bytes.fromhex(signature))


def accepts_funding(payment, policy):
    if policy not in ("no-credit-cards", "no-credit-card-checkout"):
        return True
    method = payment.get("method")
    if method == "card":
        return (payment.get("card") or {}).get("type") == "debit"
    if method == "upi":
        return policy == "no-credit-card-checkout" or (payment.get("upi") or {}).get("payer_account_type") == "bank_account"
    return method == "netbanking" or (policy == "no-credit-card-checkout" and method == "wallet")


def _decode(response):
    try:
        body = json.load(response)
    except (ValueError, UnicodeError):
        return None
    return body if isinstance(body, dict) else None


class Razorpay:
    def __init__(self, key_id, key_secret, open_url=urlopen):
        self.key_id = key_id
        self._secret = key_secret
        self._open_url = open_url

    def _request(self, path, body=None, headers=None):
        credentials = base64.b64encode(f"{self.key_id}:{self._secret}".encode()).decode("ascii")
        request = Request(
            "https://api.razorpay.com/v1" + path,
            method="POST" if body is not None else "GET",
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json", **(headers or {})},
        )
        request.add_unredirected_header("Authorization", f"Basic {credentials}")
        try:
            with self._open_url(request, timeout=20) as response:
                result = _decode(response)
        except HTTPError as error:
            with error:
                result = _decode(error) or {}
            error_body = result.get("error")
            code = error_body.get("code") if isinstance(error_body, dict) else None
            raise PaymentProviderError(error.code, code) from None
        except OSError:
            raise PaymentProviderError(0) from None
        if result is None:
            raise PaymentProviderError(502)
        return result

    def verify(self, order_id, payment_id, signature):
        return signature_matches(f"{order_id}|{payment_id}".encode(), signature, self._secret)

    def create_order(self, amount, receipt, booking_id, *, checkout_config=None, convenience_fees=None):
        payload = {"amount": amount, "currency": "INR", "receipt": receipt, "notes": {"wheelioBookingId": booking_id}}
        if checkout_config:
            payload["checkout_config_id"] = checkout_config
        if convenience_fees:
            payload["convenience_fee_config"] = convenience_fees
        return self._request("/orders", payload)

    def payment(self, payment_id):
        path = f"/payments/{quote(payment_id, safe='')}"
        payment = self._request(path)
        if payment.get("method") == "card" and not (payment.get("card") or {}).get("type"):
            payment["card"] = self._request(path + "/card")
        return payment

    def order_payments(self, order_id):
        response = self._request(f"/orders/{quote(order_id, safe='')}/payments")
        return [self.payment(item["id"]) if item.get("status") == "captured" and item.get("method") == "card"
                and not (item.get("card") or {}).get("type") else item for item in (response.get("items") or [])]

    def fetch_refund(self, refund_id):
        return self._request(f"/refunds/{quote(refund_id, safe='')}")

    def find_refund(self, payment_id, refund_id):
        for offset in range(0, 1000, 100):
            page = self._request(f"/payments/{quote(payment_id, safe='')}/refunds?count=100&skip={offset}").get("items")
            if not isinstance(page, list):
                raise PaymentProviderError(502)
            for item in page:
                if item.get("receipt") == refund_id or (item.get("notes") or {}).get("wheelioRefundId") == refund_id:
                    return item
            if len(page) < 100:
                return None
        raise PaymentProviderError(502)

    def refund(self, payment_id, amount, refund_id):
        return self._request(
            f"/payments/{quote(payment_id, safe='')}/refund",
            {"amount": amount, "notes": {"wheelioRefundId": refund_id}, "receipt": refund_id},
            {"X-Refund-Idempotency": refund_id},
        )


def payment_provider(providers, mode, merchant=None):
    merchant = merchant or "trustkeyper"
    if merchant not in ("trustkeyper", "washkrew"):
        raise DomainError("failed-precondition", "This booking merchant is not configured. Contact support.")
    key = mode if merchant == "trustkeyper" else f"{merchant}:{mode}"
    provider = providers.get(key)
    if mode not in ("test", "live") or provider is None or not provider.key_id.startswith(f"rzp_{mode}_"):
        raise DomainError("failed-precondition", "Payments are not configured for this booking. Contact support.")
    return provider
