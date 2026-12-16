"""Contract tests for the Python discovery port on the isolated demo project."""

import hashlib
import io
import json
import os
import subprocess
import time
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import firebase_admin
from firebase_admin import firestore

from availability import IST, get_availability
from geohash import encode, query_bounds
from locations import DomainError, check_service_address, match_service_location
from places import GooglePlaces, search_places, select_place

PROJECT = "demo-wheelio"
TOKEN = "0123456789abcdef0123456789abcdef"
ORIGIN = {"latitude": 17.4, "longitude": 78.35}


class PlacesAdapterTest(unittest.TestCase):
    def test_provider_fields_are_limited_and_responses_are_sanitized(self):
        calls = []

        def provider(request, timeout):
            calls.append((request, timeout))
            if request.full_url.endswith("places:searchNearby"):
                result = {"places": [{"id": "mock_nearby", "displayName": {"text": "Example building"}, "formattedAddress": "Example area", "extra": True}]}
            else:
                result = {"suggestions": [{"placePrediction": {"placeId": "mock_typed", "structuredFormat": {"mainText": {"text": "Example building"}}}}, {}]}
            return io.BytesIO(json.dumps(result).encode())

        service = GooglePlaces("fixture-key", provider)
        self.assertEqual(service.suggestions("", ORIGIN, TOKEN), [{"placeId": "mock_nearby", "name": "Example building", "address": "Example area"}])
        self.assertEqual(service.suggestions("Example", ORIGIN, TOKEN), [{"placeId": "mock_typed", "name": "Example building", "address": ""}])
        self.assertEqual(json.loads(calls[0][0].data)["locationRestriction"]["circle"], {"center": ORIGIN, "radius": 5000})
        self.assertEqual(json.loads(calls[1][0].data)["sessionToken"], TOKEN)
        self.assertEqual(json.loads(calls[1][0].data)["includedRegionCodes"], ["in"])
        self.assertEqual(calls[1][1], 8)

    def test_details_rejects_off_region_result(self):
        response = {"id": "mock_typed", "location": ORIGIN, "addressComponents": [{"types": ["country"], "shortText": "US"}]}
        service = GooglePlaces("fixture-key", lambda *args, **kwargs: io.BytesIO(json.dumps(response).encode()))
        with self.assertRaisesRegex(DomainError, "Choose an address in India"):
            service.details("mock_typed", TOKEN)


class DiscoveryEmulatorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host = os.environ.get("FIRESTORE_EMULATOR_HOST")
        if host not in ("localhost:8080", "127.0.0.1:8080"):
            raise RuntimeError("Run with the demo Firestore emulator on port 8080.")
        cls.clear_url = f"http://{host}/emulator/v1/projects/{PROJECT}/databases/(default)/documents"
        cls.app = firebase_admin.initialize_app(options={"projectId": PROJECT}, name="python-discovery-tests")
        cls.db = firestore.client(cls.app)

    @classmethod
    def tearDownClass(cls):
        firebase_admin.delete_app(cls.app)

    def setUp(self):
        with urlopen(Request(self.clear_url, method="DELETE"), timeout=8):
            pass
        self.society = {"id": "test-society", "name": "Example Building", "area": "Example Area", "city": "Hyderabad", "pincode": "500001", "active": True, "location": ORIGIN, "serviceRadiusMetres": 250}
        self.config = {"bookingsEnabled": True, "societies": [self.society], "maps": {"places": {"enabled": True, "dailyLimit": 1}}, "paymentMode": "test", "slotWindows": [{"startHour": 10, "endHour": 12}]}
        self.db.document("config/operations").set(self.config)

    def test_lookup_limits_are_transactional_and_store_only_hashes(self):
        class Provider:
            def suggestions(self, query, origin, token):
                return [{"placeId": "test_place", "name": "Example Building", "address": ""}]

        now = time.time()
        result = search_places(self.db, Provider(), {"query": "Example", "sessionToken": TOKEN}, "demo-client", now)
        self.assertEqual(result["suggestions"][0]["placeId"], "test_place")
        with self.assertRaises(DomainError) as failure:
            search_places(self.db, Provider(), {"query": "Example", "sessionToken": TOKEN}, "another-client", now)
        self.assertEqual(failure.exception.code, "resource-exhausted")
        keys = {doc.id for doc in self.db.collection("placeLookupLimits").stream()}
        day = int(now // 86400)
        self.assertEqual(keys, {f"day-{day}", hashlib.sha256(f"{day}:demo-client".encode()).hexdigest()})

    def test_select_and_confirm_use_same_coverage_identity_as_node(self):
        class Provider:
            def details(self, place_id, token):
                return {"placeId": place_id, "name": "Example Building", "area": "Example Area", "city": "Hyderabad", "pincode": "500001", **ORIGIN}

        data = {"placeId": "test_place", "sessionToken": TOKEN}
        result = select_place(self.db, Provider(), data, "demo-client", time.time())
        self.assertEqual(result["societyId"], self.society["id"])
        self.assertEqual(list(self.db.collection("coverageLocations").stream()), [])
        self.db.document("config/operations").set({"coveragePolicy": "captainAreaV1"}, merge=True)
        address = {key: self.society[key] for key in ("name", "area", "city", "pincode", "location")}
        result = check_service_address(self.db, "demo-user", {"phone_number": "+919000000001"}, address)
        self.assertTrue(result["served"])
        identity = self.node_oracle("address", address)
        self.assertEqual(result, identity)
        self.assertEqual(match_service_location(self.db, ORIGIN), {"societyId": self.society["id"]})

    def test_geohash_ranges_match_node_across_geographic_edges(self):
        positions = [ORIGIN, {"latitude": -12.0, "longitude": 179.99}, {"latitude": 83.0, "longitude": -179.99}]
        expected = self.node_oracle("hashes", positions)
        self.assertEqual([query_bounds(p, 10_000) for p in positions], [[tuple(bounds) for bounds in item] for item in expected])

    def test_legacy_availability_matches_node_before_and_after_capacity_is_reserved(self):
        day = (datetime.now(IST) + timedelta(days=1)).date().isoformat()
        now = time.time()
        self.db.document("captains/legacy-captain").set({"approved": True, "paymentMode": "test", "societyIds": [self.society["id"]]})
        data = {"societyId": self.society["id"], "day": day}
        actual = get_availability(self.db, None, data, now)
        self.assertEqual(actual, self.node_oracle("availability", {"data": data, "now": now}))
        self.assertTrue(actual["slots"][0]["available"])
        key = hashlib.sha256(f"{self.society['id']}:{day}:10".encode()).hexdigest()[:32]
        self.db.document(f"slotCapacity/{key}").set({"reserved": 1})
        actual = get_availability(self.db, None, data, now)
        self.assertEqual(actual, self.node_oracle("availability", {"data": data, "now": now}))
        self.assertFalse(actual["slots"][0]["available"])

    def test_area_availability_matches_payroll_capacity_and_continuous_work_period(self):
        day = (datetime.now(IST) + timedelta(days=1)).date()
        now = time.time()
        self.db.document("config/operations").set({"coveragePolicy": "captainAreaV1"}, merge=True)
        ref = self.db.document("captains/payroll-captain")
        ref.set({"approved": True, "employment": "payroll", "paymentMode": "test", "online": False,
                 "workingSlots": [{"startMinute": 600, "endMinute": 720}], "windowCapacity": 2,
                 "serviceArea": {"center": ORIGIN, "radiusKm": 5, "geohash": encode(17.4, 78.35, 10)}})
        data = {"societyId": self.society["id"], "day": day.isoformat(), "position": ORIGIN}
        for jobs in range(3):
            actual = get_availability(self.db, None, data, now)
            self.assertEqual(actual, self.node_oracle("availability", {"data": data, "now": now}))
            self.assertEqual(actual["slots"][0]["available"], jobs < 2)
            self.db.document(f"orders/appointment-{jobs}").set({
                "day": day.isoformat(), "status": "searching", "capacityReserved": True, "paymentMode": "test",
                "capacityCaptainId": ref.id, "slotStart": datetime(day.year, day.month, day.day, 10, tzinfo=IST).astimezone(UTC),
                "slotEnd": datetime(day.year, day.month, day.day, 12, tzinfo=IST).astimezone(UTC),
            })
        ref.update({"workingSlots": [{"startMinute": 660, "endMinute": 720}]})
        for doc in self.db.collection("orders").stream():
            doc.reference.delete()
        self.assertFalse(get_availability(self.db, None, data, now)["slots"][0]["available"])

    def test_callable_discovery_and_sign_in_contract(self):
        base = f"http://127.0.0.1:5001/{PROJECT}/asia-south1"

        def call(method, data):
            req = Request(f"{base}/{method}", data=json.dumps({"data": data}).encode(), headers={"Content-Type": "application/json"})
            with urlopen(req, timeout=20) as response:
                return json.load(response)

        self.assertEqual(call("matchServiceLocation", ORIGIN)["result"], {"societyId": self.society["id"]})
        self.assertEqual(call("searchPlaceSuggestions", {"query": "a", "sessionToken": TOKEN})["result"], {"suggestions": []})
        with self.assertRaises(HTTPError) as failure:
            call("checkServiceAddress", {})
        self.assertEqual(failure.exception.code, 401)
        self.assertEqual(json.load(failure.exception)["error"]["status"], "UNAUTHENTICATED")

    def node_oracle(self, operation, payload):
        source = """
            import {readFileSync} from 'node:fs';
            import {initializeApp} from 'firebase-admin/app';
            import {getFirestore} from 'firebase-admin/firestore';
            import {geohashQueryBounds} from 'geofire-common';
            import {WashKrewService} from './src/service.mjs';
            const {operation,payload}=JSON.parse(readFileSync(0,'utf8'));
            initializeApp({projectId:'demo-wheelio'});
            const service=new WashKrewService({db:getFirestore(),now:()=>1000*payload.now});
            const result=operation==='hashes'?payload.map(p=>geohashQueryBounds([p.latitude,p.longitude],10000)):
              operation==='availability'?await service.availability(null,payload.data):
              await service.checkAddress({uid:'demo-user',token:{phone_number:'+919000000001'}},payload);
            console.log(JSON.stringify(result));
        """
        node_directory = Path(__file__).resolve().parents[2] / "functions"
        result = subprocess.run(["node", "--input-type=module", "-e", source], cwd=node_directory,
                                input=json.dumps({"operation": operation, "payload": payload}),
                                encoding="utf-8", capture_output=True, check=True, timeout=25)
        return json.loads(result.stdout)
