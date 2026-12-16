// Payroll Captain mode (OP-PAYROLL), 7 Dec 2026, Aman. Written for Ajay's review.
// Plain-language guide: docs/v2/OP-PAYROLL.md.
//
// WashKrew runs in one of two operating models:
//   - marketplace: today's model. Customers book and pay in the app, jobs are offered to
//     nearby Captains and the first to accept gets the job.
//   - payroll: salaried Captains. Admin creates the customers, customers pay a fixed monthly
//     package in advance to the company UPI ID, and admin plans each day's jobs.
//
// Two switches decide what is on:
//   1. config/operations.operatingModel (set from the admin portal) turns the payroll tools
//      on for the whole business (customers, payments due, day planner, missed-job sweep).
//   2. captains/{uid}.employment ('payroll' or 'marketplace') decides which features a
//      Captain's app shows. A payroll Captain sees planned jobs only, no job offers, no
//      per-job earnings and no penalties. A regular Captain is unchanged.
//
// Payroll jobs are ordinary documents in `orders` with operatingModel: 'payroll', so the
// Captain app's existing wash flow (arrive, selfie, before/after photos, finish) works as is.
//   status 'planned'  = created for the day, no Captain yet
//   status 'onTheWay' = assigned to a payroll Captain (same status the app already knows)
//   status 'missed'   = not finished by the end of the workday; a copy is made for the next day
// A job counts as done if it is finished on the same day (Aman, 7 Dec). The time window is
// still shown to the Captain as a target, and admin gets a "late" alert when it passes.

import {FieldValue, Timestamp} from 'firebase-admin/firestore';
import {randomUUID} from 'node:crypto';
import {requireCaptainReviewer} from './captain-review.mjs';
import {relinkAfterSave} from './payroll-app.mjs';
import {isAppBooking, assignmentFields, releaseAppBooking} from './app-dispatch.mjs';
import {hasArea, covers} from './captain-area.mjs';
import {validPosition, metresBetween} from './geography.mjs';

export class PayrollError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new PayrollError(code, message); };
const stamp = () => FieldValue.serverTimestamp();
const millis = v => v?.toMillis?.() ?? (typeof v === 'number' ? v : 0);

export const MODELS = ['marketplace', 'payroll'];
export const DEFAULT_WORKDAY_END_HOUR = 23;

// What each model turns on. The apps read `features` from config/operations (business-wide)
// and captainFeatures() from the Captain's own record (per Captain).
export const MODEL_FEATURES = {
  marketplace: {
    customerSelfSignup: true, inAppPayment: true, openJobOffers: true,
    adminCustomers: false, monthlyUpiBilling: false, dayPlanner: false, missedJobSweep: false,
  },
  payroll: {
    customerSelfSignup: false, inAppPayment: false, openJobOffers: false,
    adminCustomers: true, monthlyUpiBilling: true, dayPlanner: true, missedJobSweep: true,
  },
};
// 15 Dec 2026 (Aman): late-minute penalties are LOCKED for now (not removed). No earning is
// reduced for lateness (none ever was server-side: only the app's wording and this flag), and a
// late job finished the same day costs nothing. To unlock exactly as before: set this to false
// and config/operations.latePenalties = true (the Captain app reads that switch).
export const LATE_PENALTIES_LOCKED = true;
// 16 Dec 2026 (Aman): a wash done by a payroll Captain pays the Captain nothing per job; the
// customer's money stays with WashKrew (company UPI/bank). Decided by the Captain's employment
// right now (the admin switch), or by the job itself (an admin-planned or payroll-assigned job).
export const isPayrollWash = (order, captain) =>
  captain?.employment === 'payroll' || order?.captainEmployment === 'payroll' || order?.operatingModel === 'payroll';
export function captainFeatures(employment) {
  const payroll = employment === 'payroll';
  return {
    jobOffers: !payroll,            // ring for nearby open jobs
    perJobEarnings: !payroll,       // rupees per wash in Money tab
    latePenalties: LATE_PENALTIES_LOCKED ? false : !payroll, // ₹1/min late (locked 15 Dec 2026)
    plannedJobs: payroll,           // jobs come from the admin day planner
    cantDoButton: payroll,          // "Can't do this job" hands it back for reassignment
    customerWhatsAppPhotos: payroll,// first before and first after photo go to the customer on WhatsApp
  };
}

// ---------- small helpers ----------
const text = (v, min, max, label) => {
  if (typeof v !== 'string' || v.trim().length < min || v.trim().length > max) fail('invalid-argument', `Check ${label}.`);
  return v.trim();
};
const optionalText = (v, max, label) => (v === undefined || v === null || v === '') ? '' : text(v, 0, max, label);
const docId = (v, label = 'reference') => {
  const s = text(v, 1, 120, label);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) fail('invalid-argument', `Invalid ${label}.`);
  return s;
};
const isDay = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z'));
const isMonth = v => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const istMillis = (day, hour, minute = 0) => Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+05:30`);
export const istDay = ms => new Date(ms + 19800000).toISOString().slice(0, 10);
export const nextDay = day => new Date(Date.parse(day + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
// The days from `back` days ago to `ahead` days from now, for `day in [...]` queries. Jobs are made
// a month ahead, so the 5-minute checks must not read (and fill their limit with) future days.
export const daysAround = (now, back, ahead) => Array.from({length: back + ahead + 1}, (_, i) => addDays(istDay(now), i - back));
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
// ISO weekday 1 (Mon) .. 7 (Sun), same numbering as monthly plans.
export const weekday = day => { const d = new Date(day + 'T00:00:00Z').getUTCDay(); return d === 0 ? 7 : d; };
const normalPhone = v => {
  const digits = String(v ?? '').replace(/\D/g, '');
  const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  if (!/^[6-9]\d{9}$/.test(ten)) fail('invalid-argument', 'Enter a 10-digit Indian mobile number.');
  return '+91' + ten;
};
const plateKey = plate => plate.replace(/[^A-Z0-9]/gi, '').toUpperCase();
const hours = (start, end) => Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= 24 && start < end;

async function config(s) { return (await s.db.doc('config/operations').get()).data() ?? {}; }
async function settings(s) { return (await s.db.doc('privateConfig/payroll').get()).data() ?? {}; }
function workdayEnd(cfg, society, order) {
  const h = order?.workdayEndHour ?? society?.workdayEndHour ?? cfg.workdayEndHour ?? DEFAULT_WORKDAY_END_HOUR;
  return Number.isInteger(h) && h > 0 && h <= 24 ? h : DEFAULT_WORKDAY_END_HOUR;
}
async function requirePayrollModel(s) {
  const cfg = await config(s);
  if (cfg.operatingModel !== 'payroll') fail('failed-precondition', 'Switch the operating model to Payroll first.');
  return cfg;
}

// ---------- the model switch ----------
export async function setOperatingModel(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  // 10 Dec 2026 (Aman): no change note needed; the record keeps who switched and when.
  const model = data.model, note = optionalText(data.note, 500, 'the change note');
  if (!MODELS.includes(model)) fail('invalid-argument', 'Choose Payroll or Marketplace.');
  const ref = s.db.doc('config/operations');
  await s.db.runTransaction(async tx => {
    const before = (await tx.get(ref)).data() ?? {};
    const from = before.operatingModel ?? 'marketplace';
    if (from === model) return;
    // Jobs that already exist keep the model they were created under; this only changes
    // what new customers, new jobs and the apps' feature switches use from now on.
    tx.set(ref, {operatingModel: model, features: MODEL_FEATURES[model], operatingModelChangedAt: stamp()}, {merge: true});
    tx.create(s.db.doc(`operatingModelChanges/${randomUUID()}`), {from, to: model, note, reviewer, createdAt: stamp()});
  });
  return {model, features: MODEL_FEATURES[model]};
}

export async function getPayrollOverview(s, auth) {
  await requireCaptainReviewer(s, auth);
  const [cfg, set, captains] = await Promise.all([config(s), settings(s), s.db.collection('captains').where('approved', '==', true).limit(200).get()]);
  const model = cfg.operatingModel ?? 'marketplace';
  return {
    model, features: MODEL_FEATURES[model],
    settings: {
      upiId: set.upiId ?? '', payeeName: set.payeeName ?? 'WashKrew', billingDay: set.billingDay ?? 1,
      reminderTemplate: set.reminderTemplate ?? DEFAULT_REMINDER, alertEmails: set.alertEmails ?? [], alertWhatsApp: set.alertWhatsApp ?? [],
      workdayEndHour: cfg.workdayEndHour ?? DEFAULT_WORKDAY_END_HOUR,
    },
    societies: (cfg.societies ?? []).map(x => ({id: x.id, name: x.name, area: x.area ?? '', city: x.city ?? 'Hyderabad', state: x.state ?? '', workdayEndHour: x.workdayEndHour ?? null})),
    captains: captains.docs.map(d => ({id: d.id, name: d.data().name ?? 'Captain', employment: d.data().employment ?? 'marketplace'})),
  };
}

export const DEFAULT_REMINDER = 'Hi {name}, your WashKrew car care for {month} is ₹{amount}. Please pay to UPI {upi}: {link}. Thank you!';

export async function savePayrollSettings(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const upiId = text(data.upiId, 3, 100, 'the UPI ID');
  if (!/^[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9.-]{1,64}$/.test(upiId)) fail('invalid-argument', 'Enter a UPI ID like name@bank.');
  const payeeName = text(data.payeeName, 2, 80, 'the payee name');
  const billingDay = data.billingDay;
  if (!Number.isInteger(billingDay) || billingDay < 1 || billingDay > 28) fail('invalid-argument', 'Choose a billing day from 1 to 28.');
  const reminderTemplate = text(data.reminderTemplate ?? DEFAULT_REMINDER, 10, 600, 'the reminder message');
  const workdayEndHour = data.workdayEndHour;
  if (!Number.isInteger(workdayEndHour) || workdayEndHour < 12 || workdayEndHour > 24) fail('invalid-argument', 'Choose a workday end from 12 noon to midnight.');
  const emails = Array.isArray(data.alertEmails) ? data.alertEmails.map(e => String(e).trim().toLowerCase()).filter(Boolean) : [];
  if (emails.length > 5 || emails.some(e => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))) fail('invalid-argument', 'Check the alert email addresses.');
  const whatsapp = Array.isArray(data.alertWhatsApp) ? data.alertWhatsApp.filter(Boolean).map(normalPhone) : [];
  if (whatsapp.length > 5) fail('invalid-argument', 'Add at most 5 WhatsApp numbers.');
  await s.db.doc('privateConfig/payroll').set({upiId, payeeName, billingDay, reminderTemplate, alertEmails: emails, alertWhatsApp: whatsapp, updatedBy: reviewer.email, updatedAt: stamp()}, {merge: true});
  await s.db.doc('config/operations').set({workdayEndHour}, {merge: true});
  return {ok: true};
}

export async function setCaptainEmployment(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const captainId = docId(data.captainId, 'Captain'), employment = data.employment;
  if (!MODELS.includes(employment)) fail('invalid-argument', 'Choose Payroll or Marketplace.');
  const ref = s.db.doc(`captains/${captainId}`);
  await s.db.runTransaction(async tx => {
    const c = (await tx.get(ref)).data();
    if (!c?.approved) fail('failed-precondition', 'Approve this Captain before choosing payroll.');
    // The Captain app reads `features` from its own record and changes at once.
    tx.update(ref, {employment, features: captainFeatures(employment), employmentChangedAt: stamp(), employmentChangedBy: reviewer.email, updatedAt: stamp()});
  });
  // 16 Dec 2026 (Aman): the switch applies at once to the Captain's open app jobs too, so the
  // admin and the Captain app show who gets paid for them. (Finished washes keep what they were.)
  const open = await s.db.collection('orders').where('captainId', '==', captainId).limit(300).get();
  const batch = s.db.batch(); let n = 0;
  for (const d of open.docs) {
    const o = d.data();
    if (o.operatingModel === 'payroll' || !['onTheWay', 'washing'].includes(o.status) || o.captainEmployment === employment) continue;
    batch.update(d.ref, {captainEmployment: employment, updatedAt: stamp()}); n++;
  }
  if (n) await batch.commit();
  return {employment, features: captainFeatures(employment), openJobsUpdated: n};
}

// ---------- customers created by admin ----------
function vehicles(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 6) fail('invalid-argument', 'Add 1 to 6 vehicles.');
  return list.map(v => ({
    plate: text(v?.plate, 4, 15, 'the number plate').toUpperCase(),
    vehicleKind: text(v?.vehicleKind ?? 'car', 2, 30, 'the vehicle type'),
    name: optionalText(v?.name, 60, 'the vehicle name'),
    parking: optionalText(v?.parking, 60, 'the parking slot'),
    // 14 Dec 2026: the same parking floor the Customer app asks for (B3, B2, B1, Ground, Open, or typed).
    floor: optionalText(v?.floor, 30, 'the parking floor'),
  }));
}
function position(p) {
  if (!Number.isFinite(p?.latitude) || !Number.isFinite(p?.longitude) || Math.abs(p.latitude) > 90 || Math.abs(p.longitude) > 180) fail('invalid-argument', 'Choose the society again from the suggestions.');
  return {latitude: p.latitude, longitude: p.longitude};
}
function plan(p) {
  const weekdays = [...new Set(p?.weekdays ?? [])].sort();
  if (!weekdays.length || weekdays.some(d => !Number.isInteger(d) || d < 1 || d > 7)) fail('invalid-argument', 'Choose the wash days.');
  if (!hours(p.startHour, p.endHour)) fail('invalid-argument', 'Choose a valid time window.');
  return {weekdays, startHour: p.startHour, endHour: p.endHour, washKind: text(p.washKind ?? 'wetOutside', 2, 40, 'the wash type')};
}

export async function savePayrollCustomer(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth);
  const cfg = await requirePayrollModel(s);
  const id = data.id ? docId(data.id, 'customer') : 'pc_' + randomUUID().replace(/-/g, '').slice(0, 16);
  const society = (cfg.societies ?? []).find(x => x.id === data.societyId);
  const monthlyPricePaise = data.monthlyPricePaise;
  if (!Number.isSafeInteger(monthlyPricePaise) || monthlyPricePaise < 100 || monthlyPricePaise > 10000000) fail('invalid-argument', 'Enter the monthly package price.');
  if (!isDay(data.startDate)) fail('invalid-argument', 'Choose the start date.');
  const status = data.status ?? 'active';
  if (!['active', 'paused', 'stopped'].includes(status)) fail('invalid-argument', 'Choose the customer status.');
  const record = {
    name: text(data.name, 2, 80, 'the name'), phone: normalPhone(data.phone),
    societyId: society?.id ?? null, societyName: society?.name ?? text(data.societyName, 2, 100, 'the society'),
    tower: optionalText(data.tower, 40, 'the tower'), flat: optionalText(data.flat, 40, 'the flat'),
    area: optionalText(data.area, 120, 'the area'), city: optionalText(data.city, 80, 'the city'), pincode: optionalText(data.pincode, 6, 'the pincode'),
    ...(data.location !== undefined && data.location !== null ? {location: position(data.location)} : {}),
    packageName: optionalText(data.packageName, 80, 'the package'),
    vehicles: vehicles(data.vehicles), plan: plan(data.plan), monthlyPricePaise, startDate: data.startDate, status,
    notes: optionalText(data.notes, 1000, 'the notes'), updatedBy: reviewer.email, updatedAt: stamp(),
  };
  const ref = s.db.doc(`payrollCustomers/${id}`);
  await s.db.runTransaction(async tx => {
    const before = await tx.get(ref);
    if (data.id && !before.exists) fail('not-found', 'This customer no longer exists.');
    // One account per phone number, so a customer who installs the app later is linked once.
    const same = await tx.get(s.db.collection('payrollCustomers').where('phone', '==', record.phone).limit(2));
    if (same.docs.some(d => d.id !== id)) fail('already-exists', 'A customer with this phone number already exists.');
    tx.set(ref, before.exists ? record : {...record, createdBy: reviewer.email, createdAt: stamp()}, {merge: true});
  });
  // 15 Dec 2026: link (or unlink) the Customer app account with this number.
  await relinkAfterSave(s, id, record.phone);
  // 15 Dec 2026 (audit A10): jobs already made for today and later follow the edit at once.
  const reconciled = data.id ? await reconcileCustomerJobs(s, id, record, cfg) : {updated: 0, removed: 0};
  // 16 Dec 2026: the customer's whole next month is on the planner at once.
  const created = await generateCustomerMonth(s, cfg, id);
  return {id, ...reconciled, created};
}

// A customer edit (society, tower, vehicles, notes, time window, wash days, pause/stop) is copied
// to that customer's jobs that have not started yet, from today on. Jobs that no longer fit
// (paused or stopped customer, vehicle removed, day no longer a wash day) are cancelled with a
// reason. Started, finished and past jobs are never changed.
async function reconcileCustomerJobs(s, id, cust, cfg) {
  const today = istDay(s.now());
  const jobs = await s.db.collection('orders').where('payrollCustomerId', '==', id).limit(500).get();
  const plates = new Map(cust.vehicles.map(v => [plateKey(v.plate), v]));
  let updated = 0, removed = 0;
  for (const j of jobs.docs) {
    const o = j.data();
    if (!(o.day >= today) || !unstarted(o)) continue;
    const vehicle = plates.get(plateKey(o.plate ?? ''));
    const keep = cust.status === 'active' && vehicle && cust.startDate <= o.day && cust.plan.weekdays.includes(weekday(o.day)) || (vehicle && o.carriedFrom && cust.status === 'active');
    await s.db.runTransaction(async tx => {
      const fresh = (await tx.get(j.ref)).data();
      if (!fresh || !unstarted(fresh)) return;
      const prev = fresh.captainId ? await tx.get(s.db.doc(`captains/${fresh.captainId}`)) : null;
      if (!keep) {
        if (prev?.exists) tx.update(prev.ref, {activeJobCount: Math.max(0, (prev.data().activeJobCount ?? 1) - 1), updatedAt: stamp()});
        tx.update(j.ref, {status: 'cancelled', captainId: null, captain: null, cancelledReason: cust.status !== 'active' ? `Customer ${cust.status}` : 'Customer plan changed', cancelledByEdit: true, cancelledAt: stamp(), updatedAt: stamp()});
        removed++;
        return;
      }
      const f = jobFields(cfg, id, cust, vehicle, fresh.day);
      tx.update(j.ref, {customerFirstName: f.customerFirstName, customerWhatsApp: f.customerWhatsApp, vehicleKind: f.vehicleKind, vehicleName: f.vehicleName, plate: f.plate,
        societyId: f.societyId, societyName: f.societyName, tower: f.tower, floor: f.floor, parking: f.parking, note: f.note, washKind: f.washKind,
        startHour: f.startHour, endHour: f.endHour, slotStart: f.slotStart, slotEnd: f.slotEnd, lastSlotEnd: f.lastSlotEnd, updatedAt: stamp()});
      updated++;
    });
  }
  return {updated, removed};
}

export async function listPayrollCustomers(s, auth, data) {
  await requireCaptainReviewer(s, auth);
  let q = s.db.collection('payrollCustomers');
  if (['active', 'paused', 'stopped'].includes(data?.status)) q = q.where('status', '==', data.status);
  const snap = await q.limit(500).get();
  return {customers: snap.docs.map(d => ({id: d.id, ...plain(d.data())})).sort((a, b) => a.name.localeCompare(b.name))};
}
function plain(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = v?.toMillis ? v.toMillis() : v;
  return out;
}

// ---------- monthly bills, paid in advance to the company UPI ID ----------
// One bill per customer per month: payrollBills/{customerId}_{YYYY-MM}. Opening the
// Payments page for a month creates any missing bills for customers active that month.
export async function listPayrollBills(s, auth, data) {
  await requireCaptainReviewer(s, auth);
  await requirePayrollModel(s);
  const month = data?.month;
  if (!isMonth(month)) fail('invalid-argument', 'Choose a month.');
  const set = await settings(s);
  const monthEnd = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).toISOString().slice(0, 10);
  const customers = await s.db.collection('payrollCustomers').where('status', '==', 'active').limit(500).get();
  const batch = s.db.batch();
  let created = 0;
  const existing = new Map((await s.db.collection('payrollBills').where('month', '==', month).limit(1000).get()).docs.map(d => [d.id, d]));
  for (const c of customers.docs) {
    const cust = c.data(), id = `${c.id}_${month}`;
    if (cust.startDate > monthEnd || existing.has(id)) continue;
    batch.create(s.db.doc(`payrollBills/${id}`), {
      customerId: c.id, month, amountPaise: cust.monthlyPricePaise, paidPaise: 0, status: 'due',
      dueOn: `${month}-${String(set.billingDay ?? 1).padStart(2, '0')}`, payments: [], reminders: [], createdAt: stamp(), updatedAt: stamp(),
    });
    created++;
  }
  if (created) await batch.commit();
  const [bills, all] = await Promise.all([
    s.db.collection('payrollBills').where('month', '==', month).limit(1000).get(),
    s.db.collection('payrollCustomers').limit(500).get(),
  ]);
  const people = new Map(all.docs.map(d => [d.id, d.data()]));
  // Earlier unpaid months are shown on the same row so one reminder covers everything due.
  const older = await s.db.collection('payrollBills').where('status', 'in', ['due', 'partial']).limit(1000).get();
  const pending = new Map();
  for (const b of older.docs) if (b.data().month < month) pending.set(b.data().customerId, (pending.get(b.data().customerId) ?? 0) + b.data().amountPaise - b.data().paidPaise);
  return {
    month, upiId: set.upiId ?? '', payeeName: set.payeeName ?? 'WashKrew', reminderTemplate: set.reminderTemplate ?? DEFAULT_REMINDER,
    bills: bills.docs.map(d => {
      const b = d.data(), c = people.get(b.customerId) ?? {};
      return {id: d.id, customerId: b.customerId, name: c.name ?? '—', phone: c.phone ?? '', societyName: c.societyName ?? '', flat: [c.tower, c.flat].filter(Boolean).join(' '),
        month, amountPaise: b.amountPaise, paidPaise: b.paidPaise, earlierDuePaise: pending.get(b.customerId) ?? 0, status: b.status, dueOn: b.dueOn,
        lastRemindedAt: millis(b.reminders?.at(-1)?.at) || null, payments: (b.payments ?? []).map(p => ({...p, at: millis(p.at)}))};
    }).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function recordPayrollPayment(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const billId = docId(data.billId, 'bill'), amountPaise = data.amountPaise;
  if (!Number.isSafeInteger(amountPaise) || amountPaise < 100) fail('invalid-argument', 'Enter the amount received.');
  if (!isDay(data.paidOn)) fail('invalid-argument', 'Choose the payment date.');
  const upiRef = optionalText(data.upiRef, 40, 'the UPI reference');
  const ref = s.db.doc(`payrollBills/${billId}`);
  return s.db.runTransaction(async tx => {
    const b = (await tx.get(ref)).data();
    if (!b) fail('not-found', 'This bill no longer exists.');
    // 15 Dec 2026 (audit A16): a UPI reference can be used once across all bills, and a payment
    // cannot be more than what is still due on the bill.
    const refDoc = upiRef ? s.db.doc(`payrollPaymentRefs/${upiRef.replace(/[^A-Za-z0-9_-]/g, '_')}`) : null;
    if (refDoc && (await tx.get(refDoc)).exists) fail('already-exists', 'This UPI reference is already recorded.');
    if (upiRef && (b.payments ?? []).some(p => p.upiRef === upiRef)) fail('already-exists', 'This UPI reference is already recorded.');
    const remaining = b.amountPaise - b.paidPaise;
    if (remaining <= 0) fail('failed-precondition', 'This bill is already fully paid.');
    if (amountPaise > remaining) fail('invalid-argument', `This is more than what is due (₹${(remaining / 100).toLocaleString('en-IN')}). Enter at most that amount.`);
    if (refDoc) tx.create(refDoc, {billId, amountPaise, recordedBy: reviewer.email, createdAt: stamp()});
    const paidPaise = b.paidPaise + amountPaise, status = paidPaise >= b.amountPaise ? 'paid' : 'partial';
    tx.update(ref, {paidPaise, status, payments: [...(b.payments ?? []), {amountPaise, paidOn: data.paidOn, upiRef, recordedBy: reviewer.email, at: Timestamp.fromMillis(s.now())}], updatedAt: stamp()});
    return {status, paidPaise};
  });
}

// The portal opens WhatsApp with the message ready; this only records that it was sent.
export async function markPayrollReminder(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth);
  const ref = s.db.doc(`payrollBills/${docId(data.billId, 'bill')}`);
  await s.db.runTransaction(async tx => {
    const b = (await tx.get(ref)).data();
    if (!b) fail('not-found', 'This bill no longer exists.');
    tx.update(ref, {reminders: [...(b.reminders ?? []).slice(-19), {by: reviewer.email, at: Timestamp.fromMillis(s.now())}], updatedAt: stamp()});
  });
  return {ok: true};
}

// ---------- day planner ----------
const jobId = (customerId, plate, day) => `pr_${customerId}_${plateKey(plate)}_${day.replace(/-/g, '')}`;

function jobFields(cfg, customerId, cust, vehicle, day) {
  const society = (cfg.societies ?? []).find(x => x.id === cust.societyId);
  const end = workdayEnd(cfg, society);
  const start = istMillis(day, cust.plan.startHour), finish = istMillis(day, cust.plan.endHour);
  return {
    operatingModel: 'payroll', payrollCustomerId: customerId,
    // The customer has no app account yet; this placeholder keeps them separate from app users.
    customerId: `payroll_${customerId}`, customerFirstName: cust.name.split(' ')[0], captainId: null, captain: null,
    // Only the assigned Captain can read an order. The app uses this number to open the
    // customer's WhatsApp chat with the first before photo and the first after photo.
    customerWhatsApp: cust.phone,
    // 15 Dec 2026: the customer's Customer app account (same number), if they have one.
    appCustomerId: cust.appUid ?? null,
    ref: `WP-${customerId.slice(3, 9).toUpperCase()}-${day.slice(5).replace('-', '')}`,
    status: 'planned', paymentStatus: 'monthlyPackage', paymentMode: cfg.paymentMode ?? 'live', captainPayPaise: 0, currency: 'INR',
    vehicleKind: vehicle.vehicleKind, vehicleName: vehicle.name || vehicle.vehicleKind, plate: vehicle.plate,
    // 15 Dec 2026: the parking floor the admin entered reaches the Captain (it was always blank).
    societyId: cust.societyId, societyName: cust.societyName, tower: [cust.tower, cust.flat].filter(Boolean).join(' · '), floor: vehicle.floor ?? '', parking: vehicle.parking, note: cust.notes ?? '',
    washKind: cust.plan.washKind, day, startHour: cust.plan.startHour, endHour: cust.plan.endHour, planWeekdays: cust.plan.weekdays,
    slotStart: Timestamp.fromMillis(start), slotEnd: Timestamp.fromMillis(finish), lastSlotEnd: Timestamp.fromMillis(finish),
    workdayEndAt: Timestamp.fromMillis(istMillis(day, 0) + end * 3600000), retentionDueAt: Timestamp.fromMillis(finish + 90 * 86400000),
    evidence: {}, capacityReserved: false, createdAt: stamp(), updatedAt: stamp(),
  };
}

// Creates the day's jobs from the active customers' plans. Safe to call again: each job
// has a fixed id (customer + plate + day), so nothing is duplicated.
export async function generatePayrollDay(s, day) {
  const cfg = await config(s);
  if (cfg.operatingModel !== 'payroll') return {created: 0};
  const customers = await s.db.collection('payrollCustomers').where('status', '==', 'active').limit(500).get();
  let created = 0;
  for (const c of customers.docs) created += await generateCustomerDay(s, cfg, c.id, c.data(), day);
  return {created};
}

// One customer's jobs for one day. 16 Dec 2026 (Aman): when the customer's car has a regular
// Captain (set by placing its monthly job on a Captain), the new job is created already on that
// Captain's calendar at the same time, unless the Captain is on leave or can't work that day.
async function generateCustomerDay(s, cfg, id, cust, day) {
  if (cust.status !== 'active' || cust.startDate > day || !cust.plan?.weekdays?.includes(weekday(day))) return 0;
  let created = 0;
  for (const v of cust.vehicles ?? []) {
    const ref = s.db.doc(`orders/${jobId(id, v.plate, day)}`);
    let made = false;
    try { await ref.create(jobFields(cfg, id, cust, v, day)); made = true; }
    catch (e) {
      if (e.code !== 6 && !/already exists/i.test(e.message)) throw e;
      // 15 Dec 2026: a job cancelled by a customer edit (paused, day removed) comes back when
      // the customer is active on that day again.
      const old = (await ref.get()).data();
      if (old?.status === 'cancelled' && old.cancelledByEdit === true) { await ref.set({...jobFields(cfg, id, cust, v, day), cancelledByEdit: false, cancelledReason: null}); made = true; }
    }
    if (!made) continue;
    created++;
    const regular = cust.regular?.[plateKey(v.plate)];
    if (regular?.captainId) {
      try { await s.db.runTransaction(tx => planOne(s, tx, ref, regular.captainId, {plannedMinute: regular.minute ?? null, by: 'regular', sibling: true})); }
      catch (e) { /* the Captain can't take it (paused, closed): it waits in the list for the admin */ }
    }
  }
  return created;
}

// 16 Dec 2026 (Aman: "it should get in the calendar for the entire month"): jobs are made
// PLAN_DAYS ahead, so a monthly customer's whole month shows on the planner and in the Captain
// app. Runs from the 5-minute sweep but does the month only once a day.
export const PLAN_DAYS = 30;
export async function generatePayrollMonth(s, {force = false} = {}) {
  const today = istDay(s.now()), through = addDays(today, PLAN_DAYS);
  const ref = s.db.doc('privateConfig/payroll'), done = (await ref.get()).data()?.generatedThrough;
  if (!force && done && done >= through) return {created: 0};
  let created = 0;
  for (let day = done && done >= today && !force ? addDays(done, 1) : today; day <= through; day = addDays(day, 1)) created += (await generatePayrollDay(s, day)).created;
  await ref.set({generatedThrough: through}, {merge: true});
  return {created};
}

// After an admin adds or edits a customer: their next PLAN_DAYS days at once.
async function generateCustomerMonth(s, cfg, id) {
  const cust = (await s.db.doc(`payrollCustomers/${id}`).get()).data();
  if (!cust || cfg.operatingModel !== 'payroll') return 0;
  const today = istDay(s.now());
  let created = 0;
  for (let i = 0; i <= PLAN_DAYS; i++) created += await generateCustomerDay(s, cfg, id, cust, addDays(today, i));
  return created;
}

// 15 Dec 2026 (Aman): the planner warns when a job goes to a Captain outside their area.
// A Captain's area: societies the admin gave them, other places (by name, or within 3 km of a
// mapped place) and their own map area from the Captain app. No area saved = no warning.
const PLACE_KM = 3;
export function captainArea(c) {
  const places = c.adminArea?.places ?? [];
  return {hasArea: !!(c.societyIds?.length || places.length || hasArea(c)), societyIds: c.societyIds ?? [], places, mapped: hasArea(c)};
}
export function coversJob(c, o, cfg) {
  const a = captainArea(c);
  if (!a.hasArea) return true;
  if (o.societyId && a.societyIds.includes(o.societyId)) return true;
  const society = (cfg.societies ?? []).find(x => x.id === o.societyId);
  const at = validPosition(o.coverageLocation) ? o.coverageLocation : validPosition(o.vehiclePosition) ? o.vehiclePosition : validPosition(society?.location) ? society.location : null;
  if (at && covers(c, at)) return true;
  const name = String(o.societyName ?? '').trim().toLowerCase();
  return a.places.some(p => {
    const label = String(p.label ?? '').trim().toLowerCase();
    const head = label.split(',')[0].trim();
    if (name && label && (label.includes(name) || (head.length >= 3 && name.includes(head)))) return true;
    return at && validPosition(p) && metresBetween(p, at) <= PLACE_KM * 1000;
  });
}

export async function getPayrollDay(s, auth, data) {
  await requireCaptainReviewer(s, auth);
  await requirePayrollModel(s);
  if (!isDay(data?.day)) fail('invalid-argument', 'Choose a date.');
  // Only today and future days get new jobs; past days are shown as they were.
  if (data.day >= istDay(s.now())) await generatePayrollDay(s, data.day);
  const [jobs, captains, leave, app, cfg] = await Promise.all([
    s.db.collection('orders').where('day', '==', data.day).where('operatingModel', '==', 'payroll').limit(500).get(),
    s.db.collection('captains').where('employment', '==', 'payroll').limit(100).get(),
    s.db.collection('payrollLeave').where('day', '==', data.day).limit(100).get(),
    s.db.collection('orders').where('day', '==', data.day).limit(1000).get(),
    config(s),
  ]);
  const working = captains.docs.filter(d => d.data().approved === true && !d.data().deactivated);
  const off = new Set(leave.docs.map(d => d.data().captainId));
  // 15 Dec 2026 (Aman): paid Customer app bookings for the day show on the planner too.
  const appJobs = app.docs.filter(d => isAppBooking(d.data()) && APP_PLANNER.includes(d.data().status));
  return {
    day: data.day,
    // 15 Dec 2026: only Captains who can work (approved, not closed); paused ones are shown greyed,
    // and ones added in admin who have not signed in yet are marked so the admin knows.
    captains: working.map(d => ({id: d.id, name: d.data().name ?? 'Captain', onLeave: off.has(d.id),
      paused: !!d.data().pausedAt || d.data().workStatus === 'blocked', pendingSignIn: d.data().pendingSignIn === true,
      hasArea: captainArea(d.data()).hasArea,
      areaLabel: [...(d.data().societyIds ?? []).map(id => (cfg.societies ?? []).find(x => x.id === id)?.name).filter(Boolean), ...(d.data().adminArea?.places ?? []).map(p => p.label)].slice(0, 3).join(', ') || d.data().serviceArea?.label || ''})),
    jobs: [...jobs.docs, ...appJobs].map(d => plannerJob(d, working, cfg)),
  };
}

// One job as the planner shows it.
function plannerJob(d, working, cfg) {
  const o = d.data(), fromApp = o.operatingModel !== 'payroll';
  return {id: d.id, day: o.day, status: o.status, captainId: o.captainId ?? null, customerName: o.customerFirstName,
    source: fromApp ? 'app' : 'plan', ...(fromApp ? {pricePaise: o.pricePaise ?? null, planVisit: o.planVisit ?? null, assignedBy: o.assignedBy ?? null} : {}), plate: o.plate, vehicleName: o.vehicleName,
    societyName: o.societyName, tower: o.tower, parking: o.parking, washKind: o.washKind, startHour: o.startHour, endHour: o.endHour,
    plannedHour: o.plannedHour ?? null, arrivedAt: millis(o.arrivedAt) || null, finishedAt: millis(o.finishedAt) || null,
    carriedFrom: o.carriedFrom ?? null, lateAlerted: o.lateAlerted === true,
    level: parkingLevel(o.parking), planSeq: o.planSeq ?? null, plannedMinute: o.plannedMinute ?? null,
    // 16 Dec 2026: a monthly job (one visit of a series) and the customer's wash days (1 = Mon).
    recurring: !!seriesKey(o), weekdays: o.planWeekdays ?? o.plan?.weekdays ?? null,
    planVisits: o.planVisits ?? null,
    // Captains whose area covers this job (the planner warns before giving it to anyone else).
    coveredBy: working.filter(c => coversJob(c.data(), o, cfg)).map(c => c.id)};
}

// 16 Dec 2026 (Aman): one Captain's whole month on the admin planner, so a monthly job placed
// on them can be seen filling every wash day. month: 'YYYY-MM'.
export async function getCaptainMonth(s, auth, data) {
  await requireCaptainReviewer(s, auth);
  await requirePayrollModel(s);
  if (!isMonth(data?.month)) fail('invalid-argument', 'Choose a month.');
  const captainId = docId(data.captainId, 'Captain');
  const [cap, jobs, leave, cfg] = await Promise.all([
    s.db.doc(`captains/${captainId}`).get(),
    s.db.collection('orders').where('captainId', '==', captainId).limit(1500).get(),
    s.db.collection('payrollLeave').where('captainId', '==', captainId).limit(400).get(),
    config(s),
  ]);
  if (!cap.exists) fail('not-found', 'This Captain no longer exists.');
  const working = [cap];
  return {
    month: data.month,
    captain: {id: cap.id, name: cap.data().name ?? 'Captain'},
    leaveDays: leave.docs.map(d => d.data().day).filter(day => typeof day === 'string' && day.startsWith(data.month)),
    jobs: jobs.docs.filter(d => typeof d.data().day === 'string' && d.data().day.startsWith(data.month) && d.data().status !== 'cancelled')
      .map(d => plannerJob(d, working, cfg)).sort((a, b) => a.day.localeCompare(b.day) || (a.plannedMinute ?? a.startHour * 60) - (b.plannedMinute ?? b.startHour * 60)),
  };
}

const unstarted = o => ['planned', 'onTheWay'].includes(o.status) && !o.arrivedAt;
const APP_PLANNER = ['scheduled', 'searching', 'onTheWay', 'washing', 'photosReady', 'approved', 'disputed', 'cancelled'];
const appUnstarted = o => isAppBooking(o) && ['searching', 'onTheWay'].includes(o.status) && !o.arrivedAt;
const appScheduled = o => isAppBooking(o) && o.status === 'scheduled';

// Drag-and-drop calls this: captainId null puts the job back in the unassigned column.
// plannedHour is where the job was dropped on the Captain's calendar (a target, not a lock).
export async function assignPayrollJob(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth);
  const orderId = docId(data.orderId, 'job'), captainId = data.captainId ? docId(data.captainId, 'Captain') : null;
  // 15 Dec 2026 (audit A06/A09): minute-level planning. plannedMinute (0-1439) wins; plannedHour still works.
  const plannedMinute = data.plannedMinute !== undefined && data.plannedMinute !== null ? data.plannedMinute
    : data.plannedHour !== undefined && data.plannedHour !== null ? (Number.isInteger(data.plannedHour) ? data.plannedHour * 60 : -1) : null;
  if (plannedMinute !== null && (!Number.isInteger(plannedMinute) || plannedMinute < 0 || plannedMinute > 1439)) fail('invalid-argument', 'Drop the job on a time.');
  const ref = s.db.doc(`orders/${orderId}`);
  await s.db.runTransaction(tx => planOne(s, tx, ref, captainId, {plannedMinute, by: reviewer.email}));
  // 16 Dec 2026 (Aman): a monthly job placed on a Captain's calendar fills the whole month: every
  // later visit of the same plan (the customer's chosen days) goes to the same Captain and time.
  if (data.series === true) return {ok: true, ...await assignSeries(s, ref, captainId, plannedMinute, reviewer.email)};
  return {ok: true};
}

// One job onto a Captain (or back to the list) inside a transaction. With `sibling` (a later
// visit of a monthly series) problems skip that day instead of failing: returns 'leave',
// 'started', 'busy' or true.
async function planOne(s, tx, ref, captainId, {plannedMinute, by, sibling = false}) {
  const plannedHour = plannedMinute === null || plannedMinute === undefined ? null : Math.floor(plannedMinute / 60);
  const o = (await tx.get(ref)).data();
  if (o && o.operatingModel !== 'payroll') {
    if (sibling && !(appUnstarted(o) || appScheduled(o))) return 'started';
    if (sibling && captainId) {
      const leave = await tx.get(s.db.doc(`payrollLeave/${captainId}_${o.day}`));
      if (leave.exists) return 'leave';
    }
    await assignAppBooking(s, tx, ref, o, captainId, {plannedHour, plannedMinute, by});
    return true;
  }
  if (o?.operatingModel !== 'payroll') fail('not-found', 'This payroll job no longer exists.');
  if (!unstarted(o)) { if (sibling) return 'started'; fail('failed-precondition', 'The Captain has already started this job.'); }
  const next = captainId ? await tx.get(s.db.doc(`captains/${captainId}`)) : null;
  const leave = captainId ? await tx.get(s.db.doc(`payrollLeave/${captainId}_${o.day}`)) : null;
  const previous = o.captainId && o.captainId !== captainId ? await tx.get(s.db.doc(`captains/${o.captainId}`)) : null;
  const c = next?.data();
  if (captainId && !c) fail('not-found', 'This Captain no longer exists.');
  if (captainId && c.employment !== 'payroll') fail('failed-precondition', 'Only payroll Captains can be planned.');
  if (captainId && (c.approved !== true || c.deactivated)) fail('failed-precondition', 'This Captain is not active. Choose another Captain.');
  if (captainId && (c.pausedAt || c.workStatus === 'blocked')) fail('failed-precondition', 'This Captain is paused. Resume them on Captains first.');
  if (captainId && leave.exists) { if (sibling) return 'leave'; fail('failed-precondition', 'This Captain is on leave that day.'); }
  applyAssignment(tx, ref, o, captainId ? {id: captainId, ...c} : null, previous);
  tx.update(ref, captainId ? {plannedHour, plannedMinute, planSeq: null, plannedBy: by} : {plannedHour: null, plannedMinute: null, planSeq: null, plannedBy: by});
  return true;
}

// ---------- monthly series (16 Dec 2026, Aman) ----------
// A monthly job is one visit of a series: an admin customer's car on their wash days
// (payrollCustomerId + plate), or a Customer app monthly plan (planId). Placing or moving one
// visit on a Captain with `series` moves every later visit in the next SERIES_DAYS days that has
// not started. Days the Captain is on leave are skipped (they stay where they were).
export const SERIES_DAYS = 31;
export const seriesKey = o => o?.planId && (o.planVisits ?? 0) > 1 ? ['planId', o.planId] : o?.payrollCustomerId ? ['payrollCustomerId', o.payrollCustomerId] : null;
export async function assignSeries(s, ref, captainId, plannedMinute, by) {
  const o = (await ref.get()).data(), key = seriesKey(o);
  if (!key) return {series: 0, skipped: []};
  const last = addDays(o.day, SERIES_DAYS);
  const all = await s.db.collection('orders').where(key[0], '==', key[1]).limit(300).get();
  const later = all.docs.filter(d => {
    const x = d.data();
    return d.id !== ref.id && x.day > o.day && x.day <= last && x.status !== 'cancelled' && (key[0] !== 'payrollCustomerId' || plateKey(x.plate ?? '') === plateKey(o.plate ?? ''));
  }).sort((a, b) => a.data().day.localeCompare(b.data().day));
  let series = 0; const skipped = [];
  for (const d of later) {
    try {
      const r = await s.db.runTransaction(tx => planOne(s, tx, d.ref, captainId, {plannedMinute, by, sibling: true}));
      if (r === true) series++; else if (r === 'leave') skipped.push(d.data().day);
    } catch (e) { skipped.push(d.data().day); }
  }
  // New days of an admin customer's plan are created already planned for this Captain and time.
  if (key[0] === 'payrollCustomerId') {
    const custRef = s.db.doc(`payrollCustomers/${key[1]}`);
    await s.db.runTransaction(async tx => {
      const cust = (await tx.get(custRef)).data();
      if (!cust) return;
      const regular = {...(cust.regular ?? {})}, plate = plateKey(o.plate ?? '');
      if (captainId) regular[plate] = {captainId, minute: plannedMinute ?? null}; else delete regular[plate];
      // regularCaptains lets a Captain's first sign-in (temporary id -> real id) find these.
      tx.update(custRef, {regular, regularCaptains: [...new Set(Object.values(regular).map(r => r.captainId))], updatedAt: stamp()});
    }).catch(() => {});
  }
  return {series, skipped};
}

// 15 Dec 2026 (Aman): an admin moves a paid app booking between payroll Captains, or sends it back
// to be offered to marketplace Captains (then it is not auto-assigned again). The customer's
// booking, payment and refund rules are unchanged.
async function assignAppBooking(s, tx, ref, o, captainId, {plannedHour, plannedMinute, by: who}) {
  // 16 Dec 2026: a later visit of a paid monthly plan (status `scheduled`) can be planned ahead;
  // it keeps waiting as `scheduled` and goes straight to that Captain when its day comes.
  const scheduled = appScheduled(o);
  if (!appUnstarted(o) && !scheduled) fail('failed-precondition', o.arrivedAt || ['washing', 'photosReady', 'approved'].includes(o.status) ? 'The Captain has already started this job.' : 'This booking can no longer be moved.');
  const next = captainId ? await tx.get(s.db.doc(`captains/${captainId}`)) : null;
  const leave = captainId ? await tx.get(s.db.doc(`payrollLeave/${captainId}_${o.day}`)) : null;
  const previous = o.captainId && o.captainId !== captainId ? await tx.get(s.db.doc(`captains/${o.captainId}`)) : null;
  const offers = await tx.get(s.db.collection('jobOffers').where('orderId', '==', ref.id));
  const c = next?.data();
  if (captainId && !c) fail('not-found', 'This Captain no longer exists.');
  if (captainId && c.employment !== 'payroll') fail('failed-precondition', 'Only payroll Captains can be planned.');
  if (captainId && (c.approved !== true || c.deactivated)) fail('failed-precondition', 'This Captain is not active. Choose another Captain.');
  if (captainId && (c.pausedAt || c.workStatus === 'blocked')) fail('failed-precondition', 'This Captain is paused. Resume them on Captains first.');
  if (captainId && leave.exists) fail('failed-precondition', 'This Captain is on leave that day.');
  const by = String(who).includes('@') ? 'admin:' + who : who;
  if (previous?.exists) tx.update(previous.ref, {activeJobCount: Math.max(0, (previous.data().activeJobCount ?? 1) - 1), updatedAt: stamp()});
  if (captainId) {
    if (o.captainId !== captainId) {
      tx.update(ref, {...assignmentFields(captainId, c, by), ...(scheduled ? {status: 'scheduled'} : {})});
      tx.update(next.ref, {activeJobCount: (c.activeJobCount ?? 0) + 1, updatedAt: stamp()});
    }
    tx.update(ref, {plannedHour, plannedMinute, planSeq: null, plannedBy: who, updatedAt: stamp()});
    for (const f of offers.docs) if (f.data().status === 'pending') tx.update(f.ref, {status: 'withdrawn', closedReason: 'assigned', updatedAt: stamp()});
  } else {
    tx.update(ref, {captainId: null, captain: null, capacityCaptainId: null, captainEmployment: FieldValue.delete(), status: scheduled ? 'scheduled' : 'searching', autoAssign: false,
      assignedBy: by, plannedHour: null, plannedMinute: null, planSeq: null, plannedBy: who, updatedAt: stamp()});
  }
  tx.create(ref.collection('events').doc(), {type: captainId ? 'captainAssigned' : 'captainUnassigned', captainId: captainId ?? null, by, createdAt: stamp()});
}

function applyAssignment(tx, ref, o, captain, previousSnap) {
  if (o.captainId === (captain?.id ?? null)) return;
  if (previousSnap?.exists) tx.update(previousSnap.ref, {activeJobCount: Math.max(0, (previousSnap.data().activeJobCount ?? 1) - 1), updatedAt: stamp()});
  if (captain) {
    tx.update(ref, {captainId: captain.id, captain: {id: captain.id, name: (captain.name ?? 'Captain').split(' ')[0], rating: captain.rating ?? 0, washes: captain.completedWashes ?? 0},
      status: 'onTheWay', assignedAt: stamp(), updatedAt: stamp()});
    tx.update(ref.firestore.doc(`captains/${captain.id}`), {activeJobCount: (captain.activeJobCount ?? 0) + 1, updatedAt: stamp()});
  } else {
    tx.update(ref, {captainId: null, captain: null, status: 'planned', updatedAt: stamp()});
  }
}

// ---------- smart plan (10 Dec 2026, Aman) ----------
// Keeps each Captain's walking short: jobs are grouped by society, then parking level
// (finish every car in B3 before going up to B2), then tower and parking spot. Whole
// groups go to one Captain, balancing how many jobs each Captain has. A simple, explainable
// rule set, not a learned model; admins can still drag anything afterwards.

// "B3-42", "b3 / 42", "Basement 3", "-3" -> "B3"; "G-12", "Ground" -> "G"; "Stilt 4" -> "S"; "P2-10" -> "P2".
export function parkingLevel(parking) {
  const t = String(parking ?? '').trim().toLowerCase();
  if (!t) return '';
  let m = t.match(/^(?:basement|base|b)\s*-?\s*(\d+)/) || t.match(/^-\s*(\d+)/);
  if (m) return 'B' + Number(m[1]);
  if (/^(?:ground|g\b|g\s*-|g\d|gf)/.test(t)) return 'G';
  if (/^(?:stilt|s\b|s\s*-)/.test(t)) return 'S';
  m = t.match(/^(?:podium|p|level|l|floor|f)\s*-?\s*(\d+)/);
  if (m) return 'P' + Number(m[1]);
  return '';
}
// Deepest basement first, then ground/stilt, then podium levels upward.
const levelRank = l => l.startsWith('B') ? -Number(l.slice(1)) : l === 'G' ? 0 : l === 'S' ? 0.5 : l.startsWith('P') ? Number(l.slice(1)) : 99;
const spot = p => Number(String(p ?? '').match(/(\d+)\D*$/)?.[1] ?? 0);

export function smartPlan(jobs, captains, {minutesPerJob = 20} = {}) {
  const fixedIds = new Set(captains.flatMap(c => (c.existing ?? []).map(j => j.id)));
  const groups = new Map();
  for (const j of jobs) {
    const level = parkingLevel(j.parking), key = `${j.societyName ?? ''}|${level}`;
    if (!groups.has(key)) groups.set(key, {key, societyName: j.societyName ?? '', level, jobs: []});
    groups.get(key).jobs.push(j);
  }
  const order = (a, b) => (a.startHour ?? 0) - (b.startHour ?? 0);
  const list = [...groups.values()].map(g => ({...g, start: Math.min(...g.jobs.map(j => j.startHour ?? 0))}))
    .sort((a, b) => b.jobs.length - a.jobs.length || a.start - b.start);
  const load = new Map(captains.map(c => [c.id, c.existing?.length ?? 0]));
  const societies = new Map(captains.map(c => [c.id, new Set((c.existing ?? []).map(j => j.societyName))]));
  const plan = new Map(captains.map(c => [c.id, [...(c.existing ?? [])]]));
  for (const g of list) {
    if (!captains.length) break;
    // Fewest jobs wins; a Captain already working in this society gets a 2-job head start.
    const best = [...captains].sort((a, b) => (load.get(a.id) - (societies.get(a.id).has(g.societyName) ? 2 : 0)) - (load.get(b.id) - (societies.get(b.id).has(g.societyName) ? 2 : 0)))[0];
    plan.get(best.id).push(...g.jobs); load.set(best.id, load.get(best.id) + g.jobs.length); societies.get(best.id).add(g.societyName);
  }
  const out = [];
  for (const [captainId, mine] of plan) {
    // Route: by society, then deepest level first, then tower and spot; groups that open earlier go first.
    const firstStart = new Map();
    for (const j of mine) { const k = `${j.societyName}|${parkingLevel(j.parking)}`; firstStart.set(k, Math.min(firstStart.get(k) ?? 99, j.startHour ?? 0)); }
    mine.sort((a, b) => {
      const ka = `${a.societyName}|${parkingLevel(a.parking)}`, kb = `${b.societyName}|${parkingLevel(b.parking)}`;
      return firstStart.get(ka) - firstStart.get(kb) || String(a.societyName).localeCompare(String(b.societyName)) ||
        levelRank(parkingLevel(a.parking)) - levelRank(parkingLevel(b.parking)) || String(a.tower ?? '').localeCompare(String(b.tower ?? '')) ||
        spot(a.parking) - spot(b.parking) || order(a, b);
    });
    // 15 Dec 2026 (audit A08): a job the Captain already has at a set time keeps that time.
    // New jobs fill the free gaps around them, never before the customer's window opens.
    const fixed = mine.filter(j => fixedIds.has(j.id) && Number.isInteger(j.plannedMinute)).map(j => [j.plannedMinute, j.plannedMinute + minutesPerJob]);
    const free = at => { for (const [a, b] of fixed) if (at < b && at + minutesPerJob > a) return b; return null; };
    let clock = Math.min(...mine.map(j => (j.startHour ?? 6) * 60), 24 * 60);
    const timed = [];
    for (const j of mine) {
      if (fixedIds.has(j.id) && Number.isInteger(j.plannedMinute)) { timed.push({j, at: j.plannedMinute, kept: true}); continue; }
      clock = Math.max(clock, (j.startHour ?? 0) * 60);
      for (let next = free(clock); next !== null; next = free(clock)) clock = next;
      timed.push({j, at: clock, kept: false});
      fixed.push([clock, clock + minutesPerJob]);
      clock += minutesPerJob;
    }
    timed.sort((a, b) => a.at - b.at).forEach(({j, at, kept}, i) => {
      if (kept && j.planSeq === i + 1) return;
      out.push({id: j.id, captainId, planSeq: i + 1, plannedMinute: at, plannedHour: Math.min(23, Math.floor(at / 60)), late: j.endHour != null && at + minutesPerJob > j.endHour * 60, kept});
    });
  }
  return out;
}

export async function smartPlanPayrollDay(s, auth, data) {
  const reviewer = await requireCaptainReviewer(s, auth);
  await requirePayrollModel(s);
  if (!isDay(data?.day)) fail('invalid-argument', 'Choose a date.');
  const everyone = data.replanAll === true, only = Array.isArray(data.captainIds) ? new Set(data.captainIds.map(id => docId(id, 'Captain'))) : null;
  const minutesPerJob = Number.isInteger(data.minutesPerJob) && data.minutesPerJob >= 5 && data.minutesPerJob <= 120 ? data.minutesPerJob : 20;
  const [jobs, captains, leave] = await Promise.all([
    s.db.collection('orders').where('day', '==', data.day).where('operatingModel', '==', 'payroll').limit(500).get(),
    s.db.collection('captains').where('employment', '==', 'payroll').limit(100).get(),
    s.db.collection('payrollLeave').where('day', '==', data.day).limit(100).get(),
  ]);
  const off = new Set(leave.docs.map(d => d.data().captainId));
  const working = captains.docs.filter(c => c.data().approved === true && !c.data().deactivated && !c.data().pausedAt && !off.has(c.id) && c.data().workStatus !== 'blocked' && (!only || only.has(c.id)));
  if (!working.length) fail('failed-precondition', 'No payroll Captain is free that day.');
  const all = jobs.docs.map(d => ({id: d.id, ...d.data()})).filter(o => unstarted(o));
  const ids = new Set(working.map(c => c.id));
  const toPlan = all.filter(o => !o.captainId || (everyone && ids.has(o.captainId)));
  // 15 Dec 2026: paid app bookings already with a payroll Captain stay with them; they only
  // take up their place in that Captain's day.
  const appKept = (await s.db.collection('orders').where('day', '==', data.day).limit(1000).get()).docs
    .map(d => ({id: d.id, ...d.data()})).filter(o => appUnstarted(o) && ids.has(o.captainId));
  const keep = [...all.filter(o => o.captainId && !toPlan.includes(o)), ...appKept];
  const result = smartPlan(toPlan, working.map(c => ({id: c.id, existing: keep.filter(o => o.captainId === c.id)})), {minutesPerJob});
  const byId = new Map([...all, ...appKept].map(o => [o.id, o])), caps = new Map(working.map(c => [c.id, c]));
  // One transaction per Captain keeps each write small; job counts are recomputed from the plan.
  for (const c of working) {
    const mine = result.filter(r => r.captainId === c.id);
    if (!mine.length) continue;
    await s.db.runTransaction(async tx => {
      const fresh = await Promise.all(mine.map(r => tx.get(s.db.doc(`orders/${r.id}`))));
      const capSnap = await tx.get(s.db.doc(`captains/${c.id}`));
      const prevIds = [...new Set(fresh.map(f => f.data()?.captainId).filter(id => id && id !== c.id))];
      const prevSnaps = await Promise.all(prevIds.map(id => tx.get(s.db.doc(`captains/${id}`))));
      let active = capSnap.data()?.activeJobCount ?? 0;
      const dec = new Map();
      fresh.forEach((f, i) => {
        const o = f.data(), r = mine[i];
        if (!o || !unstarted(o)) return;
        if (o.captainId !== c.id) {
          if (o.captainId) dec.set(o.captainId, (dec.get(o.captainId) ?? 0) + 1);
          active++;
          tx.update(f.ref, {captainId: c.id, captain: {id: c.id, name: (caps.get(c.id).data().name ?? 'Captain').split(' ')[0], rating: caps.get(c.id).data().rating ?? 0, washes: caps.get(c.id).data().completedWashes ?? 0},
            status: 'onTheWay', assignedAt: stamp()});
        }
        tx.update(f.ref, r.kept ? {planSeq: r.planSeq, updatedAt: stamp()} : {planSeq: r.planSeq, plannedMinute: r.plannedMinute, plannedHour: r.plannedHour, plannedBy: 'smart plan · ' + reviewer.email, updatedAt: stamp()});
      });
      tx.update(capSnap.ref, {activeJobCount: active, updatedAt: stamp()});
      for (const p of prevSnaps) if (p.exists) tx.update(p.ref, {activeJobCount: Math.max(0, (p.data().activeJobCount ?? 0) - (dec.get(p.id) ?? 0)), updatedAt: stamp()});
    });
  }
  const summary = working.map(c => ({id: c.id, name: c.data().name ?? 'Captain', jobs: result.filter(r => r.captainId === c.id).length,
    places: [...new Set(result.filter(r => r.captainId === c.id).map(r => { const o = byId.get(r.id); return [o.societyName, parkingLevel(o.parking)].filter(Boolean).join(' '); }))]}));
  const lateJobs = result.filter(r => r.late && !r.kept).map(r => { const o = byId.get(r.id); return `${o.customerFirstName ?? ''} ${o.plate ?? ''}`.trim(); });
  return {planned: toPlan.length, late: lateJobs.length, lateJobs, captains: summary};
}

// ---------- reassignment, leave and missed jobs ----------
// Picks the payroll Captain with the fewest jobs that day who is not on leave and not excluded.
async function pickCaptain(s, day, exclude) {
  const [captains, leave, jobs] = await Promise.all([
    s.db.collection('captains').where('employment', '==', 'payroll').limit(100).get(),
    s.db.collection('payrollLeave').where('day', '==', day).limit(100).get(),
    s.db.collection('orders').where('day', '==', day).where('operatingModel', '==', 'payroll').limit(500).get(),
  ]);
  const off = new Set([...leave.docs.map(d => d.data().captainId), ...exclude]);
  const load = new Map();
  for (const j of jobs.docs) if (j.data().captainId) load.set(j.data().captainId, (load.get(j.data().captainId) ?? 0) + 1);
  const free = captains.docs.filter(c => c.data().approved && !off.has(c.id) && !['blocked'].includes(c.data().workStatus))
    .sort((a, b) => (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0));
  return free[0] ? {id: free[0].id, ...free[0].data()} : null;
}

// Same day first: another payroll Captain. If nobody is free, the job moves to the next day.
export async function reassignPayrollJob(s, orderId, {reason, excludeCaptainId}) {
  const ref = s.db.doc(`orders/${orderId}`);
  const o = (await ref.get()).data();
  if (!o || o.operatingModel !== 'payroll' || !unstarted(o)) return {outcome: 'skipped'};
  const sameDayOpen = s.now() < millis(o.workdayEndAt);
  const other = sameDayOpen ? await pickCaptain(s, o.day, [excludeCaptainId ?? o.captainId].filter(Boolean)) : null;
  if (other) {
    await s.db.runTransaction(async tx => {
      const fresh = (await tx.get(ref)).data();
      const prev = fresh.captainId ? await tx.get(s.db.doc(`captains/${fresh.captainId}`)) : null;
      if (!unstarted(fresh)) return;
      applyAssignment(tx, ref, fresh, other, prev);
      tx.update(ref, {reassignedFrom: fresh.captainId ?? null, reassignReason: reason});
    });
    await alert(s, {kind: 'reassigned', orderId, key: `${orderId}_${other.id}`, day: o.day, message: `${o.customerFirstName} (${o.plate}) moved to ${other.name ?? 'another Captain'}: ${reason}.`});
    return {outcome: 'reassigned', captainId: other.id};
  }
  const moved = await moveToNextDay(s, orderId, reason);
  return {outcome: 'nextDay', orderId: moved};
}

async function moveToNextDay(s, orderId, reason) {
  const ref = s.db.doc(`orders/${orderId}`);
  const cfg = await config(s);
  let newId = null, o = null, merged = null;
  await s.db.runTransaction(async tx => {
    o = (await tx.get(ref)).data();
    if (!o || !unstarted(o)) return;
    const day = nextDay(o.day), society = (cfg.societies ?? []).find(x => x.id === o.societyId);
    newId = `${orderId.replace(/_c\d+$/, '')}_c${(o.carryCount ?? 0) + 1}`;
    // 15 Dec 2026 (audit A12): if this vehicle already has a wash planned the next day, do not
    // add a second visit; the missed job is closed and the admin is told.
    const regular = o.payrollCustomerId && o.plate ? await tx.get(s.db.doc(`orders/${jobId(o.payrollCustomerId, o.plate, day)}`)) : null;
    if (regular?.exists && !['cancelled', 'missed'].includes(regular.data().status)) {
      const prevCap = o.captainId ? await tx.get(s.db.doc(`captains/${o.captainId}`)) : null;
      if (prevCap?.exists) tx.update(prevCap.ref, {activeJobCount: Math.max(0, (prevCap.data().activeJobCount ?? 1) - 1), updatedAt: stamp()});
      tx.update(ref, {status: 'missed', missedReason: reason, missedAt: stamp(), carriedTo: regular.id, mergedIntoNextVisit: true, updatedAt: stamp()});
      newId = null; merged = regular.id;
      return;
    }
    const prev = o.captainId ? await tx.get(s.db.doc(`captains/${o.captainId}`)) : null;
    if (prev?.exists) tx.update(prev.ref, {activeJobCount: Math.max(0, (prev.data().activeJobCount ?? 1) - 1), updatedAt: stamp()});
    tx.update(ref, {status: 'missed', missedReason: reason, missedAt: stamp(), carriedTo: newId, updatedAt: stamp()});
    const start = istMillis(day, o.startHour), finish = istMillis(day, o.endHour);
    // The copy keeps the same Captain unassigned so admin (or the planner) chooses again.
    const {captainId, captain, arrivedAt, assignedAt, lateAlerted, reassignedFrom, reassignReason, carriedTo, ...rest} = o;
    tx.create(s.db.doc(`orders/${newId}`), {...rest, day, status: 'planned', captainId: null, captain: null, carriedFrom: orderId, carryCount: (o.carryCount ?? 0) + 1,
      slotStart: Timestamp.fromMillis(start), slotEnd: Timestamp.fromMillis(finish), lastSlotEnd: Timestamp.fromMillis(finish),
      workdayEndAt: Timestamp.fromMillis(istMillis(day, 0) + workdayEnd(cfg, society, o) * 3600000), evidence: {}, createdAt: stamp(), updatedAt: stamp()});
  });
  if (newId) await alert(s, {kind: 'movedNextDay', orderId: newId, day: nextDay(o.day), message: `${o.customerFirstName} (${o.plate}) moved to ${nextDay(o.day)}: ${reason}. Tell the customer on WhatsApp.`});
  if (merged) await alert(s, {kind: 'movedNextDay', orderId, day: nextDay(o.day), message: `${o.customerFirstName} (${o.plate}) was missed: ${reason}. A wash is already planned for ${nextDay(o.day)}, so no extra visit was added. Tell the customer on WhatsApp.`});
  return newId ?? merged;
}

// Captain app: "Can't do this job".
export async function payrollCantDo(s, auth, data) {
  if (!auth?.uid) fail('unauthenticated', 'Sign in again.');
  const orderId = docId(data.orderId, 'job'), reason = text(data.reason ?? 'Captain could not do it', 2, 200, 'the reason');
  const o = (await s.db.doc(`orders/${orderId}`).get()).data();
  const app = o && isAppBooking(o) && o.captainEmployment === 'payroll';
  if ((o?.operatingModel !== 'payroll' && !app) || o.captainId !== auth.uid) fail('permission-denied', 'This job is not yours.');
  if (app ? (o.status !== 'onTheWay' || o.arrivedAt) : !unstarted(o)) fail('failed-precondition', 'You have already started this job.');
  if (app) {
    await alert(s, {kind: 'cantDo', orderId, key: `${orderId}_${auth.uid}`, day: o.day, message: `${o.captain?.name ?? 'Captain'} can't do app booking ${o.ref ?? ''} (${o.plate}): ${reason}. It was sent to another Captain.`});
    await releaseAppBooking(s, orderId, {captainId: auth.uid, reason: `Captain said: ${reason}`});
    const now = (await s.db.doc(`orders/${orderId}`).get()).data();
    return now?.captainId ? {outcome: 'reassigned', captainId: now.captainId} : {outcome: 'offered'};
  }
  await alert(s, {kind: 'cantDo', orderId, key: `${orderId}_${auth.uid}`, day: o.day, message: `${o.captain?.name ?? 'Captain'} can't do ${o.customerFirstName} (${o.plate}): ${reason}.`});
  return reassignPayrollJob(s, orderId, {reason: `Captain said: ${reason}`, excludeCaptainId: auth.uid});
}

// Admin marks a Captain on leave for a day; their unstarted jobs that day are reassigned.
export async function setPayrollLeave(s, auth, data) {
  await requireCaptainReviewer(s, auth);
  const captainId = docId(data.captainId, 'Captain');
  if (!isDay(data.day)) fail('invalid-argument', 'Choose a date.');
  const ref = s.db.doc(`payrollLeave/${captainId}_${data.day}`);
  if (data.onLeave !== true) { await ref.delete(); return {reassigned: 0}; }
  await ref.set({captainId, day: data.day, createdAt: stamp()});
  const jobs = await s.db.collection('orders').where('captainId', '==', captainId).where('day', '==', data.day).limit(100).get();
  let reassigned = 0;
  for (const j of jobs.docs) {
    if (j.data().operatingModel === 'payroll' && unstarted(j.data())) {
      await reassignPayrollJob(s, j.id, {reason: 'Captain on leave', excludeCaptainId: captainId});
      reassigned++;
    } else if (await releaseAppBooking(s, j.id, {captainId, reason: 'Captain on leave'})) reassigned++;
  }
  return {reassigned};
}

// Runs every 5 minutes from maintainBookings.
//  - window passed and not arrived: one "late" alert to admin (the Captain sees warnings in the app)
//  - workday over and not finished: the job is missed and moves to the next day, with an alert
export async function sweepPayrollJobs(s) {
  const cfg = await config(s);
  if (cfg.operatingModel !== 'payroll') return {late: 0, missed: 0};
  const today = istDay(s.now());
  // Tomorrow's jobs are created a day ahead so Captains can see them.
  await generatePayrollDay(s, today);
  await generatePayrollDay(s, nextDay(today));
  await generatePayrollMonth(s);
  const open = await s.db.collection('orders').where('operatingModel', '==', 'payroll').where('status', 'in', ['planned', 'onTheWay', 'washing']).where('day', 'in', daysAround(s.now(), 6, 0)).limit(500).get();
  let late = 0, missed = 0;
  for (const d of open.docs) {
    const o = d.data();
    if (millis(o.workdayEndAt) <= s.now()) {
      if (o.status === 'washing') continue; // started: let the Captain finish, never move a half-done wash
      await moveToNextDay(s, d.id, 'not finished by the end of the workday');
      missed++;
    } else if (!o.lateAlerted && !o.arrivedAt && millis(o.slotEnd) <= s.now()) {
      await d.ref.update({lateAlerted: true, updatedAt: stamp()});
      await alert(s, {kind: 'late', orderId: d.id, day: o.day, message: `${o.customerFirstName} (${o.plate}) is past its ${o.startHour}:00 to ${o.endHour}:00 window and not started${o.captain ? ` (${o.captain.name})` : ', no Captain assigned'}. It still counts if done today.`});
      late++;
    }
  }
  return {late, missed};
}

// Captain app, payroll Captains only: after the four before photos (and again after the four
// after photos) the app opens the customer's WhatsApp chat with this message ready and the
// Captain taps Send. The message carries a private link to the FIRST photo of that set; WhatsApp
// shows the photo as a preview. The link works for 30 days. (Aman, 7 Dec: "Captain's phone now,
// company later". A company WhatsApp Business sender can later send the photo itself.)
export const PHOTO_LINK_DAYS = 30;
export async function payrollPhotoLink(s, auth, data) {
  if (!auth?.uid) fail('unauthenticated', 'Sign in again.');
  const orderId = docId(data.orderId, 'job'), stage = data.stage;
  if (!['before', 'after'].includes(stage)) fail('invalid-argument', 'Choose before or after.');
  const ref = s.db.doc(`orders/${orderId}`);
  const o = (await ref.get()).data();
  if (o?.operatingModel !== 'payroll' || o.captainId !== auth.uid) fail('permission-denied', 'This job is not yours.');
  const first = o.evidence?.[`${stage}_0`];
  if (!first?.path) fail('failed-precondition', `Upload the ${stage} photos first.`);
  if (!o.customerWhatsApp) fail('failed-precondition', 'This customer has no WhatsApp number. Ask admin to add it.');
  const url = await s.evidence.signedUrl(first.path, s.now() + PHOTO_LINK_DAYS * 86400000);
  const text = stage === 'before'
    ? `WashKrew: Before wash photo of your ${o.vehicleName ?? 'vehicle'} ${o.plate}. ${url}`
    : `WashKrew: After wash photo of your ${o.vehicleName ?? 'vehicle'} ${o.plate}. Your wash is done. ${url}`;
  await ref.update({[`whatsappPhotos.${stage}`]: Timestamp.fromMillis(s.now()), updatedAt: stamp()});
  return {phone: o.customerWhatsApp, text, url};
}

// ---------- admin alerts ----------
// Every alert is shown on the portal. If alert emails or WhatsApp numbers are saved, a copy
// is queued: emails go to the `mail` collection (Firebase "Trigger Email" extension format),
// WhatsApp messages to `whatsappOutbox` until a WhatsApp Business sender is connected.
export async function alert(s, {kind, orderId, day, message, key = orderId}) {
  const set = await settings(s);
  // The id makes each alert happen once: per job for late/moved, per Captain for cant-do/reassigned.
  const id = `${kind}_${key}`;
  const ref = s.db.doc(`payrollAlerts/${id}`);
  try { await ref.create({kind, orderId, day, message, read: false, createdAt: Timestamp.fromMillis(s.now())}); }
  catch (e) { if (e.code === 6 || /already exists/i.test(e.message)) return; throw e; }
  const subject = {late: 'Job running late', movedNextDay: 'Job moved to next day', reassigned: 'Job reassigned', cantDo: 'Captain can\'t do a job'}[kind] ?? 'WashKrew alert';
  for (const to of set.alertEmails ?? []) await s.db.collection('mail').add({to, message: {subject: `WashKrew: ${subject}`, text: message}, alertId: id, createdAt: stamp()});
  for (const to of set.alertWhatsApp ?? []) await s.db.collection('whatsappOutbox').add({to, text: `WashKrew: ${message}`, alertId: id, status: 'pending', createdAt: stamp()});
}

export async function listPayrollAlerts(s, auth, data) {
  await requireCaptainReviewer(s, auth);
  let q = s.db.collection('payrollAlerts').orderBy('createdAt', 'desc');
  if (data?.unreadOnly === true) q = s.db.collection('payrollAlerts').where('read', '==', false).orderBy('createdAt', 'desc');
  const snap = await q.limit(100).get();
  return {alerts: snap.docs.map(d => ({id: d.id, ...plain(d.data())}))};
}

export async function markPayrollAlertRead(s, auth, data) {
  await requireCaptainReviewer(s, auth);
  await s.db.doc(`payrollAlerts/${docId(data.alertId, 'alert')}`).update({read: true});
  return {ok: true};
}
