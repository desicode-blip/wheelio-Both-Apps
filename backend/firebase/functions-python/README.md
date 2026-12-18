# WashKrew Python Functions migration

The Customer app, Captain app, admin portal and website share a Firebase Functions backend. [firebase.json](../../../firebase.json) selects Python 3.13 for the existing `wheelio` codebase in `asia-south1`. The [Node implementation](../functions/src/index.mjs) remains available for comparison tests, existing operator tooling and rollback.

## Current coverage

The Python [entry point](main.py) exports the same 112 function names as the Node baseline at `d57bd47`, plus five for the separate app databases (18 Dec 2026, [docs](../../../docs/APP-DATABASES.md)): `mirrorAppDatabases`, `mirrorAppOrderChildren`, `copyCustomerNameBack`, `setAppDatabases`, `startAppDatabases`. The app callables, private HTTP routes, Firestore triggers and scheduled jobs use the existing payloads, collection paths and regional addresses.

| Area | Python handlers | Evidence |
| --- | --- | --- |
| Availability and address discovery | `getAvailability`, `checkServiceAddress`, `matchServiceLocation`, `searchPlaceSuggestions`, `selectPlaceSuggestion` | [availability.py](availability.py), [locations.py](locations.py), [places.py](places.py) |
| Support and notification settings | `createSupportRequest`, `registerPushToken`, `setPushPreference`, `removePushToken`, `readNotification`, `saveNotificationPreferences` | [account_actions.py](account_actions.py) |
| Website deletion request intake | `accountDeletionRequest` | [deletion_intake.py](deletion_intake.py) |
| Booking and job-offer inbox and push | `notifyBookingUpdate`, `notifyJobOffer`, `sendInboxPush` | [notifications.py](notifications.py) |
| Captain availability and dispatch | `setCaptainOnline`, `saveCaptainServiceArea`, `setCaptainPreferences`, `setCaptainPosition`, `claimJob`, `rejectJob`, `captainCoverageChanged`, `dispatchPaidBooking` | [captain_availability.py](captain_availability.py), [dispatch.py](dispatch.py) |
| Payment confirmation and refunds | `verifyPayment`, `checkPayment`, the three Razorpay webhooks, `refundCancelledBooking` | [payment_capture.py](payment_capture.py), [razorpay.py](razorpay.py), [refunds.py](refunds.py) |
| Legacy balances and top-ups | `getWallet`, `prepareMyCoupons`, `createWalletTopup`, `verifyWalletTopup`, `checkWalletTopup` | [credits.py](credits.py), [wallet_topup.py](wallet_topup.py) |
| Account and booking preferences | `saveCustomerPlace`, `syncVerifiedPhone`, `setBookingPhotoAi` | [customer_profile.py](customer_profile.py) |
| Booking creation, pricing and cancellation | Customer checkout, provider-backed capture, catalog, coupon reservation and cancellation | [booking.py](booking.py), [catalog.py](catalog.py), [coupon_checkout.py](coupon_checkout.py), [cancellation.py](cancellation.py) |
| Account lifecycle, onboarding and wash | Registration, role cleanup, Captain onboarding, wash progress, photo consent and optional AI | [account_lifecycle.py](account_lifecycle.py), [captain_enrollment.py](captain_enrollment.py), [wash.py](wash.py), [photo_workflows.py](photo_workflows.py) |
| Admin and payroll | Approved Google reviewer access, dashboards, invitations, pricing, reviews, payroll calendars and billing | [reviewer.py](reviewer.py), [admin_people.py](admin_people.py), [admin_pricing.py](admin_pricing.py), [admin_reviews.py](admin_reviews.py), [payroll.py](payroll.py) |
| Booking documents and schedules | One-use receipts and evidence bundles, retention, payment recovery, job sweeps and review deadlines | [booking_documents.py](booking_documents.py), [maintenance.py](maintenance.py), [retention.py](retention.py) |

## Parity with the Node tests

[python-parity](../python-parity/) runs the existing Node backend tests (`backend/firebase/*.test.mjs`) against these Python handlers: `service-shim.mjs` replaces the Node service class and sends every call to [bridge.py](../python-parity/bridge.py), which calls the Python callable with the test's clock, auth and fakes. From the repository root:

```bash
bash backend/firebase/python-parity/run.sh payroll.test.mjs app-dispatch.test.mjs service.test.mjs
```

18 Dec 2026 result: all suites pass apart from test-only differences listed in `PROJECT_CONTEXT.md`.

## Run the emulator tests

From the repository root in PowerShell, use Python 3.13, Node 24, Java 21, and the Firebase CLI. Install the original Node Functions dependencies to run the comparison tests.

```powershell
py -3.13 -m venv backend/firebase/functions-python/venv
$python = 'backend/firebase/functions-python/venv/Scripts/python.exe'
& $python -m pip install -r backend/firebase/functions-python/requirements.txt
npm ci --prefix backend/firebase/functions
$env:PYTHONPATH = (Resolve-Path backend/firebase/functions-python).Path
$env:FUNCTIONS_DISCOVERY_TIMEOUT = '60'
$secretFile = 'backend/firebase/functions-python/.secret.local'
$fixtureKeys = @(
    'GOOGLE_MAPS_SERVER_KEY', 'RAZORPAY_TEST_KEY_ID', 'RAZORPAY_TEST_KEY_SECRET',
    'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
    'RAZORPAY_LIVE_WEBHOOK_SECRET', 'WASHKREW_RAZORPAY_LIVE_KEY_ID',
    'WASHKREW_RAZORPAY_LIVE_KEY_SECRET', 'WASHKREW_RAZORPAY_LIVE_WEBHOOK_SECRET'
)
foreach ($name in $fixtureKeys) {
    if (!(Test-Path $secretFile) -or !(Select-String -LiteralPath $secretFile -Pattern "^$name=" -Quiet)) {
        Add-Content -LiteralPath $secretFile -Value "$name=local-razorpay-fixture"
    }
}
$tests = "$python -m unittest discover -s backend/firebase/functions-python/tests -v"
firebase --config firebase.python-emulator.json --project demo-wheelio emulators:exec --only auth,firestore,storage,functions $tests
```

The placeholders are local startup and raw-request signature fixtures. The provider tests mock Google Places, Razorpay and FCM. The booking tests cover checkout creation, callback signatures, fee accounting, idempotent capture, offer delivery to eligible Captains, and a single successful claim. Firestore event tests cover inbox delivery. Admin tests use a synthetic allowlisted Google account. The test suite resets synthetic documents in the demo Firestore emulator.

## Deployment verification

- Use the [existing deployment and gateway steps](../../../docs/FIREBASE-BOOKINGS.md). Verify the gateway provides trustworthy client addresses for the Places and deletion-intake rate limits.
- The Python SDK manifest preserves Eventarc retries for `sendInboxPush` and `refundCancelledBooking`. Confirm the deployed retry policies and scheduled jobs when changing the runtime. [Firebase retry behavior](https://firebase.google.com/docs/functions/retries)
- Use an authorized Razorpay test-mode booking to check checkout on a Customer device and verify the Captain app's foreground offer, Android inbox and iPhone background push. The emulator suite exercises the corresponding backend contracts with simulated provider responses. [Razorpay test mode](https://razorpay.com/docs/payments/dashboard/test-live-modes/)
