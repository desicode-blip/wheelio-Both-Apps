"""Server-owned service pricing, monthly visit dates and vehicle care fields."""

import calendar
import math
import re
from datetime import date, timedelta

from credits import money
from locations import DomainError, finite_number, limited_text, whole_number

LEVELS = ("basic", "premium", "extraPremium")
BASES = ("hatchback", "sedan", "suv", "bike")
DEFAULT_PLAN_PRICES = {
    "car": {"base": 199, "perDay": 106, "levelPerDay": 72, "interiorPerDay": 80},
    "bike": {"base": 99, "perDay": 66, "levelPerDay": 40, "interiorPerDay": 0},
}
_CAR = {
    "basic": {"exterior": 292, "exteriorInterior": 372},
    "premium": {"exterior": 392, "exteriorInterior": 472},
    "extraPremium": {"exterior": 492, "exteriorInterior": 572},
}
DEFAULT_WASH_PRICES = {
    "hatchback": _CAR, "sedan": _CAR, "suv": _CAR,
    "bike": {level: {"exterior": amount} for level, amount in zip(LEVELS, (149, 199, 249), strict=True)},
}
CITY_STATE = {
    "hyderabad": "Telangana", "secunderabad": "Telangana", "cyberabad": "Telangana", "warangal": "Telangana",
    "bengaluru": "Karnataka", "bangalore": "Karnataka", "mysuru": "Karnataka", "mysore": "Karnataka",
    "chennai": "Tamil Nadu", "coimbatore": "Tamil Nadu", "mumbai": "Maharashtra", "pune": "Maharashtra",
    "nagpur": "Maharashtra", "navi mumbai": "Maharashtra", "thane": "Maharashtra", "delhi": "Delhi", "new delhi": "Delhi",
    "gurugram": "Haryana", "gurgaon": "Haryana", "faridabad": "Haryana", "noida": "Uttar Pradesh", "ghaziabad": "Uttar Pradesh",
    "lucknow": "Uttar Pradesh", "kolkata": "West Bengal", "ahmedabad": "Gujarat", "surat": "Gujarat", "vadodara": "Gujarat",
    "jaipur": "Rajasthan", "kochi": "Kerala", "thiruvananthapuram": "Kerala", "visakhapatnam": "Andhra Pradesh",
    "vijayawada": "Andhra Pradesh", "guntur": "Andhra Pradesh", "tirupati": "Andhra Pradesh", "bhubaneswar": "Odisha",
    "indore": "Madhya Pradesh", "bhopal": "Madhya Pradesh", "chandigarh": "Chandigarh", "goa": "Goa", "panaji": "Goa",
}


def vehicle_types(config):
    return [*(config.get("vehicleTypes") or []), *(config.get("extraVehicleTypes") or [])]


def resolve_place(db, config, identifier, tx=None):
    if identifier.startswith("loc_"):
        return db.document(f"coverageLocations/{identifier}").get(transaction=tx).to_dict()
    return next((place for place in config.get("societies") or [] if place.get("id") == identifier and place.get("active")), None)


def vehicle_class(config, kind):
    record = next((item for item in vehicle_types(config) if item.get("kind") == kind), {})
    return "bike" if (record.get("baseKind") or kind) == "bike" else "car"


def plan_tariff(config, kind):
    category = vehicle_class(config, kind)
    configured = config.get("monthlyPlanPricing") or {}
    return configured.get(kind) or configured.get(category) or DEFAULT_PLAN_PRICES[category]


def normalized(value):
    return " ".join(str(value).lower().split()) if value is not None else ""


def state_of(place, rules):
    state, city = normalized(place.get("state")), normalized(place.get("city"))
    if state or not city:
        return state
    own = next((entry["state"] for entry in rules if entry.get("level") != "state"
                and normalized(entry.get("city")) == city and normalized(entry.get("state"))), None)
    return normalized(own if own is not None else CITY_STATE.get(city))


def area_price(rule_list, place, kind, base):
    rules = rule_list or []
    city, locality = normalized(place.get("city")), normalized(place.get("area"))
    state = state_of(place, rules)
    for level in ("locality", "city", "state"):
        for entry in rules:
            price = (entry.get("prices") or {}).get(kind)
            if entry.get("level") != level or not whole_number(price) or abs(price) > 9_007_199_254_740_991:
                continue
            rule_city = normalized(entry.get("city"))
            fits = {
                "locality": bool(locality and normalized(entry.get("locality")) == locality and (not rule_city or not city or rule_city == city)),
                "city": bool(city and rule_city == city),
                "state": bool(state and normalized(entry.get("state")) == state),
            }
            if fits[level]:
                return price, entry
    return base, None


def wash_tier(config, vehicle, data):
    level, coverage = data.get("serviceLevel") or "basic", data.get("coverage") or "exterior"
    if level not in LEVELS or coverage not in ("exterior", "exteriorInterior") or (
        (data.get("washKind") == "wetOutsideDryInside") != (coverage == "exteriorInterior")
    ):
        raise DomainError("invalid-argument", "Choose an available wash.")
    if level == "basic" and coverage == "exterior":
        return vehicle, {}
    if config.get("washTiers") is not True:
        raise DomainError("failed-precondition", "This wash is not available yet.")
    if coverage == "exteriorInterior":
        if vehicle["kind"] == "bike":
            raise DomainError("invalid-argument", "Interior cleaning is for cars.")
        if config.get("interior") is not True:
            raise DomainError("failed-precondition", "Interior cleaning is not available yet.")
    prices = (config.get("washPrices") or {}).get(vehicle["kind"]) or {}
    rupees = (prices.get(level) or {}).get(coverage)
    if not finite_number(rupees) or not 1 <= rupees <= 100000:
        raise DomainError("failed-precondition", "This wash is not priced yet.")
    price = math.floor(rupees * 100 + 0.5)
    fixed = vehicle.get("captainPayPaise")
    if money(fixed) and (vehicle.get("pricePaise") or 0) > 0:
        fixed = math.floor(fixed * price / vehicle["pricePaise"] + 0.5)
    return {**vehicle, "pricePaise": price, "captainPayPaise": fixed}, {"serviceLevel": level, "coverage": coverage}


def next_month(day):
    year, month = (day.year + 1, 1) if day.month == 12 else (day.year, day.month + 1)
    return date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def month_visits(start, days):
    end = next_month(start)
    visits = []
    while start < end:
        if start.isoweekday() in days:
            visits.append(start.isoformat())
        start += timedelta(days=1)
    return visits


def monthly_plan(config, vehicle, data, today):
    plan = data.get("plan")
    if plan is None:
        return None
    if config.get("monthlyPlans") is not True:
        raise DomainError("failed-precondition", "Monthly plans are not available yet.")
    if not isinstance(plan, dict):
        raise DomainError("invalid-argument", "Check your monthly plan.")
    frequency, days = plan.get("frequency"), plan.get("weekdays")
    if not whole_number(frequency) or not 1 <= frequency <= 7:
        raise DomainError("invalid-argument", "Choose 1 to 7 days a week.")
    if not isinstance(days, list) or len(days) != frequency or any(not whole_number(day) or not 1 <= day <= 7 for day in days) or len(set(days)) != frequency:
        raise DomainError("invalid-argument", "Choose your wash days again.")
    try:
        start = plan.get("start")
        if not isinstance(start, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", start):
            raise ValueError
        start = date.fromisoformat(start)
        if start < today:
            raise ValueError
    except ValueError:
        raise DomainError("invalid-argument", "Choose a plan start date from today.") from None
    if (start - today).days > 31:
        raise DomainError("invalid-argument", "Start your plan within the next month.")
    if data.get("couponCode") or data.get("useCredit") is True or data.get("useFreeWash") is True or data.get("paymentChoice") not in (None, "", "razorpay"):
        raise DomainError("failed-precondition", "Monthly plans are paid in full with Razorpay. Remove the coupon and try again.")
    days = sorted(map(int, days))
    visits = month_visits(start, days)
    if not visits:
        raise DomainError("invalid-argument", "Choose your wash days again.")
    if data.get("day") != visits[0]:
        raise DomainError("invalid-argument", "Your first plan visit changed. Review the plan again.")
    tariff = plan_tariff(config, vehicle["kind"])
    if any(not finite_number(tariff.get(key)) or tariff[key] < 0 for key in ("base", "perDay", "levelPerDay", "interiorPerDay")):
        raise DomainError("failed-precondition", "Monthly plans are not priced yet.")
    level = LEVELS.index(data.get("serviceLevel") or "basic")
    interior = tariff["interiorPerDay"] if data.get("coverage") == "exteriorInterior" else 0
    price = math.floor((tariff["base"] + frequency * (tariff["perDay"] + tariff["levelPerDay"] * level + interior)) * 100 + 0.5)
    if price < len(visits) * 100:
        raise DomainError("failed-precondition", "Monthly plans are not priced yet.")
    return {"frequency": int(frequency), "weekdays": days, "start": start.isoformat(), "end": next_month(start).isoformat(),
            "dates": visits, "totalVisits": len(visits), "pricePaise": price}


def clean_label(value, max_length):
    if not isinstance(value, str):
        return ""
    return limited_text(" ".join(re.sub(r"[\x00-\x1f\x7f]", " ", value).split()), max_length)


def care_fields(data, windows):
    result = {}
    profile = data.get("vehicleProfile")
    if profile is not None:
        if not isinstance(profile, dict):
            raise DomainError("invalid-argument", "Check the vehicle details.")
        value = {key: clean_label(profile.get(key), 40) for key in ("make", "model", "color")}
        for key, choices in (("finish", ("glossy", "matte")), ("seats", ("fabric", "leather"))):
            value[key] = profile[key] if profile.get(key) in choices else "unknown"
        if any(value[key] for key in ("make", "model", "color")) or any(value[key] != "unknown" for key in ("finish", "seats")):
            value["source"] = "ai" if profile.get("source") == "ai" else "customer"
            result["vehicleProfile"] = value
    routine = data.get("careRoutine")
    if routine is not None:
        if not isinstance(routine, list) or len(routine) > 3:
            raise DomainError("invalid-argument", "Check the care routine.")
        steps = []
        for step in routine:
            title = clean_label(step.get("title"), 60) if isinstance(step, dict) else ""
            if not title:
                raise DomainError("invalid-argument", "Check the care routine.")
            steps.append({"title": title, "detail": clean_label(step.get("detail"), 160)})
        if steps:
            result["careRoutine"] = steps
    minutes = data.get("minuteWindows")
    if minutes is not None:
        if not isinstance(minutes, list) or not 1 <= len(minutes) <= 4:
            raise DomainError("invalid-argument", "Check your time windows.")
        exact = []
        for window in minutes:
            start, end = (window.get("startMinute"), window.get("endMinute")) if isinstance(window, dict) else (None, None)
            if not whole_number(start) or not whole_number(end) or start < 240 or end > 1380 or end - start < 60:
                raise DomainError("invalid-argument", "Each time window must be between 4 AM and 11 PM and at least 1 hour.")
            if not any(start < slot["endHour"] * 60 and end > slot["startHour"] * 60 for slot in windows):
                raise DomainError("invalid-argument", "Choose times inside the available windows.")
            exact.append({"startMinute": int(start), "endMinute": int(end)})
        exact.sort(key=lambda slot: slot["startMinute"])
        if any(current["startMinute"] < previous["endMinute"] for previous, current in zip(exact, exact[1:])):
            raise DomainError("invalid-argument", "Time windows cannot overlap.")
        result["minuteWindows"] = exact
    return result
