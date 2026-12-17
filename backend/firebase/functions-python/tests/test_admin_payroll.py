"""Exercise admin callables with a synthetic, allowlisted Google emulator user."""

import json
import os
import time
import unittest
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import firebase_admin
from firebase_admin import firestore

from payroll import add_days, ist_day
from test_account_actions import FUNCTIONS, PROJECT, post


class AdminPayrollTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host, auth_host = os.environ.get("FIRESTORE_EMULATOR_HOST"), os.environ.get("FIREBASE_AUTH_EMULATOR_HOST")
        if host not in ("localhost:8080", "127.0.0.1:8080") or auth_host not in ("localhost:9099", "127.0.0.1:9099"):
            raise RuntimeError("Run with the demo Auth and Firestore emulators.")
        app = firebase_admin.initialize_app(options={"projectId": PROJECT}, name="python-admin-tests")
        cls.addClassCleanup(firebase_admin.delete_app, app)
        cls.db = firestore.client(app)
        cls.clear_url = f"http://{host}/emulator/v1/projects/{PROJECT}/databases/(default)/documents"
        cls.email = "washkrew-reviewer@example.test"
        sign_in = post(f"http://{auth_host}/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=fixture", {
            "requestUri": "http://localhost", "postBody": urlencode({
                "providerId": "google.com", "id_token": json.dumps({
                    "sub": "washkrew-reviewer-fixture", "email": cls.email, "email_verified": True,
                }),
            }),
        })
        cls.token = sign_in["idToken"]

    def setUp(self):
        with urlopen(Request(self.clear_url, method="DELETE"), timeout=8):
            pass
        self.reviewers = self.db.document("privateConfig/captainReviewers")
        self.reviewers.set({"emails": [self.email]})
        self.config = self.db.document("config/operations")
        self.config.set({
            "operatingModel": "marketplace", "bookingsEnabled": True,
            "societies": [{"id": "fixture", "name": "Fixture Society", "active": True}],
            "vehicleTypes": [{"kind": "hatchback", "name": "Hatchback", "pricePaise": 29900, "active": True}],
        })

    def call(self, endpoint, **data):
        return post(f"{FUNCTIONS}/{endpoint}", {"data": data}, {"Authorization": f"Bearer {self.token}"})["result"]

    def assert_error(self, code, endpoint, **data):
        with self.assertRaises(HTTPError) as failed:
            self.call(endpoint, **data)
        self.assertEqual(json.load(failed.exception)["error"]["status"], code)

    def test_dashboard_and_admin_pricing_require_an_allowlisted_reviewer(self):
        with self.assertRaises(HTTPError) as anonymous:
            post(f"{FUNCTIONS}/getAdminHome", {"data": {}})
        self.assertEqual(json.load(anonymous.exception)["error"]["status"], "UNAUTHENTICATED")
        self.reviewers.update({"emails": []})
        self.assert_error("PERMISSION_DENIED", "getAdminHome")
        self.reviewers.update({"emails": [self.email]})
        self.assertTrue(self.call("createAdminCustomer", name="Fixture Customer", phone="+919000000011")["invited"])
        self.assertEqual(self.call("getAdminHome")["counts"]["invitedCustomers"], 1)
        version = self.call("getVehiclePricing")["version"]
        changes = [{"kind": "hatchback", "pricePaise": 34900}]
        self.assertTrue(self.call("updateVehiclePricing", expectedVersion=version, prices=changes)["ok"])
        self.assert_error("ABORTED", "updateVehiclePricing", expectedVersion=version, prices=changes)
        self.assertEqual(self.call("getVehiclePricing")["vehicleTypes"][0]["pricePaise"], 34900)
        self.assertEqual(len(list(self.db.collection("pricingReviews").stream())), 1)

    def test_payroll_planner_billing_and_duplicate_payment_reference(self):
        self.assertEqual(self.call("setOperatingModel", model="payroll")["model"], "payroll")
        self.assertTrue(self.call("savePayrollSettings", upiId="fixture@bank", payeeName="Fixture Wash",
                                  billingDay=5, workdayEndHour=23)["ok"])
        self.assertEqual(self.call("getPayrollOverview")["settings"]["billingDay"], 5)
        captain_id = "fixture-payroll"
        self.db.document(f"captains/{captain_id}").set({
            "name": "Fixture Captain", "approved": True, "workStatus": "ready", "societyIds": ["fixture"],
        })
        self.assertEqual(self.call("setCaptainEmployment", captainId=captain_id, employment="payroll")["employment"], "payroll")
        today = ist_day(time.time())
        tomorrow = add_days(today, 1)
        customer = self.call("savePayrollCustomer", name="Fixture Customer", phone="+919000000012",
                             societyId="fixture", startDate=today, monthlyPricePaise=30000,
                             vehicles=[{"plate": "TEST0001", "parking": "B1"}],
                             plan={"weekdays": [1, 2, 3, 4, 5, 6, 7], "startHour": 8, "endHour": 10})
        self.assertGreater(customer["created"], 0)
        self.assertEqual(len(self.call("listPayrollCustomers", status="active")["customers"]), 1)
        jobs = self.call("getPayrollDay", day=tomorrow)["jobs"]
        self.assertEqual(len(jobs), 1)
        self.assertTrue(self.call("assignPayrollJob", orderId=jobs[0]["id"], captainId=captain_id, plannedMinute=510)["ok"])
        calendar = self.call("getCaptainMonth", month=tomorrow[:7], captainId=captain_id)
        self.assertIn(jobs[0]["id"], [job["id"] for job in calendar["jobs"]])
        self.assertEqual(self.call("setPayrollLeave", captainId=captain_id, day=tomorrow, onLeave=True)["reassigned"], 1)
        bills = self.call("listPayrollBills", month=today[:7])["bills"]
        self.assertEqual(len(bills), 1)
        bill_id = bills[0]["id"]
        self.assertEqual(bills[0]["dueOn"], f"{today[:7]}-05")
        params = {"billId": bill_id, "paidOn": today, "amountPaise": 12000, "upiRef": "fixture-unique-upi"}
        self.assertEqual(self.call("recordPayrollPayment", **params), {"status": "partial", "paidPaise": 12000})
        self.assert_error("ALREADY_EXISTS", "recordPayrollPayment", **params)
        self.assert_error("INVALID_ARGUMENT", "recordPayrollPayment", **{**params, "upiRef": "fixture-too-much", "amountPaise": 18001})
        self.assertEqual(self.call("recordPayrollPayment", **{**params, "upiRef": "fixture-balance", "amountPaise": 18000}),
                         {"status": "paid", "paidPaise": 30000})
        self.assertTrue(self.call("markPayrollReminder", billId=bill_id)["ok"])
        final = self.call("listPayrollBills", month=today[:7])["bills"][0]
        self.assertEqual((final["status"], len(final["payments"])), ("paid", 2))
