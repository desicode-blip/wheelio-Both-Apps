# For Ajay: what went live on 15 Dec 2026

Aman asked for all of this to be built and deployed for the 16 Dec launch, without waiting for review. Please review it now and tell Aman if anything needs changing.

**Code:** `staging` at commit `5dd265b`. Everything since `28a828d` (14 Dec) is listed below.
**Context file:** `PROJECT_CONTEXT.md` (repo root) has the running history.
**Tests:** the backend emulator suite passes 340/340. The Captain app passes 96 tests and the Customer app 130, with `flutter analyze` clean on both.
**Deployed** from Aman's Mac as info@trustkeyper.com: Functions (asia-south1, in small batches, none deleted), `configure-api-access` and Hosting (admin).
**On Aman's iPhone:** Customer 1.0.7 (12). Captain 1.0.13 (18) is built and waiting for the phone to be connected.

## 1. Admin ↔ Captain app sync (from an audit; commits 5d242ff, d26bf94, 221c280, 2c4d544)
- **A Captain added in admin can be planned right away.** They get a temporary record `captains/inv_<hash>` with `pendingSignIn: true`. At their first SMS sign-in, that record and its jobs move to the real uid.
- **The planner** saves minutes (`plannedMinute`, 0 to 1439), updates in place and refreshes itself every 30 seconds.
- **Captains** see the floor and flat for each job.
- **The Customers page** lists customer numbers only.
- **Admin access:** a Google account without admin access goes back to sign-in with a clear message.
- **Updates:** an open admin tab offers a reload when a new version is published.
- **Admin callables** now run on 1 vCPU.

## 2. Customer app bookings go to our payroll Captain first (1e0696e)
- **Aman's plan change:** the Customer app is now the main way customers join. Anyone can sign up and book a one-time wash or a monthly plan, and pays in advance as before. Nobody needs to approve them. The customer sees no difference between payroll and marketplace.
- **`functions/src/app-dispatch.mjs` (new):**
  - `dispatch()` first tries `preparePayrollAssignment`: a payroll Captain who covers the place, is not on leave or paused, and works that window.
  - A payroll Captain can take up to 6 cars in one window.
  - Only if no payroll Captain fits are marketplace Captains offered the job, as before.
- **Fields on an order:**
  - `captainEmployment: 'payroll'`. The earnings record then has `amount: 0` and `payroll: true`, so the company keeps the money. A marketplace Captain is paid as before.
  - `autoAssign: false` is set when admin sends a booking to the marketplace.
  - `capacityCaptainId` records who holds the capacity for that window.
- **`captain-area.mjs` `areaCapacity`:** payroll Captains come first and don't need to be Online.
- **Linking:** a payroll customer is linked to their app account by phone number (`payroll-app.mjs`: `appUid`, `appCustomerId`).
- **Admin:**
  - Home and the Day planner show app bookings with `source: 'app'` and the amount paid.
  - Dropping a job back on the list sends it to marketplace Captains.
  - App and offline customers are listed together.

## 3. Pricing grid and new vehicle categories (2122e92)
- **Prices:** Aman confirmed the prices already in the app.
  - Monthly is `199 + 106×days + 72×days×tier` for cars and `99 + 66×days + 40×days×tier` for bikes.
  - One-time Premium and Extra Premium are ₹392 and ₹492 for cars, ₹199 and ₹249 for bikes.
- **`getVehiclePricing`** now returns `grid`.
- **`updateVehiclePricing` with `vehicles[]`** saves the whole grid in one go (`savePriceGrid`):
  - it writes `washPrices[kind]`, `monthlyPlanPricing[kind]`, and the `monthlyPlans` and `washTiers` switches
  - it records each save in a `pricingReviews` audit document
  - it refuses to remove a vehicle category
- **New vehicle categories go to `config/operations.extraVehicleTypes`, each with a `baseKind`.** They never go in `vehicleTypes`, because older Customer apps call `VehicleKind.values.byName()` and would crash on an unknown kind. Orders carry `vehicleBaseKind`. The helper `vehicle-types.mjs` `allVehicleTypes()` is used by service, coupons and area pricing.
- **Customer app 1.0.7 (12):** `VehicleType` has an `id` (the config key). It merges both lists and sends `vehicleKind = id`.
- **Captain app:** jobs for a bike-like category are treated as bikes.
- **Still open:** `monthlyPlans` and `washTiers` stay off until Aman ticks them in Pricing.

## 4. Leave, pause and "Can't do" for app bookings (92a3a7b, 630b33c)
- **`releaseAppBooking`** (app-dispatch.mjs) puts a paid app booking back to `searching`. The Captain is added to `order.payrollExcluded`, so they aren't picked for it again, and the booking is dispatched again.
- **It is called by** `setPayrollLeave`, pause or deactivate (`captain-access.mjs`), and `payrollCantDo`, which also sends an admin alert.
- **It only applies to payroll Captains.** A paused marketplace Captain keeps the jobs they accepted.
- **Captain app 1.0.12:** "Can't do this job" also shows on app bookings.

## 5. Day planner (62d1bb8, 1e8bbe4, 80a9609)
- **Columns:** up to 3 Captains side by side. Previous and Next Captains page through them, ✕ closes a column (view only), and "+ Show another Captain" adds one.
- **Scroll and zoom:**
  - each column scrolls on its own
  - the default view is hourly
  - holding a dragged job on a column for 1 second opens 15-minute slots, with the time under the pointer staying in place
  - the slots close again 200 ms after the job leaves
  - "15-minute view" keeps a column zoomed
- **Warnings (Aman wants a warning, not a block):** one dialog, with Cancel as the default, when:
  - the time is outside the customer's window
  - the Captain does not cover the place: `coversJob` in payroll.mjs, sent per job as `coveredBy`
- **Where the warning applies:** dragging a job, dragging a whole group, "Give to" and the "Assign to" menu.
- **Browser test:** `backend/firebase/admin-planner-zoom.browser-test.mjs` (Playwright, run by hand).

## 6. WhatsApp photo link, and late penalties locked (cbdaddf, 5dd265b)
- **`payrollPhotoLink` failed** because the Functions account has no `signBlob` permission. The Token Creator step from 9 Dec is still not done.
  - `evidence.signedUrl` in index.mjs now tries a v4 signed URL (at most 7 days).
  - If that fails, it falls back to the photo's existing Firebase download-token URL, which never expires.
  - The account can't set new tokens, so a photo without one still fails.
- **The WhatsApp card** no longer floats over every screen. It sits inside that job's Washing screen (before photo) and its Uploading and Done screens (after photo), and shows any error on the card. It is only for customers added in admin; app customers see their photos in the app.
- **Late penalties are LOCKED, not removed** (Aman). The server never reduced pay for lateness.
  - The Captain app hides all late-fee and penalty wording unless `config/operations.latePenalties == true`.
  - `payroll.mjs` has `LATE_PENALTIES_LOCKED = true`.
  - **To unlock:** set both, and fill in the `[NO-SHOW PENALTY]` placeholder first.
- **Captain 1.0.13 (18).**

## Still to do / decisions for you
1. **Token Creator:** grant *Service Account Token Creator* to `763324255731-compute@developer.gserviceaccount.com` on itself, so photo links can expire, or accept non-expiring token links.
2. **Monthly and Premium packages:** they go live when Aman ticks them in admin Pricing.
3. **Late app bookings:** a paid app booking whose Captain hasn't arrived by the end of the day (IST) is still cancelled and refunded by `checkBookingDeadline`. Admin-created payroll jobs move to the next day instead.
4. **Older `captains/*.features.latePenalties`** values are stale but unused.

**Rollback:** redeploy `28a828d` for functions and hosting. Older app builds keep working.
