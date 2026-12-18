# Separate Customer and Captain app databases

Aman chose this on 18 Dec 2026 ("Two app databases, backend copies").

## What exists

| Firestore database | Who uses it | What is in it |
| --- | --- | --- |
| `(default)` | Python backend, admin portal | Everything. The only database the backend writes. |
| `customer` | Customer app | `config/operations`, `availabilitySignals/current`, the customer's `users` profile (customer fields only), their `orders` with `tracking`/`events`, `wallets`, `walletTopups`, `coupons`, `addressRequests`, `payments`, `refunds`, `supportTickets`, customer `notifications`. |
| `captain` | Captain app | `config/operations`, `availabilitySignals/current`, the Captain's `users` profile (Captain fields only), `captains`, orders assigned to them with `tracking`/`events`, `jobOffers`, `earnings`, Captain `notifications`. |

Nothing server-only (`privateConfig`, `payrollCustomers`, `adminInvites`, slots, locks, logs) is copied.

## How it stays in step

- `mirrorAppDatabases` runs on every write in the master and copies the **current** master document to the app databases it belongs in, or deletes it there (`functions-python/app_databases.py`, `targets()`). Reading the current document means a late or repeated event never leaves an old copy.
- `mirrorAppOrderChildren` does the same for an order's `tracking` and `events`. When an order's Captain changes, its children follow.
- The Customer app writes one thing itself: its name (`users/{uid}` name/customerName). `copyCustomerNameBack` copies it to the master, which copies it back (no loop: equal values are ignored).
- Rules: `backend/firebase/firestore.customer.rules`, `backend/firebase/firestore.captain.rules`. Everything else is denied.

## Switching on and off

- `config/operations.appDatabases.enabled` (in the master) decides. The apps read it at start (`AppDatabase.choose` in `apps/flutter/packages/washkrew_firebase/lib/src/backend.dart`). Off, unreachable or an older app build: the app reads the master as before, which always has everything.
- `startAppDatabases` (every 30 minutes) does the first switch-on by itself after the first deploy: it copies every document, then sets `enabled: true`. It never runs again once `appDatabases` exists.
- `setAppDatabases({enabled})` (admin callable, fresh Google sign-in): on = copy everything again, then switch on (also a repair); off = apps go back to the master at their next start.

## First deploy (once)

```
firebase firestore:databases:create customer --location=asia-south1 --project wheelio-apps
firebase firestore:databases:create captain --location=asia-south1 --project wheelio-apps
firebase deploy --only firestore,functions --project wheelio-apps
```

Then build both apps from this commit or later. Within 30 minutes `config/operations.appDatabases` shows `enabled: true` with the copy counts.

## Tests

`backend/firebase/functions-python/tests/test_app_databases.py` (emulator): what each database receives, role-only profiles, Captain reassignment, deletes, backfill, name copy-back, and the deployed triggers end to end in the Functions emulator.
