# OP-PAYROLL — Payroll Captain mode

## 7 Dec 2026 — Phase 1: switch, customers, payments, planner, missed jobs

- **Why (Aman):** WashKrew starts at Prestige High Fields with one salaried Captain to control
  quality. Customers are onboarded offline and will not use the app at first. Later the same
  app must still run as the open marketplace, so the two models are a switch, not a fork.
- **Status:** built and tested on branch `v2/op-payroll-mode`. Needs Ajay's review, then a
  Functions + Firestore indexes + Hosting deploy. Nothing changes for anyone until admin flips
  the switch and marks a Captain as payroll.

### The two switches

| Switch | Where | Who sets it | What it changes |
|---|---|---|---|
| Operating model: Payroll / Marketplace | `config/operations.operatingModel` (+ `features`) | Admin portal, needs a change note, recorded in `operatingModelChanges` | Turns on admin customers, monthly UPI bills, day planner and the missed-job sweep |
| Captain employment: payroll / marketplace | `captains/{uid}.employment` (+ `features`) | Admin portal, Settings and Captains | What that Captain's app shows (below). Payroll Captains never count as open-market capacity or get offers |

Jobs keep the model they were created under; switching back does not touch existing jobs.

### What a payroll Captain's app does differently

| Feature | Regular Captain | Payroll Captain |
|---|---|---|
| Job offer alerts | Yes | No. Jobs come from the admin's planner |
| Money tab | Rupees per wash | **My work**: done today and this month, "salary is paid by the team" |
| Late and cancel penalties | Yes | No (`captainPayPaise` is 0 on payroll jobs) |
| Can't do this job | — | On Go to vehicle, before arriving. Picks a reason; server reassigns |
| WhatsApp photos | — | Green card after the before photos and after the after photos: **Open WhatsApp** opens the customer's chat with a message and a link to the **first** photo of that set. The Captain taps Send |

The wash flow itself (selfie, 4 before photos, washing, 4 after photos, finish) is unchanged.
Customers without the app never approve; the existing end-of-day auto-approval closes the job.

### Admin portal (new "Operating model" card, under Captain reviews)

1. **Switch** between Payroll and Marketplace, with a list of what changes and a note.
2. **Day planner:** pick a date. Left: jobs to plan. Right: one column per payroll Captain with
   hours 5 AM to the workday end. Drag a job onto an hour to assign, drag back to unassign. Each
   card also has an "Assign to" picker (phones, keyboard). "On leave" reassigns that Captain's
   jobs. Colours: grey not assigned, blue assigned, amber late, purple started, green done, red missed.
3. **Customers:** add/edit name, WhatsApp number (one customer per number), society, tower,
   flat, vehicles, wash days, time window, wash type, monthly package (₹, paid in advance),
   start date, status (active / paused / stopped), notes for the Captain.
4. **Payments due:** pick a month. One bill per active customer is created the first time the
   month is opened. Each row: amount, paid, earlier months still due, status, last reminder.
   **WhatsApp** opens WhatsApp with the reminder (template from Settings, with a `upi://pay`
   link carrying the exact amount). **Mark paid** records amount, date and UPI reference (a
   reference can't be recorded twice). No money moves through WashKrew systems.
5. **Alerts:** late, Captain can't do, reassigned, moved to next day. Unread count on the tab.
6. **Settings and Captains:** company UPI ID, payee name, billing day, reminder text, workday
   end (default 11 PM), alert emails and WhatsApp numbers; make a Captain payroll or marketplace.

### Rules the server follows (`backend/firebase/functions/src/payroll.mjs`)

- **Jobs for a day** are made from active customers' plans: one job per vehicle per wash day,
  fixed id `pr_{customer}_{plate}_{yyyymmdd}`, so making them twice never duplicates. The sweep
  makes today's and tomorrow's jobs; opening the planner on a future date makes that day's.
- **Statuses:** `planned` (no Captain) → `onTheWay` (assigned, same as marketplace) → the normal
  wash statuses. `missed` = not finished by the workday end.
- **Done the same day counts** (Aman). The time window is a target: when it passes without
  "Arrived", admin gets one *late* alert. The Captain still sees the app's usual warnings.
- **Missed:** at the workday end (default 23:00 IST; can be set per society with
  `societies[].workdayEndHour` or per job with `workdayEndHour`), an unstarted job becomes
  `missed` and a copy is planned for the next day (`carriedFrom` / `carriedTo`), unassigned so
  admin places it. A job already *washing* is never moved.
- **Can't do / leave:** same day, the job goes to the payroll Captain with the fewest jobs that
  day who is not on leave. If nobody is free it moves to the next day. Admin is alerted each time.
- **Existing booking deadline** (`checkBookingDeadline`) now skips payroll jobs, so they are
  never cancelled or refunded as no-shows.
- **Alerts:** `payrollAlerts` (portal). Copies are queued in `mail` (format of the Firebase
  *Trigger Email* extension) and `whatsappOutbox` (status `pending`).

### Backend needed (Ajay)

1. Review `payroll.mjs`, the small hooks in `service.mjs` / `index.mjs`, and the tests.
2. Deploy Functions (16 new callables, see `index.mjs`), the 4 new Firestore indexes, and Hosting
   (admin portal). New collections are server-only; no rule changes are needed.
3. **Photo links:** `payrollPhotoLink` signs a 30-day read URL for one photo. The Functions
   service account needs *Service Account Token Creator* on itself for `getSignedUrl`.
4. **Alert email:** install the Firebase *Trigger Email* extension on the `mail` collection, or
   tell me the mail service to use instead.
5. **Alert WhatsApp and automatic customer photos (later):** needs a WhatsApp Business (Cloud
   API) sender. Then a small function sends `whatsappOutbox` and the before/after photos
   without the Captain tapping Send (Aman: "Captain's phone now, company later").
6. Set `privateConfig/payroll` through the portal's Settings, not by hand.
7. **Turn on the lenient Captain steps** once this backend is live: run
   `node backend/firebase/operations.cjs configure-lenient-captain-steps` (sets
   `config/operations.lenientCaptainSteps = true`). Captain app 1.0.8 (13), already on staging,
   keeps the selfie and strict photo checks until this flag is set.

### How to test

1. Portal → Operating model → Switch to Payroll (note: "Prestige High Fields pilot").
2. Settings and Captains → company UPI ID; make the test Captain payroll. Check the Captain app:
   Money shows My work; no job alerts ring.
3. Customers → add one with today as a wash day. Day planner → today shows the job; drag it
   onto the Captain. The Captain app shows it in today's plan.
4. Captain: Go to vehicle → (try Can't do on a second job) → arrive → before photos → a green
   card offers Open WhatsApp; it opens the customer's chat with the message. Finish → after card.
5. Payments due → this month → WhatsApp opens with the reminder → Mark paid.
6. Leave a job unstarted past its window: a late alert appears. After 11 PM it is missed and on
   tomorrow's planner.

Automated: `payroll.test.mjs` (8, emulator), `admin-payroll-dom.test.mjs` (4),
`captain/test/payroll_mode_test.dart` (3). Full runs on 7 Dec: backend 285/285, Captain 96/96,
`flutter analyze` clean.

### Files

- Server: `backend/firebase/functions/src/payroll.mjs` (new), `service.mjs`, `index.mjs`,
  `firestore.indexes.json`.
- Admin: `apps/admin/public/payroll-admin.mjs` (new), `admin.mjs`, `index.html`, `styles.css`, `build.mjs`.
- Captain: `captain/lib/features/payroll_mode.dart` (new), `data/store.dart`, `screens/home.dart`,
  `main.dart`; shared `washkrew_ui` `Device.openWhatsApp`.

### Next (phase 2 and 3)

Skipped visits credited on next month's bill, customer pause dates, Captain check-in/out,
Captain scorecard, per-society operating model, customer app linking by phone number,
WhatsApp Business API sending, UPI AutoPay mandates.

## 8 Dec 2026 — Lenient Captain steps (all Captains)

- **Why (Aman):** launch fast with the least effort for Captains; the Captain just completes the job.
- **No selfie check.** The wash goes Arrived → (owner note) → before photos. The server no longer
  needs `identityStatus: verified` to start. A selfie, if one is taken, is still kept as a record.
- **Owner note:** Continue works without listening to the end, and the server no longer needs
  `noteHeard` before starting.
- **Photos:** a dark or unclear photo is kept with a gentle tip instead of being refused. The server
  saves `evidence.<side>.photoIssue` (`tooDark`, `tooSmall`, `obscured`, or `notChecked` when the
  checker is down) for the team instead of rejecting it. Only an unreadable file is refused.
- **Language:** the Telugu / Hindi / English choice on the first screen (and in Me) is now kept on
  the phone, so the app opens in that language every time.
- **Files:** `service.mjs` (progress, evidenceUploaded), `service.test.mjs` (3 tests updated to the
  new rules), Captain `job_resume.dart`, `wash.dart`, `welcome.dart`, `store.dart`, `main.dart`.
- **Tests (8 Dec):** backend 285/285, Captain 96/96, `flutter analyze` clean.
