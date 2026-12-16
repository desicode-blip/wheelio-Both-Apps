"""Captain availability and coverage updates shared by both booking models."""

from firebase_admin import firestore

from availability import _whole_work_periods
from dispatch import as_timestamp, can_take_jobs, refresh_captain_offers, signal
from geohash import encode
from locations import DomainError, area_policy, bounded_text, finite_number, match_service_location, operations_config, valid_position, whole_number

_STAMP = firestore.SERVER_TIMESTAMP
_COMPATIBILITY_WINDOWS = ((6, 10), (10, 14), (14, 18))


def _slots(periods):
    normalized = _whole_work_periods(periods)
    if normalized is None:
        raise DomainError("invalid-argument", "Choose your working hours.")
    return [{"startMinute": int(start), "endMinute": int(end)} for start, end in normalized]


def save_service_area(db, uid, data):
    center, radius, label = data.get("center"), data.get("radiusKm"), data.get("label")
    if not valid_position(center) or not whole_number(radius) or not 1 <= radius <= 10:
        raise DomainError("invalid-argument", "Choose a map centre, area name and radius from 1 to 10 km.")
    try:
        label = bounded_text(label, 2, 120, "area name")
    except DomainError:
        raise DomainError("invalid-argument", "Choose a map centre, area name and radius from 1 to 10 km.") from None
    slots = _slots(data.get("workingSlots"))
    days = {}
    if "workingDays" in data:
        values = data["workingDays"]
        if not isinstance(values, list) or not 1 <= len(values) <= 7 or any(
            not whole_number(day) or not 1 <= day <= 7 for day in values
        ) or len(set(values)) != len(values):
            raise DomainError("invalid-argument", "Choose the days you work.")
        days = {"workingDays": sorted(map(int, values))}
    ref = db.document(f"captains/{uid}")

    @firestore.transactional
    def save(tx):
        captain = ref.get(transaction=tx).to_dict() or {}
        if not captain or captain.get("deletionStatus"):
            raise DomainError("permission-denied", "Complete your Captain account first.")
        area = {
            "center": {key: center[key] for key in ("latitude", "longitude")},
            "radiusKm": radius, "label": label, "version": (captain.get("serviceArea") or {}).get("version", 0) + 1,
        }
        tx.update(ref, {
            "serviceArea": {**area, "geohash": encode(center["latitude"], center["longitude"], 10), "updatedAt": _STAMP},
            "workingSlots": slots, **days, "areaPreference": {"mode": "serviceArea"}, "updatedAt": _STAMP,
        })
        signal(db, tx)
        return area

    return {"ok": True, "serviceArea": save(db.transaction())}


def _legacy_windows(windows):
    if not isinstance(windows, list) or not 1 <= len(windows) <= 3:
        raise DomainError("invalid-argument", "Choose your working hours.")
    pairs = [(window.get("startHour"), window.get("endHour")) for window in windows if isinstance(window, dict)]
    if len(pairs) != len(windows) or any(pair not in _COMPATIBILITY_WINDOWS for pair in pairs) or len(set(pairs)) != len(pairs):
        raise DomainError("invalid-argument", "Choose your working hours.")
    return [{"startHour": start, "endHour": end} for start, end in pairs]


def _area_preference(value, captain, config):
    mode = value.get("mode") if isinstance(value, dict) else None
    if mode not in ("all", "radius", "societies", "place"):
        raise DomainError("invalid-argument", "Choose an area preference.")
    result = {"mode": mode}
    if mode == "societies":
        chosen = value.get("societyIds")
        allowed = (captain.get("societyIds") or []) if captain.get("approved") else [
            society["id"] for society in config.get("societies") or [] if society.get("active")
        ]
        if not isinstance(chosen, list) or not 1 <= len(chosen) <= 10 or any(item not in allowed for item in chosen):
            raise DomainError("permission-denied", "Choose available societies within your approval.")
        result["societyIds"] = list(dict.fromkeys(chosen))
    if mode == "radius":
        radius = value.get("radiusKm")
        if not finite_number(radius) or not 1 <= radius <= 50 or not valid_position(captain.get("position")):
            raise DomainError("failed-precondition", "Allow location access before choosing a distance filter.")
        result["radiusKm"] = radius
    if mode == "place":
        result["place"] = bounded_text(value.get("place"), 2, 100, "area")
    return result


def set_preferences(db, uid, data):
    config = operations_config(db)
    if "workingSlots" in data:
        slots = _slots(data["workingSlots"])
        windows = [{"startHour": start, "endHour": end} for start, end in _COMPATIBILITY_WINDOWS if not slots or any(
            slot["startMinute"] < end * 60 and slot["endMinute"] > start * 60 for slot in slots
        )]
    else:
        slots = firestore.DELETE_FIELD
        windows = _legacy_windows(data.get("workingWindows"))
    ref = db.document(f"captains/{uid}")

    @firestore.transactional
    def save(tx):
        captain = ref.get(transaction=tx).to_dict() or {}
        if not captain or captain.get("deletionStatus"):
            raise DomainError("permission-denied", "Complete your Captain account first.")
        fields = {"workingSlots": slots, "workingWindows": windows, "updatedAt": _STAMP}
        if "areaPreference" in data:
            fields["areaPreference"] = _area_preference(data["areaPreference"], captain, config)
        tx.update(ref, fields)

    save(db.transaction())
    return {"ok": True}


def set_online(db, uid, data, now):
    online = data.get("online")
    if type(online) is not bool:
        raise DomainError("invalid-argument", "Choose online or offline.")
    ref = db.document(f"captains/{uid}")

    @firestore.transactional
    def save(tx):
        captain = ref.get(transaction=tx).to_dict() or {}
        config = db.document("config/operations").get(transaction=tx).to_dict() or {}
        if online and area_policy(config):
            area = captain.get("serviceArea") or {}
            radius = area.get("radiusKm")
            if not valid_position(area.get("center")) or not finite_number(radius) or not 1 <= radius <= 10 or (
                _whole_work_periods(captain.get("workingSlots")) is None
            ):
                raise DomainError("failed-precondition", "Set your serving area and working hours before going online.")
        if not captain.get("approved"):
            raise DomainError("permission-denied", "Your captain account must be approved before going online.")
        if online and not can_take_jobs(captain):
            raise DomainError("failed-precondition", "New jobs are paused pending the operations review. Open Help to ask for a review.")
        if online and not area_policy(config) and not captain.get("societyIds"):
            raise DomainError("failed-precondition", "Choose at least one approved society.")
        tx.update(ref, {"online": online, "lastSeenAt": _STAMP, "updatedAt": _STAMP})
        if captain.get("online") is not online:
            signal(db, tx)

    save(db.transaction())
    if online:
        refresh_captain_offers(db, uid, now)
    return {"online": online}


def set_position(db, uid, data, now):
    if not valid_position(data):
        raise DomainError("invalid-argument", "Invalid location.")
    ref = db.document(f"captains/{uid}")
    if not ref.get().exists:
        raise DomainError("permission-denied", "Complete your Captain account first.")
    location = match_service_location(db, data)
    ref.update({
        "position": {"latitude": data["latitude"], "longitude": data["longitude"], "updatedAt": as_timestamp(now)},
        "locationSocietyId": location["societyId"], "updatedAt": _STAMP,
    })
    return {"ok": True}
