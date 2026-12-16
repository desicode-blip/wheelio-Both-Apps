"""Address and position rules shared by customer and Captain discovery."""

import hashlib
import math
import re
from decimal import ROUND_HALF_UP, Decimal

from firebase_admin import firestore


class DomainError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def document_hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()[:32]


def js_length(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def limited_text(value, maximum: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.encode("utf-16-le", errors="surrogatepass")[:2 * maximum].decode("utf-16-le", errors="ignore")


def finite_number(value) -> bool:
    return type(value) is int or (type(value) is float and math.isfinite(value))


def whole_number(value) -> bool:
    return type(value) is int or (type(value) is float and value.is_integer())


def valid_position(position) -> bool:
    if not isinstance(position, dict):
        return False
    latitude, longitude = position.get("latitude"), position.get("longitude")
    return (
        finite_number(latitude) and -90 <= latitude <= 90
        and finite_number(longitude) and -180 <= longitude <= 180
    )


def metres_between(a: dict, b: dict) -> int:
    lat_a, lon_a = a["latitude"], a["longitude"]
    lat_b, lon_b = b["latitude"], b["longitude"]
    h = math.sin(math.radians(lat_b - lat_a) / 2) ** 2
    h += math.cos(math.radians(lat_a)) * math.cos(math.radians(lat_b)) * math.sin(math.radians(lon_b - lon_a) / 2) ** 2
    return math.floor(6_371_000 * 2 * math.atan2(math.sqrt(h), math.sqrt(max(0, 1 - h))) + 0.5)


def bounded_text(value, minimum: int, maximum: int, label: str) -> str:
    value = value.strip() if isinstance(value, str) else None
    if value is None or not minimum <= js_length(value) <= maximum:
        raise DomainError("invalid-argument", f"Check {label}.")
    return value


def phone_actor(uid, token) -> str:
    if not uid:
        raise DomainError("unauthenticated", "Log in to continue.")
    phone = token.get("phone_number")
    if not isinstance(phone, str) or not re.fullmatch(r"\+91[6-9][0-9]{9}", phone):
        raise DomainError("permission-denied", "Verify your mobile number before continuing.")
    return uid


def area_policy(config: dict) -> bool:
    return config.get("coveragePolicy") == "captainAreaV1"


def operations_config(db) -> dict:
    return db.document("config/operations").get().to_dict() or {}


def _fixed_coordinate(value: int | float) -> str:
    return format(Decimal.from_float(float(value or 0)).quantize(Decimal("0.00001"), rounding=ROUND_HALF_UP), "f")


def save_location(db, place: dict) -> dict:
    position = place.get("location")
    if position is None:
        position = {key: place.get(key) for key in ("latitude", "longitude")}
    if not valid_position(position):
        raise DomainError("invalid-argument", "Confirm the building on the map.")
    name = place.get("name")
    name = name.strip() if isinstance(name, str) else ""
    if not 2 <= js_length(name) <= 120:
        raise DomainError("invalid-argument", "Enter the building or home name.")
    lat = _fixed_coordinate(position["latitude"])
    lon = _fixed_coordinate(position["longitude"])
    location_id = "loc_" + document_hash(f"{name.lower()}:{lat}:{lon}")
    entry = {
        "id": location_id,
        "name": name,
        "area": limited_text(place.get("area"), 120),
        "city": limited_text(place.get("city"), 80),
        "pincode": limited_text(place.get("pincode"), 6),
        "location": {key: position[key] for key in ("latitude", "longitude")},
        "active": True,
    }
    db.document(f"coverageLocations/{location_id}").set({**entry, "updatedAt": firestore.SERVER_TIMESTAMP})
    return entry


def match_service_location(db, data: dict) -> dict:
    if not valid_position(data):
        raise DomainError("invalid-argument", "Invalid location.")
    societies = operations_config(db).get("societies") or []
    matches = []
    for society in societies:
        position, radius = society.get("location"), society.get("serviceRadiusMetres")
        if society.get("active") and valid_position(position) and finite_number(radius) and radius > 0:
            distance = metres_between(data, position)
            if distance <= radius:
                matches.append((distance, society["id"]))
    if matches:
        return {"societyId": min(matches, key=lambda match: match[0])[1]}
    if data.get("suggest") is True:
        for society in societies:
            viewport = society.get("mapViewport") or {}
            low, high = viewport.get("low"), viewport.get("high")
            if society.get("active") and valid_position(low) and valid_position(high) and all(
                low[key] <= data[key] <= high[key] for key in ("latitude", "longitude")
            ):
                return {"societyId": society["id"], "matchKind": "mapSuggestion"}
    return {"societyId": None}


def check_service_address(db, uid: str | None, claims: dict, data: dict) -> dict:
    uid = phone_actor(uid, claims)
    config = operations_config(db)
    areas = area_policy(config)
    address = {
        "name": bounded_text(data.get("name"), 2, 120, "building name"),
        "area": bounded_text(data.get("area"), 0 if areas else 2, 120, "area"),
        "city": bounded_text(data.get("city"), 0 if areas else 2, 80, "city"),
        "pincode": bounded_text(data.get("pincode"), 0 if areas else 6, 6, "pincode"),
    }
    if (address["pincode"] or not areas) and not re.fullmatch(r"[1-9][0-9]{5}", address["pincode"]):
        raise DomainError("invalid-argument", "Check the pincode.")
    labels = {
        "addressName": address["name"], "addressArea": address["area"],
        "addressCity": address["city"], "addressPincode": address["pincode"],
    }
    if areas:
        if not valid_position(data.get("location")):
            raise DomainError("invalid-argument", "Select this building on the map or from the search results.")
        society = save_location(db, {**address, "location": data["location"]})
        return {"served": True, "society": {**society, **labels}}

    key = document_hash("|".join(" ".join(address[field].lower().split()) for field in ("name", "area", "city", "pincode")))
    reviewed = db.document(f"serviceAddresses/{key}").get().to_dict() or {}
    societies = [society for society in config.get("societies") or [] if society.get("active")]
    society = next((s for s in societies if s["name"].strip().lower() == address["name"].lower()
                    and s.get("pincode") == address["pincode"]
                    and (s.get("city") or "Hyderabad").lower() == address["city"].lower()), None)
    if society is None and reviewed.get("approved") is True:
        society = next((s for s in societies if s["id"] == reviewed.get("societyId")), None)
    request_id = document_hash(f"{uid}:{key}")
    record = {
        "customerId": uid, "address": address, "addressKey": key,
        "status": "approved" if society else "underReview", "updatedAt": firestore.SERVER_TIMESTAMP,
    }
    if society:
        record["societyId"] = society["id"]
    db.document(f"addressRequests/{request_id}").set(record, merge=True)
    if society:
        return {"served": True, "society": {**society, **labels}, "addressKey": key}
    return {"served": False, "requestId": request_id, "status": "underReview"}
