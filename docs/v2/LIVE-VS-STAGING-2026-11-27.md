# WashKrew: live App Store vs staging

27 Nov 2026 · Aman (copy of the shared Claude doc of the same name, added to the repo on 1 Dec)

The live apps, Customer 1.0.4 (build 10) and Captain 1.0.5 (build 11), were built from code version `2ff15f6` on 4 Nov. Staging (`fdadec5`, 14 Nov; Customer 1.0.6 (11), Captain 1.0.7 (12)) is 50 changes ahead, 47 from Claude and 3 from Ajay. Everything below is on staging and missing from the live apps.

This assumes the live builds are the ones submitted for review on 5 Nov; if a newer build went live, tell Claude and the list will be redone against it. **Needs** says what has to happen for each item to work: *app update* (ships with the next App Store release and works with today's server), *server deploy* (Ajay deploys the staging Functions) or *switch* (a `config/operations` setting).

## Customer app

| Feature on staging, missing live | What changes for the user | Needs |
| --- | --- | --- |
| Choose your wash | Basic, Premium, Extra Premium; interior as an add-on | App update; Premium: server deploy + `washTiers` + `washPrices`; interior: `interior` switch, kept off |
| Monthly plans | Pick days and times, one payment per month, each visit appears on Bookings | App update + server deploy + `monthlyPlans` (no AutoPay yet) |
| Own time windows | Range slider in 15-minute steps, 4 AM to 11 PM; any window books today | App update; storing exact windows for the Captain: server deploy |
| Refund coupons replace the wallet (Ajay) | Coupons shown up front at Check and pay: Apply, tick, Remove | App update + Ajay's coupon switch (functions already deployed) |
| Check and pay | Make payment always moves forward; quick login inline, then straight to payment | App update |
| Native checkout hardening (Ajay) | Safer Razorpay checkout and permission handling | App update |
| Return from the UPI app | "Confirming payment" at once, then moves on by itself | App update; new "Tap to go back" push text: server deploy |
| Book again | Prefilled booking; change only vehicle, wash or place; fresh photos optional | App update |
| Vehicles | Add a vehicle without booking; pick a saved vehicle; Your vehicle screen to view, edit, delete | App update |
| Vehicle and wash on one screen | Fewer steps; camera shows the side name above the outline | App update |
| Vehicle check and care routine | "Is this your vehicle?" after photos, optional details, a 2–3 step care routine the Captain sees | App update; AI check: server deploy + `vehicleAi`; routine reaching the Captain: server deploy |
| Name is mandatory | No way past the name step; missing name asked again at launch | App update |
| Start screens | Logged out: Welcome slides; logged in: Home | App update |
| Permissions | Only notifications at first launch; camera, location, mic when first needed | App update |
| Notifications | No Clear all or Delete; one Mark all as read | App update |
| Log out | Confirm, loader, first screen, "Logged out" toast | App update |
| Small fixes | Labels before examples in fields; keyboard closes on screen change; Book again cards consistent | App update |
| Not-ready features | Greyed out with a "coming soon" toast instead of dead ends: referrals, gate pass, interior | App update; each opens with its own switch |

## Captain app

| Feature on staging, missing live | What changes for the Captain | Needs |
| --- | --- | --- |
| Serving area in two steps | Map first (GPS on open, Change to search, radius), then hours; sun and moon arc can be dragged | App update |
| Straight into KYC | Go online without an area opens setup; saving goes to Aadhaar, not Home | App update |
| Quick KYC order | Serving area first under "Where you work", then "Your KYC" | App update |
| Approval message | "Your account is approved" pop-up on the first open after approval | App update |
| Monthly jobs | Gold full-screen alert, Find new jobs banner, recurring assignments list and detail, cancel 2 days ahead | App update; real plan visits: server deploy + `monthlyPlans` (screens use sample data until then) |
| Customer's choices on the job | Wash level, care routine, exact time window, plan visit number | App update + server deploy |
| Test jobs | "Test job, no pay" label for team test bookings | App update + server deploy + test-booking list |
| My level | Wash milestones 50 / 100 / 500 / 1000 / 2000 after the first 3 days | App update |
| Name | Asked at sign-in if missing; "Add your name" screen instead of failing at I agree | App update; fixing older accounts: server deploy |
| Start screens | Logged out: Language then slides on every launch; logged in: Home, no flicker | App update |
| Sign-in code | Continues by itself on the 6th digit | App update |
| Permissions | Only notifications at first launch; others when first needed | App update |
| Notifications and log out | Mark all as read only; calm log out with confirm and toast | App update |
| Small fixes | Bell aligned to the card edge; keyboard closes on screen change; referral rows greyed with a toast | App update |

## Server and admin

Only Ajay's refund-coupon work is deployed; every other server change on staging was still waiting as of the 14 Nov handoff.

| Server change on staging | Status | Switch after deploy |
| --- | --- | --- |
| Refund coupons: functions, rules, indexes, admin portal (Ajay) | Deployed 11 Nov | Coupon switch off until the new Customer app is live |
| Wash tiers (Premium, Extra Premium) and the separate interior switch | Not deployed | `washPrices`, then `washTiers`; leave `interior` off |
| Monthly plans: one payment, visits split, offered about 36 h ahead | Not deployed | `monthlyPlans` |
| Team test bookings without payment | Not deployed | `privateConfig/testBookings` with Aman's two accounts |
| Vehicle details, care routine, exact windows on orders and offers; AI vehicle check | Not deployed | `vehicleAi` after Aman approves the privacy wording |
| "Payment received, tap to go back" push text | Not deployed | None |
| Copying an account name onto the Captain profile | Not deployed | None |

No Firestore rules or indexes changed outside Ajay's coupon work. Full details and the order of steps are in `docs/v2/STAGING-RELEASE-2026-11-14.md` on staging.

## Discrepancies to watch

- **Wallet vs refund coupons.** The live Customer app still has the old wallet checkout, while the server already has Ajay's coupon functions. Keep the coupon switch off until the new Customer app is released, as Ajay's own notes say; turning it on earlier could break wallet payments for people on the live app.
- **Deploying the staging server while the live apps are out.** The new server fields are optional and the tests show older requests still work, but Ajay should book one paid Basic wash from the live App Store app after deploying, to confirm.
- **Website terms.** Ajay's coupon change updated the terms, privacy, support and delete-account pages, and the referral rule sits in terms §9. Publish those pages only when the matching app features are live.
- **Version numbers.** Staging is Customer 1.0.6 (11) and Captain 1.0.7 (12), already above the live 1.0.4 (10) and 1.0.5 (11), so the next upload needs no renumbering.
- **Test-only unlock.** Installs on Aman's iPhone open Premium, monthly plans and referrals as tests; App Store builds never get this, so the App Store release will show those greyed until their switches are on.

## Next steps for Ajay

1. Confirm which builds are live in App Store Connect (expected: Customer 1.0.4 (10), Captain 1.0.5 (11)).
2. Pull staging (now `2568e3f`: `fdadec5` plus the two iOS Podfile.lock updates), run the tests, deploy the Functions, then book one paid Basic wash from the live app to check nothing broke.
3. Add Aman's two accounts to `privateConfig/testBookings` and run one Premium and one monthly test booking with him.
4. Upload Customer 1.0.6 (11) and Captain 1.0.7 (12) to App Store Connect and submit for review.
5. After the new apps are live: turn on the coupon switch, then Premium (`washPrices`, `washTiers`) and monthly plans (`monthlyPlans`) when Aman says so; keep `interior` off.

## Sources

- Staging branch commit history `2ff15f6..fdadec5` (desicode-blip/wheelio-both-apps)
- Build records on Aman's Mac: `build/store/ios/*/release.json` (version, build and source commit of each App Store upload)
- Ajay's deploy note: `docs/REFUND-COUPONS-2026-11-11.md`
