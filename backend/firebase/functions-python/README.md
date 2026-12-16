# WashKrew Python Functions migration

The Customer app, Captain app, admin portal and website share a Firebase Functions backend. The default deployment uses Node.js 24 from [firebase.json](../../../firebase.json). The Python 3.13 implementation runs against the Firebase Emulator Suite using [firebase.python-emulator.json](../../../firebase.python-emulator.json).

## Current coverage

The Python module implements 15 of the 112 function exports in the Node baseline at `d57bd47`. The function names, region, Firestore paths and client contracts follow [the Node entry point](../functions/src/index.mjs). The preview does not require changing either mobile app.

| Area | Python handlers | Evidence |
| --- | --- | --- |
| Availability and address discovery | `getAvailability`, `checkServiceAddress`, `matchServiceLocation`, `searchPlaceSuggestions`, `selectPlaceSuggestion` | [availability.py](availability.py), [locations.py](locations.py), [places.py](places.py) |
| Support and notification settings | `createSupportRequest`, `registerPushToken`, `setPushPreference`, `removePushToken`, `readNotification`, `saveNotificationPreferences` | [account_actions.py](account_actions.py) |
| Website deletion request intake | `accountDeletionRequest` | [deletion_intake.py](deletion_intake.py) |
| Booking and job-offer inbox and push | `notifyBookingUpdate`, `notifyJobOffer`, `sendInboxPush` | [notifications.py](notifications.py) |

The other 97 exports still use Node. They include account registration and cleanup, Captain onboarding and job assignment, bookings and monthly plans, checkout and all Razorpay webhooks, refunds and coupon accounting, payroll and admin functions, photo processing, and the two scheduled maintenance jobs. The separate Python photo service under [backend/photo-check](../../photo-check) is outside this migration.

## Run the emulator tests

From the repository root in PowerShell, use Python 3.13, Node 24, Java 21, and the Firebase CLI. Install the original Node Functions dependencies to run the comparison tests.

```powershell
py -3.13 -m venv backend/firebase/functions-python/venv
$python = 'backend/firebase/functions-python/venv/Scripts/python.exe'
& $python -m pip install -r backend/firebase/functions-python/requirements.txt
npm ci --prefix backend/firebase/functions
$env:PYTHONPATH = (Resolve-Path backend/firebase/functions-python).Path
Set-Content backend/firebase/functions-python/.secret.local 'GOOGLE_MAPS_SERVER_KEY=unused-emulator-fixture'
$tests = "$python -m unittest discover -s backend/firebase/functions-python/tests -v"
firebase --config firebase.python-emulator.json --project demo-wheelio emulators:exec --only auth,firestore,functions $tests
```

The placeholder secret is used for local startup. The provider tests use mocked Google Places and FCM responses. The tests verify Firestore event delivery, phone-authenticated callables, transactional write behavior, and selected responses against the current Node code. The test fixtures are synthetic and reset documents in the demo Firestore emulator.

## Production parity still to verify

- The current Firebase Python SDK emits Firestore triggers without automatic retries. Preserve the existing Eventarc retry policy for `sendInboxPush` and the refund trigger through deployment configuration when porting those production services. [Firebase retry behavior](https://firebase.google.com/docs/functions/retries)
- Verify the deployed gateway supplies a trustworthy client address for the Places and deletion-intake rate limits. Test Google Places and FCM with the staging gateway and device builds.
- Port and validate the remaining handlers using the Node behavior as the baseline. Include concurrent booking and payment updates, webhook signature verification and replay, deadline recovery, and private evidence access before cutover.
- Plan the runtime switch with one active implementation per function name and Firestore trigger. Use the existing gateway setup in [operations.cjs](../operations.cjs) for client-facing routes and preserve the existing Firebase project, rules, IAM and merchant configuration. Keep a rollback to the verified Node build.
