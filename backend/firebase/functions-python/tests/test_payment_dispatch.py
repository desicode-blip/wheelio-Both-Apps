"""Razorpay and Captain contracts against Firebase with a local provider double."""

import hashlib
import hmac
import io
import json
import os
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import firebase_admin
from firebase_admin import firestore

from availability import IST
from dispatch import as_timestamp, dispatch, slot_ref, window_bounds
from geohash import encode
from locations import DomainError
from payment_capture import capture_payment, check_payment
from razorpay import Razorpay
from refunds import process_refund
from test_account_actions import FUNCTIONS, PROJECT, post
from wallet_topup import create_wallet_topup

_SECRET = "local-razorpay-fixture"
_POSITION = {"latitude": 17.4, "longitude": 78.35}


def _sign(raw, secret=_SECRET):
    return hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()


class RazorpayContractTest(unittest.TestCase):
    def test_provider_card_details_and_refund_idempotency(self):
        calls = []

        def transport(request, timeout):
            calls.append(request)
            self.assertEqual(timeout, 20)
            self.assertTrue(request.get_header("Authorization").startswith("Basic "))
            self.assertNotIn("Authorization", request.headers)
            if request.full_url.endswith("/card"):
                result = {"type": "debit"}
            elif request.method == "POST":
                result = {"status": "pending", "id": "rfnd_fixture"}
            else:
                result = {"method": "card", "id": "pay_fixture"}
            return io.BytesIO(json.dumps(result).encode())

        provider = Razorpay("rzp_test_fixture", _SECRET, open_url=transport)
        self.assertTrue(provider.verify("order_fixture", "pay_fixture", _sign(b"order_fixture|pay_fixture")))
        self.assertFalse(provider.verify("order_other", "pay_fixture", _sign(b"order_fixture|pay_fixture")))
        self.assertEqual(provider.payment("pay_fixture")["card"]["type"], "debit")
        self.assertEqual(provider.refund("pay_fixture", 2500, "wh_example")["id"], "rfnd_fixture")
        self.assertEqual(calls[-1].get_header("X-refund-idempotency"), "wh_example")
        self.assertEqual(json.loads(calls[-1].data)["amount"], 2500)

    def test_test_mode_webhook_checks_raw_signature_and_ignores_unrelated_orders(self):
        raw = b'{"event":"payment.captured", "payload":{"payment":{"entity":{"id":"pay_unrelated","order_id":"order_unrelated"}}}}'
        url = f"{FUNCTIONS}/razorpayWebhook"

        def request(signature):
            return urlopen(Request(url, data=raw, headers={
                "Content-Type": "application/json", "X-Razorpay-Signature": signature,
            }), timeout=15)

        with self.assertRaises(HTTPError) as failure:
            request("0" * 64)
        self.assertEqual(failure.exception.code, 401)
        with request(_sign(raw)) as response:
            self.assertEqual(response.read(), b"OK")


class PaidDispatchEmulatorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host, auth_host = os.environ.get("FIRESTORE_EMULATOR_HOST"), os.environ.get("FIREBASE_AUTH_EMULATOR_HOST")
        if host not in ("localhost:8080", "127.0.0.1:8080") or auth_host not in ("localhost:9099", "127.0.0.1:9099"):
            raise RuntimeError("Run with the demo Firestore and Auth emulators.")
        app = firebase_admin.initialize_app(options={"projectId": PROJECT}, name="python-payment-tests")
        cls.addClassCleanup(firebase_admin.delete_app, app)
        cls.db = firestore.client(app)
        cls.clear_url = f"http://{host}/emulator/v1/projects/{PROJECT}/databases/(default)/documents"
        cls.captains = [cls.create_actor(auth_host, f"+91900000000{i}") for i in (4, 5)]

    @staticmethod
    def create_actor(auth_host, phone):
        auth_url = f"http://{auth_host}/identitytoolkit.googleapis.com/v1/accounts"
        verification = post(auth_url + ":sendVerificationCode?key=fixture", {"phoneNumber": phone})
        with urlopen(f"http://{auth_host}/emulator/v1/projects/{PROJECT}/verificationCodes", timeout=8) as response:
            code = next(item["code"] for item in json.load(response)["verificationCodes"]
                        if item["sessionInfo"] == verification["sessionInfo"])
        account = post(auth_url + ":signInWithPhoneNumber?key=fixture", {"sessionInfo": verification["sessionInfo"], "code": code})
        return account["localId"], account["idToken"]

    def setUp(self):
        with urlopen(Request(self.clear_url, method="DELETE"), timeout=8):
            pass
        self.now = time.time()
        self.day = (datetime.now(IST).date() + timedelta(days=1)).isoformat()
        self.window = {"startHour": 10, "endHour": 12}
        start, end = window_bounds(self.day, self.window)
        self.config = {"bookingsEnabled": True, "paymentMode": "test", "coveragePolicy": "captainAreaV1", "slotWindows": [self.window]}
        self.db.document("config/operations").set(self.config)
        self.order = self.db.document(f"orders/{self._testMethodName}")
        self.data = {
            "customerId": "fixture-customer", "captainId": None, "ref": "WH-FIXTURE", "societyId": "fixture-area",
            "societyName": "Example building", "area": "Example locality", "vehicleKind": "sedan", "vehicleName": "Sedan",
            "washKind": "wetOutside", "day": self.day, **self.window, "pricePaise": 10000, "basePricePaise": 10000,
            "paymentExpiresAt": as_timestamp(self.now + 900), "status": "pendingPayment", "paymentStatus": "unpaid",
            "razorpayOrderId": "order_fixture", "paymentMode": "test", "paymentMerchant": "trustkeyper", "currency": "INR",
            "paymentPolicy": "no-credit-card-checkout", "captainEarningsPolicy": "netGatewayPlusPlatformV1", "platformFeeBps": 300,
            "coveragePolicy": "captainAreaV1", "coverageLocation": _POSITION, "slotStart": as_timestamp(start), "slotEnd": as_timestamp(end),
            "requestedWindows": [self.window], "capacityReserved": False,
        }
        self.order.set(self.data)
        self.db.document("paymentOrders/order_fixture").set({"bookingId": self.order.id, "paymentMode": "test", "paymentMerchant": "trustkeyper"})
        self.payment = {"id": "pay_fixture", "order_id": "order_fixture", "status": "captured", "amount": 10000,
                        "fee": 236, "tax": 36, "currency": "INR", "method": "upi"}

    def make_captain(self, uid, **fields):
        self.db.document(f"captains/{uid}").set({
            "name": "Fixture Captain", "approved": True, "paymentMode": "test", "online": True,
            "workingSlots": [{"startMinute": 600, "endMinute": 720}], "position": _POSITION,
            "serviceArea": {"center": _POSITION, "radiusKm": 5, "geohash": encode(17.4, 78.35, 10)}, **fields,
        })

    def wait_for(self, condition):
        for _ in range(60):
            value = condition()
            if value:
                return value
            time.sleep(0.25)
        self.fail("Expected Firestore event did not arrive.")

    def test_signed_capture_delivers_only_eligible_offers_and_one_claim_wins(self):
        expected = {uid for uid, _ in self.captains}
        for uid in expected:
            self.make_captain(uid)
        self.make_captain("wrong-mode", paymentMode="live")
        self.make_captain("offline", online=False)
        self.make_captain("fixture-customer")
        self.make_captain("partial-hours", workingSlots=[{"startMinute": 660, "endMinute": 720}])
        self.make_captain("unapproved", approved=False)
        distant = {"latitude": 17.7, "longitude": 78.6}
        self.make_captain("out-of-area", serviceArea={"center": distant, "radiusKm": 1, "geohash": encode(17.7, 78.6, 10)})
        self.db.document("customerState/fixture-customer").set({"pendingBookingId": self.order.id})
        provider_calls = []

        def transport(request, timeout):
            provider_calls.append(request.full_url)
            return io.BytesIO(json.dumps(self.payment).encode())

        provider = Razorpay("rzp_test_fixture", _SECRET, open_url=transport)
        args = {"bookingId": self.order.id, "paymentId": "pay_fixture", "orderId": "order_fixture"}
        with self.assertRaises(DomainError):
            check_payment(self.db, {"test": provider}, "fixture-customer", {**args, "signature": "0" * 64}, self.now, verify=True)
        self.assertEqual(provider_calls, [])
        result = check_payment(self.db, {"test": provider}, "fixture-customer", {
            **args, "signature": _sign(b"order_fixture|pay_fixture"),
        }, self.now, verify=True)
        self.assertEqual(result, {"bookingId": self.order.id, "paymentStatus": "captured", "status": "searching"})
        saved = self.order.get().to_dict()
        self.assertEqual((saved["gatewayFeePaise"], saved["platformFeePaise"], saved["captainPayPaise"]), (236, 300, 9464))
        self.assertEqual({row.get("captainId") for row in self.db.collection("jobOffers").stream()}, expected)
        capture_payment(self.db, self.payment, "test", "trustkeyper", self.now)
        slot = slot_ref(self.db, self.data["societyId"], self.day, 10, "test")
        self.assertEqual(slot.get().get("reserved"), 1)
        self.assertIsNone(self.db.document("customerState/fixture-customer").get().get("pendingBookingId"))

        def recipients():
            ids = {row.get("recipientId") for row in self.db.collection("notifications").stream() if row.get("kind") == "offer"}
            return ids if ids == expected else None

        self.assertEqual(self.wait_for(recipients), expected)

        def claim(account):
            uid, token = account
            try:
                result = post(f"{FUNCTIONS}/claimJob", {"data": {"orderId": self.order.id}},
                              {"Authorization": f"Bearer {token}"})
                return uid, result["result"]["status"]
            except HTTPError as error:
                return uid, json.load(error)["error"]["status"]

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = dict(pool.map(claim, self.captains))
        winner = self.order.get().get("captainId")
        self.assertIn(winner, expected, f"Claim outcomes: {sorted(results.values())}")
        self.assertEqual(results[winner], "onTheWay")
        self.assertEqual(list(results.values()).count("onTheWay"), 1)
        self.assertEqual(sorted(row.get("status") for row in self.db.collection("jobOffers").stream()), ["accepted", "withdrawn"])

    def test_provider_mismatch_keeps_booking_unpaid(self):
        self.make_captain("fixture-eligible")
        with self.assertRaises(DomainError) as failed:
            capture_payment(self.db, {**self.payment, "amount": 10001}, "test", "trustkeyper", self.now)
        self.assertEqual(failed.exception.code, "permission-denied")
        self.assertEqual(self.order.get().get("paymentStatus"), "unpaid")
        self.assertEqual(list(self.db.collection("jobOffers").stream()), [])

    def test_capture_without_capacity_records_fee_adjusted_coupon_review(self):
        from payment_capture import _COUPON_POLICY

        self.order.update({"cancellationPolicy": _COUPON_POLICY})
        capture_payment(self.db, self.payment, "test", "trustkeyper", self.now)
        order = self.order.get().to_dict()
        self.assertEqual(order["status"], "cancelled")
        self.assertEqual(order["paymentStatus"], "captured")
        self.assertEqual(order["refundRequestStatus"], "pending")
        review = self.db.document(f"refundRequests/{self.order.id}").get().to_dict()
        self.assertEqual((review["amountPaise"], review["gatewayFeePaise"]), (9764, 236))
        self.assertFalse(self.db.document(f"refunds/{self.order.id}").get().exists)

    def test_legacy_topup_checks_confirmed_fees_and_credits_only_once(self):
        uid = "customer-topup-fixture"
        self.db.document(f"users/{uid}").set({"name": "Fixture customer", "roles": ["customer"]})
        self.db.document("config/operations").update({"walletTopupFeePolicy": "customerAtTopupV1", "walletFeeMerchantReady": True})
        payment = {"id": "pay_topup", "order_id": "order_topup", "status": "captured", "amount": 10236,
                   "fee": 236, "currency": "INR", "method": "upi"}

        def transport(request, timeout):
            if request.method == "POST":
                sent = json.loads(request.data)
                self.assertEqual(sent["amount"], 10000)
                result = {"id": "order_topup", "amount": 10000, "currency": "INR",
                          "convenience_fee_config": sent["convenience_fee_config"]}
            else:
                result = payment
            return io.BytesIO(json.dumps(result).encode())

        provider = Razorpay("rzp_test_fixture", _SECRET, open_url=transport)
        providers = {"test": provider}
        topup = create_wallet_topup(self.db, providers, uid, {"requestId": "order-fixture", "amountPaise": 10000}, self.now)
        self.assertEqual(topup["orderId"], "order_topup")
        args = {"topupId": topup["topupId"], "paymentId": "pay_topup", "orderId": "order_topup",
                "signature": _sign(b"order_topup|pay_topup")}
        first = check_payment(self.db, providers, uid, args, self.now, verify=True, topup=True)
        self.assertEqual(check_payment(self.db, providers, uid, args, self.now, verify=True, topup=True), first)
        self.assertEqual((first["creditedPaise"], first["paidAmountPaise"], first["gatewayFeePaise"]), (10000, 10236, 236))
        self.assertEqual(self.db.document(f"wallets/{uid}_test").get().get("creditPaise"), 10000)

    def test_payroll_assignment_plans_later_visit_and_skips_marketplace_offers(self):
        self.make_captain("payroll-eligible", employment="payroll", online=False)
        self.make_captain("market-eligible")
        later_day = (datetime.fromisoformat(self.day).date() + timedelta(days=2)).isoformat()
        self.order.update({"plan": {"pricePaise": 10000, "dates": [self.day, later_day]}, "requestIdentity": "fixture-plan"})
        capture_payment(self.db, self.payment, "test", "trustkeyper", self.now)
        dispatch(self.db, self.order.id, self.now)
        self.wait_for(lambda: self.order.get().get("captainId") == "payroll-eligible")
        later = self.wait_for(lambda: [row.to_dict() for row in self.db.collection("orders").stream()
                                      if row.get("day") == later_day and row.to_dict().get("captainId") == "payroll-eligible"])
        self.assertEqual(later[0]["status"], "scheduled")
        self.assertEqual(list(self.db.collection("jobOffers").stream()), [])

    def test_refund_recovers_provider_receipt_without_sending_again(self):
        refund = self.db.document(f"refunds/{self.order.id}")
        refund.set({"status": "retry", "paymentId": "pay_fixture", "amount": 10000, "paymentMode": "test",
                    "paymentMerchant": "trustkeyper", "nextAttemptAt": as_timestamp(self.now - 2),
                    "leaseUntil": as_timestamp(self.now + 300)})
        calls = []

        def transport(request, timeout):
            calls.append(request.method)
            result = {"items": [{"id": "rfnd_fixture", "payment_id": "pay_fixture", "amount": 10000, "status": "processed",
                                 "receipt": f"wh_{self.order.id}"}]}
            return io.BytesIO(json.dumps(result).encode())

        provider = Razorpay("rzp_test_fixture", _SECRET, open_url=transport)
        process_refund(self.db, {"test": provider}, self.order.id, self.now + 301)
        process_refund(self.db, {"test": provider}, self.order.id, self.now + 301)
        self.assertEqual(calls, ["GET"])
        self.assertEqual(refund.get().get("status"), "processed")
        self.assertEqual(self.order.get().get("refundStatus"), "processed")
