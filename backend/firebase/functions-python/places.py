"""Google Places adapter and the guest discovery rate limits."""

import hashlib
import json
import re
from datetime import UTC, datetime
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from firebase_admin import firestore

from locations import DomainError, area_policy, js_length, limited_text, operations_config, save_location, valid_position


SEARCH_UNAVAILABLE = "Place search is unavailable. Try again or enter the address by hand."
PLACE_ID = re.compile(r"[A-Za-z0-9_-]{5,200}")
SESSION = re.compile(r"[A-Za-z0-9_-]{16,36}")


def _matches(pattern, value) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _normalize(value: str) -> str:
    return "".join(character for character in value.lower() if character.isalnum())


class GooglePlaces:
    def __init__(self, key: str, open_url=urlopen):
        self._key = key
        self._open_url = open_url

    def _request(self, path: str, mask: str, body: dict | None = None) -> dict:
        request = Request(
            "https://places.googleapis.com/v1/" + path,
            data=json.dumps(body).encode() if body is not None else None,
            method="POST" if body is not None else "GET",
            headers={"Content-Type": "application/json", "X-Goog-Api-Key": self._key, "X-Goog-FieldMask": mask},
        )
        try:
            with self._open_url(request, timeout=8) as response:
                return json.load(response)
        except HTTPError as error:
            error.close()
            raise DomainError("unavailable", SEARCH_UNAVAILABLE) from error

    def suggestions(self, query: str, origin: dict | None, token: str) -> list[dict]:
        if not query:
            if not origin:
                return []
            data = self._request("places:searchNearby", "places.id,places.displayName,places.formattedAddress", {
                "includedTypes": ["apartment_building", "apartment_complex", "condominium_complex", "housing_complex"],
                "locationRestriction": {"circle": {"center": origin, "radius": 5000}},
                "rankPreference": "DISTANCE", "maxResultCount": 8, "languageCode": "en",
            })
            entries = [(p.get("id"), (p.get("displayName") or {}).get("text"), p.get("formattedAddress"))
                       for p in (data.get("places") or [])[:8]]
        else:
            body = {"input": query, "includedRegionCodes": ["in"], "languageCode": "en", "regionCode": "in", "sessionToken": token}
            if origin:
                body.update({"locationBias": {"circle": {"center": origin, "radius": 15000}}, "origin": origin})
            data = self._request("places:autocomplete", "suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat", body)
            entries = []
            for suggestion in (data.get("suggestions") or [])[:8]:
                place = suggestion.get("placePrediction") or {}
                fields = place.get("structuredFormat") or {}
                entries.append((place.get("placeId"), (fields.get("mainText") or {}).get("text"), (fields.get("secondaryText") or {}).get("text")))
        return [{"placeId": place_id, "name": limited_text(name, 160), "address": limited_text(address, 400)}
                for place_id, name, address in entries if _matches(PLACE_ID, place_id) and isinstance(name, str) and name]

    def details(self, place_id: str, token: str) -> dict:
        query = urlencode({"languageCode": "en", "sessionToken": token})
        place = self._request(f"places/{place_id}?{query}", "id,displayName,formattedAddress,addressComponents,location")
        components = place.get("addressComponents") or []

        def component(kind: str, field: str = "longText") -> str:
            return next((item.get(field) or "" for item in components if kind in (item.get("types") or [])), "")

        def first_component(*kinds: str) -> str:
            return next((value for kind in kinds if (value := component(kind))), "")

        position = place.get("location")
        if place.get("id") != place_id or not valid_position(position) or component("country", "shortText") != "IN":
            raise DomainError("failed-precondition", "Choose an address in India.")
        return {
            "placeId": place_id, "name": limited_text((place.get("displayName") or {}).get("text"), 120),
            "address": limited_text(place.get("formattedAddress"), 400),
            "area": first_component("sublocality_level_1", "sublocality", "neighborhood", "route"),
            "city": first_component("locality", "administrative_area_level_3", "administrative_area_level_2"),
            "state": component("administrative_area_level_1"), "pincode": component("postal_code"),
            "latitude": position["latitude"], "longitude": position["longitude"],
        }


def _reserve_lookup(db, client_key: str, places: dict, now: float) -> None:
    day, minute = int(now // 86400), int(now // 60)
    key = hashlib.sha256(f"{day}:{client_key}".encode()).hexdigest()
    client_ref = db.document(f"placeLookupLimits/{key}")
    daily_ref = db.document(f"placeLookupLimits/day-{day}")
    configured_limit = places.get("dailyLimit")
    daily_limit = max(1, min(20000, configured_limit)) if type(configured_limit) is int else 1000

    @firestore.transactional
    def reserve(transaction):
        client = client_ref.get(transaction=transaction).to_dict() or {}
        daily = daily_ref.get(transaction=transaction).to_dict() or {}
        minute_count = client.get("minuteCount", 0) if client.get("minute") == minute else 0
        client_count, daily_count = client.get("dayCount", 0), daily.get("count", 0)
        if minute_count >= 30 or client_count >= 300 or daily_count >= daily_limit:
            raise DomainError("resource-exhausted", "Place search is busy. Try again shortly or enter the address by hand.")
        expires = datetime.fromtimestamp((day + 2) * 86400, UTC)
        transaction.set(client_ref, {"minute": minute, "minuteCount": minute_count + 1, "dayCount": client_count + 1, "expiresAt": expires})
        transaction.set(daily_ref, {"count": daily_count + 1, "expiresAt": expires})

    reserve(db.transaction())


def _limits_config(config: dict, provider) -> dict:
    places = (config.get("maps") or {}).get("places") or {}
    if places.get("enabled") is not True or provider is None:
        raise DomainError("failed-precondition", "Place search is not available. Enter the address by hand.")
    return places


def search_places(db, provider, data: dict, client_key: str, now: float) -> dict:
    query, token, origin = data.get("query"), data.get("sessionToken"), data.get("origin")
    if not isinstance(query, str) or js_length(query.strip()) > 120 or not _matches(SESSION, token):
        raise DomainError("invalid-argument", "Check the place search.")
    if "origin" in data and not valid_position(origin):
        raise DomainError("invalid-argument", "Check the search location.")
    query = query.strip()
    if js_length(query) < 2 and (query or origin is None):
        return {"suggestions": []}
    _reserve_lookup(db, client_key, _limits_config(operations_config(db), provider), now)
    if origin is not None:
        origin = {key: origin[key] for key in ("latitude", "longitude")}
    try:
        return {"suggestions": provider.suggestions(query, origin, token)}
    except DomainError:
        raise
    except Exception as error:
        raise DomainError("unavailable", SEARCH_UNAVAILABLE) from error


def select_place(db, provider, data: dict, client_key: str, now: float) -> dict:
    place_id, token = data.get("placeId"), data.get("sessionToken")
    if not _matches(PLACE_ID, place_id) or not _matches(SESSION, token):
        raise DomainError("invalid-argument", "Choose a place from the search results.")
    config = operations_config(db)
    _reserve_lookup(db, client_key, _limits_config(config, provider), now)
    try:
        place = provider.details(place_id, token)
    except DomainError:
        raise
    except Exception as error:
        raise DomainError("unavailable", "This address could not be loaded. Try again.") from error
    if area_policy(config):
        society = save_location(db, place)
        return {"place": place, "societyId": society["id"], "society": society}
    for society in config.get("societies") or []:
        if society.get("active") is not True:
            continue
        if (society.get("googlePlaceId") or society.get("mapPlaceId")) == place["placeId"] or (
            _normalize(society.get("name") or "") == _normalize(place["name"])
            and _normalize(society.get("city") or "Hyderabad") == _normalize(place["city"])
            and society.get("pincode") == place["pincode"]
        ):
            return {"place": place, "societyId": society["id"]}
    return {"place": place, "societyId": None}
