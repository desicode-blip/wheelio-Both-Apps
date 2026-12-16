"""Read-model for guest booking windows, including legacy society capacity."""

import math
import re
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta, timezone

from google.cloud.firestore_v1.base_query import FieldFilter

from geohash import query_bounds
from locations import (
    DomainError, area_policy, bounded_text, document_hash, finite_number, metres_between,
    operations_config, valid_position, whole_number,
)

IST = timezone(timedelta(hours=5, minutes=30))
BLOCKED = ("blocked", "refresher")


def _whole_work_periods(periods):
    if not isinstance(periods, list) or len(periods) > 4:
        return None
    ordered = []
    for period in periods:
        start, end = (period.get("startMinute"), period.get("endMinute")) if isinstance(period, dict) else (None, None)
        if not whole_number(start) or not whole_number(end) or start < 240 or end > 1320 or end - start < 60 or start % 30 or end % 30:
            return None
        ordered.append((start, end))
    merged = []
    for start, end in sorted(ordered):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def _works(captain: dict, window: dict, day: date, elapsed_minutes: float, whole: bool) -> bool:
    days = captain.get("workingDays")
    if isinstance(days, list) and days and day.isoweekday() not in days:
        return False
    start, end = window["startHour"] * 60, window["endHour"] * 60
    remaining_start = max(start, elapsed_minutes)
    if remaining_start >= end:
        return False
    periods = captain.get("workingSlots")
    if whole:
        merged = _whole_work_periods(periods)
        return merged is not None and 240 <= start and end <= 1320 and (
            not merged or any(low <= start and end <= high for low, high in merged)
        )
    if isinstance(periods, list):
        return not periods or any(p["startMinute"] < end and p["endMinute"] > remaining_start for p in periods)
    windows = captain.get("workingWindows") or []
    return not windows or any(p["startHour"] <= window["startHour"] and p["endHour"] >= window["endHour"] for p in windows)


def _covers(captain: dict, position: dict) -> bool:
    area = captain.get("serviceArea") or {}
    center, radius = area.get("center"), area.get("radiusKm")
    return valid_position(center) and valid_position(position) and finite_number(radius) and 1 <= radius <= 10 and metres_between(center, position) <= radius * 1000


def _legacy_area_fits(captain: dict, society_id: str, society: dict) -> bool:
    preference = captain.get("areaPreference") or {}
    mode = preference.get("mode")
    if not preference or mode == "all":
        return True
    if mode == "societies":
        return society_id in (preference.get("societyIds") or [])
    if mode == "place":
        return (preference.get("place") or "").lower() == (society.get("area") or "").lower()
    area = (captain.get("serviceArea") or {}) if mode == "serviceArea" else preference
    center = area.get("center") if mode == "serviceArea" else captain.get("position")
    position, radius = society.get("location"), area.get("radiusKm")
    return mode in ("radius", "serviceArea") and valid_position(center) and valid_position(position) and finite_number(radius) and metres_between(center, position) <= radius * 1000


def _nearby_captains(db, position: dict, transaction=None) -> list[tuple[str, dict]]:
    if not valid_position(position):
        return []
    key = "serviceArea.geohash"
    query = db.collection("captains").where(filter=FieldFilter("approved", "==", True)).order_by(key)
    ranges = query_bounds(position, 10_000)

    def read_range(bounds: tuple[str, str]):
        low, high = bounds
        return list(query.start_at({key: low}).end_at({key: high}).stream(transaction=transaction))

    matches = {}
    if transaction is None:
        with ThreadPoolExecutor(max_workers=len(ranges)) as pool:
            rows_by_range = list(pool.map(read_range, ranges))
    else:
        rows_by_range = [read_range(bounds) for bounds in ranges]
    for rows in rows_by_range:
        for row in rows:
            matches[row.id] = row.to_dict()
    return [(uid, captain) for uid, captain in matches.items() if _covers(captain, position)]


def _time(value, default: float) -> float:
    return value.timestamp() if isinstance(value, datetime) else default


def _area_openings(db, data, config, uid, position, windows, day, midnight, now):
    if not valid_position(position):
        return [False] * len(windows)
    captains = _nearby_captains(db, position)
    orders = [doc.to_dict() for doc in db.collection("orders").where(filter=FieldFilter("day", "==", data["day"])).stream()]
    return [choice is not None for choice in area_choices(captains, orders, config.get("paymentMode"), uid, windows, day, midnight, now)]


def area_choices(captains, orders, mode, uid, windows, day, midnight, now):
    assigned = Counter(order["captainId"] for order in orders if order.get("captainId") and order.get("status") != "cancelled")
    busy = [order for order in orders if order.get("paymentMode") == mode and order.get("capacityReserved")
            and order.get("status") not in ("cancelled", "approved")]
    elapsed = (now - midnight) / 60

    def has_capacity(captain_id, captain, window):
        payroll = captain.get("employment") == "payroll"
        if payroll and (captain.get("deactivated") or captain.get("pausedAt")):
            return False
        start, end = (midnight + window[field] * 3600 for field in ("startHour", "endHour"))
        limit = captain.get("jobLimit")
        if whole_number(limit) and limit > 0 and assigned[captain_id] >= limit:
            return False
        if captain_id == uid or captain.get("paymentMode") != mode or captain.get("workStatus") in BLOCKED:
            return False
        if (start <= now and captain.get("online") is not True and not payroll) or not _works(captain, window, day, elapsed, True):
            return False
        clashes = sum((order.get("captainId") or order.get("capacityCaptainId")) == captain_id
                      and _time(order.get("slotStart"), math.inf) < end and _time(order.get("slotEnd"), -math.inf) > start for order in busy)
        window_limit = captain.get("windowCapacity")
        payroll_limit = window_limit if whole_number(window_limit) and window_limit > 0 else 6
        return clashes < (payroll_limit if payroll else 1)

    preferred = sorted(captains, key=lambda candidate: candidate[1].get("employment") != "payroll")
    return [next((uid for uid, captain in preferred if has_capacity(uid, captain, window)), None) for window in windows]


def _society_openings(db, society_id, config, uid, windows, day, midnight, now):
    mode = config.get("paymentMode")
    society = next((item for item in config.get("societies") or [] if item.get("id") == society_id), {})
    docs = (db.collection("captains").where(filter=FieldFilter("approved", "==", True))
            .where(filter=FieldFilter("societyIds", "array_contains", society_id)).stream())
    candidates = []
    for doc in docs:
        captain = doc.to_dict()
        if (
            doc.id != uid and captain.get("employment") != "payroll" and captain.get("paymentMode") == mode
            and captain.get("workStatus") not in BLOCKED and _legacy_area_fits(captain, society_id, society)
        ):
            candidates.append(captain)
    cap = config.get("capacityPerSlot")
    elapsed = (now - midnight) / 60
    prefix = "live:" if mode == "live" else ""
    refs = []
    for window in windows:
        hour = window["startHour"]
        hour = int(hour) if whole_number(hour) else hour
        key = document_hash(f"{prefix}{society_id}:{day.isoformat()}:{hour}")
        refs.append(db.document(f"slotCapacity/{key}"))
    reservations = {snapshot.id: (snapshot.to_dict() or {}).get("reserved", 0)
                    for snapshot in db.get_all(refs)} if refs else {}
    openings = []
    for window, ref in zip(windows, refs, strict=True):
        count = sum(_works(captain, window, day, elapsed, False) for captain in candidates)
        capacity = min(count, cap) if whole_number(cap) else count
        openings.append(reservations.get(ref.id, 0) < capacity)
    return openings


def get_availability(db, uid: str | None, data: dict, now: float) -> dict:
    society_id = bounded_text(data.get("societyId"), 1, 100, "society")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", society_id):
        raise DomainError("invalid-argument", "Invalid society.")
    day_value = data.get("day")
    if not isinstance(day_value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day_value):
        raise DomainError("invalid-argument", "Choose a date.")
    config = operations_config(db)
    position = data.get("position")
    if "position" in data and not valid_position(position):
        raise DomainError("invalid-argument", "Check the parking location.")
    areas = area_policy(config)
    if areas and position is not None:
        society = {"location": position}
    elif society_id.startswith("loc_"):
        society = db.document(f"coverageLocations/{society_id}").get().to_dict()
    else:
        society = next((s for s in config.get("societies") or [] if s.get("id") == society_id and s.get("active")), None)
    if not society:
        return {"slots": []}
    try:
        day = date.fromisoformat(day_value)
        midnight = datetime.combine(day, time(), IST).timestamp()
    except ValueError as error:
        raise DomainError("invalid-argument", "Choose a date within 60 days.") from error
    if not now - 86400 <= midnight <= now + 60 * 86400:
        raise DomainError("invalid-argument", "Choose a date within 60 days.")
    windows = config.get("slotWindows") or []
    if areas:
        openings = _area_openings(db, data, config, uid, society.get("location"), windows, day, midnight, now)
    else:
        openings = _society_openings(db, society_id, config, uid, windows, day, midnight, now)
    return {"slots": [{**window, "available": bool(config.get("bookingsEnabled")) and opening
                       and midnight + window["endHour"] * 3600 > now}
                      for window, opening in zip(windows, openings, strict=True)], "multipleWindows": True}
