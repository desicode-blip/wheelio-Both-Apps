"""Owner-authorized receipts and private evidence downloads."""

import json
import re
from datetime import datetime
from secrets import token_hex
from zipfile import ZipFile

from firebase_admin import firestore

from admin_reviews import evidence_files
from dispatch import as_timestamp, document_id, seconds
from locations import DomainError, document_hash


def create_document(db, uid, data, now):
    order_id = document_id(data.get("orderId"))
    kind = data.get("kind")
    if kind not in ("receipt", "evidence"):
        raise DomainError("invalid-argument", "Choose a booking document.")
    order_ref = db.document(f"orders/{order_id}")
    profile_ref = db.document(f"users/{uid}")
    token = token_hex(32)

    @firestore.transactional
    def create(tx):
        order = order_ref.get(transaction=tx).to_dict() or {}
        profile = profile_ref.get(transaction=tx).to_dict() or {}
        if order.get("customerId") != uid:
            raise DomainError("permission-denied", "This booking is not yours.")
        if kind == "receipt" and order.get("paymentStatus") != "captured":
            raise DomainError("failed-precondition", "A verified payment is needed for a receipt.")
        if kind == "evidence" and not order.get("dispute"):
            raise DomainError("failed-precondition", "Open your problem report to download its evidence.")
        if seconds(profile.get("lastDocumentAt")) > now - 2:
            raise DomainError("resource-exhausted", "Wait a moment before downloading another document.")
        tx.set(db.document(f"documentDownloads/{document_hash(token)}"), {
            "customerId": uid, "orderId": order_id, "kind": kind,
            "expiresAt": as_timestamp(now + 600), "createdAt": firestore.SERVER_TIMESTAMP,
        })
        tx.update(profile_ref, {"lastDocumentAt": as_timestamp(now)})

    create(db.transaction())
    base = "http://127.0.0.1:5001/demo-wheelio/asia-south1" if db.project == "demo-wheelio" else "https://asia-south1-wheelio-apps.cloudfunctions.net"
    return {"url": f"{base}/downloadBookingDocument?token={token}"}


def consume_document(db, token, now):
    if not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{64}", token):
        raise DomainError("permission-denied", "This download link is invalid.")
    ref = db.document(f"documentDownloads/{document_hash(token)}")

    @firestore.transactional
    def consume(tx):
        download = ref.get(transaction=tx).to_dict()
        if not download or download.get("usedAt") or seconds(download.get("expiresAt")) <= now:
            raise DomainError("permission-denied", "Open the booking and request a fresh download link.")
        order = db.document(f"orders/{download['orderId']}").get(transaction=tx).to_dict()
        if not order or order.get("customerId") != download.get("customerId"):
            raise DomainError("permission-denied", "This booking is no longer available.")
        tx.update(ref, {"usedAt": firestore.SERVER_TIMESTAMP})
        return download, order

    return consume(db.transaction())


def _money(value):
    return f"INR {(value or 0) / 100:.2f}"


def _receipt_rows(order):
    rows = [
        ("Booking", order.get("ref")), ("Service", "Doorstep exterior wash"), ("Vehicle", order.get("plate")),
        ("Booked date", order.get("day")), ("Booked window", f"{order.get('startHour')}:00 - {order.get('endHour')}:00 (IST)"),
        ("Payment status", order.get("paymentStatus")), ("Cash payment", _money(order.get("pricePaise"))),
    ]
    if order.get("couponReservedPaise"):
        released = order.get("couponReleased")
        rows.append(("Coupon funding", _money(0 if released else order["couponReservedPaise"])))
        if order.get("couponForfeitPaise") and not released:
            rows.append(("Unused coupon value", _money(order["couponForfeitPaise"])))
    if order.get("creditUsedPaise"):
        rows.append(("Historical credit used", _money(order["creditUsedPaise"])))
    if order.get("freeWashUsed"):
        rows.append(("Historical free wash", "Yes"))
    sources = {"wallet": "Historical credit / free wash", "coupon": "Refund coupon"}
    rows.append(("Payment reference", order.get("razorpayPaymentId") or sources.get(order.get("paymentSource"), "Not available")))
    if order.get("refundRequestStatus"):
        rows.extend([("Refund coupon value", _money(order.get("refundCouponAmountPaise"))), ("Refund request", order["refundRequestStatus"])])
    elif (order.get("cancellationPolicy") or {}).get("kind") == "walletByTime" and order.get("cancellationBenefit"):
        benefit = order["cancellationBenefit"]
        rows.extend([("Historical credit returned", _money(benefit.get("creditPaise"))), ("Cancellation fee", _money(benefit.get("feePaise")))])
    else:
        rows.extend([("Refund amount", _money(order.get("refundAmountPaise"))), ("Refund status", order.get("refundStatus") or "none")])
    return rows


def receipt_pdf(order):
    # The receipt is a single ASCII page using the PDF standard fonts.
    instructions = []

    def line(value, x, y, size=11, font=1):
        literal = re.sub(r"[^\x20-\x7e]", " ", str(value if value is not None else ""))[:76]
        literal = re.sub(r"[\\()]", lambda match: "\\" + match[0], literal)
        instructions.append(f"BT /F{font} {size} Tf {x} {y} Td ({literal}) Tj ET")

    instructions.append("0 0.286 1 rg")
    line("WashKrew", 42, 785, 25, 2)
    instructions.append("0 0 0 rg")
    line("Payment receipt", 42, 752, 18, 2)
    for index, (label, value) in enumerate(_receipt_rows(order)):
        line(label, 42, 710 - 29 * index)
        line(value, 195, 710 - 29 * index)
    label = "Live payment record" if order.get("paymentMode") == "live" else "Test payment record - no real money charged"
    line(label, 42, 264, 10, 2)
    line("Generated from the stored booking and verified payment status.", 42, 240, 10)
    line("This receipt does not certify a bank payout or an unresolved refund.", 42, 221, 10)
    stream = "\n".join(instructions).encode("ascii")
    objects = (
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 6 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream",
    )
    result = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, item in enumerate(objects, start=1):
        offsets.append(len(result))
        result.extend(f"{index} 0 obj\n".encode() + item + b"\nendobj\n")
    xref = len(result)
    result.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        result.extend(f"{offset:010} 00000 n \n".encode())
    result.extend(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(result)


class _ZipBuffer:
    def __init__(self):
        self.chunks = []

    def write(self, chunk):
        if chunk:
            self.chunks.append(chunk)
        return len(chunk)

    def flush(self):
        pass

    def drain(self):
        chunks, self.chunks = self.chunks, []
        return chunks


def _json_value(value):
    if isinstance(value, datetime):
        return {"_seconds": int(value.timestamp()), "_nanoseconds": value.microsecond * 1000}
    if hasattr(value, "latitude") and hasattr(value, "longitude"):
        return {"_latitude": value.latitude, "_longitude": value.longitude}
    raise TypeError(f"Unsupported booking evidence value: {type(value).__name__}")


def evidence_download(db, evidence, order_id, order):
    files = []
    for name, path in evidence_files(order_id, order):
        meta = evidence.metadata(path)
        if not meta:
            raise DomainError("failed-precondition", "An evidence image is not available. Contact support.")
        files.append((name, path, meta.get("generation"), meta["size"]))
    ref = db.document(f"orders/{order_id}")
    events = [row.to_dict() for row in ref.collection("events").order_by("createdAt").stream()]
    tracking = ref.collection("tracking").document("current").get().to_dict()
    record = json.dumps({"booking": order, "events": events, "foregroundLocation": tracking, "callLogAvailable": False},
                        indent=2, ensure_ascii=False, default=_json_value).encode()

    def stream():
        buffer = _ZipBuffer()
        with ZipFile(buffer, "w") as archive:
            archive.writestr("booking-record.json", record)
            archive.writestr("receipt.pdf", receipt_pdf(order))
            yield from buffer.drain()
            for name, path, generation, remaining in files:
                with evidence.open(path, generation) as source, archive.open(name, "w") as entry:
                    while remaining:
                        chunk = source.read(min(remaining, 1024 * 1024))
                        if not chunk:
                            raise IOError("Booking evidence ended before the stored file size.")
                        entry.write(chunk)
                        remaining -= len(chunk)
                        yield from buffer.drain()
                yield from buffer.drain()
        yield from buffer.drain()

    return stream()
