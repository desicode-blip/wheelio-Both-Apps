"""Verify Firestore delivery triggers and FCM payloads with synthetic records."""

import os
import time
import unittest
from datetime import UTC, datetime, timedelta

import firebase_admin
from firebase_admin import firestore, messaging

from locations import document_hash
from notifications import order_notices, push_tone, save_job_offer, schedule_notices, send_inbox_push
from test_account_actions import PROJECT, clear_firestore


class NotificationPolicyTest(unittest.TestCase):
    def test_quiet_hours_and_offer_preferences(self):
        quiet = datetime(2026, 12, 10, 20, tzinfo=UTC)
        settings = {"enabled": True, "quietHours": True, "soundOn": True, "offCategories": ["money"]}
        self.assertEqual(push_tone({"role": "captain", "kind": "offer"}, settings, quiet, True), "loud")
        self.assertEqual(push_tone({"role": "customer", "kind": "washing"}, settings, quiet, True), "off")
        self.assertIsNone(push_tone({"role": "captain", "kind": "approved"}, settings, quiet, True))
        self.assertIsNone(push_tone({"role": "captain", "kind": "offer"}, settings, quiet, False))

    def test_cancellation_notices_preserve_roles_and_refund_copy(self):
        result = order_notices({"status": "searching"}, {
            "status": "cancelled", "customerId": "example-customer", "captainId": "example-captain",
            "refundRequestId": "example-refund",
        })
        self.assertEqual([notice["role"] for notice in result], ["customer", "captain"])
        self.assertIn("refund coupon", result[0]["body"])
        self.assertNotIn("coupon", result[1]["body"])


class PlanChangeNoticeTest(unittest.TestCase):
    """18 Dec 2026 (Aman): a payroll Captain hears when their calendar changes."""
    DAYS = ("2026-12-18", "2026-12-19")
    JOB = {"operatingModel": "payroll", "status": "planned", "day": "2026-12-18", "plate": "TS09AB1234", "startHour": 7}

    def notices(self, before, after):
        return [(n["recipientId"], n["change"], n["body"]) for n in schedule_notices({**self.JOB, **before}, {**self.JOB, **after}, *self.DAYS)]

    def test_added_moved_and_removed(self):
        self.assertEqual(self.notices({"captainId": None}, {"captainId": "shah", "plannedMinute": 440}),
                         [("shah", "added", "TS09AB1234 today at 7:20 AM.")])
        self.assertEqual(self.notices({"captainId": "shah", "plannedMinute": 440}, {"captainId": "shah", "plannedMinute": 600}),
                         [("shah", "moved", "TS09AB1234 is now today at 10:00 AM.")])
        self.assertEqual(self.notices({"captainId": "shah", "plannedMinute": 440}, {"captainId": None, "plannedMinute": None}),
                         [("shah", "removed", "TS09AB1234 today at 7:20 AM is no longer yours.")])
        self.assertEqual(self.notices({"captainId": "shah"}, {"captainId": "ravi", "plannedMinute": 480}),
                         [("shah", "removed", "TS09AB1234 today at 7:00 AM is no longer yours."), ("ravi", "added", "TS09AB1234 today at 8:00 AM.")])
        self.assertEqual(self.notices({"captainId": "shah"}, {"captainId": "shah", "status": "cancelled"}),
                         [("shah", "removed", "TS09AB1234 today at 7:00 AM was cancelled.")])

    def test_quiet_for_far_days_other_fields_and_marketplace(self):
        self.assertEqual(self.notices({"captainId": None, "day": "2026-12-25"}, {"captainId": "shah", "day": "2026-12-25"}), [])
        self.assertEqual(self.notices({"captainId": "shah"}, {"captainId": "shah", "status": "onTheWay"}), [])
        market = {"operatingModel": "marketplace"}
        self.assertEqual(schedule_notices({**self.JOB, **market}, {**self.JOB, **market, "captainId": "x"}, *self.DAYS), [])
        self.assertEqual(push_tone({"role": "captain", "kind": "planChanged"}, {"quietHours": True}, datetime(2026, 12, 10, 20, tzinfo=UTC), True), "loud")

    def test_payroll_cancellation_is_not_announced_twice(self):
        result = order_notices({"status": "planned"}, {**self.JOB, "status": "cancelled", "captainId": "shah"})
        self.assertEqual([n for n in result if n["role"] == "captain"], [])


class NotificationEmulatorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host = os.environ.get("FIRESTORE_EMULATOR_HOST")
        if host not in ("localhost:8080", "127.0.0.1:8080"):
            raise RuntimeError("Run with the demo Firestore emulator.")
        cls.clear_url = f"http://{host}/emulator/v1/projects/{PROJECT}/databases/(default)/documents"
        app = firebase_admin.initialize_app(options={"projectId": PROJECT}, name="python-notification-tests")
        cls.addClassCleanup(firebase_admin.delete_app, app)
        cls.db = firestore.client(app)

    def setUp(self):
        clear_firestore(self.clear_url)

    def test_order_and_offer_events_write_inbox_entries(self):
        end = datetime.now(UTC) + timedelta(minutes=5)
        order = self.db.document("orders/example-order")
        order.set({"status": "pendingPayment", "customerId": "example-customer"})
        order.update({"status": "searching"})
        self.db.document("jobOffers/example-offer").create({
            "status": "pending", "expiresAt": end, "captainId": "example-captain", "orderId": order.id,
        })
        notices = {}
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            notices = {doc.get("role"): doc.to_dict() for doc in self.db.collection("notifications").stream()
                       if doc.to_dict().get("orderId") == order.id}
            if set(notices) == {"customer", "captain"}:
                break
            time.sleep(0.25)
        self.assertEqual(set(notices), {"customer", "captain"})
        self.assertTrue(notices["customer"]["returnOnly"])
        self.assertEqual(notices["captain"]["offerExpiresAt"], end)
        self.assertEqual(notices["captain"]["orderId"], order.id)

    def test_event_retries_keep_the_existing_notice(self):
        now = datetime.now(UTC)
        offer = {"status": "pending", "expiresAt": now + timedelta(seconds=20), "captainId": "sample-captain", "orderId": "sample"}
        save_job_offer(self.db, "fixture-event", offer, now)
        ref = self.db.document(f"notifications/{document_hash('fixture-event')}")
        ref.update({"read": True})
        save_job_offer(self.db, "fixture-event", offer, now)
        save_job_offer(self.db, "expired-event", {**offer, "expiresAt": now}, now)
        self.assertTrue(ref.get().get("read"))
        self.assertEqual(len(list(self.db.collection("notifications").stream())), 1)

    def test_fcm_uses_role_tokens_and_removes_only_unregistered_result(self):
        token = "example-unregistered"
        pending = self.db.document("deviceTokens/example-captain-device")
        other = self.db.document("deviceTokens/example-customer-device")
        pending.set({"uid": "fixture-user", "role": "captain", "token": token})
        other.set({"uid": "fixture-user", "role": "customer", "token": "other-token"})
        notice = {"recipientId": "fixture-user", "role": "captain", "kind": "offer", "title": "Offer", "body": "Open app", "orderId": "sample"}

        def send(message):
            self.assertEqual(message.tokens, [token])
            self.assertEqual(message.apns.payload.aps.sound, "job_alert.wav")
            self.assertEqual(message.android.notification.channel_id, "job_alerts")
            self.assertEqual(message.data, {"role": "captain", "orderId": "sample"})
            return messaging.BatchResponse([messaging.SendResponse(None, messaging.UnregisteredError("fixture"))])

        with self.assertLogs(level="ERROR"):
            send_inbox_push(self.db, "fixture-notice", notice, datetime.now(UTC), send=send)
        self.assertFalse(pending.get().exists)
        self.assertTrue(other.get().exists)
