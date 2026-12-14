# WashKrew admin portal: knowledge transfer for GPT / Codex (14 Dec 2026)

_Written by Claude for whoever works on the WashKrew admin next (ChatGPT, Codex or another Claude). It covers what the admin and its backend are today, what changed on 14 Dec 2026, the data model, how to deploy, and the conventions to keep. Read this before changing anything under `apps/admin` or `backend/firebase`._

Repository: `github.com/desicode-blip/wheelio-Both-Apps`, branch `staging` (code commit `546c414` and this document). Production Firebase project: `wheelio-apps`, region `asia-south1`. Live admin: https://wheelio-apps.web.app/admin/

## 1. Ground rules (from the owner, Aman)

- Customer and Captain apps are Flutter (`apps/flutter/customer`, `apps/flutter/captain`). Their layouts, assets, type and palette are approved: do not redesign them. The admin should **copy the apps' look and words** where the same thing appears (location search, vehicle types, parking floor, etc.).
- Keep secrets, KYC, phone numbers, tokens and exact GPS out of Git and shared reports.
- Never disable real SMS verification. Do not change IAM, security settings or keys without Aman's explicit approval in his own words.
- Aman does genuine document approval, real wash evidence and payment authorisation himself.
- Requested admin changes may be deployed to `wheelio-apps` without asking again (Aman's standing rule), using the flow in section 7.
- Record honest results: PASS / FAIL / NOT RUN. Never claim a device or emulator pass you did not see.

## 2. Admin architecture

Plain browser ES modules, no framework and no bundler. Firebase JS SDK 12.19 is imported from `https://www.gstatic.com/firebasejs/12.19.0/…`. `apps/admin/build.mjs` copies `apps/admin/public` into `build/firebase-hosting/admin` and writes the Firebase web config (no secrets, no reviewer list). Hosting sends `Cache-Control: no-cache` for `/admin/**`, so plain unversioned imports revalidate on every load.

| File | Role |
|---|---|
| `index.html` | Shell: sign-in panel, left nav, pages (`[data-page=…]`), red `#message` banner, toast |
| `admin.mjs` | Entry. Google sign-in, reviewer check, hash router (`#/home`, `#/customers`, `#/captains`, `#/payroll`, `#/pricing`, …), `call(name, data)` wrapper for callables, `FRESH` set of callables that need a Google sign-in less than 25 min old (re-auth popup), Storage `upload(path, blob)`, wires every portal below |
| `home-admin.mjs` | Home: business-mode switch, KPIs, today's jobs with filters, alerts (`alertItems`), quick actions |
| `people-admin.mjs` | Add Captain and Marketplace Add customer pop-ups. `captainRequest(values)` builds and checks the request; `DOCUMENTS`; `toJpeg(file)` |
| `payroll-admin.mjs` | Payroll & planner: day planner (drag/drop, Smart plan), customers, bills and WhatsApp reminders, alerts, settings. Payroll Add/Edit customer pop-up (`customerForm`), `packageOptions`, `VEHICLE_KINDS`, `FLOORS`, `STATUS_NAMES`/`statusClass` |
| `customers-admin.mjs` | Customers list and drawer (app customers and payroll customers), status pills (`STATUS_TONE`, `CUSTOMER_STATUS`) |
| `captains-admin.mjs` | Captains list, application review, pause/resume, employment |
| `area-pricing-admin.mjs` | Pricing rules by state / city / locality |
| `place-field.mjs` | **The one location box used everywhere** (see 4.3) |
| `form-check.mjs` | Required stars and red inline errors (see 4.4) |
| `modal.mjs` | `openModal({title, sub, body, wide, onClose})`, `closeModal()`, `modalOpen()` |
| `review-form.mjs` | Captain application review form |
| `styles.css` | All styles. Status colours: `.status.s-good / s-wait / s-bad / s-info / s-off` |

Business mode lives in `config/operations.operatingModel` (`marketplace` or `payroll`). The nav and Home change with it. Today production runs **payroll** with `coveragePolicy: captainAreaV1`.

## 3. Backend

Firebase Functions v2, Node 24, codebase name `wheelio`, source `backend/firebase/functions/src`. `index.mjs` exports every function. Most are `callable('methodName')`, which calls `WashKrewService#methodName(auth, data)` in `service.mjs` and maps known errors (`ServiceError` and friends) to `HttpsError`. Admin callables check `requireCaptainReviewer(service, auth, {fresh: true})`: a Google-signed-in, verified email listed in Firestore `privateConfig/captainReviewers.emails`.

Callables the admin uses most (exported names): `getAdminHome`, `createAdminCustomer`, `createAdminCaptain`, `setOperatingModel`, `getPayrollOverview`, `savePayrollSettings`, `savePayrollCustomer`, `listPayrollCustomers`, `getPayrollDay`, `assignPayrollJob`, `smartPlanPayrollDay`, `listPayrollBills`, `recordPayrollPayment`, `listPayrollAlerts`, `getAreaPricing`, `saveAreaPricing`, `listAdminCustomers`, `getAdminCustomer`, `listCaptainApplications`, `getCaptainApplication`, `reviewCaptainApplication`, `listCaptainDirectory`, `setCaptainAccess`, `setCaptainEmployment`, `searchPlaceSuggestions`, `selectPlaceSuggestion`. Apps call `registerAccount` (method `register`) after every SMS sign-in.

Important server modules: `admin-people.mjs` (Home, Add customer, Add Captain, invites), `payroll.mjs`, `area-pricing.mjs`, `monthly-plan.mjs` (monthly plan tariff `DEFAULT_PRICING`, `planTariff(config)`), `captain-review.mjs`, `retention.mjs`, `deletion-requests.mjs`.

### Why there are invites (the 14 Dec 500 error)

The functions run as the default compute service account. In production it has only Firestore user, Eventarc receiver, log writer, run invoker, a few custom WashKrew roles, and read-only Storage. **It has no Firebase Auth admin rights.** The first Add Captain called `getAuth().getUserByPhoneNumber / createUser`, which failed with `auth/insufficient-permission`, so the button returned a 500.

We did **not** widen IAM. Instead:

- `createAdminCustomer` / `createAdminCaptain` look for an existing profile in Firestore: `users` where `phone == +91XXXXXXXXXX`.
- If one exists, the role is added at once (Captain record written immediately).
- If none exists, they write `adminInvites/{role}_{+91phone}`. When that person signs in to the app with an SMS code, `register()` reads the invite in the same transaction, applies it (`applyInvite`) and deletes it. The name the admin typed is used.

Consequence to remember: an invited Captain is **not** in the Captains list or planner until their first sign-in. Home shows an info alert with the count (`counts.invitedCaptains`, `counts.invitedCustomers`).

## 4. What changed on 14 Dec 2026

### 4.1 Add Captain (`people-admin.mjs`, `admin-people.mjs`)

- Areas: any number of chips (limit 50 on the server). A chip is a WashKrew society ("WashKrew"), a Google place ("On map") or typed text ("Typed"). Suggestions also include **places used before** (`getAdminHome.places`: active `coverageLocations` plus earlier Captains' `adminArea.places` and `serviceArea.label`).
- Request: `{name, phone, employment, societyIds[], areas:[{label, latitude?, longitude?, city?}], radiusKm, payout:{method:'upi', upi} | {method:'bank', accountNumber, ifsc}, identityChecked:true, documents:[kinds]}`. Legacy `areaLabel`/`areaPlace` still accepted.
- Map centre: the first area with coordinates, else a mapped society. Radius applies to marketplace; payroll Captains confirm their map area in the app.
- Optional ID photos: Aadhaar, PAN, selfie, bank proof. Flow: `createAdminCaptain({prepare:true, phone})` returns `{kycKey}` → browser uploads JPEGs to Storage `kyc/{kycKey}/{kind}.jpg` → `createAdminCaptain({...documents:['aadhaar',…]})`, and the server checks each file exists and is an image. `kycKey` is the uid when the person already has a profile, else `inv_` + 24 hex of sha256(`washkrew-invite:` + phone). The Captain record keeps `kycKey` and `adminDocuments`. Review (`getCaptainApplication`, `captainApplicationPhoto`), retention and account deletion all read/purge `kyc/{kycKey}/` too.
- Storage rule: reviewers may create files in `kyc/{key}/(aadhaar|pan|selfie|bank).jpg` only while `captains/{key}` does not exist. The Captain's own rule is unchanged.
- Record: `approved:true`, `kycStatus:'approved'`, `online:false`, `features` per employment, `payout`, `adminArea {label, radiusKm, societyIds, places}`, `addedByAdmin {by, at}`, an `applicationReviews` entry and a welcome notification. An `adminAdditions` audit doc is written either way.

### 4.2 Payroll Add customer (`payroll-admin.mjs` `customerForm`, server `payroll.mjs`)

- Opens as a **pop-up** from Home, the top bar and the payroll page. No jump to Payroll & planner.
- Fields, matching the Customer app: name*, WhatsApp*, society or building* (location box), tower, flat; per vehicle: number*, type* (Hatchback, Sedan, SUV, Bike, **Scooter**, **Others** + text box), make and model, **parking floor** (B3, B2, B1, Ground, Open, or Other + text), slot number; wash days, from/to hours, wash kind; **package picker**; monthly price* (editable); start date*; status (colour-coded); notes for the Captain.
- Package picker (`packageOptions`): "Payroll price" from Pricing rules, then Basic / Premium / Extra premium × outside, plus × outside + inside when there is a car, priced from the app's monthly plan tariff (`getAreaPricing.planTariff`, defaults in `monthly-plan.mjs`) for the chosen days per week; then "Custom price". Picking fills the price box and wash kind; the price stays editable.
- Saved fields added on the server: `vehicles[].floor`, `area`, `city`, `pincode`, `location {latitude, longitude}`, `packageName`.
- Bug fixed: a society picked as "My Home Avatar" was saved as "Prestige High Fields". The old form pre-selected the first society internally and never saw the box change when the browser filled it. Now nothing is pre-selected and the save uses **what is in the box**; a typed name is sent with no society id.

### 4.3 One location box everywhere (`place-field.mjs`)

Copies the Customer app search screen: label "Society or building", placeholder "Search society or building", search icon, rows with an icon box, bold match, WashKrew societies first, "Used before" places, Google results under a "Google Maps" label, and a last row "Can't find it? Use "…" as typed". Starts after 3 letters; Enter accepts typed text and never submits the form. A **city** select (default **Hyderabad**, plus "Other city…") is appended to the Google query (`cityQuery`). Pricing uses it with `city: null` because it has its own State/City/Locality levels.

`placeField({call, label, placeholder, hint, societies, saved, city, required, onPick, onType})` returns `{el, input, value (get/set), picked, city, clear()}`. Picks: `{kind:'society'|'place'|'typed', name, area, city, pincode, latitude, longitude, societyId?, saved?}`.

### 4.4 Required fields and red errors (`form-check.mjs`)

`star(labelEl)` adds a red `*`. `checkForm(root, [{el, ok, message}])` marks **every** failing field red with the message under it, scrolls to and focuses the first, and returns false. Marks clear as soon as the field changes. `markServerError(root, message, {'word|word': el})` puts a server error on the matching field. Used by Add Captain, both Add customer forms and the Pricing editor. Keep using these for any new admin form: no toast-only validation.

### 4.5 Other fixes

- The red banner (`#message`) clears after any successful action (it used to keep "Check the name. [400]" after the customer was saved).
- The payroll page badge now reads "Business mode: Payroll" / "Business mode: Marketplace" (it said "Payroll Captains", which looked like the customer had been added as a Captain). The Customers KPI is "Captains on payroll".
- Customer statuses are coloured in lists, the drawer and the status select: green active, amber paused/pending, red stopped/cancelled, grey others.

## 5. Data model (admin-relevant)

| Path | Notes |
|---|---|
| `config/operations` | `operatingModel`, `coveragePolicy`, `societies[] {id, name, area, active, googlePlaceId?, latitude?, longitude?}`, `vehicleTypes[] {kind, name, basePaise}`, optional `monthlyPlanPricing` (else defaults) |
| `privateConfig/captainReviewers` | `emails[]` allowed into the admin |
| `users/{uid}` | `phone`, `roles[]`, `customerName`, `captainName`, `deletedRoles`, `deletingRole`, `savedPlaces[]` |
| `captains/{uid}` | `approved`, `kycStatus`, `employment` (`marketplace`/`payroll`), `features`, `payout`, `societyIds`, `serviceArea {center, radiusKm, label}`, `adminArea`, `adminDocuments`, `kycKey`, `addedByAdmin`, `online`, `pausedAt`; sub `applicationReviews` |
| `adminInvites/{role}_{+91phone}` | **new.** `{role, phone, name, captain?: record, reviewer, createdAt}`; deleted when used |
| `adminAdditions/{id}` | audit of who added whom |
| `payrollCustomers/{id}` | `name, phone, societyId, societyName, area, city, pincode, location, tower, flat, vehicles[] {plate, vehicleKind, name, floor, parking}, days, startHour, endHour, washKind, packageName, monthlyPricePaise, startDate, status, notes` |
| `payrollBills`, `payrollAlerts`, `orders` | billing, alerts, jobs (`day`, `status`, `captainId`, `startHour`, `operatingModel`) |
| `coverageLocations` | Captain map areas (used for "used before" suggestions) |
| Storage `kyc/{uid or inv_key}/{aadhaar,pan,selfie,bank}.jpg` | ID photos; private, served only through `captainApplicationPhoto` |

Money is in **paise** everywhere on the server; the admin shows rupees.

## 6. Tests

From `backend/firebase`: `node --test <file>.test.mjs`. jsdom-based admin tests: `admin-home-dom`, `admin-payroll-dom`, `admin-reports-dom`, `admin-form`, `admin-build`; service-level with a fake Firestore: `admin-people`, `admin-captains-pricing`, `account-access`, etc. On 14 Dec every suite that does not need emulators passed. Suites that say "Run only through Firebase emulators" (`service`, `payroll`, `rules`, `area-pricing`, `monthly-plan`, …) need Java + `firebase emulators:exec`; Java is not installed on Aman's Mac, so they were **NOT RUN** there.

## 7. Deploy flow

Deploy only from the worktree `~/Documents/washkrew-deploy-2026-12-09` (not `~/Documents/Wheelio`). Firebase CLI: `~/.npm/_npx/7750544ccf494d8b/node_modules/.bin/firebase`, always `--project wheelio-apps --account info@trustkeyper.com`.

1. Functions, only the changed ones, a few at a time, from the repo root: `firebase deploy --only functions:wheelio:createAdminCaptain,functions:wheelio:getAdminHome …`. Never answer Yes to deleting functions.
2. A **new** callable needs its invoker set afterwards: from `backend/firebase`, `NODE_PATH=~/.npm/_npx/7750544ccf494d8b/node_modules node operations.info-account.local.cjs configure-api-access` (that file is local only: never commit it).
3. Storage / Firestore rules: `firebase deploy --only storage` (or `firestore:rules`).
4. Admin: `node apps/admin/build.mjs firebase.local.json build/firebase-hosting/admin`, then `firebase deploy --only hosting`.
5. Check: anonymous calls to admin callables must return `UNAUTHENTICATED`; open the admin and try the change.
6. Commit on a local branch and push with `git push both-apps HEAD:staging` (remote `both-apps`, not `origin`).

Deployed on 14 Dec: `createAdminCaptain`, `createAdminCustomer`, `getAdminHome`, `registerAccount`, `savePayrollCustomer`, `getAreaPricing`, `getCaptainApplication`, `captainApplicationPhoto`, `deleteOwnAccount`, `reviewDeletionRequest`, `maintainDataRetention`, Storage rules, admin hosting.

## 8. Conventions

- Small dated comments at the change: `// 14 Dec 2026 (Aman): …`.
- Plain, friendly UI words that match the apps. Server error messages are shown to the admin, so write them as instructions ("Enter a 10-digit mobile number starting with 6, 7, 8 or 9.").
- Validate on both sides: the browser marks fields red first; the server re-checks everything.
- Every admin write: `requireCaptainReviewer(…, {fresh:true})`, add the callable to `FRESH` in `admin.mjs`, write an audit doc.
- Do not add Firebase Auth admin calls in functions (no permission; see section 3). Do not widen IAM without Aman.
- New location inputs use `placeField`. New forms use `openModal` + `star` + `checkForm`.
- Keep phone numbers, KYC images, tokens and exact coordinates out of logs, Git and reports.

## 9. Known gaps / next steps

- Invited people appear in lists only after their first sign-in. Showing pending invites in Captains/Customers (with cancel) would be a sensible follow-up.
- The "Check the name. [400]" message Aman saw could not be reproduced with the name in his screenshot; it most likely came from the same stale, browser-filled form state as the society bug. Both forms now check before sending and mark the exact field if the server still refuses.
- Payroll settings and a few older drawers still use toast-only validation.
- Emulator suites need Java on a machine before the next large backend change.
