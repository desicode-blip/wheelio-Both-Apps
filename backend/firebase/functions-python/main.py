"""Python Firebase entry points with the existing callable names and payloads."""

import json
import logging
import re
import time
from datetime import UTC, datetime

import firebase_admin
from firebase_admin import firestore
from firebase_functions import firestore_fn, https_fn, options
from firebase_functions.params import SecretParam

import account_actions
from availability import get_availability
from deletion_intake import request_deletion
from locations import DomainError, check_service_address, match_service_location, phone_actor
from notifications import order_notices, save_job_offer, save_notice, send_inbox_push
from places import GooglePlaces, search_places, select_place

firebase_admin.initialize_app()
options.set_global_options(
    region="asia-south1", max_instances=5, min_instances=0,
    memory=options.MemoryOption.MB_256, cpu="gcf_gen1", concurrency=1, timeout_sec=60,
)
_MAPS_KEY = SecretParam("GOOGLE_MAPS_SERVER_KEY")
_CORS = options.CorsOptions(cors_origins=[
    "https://wheelio-apps.web.app",
    "https://wheelio-apps.firebaseapp.com",
    re.compile(r"^http://(localhost|127\.0\.0\.1):[0-9]+$"),
], cors_methods=["POST"])
_DELETION_ORIGINS = {"https://washkrew.com", "https://www.washkrew.com", "https://washkrew.web.app"}
_REMOVED = "This app account has been removed or is being deleted. Log in with a fresh SMS code to register again."


def _invoke(request, handler):
    try:
        data = request.data if request.data is not None else {}
        if not isinstance(data, dict):
            raise DomainError("invalid-argument", "Check the request.")
        return handler(firestore.client(), request.auth, data)
    except DomainError as error:
        raise https_fn.HttpsError(https_fn.FunctionsErrorCode(error.code), str(error)) from error
    except Exception as error:
        logging.error("WashKrew operation failed", extra={"operation": request.raw_request.path.rsplit("/", 1)[-1], "code": type(error).__name__})
        raise https_fn.HttpsError(https_fn.FunctionsErrorCode.INTERNAL, "This action could not be completed. Please try again.") from error


def _provider():
    return GooglePlaces(_MAPS_KEY.value) if _MAPS_KEY.value else None


def _check_address(db, auth, data):
    _check_removed_role(db, auth, "customer")
    return check_service_address(db, auth.uid if auth else None, auth.token if auth else {}, data)


def _check_removed_role(db, auth, role):
    if not auth:
        return
    profile = db.document(f"users/{auth.uid}").get().to_dict() or {}
    if profile.get("deletionStatus") or (
        isinstance(role, str) and role
        and ((profile.get("deletedRoles") or {}).get(role) or profile.get("deletingRole") == role)
    ):
        raise DomainError("permission-denied", _REMOVED)


def _account_call(request, handler, *, role_scoped=False):
    def authorized(db, auth, data):
        _check_removed_role(db, auth, data.get("role") if role_scoped else None)
        uid = phone_actor(auth.uid if auth else None, auth.token if auth else {})
        return handler(db, uid, data)

    return _invoke(request, authorized)


@https_fn.on_call(cors=_CORS, invoker="private", secrets=[_MAPS_KEY])
def searchPlaceSuggestions(request: https_fn.CallableRequest):
    return _invoke(request, lambda db, auth, data: search_places(db, _provider(), data, request.raw_request.remote_addr or "unknown", time.time()))


@https_fn.on_call(cors=_CORS, invoker="private", secrets=[_MAPS_KEY])
def selectPlaceSuggestion(request: https_fn.CallableRequest):
    return _invoke(request, lambda db, auth, data: select_place(db, _provider(), data, request.raw_request.remote_addr or "unknown", time.time()))


@https_fn.on_call(cors=_CORS, invoker="private")
def matchServiceLocation(request: https_fn.CallableRequest):
    return _invoke(request, lambda db, auth, data: match_service_location(db, data))


@https_fn.on_call(cors=_CORS, invoker="private")
def checkServiceAddress(request: https_fn.CallableRequest):
    return _invoke(request, _check_address)


@https_fn.on_call(cors=_CORS, invoker="private")
def getAvailability(request: https_fn.CallableRequest):
    return _invoke(request, lambda db, auth, data: get_availability(db, auth.uid if auth else None, data, time.time()))


@https_fn.on_call(cors=_CORS, invoker="private")
def createSupportRequest(request: https_fn.CallableRequest):
    return _account_call(
        request, lambda db, uid, data: account_actions.create_support_request(db, uid, data, time.time()), role_scoped=True,
    )


@https_fn.on_call(cors=_CORS, invoker="private")
def registerPushToken(request: https_fn.CallableRequest):
    return _account_call(request, account_actions.register_push_token, role_scoped=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def setPushPreference(request: https_fn.CallableRequest):
    return _account_call(request, account_actions.set_push_preference, role_scoped=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def removePushToken(request: https_fn.CallableRequest):
    return _account_call(request, account_actions.remove_push_token)


@https_fn.on_call(cors=_CORS, invoker="private")
def readNotification(request: https_fn.CallableRequest):
    return _account_call(request, account_actions.read_notification)


@https_fn.on_call(cors=_CORS, invoker="private")
def saveNotificationPreferences(request: https_fn.CallableRequest):
    return _account_call(
        request, lambda db, uid, data: account_actions.save_notification_preferences(db, uid, data, time.time()),
        role_scoped=True,
    )


@https_fn.on_request(invoker="private")
def accountDeletionRequest(request: https_fn.Request):
    def response(body, status=200):
        return https_fn.Response(body, status=status, headers={"Cache-Control": "no-store"})

    def json_response(body, status=200):
        result = response(json.dumps(body), status)
        result.mimetype = "application/json"
        return result

    if request.method != "POST":
        return response("POST required", 405)
    origin = request.headers.get("Origin")
    if origin and origin not in _DELETION_ORIGINS:
        return response("Use the WashKrew website.", 403)
    if (
        request.mimetype != "application/json"
        or (request.content_length is not None and request.content_length > 8192)
        or len(request.get_data()) > 8192
    ):
        return response("Invalid request.", 400)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return response("Invalid request.", 400)
    try:
        result = request_deletion(firestore.client(), data, request.remote_addr or "unknown", time.time())
        return json_response(result)
    except DomainError as error:
        return json_response({"error": str(error)}, 429 if error.code == "resource-exhausted" else 400)
    except Exception as error:
        logging.error("WashKrew operation failed", extra={"operation": "accountDeletionRequest", "code": type(error).__name__})
        return json_response({"error": "Request unavailable. Email info@washkrew.com."}, 503)


@firestore_fn.on_document_updated(document="orders/{orderId}")
def notifyBookingUpdate(event):
    db = firestore.client()
    for notice in order_notices(event.data.before.to_dict(), event.data.after.to_dict()):
        key = f"{event.id}:{notice['recipientId']}:{notice['role']}:{notice['kind']}"
        save_notice(db, key, {**notice, "orderId": event.params["orderId"]})


@firestore_fn.on_document_created(document="jobOffers/{offerId}")
def notifyJobOffer(event):
    save_job_offer(firestore.client(), event.id, event.data.to_dict(), datetime.now(UTC))


@firestore_fn.on_document_created(document="notifications/{notificationId}")
def sendInboxPush(event):
    send_inbox_push(firestore.client(), event.params["notificationId"], event.data.to_dict(), datetime.now(UTC))
