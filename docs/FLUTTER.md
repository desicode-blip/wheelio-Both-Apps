# Current Flutter apps - 3 November 2026

**11 November update:** Customer **1.0.6 (11)** and Captain **1.0.7 (12)** implement the approved refund coupons, successful-wash commission and admin price editing. Read [the coupon release](REFUND-COUPONS-2026-11-11.md) for the current rules and rollout. The wallet descriptions below record earlier releases.


Store preparation: Customer **1.0.4 (8)** / Captain **1.0.5 (9)** preserve the
accepted app UI and functionality. Production Android builds use all three ABIs,
R8/resource shrinking and the private existing upload key. App backup is disabled
to avoid restoring private role state on reinstall. iOS Runner resources include
source-based privacy manifests; `archive-ios.sh` exports local App Store IPAs and
checks the signed distribution/APNs/team/package/SDK, preserving archives/dSYMs.
See [the store guide](STORE-RELEASE-2026-11-03.md). Metadata/policy drafts and
explicit publication gates live in `release/store/`; no store submission is
performed by the build tools. Policies still need owner review and deployment.

The latest owner-approved UI exception replaces consent popups with a paid-booking
AI toggle (default OFF) on Customer success/tracking. Captain ON offers Check with
AI or Send without AI; OFF sends directly. Checkout has no AI dialog. Both roles
use the existing switch/card/button design language. See
[AI-PHOTO-TOGGLE-2026-11-03.md](AI-PHOTO-TOGGLE-2026-11-03.md).

The lifecycle fix introduced in Customer **1.0.4 (5)** / Captain **1.0.5 (6)** clears private
state and navigation on removal, wait for fresh active-role server snapshots and
support same-phone signup without restoring old KYC, approval or saved settings.
See [the lifecycle recovery report](ACCOUNT-LIFECYCLE-RECOVERY-2026-11-03.md).

Only `apps/flutter/customer` and `apps/flutter/captain` are app implementations.
Both build for Android/iOS and share `packages/washkrew_ui` and
`packages/washkrew_firebase` beneath `apps/flutter/`. Browser folders/tooling are
QA previews of this same source; native acceptance does not require a web release.
The private Captain admin and marketing website remain separate current products.

## Build and checks

Android internal builds select arm64 for both Flutter AOT/engine and the release
build-type NDK filter. This also filters plugin libraries; leaving Flutter 3.38's
three default build-type filters would advertise unsupported architectures with
no matching engine. Normal production release/debug/profile filters are unchanged.

Use Flutter **3.38.6 / Dart 3.10.7**. Keep both app lockfiles. Root `pnpm typecheck`
and `pnpm test` run the two apps and both shared packages. Native iPhone builds
need a Mac with Xcode/CocoaPods; read
[the current handoff](AMAN-IOS-HANDOFF-2026-11-02.md) and
[the current Claude prompt](AMAN-CLAUDE-IPHONE-RETEST-2026-11-03.md).
`bash apps/flutter/tool/run-ios.sh --prepare` prepares both workspaces; running it
without that flag builds/installs Release apps on a trusted physical iPhone.

Android internal bundles use `pnpm android:internal` and private local signing
configuration. See [Play setup](PLAY-INTERNAL-2026-11-01.md). WashKrew Customer
and Captain are separate Play apps; never modify TrustKeyper apps or signing.
Default app builds use Firebase; labelled `WHEELIO_DEMO`/browser demo previews
are isolated reference state and do not call live booking controllers.

## Designs

The owner locked the authored design to **af036f0**. Reuse shared components,
Roboto fonts, assets, palette, spacing and phone layout. Approved exceptions are
recorded in AGENTS.md: upload-only Aadhaar, hidden training, Captain coverage
map/radius, direct gateway checkout, wallet entry/top-ups/payment choice and
now the existing delete dialog's second confirmation. Do not recreate screens.
Canonical exports are in `designs/`; `docs/screen-index.csv` is the index.
The identical `Wheelio-designs/` copy was removed. Design QA tooling and its
approved W05 screenshot remain; see [the audit](DESIGN-AUDIT-2026-10-28.md).

## Current functional behavior

- Phone auth uses Firebase native verification on Android/iOS. No custom native
  bot screen and no real-SMS verification bypass. Silent APNs verification needs
  working signed capabilities and Background App Refresh; secure fallback can occur.
- Aadhaar/selfie/payout upload leads to private human admin review. Training,
  quiz and DigiLocker are hidden. Approval alone does not override coverage,
  saved work hours, remaining capacity or Online eligibility.
- A Captain chooses a fixed map centre and 1-10 km radius. Every confirmed home
  inside coverage can qualify without society approval. Entire Customer windows
  must fit a continuous saved work period. Capacity/payment/claim recheck this.
- Eligible Online Captains receive paid offers together; the first valid atomic
  claim wins. Expiry is not evidence that somebody else accepted the booking.
- Live Pay opens Razorpay directly. Wallet balance, captured top-ups, full-wallet
  checkout and shortfall top-ups use authenticated server state. Only verified
  captured payments issue credit. Direct credit cards, EMI and paylater are hidden.
- The guided wash camera advances while uploads proceed, but workflow transitions
  await actual registered evidence. Server-confirmed wash progress restores after
  reopening, including uploaded After photos; it must not restart at selfie.
- New cancellation policy gives full wallet value within five minutes, half at
  least two hours before start after grace, and zero inside two hours after grace.
  Service failures return full wallet value. Historical obligations stay distinct.
- Customer **1.0.3 (4)** and Captain **1.0.4 (5)** use two delete confirmations,
  no extra deletion SMS, a single pending action and retryable errors. Only the
  current role is removed; the server retains existing job/payment/balance guards.

## Evidence and remaining acceptance

The deletion follow-up passed **172 Flutter tests** (Customer 74, Captain 37,
shared Firebase 52, shared UI 9), static analysis and portable iOS checks.
Its backend passed **196 emulator tests**. See
[the deletion report](ACCOUNT-DELETION-2026-11-03.md). Cleanup does not change
runtime UI/functionality. Its source/config/reference checks are recorded in
[the cleanup report](REPOSITORY-CLEANUP-2026-11-03.md).

The previous Play builds remain Customer 1.0.2 (3) / Captain 1.0.3 (4); source
version changes do not automatically update installed apps. Mac builds, signing,
physical camera/GPS/APNs, UPI app switching and end-to-end iPhone acceptance
remain to be observed and recorded. Never label source tests as device acceptance.


## 4 November policy release

See [the current implementation and Mac acceptance guide](POLICY-RELEASE-2026-11-04.md). New bookings use 98/50/0 wallet credit, dated expiring credits, private human-reviewed website deletion requests and scheduled retention. No new service or fake approval/payment was introduced. Native layouts remain preserved; only the existing wallet card gains expiry text. Customer 1.0.4 (9), Captain 1.0.5 (10).

## Customer booking and Captain delivery, 2 December 2026

A live-connected Customer build now requires Firebase confirmation for team test
bookings. A rejected checkout stays on the retry path. A selected photo must
finish uploading before the test booking settles and offers go out.

Opening **Find new jobs** on an online Captain refreshes eligible offers. Home
and the realtime listener use the same one-time or monthly alert. A coverage
change rechecks the current order and Captain in a transaction. A delayed event
preserves a valid offer and an existing claim. For an already-started window,
availability requires an eligible Captain online. Future windows use scheduled
coverage. A Captain at the assigned-job limit for that day is excluded.

On iPhone, choosing **Turn on alerts** before signup now carries through to
the authenticated Captain profile. A failed preference write retries when the
app resumes. Previously granted system permission with no saved app choice
gets the existing opt-in screen again. An explicit opt-out stays off. Opening
an alert while the offer list is still loading opens **Find new jobs**.

To retest on one iPhone or two devices:

1. Use different phone numbers for Customer and Captain, including when both
   apps are installed on the same iPhone. A Captain cannot accept their own
   Customer order. In Captain, enable job alerts, check approval,
   set a work area covering the Customer's parking pin, set working hours covering
   the whole window and go online.
2. Make a server-backed booking in Customer and record the booking
   reference. An unpaid team test needs the Customer's Firebase UID enabled in
   the private test-booking configuration. Use a test without real payment when
   exercising only dispatch.
3. On one iPhone, leave Captain online, switch to Customer to book, then check
   for the Captain notification and switch back to **Find new jobs**. On two
   devices also test with Captain in the foreground. If two
   eligible Captains are available, both should receive the offer. One acceptance
   should assign the wash and withdraw the competing offer.
4. Follow the assigned wash through arrival, before photos, wash start, after
   photos, Customer review and approval. Check the Customer sees photos ready
   before approval, and the Captain sees the resulting earnings status. A team
   test wash carries zero pay.

Firebase emulator tests observe the offer with two authenticated Firestore
listeners and cover simultaneous claims, expiry, the wash lifecycle and settlement.
Phone notification delivery and a live payment require separate device acceptance.

## Captain working days and job alerts, 3 December 2026 (Aman)

- **Working days.** Serving-area setup now has three steps: *Where will you work?* →
  *Which days do you work?* (tick Monday–Sunday, at least one, "Select all") →
  *When do you work?*. The hours screen shows the chosen days ("Mon, Wed · 2 days a week")
  and tapping them goes back to change them. Saved with the area as `workingDays`
  (Monday = 1 … Sunday = 7) through `saveCaptainServiceArea`.
- **Server (needs deploy).** `saveCaptainArea` validates and stores `workingDays`;
  `worksWindow` skips a Captain on a day outside them (availability, capacity, offers and
  claim). No saved days means every day, so existing Captains are unchanged. A change
  re-runs `captainCoverageChanged`. Test: `service.test.mjs` "working days".
- **Full-screen offer anywhere.** With the app open, a new offer now opens the job alert
  from any screen, not only Home or a main tab; it waits (banner only) during camera,
  upload and sign-in steps or while an alert is already up.
- **Deployment verification.** The original 3 December handoff inferred an old
  server from `identifyVehicle` returning 404. Authenticated inspection found a
  mixed deployment, including 18 Functions updated on 2 December. The missing
  callable also needed inclusion in `configure-api-access`. See
  [the verified rollout record](v2/FUNCTIONS-ROLLOUT-2026-12-04.md).

## Captain onboarding without stops, submitted state and approval, 3 December 2026 (Aman)

- **One step after another.** From **Go online** to "documents submitted" the Captain is
  never dropped on Home mid-way. `continueOnboarding` (onboarding.dart) opens the next step
  after the serving area, Aadhaar, selfie and payout, each with a short confirmation toast
  ("Aadhaar saved"…). Two former stops are fixed: sign-up from Go online now carries on by
  itself once the profile loads (`resumeOnboarding`), and Go online without an area opens
  the first-time setup (which continues into KYC) instead of the plain area editor.
- **Submitted.** After "I agree" Home shows "Documents submitted · waiting for approval from
  WashKrew", which fades by itself after 5 s. A `ReviewStatusCard` then stays on Home with
  the 30-minute countdown (then "Taking longer than usual · tap to call us"). Go online no
  longer opens a dialog: it lights the card up again for about 2.5 s.
- **Approved.** In the app: the "Your account is approved" pop-up opens at once on any screen
  with a short celebration chime (`Device.celebrate()`, `washkrew_ui/lib/sounds/celebrate.wav`,
  generated in-house). App closed: the approval push now reads "You’re approved! Welcome to
  WashKrew" / "Congratulations! Open WashKrew Captain and go online…" (server, needs deploy).

## Getting back from GPay / CRED / PhonePe after paying, 3 December 2026 (Aman)

iOS does not let a UPI app switch back to the merchant app (Google: "Currently, iOS does
not support switching back to the merchant app post payment"). Android's Razorpay SDK
returns by itself. On iPhone the way back is one tap on a push that lands on top of the
UPI app, for both outcomes:

- **Success:** "Payment received · booking confirmed / Tap to go back to WashKrew…"
  (13 Nov). On return the Pay screen shows "Confirming payment" and moves on by itself.
- **Failure (new):** the Razorpay `payment.failed` webhook → `paymentFailedNotice` →
  "Payment didn’t go through / Tap to go back to WashKrew and try again." One push per
  failed payment, only while the booking still waits for payment. The booking is unchanged.
- Both pushes carry `returnOnly`: tapping only brings WashKrew forward so the open checkout
  carries on (after a cold start the booking opens as before).
- **Needs:** Functions deploy, and the **`payment.failed`** event ticked on the live
  WashKrew Razorpay webhook (Dashboard → Webhooks), next to `payment.captured`/`order.paid`.

## Captain job selfie: recorded, not checked, 6 December 2026 (Aman)

- **Quick check screen:** "Show your face" without the "Only to check it's you. Takes 2
  seconds." line. The phone no longer rejects a photo for lighting or face size.
- **Server (`identity.mjs` `verifyIdentity`, needs deploy):** no face comparison against
  the onboarding selfie and no human review. The selfie only has to be a real uploaded
  image; it is stored (`identityChecks/{order}` status `recorded`) and the job goes on
  at once. It is kept as documentation until the booking's own retention (90 days after
  the wash) and removed with account deletion. The admin "identity review" queue stays
  for historical cases only.
- **Privacy policy (`apps/website/public/privacy.html`):** the face-check section now says
  job selfies are stored as a record, not compared or reviewed; retention table gains
  "Captain job selfies · 90 days after the wash". Publish the website with the deploy.
