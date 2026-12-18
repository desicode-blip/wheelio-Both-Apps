"""Separate Customer and Captain app databases: what each app database receives."""

import os
import unittest
from urllib.request import Request, urlopen

import firebase_admin
from firebase_admin import firestore

import app_databases as mirror

PROJECT = "demo-wheelio"


def clear(host, database):
    url = f"http://{host}/emulator/v1/projects/{PROJECT}/databases/{database}/documents"
    urlopen(Request(url, method="DELETE"), timeout=20).read()


class AppDatabasesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.host = os.environ.get("FIRESTORE_EMULATOR_HOST")
        if cls.host not in ("localhost:8080", "127.0.0.1:8080"):
            raise RuntimeError("Run with the demo Firestore emulator.")
        try:
            app = firebase_admin.get_app("app-db-tests")
        except ValueError:
            app = firebase_admin.initialize_app(options={"projectId": PROJECT}, name="app-db-tests")
        cls.db = firestore.client(app)
        cls.clients = {name: firestore.client(app, database_id=name) for name in mirror.DATABASES}

    def setUp(self):
        for database in ("(default)", *mirror.DATABASES):
            clear(self.host, database)

    def copy(self, path):
        return mirror.mirror_document(self.db, path, self.clients)

    def app(self, database, path):
        return self.clients[database].document(path).get().to_dict()

    def test_profiles_go_only_to_the_apps_the_person_uses_with_that_role_only(self):
        self.db.document("users/both").set({"roles": ["customer", "captain"], "name": "Ravi", "customerName": "Ravi C",
                                            "captainName": "Ravi K", "phone": "+919000000001"})
        self.db.document("users/rider").set({"roles": ["customer"], "name": "Meera"})
        self.assertEqual(self.copy("users/both"), {"customer", "captain"})
        self.assertEqual(self.copy("users/rider"), {"customer"})
        self.assertNotIn("captainName", self.app("customer", "users/both"))
        self.assertEqual(self.app("captain", "users/both")["captainName"], "Ravi K")
        self.assertNotIn("customerName", self.app("captain", "users/both"))
        self.assertIsNone(self.app("captain", "users/rider"))
        # Deleting the Captain role removes the profile from the Captain database.
        self.db.document("users/both").update({"roles": ["customer"]})
        self.copy("users/both")
        self.assertIsNone(self.app("captain", "users/both"))

    def test_bookings_reach_the_customer_and_only_the_assigned_captain(self):
        self.db.document("orders/o1").set({"customerId": "c1", "status": "searching", "createdAt": firestore.SERVER_TIMESTAMP})
        self.db.document("orders/o1/tracking/current").set({"etaMinutes": 5})
        self.assertEqual(self.copy("orders/o1"), {"customer"})
        self.copy("orders/o1/tracking/current")
        self.assertIsNone(self.app("captain", "orders/o1"))
        self.assertEqual(self.app("customer", "orders/o1/tracking/current")["etaMinutes"], 5)
        self.db.document("orders/o1").update({"captainId": "k1", "status": "onTheWay"})
        self.assertEqual(self.copy("orders/o1"), {"customer", "captain"})
        mirror.mirror_order_children(self.db, "o1", self.clients)
        self.assertEqual(self.app("captain", "orders/o1")["status"], "onTheWay")
        self.assertEqual(self.app("captain", "orders/o1/tracking/current")["etaMinutes"], 5)
        # Unassigned (sent back to the marketplace): the Captain copy goes.
        self.db.document("orders/o1").update({"captainId": firestore.DELETE_FIELD, "status": "searching"})
        self.copy("orders/o1")
        mirror.mirror_order_children(self.db, "o1", self.clients)
        self.assertIsNone(self.app("captain", "orders/o1"))
        self.assertIsNone(self.app("captain", "orders/o1/tracking/current"))
        # Deleted in the master: deleted everywhere.
        self.db.document("orders/o1").delete()
        self.copy("orders/o1")
        self.assertIsNone(self.app("customer", "orders/o1"))

    def test_each_collection_goes_to_its_own_app(self):
        rows = {
            "wallets/c1_live": ({"freeWashes": 1}, {"customer"}),
            "coupons/x": ({"customerId": "c1"}, {"customer"}),
            "captains/k1": ({"approved": True}, {"captain"}),
            "jobOffers/o1_k1": ({"captainId": "k1"}, {"captain"}),
            "earnings/o1": ({"captainId": "k1"}, {"captain"}),
            "config/operations": ({"bookingsEnabled": True}, {"customer", "captain"}),
            "availabilitySignals/current": ({"revision": 3}, {"customer", "captain"}),
            "notifications/n1": ({"recipientId": "c1", "role": "customer"}, {"customer"}),
            "notifications/n2": ({"recipientId": "k1", "role": "captain"}, {"captain"}),
        }
        for path, (data, _) in rows.items():
            self.db.document(path).set(data)
        for path, (_, wanted) in rows.items():
            self.assertEqual(self.copy(path), wanted, path)
        # Server-only data never leaves the master.
        for path in ("privateConfig/captainReviewers", "config/secretThing", "payrollCustomers/p1", "adminInvites/x"):
            self.db.document(path).set({"x": 1})
            self.assertEqual(self.copy(path), set(), path)
            self.assertIsNone(self.app("customer", path))
            self.assertIsNone(self.app("captain", path))

    def test_backfill_copies_everything_once_and_name_changes_come_back(self):
        self.db.document("users/c1").set({"roles": ["customer"], "name": "Old"})
        self.db.document("orders/o1").set({"customerId": "c1", "captainId": "k1"})
        self.db.document("orders/o1/events/e1").set({"kind": "paid"})
        counts = mirror.backfill(self.db, self.clients)
        self.assertEqual((counts["users"], counts["orders"]), (1, 1))
        self.assertEqual(self.app("captain", "orders/o1/events/e1")["kind"], "paid")
        self.assertTrue(mirror.copy_name_back(self.db, "c1", {"name": "  Meera Shah "}))
        master = self.db.document("users/c1").get().to_dict()
        self.assertEqual((master["name"], master["customerName"]), ("Meera Shah", "Meera Shah"))
        self.assertFalse(mirror.copy_name_back(self.db, "c1", {"name": "Meera Shah"}), "no loop")
        self.assertFalse(mirror.copy_name_back(self.db, "c1", {"name": "x"}), "too short")
        self.assertFalse(mirror.copy_name_back(self.db, "nobody", {"name": "Some One"}))

    @unittest.skipUnless(os.environ.get("FUNCTIONS_EMULATOR_HOST") or os.environ.get("FIREBASE_EMULATOR_HUB"), "needs the Functions emulator")
    def test_the_deployed_triggers_copy_writes_and_bring_the_name_back(self):
        import time
        self.db.document("users/live1").set({"roles": ["customer"], "name": "First Name"})
        self.db.document("orders/live1").set({"customerId": "live1", "status": "searching"})

        def wait(check):
            for _ in range(100):
                if check():
                    return True
                time.sleep(0.1)
            return False

        self.assertTrue(wait(lambda: (self.app("customer", "orders/live1") or {}).get("status") == "searching"))
        self.assertTrue(wait(lambda: self.app("customer", "users/live1") is not None))
        self.clients["customer"].document("users/live1").update({"name": "Second Name", "customerName": "Second Name"})
        self.assertTrue(wait(lambda: self.db.document("users/live1").get().to_dict().get("name") == "Second Name"))
        self.assertIsNone(self.app("captain", "orders/live1"))


if __name__ == "__main__":
    unittest.main()
