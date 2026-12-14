// 14 Dec 2026 (Aman): "Let's make a home page, and I should be able to add a customer and a
// captain from my side using the admin portal only."
//
// getAdminHome      the admin Home page: counts, today's jobs and alerts for the current
//                   business mode (read-only).
// createAdminCustomer  Marketplace mode: the admin registers an app customer by name and phone.
//                   Payroll mode keeps the existing offline-customer form (savePayrollCustomer).
// createAdminCaptain   the admin adds a Captain directly: already approved, no app application.
//
// Linking: both "create" calls make (or reuse) the Firebase sign-in account for that phone
// number. When the person later signs in to the app with an SMS code for the same number,
// Firebase signs them in to this same account, so the profile made here is theirs. No app
// change is needed: registerAccount keeps an existing Captain record and adds the role.
import {randomUUID} from 'node:crypto';
import {FieldValue} from 'firebase-admin/firestore';
import {geohashForLocation} from 'geofire-common';
import {requireCaptainReviewer, CaptainReviewError} from './captain-review.mjs';
import {captainFeatures} from './payroll.mjs';
import {areaPolicy, signal} from './captain-area.mjs';
import {validPosition} from './geography.mjs';

const fail = (code, message) => { throw new CaptainReviewError(code, message); };
const stamp = () => FieldValue.serverTimestamp();
const text = (v, min, max, label) => {
  if (typeof v !== 'string' || v.trim().length < min || v.trim().length > max) fail('invalid-argument', `Check ${label}.`);
  return v.trim();
};
export const normalPhone = v => {
  const digits = String(v ?? '').replace(/\D/g, '');
  const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  if (!/^[6-9]\d{9}$/.test(ten)) fail('invalid-argument', 'Enter a 10-digit Indian mobile number.');
  return '+91' + ten;
};
const todayIST = s => new Date(s.now() + 19800000).toISOString().slice(0, 10);

// ---------- Home ----------
const HIDDEN = ['pendingPayment', 'expired'];
const DONE = ['photosReady', 'approved', 'completed'];
const MOVING = ['onTheWay', 'washing'];
export function jobState(o) {
  if (o.status === 'cancelled') return 'cancelled';
  if (o.finishedAt || DONE.includes(o.status)) return 'done';
  if (['disputed', 'missed'].includes(o.status)) return 'problem';
  if (o.arrivedAt || MOVING.includes(o.status)) return o.captainId ? 'active' : 'unassigned';
  return o.captainId ? 'assigned' : 'unassigned';
}

export async function getAdminHome(s, auth) {
  await requireCaptainReviewer(s, auth);
  const cfg = await s.config(), model = cfg.operatingModel === 'payroll' ? 'payroll' : 'marketplace', payroll = model === 'payroll';
  const today = todayIST(s), month = today.slice(0, 7);
  const [orders, captains, customers, waiting, alerts, bills] = await Promise.all([
    s.db.collection('orders').where('day', '==', today).limit(1000).get(),
    s.db.collection('captains').where('approved', '==', true).limit(1000).get(),
    payroll ? s.db.collection('payrollCustomers').where('status', '==', 'active').count().get()
      : s.db.collection('users').where('roles', 'array-contains', 'customer').count().get(),
    s.db.collection('captains').where('kycStatus', '==', 'underReview').count().get(),
    payroll ? s.db.collection('payrollAlerts').where('read', '==', false).count().get() : null,
    // Read only: opening Payments due is what creates a month's bills.
    payroll ? s.db.collection('payrollBills').where('month', '==', month).limit(1000).get() : null,
  ]);
  const team = captains.docs.filter(d => !d.data().deactivated && !d.data().deletionStatus && (d.data().employment ?? 'marketplace') === model);
  const names = new Map(captains.docs.map(d => [d.id, d.data().name ?? '']));
  const jobs = orders.docs.map(d => ({id: d.id, o: d.data()}))
    .filter(({o}) => !HIDDEN.includes(o.status) && (o.operatingModel === 'payroll') === payroll)
    .map(({id, o}) => ({
      id, ref: o.ref ?? id, state: jobState(o), status: o.status ?? '', startHour: o.plannedHour ?? o.startHour ?? null, endHour: o.endHour ?? null,
      customer: o.customerFirstName ?? '', plate: o.plate ?? '', vehicle: o.vehicleName ?? '', place: [o.societyName, o.area].filter(Boolean).join(', '),
      captainId: o.captainId ?? null, captain: o.captainId ? (names.get(o.captainId) || 'Captain') : null,
    }))
    .sort((a, b) => (a.startHour ?? 99) - (b.startHour ?? 99) || a.ref.localeCompare(b.ref));
  const count = state => jobs.filter(j => j.state === state).length;
  const due = (bills?.docs ?? []).map(d => d.data()).filter(b => b.status !== 'paid');
  return {
    model, today,
    counts: {
      customers: customers.data().count,
      captains: team.filter(d => !d.data().pausedAt).length,
      online: team.filter(d => d.data().online === true).length,
      paused: team.filter(d => d.data().pausedAt).length,
      awaitingReview: waiting.data().count,
      jobs: jobs.filter(j => j.state !== 'cancelled').length,
      unassigned: count('unassigned'), active: count('active') + count('assigned'), done: count('done'), problems: count('problem'), cancelled: count('cancelled'),
      payrollAlerts: alerts ? alerts.data().count : 0,
      paymentsDue: due.length, paymentsDuePaise: due.reduce((n, b) => n + Math.max(0, (b.amountPaise ?? 0) - (b.paidPaise ?? 0)), 0),
    },
    jobs: jobs.slice(0, 200), moreJobs: Math.max(0, jobs.length - 200),
    // For the Add Captain form: active societies/buildings to choose an area from.
    societies: (cfg.societies ?? []).filter(x => x.active !== false).map(x => ({id: x.id, name: x.name ?? '', area: x.area ?? '', city: x.city ?? '', mapped: validPosition(x.location)})),
  };
}

// ---------- sign-in account for a phone number ----------
async function accountFor(s, phone) {
  if (!s.accounts?.findByPhone || !s.accounts?.createByPhone) fail('failed-precondition', 'Adding people is not available right now. Try again later.');
  const find = async () => {
    try { return (await s.accounts.findByPhone(phone)).uid; }
    catch (e) { if (e?.code === 'auth/user-not-found') return null; throw e; }
  };
  const found = await find();
  if (found) return {uid: found, created: false};
  try { return {uid: (await s.accounts.createByPhone(phone)).uid, created: true}; }
  catch (e) {
    // Someone signed in with this number a moment ago.
    if (e?.code === 'auth/phone-number-already-exists') { const again = await find(); if (again) return {uid: again, created: false}; }
    throw e;
  }
}
function usable(profile, role) {
  const u = profile.data() ?? {};
  if (u.deletionStatus === 'completed') fail('failed-precondition', 'This number deleted its WashKrew account. They can sign up again in the app.');
  if (u.deletionStatus || u.deletingRole) fail('failed-precondition', 'This phone number’s account is being deleted. Try again after the deletion finishes.');
  if (u.deletedRoles?.[role]) fail('failed-precondition', `This number deleted its ${role === 'captain' ? 'Captain' : 'Customer'} account. They can sign up again in the app.`);
  return u;
}

// ---------- add a customer (Marketplace) ----------
export async function createAdminCustomer(s, auth, data = {}) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const name = text(data.name, 2, 80, 'the name'), phone = normalPhone(data.phone);
  const {uid} = await accountFor(s, phone);
  const ref = s.db.doc(`users/${uid}`);
  const result = await s.db.runTransaction(async tx => {
    const profile = await tx.get(ref), u = usable(profile, 'customer');
    const roles = profile.exists ? (u.roles ?? ['customer']) : [];
    if (roles.includes('customer')) fail('already-exists', 'This phone number already has a customer account. Search for it on Customers.');
    if (profile.exists) tx.update(ref, {roles: [...roles, 'customer'], customerName: name, ...(u.captainName === undefined && roles.includes('captain') ? {captainName: u.name ?? ''} : {}), customerAddedBy: reviewer.email, updatedAt: stamp()});
    else tx.set(ref, {phone, roles: ['customer'], name, customerName: name, email: '', freeWashes: 0, customerAddedBy: reviewer.email, createdAt: stamp(), updatedAt: stamp()});
    tx.create(s.db.doc(`adminAdditions/${randomUUID()}`), {kind: 'customer', accountId: uid, reviewer: reviewer.email, newAccount: !profile.exists, createdAt: stamp()});
    return {newAccount: !profile.exists};
  });
  return {id: uid, ...result};
}

// ---------- add a Captain (already approved) ----------
function payoutOf(p) {
  if (p?.method === 'upi') {
    const upi = text(p.upi, 3, 100, 'the UPI ID');
    if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(upi)) fail('invalid-argument', 'Check the UPI ID (like name@bank).');
    return {method: 'upi', upi};
  }
  if (p?.method === 'bank') {
    const accountNumber = String(p.accountNumber ?? '').replace(/\s/g, '');
    if (!/^\d{9,18}$/.test(accountNumber)) fail('invalid-argument', 'Check the bank account number (9 to 18 digits).');
    const ifsc = String(p.ifsc ?? '').trim().toUpperCase();
    if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) fail('invalid-argument', 'Check the IFSC code.');
    return {method: 'bank', accountNumber, ...(ifsc ? {ifsc} : {})};
  }
  fail('invalid-argument', 'Choose UPI or bank account for payouts.');
}

export async function createAdminCaptain(s, auth, data = {}) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const name = text(data.name, 2, 80, 'the name'), phone = normalPhone(data.phone);
  const employment = data.employment;
  if (!['marketplace', 'payroll'].includes(employment)) fail('invalid-argument', 'Choose Payroll or Marketplace.');
  const payout = payoutOf(data.payout);
  if (data.identityChecked !== true) fail('failed-precondition', 'Confirm you have checked this person’s identity before adding them.');
  const cfg = await s.config();
  // Area: a society/building from the list, or an area name the Captain confirms on the map in the app.
  const societyIds = Array.isArray(data.societyIds) ? [...new Set(data.societyIds)] : [];
  if (societyIds.length > 10) fail('invalid-argument', 'Choose at most 10 societies.');
  const societies = societyIds.map(id => (cfg.societies ?? []).find(x => x.id === id && x.active !== false) ?? fail('invalid-argument', 'Choose societies from the list.'));
  const label = data.areaLabel === undefined || data.areaLabel === '' ? (societies[0] ? [societies[0].name, societies[0].area].filter(Boolean).join(', ') : '') : text(data.areaLabel, 2, 120, 'the area name');
  if (!label) fail('invalid-argument', 'Enter the Captain’s area.');
  const radiusKm = data.radiusKm ?? null;
  if (radiusKm !== null && (!Number.isInteger(radiusKm) || radiusKm < 1 || radiusKm > 10)) fail('invalid-argument', 'Choose a radius from 1 to 10 km.');
  // A place picked from Google suggestions gives an exact map centre; otherwise a mapped society's.
  if (data.areaPlace !== undefined && data.areaPlace !== null && !validPosition(data.areaPlace)) fail('invalid-argument', 'Choose the area again from the suggestions.');
  const centre = data.areaPlace ? {latitude: data.areaPlace.latitude, longitude: data.areaPlace.longitude} : societies.map(x => x.location).find(validPosition);
  const serviceArea = centre && radiusKm ? {center: {latitude: centre.latitude, longitude: centre.longitude}, radiusKm, label, geohash: geohashForLocation([centre.latitude, centre.longitude]), version: 1, updatedAt: stamp()} : null;

  const {uid} = await accountFor(s, phone);
  const captainRef = s.db.doc(`captains/${uid}`), userRef = s.db.doc(`users/${uid}`), reviewId = randomUUID();
  await s.db.runTransaction(async tx => {
    const [captain, profile] = await Promise.all([tx.get(captainRef), tx.get(userRef)]);
    const u = usable(profile, 'captain');
    if (captain.exists) fail('already-exists', 'This phone number already has a Captain account. Find them on Captains.');
    const roles = profile.exists ? (u.roles ?? ['customer']) : [];
    if (profile.exists) tx.update(userRef, {roles: [...new Set([...roles, 'captain'])], captainName: name, ...(u.customerName === undefined && roles.includes('customer') ? {customerName: u.name ?? ''} : {}), updatedAt: stamp()});
    else tx.set(userRef, {phone, roles: ['captain'], name, captainName: name, email: '', freeWashes: 0, createdAt: stamp(), updatedAt: stamp()});
    tx.set(captainRef, {
      name, phone, approved: true, kycStatus: 'approved', online: false,
      societyIds, requestedSocietyIds: societyIds, rating: 0, ratingCount: 0, completedWashes: 0, activeJobCount: 0,
      paymentMode: cfg.paymentMode ?? 'test', employment, features: captainFeatures(employment),
      payout, upi: payout.method === 'upi' ? payout.upi : '', payoutReviewedAt: stamp(),
      ...(serviceArea ? {serviceArea, areaPreference: {mode: 'serviceArea'}} : {}),
      adminArea: {label, radiusKm, societyIds},
      addedByAdmin: {by: reviewer.email, identityChecked: true, at: stamp()},
      approvedAt: stamp(), approvedBy: reviewer.email, reviewReason: 'Added and approved by WashKrew admin.', reviewIssues: [], reviewedAt: stamp(), reviewedBy: reviewer.email,
      createdAt: stamp(), updatedAt: stamp(),
    });
    tx.create(captainRef.collection('applicationReviews').doc(reviewId), {decision: 'approve', reason: 'Added and approved by WashKrew admin.', issues: [], societyIds, reviewer, addedByAdmin: true, identityReviewed: true, payoutReviewed: true, createdAt: stamp()});
    tx.create(s.db.doc(`adminAdditions/${reviewId}`), {kind: 'captain', accountId: uid, employment, reviewer: reviewer.email, newAccount: !profile.exists, createdAt: stamp()});
    tx.create(s.db.doc(`notifications/${reviewId}`), {recipientId: uid, role: 'captain', category: 'account', kind: 'applicationReview', title: 'You’re approved! Welcome to WashKrew',
      body: employment === 'payroll' ? 'Open WashKrew Captain to see the jobs planned for you.' : 'Open WashKrew Captain, confirm your area and hours, and go online to get jobs near you.', read: false, createdAt: stamp()});
    if (areaPolicy(cfg) && serviceArea) signal(tx, s);
  });
  return {id: uid, employment, areaSet: !!serviceArea || employment === 'payroll'};
}
