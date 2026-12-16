# For Ajay: launch-day changes, 16 Dec 2026

Aman asked for these on 16 Dec at 8:28 AM IST, for launch. Everything was built and tested here.
Admin and functions go live from the Mac through the usual deploy. The Captain app is 1.0.14 (19).
The Customer app has no change, and 1.0.7 (12) stays current.

## 1. Captain app: phone number is read-only
- **Change:** Me → Phone number now shows the number with a **Call WashKrew** button (`Support.call()`). The in-app change (code to the new number) is gone from the Captain app. `WChangePhoneScreen` in `apps/flutter/captain/lib/screens/account.dart` is now a read-only screen.
- **Why:** Aman: the account is made with that number, so a Captain who wants to change it calls the team.
- **Unchanged:** the Customer app's own number change, and `syncVerifiedPhone` on the server. The edit-number link on the sign-in code screen still works for fixing a typo.

## 2. Payroll Captains: the money goes to the company, and the app follows the switch at once
- **Earnings:** `isPayrollWash(order, captain)` in `payroll.mjs` is true when:
  - the Captain is payroll *now*, or
  - the job is a payroll job (`captainEmployment` or `operatingModel` is `payroll`).
- **Where it is used:**
  - `progress('finish')` reads the Captain record inside its transaction
  - `approve()` reads it as well
  - the earning for a payroll wash is `amount: 0, payroll: true, paidTo: 'company'`
  - so a job finished after the admin switches a Captain to payroll pays the Captain nothing
- **Where the money goes:** the customer's money stays with WashKrew:
  - app bookings already pay the WashKrew merchant
  - admin customers pay the company UPI from Payroll settings
- **`setCaptainEmployment`:** it also updates `captainEmployment` on that Captain's open app jobs (`onTheWay`, `washing`). The admin and the Captain app then show the right model for jobs already taken.
- **Captain app** (reads `captains/{uid}` live, so the admin switch applies at once):
  - the job-done screen says "Job done successfully!" with no money
  - Home's "Today" shows jobs done instead of rupees
  - job cards hide the rupee amount
  - Me hides Payout UPI
  - Money is already the "My work" tab
- **Test:** `app-dispatch.test.mjs`, "a job finished after the admin switches the Captain to payroll pays nothing".

## 3. Monthly jobs fill the Captain's month
- **Series:** a monthly job is one visit of a series:
  - for an admin customer's car: `payrollCustomerId` + plate
  - for a Customer app monthly plan: `planId`, with `planVisits` > 1
  - `seriesKey(o)` in `payroll.mjs`
- **`assignPayrollJob` with `series: true`:**
  - moves every later, unstarted visit in the next 31 days to the same Captain and minute
  - returns `{series, skipped}`; leave days are skipped
  - admin sends `series: true` for monthly jobs, unless "Only this day" is ticked in the job's details
- **Admin customers:**
  - jobs are now made 30 days ahead: `generatePayrollMonth`, once a day from the sweep, tracked by `privateConfig/payroll.generatedThrough`
  - saving a customer creates their month at once
  - the series sets `payrollCustomers/{id}.regular[plate] = {captainId, minute}` and `regularCaptains`
  - new days are created already planned on that Captain (`generateCustomerDay`), unless the Captain is on leave or can't work
- **Customer app monthly plans:**
  - when visit 1 is auto-assigned to a payroll Captain, `dispatch` puts the plan's later visits on the same Captain
  - those visits stay `scheduled`, with `captainId` set
  - `activatePlanVisit` opens a planned visit straight on that Captain (`onTheWay`, no capacity or offers)
  - if that Captain is on leave or paused, it tries another payroll Captain, then marketplace offers as before
- **Admin assigning scheduled visits:** `assignAppBooking` can now plan a `scheduled` visit ahead. It keeps the `scheduled` status.
- **First sign-in:** the move from the temporary id to the real id (`readInviteLink`/`applyInvite` in `admin-people.mjs`) also moves `regular`/`regularCaptains`.
- **Captain app:** the planned visits appear under "Coming up" (orders where `captainId == uid`).
- **Test:** `payroll-month.test.mjs`.

## 4. Admin: one Captain's month
- **Opening it:** "📅 Month" on a Captain's column on the Day planner.
- **The calendar:**
  - a Mon–Sun calendar with that Captain's jobs per day, from the new callable `getCaptainMonth({captainId, month})`
  - the callable is listed in `runtime-policy.mjs` and `operations.cjs`
  - leave days are amber, and monthly jobs are gold ↻
- **Placing a customer:** drag a customer from the list onto their day. A monthly one fills all their wash days, and those days light up green while you drag. A drop on the wrong day is refused with a message.
- **Taking a day off:** drag a job back to the list to take just that day off.
- **Changing a job:** click a job to open details with Captain, time and "Only this day".
- **Day view:** click a date to open that day's view.
- **Refresh:** every 30 seconds, as before.
- **Test:** `admin-planner-zoom.browser-test.mjs`, the month test with real mouse drags.

## 5. Fixes made on the Mac while reviewing, before deploy
- **Pay is settled when the wash is finished:** `approve()` keeps what `progress('finish')` recorded on the earning. Switching a Captain between payroll and marketplace while a wash waits for approval no longer removes or adds pay.
- **Month of jobs and the 5-minute checks:** jobs now exist 30 days ahead, so queries with a fixed limit could fill with future jobs and miss today's. These now read only nearby days (`daysAround` in `payroll.mjs`):
  - `maintainBookings`, missed app bookings (the refund path, limit 200)
  - `maintainBookings`, `scheduled` plan visits (limit 200)
  - `sweepPayrollJobs`, late and missed jobs (limit 500)
- **`activeJobCount`:** a planned plan visit is counted once, when it is planned. `activatePlanVisit` no longer adds it again, and takes it off the planned Captain when someone else gets the visit.
- **Tested on the Mac** against a small in-memory database only. The emulator suite has not been run on these fixes yet.

## Tests
- Backend emulator suite: 342/342 pass. This includes `payroll-month.test.mjs` and the updated `app-dispatch.test.mjs`.
- Admin DOM and browser tests pass.
- Captain Flutter tests were added to `test/payroll_mode_test.dart`. They are run on the Mac, because there is no Flutter here.
