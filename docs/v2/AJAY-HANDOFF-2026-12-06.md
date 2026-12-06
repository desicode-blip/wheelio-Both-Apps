# Ajay: 6 Dec 2026 handoff (fast, offline-friendly apps)

**From:** Aman (product) and Claude (code). **Branch:** `staging` at this commit, a
fast-forward from your `18261b2`, with no rewrite. **Apps:** Customer **1.0.6 (11)** and
Captain **1.0.7 (12)**; both are on `staging` and the Captain build is on Aman's test iPhone.

Read this first. The earlier list is still useful for store releases and Android:
[AJAY-TODO-2026-12-03.md](AJAY-TODO-2026-12-03.md).

---

## 1. Direction from Aman: the app must feel fast, even on bad internet

WashKrew Captains work in basements, parking levels and towers where the signal drops.
Customers book on patchy mobile data. **The app must never make anyone wait for the network
when it doesn't have to.** From now on, build every feature this way:

1. **Move first, sync later.** When the person taps, the screen moves on at once. Saving to
   the server happens in the background.
2. **Uploads never block.** Photos, selfies, documents and voice notes are saved on the
   phone first and keep retrying by themselves until they're sent, including after the app
   is closed and reopened. The person keeps going.
3. **Losing the network is normal, not an error.** No red errors or spinners for "no
   internet". Show a small calm "Offline" notice and keep the last loaded data on screen.
4. **Order is kept.** Steps sent later go in the same order they were tapped, after the
   photos they depend on, and with the time they were tapped.
5. **Only a few things truly need the network:** paying, accepting a new job (so two
   Captains can't take the same one) and sign-in. Say so plainly there ("You're offline,
   this needs internet"). Everything else should work offline.
6. **If the server later refuses something,** tell the person in plain words what to redo,
   and take them back to that step. Never lose their work silently.

### What's already built this way (Captain)

| Piece | Where | How it works |
|---|---|---|
| Saved, self-retrying uploads | `captain/lib/data/evidence_uploads.dart` (`autoRetry`), `offline_work.dart` (`OfflineDisk`) | Before/after photos and the job selfie are written to the app folder and retried with a growing pause (3 s → 60 s) on network errors. They're restored on the next launch for jobs still in progress. |
| Job steps queued in order | `offline_work.dart` (`StepQueue`, `PendingStep`), `store.dart` (`liveProgress`, `_sendStep`) | Arrived / owner note heard / Start washing / Finish are applied on screen at once, saved on the phone, and sent one by one. Each step waits for the photos it needs; network errors wait and retry; a server refusal shows a message and returns the job to where the server has it (`onStepRefused`). |
| Right order for photos | `store.dart` (`_stepsSent`) | The selfie waits for "Arrived"; after photos wait for "Start washing" (the server only accepts them then). |
| Local view of the job | `store.dart` (`_withLocal`) | Unsent steps and photos are laid over the server's copy, so the job shows the right stage offline. |
| Non-blocking selfie | `wash.dart` `FaceCheckScreen` | Take the photo and go straight to the before photos. |
| Offline notice | `captain/lib/main.dart` `_OfflinePill`; `customer/lib/main.dart` `_OfflinePill` | "Offline · your work is saved and will send" (Captain) and "Offline · showing your last update" (Customer). |
| Tap times | server `progress` `tappedAt` | Steps sent late keep the time they were tapped (accepted within 12 h, never in the future). |

### Where the same idea should go next (please plan these)

- **Customer vehicle photos and voice notes.** These currently upload before checkout
  (`checkout_flow.dart`). Start them the moment they're taken, in the background, so
  "Check and pay" is instant. Payment itself still needs the network.
- **Captain KYC documents** (Aadhaar, selfie, payout) in onboarding. Save them, move to the
  next step at once, and upload in the background. Submitting the application waits for
  them.
- **Lists and screens** should always render from the last saved data first, then refresh.
  The Firestore offline cache already gives most of this, so avoid spinners that wait for a
  first server answer.
- **Retries everywhere.** Any callable that saves the person's own input (preferences, area,
  hours, ratings, reviews) should use the same "apply now, send in the background, retry on
  network errors" pattern.
- **Speed checks.** Target under 100 ms from a tap to the next screen on the main flows.
  Measure on a mid-range Android phone on throttled 3G.

---

## 2. What you need to do now (in order)

- [ ] **1. Pull `staging` and test.** Run `npm run firebase:test`; expect **273 / 273**.
- [ ] **2. Deploy all Functions,** then the post-deploy gateway step. This is the main blocker: the live server is still the 4 Dec version, so:
  - Captain selfies are still face-matched and rejected ("Show one clearly lit face…").
  - That blocks "Start washing".
  - There's still a 5-tries-an-hour limit on selfies.
- [ ] **3. Publish the website.** The privacy policy was changed to say job selfies are kept as a record, not compared or reviewed (`apps/website/public/privacy.html`).
- [ ] **4. Razorpay.** Tick **`payment.failed`** on the WashKrew live and test webhooks. Your 4 Dec note confirms neither has it yet.
- [ ] **5. Check on two phones with Aman** (Captain on pradhumn's iPhone, Customer on Aman's):
  1. **Selfie:** any selfie goes straight on; Start washing works.
  2. **Early start:** a job opened before its time shows "Starting before …?"; **Start now** works, and the customer gets "Your Captain is early".
  3. **Airplane mode mid-job:** turn on Airplane mode during a wash, finish the wash and photos, then turn it off. Everything should appear on the server in order, with the tap times.
  4. **Job alert with the app closed:** it plays the WashKrew job tone (Settings → Job alert sound: Loud by default).
  5. **Booked time:** the Captain shows only the customer's exact booked window, and jobs are ordered by time, then distance.
- [ ] **6. Android:** the new `job_alerts` notification channel and `raw/job_alert.wav` are in the Captain app. Check a job push on Android 13+ once (see the 3 Dec list, section C).

---

## 3. Everything in this push since your `18261b2`

| Area | Change | Server? |
|---|---|---|
| Captain selfie | Saved as a record only: no face comparison, no review, no attempt limit; kept 90 days after the wash; sent in the background | `identity.mjs` |
| Privacy policy | Job selfie section and retention row updated | website |
| Early start | Warning, then allowed on the booking's day; `startedEarly`; customer notice `captainEarly` | `service.mjs` `progress` |
| Offline Captain | Saved uploads, queued steps, tap times, offline notice, right photo order | `service.mjs` `tappedAt` |
| After photos | One **Submit photos** button, sent straight to the owner (no AI choice shown) | — |
| Loud job alerts | WashKrew tone looping in-app (also on silent while open); Loud/Normal/Off setting; iOS `job_alert.wav`, Android `job_alerts` channel | `notifications.mjs`, `index.mjs`, `setNotificationPreferences` |
| Booked time and route | Only the exact booked window; earliest first, nearest first when windows overlap | — |
| Customer | Offline notice; "Your Captain is early" notification | — |

Details are in [../FLUTTER.md](../FLUTTER.md) (6 Dec sections) and the 3 Dec list.

## 4. Checks at this commit

| Suite | Result |
|---|---|
| Backend (emulators) | **273 / 273 pass** |
| Captain Flutter | **93 pass** · analyze 0 issues |
| Customer Flutter | **130 pass** · 1 info that was already there (`booking.dart` coupon dialog) |
| `washkrew_ui` / `washkrew_firebase` | **10 / 62 pass** · 0 issues |

**Not proved yet:** none of the server changes are live until you deploy. Two-phone runs
after the deploy are needed: offline sync, early start, loud push, and the selfie no longer
blocking.
