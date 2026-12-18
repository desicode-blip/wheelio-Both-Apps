"""Separate Customer and Captain app databases (Aman, 18 Dec 2026).

The backend and the admin portal keep one master database, "(default)", where every
callable reads and writes as before. Two more Firestore databases in the same project
hold only what each app shows:

* "customer": the Customer app's profile, bookings, wallet, coupons and inbox.
* "captain": the Captain app's profile, Captain record, assigned jobs, offers,
  earnings and inbox.

Each write to the master copies the current master document to the app databases it
belongs in (or deletes it there), so a late or repeated event cannot leave an old copy.
The apps only read their own database; the one thing the Customer app writes itself,
its name, is copied back to the master by `copy_name_back`.

Apps switch over with config/operations.appDatabases.enabled, so the master stays a
working fallback and the switch can be turned off without new app builds.
"""

from firebase_admin import firestore

CUSTOMER, CAPTAIN = "customer", "captain"
DATABASES = (CUSTOMER, CAPTAIN)

# Top-level collections each app reads, and which app(s) a document belongs to.
_SHARED = {"config", "availabilitySignals"}
_CUSTOMER_ONLY = {"wallets", "walletTopups", "coupons", "addressRequests", "payments", "refunds", "supportTickets"}
_CAPTAIN_ONLY = {"captains", "jobOffers", "earnings"}
_BY_DOCUMENT = {"users", "orders", "notifications"}
MIRRORED = _SHARED | _CUSTOMER_ONLY | _CAPTAIN_ONLY | _BY_DOCUMENT
ORDER_CHILDREN = {"tracking", "events"}
# Config documents the apps read. Other config documents stay on the server.
_CONFIG_DOCS = {"operations"}


def _roles(user):
    roles = user.get("roles")
    return set(roles) if isinstance(roles, list) else set()


def targets(collection, doc_id, data):
    """App databases that should hold this master document now."""
    if data is None or collection not in MIRRORED:
        return set()
    if collection == "config":
        return set(DATABASES) if doc_id in _CONFIG_DOCS else set()
    if collection in _SHARED:
        return set(DATABASES)
    if collection in _CUSTOMER_ONLY:
        return {CUSTOMER}
    if collection in _CAPTAIN_ONLY:
        return {CAPTAIN}
    if collection == "users":
        return _roles(data) & set(DATABASES)
    if collection == "orders":
        found = {CUSTOMER} if data.get("customerId") else set()
        return found | ({CAPTAIN} if data.get("captainId") else set())
    if collection == "notifications":
        role = data.get("role")
        return {role} if role in DATABASES else set(DATABASES)
    return set()


def app_copy(collection, data, database):
    """The fields an app database keeps. A profile shows only that app's role."""
    if collection != "users":
        return data
    other = CAPTAIN if database == CUSTOMER else CUSTOMER
    return {key: value for key, value in data.items() if not key.startswith(other)}


def app_client(database):
    return firestore.client(database_id=database)


def _apply(path, wanted, data, collection, clients):
    for database in DATABASES:
        ref = clients[database].document(path)
        if database in wanted:
            ref.set(app_copy(collection, data, database))
        else:
            ref.delete()


def mirror_document(db, path, clients=None):
    """Copy one master document (top level or an order's tracking/events) to the apps."""
    clients = clients or {database: app_client(database) for database in DATABASES}
    parts = path.split("/")
    if len(parts) == 2:
        collection, doc_id = parts
        if collection not in MIRRORED:
            return set()
        data = db.document(path).get().to_dict()
        wanted = targets(collection, doc_id, data)
        _apply(path, wanted, data, collection, clients)
        return wanted
    if len(parts) == 4 and parts[0] == "orders" and parts[2] in ORDER_CHILDREN:
        order = db.document("/".join(parts[:2])).get().to_dict()
        data = db.document(path).get().to_dict()
        wanted = targets("orders", parts[1], order) if data is not None else set()
        _apply(path, wanted, data, parts[2], clients)
        return wanted
    return set()


def mirror_order_children(db, order_id, clients=None):
    """An order's Captain changed: its tracking and events follow it."""
    clients = clients or {database: app_client(database) for database in DATABASES}
    for child in ORDER_CHILDREN:
        for snapshot in db.collection(f"orders/{order_id}/{child}").stream():
            mirror_document(db, snapshot.reference.path, clients)


def _clean_name(value):
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if 2 <= len(value) <= 80 else None


def copy_name_back(db, uid, app_data):
    """The Customer app saves its name in its own database; keep the master in step."""
    name = _clean_name((app_data or {}).get("name"))
    if not name:
        return False
    ref = db.document(f"users/{uid}")
    master = ref.get().to_dict()
    if not master or CUSTOMER not in _roles(master):
        return False
    if master.get("deletingRole") == CUSTOMER or CUSTOMER in (master.get("deletedRoles") or {}) or master.get("deletionStatus"):
        return False
    if master.get("name") == name and master.get("customerName") == name:
        return False
    ref.update({"name": name, "customerName": name, "updatedAt": firestore.SERVER_TIMESTAMP})
    return True


def backfill(db, clients=None, *, collections=None):
    """Copy every mirrored master document once (first switch-on or a repair)."""
    clients = clients or {database: app_client(database) for database in DATABASES}
    counts = {}
    for collection in sorted(collections or MIRRORED):
        count = 0
        for snapshot in db.collection(collection).stream():
            mirror_document(db, snapshot.reference.path, clients)
            count += 1
            if collection == "orders":
                mirror_order_children(db, snapshot.id, clients)
        counts[collection] = count
    return counts


def switch(db, enabled, by, now, clients=None):
    """Turn the app databases on (copy everything first) or back off."""
    ref = db.document("config/operations")
    setting = {"enabled": bool(enabled), "changedBy": by, "changedAt": firestore.SERVER_TIMESTAMP}
    if enabled:
        setting["counts"] = backfill(db, clients)
        setting["backfilledAt"] = firestore.SERVER_TIMESTAMP
    ref.set({"appDatabases": setting}, merge=True)
    return {"enabled": bool(enabled), "counts": setting.get("counts")}


def first_switch_on(db, now, clients=None):
    """One time after the first deploy: copy everything, then let new apps use their database.
    An explicit off (enabled: false) is left alone."""
    config = db.document("config/operations").get().to_dict() or {}
    if "appDatabases" in config:
        return None
    return switch(db, True, "automatic first copy", now, clients)
