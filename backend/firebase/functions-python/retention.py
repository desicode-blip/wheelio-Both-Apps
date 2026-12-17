"""Restartable retention jobs for private media and historical records."""

import logging
import re
from datetime import UTC, datetime, timedelta

from firebase_admin import firestore
from google.cloud.firestore_v1.field_path import FieldPath

from credits import wallet_credits
from dispatch import as_timestamp, query, seconds

_DAY = 86400
_DELETE = firestore.DELETE_FIELD
_TERMINAL = {"approved", "disputeUpheld", "cancelled"}


def _years_after(timestamp, years):
    day = datetime.fromtimestamp(timestamp, UTC)
    return (day.replace(year=day.year + years, day=1) + timedelta(days=day.day - 1)).timestamp()


def _date(data, *fields):
    return next((value for field in fields if (value := seconds(data.get(field)))), 0)


def _deadline(name, data, created):
    if name == "orders":
        if data.get("mediaPurgedAt"):
            return _years_after(_date(data, "createdAt", "slotEnd") or created, 8)
        end = _date(data, "slotEnd", "cancelledAt", "createdAt")
        return end + 90 * _DAY if end else 0
    if name == "captains":
        if data.get("kycMediaPurgedAt") or data.get("kycStatus") not in {"approved", "declined"}:
            return 0
        reviewed = _date(data, "reviewedAt", "approvedAt")
        return reviewed + 90 * _DAY if reviewed else 0
    if name == "supportTickets":
        closed = _date(data, "closedAt", "updatedAt")
        return _years_after(closed, 1) if data.get("status") in {"resolved", "closed"} and closed else 0
    if name == "accountDeletionRequests":
        closed = _date(data, "closedAt")
        return _years_after(closed, 3) if data.get("status") in {"completed", "declined"} and closed else 0
    start = _date(data, "createdAt", "capturedAt", "updatedAt", "issuedAt") or created
    return _years_after(start, 8) if start else 0


def _page(db, name, visit, now):
    collection = db.collection(name)
    state = db.document(f"retentionCursors/{name}")
    cursor = (state.get().to_dict() or {}).get("after")
    document_id = FieldPath.document_id()
    scan = collection.order_by(document_id)
    if cursor:
        scan = scan.start_after({document_id: collection.document(cursor)})
    rows = scan.limit(40).get()
    field = "nextExpiryAt" if name == "wallets" else "retentionDueAt"
    due = query(db, name, (field, "<=", int(now * 1000) if name == "wallets" else as_timestamp(now))).order_by(field).limit(200).get()
    for row in {row.id: row for row in [*due, *rows]}.values():
        try:
            visit(row)
            if name != "wallets":
                current = row.reference.get()
                if current.exists:
                    deadline = _deadline(name, current.to_dict(), seconds(row.create_time))
                    if deadline:
                        row.reference.update({"retentionDueAt": as_timestamp(max(deadline, now + 3600))})
        except Exception as error:
            logging.error("Retention cleanup needs a retry (%s)", type(error).__name__, extra={"collection": name})
    state.set({"after": rows[-1].id if len(rows) == 40 else None, "updatedAt": as_timestamp(now)})


def _order(db, evidence, row, now):
    order = row.to_dict()
    end = _date(order, "slotEnd", "cancelledAt", "createdAt")
    if order.get("status") not in _TERMINAL:
        return
    created = _date(order, "createdAt") or end or seconds(row.create_time)
    expired = now >= _years_after(created, 8) and order.get("refundRequestStatus") != "pending"
    if not expired and (not end or now - end < 90 * _DAY or order.get("mediaPurgedAt")):
        return

    @firestore.transactional
    def lock(tx):
        current = row.reference.get(transaction=tx).to_dict() or {}
        if current.get("status") not in _TERMINAL:
            return None
        remove = expired and current.get("refundRequestStatus") != "pending"
        if not remove and current.get("mediaPurgedAt"):
            return None
        tx.update(row.reference, {"mediaRetentionStatus": "purging"})
        return remove

    remove = lock(db.transaction())
    if remove is None:
        return
    evidence.delete_prefix(f"orders/{row.id}/")
    if remove:
        db.recursive_delete(row.reference)
        return
    db.recursive_delete(row.reference.collection("tracking"))
    for event in row.reference.collection("events").stream():
        data = event.to_dict()
        if any(data.get(key) for key in ("position", "location", "latitude", "longitude")):
            event.reference.set({"type": data.get("type") or "retainedEvent", "createdAt": data.get("createdAt") or as_timestamp(now)})
    row.reference.update({
        "evidence": {}, "customerPhotos": {}, "customerMedia": {}, "problemPhotos": _DELETE, "vehiclePosition": _DELETE,
        "coverageLocation": _DELETE, "tower": "", "floor": "", "parking": "", "note": "", "photoReview": _DELETE,
        **({"dispute.photos": []} if order.get("dispute") else {}),
        "mediaRetentionStatus": "purged", "mediaPurgedAt": as_timestamp(now), "retentionDueAt": _DELETE,
    })


def _captain(db, evidence, row, now):
    captain = row.to_dict()
    decision = _date(captain, "reviewedAt", "approvedAt")
    if (not decision or now - decision < 90 * _DAY or captain.get("kycMediaPurgedAt")
            or captain.get("kycStatus") not in {"approved", "declined"}):
        return

    @firestore.transactional
    def lock(tx):
        current = row.reference.get(transaction=tx).to_dict() or {}
        if (current.get("reviewedAt") != captain.get("reviewedAt") or current.get("kycStatus") != captain.get("kycStatus")
                or current.get("kycMediaPurgedAt")):
            return False
        tx.update(row.reference, {"kycRetentionStatus": "purging"})
        return True

    if not lock(db.transaction()):
        return
    evidence.delete_prefix(f"kyc/{row.id}/")
    if re.fullmatch(r"inv_[a-f0-9]{24}", captain.get("kycKey") or ""):
        evidence.delete_prefix(f"kyc/{captain['kycKey']}/")
    row.reference.update({
        "kycMediaPurgedAt": as_timestamp(now), "retentionDueAt": _DELETE, "kycRetentionStatus": "purged",
        "kyc": {}, "aadhaarPhoto": _DELETE, "selfiePhoto": _DELETE, "identityChecks": _DELETE,
    })


def _support(db, row, now):
    ticket = row.to_dict()
    closed = _date(ticket, "closedAt") or (_date(ticket, "updatedAt") if ticket.get("status") in {"resolved", "closed"} else 0)
    if not closed or now - closed < 365 * _DAY:
        return
    if ticket.get("orderId"):
        order = db.document(f"orders/{ticket['orderId']}").get().to_dict() or {}
        if order.get("status") == "disputed":
            return
    db.recursive_delete(row.reference)


def _deletion_request(db, row, now):
    data = row.to_dict()
    closed = _date(data, "closedAt")
    if data.get("status") in {"completed", "declined"} and closed and now >= _years_after(closed, 3):
        db.recursive_delete(row.reference)


def _wallet(db, row, now):
    @firestore.transactional
    def expire(tx):
        data = row.reference.get(transaction=tx).to_dict()
        if data is not None:
            tx.set(row.reference, {**wallet_credits(data, int(now * 1000)), "updatedAt": as_timestamp(now)}, merge=True)

    expire(db.transaction())


def _financial(db, name, row, now):
    data = row.to_dict()
    start = _date(data, "createdAt", "capturedAt", "updatedAt") or seconds(row.create_time)
    if not start or now < _years_after(start, 8):
        return
    if name != "paymentOrders" and data.get("status") not in {"captured", "processed", "credited", "approved", "paid", "voided", "recorded"}:
        return
    order_id = data.get("bookingId") or data.get("orderId") or row.id
    order = db.document(f"orders/{order_id}").get().to_dict()
    if order and (order.get("status") not in _TERMINAL or order.get("refundRequestStatus") == "pending"):
        return
    db.recursive_delete(row.reference)


def _coupon(db, name, row, now):
    data = row.to_dict()
    start = _date(data, "createdAt", "issuedAt") or seconds(row.create_time)
    if not start or now < _years_after(start, 8):
        return
    if (name == "refundRequests" and data.get("status") == "pending"
            or name == "couponReservations" and data.get("status") == "reserved"
            or name == "coupons" and ((data.get("reservedPaise") or 0) > 0 or
                                      ((data.get("availablePaise") or 0) > 0 and _date(data, "expiresAt") > now))):
        return
    db.recursive_delete(row.reference)


def maintain_retention(db, evidence, now):
    _page(db, "orders", lambda row: _order(db, evidence, row, now), now)
    _page(db, "captains", lambda row: _captain(db, evidence, row, now), now)
    _page(db, "supportTickets", lambda row: _support(db, row, now), now)
    _page(db, "accountDeletionRequests", lambda row: _deletion_request(db, row, now), now)
    _page(db, "wallets", lambda row: _wallet(db, row, now), now)
    for name in ("payments", "paymentOrders", "refunds", "walletTopups", "earnings", "payoutRecords"):
        _page(db, name, lambda row: _financial(db, name, row, now), now)
    for name in ("refundRequests", "coupons", "couponReservations", "couponMigrations"):
        _page(db, name, lambda row: _coupon(db, name, row, now), now)
