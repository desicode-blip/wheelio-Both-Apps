"""Run the Node service tests against the Python Functions handlers.

The Node tests call `new WashKrewService({db, now, payments, evidence, ...})` and
then `service.someMethod(auth, data)`. With PY_PARITY=1, service-shim.mjs replaces
that class with a proxy that sends each call here as one JSON line. This process
calls the real Python callable (the same function Firebase deploys) with the
test's auth, data and clock. Provider and Storage calls come back to the Node test
fakes, so the Node test assertions judge the Python behaviour unchanged.

Protocol on stdin/stdout, one JSON object per line:
  Node -> Python  {"id", "method", "args", "now", "deps"}
  Python -> Node  {"id", "result"} | {"id", "error": {"code", "message", "trace"}}
  Python -> Node  {"cb", "target", "fn", "args"}   (a call to a Node fake)
  Node -> Python  {"cbResult"} | {"cbError"}
"""

import base64
import json
import os
import sys
import traceback
import types
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
FUNCTIONS = os.path.join(os.path.dirname(HERE), "functions-python")
sys.path.insert(0, FUNCTIONS)
os.environ.setdefault("GCLOUD_PROJECT", "demo-wheelio")
os.environ.setdefault("GOOGLE_CLOUD_PROJECT", "demo-wheelio")

_OUT = sys.stdout
sys.stdout = sys.stderr  # keep library prints off the protocol channel

import time as _real_time  # noqa: E402

_clock = {"ms": None}


class _Clock(types.ModuleType):
    def __getattr__(self, name):
        return getattr(_real_time, name)

    def time(self):
        return _clock["ms"] / 1000 if _clock["ms"] is not None else _real_time.time()

    def time_ns(self):
        return int(_clock["ms"] * 1_000_000) if _clock["ms"] is not None else _real_time.time_ns()


_fake_time = _Clock("time")

import firebase_admin  # noqa: E402
from firebase_admin import firestore  # noqa: E402

import main  # noqa: E402
import locations  # noqa: E402
from locations import DomainError  # noqa: E402
from firebase_functions import https_fn  # noqa: E402

main.time = _fake_time
for _name, _module in list(sys.modules.items()):
    _file = str(getattr(_module, "__file__", "") or "")
    if _file.startswith(FUNCTIONS + os.sep) and os.sep + "venv" + os.sep not in _file:
        if getattr(_module, "time", None) is _real_time:
            _module.time = _fake_time


def _send(message):
    _OUT.write(json.dumps(message, default=_json_default) + "\n")
    _OUT.flush()


def _json_default(value):
    if isinstance(value, (bytes, bytearray)):
        return {"__bytes__": base64.b64encode(bytes(value)).decode()}
    if hasattr(value, "timestamp"):
        try:
            return {"__ms__": int(value.timestamp() * 1000)}
        except Exception:
            pass
    if hasattr(value, "path") and hasattr(value, "id"):
        return value.path
    return str(value)


class NodeError(Exception):
    def __init__(self, info):
        super().__init__(info.get("message") if isinstance(info, dict) else str(info))
        self.info = info if isinstance(info, dict) else {"message": str(info)}


def callback(target, fn, *args):
    _send({"cb": True, "target": target, "fn": fn, "args": list(args)})
    while True:
        line = sys.stdin.readline()
        if not line:
            sys.exit(0)
        reply = json.loads(line)
        if "cbResult" in reply:
            return _decode(reply["cbResult"])
        if "cbError" in reply:
            raise NodeError(reply["cbError"])


def _decode(value):
    if isinstance(value, dict):
        if set(value) == {"__bytes__"}:
            return base64.b64decode(value["__bytes__"])
        return {key: _decode(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_decode(item) for item in value]
    return value


_deps = set()
_method = {"name": None}


class FakeEvidence:
    """Storage, answered by the Node test's `evidence` fake."""

    def __init__(self, *args, **kwargs):
        pass

    def metadata(self, path):
        if "evidence.metadata" in _deps:
            meta = callback("evidence", "metadata", path)
            # Node checked wash photos with exists(); Python reads metadata. Real Storage has both.
            if meta is None and _method["name"] in ("evidenceUploaded", "progress") and "evidence.exists" in _deps \
                    and callback("evidence", "exists", path):
                return {"contentType": "image/jpeg", "size": 100}
            return meta
        if "evidence.exists" in _deps:
            return {"contentType": "image/jpeg", "size": 100} if callback("evidence", "exists", path) else None
        return None

    def read(self, path, generation=None):
        return callback("evidence", "read", path, generation)

    def open(self, path, generation=None):
        import io
        return io.BytesIO(self.read(path, generation))

    def delete_prefix(self, prefix):
        if "evidence.deletePrefix" in _deps:
            callback("evidence", "deletePrefix", prefix)

    def signed_url(self, path, generation=None):
        return callback("evidence", "signedUrl", path, 7 * 86400000)


class FakeProvider:
    """Razorpay, answered by the Node test's payment provider fake."""

    def __init__(self, target):
        self.target = target
        self.key_id = callback(target, "__get", "keyId")

    def verify(self, order_id, payment_id, signature):
        return bool(callback(self.target, "verify", {"orderId": order_id, "paymentId": payment_id, "signature": signature}))

    def create_order(self, amount, receipt, booking_id, *, checkout_config=None, convenience_fees=None):
        request = {"amount": amount, "receipt": receipt, "bookingId": booking_id}
        if checkout_config is not None:
            request["checkoutConfigId"] = checkout_config
        if convenience_fees is not None:
            request["convenienceFeeConfig"] = convenience_fees
        return callback(self.target, "createOrder", request)

    def payment(self, payment_id):
        return callback(self.target, "payment", payment_id)

    def order_payments(self, order_id):
        result = callback(self.target, "orderPayments", order_id)
        return (result or {}).get("items") or [] if isinstance(result, dict) else (result or [])

    def fetch_refund(self, refund_id):
        return callback(self.target, "fetchRefund", refund_id)

    def find_refund(self, payment_id, refund_id):
        return callback(self.target, "findRefund", {"paymentId": payment_id, "refundId": refund_id})

    def refund(self, payment_id, amount, refund_id):
        return callback(self.target, "refund", {"paymentId": payment_id, "amount": amount, "refundId": refund_id})


def _providers():
    providers = {}
    for name in _deps:
        if name.startswith("paymentProviders."):
            mode = name.split(".", 1)[1]
            providers[mode] = FakeProvider(f"paymentProviders.{mode}")
    if "payments" in _deps:
        providers.setdefault("test", FakeProvider("payments"))
        providers.setdefault("live", FakeProvider("payments"))
    return providers


class FakeVehicleAi:
    def __init__(self, *args, **kwargs):
        pass

    def identify(self, photos, kind):
        return callback("vehicleAi", "identify", photos, kind)

    def review_wash(self, photos, private_service, authorize):
        if authorize:
            authorize()
        return callback("photoChecks", "reviewWash", photos)

    def __getattr__(self, name):
        return lambda *args: callback("vehicleAi", name, *args)


class FakePhotoChecks:
    """Private photo service, answered by the Node test's `photoChecks` fake."""

    def __init__(self, *args, **kwargs):
        pass

    def request(self, action, data):
        if f"photoChecks.{action}" not in _deps:
            raise DomainError("failed-precondition", "Photo checks are awaiting configuration.")
        return callback("photoChecks", action, data)

    def quality(self, image):
        return callback("photoChecks", "quality", base64.b64encode(image).decode()) if "photoChecks.quality" in _deps else self.request("quality", {})

    def compare(self, reference, capture):
        return callback("photoChecks", "compare", reference, capture) if "photoChecks.compare" in _deps else self.request("compare", {})


main.PrivatePhotoChecks = FakePhotoChecks


def _fake_arrival(key, origin, target):
    route = callback("maps", "arrival", origin, target)
    return route["seconds"], route["distanceMetres"]


import wash as _wash  # noqa: E402
_wash.google_arrival = _fake_arrival
os.environ.setdefault("GOOGLE_MAPS_SERVER_KEY", "parity-fixture")
main.StorageEvidence = FakeEvidence
main._razorpay_providers = _providers
main.VertexVehiclePhotos = FakeVehicleAi
main._provider = lambda: None


def _delete_user(uid):
    if "accounts.deleteUser" in _deps:
        callback("accounts", "deleteUser", uid)


import account_lifecycle  # noqa: E402
_orig_delete_account = account_lifecycle.delete_account


def _delete_account(*args, **kwargs):
    kwargs.setdefault("delete_user", _delete_user)
    return _orig_delete_account(*args, **kwargs)


main.delete_account = _delete_account


class _Raw:
    def __init__(self, name):
        self.path = f"/demo-wheelio/asia-south1/{name}"
        self.remote_addr = "127.0.0.1"
        self.headers = {}


def _auth(value):
    if not value:
        return None
    return SimpleNamespace(uid=value.get("uid"), token=value.get("token") or {})


def call_callable(name, auth, data):
    function = getattr(main, name)
    import inspect
    inner = inspect.unwrap(function)
    request = SimpleNamespace(data=data, auth=_auth(auth), raw_request=_Raw(name), app=None, instance_id_token=None)
    return inner(request)


_clients = {}
_project = {"id": "demo-wheelio"}


def _db():
    project = _project["id"]
    if project not in _clients:
        from google.cloud import firestore as gcf
        from google.auth.credentials import AnonymousCredentials
        _clients[project] = gcf.Client(project=project, credentials=AnonymousCredentials())
    return _clients[project]


firestore.client = lambda app=None: _db()


def _now():
    return _fake_time.time()


def special(method, args):
    """Node service methods that are not one callable."""
    import dispatch as dispatch_module
    import maintenance
    import payment_capture
    import payroll
    import wash
    db = _db()
    if method == "dispatch":
        return dispatch_module.dispatch(db, args[0], _now())
    if method == "sweepPayrollJobs":
        return payroll.sweep_jobs(db, _now())
    if method == "activatePlanVisit":
        return maintenance.activate_plan_visit(db, db.document(f"orders/{args[0]}"), _now())
    if method == "checkBookingDeadline":
        return wash.check_booking_deadline(db, args[0], _now())
    if method == "capturePayment":
        payment = args[0]
        mode = args[1] if len(args) > 1 else "test"
        merchant = args[2] if len(args) > 2 else "trustkeyper"
        return payment_capture.capture_payment(db, payment, mode, merchant, _now())
    if method == "cancel" and len(args) > 2 and isinstance(args[2], dict):
        import cancellation
        options = {"expired": "expired", "paymentExpired": "payment_expired", "checkoutAbandoned": "abandoned"}
        flags = {python: bool(args[2].get(node)) for node, python in options.items() if node in args[2]}
        return cancellation.cancel_booking(db, (args[0] or {}).get("uid"), args[1], _now(), **flags)
    if method == "approve" and len(args) > 2 and (args[2] or {}).get("automatic"):
        return wash.approve_wash(db, None, args[1], _now(), automatic=True)
    if method == "generatePayrollMonth":
        return payroll.generate_month(db, _now())
    raise NotImplementedError(f"parity bridge has no Python mapping for service.{method}")


def handle(message):
    global _deps
    _clock["ms"] = message.get("now")
    _project["id"] = message.get("project") or "demo-wheelio"
    _deps = set(message.get("deps") or [])
    _method["name"] = message.get("method")
    method, args, callable_name = message["method"], message.get("args") or [], message.get("callable")
    try:
        if callable_name and not (method in ("approve", "cancel") and len(args) > 2):
            auth = args[0] if args else None
            data = args[1] if len(args) > 1 else {}
            result = call_callable(callable_name, auth, data if data is not None else {})
        else:
            result = special(method, args)
        _send({"id": message["id"], "result": result})
    except https_fn.HttpsError as error:
        cause = error.__cause__
        trace = "".join(traceback.format_exception(cause)) if cause and not isinstance(cause, DomainError) else None
        _send({"id": message["id"], "error": {"code": error.code.value, "message": error.message, "trace": trace}})
    except DomainError as error:
        _send({"id": message["id"], "error": {"code": error.code, "message": str(error)}})
    except NotImplementedError as error:
        _send({"id": message["id"], "error": {"code": "unimplemented", "message": str(error)}})
    except Exception as error:  # noqa: BLE001
        _send({"id": message["id"], "error": {"code": "internal", "message": f"{type(error).__name__}: {error}",
                                              "trace": traceback.format_exc()}})


def run():
    _send({"ready": True})
    for line in sys.stdin:
        if line.strip():
            handle(json.loads(line))


if __name__ == "__main__":
    run()
