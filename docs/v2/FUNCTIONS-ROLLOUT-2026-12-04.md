# Firebase Functions and Captain alerts — 4 December 2026

Repository: `desicode-blip/wheelio-Both-Apps`, checkout `D:\Wheelio`, branch
`staging`. This rollout starts from Aman's `01fa041`, including the 14 November
server work, Ajay's 2 December offer-delivery fixes and the 3 December changes.
The Customer/Captain Flutter apps remain 1.0.6 (11) / 1.0.7 (12).

## Findings before deployment

Authenticated inspection of `wheelio-apps`, `asia-south1` found 84 Functions:
18 last updated on 2 December, 15 on 11 November, two on 10 November and 49 on
4 November. `identifyVehicle` was absent. Its public 404 established that it
was missing, rather than the version of every other Function.

The gateway setup also omitted `identifyVehicle`. It now includes that callable.
The regression check executes the gateway operation with stubbed cloud responses
and verifies that the new callable is included while scheduled and Firestore
handlers retain IAM protection.

Prad's matching Captain profile was approved, Online, in live payment mode, with
push enabled and one registered Captain device. His current saved area has a
5 km radius; the saved continuous work period is noon–10 PM. No saved working
days means every day. Both 3 December booking locations were outside that saved
area. Their 6–8 PM windows fit the saved hours, the payment modes matched, and
the Customer accounts differed from his Captain account. These are comparisons
against the current Captain settings, not a reconstruction of settings at capture.

The 3 December paid booking was subsequently cancelled by the Customer. The later
unpaid checkout expired. Neither had a recorded job offer when inspected. An
unpaid checkout does not qualify for dispatch. No existing booking was revived.

## Rollout

Completed on 4 December IST (3 December UTC). All 85 exported Functions are
ACTIVE on new revisions, adding `identifyVehicle` and removing none. All retain
zero minimum instances. The deployed source archive matched all 43 local source
and dependency files byte for byte.

The bulk Firebase CLI run hit Cloud Run read quotas and reported invoker-policy
errors for six services. Source updates nevertheless completed for all 85.
Completion was established by inspecting the deployed state, rather than the
CLI exit code. The corrected `configure-api-access` then completed successfully
for all 77 HTTP endpoints, including `identifyVehicle`.

All 69 callable gateways were verified. Anonymous calls to `identifyVehicle`,
`createBooking`, `getVehiclePricing`, `setCaptainOnline` and `claimJob` returned
Firebase `401 UNAUTHENTICATED`; the WashKrew webhook rejected an unsigned request.
All eight scheduled/Firestore handlers retain IAM enforcement. The retention
handler has no public IAM member and rejects anonymous invocation. Both scheduler
jobs remain enabled with OIDC identities; `maintainBookings` recorded a successful
attempt after this rollout. Retention's last observed successful attempt predates
the rollout; it was not invoked manually.

Only Functions and the existing HTTP gateway configuration are in scope. No
Captain approval, work area, payment mode, feature switch, tester access, Hosting,
store release or provider webhook setting is changed by this rollout.

## Verification

- Backend emulator suite: 271 passed.
- Gateway regression: one passed.
- Captain Flutter suite: 87 passed.
- Shared Firebase Flutter suite: 62 passed.
- Customer Flutter suite: 130 passed.
- Captain analysis: no issues.
- Live inventory, source comparison, gateway/authentication checks: passed.
- Feature/payment settings compared before/after: unchanged; gated features
  remain off/unset. Private team-test access remains empty.

## Device retest

On Aman's Mac, from the repository root, pull `staging` and install both apps.
Use separate iPhones if available. Get their device IDs with `flutter devices`.

```sh
git switch staging
git pull --ff-only origin staging
bash apps/flutter/tool/run-ios.sh customer --device CUSTOMER_IPHONE_ID
bash apps/flutter/tool/run-ios.sh captain --device CAPTAIN_IPHONE_ID
```

For one connected iPhone, `bash apps/flutter/tool/run-ios.sh` installs both apps.

1. In Captain, save the intended work area, days and hours, enable alerts and go Online.
   For Prad's present setup, choose a booking address inside his saved 5 km circle
   and a future window entirely within noon–10 PM. Alternatively, he can save
   his actual intended area in the existing editor.
2. Use different Customer and Captain accounts, including on one phone. A normal live booking needs verified captured
   payment. No accounts are currently enabled for unpaid team bookings; that route
   requires privately identifying the intended testers and matching payment mode.
3. Check the offer with Captain open on another screen, then with the app in the
   background/closed. Accept once, complete the wash and verify Customer approval.
   If push is absent, inspect device permission, registration and provider errors.
4. If a check fails, share the staging commit, device and iOS version, UPI app and
   outcome if relevant, and whether Captain was open or in the background. Include
   the booking reference and attempt time privately so the server record can be found.

A real App Store paid Basic wash and physical iPhone/Android push delivery remain
device acceptance checks. Server verification and Windows tests cannot establish
that a notification appeared on a phone.

See [Aman's complete checklist](AJAY-TODO-2026-12-03.md) for the separately gated
payment-failure webhook event, team tests, feature activation and store releases.

The pre-push check confirmed both the WashKrew live and configured test Razorpay
webhooks are active and subscribe to `payment.captured` and `order.paid`.
Neither subscribes to `payment.failed`. The failed-payment push test still
depends on that event subscription.
