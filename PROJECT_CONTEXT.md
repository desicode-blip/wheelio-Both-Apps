# WashKrew: PROJECT_CONTEXT.md

Shared source of truth for every agent (Claude, Codex/GPT) and person working on this repo.
Read this first, check it against the code and git, and update it after every development task
(Aman's standing rule, 14 Dec 2026). Keep secrets, phone numbers, KYC and exact GPS out of it.

Created 15 Dec 2026 by Claude: the file did not exist in the repo before (checked `dev`,
`staging`, `main` and Aman's local checkout). The longer background pack lives in the project
files (`context/01-PROJECT-CONTEXT.md`, `02-SYSTEM-DESIGN.md`, `03-JOURNEYS.md`) and in
`docs/ADMIN-KT-FOR-GPT-2026-12-14.md`.

## 1. Current state (keep accurate)

- **Business:** doorstep car and bike care, Hyderabad. Pilot at Prestige High Fields in
  **Payroll** mode: one salaried Captain (joins full time 16 Dec 2026), customers added
  offline by admin on monthly packages, admin plans each day.
- **Firebase:** one project, `wheelio-apps` (this is production). Region `asia-south1`.
- **Branches:** `staging` = what is deployed. `dev` is the GitHub default branch.
- **Apps:** Flutter `apps/flutter/customer`, `apps/flutter/captain` (Captain source 1.0.9+14).
- **Admin portal:** `apps/admin/public` (plain ES modules), live at
  https://wheelio-apps.web.app/admin/. Old view frozen at `/admin/classic/`.
- **Backend:** `backend/firebase/functions/src` (Functions v2). Admin callables require a
  reviewer email in `privateConfig/captainReviewers`.
- **Business mode:** `config/operations.operatingModel` = `payroll` (live).

## 2. How admin and the Captain app stay in sync (payroll)

1. **Add Captain** (admin) for a number with no account creates `captains/inv_<hash>` at once
   (`pendingSignIn: true`, approved, payroll features) plus `adminInvites/captain_<phone>`
   with `captainId`. The Captain is on Captains ("Not signed in yet"), Home and the planner.
2. **Add customer** creates `payrollCustomers/{id}`. Jobs are `orders` with
   `operatingModel: 'payroll'`, id `pr_<customer>_<plate>_<yyyymmdd>`, made for today and
   tomorrow by the 5-minute sweep and whenever the planner opens a day.
3. **Plan:** drag/drop or picker calls `assignPayrollJob` (`plannedMinute`); Smart plan sets
   `planSeq`/`plannedMinute` and keeps jobs that already have a time.
4. **First sign-in** in the Captain app (`registerAccount`) moves the temporary Captain
   record, its review history, every job (`captainId`) and leave days to the real uid, then
   deletes the temporary record. The app lists `orders where captainId == uid`, so the jobs
   appear immediately.
5. The **Captain app** orders payroll jobs by planned time, then plan order, and shows the
   planned time (1.0.9). Steps: arrived, 4 before photos, start, 4 after photos, finish;
   WhatsApp before/after photo from the Captain's phone (one tap).
6. **Admin sees progress** on the planner (auto-refresh every 30 s) and Home.
7. Editing a customer updates or cancels their future unstarted jobs. Pausing or closing a
   Captain releases their unstarted jobs to "Not assigned".

## 3. Rules that must not be broken

- Never add Firebase Auth admin calls in functions (the service account has no Auth admin
  role; that caused the 14 Dec 500). Don't widen IAM without Aman.
- Validate on both sides; admin forms use `form-check.mjs` (red fields), location fields use
  `place-field.mjs`.
- Money is in paise on the server.
- Deploy flow: `docs/ADMIN-KT-FOR-GPT-2026-12-14.md` section 7 (deploy worktree on Aman's Mac,
  functions in small batches, never delete functions).

## 4. Known gaps (from the 15 Dec audit, not yet built)

- WhatsApp photos still go from the Captain's own WhatsApp (A13/A14); company WhatsApp
  Business API sender not connected. `whatsappPhotos.<stage>` is set when the link is made,
  not when delivered.
- Late jobs: Smart plan still places jobs that run past the customer's window but names them
  (A07); Aman's rule is "counts if done the same day".
- Billing is calendar-month (A16 partly done: overpay and duplicate UPI ref blocked).
- Per-Captain salary ledger (A17) not built. Three separate databases (A05) not done; one
  Firestore by design for now.
- The planner and payments pages still create jobs/bills when opened (A11).

## 5. Session history (append only)

### 15 Dec 2026, Claude (thread "Fix admin portal and Captain app sync")
- Trigger: Aman's report (admin not syncing with the Captain app, slowness, Customers/Captains
  confusion) and an external audit PDF (22 findings, based on archived exports).
- Verified against code: A03 partly (legacy role fallback kept for old customer profiles),
  A06, A07, A08, A09, A10, A11, A12, A14, A16 confirmed; A02/A04 were about a different
  prototype tree (GPT's admin), not this repo's admin.
- Built (commits `5d242ff`, `d26bf94` on `staging`): admin-added Captains exist and are
  plannable before first sign-in, moved at sign-in; A06, A08, A09, A10, A12, A16 fixes;
  floor/flat reach the Captain; 1 vCPU for admin callables; planner updates in place and
  auto-refreshes; Customers page shows only customer numbers; payroll Captain app shows
  "No jobs planned yet" instead of "Go online".
- Tests: full emulator suite 330/330 PASS in the cloud container, including the new
  `backend/firebase/payroll-sync.test.mjs` golden path.
- Deploy and live device results: see the thread; record here once done.
- Deployed: `2c4d544` live 15 Dec (functions, hosting); Captain app 1.0.9 (14) on Aman's iPhone.

### 15 Dec 2026 (later), Claude (same thread): Customer app launch, pricing grid, planner
- Plan change (Aman, 4:10 PM IST): the Customer app is the primary onboarding. Any number signs
  up, books one-time or monthly, pays in advance as today. Paid app bookings auto-go to a payroll
  Captain (`functions/src/app-dispatch.mjs`; earnings amount 0 when `captainEmployment` is
  payroll), else marketplace offers. Admin Home/planner show app bookings (`source: 'app'`).
  Commit `1e0696e`.
- Pricing (Aman, 4:48 PM IST): keep the app's built-in prices. Admin Pricing is one grid (every
  vehicle × one-time Basic/Premium/Extra + monthly tariff). New vehicle categories go to
  `config/operations.extraVehicleTypes` (with `baseKind`), never `vehicleTypes`, because older
  Customer apps crash on unknown kinds. Orders carry `vehicleBaseKind`. Customer app 1.0.7 (12).
  Commit `2122e92`, live. `monthlyPlans`/`washTiers` stay off until Aman ticks them in Pricing.
- App bookings leave a payroll Captain on leave, pause or "Can't do" (`releaseAppBooking`,
  `order.payrollExcluded`); marketplace Captains keep accepted jobs when paused. Captain 1.0.12
  (17). Commits `92a3a7b`, `630b33c`, live.
- Day planner (Aman, 8:02 PM IST): up to 3 Captain columns (paging, ✕, add), hourly view that
  zooms to 15-minute slots after a dragged job rests 1 s on a column (closes 200 ms after it
  leaves), exact-minute drops, one warning dialog for outside the customer window / Captain not
  covering the place (`coversJob` in payroll.mjs; `coveredBy` per job). Reference: GPT's planner
  (`js/planner-board.js`), which hard-blocks off-window drops and has no collapse; ours warns and
  collapses, as Aman asked. Commit `62d1bb8`.
- Tests: 340/340 PASS (emulator suite).
- WhatsApp photo card + late penalties (Aman, 8:53 PM IST): photo link falls back to the photo's
  Firebase download token (no signBlob on the Functions account); card inline on the job's wash
  screens only. Late penalties LOCKED (`config/operations.latePenalties`, `LATE_PENALTIES_LOCKED`).
  Captain 1.0.13 (18). Commits `cbdaddf`, `5dd265b`. Ajay notes: `docs/AJAY-CHANGES-2026-12-15.md`.

### 16 Dec 2026 (launch day): payroll Captain money, read-only phone, monthly series, month view
- Aman (8:28 AM IST) asked for these changes:
  - the Captain phone number can't be changed in the app ("Call WashKrew")
  - a payroll Captain's job money goes to WashKrew, and the Captain app shows "Job done successfully!" with no rupees or payout UPI, switching instantly with the admin's employment switch
  - a monthly job placed on a Captain fills every wash day for the month
  - the admin can see one Captain's month, with drag and drop
- Server changes:
  - `isPayrollWash` (earnings follow the Captain's current employment)
  - `seriesKey`/`assignSeries` (`assignPayrollJob` `series: true`)
  - admin customers' jobs are made 30 days ahead (`generatePayrollMonth`) with a regular Captain per car
  - app monthly plans pre-plan their visits on the payroll Captain (`dispatch`, `activatePlanVisit`)
  - new callable `getCaptainMonth`
- Admin: "📅 Month" on each planner column.
- Captain app 1.0.14 (19). The Customer app is unchanged.
- Ajay notes: `docs/AJAY-CHANGES-2026-12-16.md`.
- Tests: backend 342/342; admin DOM and browser tests pass.
