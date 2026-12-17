"""Versioned vehicle and regional pricing used by the admin portal."""

import math
import re
from uuid import uuid4

from firebase_admin import firestore

from booking_policy import wire_json
from catalog import BASES, CITY_STATE, DEFAULT_WASH_PRICES, LEVELS, clean_label, normalized, plan_tariff, state_of, vehicle_class, vehicle_types
from credits import money
from locations import DomainError, finite_number, js_length, whole_number
from reviewer import snapshot_version

_STAMP = firestore.SERVER_TIMESTAMP
PAYROLL_KINDS = {"hatchback": "Hatchback", "sedan": "Sedan or compact SUV", "suv": "SUV or MUV", "bike": "Bike or scooter"}


def _price_grid(config):
    result = []
    for vehicle in vehicle_types(config):
        kind = vehicle["kind"]
        base = vehicle.get("baseKind") or kind
        prices = (config.get("washPrices") or {}).get(kind) or {}
        defaults = DEFAULT_WASH_PRICES.get(base) or DEFAULT_WASH_PRICES["bike" if vehicle_class(config, kind) == "bike" else "sedan"]
        tariff = plan_tariff(config, kind)
        tiers = {}
        for tier in LEVELS[1:]:
            cost = (prices.get(tier) or {}).get("exterior")
            tiers[tier] = cost if finite_number(cost) else defaults[tier]["exterior"]
        result.append({"kind": kind, "name": vehicle["name"], "baseKind": base,
                       "minutes": vehicle.get("minutes", 20), "active": vehicle.get("active") is not False,
                       "captainPayPaise": vehicle.get("captainPayPaise"), "oneTime": {"basic": vehicle["pricePaise"] / 100, **tiers},
                       "monthly": {key: tariff.get(key) for key in ("base", "perDay", "levelPerDay")}, "custom": kind not in BASES})
    return result


def get_vehicle_pricing(db):
    snapshot = db.document("config/operations").get()
    config = snapshot.to_dict() or {}
    return {"version": snapshot_version(snapshot), "currency": "INR", "platformFeeBps": config.get("platformFeeBps") or 0,
            "vehicleTypes": [{**{key: item.get(key) for key in ("kind", "name", "pricePaise")},
                              "active": item.get("active") is not False} for item in config.get("vehicleTypes") or []],
            "grid": _price_grid(config), "monthlyPlans": config.get("monthlyPlans") is True, "washTiers": config.get("washTiers") is True}


def _rupees(value, label, minimum=1):
    if not finite_number(value) or not minimum <= value <= 100000 or not whole_number(value * 100):
        raise DomainError("invalid-argument", f"Check {label}.")
    return value


def _updated_grid(config, data, rows):
    old = {entry["kind"]: entry for entry in vehicle_types(config)}
    original = {entry["kind"] for entry in config.get("vehicleTypes") or []}
    one_time, monthly = dict(config.get("washPrices") or {}), dict(config.get("monthlyPlanPricing") or {})
    updated = {}
    for entry in rows:
        name = entry.get("name") if isinstance(entry, dict) else None
        if not isinstance(name, str) or not 2 <= js_length(name.strip()) <= 40:
            raise DomainError("invalid-argument", "Give every vehicle category a name of 2 to 40 letters.")
        name = name.strip()
        identifier = entry.get("kind")
        previous = old.get(identifier) if isinstance(identifier, str) else None
        if not previous:
            identifier = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:30] or "vehicle"
            if not identifier[0].isalpha():
                identifier = f"v_{identifier}"
            while identifier in old or identifier in updated:
                identifier += "_2"
        if identifier in updated:
            raise DomainError("invalid-argument", "Each vehicle category appears once.")
        base = (previous.get("baseKind") or previous["kind"]) if previous else entry.get("baseKind")
        if base not in BASES:
            raise DomainError("invalid-argument", f"Choose what {name} looks like (car, SUV or bike).")
        previous = previous or {}
        input_prices = entry.get("oneTime") or {}
        tiers = {key: _rupees(input_prices.get(key), f"the {label} price for {name}")
                 for key, label in zip(LEVELS, ("one-time Basic", "Premium", "Extra Premium"), strict=True)}
        price = round(tiers["basic"] * 100)
        pay = (previous["captainPayPaise"] * price / previous["pricePaise"]) if previous.get("captainPayPaise") and previous.get("pricePaise") else price * 0.78
        minutes = entry.get("minutes")
        if not whole_number(minutes) or not 5 <= minutes <= 180:
            minutes = previous.get("minutes", 20)
        updated[identifier] = {**previous, "kind": identifier, "name": name, "baseKind": base, "minutes": minutes,
                               "pricePaise": price, "captainPayPaise": math.floor(pay + 0.5), "active": entry.get("active") is not False}
        existing = one_time.get(identifier) or {}
        one_time[identifier] = {}
        for key, amount in tiers.items():
            interior = (existing.get(key) or {}).get("exteriorInterior", DEFAULT_WASH_PRICES[base][key].get("exteriorInterior"))
            one_time[identifier][key] = {"exterior": amount, **({"exteriorInterior": interior} if interior is not None else {})}
        values = entry.get("monthly") or {}
        last = plan_tariff({**config, "monthlyPlanPricing": monthly}, identifier) if previous else plan_tariff(
            {"monthlyPlanPricing": monthly}, "bike" if base == "bike" else "sedan",
        )
        monthly[identifier] = {key: _rupees(values.get(key), f"{label} for {name}", 0) for key, label in (
            ("base", "the monthly base"), ("perDay", "the monthly price per wash day"), ("levelPerDay", "the monthly Premium step"),
        )}
        monthly[identifier]["interiorPerDay"] = last.get("interiorPerDay") or 0
    for identifier, vehicle in old.items():
        if identifier not in updated:
            raise DomainError("invalid-argument", f"{vehicle['name']} is missing. Switch a category off instead of removing it.")
    if not any(item["active"] for item in updated.values()):
        raise DomainError("invalid-argument", "Keep at least one vehicle category on.")
    if monthly.get("hatchback"):
        monthly["car"] = monthly["hatchback"]
    fields = {"vehicleTypes": [item for kind, item in updated.items() if kind in original],
              "extraVehicleTypes": [item for kind, item in updated.items() if kind not in original],
              "washPrices": one_time, "monthlyPlanPricing": monthly}
    fields.update({key: data[key] for key in ("monthlyPlans", "washTiers") if type(data.get(key)) is bool})
    return fields


def update_vehicle_pricing(db, reviewer, data):
    rows, expected = data.get("vehicles"), data.get("expectedVersion")
    grid = isinstance(rows, list)
    if not grid:
        rows = data.get("prices")
    note = data.get("note")
    note = (note.strip() if isinstance(note, str) else "") or "Prices updated in admin portal"
    if not isinstance(rows, list) or not 1 <= len(rows) <= 20 or not isinstance(expected, str) or (not grid and js_length(note) > 1000):
        raise DomainError("invalid-argument", "Check the price grid." if grid else "Enter valid wash prices from ₹1 to ₹10,000 and a change note.")
    price_keys = ("vehicleTypes", "extraVehicleTypes", "washPrices", "monthlyPlanPricing", "monthlyPlans", "washTiers")
    ref, audit = db.document("config/operations"), db.collection("pricingReviews").document()

    @firestore.transactional
    def save(tx):
        snapshot = ref.get(transaction=tx)
        config = snapshot.to_dict() or {}
        if snapshot_version(snapshot) != expected:
            raise DomainError("aborted", "Prices changed in another window. Refresh and try again." if grid else
                              "Prices or settings changed. Refresh and review the latest prices before saving.")
        if grid:
            changed = _updated_grid(config, data, rows)
            before = {key: config.get(key, False if key in ("monthlyPlans", "washTiers") else [] if key.endswith("Types") else None) for key in price_keys}
            after, log_note = changed, "Price grid saved in admin portal"
        else:
            if any(not isinstance(item, dict) or not isinstance(item.get("kind"), str) or not money(item.get("pricePaise"))
                   or not 100 <= item["pricePaise"] <= 1000000 for item in rows) or len({item["kind"] for item in rows}) != len(rows):
                raise DomainError("invalid-argument", "Enter valid wash prices from ₹1 to ₹10,000 and a change note.")
            prices = {item["kind"]: item["pricePaise"] for item in rows}
            existing = config.get("vehicleTypes") or []
            if not {item["kind"] for item in existing}.issuperset(prices):
                raise DomainError("invalid-argument", "Edit only existing vehicle categories.")
            changed = {"vehicleTypes": [{**item, "pricePaise": prices.get(item["kind"], item["pricePaise"])} for item in existing]}
            before, after = ([{key: item[key] for key in ("kind", "pricePaise")} for item in items] for items in (existing, changed["vehicleTypes"]))
            log_note = note
        tx.update(ref, {**changed, "pricingUpdatedAt": _STAMP})
        tx.create(audit, {"reviewer": reviewer, "note": log_note, "before": before, "after": after, "createdAt": _STAMP})

    save(db.transaction())
    return {"ok": True}


def _known_places(db, config, rules):
    places = [entry for entry in config.get("societies") or [] if entry.get("active") is not False]
    try:
        places.extend(row.to_dict() for row in db.collection("coverageLocations").limit(300).get())
    except Exception:
        pass
    states, cities, localities = {"Telangana"}, {}, {}
    known = {normalized(value): value for value in [*CITY_STATE.values(), *(item.get("state") for item in rules)]}
    for item in places:
        city, locality, state = clean_label(item.get("city", "Hyderabad"), 80), clean_label(item.get("area"), 120), clean_label(item.get("state"), 60)
        state = state or known.get(state_of({"city": city}, rules)) or ""
        if state:
            states.add(state)
        if city:
            cities[normalized(city)] = {"city": city, "state": state}
        if city and locality:
            localities[(normalized(locality), normalized(city))] = {"locality": locality, "city": city, "state": state}
    for item in rules:
        if item.get("state"):
            states.add(item["state"])
        if item.get("city"):
            cities.setdefault(normalized(item["city"]), {"city": item["city"], "state": item["state"]})
    return {"states": sorted(states), "cities": sorted(cities.values(), key=lambda row: wire_json(row).casefold()),
            "localities": sorted(localities.values(), key=lambda row: wire_json(row).casefold())}


def get_area_pricing(db, data):
    marketplace = data.get("model") != "payroll"
    ops = db.document("config/operations").get()
    config = ops.to_dict() or {}
    snapshot = ops if marketplace else db.document("privateConfig/payrollPricing").get()
    record = snapshot.to_dict() or {}
    rules = record.get("marketplaceAreaPrices" if marketplace else "rules") or []
    vehicles = [{"kind": row["kind"], "name": row["name"], "basePaise": row.get("pricePaise")} for row in vehicle_types(config)] if marketplace else [
        {"kind": kind, "name": name, "basePaise": (record.get("base") or {}).get(kind)} for kind, name in PAYROLL_KINDS.items()
    ]
    result = {"model": "marketplace" if marketplace else "payroll", "version": snapshot_version(snapshot, "new"),
              "unit": "perWash" if marketplace else "perMonth", "vehicleTypes": vehicles, "rules": rules,
              "places": _known_places(db, config, rules)}
    if not marketplace:
        result["planTariff"] = {key: plan_tariff(config, key) for key in ("car", "bike")}
    return result


def _area_rule(data, allowed):
    level = data.get("level")
    if level not in ("state", "city", "locality"):
        raise DomainError("invalid-argument", "Choose state, city or locality.")
    identifier = data.get("id")
    if not isinstance(identifier, str) or not re.fullmatch(r"ap_[a-f0-9]{12}", identifier):
        identifier = "ap_" + uuid4().hex[:12]
    result = {"id": identifier, "level": level, "state": clean_label(data.get("state"), 60),
              "city": clean_label(data.get("city"), 80) if level != "state" else "",
              "locality": clean_label(data.get("locality"), 120) if level == "locality" else ""}
    for key in ("state", "city", "locality"):
        if (key == "state" or (key == "city" and level != "state") or key == level) and len(result[key]) < 2:
            raise DomainError("invalid-argument", f"Enter the {key}.")
    result["prices"] = _area_amounts(data.get("prices") or {}, allowed)
    if not result["prices"]:
        raise DomainError("invalid-argument", "Enter at least one price for this area.")
    return result


def _area_amounts(values, allowed, *, base=False):
    result = {}
    for key, value in values.items():
        if value in ("", None):
            continue
        if key not in allowed and not base:
            raise DomainError("invalid-argument", "Price only the listed vehicles.")
        if key not in allowed or not money(value) or not 100 <= value <= 10000000:
            raise DomainError("invalid-argument", "Enter package prices from ₹1 to ₹1,00,000." if base else "Enter prices from ₹1 to ₹1,00,000.")
        result[key] = value
    return result


def _place_key(rule):
    return (rule.get("level"), *(normalized(rule.get(key)) for key in ("state", "city", "locality")))


def save_area_pricing(db, reviewer, data):
    model, action, expected = data.get("model"), data.get("action"), data.get("expectedVersion")
    if model not in ("payroll", "marketplace"):
        raise DomainError("invalid-argument", "Choose Marketplace or Payroll.")
    if action not in ("save", "delete", "base"):
        raise DomainError("invalid-argument", "Choose what to change.")
    if action == "base" and model == "marketplace":
        raise DomainError("invalid-argument", "Marketplace base prices are saved with the vehicle prices.")
    if not isinstance(expected, str):
        raise DomainError("invalid-argument", "Refresh prices before saving.")
    market = model == "marketplace"
    ref = db.document("config/operations" if market else "privateConfig/payrollPricing")
    field = "marketplaceAreaPrices" if market else "rules"

    @firestore.transactional
    def save(tx):
        snapshot = ref.get(transaction=tx)
        if snapshot_version(snapshot, "new") != expected:
            raise DomainError("aborted", "Prices changed in another window. Refresh and try again.")
        config = snapshot.to_dict() or {}
        allowed = {item["kind"] for item in vehicle_types(config)} if market else PAYROLL_KINDS
        rules = config.get(field) or []
        saved = None
        if action == "base":
            saved = patch = {"base": _area_amounts(data.get("base") or {}, allowed, base=True)}
        elif action == "delete":
            selected = [rule for rule in rules if rule.get("id") != data.get("id")]
            if len(selected) == len(rules):
                raise DomainError("not-found", "This area price was already removed.")
            patch = {field: selected}
        else:
            saved = _area_rule(data.get("rule") or {}, allowed)
            existing = any(rule["id"] == saved["id"] for rule in rules)
            if any(rule["id"] != saved["id"] and _place_key(rule) == _place_key(saved) for rule in rules):
                raise DomainError("already-exists", "This area already has prices. Edit that row instead.")
            if len(rules) >= 300 and not existing:
                raise DomainError("resource-exhausted", "Too many area prices. Remove some first.")
            patch = {field: [saved if rule["id"] == saved["id"] else rule for rule in rules] if existing else [*rules, saved]}
        tx.set(ref, {**patch, "areaPricingUpdatedAt": _STAMP}, merge=True)
        tx.create(db.collection("pricingReviews").document(), {"reviewer": reviewer, "kind": "areaPricing", "model": model, "action": action,
                                                               "before": rules, "after": patch.get(field), "base": patch.get("base"), "createdAt": _STAMP})
        return {"ok": True, "rule": saved}

    return save(db.transaction())
