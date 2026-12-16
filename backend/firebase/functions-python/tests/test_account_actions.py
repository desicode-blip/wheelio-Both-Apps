"""Callable and website contracts using fabricated data in Firebase emulators."""

import json
import os
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import firebase_admin
from firebase_admin import firestore

from locations import document_hash

PROJECT = "demo-wheelio"
FUNCTIONS = f"http://127.0.0.1:5001/{PROJECT}/asia-south1"


def post(url, data, headers=None):
    request = Request(url, data=json.dumps(data).encode(), headers={"Content-Type": "application/json", **(headers or {})})
    with urlopen(request, timeout=15) as response:
        return json.load(response)


class AccountFunctionsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host, auth_host = os.environ.get("FIRESTORE_EMULATOR_HOST"), os.environ.get("FIREBASE_AUTH_EMULATOR_HOST")
        if host not in ("localhost:8080", "127.0.0.1:8080") or auth_host not in ("localhost:9099", "127.0.0.1:9099"):
            raise RuntimeError("Run with the demo Auth and Firestore emulators.")
        app = firebase_admin.initialize_app(options={"projectId": PROJECT}, name="python-account-tests")
        cls.addClassCleanup(firebase_admin.delete_app, app)
        cls.db = firestore.client(app)
        cls.clear_url = f"http://{host}/emulator/v1/projects/{PROJECT}/databases/(default)/documents"
        auth_url = f"http://{auth_host}/identitytoolkit.googleapis.com/v1/accounts"
        verification = post(auth_url + ":sendVerificationCode?key=fixture", {"phoneNumber": "+919000000002"})
        with urlopen(f"http://{auth_host}/emulator/v1/projects/{PROJECT}/verificationCodes", timeout=8) as response:
            code = next(item["code"] for item in json.load(response)["verificationCodes"]
                        if item["sessionInfo"] == verification["sessionInfo"])
        account = post(auth_url + ":signInWithPhoneNumber?key=fixture", {"sessionInfo": verification["sessionInfo"], "code": code})
        cls.uid, cls.id_token = account["localId"], account["idToken"]

    def setUp(self):
        with urlopen(Request(self.clear_url, method="DELETE"), timeout=8):
            pass
        self.profile = self.db.document(f"users/{self.uid}")
        self.profile.set({"customerPushEnabled": False, "captainPushEnabled": True, "roles": ["customer", "captain"]})

    def call(self, name, data):
        return post(f"{FUNCTIONS}/{name}", {"data": data}, {"Authorization": f"Bearer {self.id_token}"})["result"]

    def assert_callable_error(self, name, data, status):
        with self.assertRaises(HTTPError) as failed:
            self.call(name, data)
        self.assertEqual(json.load(failed.exception)["error"]["status"], status)

    def test_push_preferences_and_role_scoped_token_cleanup(self):
        customer = "fixture-customer-token-0001"
        captain = "fixture-captain-token-0001"
        self.call("registerPushToken", {"role": "captain", "token": captain})
        self.assert_callable_error("registerPushToken", {"role": "customer", "token": customer}, "PERMISSION_DENIED")
        self.call("setPushPreference", {"role": "customer", "enabled": True})
        self.call("registerPushToken", {"role": "customer", "token": customer})
        self.call("setPushPreference", {"role": "customer", "enabled": False})
        self.assertFalse(self.db.document(f"deviceTokens/{document_hash(customer)}").get().exists)
        self.assertTrue(self.db.document(f"deviceTokens/{document_hash(captain)}").get().exists)
        self.call("saveNotificationPreferences", {
            "role": "captain", "enabled": True, "soundOn": True, "quietHours": False,
            "mutedUntil": None, "offCategories": ["money"], "jobAlertSound": "off",
        })
        self.assertEqual(self.profile.get().get("notificationPreferences.captain.jobAlertSound"), "off")
        self.call("removePushToken", {"token": captain})
        self.assertFalse(self.db.document(f"deviceTokens/{document_hash(captain)}").get().exists)

    def test_notification_batch_is_atomic_when_any_entry_belongs_to_someone_else(self):
        mine = self.db.document("notifications/my-fixture")
        mine.set({"recipientId": self.uid, "read": False})
        self.db.document("notifications/other-fixture").set({"recipientId": "another-user", "read": False})
        self.assert_callable_error("readNotification", {"notificationIds": ["my-fixture", "other-fixture"]}, "PERMISSION_DENIED")
        self.assertFalse(mine.get().get("read"))
        self.call("readNotification", {"action": "delete", "notificationIds": ["my-fixture", "my-fixture"]})
        self.assertTrue(mine.get().get("read"))
        self.assertIsNotNone(mine.get().get("deletedAt"))

    def test_support_request_is_idempotent_and_blocks_removed_roles(self):
        support = {"role": "customer", "requestId": "example", "kind": "payment", "note": "Emulator fixture"}
        result = self.call("createSupportRequest", support)
        self.assertEqual(self.call("createSupportRequest", support), result)
        self.assert_callable_error("createSupportRequest", {**support, "requestId": "different"}, "RESOURCE_EXHAUSTED")
        self.assertEqual(result["requestId"], document_hash(f"{self.uid}:example"))
        self.profile.update({"deletedRoles": {"customer": True}})
        self.assert_callable_error("createSupportRequest", support, "PERMISSION_DENIED")

    def test_website_intake_deduplicates_and_rejects_over_limit(self):
        endpoint = f"{FUNCTIONS}/accountDeletionRequest"
        data = {"role": "customer", "phone": "+919000000003", "name": "Emulator fixture"}
        self.assertEqual(post(endpoint, {"website": "bot"}), {"reference": None})
        self.assertEqual(list(self.db.collection("accountDeletionRequests").stream()), [])
        first = post(endpoint, data, {"Origin": "https://washkrew.com"})
        self.assertEqual(post(endpoint, data), first)
        self.assertEqual(len(list(self.db.collection("accountDeletionRequests").stream())), 1)
        second = post(endpoint, {**data, "role": "captain"})
        self.assertNotEqual(first, second)
        with self.assertRaises(HTTPError) as limited:
            post(endpoint, {**data, "role": "both"})
        self.assertEqual(limited.exception.code, 429)
        self.assertEqual(limited.exception.headers["Cache-Control"], "no-store")
        with self.assertRaises(HTTPError) as origin:
            post(endpoint, data, {"Origin": "https://example.com"})
        self.assertEqual(origin.exception.code, 403)

    def test_saved_places_and_phone_updates_follow_the_authenticated_account(self):
        self.db.document("config/operations").set({
            "societies": [{"id": "fixture-place", "name": "Example building", "active": True}],
        })
        self.db.document(f"captains/{self.uid}").set({"phone": "+919000000009"})
        payload = {"societyId": "fixture-place", "tower": "A", "floor": "1"}
        first = self.call("saveCustomerPlace", payload)
        self.assertEqual(self.call("saveCustomerPlace", payload), first)
        self.assertEqual(len(self.profile.get().get("savedPlaces")), 1)
        expected = "+919000000002"
        self.assertEqual(self.call("syncVerifiedPhone", {"phone": "+919000000009"}), {"ok": True, "phone": expected})
        self.assertEqual(self.profile.get().get("phone"), expected)
        self.assertEqual(self.db.document(f"captains/{self.uid}").get().get("phone"), expected)

    def test_photo_consent_uses_paid_order_and_current_revision(self):
        order = self.db.document("orders/consent-fixture")
        order.set({"customerId": self.uid, "status": "washing", "paymentStatus": "unpaid"})
        fields = {"orderId": order.id, "policyVersion": "vehicle-after-photos-toggle-v2", "expectedRevision": 0}
        self.assert_callable_error("setBookingPhotoAi", {**fields, "enabled": True}, "FAILED_PRECONDITION")
        order.update({"paymentStatus": "captured"})
        self.assertEqual(self.call("setBookingPhotoAi", {**fields, "enabled": True})["revision"], 1)
        self.assertEqual(self.call("setBookingPhotoAi", {**fields, "enabled": False})["revision"], 2)
        self.assert_callable_error("setBookingPhotoAi", {**fields, "enabled": True}, "ABORTED")
