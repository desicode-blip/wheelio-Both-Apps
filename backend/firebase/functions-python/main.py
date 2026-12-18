"""Python Firebase entry points with the existing callable names and payloads."""

import json
import logging
import os
import re
import time
from datetime import UTC, datetime, timedelta, timezone

import firebase_admin
from firebase_admin import auth as admin_auth, firestore
from firebase_functions import firestore_fn, https_fn, options, scheduler_fn
from firebase_functions.params import SecretParam

import account_actions
import app_databases
import admin_people
import admin_pricing
import admin_reviews
import booking_documents
from account_lifecycle import delete_account, register_account
import captain_availability
import captain_enrollment
import maintenance
import payroll
import retention
import wash
from availability import get_availability
from booking import create_booking, create_checkout
from cancellation import abandon_checkout, cancel_booking, get_cancellation_quote
from coupon_checkout import preview_coupon
from credits import get_wallet, migrate_legacy_value
from customer_profile import save_customer_place, save_profile_photo, set_booking_photo_ai, sync_verified_phone
from deletion_intake import request_deletion
from dispatch import claim_job, dispatch, refresh_captain_offers, reject_job, signal
from evidence import PrivatePhotoChecks, StorageEvidence
from locations import DomainError, area_policy, check_service_address, match_service_location, operations_config, phone_actor
from notifications import order_notices, save_job_offer, save_notice, schedule_notices, send_inbox_push
from payment_capture import capture_provider_event, check_payment, payment_failed_notice
from photo_workflows import VertexVehiclePhotos, begin_identity, check_wash_photos, identify_vehicle, verify_identity
from places import GooglePlaces, search_places, select_place
from razorpay import Razorpay, signature_matches
from refunds import process_refund, verify_refund_event
from reviewer import require_reviewer
from wallet_topup import create_wallet_topup

firebase_admin.initialize_app()
options.set_global_options(
    region="asia-south1", max_instances=5, min_instances=0,
    memory=options.MemoryOption.MB_256, cpu="gcf_gen1", concurrency=1, timeout_sec=60,
)
_MAPS_KEY = SecretParam("GOOGLE_MAPS_SERVER_KEY")
_TEST_KEYS = (SecretParam("RAZORPAY_TEST_KEY_ID"), SecretParam("RAZORPAY_TEST_KEY_SECRET"))
_LIVE_KEYS = (SecretParam("RAZORPAY_KEY_ID"), SecretParam("RAZORPAY_KEY_SECRET"))
_WASHKREW_KEYS = (SecretParam("WASHKREW_RAZORPAY_LIVE_KEY_ID"), SecretParam("WASHKREW_RAZORPAY_LIVE_KEY_SECRET"))
_PAYMENT_SECRETS = [*_TEST_KEYS, *_LIVE_KEYS, *_WASHKREW_KEYS]
_IST_ZONE = timezone(timedelta(hours=5, minutes=30))
_TEST_WEBHOOK = SecretParam("RAZORPAY_WEBHOOK_SECRET")
_LIVE_WEBHOOK = SecretParam("RAZORPAY_LIVE_WEBHOOK_SECRET")
_WASHKREW_WEBHOOK = SecretParam("WASHKREW_RAZORPAY_LIVE_WEBHOOK_SECRET")
_CORS = options.CorsOptions(cors_origins=[
    "https://wheelio-apps.web.app",
    "https://wheelio-apps.firebaseapp.com",
    re.compile(r"^http://(localhost|127\.0\.0\.1):[0-9]+$"),
], cors_methods=["POST"])
_DELETION_ORIGINS = {"https://washkrew.com", "https://www.washkrew.com", "https://washkrew.web.app"}
_REMOVED = "This app account has been removed or is being deleted. Log in with a fresh SMS code to register again."


def _retry_firestore_event(function):
    # Firebase Functions Python 0.7.0 emits this setting but Firestore's
    # public decorators don't expose it. Keep the existing retry policy.
    function.__firebase_endpoint__.eventTrigger["retry"] = True
    return function


def _invoke(request, handler):
    try:
        data = request.data if request.data is not None else {}
        if not isinstance(data, dict):
            raise DomainError("invalid-argument", "Check the request.")
        return handler(firestore.client(), request.auth, data)
    except DomainError as error:
        raise https_fn.HttpsError(https_fn.FunctionsErrorCode(error.code), str(error)) from error
    except Exception as error:
        logging.error("WashKrew operation failed (%s)", type(error).__name__,
                      extra={"operation": request.raw_request.path.rsplit("/", 1)[-1], "code": type(error).__name__})
        raise https_fn.HttpsError(https_fn.FunctionsErrorCode.INTERNAL, "This action could not be completed. Please try again.") from error


def _provider():
    return GooglePlaces(_MAPS_KEY.value) if _MAPS_KEY.value else None


def _razorpay_providers():
    emulated = os.environ.get("FUNCTIONS_EMULATOR") == "true"
    keys = {"test": _TEST_KEYS}
    if not emulated:
        keys.update({"live": _LIVE_KEYS, "washkrew:live": _WASHKREW_KEYS})
    return {mode: Razorpay(key.value, secret.value) for mode, (key, secret) in keys.items() if key.value and secret.value}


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


def _account_call(request, handler, *, role_scoped=False, role=None):
    def authorized(db, auth, data):
        required_role = role(data) if callable(role) else role
        _check_removed_role(db, auth, data.get("role") if role_scoped else required_role)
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


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1)
def registerAccount(request: https_fn.CallableRequest):
    def handle(db, auth, data):
        token = auth.token if auth else {}
        uid = phone_actor(auth.uid if auth else None, token)
        return register_account(db, StorageEvidence(), uid, token, data, time.time())

    return _invoke(request, handle)


@https_fn.on_call(cors=_CORS, invoker="private", timeout_sec=120)
def deleteOwnAccount(request: https_fn.CallableRequest):
    def handle(db, auth, data):
        uid = phone_actor(auth.uid if auth else None, auth.token if auth else {})
        return delete_account(db, StorageEvidence(), uid, data, time.time())

    return _invoke(request, handle)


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


@https_fn.on_call(cors=_CORS, invoker="private")
def saveCaptainServiceArea(request: https_fn.CallableRequest):
    return _account_call(request, captain_availability.save_service_area, role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def setCaptainPreferences(request: https_fn.CallableRequest):
    return _account_call(request, captain_availability.set_preferences, role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def setCaptainOnline(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: captain_availability.set_online(db, uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def setCaptainPosition(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: captain_availability.set_position(db, uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def claimJob(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: claim_job(db, uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def rejectJob(request: https_fn.CallableRequest):
    return _account_call(request, reject_job, role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def getWallet(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: get_wallet(db, uid, time.time_ns() // 1_000_000), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def prepareMyCoupons(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: migrate_legacy_value(db, uid, None, time.time_ns() // 1_000_000), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def saveCustomerPlace(request: https_fn.CallableRequest):
    return _account_call(request, save_customer_place, role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def syncVerifiedPhone(request: https_fn.CallableRequest):
    def handle(db, auth, data):
        _check_removed_role(db, auth, None)
        token = auth.token if auth else {}
        uid = phone_actor(auth.uid if auth else None, token)
        return sync_verified_phone(db, uid, token["phone_number"])

    return _invoke(request, handle)


@https_fn.on_call(cors=_CORS, invoker="private")
def setBookingPhotoAi(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: set_booking_photo_ai(db, uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def createBooking(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: create_booking(db, _razorpay_providers(), uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def createCheckout(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: create_checkout(db, _razorpay_providers(), uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def abandonCheckout(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: abandon_checkout(db, _razorpay_providers(), uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def cancelBooking(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: cancel_booking(db, uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def getCancellationQuote(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: get_cancellation_quote(db, uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def previewRefundCoupon(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: preview_coupon(db, uid, data, time.time_ns() // 1_000_000), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1)
def updateWashProgress(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: wash.update_progress(db, StorageEvidence(), uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def recordWashEvidence(request: https_fn.CallableRequest):
    return _account_call(
        request, lambda db, uid, data: wash.record_wash_evidence(db, StorageEvidence(), PrivatePhotoChecks(db), uid, data), role="captain",
    )


@https_fn.on_call(cors=_CORS, invoker="private")
def recordCustomerPhoto(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: wash.record_customer_media(db, StorageEvidence(), uid, data, photo=True), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def recordCustomerMedia(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: wash.record_customer_media(db, StorageEvidence(), uid, data), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private", secrets=[_MAPS_KEY])
def updateCaptainLocation(request: https_fn.CallableRequest):
    def update(db, uid, data):
        routes = (lambda origin, target: wash.google_arrival(_MAPS_KEY.value, origin, target)) if _MAPS_KEY.value else None
        return wash.update_location(db, routes, uid, data, time.time())

    return _account_call(request, update, role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def approveWash(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: wash.approve_wash(db, uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def rateWash(request: https_fn.CallableRequest):
    return _account_call(request, wash.rate_wash, role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def reportWashProblem(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: wash.report_wash_problem(db, StorageEvidence(), uid, data, time.time()), role="customer")


@https_fn.on_call(cors=_CORS, invoker="private")
def recordCaptainDisputeResponse(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: wash.record_dispute_response(db, StorageEvidence(), uid, data), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def updateVehicleHelp(request: https_fn.CallableRequest):
    return _account_call(
        request, lambda db, uid, data: wash.update_vehicle_help(db, uid, data, time.time()),
        role=lambda data: "captain" if data.get("action") == "request" else "customer",
    )


@https_fn.on_call(cors=_CORS, invoker="private")
def saveProfilePhoto(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: save_profile_photo(db, StorageEvidence(), uid, data), role_scoped=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def startCaptainTraining(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: captain_enrollment.start_training(db, uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def recordTrainingProgress(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: captain_enrollment.record_training_progress(db, uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def submitTrainingQuiz(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: captain_enrollment.submit_quiz(db, uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def saveCaptainPayout(request: https_fn.CallableRequest):
    def handle(db, auth, data):
        _check_removed_role(db, auth, "captain")
        token = auth.token if auth else {}
        uid = phone_actor(auth.uid if auth else None, token)
        return captain_enrollment.save_payout(db, uid, data, token.get("auth_time"), time.time())

    return _invoke(request, handle)


@https_fn.on_call(cors=_CORS, invoker="private")
def submitCaptainApplication(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: captain_enrollment.submit_application(db, StorageEvidence(), uid, data), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private")
def beginCaptainIdentity(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: begin_identity(db, uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private", timeout_sec=120, memory=options.MemoryOption.MB_512)
def verifyCaptainIdentity(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: verify_identity(db, StorageEvidence(), uid, data, time.time()), role="captain")


@https_fn.on_call(cors=_CORS, invoker="private", timeout_sec=120, memory=options.MemoryOption.MB_512)
def checkWashPhotos(request: https_fn.CallableRequest):
    return _account_call(
        request, lambda db, uid, data: check_wash_photos(db, StorageEvidence(), PrivatePhotoChecks(db), VertexVehiclePhotos(db), uid, data, time.time()),
        role="captain",
    )


@https_fn.on_call(cors=_CORS, invoker="private", timeout_sec=120, memory=options.MemoryOption.MB_512)
def identifyVehicle(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: identify_vehicle(db, VertexVehiclePhotos(db), uid, data, time.time()))


def _operator_call(request, handler, *, fresh=False):
    def handle(db, auth, data):
        _check_removed_role(db, auth, None)
        now = time.time()
        reviewer = require_reviewer(db, auth.uid if auth else None, auth.token if auth else {}, now, fresh=fresh)
        return handler(db, reviewer, data, now)

    return _invoke(request, handle)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def listCaptainApplications(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.list_captain_applications(db, reviewer, data))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def getCaptainApplication(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.get_captain_application(db, StorageEvidence(), data))


@https_fn.on_call(cors=_CORS, invoker="private")
def reviewCaptainApplication(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.review_captain_application(db, StorageEvidence(), reviewer, data, now), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def listIdentityReviews(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.list_identity_reviews(db, now))


@https_fn.on_call(cors=_CORS, invoker="private")
def reviewCaptainIdentity(request: https_fn.CallableRequest):
    return _operator_call(request, admin_reviews.review_captain_identity, fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def listWashReports(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.list_wash_reports(db))


@https_fn.on_call(cors=_CORS, invoker="private")
def reviewWashReport(request: https_fn.CallableRequest):
    return _operator_call(request, admin_reviews.review_wash_report, fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def listRefundRequests(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.list_refund_requests(db, data))


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def reviewRefundRequest(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.review_refund_request(db, _razorpay_providers(), reviewer, data, now), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def listDeletionRequests(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.list_deletion_requests(db, data))


@https_fn.on_call(cors=_CORS, invoker="private", timeout_sec=120)
def reviewDeletionRequest(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_reviews.review_deletion_request(db, StorageEvidence(), reviewer, data, now), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def getVehiclePricing(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_pricing.get_vehicle_pricing(db))


@https_fn.on_call(cors=_CORS, invoker="private")
def updateVehiclePricing(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_pricing.update_vehicle_pricing(db, reviewer, data), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def getAreaPricing(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_pricing.get_area_pricing(db, data))


@https_fn.on_call(cors=_CORS, invoker="private")
def saveAreaPricing(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_pricing.save_area_pricing(db, reviewer, data), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def getAdminHome(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_people.get_home(db, now))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def listAdminCustomers(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_people.list_customers(db, data))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def getAdminCustomer(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_people.get_customer(db, data))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def listCaptainDirectory(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_people.captain_directory(db, now))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def createAdminCustomer(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_people.create_customer(db, reviewer, data, now), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def createAdminCaptain(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_people.create_captain(db, StorageEvidence(), reviewer, data, now), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def setCaptainAccess(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: admin_people.set_captain_access(db, reviewer, data, now), fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def setOperatingModel(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.set_operating_model, fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def getPayrollOverview(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.get_overview(db))


@https_fn.on_call(cors=_CORS, invoker="private")
def savePayrollSettings(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.save_settings, fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def setCaptainEmployment(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.set_captain_employment, fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def savePayrollCustomer(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.save_customer)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def listPayrollCustomers(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.list_customers(db, data))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def listPayrollBills(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.list_bills(db, data))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def recordPayrollPayment(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.record_payment, fresh=True)


@https_fn.on_call(cors=_CORS, invoker="private")
def markPayrollReminder(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.mark_reminder)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def getPayrollDay(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.get_day(db, data, now))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def getCaptainMonth(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.get_captain_month(db, data))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def assignPayrollJob(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.assign_job)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def smartPlanPayrollDay(request: https_fn.CallableRequest):
    return _operator_call(request, payroll.smart_plan_day)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def setPayrollLeave(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.set_leave(db, data, now))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def listPayrollAlerts(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.list_alerts(db, data))


@https_fn.on_call(cors=_CORS, invoker="private")
def markPayrollAlertRead(request: https_fn.CallableRequest):
    return _operator_call(request, lambda db, reviewer, data, now: payroll.mark_alert_read(db, data))


def _signed_in_call(request, handler):
    def handle(db, auth, data):
        if not auth or not auth.uid:
            raise DomainError("unauthenticated", "Sign in again.")
        _check_removed_role(db, auth, None)
        return handler(db, auth.uid, data)

    return _invoke(request, handle)


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def payrollCantDo(request: https_fn.CallableRequest):
    return _signed_in_call(request, lambda db, uid, data: payroll.cant_do(db, uid, data, time.time()))


@https_fn.on_call(cors=_CORS, invoker="private", cpu=1, max_instances=2)
def payrollPhotoLink(request: https_fn.CallableRequest):
    return _signed_in_call(request, lambda db, uid, data: payroll.photo_link(db, StorageEvidence(), uid, data, time.time()))


_PRIVATE_PHOTO_CORS = options.CorsOptions(cors_origins=_CORS.cors_origins, cors_methods=["GET"])


def _private_photo(request, read, message, sign_in="Sign in again."):
    headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}
    if request.method != "GET":
        return https_fn.Response("GET required", status=405, headers=headers)
    token = re.fullmatch(r"Bearer (.+)", request.headers.get("Authorization", ""))
    if not token:
        return https_fn.Response(sign_in, status=401, headers=headers)
    try:
        decoded = admin_auth.verify_id_token(token[1])
    except Exception:
        return https_fn.Response("Sign in again.", status=401, headers=headers)
    try:
        db, evidence = firestore.client(), StorageEvidence()
        now = time.time()
        require_reviewer(db, decoded.get("uid"), decoded, now)
        path, metadata = read(db, evidence, request.args, now)
        return https_fn.Response(evidence.read(path, metadata.get("generation")), headers=headers, content_type=metadata["contentType"])
    except DomainError as error:
        status = {"not-found": 404, "invalid-argument": 400, "unauthenticated": 401}.get(error.code, 403)
        return https_fn.Response(str(error), status=status, headers=headers)
    except Exception as error:
        logging.error("Private review evidence unavailable (%s)", type(error).__name__)
        return https_fn.Response(message, status=503, headers=headers)


@https_fn.on_request(invoker="private", cors=_PRIVATE_PHOTO_CORS)
def captainApplicationPhoto(request: https_fn.Request):
    return _private_photo(request, admin_reviews.captain_application_photo, "The private photo could not be loaded. Try again.",
                          "Sign in with your approved Google account.")


@https_fn.on_request(invoker="private", cors=_PRIVATE_PHOTO_CORS)
def washReportPhoto(request: https_fn.Request):
    return _private_photo(request, admin_reviews.wash_report_photo, "Evidence could not be loaded. Refresh and try again.")


@https_fn.on_request(invoker="private", cors=_PRIVATE_PHOTO_CORS)
def identityReviewPhoto(request: https_fn.Request):
    return _private_photo(request, admin_reviews.identity_review_photo, "The private photo could not be loaded. Try again.",
                          "Sign in with your approved Google account.")


@https_fn.on_call(cors=_CORS, invoker="private")
def createBookingDocument(request: https_fn.CallableRequest):
    return _account_call(request, lambda db, uid, data: booking_documents.create_document(db, uid, data, time.time()),
                         role="customer")


@https_fn.on_request(invoker="private", timeout_sec=120)
def downloadBookingDocument(request: https_fn.Request):
    headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}
    if request.method != "GET":
        return https_fn.Response("GET required", status=405, headers=headers)
    try:
        db = firestore.client()
        download, order = booking_documents.consume_document(db, request.args.get("token"), time.time())
        reference = re.sub(r"[^A-Za-z0-9_-]", "", str(order.get("ref") or download["orderId"]))
        if download["kind"] == "receipt":
            headers["Content-Disposition"] = f'attachment; filename="WashKrew-{reference}-receipt.pdf"'
            return https_fn.Response(booking_documents.receipt_pdf(order), headers=headers, content_type="application/pdf")
        stream = booking_documents.evidence_download(db, StorageEvidence(), download["orderId"], order)
        headers["Content-Disposition"] = f'attachment; filename="WashKrew-{reference}-evidence.zip"'
        return https_fn.Response(stream, headers=headers, content_type="application/zip")
    except DomainError as error:
        return https_fn.Response(str(error), status=403, headers=headers)
    except Exception as error:
        logging.error("Booking download unavailable (%s)", type(error).__name__)
        return https_fn.Response("Download unavailable. Open the booking and try again.", status=500, headers=headers)



def _check_payment_call(request, *, verify=False, topup=False):
    def handle(db, uid, data):
        return check_payment(db, _razorpay_providers(), uid, data, time.time(), verify=verify, topup=topup)

    return _account_call(request, handle, role="customer")


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def verifyPayment(request: https_fn.CallableRequest):
    return _check_payment_call(request, verify=True)


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def checkPayment(request: https_fn.CallableRequest):
    return _check_payment_call(request)


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def createWalletTopup(request: https_fn.CallableRequest):
    return _account_call(
        request, lambda db, uid, data: create_wallet_topup(db, _razorpay_providers(), uid, data, time.time()), role="customer",
    )


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def verifyWalletTopup(request: https_fn.CallableRequest):
    return _check_payment_call(request, verify=True, topup=True)


@https_fn.on_call(cors=_CORS, invoker="private", secrets=_PAYMENT_SECRETS)
def checkWalletTopup(request: https_fn.CallableRequest):
    return _check_payment_call(request, topup=True)


def _webhook(request, mode, merchant, secret):
    if request.method != "POST":
        return https_fn.Response("POST required", status=405)
    if not secret or not signature_matches(request.get_data(), request.headers.get("X-Razorpay-Signature"), secret):
        return https_fn.Response("Invalid signature", status=401)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return https_fn.Response("Invalid event", status=400)
    event = data.get("event")
    try:
        payload = data.get("payload") or {}
        if event in ("payment.captured", "order.paid", "payment.failed"):
            payment = (payload.get("payment") or {}).get("entity") or {}
            if event == "payment.failed":
                payment_failed_notice(firestore.client(), payment, mode)
            else:
                if not payment.get("id"):
                    return https_fn.Response("Missing payment", status=400)
                capture_provider_event(
                    firestore.client(), _razorpay_providers(), payment["id"], payment.get("order_id"), mode, merchant, time.time(),
                )
        elif event == "refund.processed":
            refund = (payload.get("refund") or {}).get("entity") or {}
            if not refund.get("id"):
                return https_fn.Response("Missing refund", status=400)
            verify_refund_event(firestore.client(), _razorpay_providers(), refund, mode, merchant, time.time())
    except Exception as error:
        logging.error("Payment webhook failed", extra={"code": type(error).__name__})
        return https_fn.Response("Retry later", status=500)
    return https_fn.Response("OK")


@https_fn.on_request(invoker="private", secrets=[*_PAYMENT_SECRETS, _TEST_WEBHOOK])
def razorpayWebhook(request: https_fn.Request):
    return _webhook(request, "test", "trustkeyper", _TEST_WEBHOOK.value)


@https_fn.on_request(invoker="private", secrets=[*_PAYMENT_SECRETS, _LIVE_WEBHOOK])
def razorpayLiveWebhook(request: https_fn.Request):
    return _webhook(request, "live", "trustkeyper", _LIVE_WEBHOOK.value)


@https_fn.on_request(invoker="private", secrets=[*_PAYMENT_SECRETS, _WASHKREW_WEBHOOK])
def washkrewRazorpayLiveWebhook(request: https_fn.Request):
    return _webhook(request, "live", "washkrew", _WASHKREW_WEBHOOK.value)


@_retry_firestore_event
@firestore_fn.on_document_created(document="refunds/{orderId}", secrets=_PAYMENT_SECRETS)
def refundCancelledBooking(event):
    process_refund(firestore.client(), _razorpay_providers(), event.params["orderId"], time.time())


@scheduler_fn.on_schedule(schedule="every 60 minutes", timeout_sec=540)
def maintainDataRetention(event):
    retention.maintain_retention(firestore.client(), StorageEvidence(), time.time())


@scheduler_fn.on_schedule(schedule="every 5 minutes", timeout_sec=300, secrets=_PAYMENT_SECRETS)
def maintainBookings(event):
    maintenance.maintain_bookings(firestore.client(), StorageEvidence(), _razorpay_providers(), time.time())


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
    before, after = event.data.before.to_dict(), event.data.after.to_dict()
    today = datetime.now(_IST_ZONE).date()
    days = (today.isoformat(), (today + timedelta(days=1)).isoformat())
    for notice in order_notices(before, after) + schedule_notices(before, after, *days):
        key = f"{event.id}:{notice['recipientId']}:{notice['role']}:{notice['kind']}:{notice.get('change', '')}"
        save_notice(db, key, {**notice, "orderId": event.params["orderId"]})


@firestore_fn.on_document_created(document="jobOffers/{offerId}")
def notifyJobOffer(event):
    save_job_offer(firestore.client(), event.id, event.data.to_dict(), datetime.now(UTC))


@_retry_firestore_event
@firestore_fn.on_document_created(document="notifications/{notificationId}")
def sendInboxPush(event):
    send_inbox_push(firestore.client(), event.params["notificationId"], event.data.to_dict(), datetime.now(UTC))


@firestore_fn.on_document_updated(document="orders/{orderId}")
def dispatchPaidBooking(event):
    before, after = event.data.before.to_dict(), event.data.after.to_dict()
    db = firestore.client()
    keys = ("capacityReserved", "capacityCaptainId", "status", "startHour")
    if after.get("coveragePolicy") == "captainAreaV1" and any(before.get(key) != after.get(key) for key in keys):
        _signal_availability(db)
    if after.get("status") == "searching":
        dispatch(db, event.params["orderId"], time.time())


@firestore_fn.on_document_updated(document="captains/{captainId}")
def captainCoverageChanged(event):
    before, after = event.data.before.to_dict(), event.data.after.to_dict()
    keys = ("approved", "serviceArea", "workingSlots", "workingDays", "workingWindows", "online", "workStatus", "jobLimit", "paymentMode")
    if all(before.get(key) == after.get(key) for key in keys):
        return
    db = firestore.client()
    if area_policy(operations_config(db)):
        _signal_availability(db)
        refresh_captain_offers(db, event.params["captainId"], time.time())


def _signal_availability(db):
    @firestore.transactional
    def update(tx):
        signal(db, tx)

    update(db.transaction())


# 18 Dec 2026 (Aman): separate Customer and Captain app databases. The master
# "(default)" stays the backend's source of truth; these copy each app its data.
@firestore_fn.on_document_written(document="{collection}/{docId}", max_instances=10, timeout_sec=120)
def mirrorAppDatabases(event):
    collection = event.params["collection"]
    if collection not in app_databases.MIRRORED:
        return
    db = firestore.client()
    path = f"{collection}/{event.params['docId']}"
    app_databases.mirror_document(db, path)
    if collection == "orders":
        before = event.data.before.to_dict() if event.data.before else None
        after = event.data.after.to_dict() if event.data.after else None
        if (before or {}).get("captainId") != (after or {}).get("captainId"):
            app_databases.mirror_order_children(db, event.params["docId"])


@firestore_fn.on_document_written(document="orders/{orderId}/{child}/{childId}", max_instances=10, timeout_sec=60)
def mirrorAppOrderChildren(event):
    if event.params["child"] not in app_databases.ORDER_CHILDREN:
        return
    app_databases.mirror_document(firestore.client(), f"orders/{event.params['orderId']}/{event.params['child']}/{event.params['childId']}")


@firestore_fn.on_document_updated(document="users/{uid}", database=app_databases.CUSTOMER)
def copyCustomerNameBack(event):
    after = event.data.after.to_dict() if event.data.after else None
    app_databases.copy_name_back(firestore.client(), event.params["uid"], after)


@https_fn.on_call(cors=_CORS, invoker="private", timeout_sec=540, memory=options.MemoryOption.MB_512)
def setAppDatabases(request: https_fn.CallableRequest):
    def handle(db, reviewer, data, now):
        enabled = data.get("enabled")
        if not isinstance(enabled, bool):
            raise DomainError("invalid-argument", "Choose on or off.")
        return app_databases.switch(db, enabled, reviewer.get("email") if isinstance(reviewer, dict) else str(reviewer), now)

    return _operator_call(request, handle, fresh=True)


@scheduler_fn.on_schedule(schedule="every 30 minutes", timeout_sec=540, memory=options.MemoryOption.MB_512)
def startAppDatabases(event):
    app_databases.first_switch_on(firestore.client(), time.time())
