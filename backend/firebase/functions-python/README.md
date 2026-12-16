# WashKrew Python Functions migration

The Customer app, Captain app, admin portal and website share a Firebase Functions backend. The default deployment uses Node.js 24 from [firebase.json](../../../firebase.json). The Python 3.13 implementation runs against the Firebase Emulator Suite using [firebase.python-emulator.json](../../../firebase.python-emulator.json).

## Current coverage

The Python module implements 37 of the 112 function exports in the Node baseline at `d57bd47`. The function names, region, Firestore paths and client contracts follow [the Node entry point](../functions/src/index.mjs).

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

The other 75 exports still use Node. They include booking and checkout creation, cancellation and coupon issuance, account registration and cleanup, Captain onboarding, wash progress and evidence handling, payroll administration, photo processing, and both scheduled maintenance jobs.

## Run the emulator tests

From the repository root in PowerShell, use Python 3.13, Node 24, Java 21, and the Firebase CLI. Install the original Node Functions dependencies to run the comparison tests.

```powershell
py -3.13 -m venv backend/firebase/functions-python/venv
$python = 'backend/firebase/functions-python/venv/Scripts/python.exe'
& $python -m pip install -r backend/firebase/functions-python/requirements.txt
npm ci --prefix backend/firebase/functions
$env:PYTHONPATH = (Resolve-Path backend/firebase/functions-python).Path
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
firebase --config firebase.python-emulator.json --project demo-wheelio emulators:exec --only auth,firestore,functions $tests
```

The placeholders are inputs for local startup and raw-request signature tests. The provider tests mock Google Places, Razorpay and FCM. The payment test starts with a fixture booking that already has a Razorpay order ID. It verifies callback signatures, fee accounting, idempotent capture, offer delivery to eligible Captains, and a single successful claim. Firestore event tests verify the inbox entries for each offer. The tests reset synthetic documents in the demo Firestore emulator.

## Production parity still to verify

- The current Firebase Python SDK emits Firestore triggers without automatic retries. Preserve the existing Eventarc retry policy for `sendInboxPush` and `refundCancelledBooking` before cutover. [Firebase retry behavior](https://firebase.google.com/docs/functions/retries)
- Verify the deployed gateway supplies a trustworthy client address for the Places and deletion-intake rate limits. Test Google Places and FCM with the staging gateway and device builds.
- After checkout creation is ported, run a Razorpay test-mode transaction from the Customer app and verify the Captain foreground offer and background push on Android and iOS. [Razorpay test mode](https://razorpay.com/blog/instant-payment-gateway-activation-india/)
- Port and validate the remaining handlers using the Node behavior as the baseline. Include concurrent booking and payment updates, webhook signature verification and replay, deadline recovery, and private evidence access before cutover.
- Plan the runtime switch with one active implementation per function name and Firestore trigger. Use the existing gateway setup in [operations.cjs](../operations.cjs) for client-facing routes and preserve the existing Firebase project, rules, IAM and merchant configuration. Keep a rollback to the verified Node build.
