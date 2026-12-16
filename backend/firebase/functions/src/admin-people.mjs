// 14 Dec 2026 (Aman): "Let's make a home page, and I should be able to add a customer and a
// captain from my side using the admin portal only."
//
// getAdminHome      the admin Home page: counts, today's jobs and alerts for the current
//                   business mode (read-only).
// createAdminCustomer  Marketplace mode: the admin registers an app customer by name and phone.
//                   Payroll mode keeps the existing offline-customer form (savePayrollCustomer).
// createAdminCaptain   the admin adds a Captain directly: already approved, no app application.
//
// Linking (changed 14 Dec 2026, round 3): the server is not allowed to create Firebase sign-in
// accounts (it has no Firebase Auth admin access in production, which made "Add and approve
// Captain" fail with a 500). So:
//  - a number that already has a WashKrew profile (users.phone) is updated straight away;
//  - a new number gets an invite, adminInvites/{role}_{phone}. The first time that person
//    signs in to the app with an SMS code, registerAccount (service.mjs register) turns the
//    invite into their approved Captain record (or customer name). No security setting changed.
import {randomUUID, createHash} from 'node:crypto';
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
  const [orders, captains, customers, waiting, alerts, bills, locations, invites] = await Promise.all([
    s.db.collection('orders').where('day', '==', today).limit(1000).get(),
    s.db.collection('captains').where('approved', '==', true).limit(1000).get(),
    payroll ? s.db.collection('payrollCustomers').where('status', '==', 'active').count().get()
      : s.db.collection('users').where('roles', 'array-contains', 'customer').count().get(),
    s.db.collection('captains').where('kycStatus', '==', 'underReview').count().get(),
    payroll ? s.db.collection('payrollAlerts').where('read', '==', false).count().get() : null,
    // Read only: opening Payments due is what creates a month's bills.
    payroll ? s.db.collection('payrollBills').where('month', '==', month).limit(1000).get() : null,
    // Places picked before (any app or admin Google pick), offered again in Add Captain.
    s.db.collection('coverageLocations').limit(400).get(),
    s.db.collection('adminInvites').limit(500).get(),
  ]);
  if (invites.docs.some(d => d.data().role === 'captain' && !d.data().captainId && d.data().captain)) await upgradeCaptainInvites(s, invites.docs);
  const team = captains.docs.filter(d => !d.data().deactivated && !d.data().deletionStatus && (d.data().employment ?? 'marketplace') === model);
  const names = new Map(captains.docs.map(d => [d.id, d.data().name ?? '']));
  const jobs = orders.docs.map(d => ({id: d.id, o: d.data()}))
    // 15 Dec 2026: Payroll mode shows planned jobs and paid app bookings; Marketplace shows app bookings.
    .filter(({o}) => !HIDDEN.includes(o.status) && (payroll || o.operatingModel !== 'payroll'))
    .map(({id, o}) => ({
      id, ref: o.ref ?? id, state: jobState(o), status: o.status ?? '', startHour: o.plannedHour ?? o.startHour ?? null, endHour: o.endHour ?? null,
      customer: o.customerFirstName ?? '', plate: o.plate ?? '', vehicle: o.vehicleName ?? '', place: [o.societyName, o.area].filter(Boolean).join(', '),
      captainId: o.captainId ?? null, captain: o.captainId ? (names.get(o.captainId) || 'Captain') : null,
      source: o.operatingModel === 'payroll' ? 'plan' : 'app', paid: o.operatingModel !== 'payroll' ? (o.pricePaise ?? null) : null,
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
      invitedCaptains: invites.docs.filter(d => d.data().role === 'captain').length,
      invitedCustomers: invites.docs.filter(d => d.data().role === 'customer').length,
      paymentsDue: due.length, paymentsDuePaise: due.reduce((n, b) => n + Math.max(0, (b.amountPaise ?? 0) - (b.paidPaise ?? 0)), 0),
    },
    jobs: jobs.slice(0, 200), moreJobs: Math.max(0, jobs.length - 200),
    // For the Add Captain form: active societies/buildings to choose an area from.
    societies: (cfg.societies ?? []).filter(x => x.active !== false).map(x => ({id: x.id, name: x.name ?? '', area: x.area ?? '', city: x.city ?? '', mapped: validPosition(x.location)})),
    places: pastPlaces(locations.docs.map(d => d.data()), captains.docs.map(d => d.data()), cfg.societies ?? []),
  };
}

// Previously used places: saved Google picks and areas typed for other Captains. Public place
// names and map points only; never a customer's flat or parking details.
function pastPlaces(locations, captains, societies) {
  const out = new Map(), skip = new Set(societies.map(x => String(x.name ?? '').trim().toLowerCase()));
  const add = (name, area, city, location) => {
    const key = String(name ?? '').trim().toLowerCase();
    if (key.length < 2 || skip.has(key) || out.has(key)) return;
    out.set(key, {name: String(name).trim(), area: area ?? '', city: city ?? '', ...(validPosition(location) ? {latitude: location.latitude, longitude: location.longitude} : {})});
  };
  for (const l of locations) if (l.active !== false) add(l.name, l.area, l.city, l.location);
  for (const c of captains) {
    for (const p of c.adminArea?.places ?? []) add(p.label, '', p.city, p);
    if (c.serviceArea?.label) add(c.serviceArea.label, '', '', c.serviceArea.center);
  }
  return [...out.values()].slice(0, 500);
}

// ---------- who is this phone number ----------
const inviteRef = (s, role, phone) => s.db.doc(`adminInvites/${role}_${phone}`);
// Where an admin uploads a Captain's ID photos before the Captain record exists: kyc/{uid}/
// when the number already has an account, otherwise kyc/inv_…/ (kept on the record as kycKey,
// so review, retention and account deletion still find them).
export const inviteKycKey = phone => 'inv_' + createHash('sha256').update('washkrew-invite:' + phone).digest('hex').slice(0, 24);
async function profileFor(s, phone) {
  const found = await s.db.collection('users').where('phone', '==', phone).limit(2).get();
  return found.docs[0]?.id ?? null;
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
  const uid = await profileFor(s, phone);
  if (!uid) {
    const ref = inviteRef(s, 'customer', phone);
    await s.db.runTransaction(async tx => {
      if ((await tx.get(ref)).exists) fail('already-exists', 'This number was already added. They become a customer when they first sign in to the app.');
      tx.set(ref, {role: 'customer', phone, name, createdBy: reviewer.email, createdAt: stamp()});
      tx.create(s.db.doc(`adminAdditions/${randomUUID()}`), {kind: 'customer', invited: true, reviewer: reviewer.email, createdAt: stamp()});
    });
    return {id: null, invited: true, newAccount: true};
  }
  const ref = s.db.doc(`users/${uid}`);
  const result = await s.db.runTransaction(async tx => {
    const profile = await tx.get(ref), u = usable(profile, 'customer');
    const roles = u.roles ?? ['customer'];
    if (roles.includes('customer')) fail('already-exists', 'This phone number already has a customer account. Search for it on Customers.');
    tx.update(ref, {roles: [...roles, 'customer'], customerName: name, ...(u.captainName === undefined && roles.includes('captain') ? {captainName: u.name ?? ''} : {}), customerAddedBy: reviewer.email, updatedAt: stamp()});
    tx.create(s.db.doc(`adminAdditions/${randomUUID()}`), {kind: 'customer', accountId: uid, reviewer: reviewer.email, newAccount: false, createdAt: stamp()});
    return {newAccount: false};
  });
  return {id: uid, invited: false, ...result};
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
export const DOCUMENT_KINDS = ['aadhaar', 'pan', 'selfie', 'bank'];
const MAX_AREAS = 50;

function areasOf(cfg, data) {
  const societyIds = Array.isArray(data.societyIds) ? [...new Set(data.societyIds)] : [];
  if (societyIds.length > MAX_AREAS) fail('invalid-argument', `Choose at most ${MAX_AREAS} societies.`);
  const societies = societyIds.map(id => (cfg.societies ?? []).find(x => x.id === id && x.active !== false) ?? fail('invalid-argument', 'Choose societies from the list.'));
  // 14 Dec round 3: any number of other places (Google picks or typed names), shown as chips.
  const raw = Array.isArray(data.areas) ? data.areas : [];
  if (data.areaLabel) raw.push({label: data.areaLabel, ...(data.areaPlace ?? {})});
  if (raw.length > MAX_AREAS) fail('invalid-argument', `Add at most ${MAX_AREAS} areas.`);
  const seen = new Set(), places = [];
  for (const a of raw) {
    const label = text(a?.label, 2, 120, 'the area name');
    const mapped = a?.latitude !== undefined || a?.longitude !== undefined;
    if (mapped && !validPosition(a)) fail('invalid-argument', 'Choose the area again from the suggestions.');
    if (seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    places.push({label, ...(mapped ? {latitude: a.latitude, longitude: a.longitude} : {}), ...(typeof a?.city === 'string' && a.city ? {city: a.city.slice(0, 80)} : {})});
  }
  if (!societies.length && !places.length) fail('invalid-argument', 'Enter the Captain’s area.');
  return {societyIds, societies, places};
}

export async function createAdminCaptain(s, auth, data = {}) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const phone = normalPhone(data.phone);
  // Step 1 of uploads: where the admin may put this Captain's ID photos (Storage rules check it).
  if (data.prepare === true) {
    const uid = await profileFor(s, phone);
    if (uid && (await s.db.doc(`captains/${uid}`).get()).exists) fail('already-exists', 'This phone number already has a Captain account. Find them on Captains.');
    if (!uid && ((await inviteRef(s, 'captain', phone).get()).exists || (await s.db.doc(`captains/${inviteKycKey(phone)}`).get()).exists)) fail('already-exists', 'This number was already added as a Captain. Find them on Captains.');
    return {kycKey: uid ?? inviteKycKey(phone)};
  }
  const name = text(data.name, 2, 80, 'the name');
  const employment = data.employment;
  if (!['marketplace', 'payroll'].includes(employment)) fail('invalid-argument', 'Choose Payroll or Marketplace.');
  const payout = payoutOf(data.payout);
  if (data.identityChecked !== true) fail('failed-precondition', 'Confirm you have checked this person’s identity before adding them.');
  const cfg = await s.config();
  const {societyIds, societies, places} = areasOf(cfg, data);
  const label = places[0]?.label ?? [societies[0].name, societies[0].area].filter(Boolean).join(', ');
  const radiusKm = data.radiusKm ?? null;
  if (radiusKm !== null && (!Number.isInteger(radiusKm) || radiusKm < 1 || radiusKm > 10)) fail('invalid-argument', 'Choose a radius from 1 to 10 km.');
  // The map centre is the first place with a map position (a Google pick), else a mapped society.
  const centre = places.find(p => validPosition(p)) ?? societies.map(x => x.location).find(validPosition);
  const serviceArea = centre && radiusKm ? {center: {latitude: centre.latitude, longitude: centre.longitude}, radiusKm, label, geohash: geohashForLocation([centre.latitude, centre.longitude]), version: 1} : null;
  const documents = Array.isArray(data.documents) ? [...new Set(data.documents)] : [];
  if (documents.some(k => !DOCUMENT_KINDS.includes(k))) fail('invalid-argument', 'Check the uploaded documents.');

  const uid = await profileFor(s, phone), kycKey = uid ?? inviteKycKey(phone);
  for (const kind of documents) {
    const m = s.evidence?.metadata ? await s.evidence.metadata(`kyc/${kycKey}/${kind}.jpg`) : null;
    if (!m || !/^image\/(jpeg|png|webp)$/.test(m.contentType ?? '')) fail('failed-precondition', 'An uploaded document is missing. Upload it again.');
  }
  // Plain values only: the invite keeps these until the Captain's first sign-in.
  const record = {
    name, phone, approved: true, kycStatus: 'approved', online: false,
    societyIds, requestedSocietyIds: societyIds, rating: 0, ratingCount: 0, completedWashes: 0, activeJobCount: 0,
    paymentMode: cfg.paymentMode ?? 'test', employment, features: captainFeatures(employment),
    payout, upi: payout.method === 'upi' ? payout.upi : '',
    ...(serviceArea ? {serviceArea, areaPreference: {mode: 'serviceArea'}} : {}),
    adminArea: {label, radiusKm, societyIds, places},
    ...(documents.length ? {adminDocuments: documents} : {}), ...(uid ? {} : {kycKey}),
    addedByAdmin: {by: reviewer.email, identityChecked: true},
    approvedBy: reviewer.email, reviewReason: 'Added and approved by WashKrew admin.', reviewIssues: [], reviewedBy: reviewer.email,
  };
  const reviewId = randomUUID();
  if (!uid) {
    // 15 Dec 2026 (Aman: "admin portal and Captain app must sync"): the Captain record is
    // created NOW under a temporary id (captains/inv_…), so the Captain shows in Captains, the
    // day planner and Home at once and can be given jobs before ever opening the app. At their
    // first SMS sign-in, registerAccount moves the record and every job to their real account.
    const ref = inviteRef(s, 'captain', phone), placeholderId = inviteKycKey(phone), captainRef = s.db.doc(`captains/${placeholderId}`);
    await s.db.runTransaction(async tx => {
      const [invite, existing, samePhone] = await Promise.all([tx.get(ref), tx.get(captainRef), tx.get(s.db.collection('captains').where('phone', '==', phone).limit(1))]);
      if (invite.exists || existing.exists || !samePhone.empty) fail('already-exists', 'This number was already added as a Captain. Find them on Captains.');
      tx.set(ref, {role: 'captain', phone, name, captainId: placeholderId, reviewer, createdBy: reviewer.email, createdAt: stamp()});
      writeCaptain(tx, s, placeholderId, {...record, pendingSignIn: true}, reviewer, reviewId, cfg, {notify: false});
      tx.create(s.db.doc(`adminAdditions/${reviewId}`), {kind: 'captain', invited: true, captainId: placeholderId, employment, reviewer: reviewer.email, createdAt: stamp()});
    });
    return {id: placeholderId, invited: true, pending: true, employment, areaSet: !!serviceArea || employment === 'payroll'};
  }
  const captainRef = s.db.doc(`captains/${uid}`), userRef = s.db.doc(`users/${uid}`);
  await s.db.runTransaction(async tx => {
    const [captain, profile] = await Promise.all([tx.get(captainRef), tx.get(userRef)]);
    const u = usable(profile, 'captain');
    if (captain.exists) fail('already-exists', 'This phone number already has a Captain account. Find them on Captains.');
    const roles = u.roles ?? ['customer'];
    tx.update(userRef, {roles: [...new Set([...roles, 'captain'])], captainName: name, ...(u.customerName === undefined && roles.includes('customer') ? {customerName: u.name ?? ''} : {}), updatedAt: stamp()});
    writeCaptain(tx, s, uid, record, reviewer, reviewId, cfg);
    tx.create(s.db.doc(`adminAdditions/${reviewId}`), {kind: 'captain', accountId: uid, employment, reviewer: reviewer.email, newAccount: false, createdAt: stamp()});
  });
  return {id: uid, invited: false, employment, areaSet: !!serviceArea || employment === 'payroll'};
}

function writeCaptain(tx, s, uid, record, reviewer, reviewId, cfg, {notify = true} = {}) {
  const ref = s.db.doc(`captains/${uid}`);
  tx.set(ref, {...record, ...(record.serviceArea ? {serviceArea: {...record.serviceArea, updatedAt: stamp()}} : {}),
    addedByAdmin: {...record.addedByAdmin, at: stamp()}, payoutReviewedAt: stamp(), approvedAt: stamp(), reviewedAt: stamp(), createdAt: stamp(), updatedAt: stamp()});
  tx.create(ref.collection('applicationReviews').doc(reviewId), {decision: 'approve', reason: 'Added and approved by WashKrew admin.', issues: [], societyIds: record.societyIds, reviewer, addedByAdmin: true, identityReviewed: true, payoutReviewed: true, createdAt: stamp()});
  if (notify) welcome(tx, s, uid, record, reviewId);
  if (areaPolicy(cfg) && record.serviceArea) signal(tx, s);
}
function welcome(tx, s, uid, record, reviewId) {
  tx.create(s.db.doc(`notifications/${reviewId}`), {recipientId: uid, role: 'captain', category: 'account', kind: 'applicationReview', title: 'You’re approved! Welcome to WashKrew',
    body: record.employment === 'payroll' ? 'Open WashKrew Captain to see the jobs planned for you.' : 'Open WashKrew Captain, confirm your area and hours, and go online to get jobs near you.', read: false, createdAt: stamp()});
}

/**
 * Called inside registerAccount's transaction. Reads everything it needs first (Firestore
 * transactions need every read before the first write) and returns a function that writes.
 * 15 Dec 2026: an admin-added Captain already has a record under a temporary id
 * (invite.captainId). Linking moves that record, its review history, every job assigned to
 * it and its leave days to the person's real account, then deletes the temporary record.
 */
export async function readInviteLink(tx, s, {role, invite}) {
  if (role !== 'captain' || !invite?.exists || !invite.data().captainId) return null;
  const tempId = invite.data().captainId, tempRef = s.db.doc(`captains/${tempId}`);
  const [temp, reviews, jobs, leave, regulars] = await Promise.all([
    tx.get(tempRef), tx.get(tempRef.collection('applicationReviews')),
    tx.get(s.db.collection('orders').where('captainId', '==', tempId).limit(400)),
    tx.get(s.db.collection('payrollLeave').where('captainId', '==', tempId).limit(100)),
    // 16 Dec 2026: customers whose monthly jobs are planned on this Captain.
    tx.get(s.db.collection('payrollCustomers').where('regularCaptains', 'array-contains', tempId).limit(200)),
  ]);
  return {tempId, temp, reviews, jobs, leave, regulars};
}
export function applyInvite(tx, s, {uid, role, invite, captainExists, existingCaptain, cfg, link}) {
  if (!invite?.exists) return '';
  const v = invite.data();
  tx.delete(invite.ref);
  if (link?.temp?.exists) {
    const {pendingSignIn, createdAt, ...record} = link.temp.data();
    const captainRef = s.db.doc(`captains/${uid}`);
    // A person who had already started an application keeps their own uploads; the admin's
    // approval, area, payout and employment win.
    tx.set(captainRef, {...record, ...(captainExists ? {} : {createdAt: createdAt ?? stamp()}), phone: v.phone, linkedAt: stamp(), linkedFrom: link.tempId, updatedAt: stamp()}, {merge: true});
    for (const r of link.reviews.docs) { tx.set(captainRef.collection('applicationReviews').doc(r.id), r.data()); tx.delete(r.ref); }
    for (const j of link.jobs.docs) {
      const o = j.data();
      tx.update(j.ref, {captainId: uid, ...(o.captain ? {captain: {...o.captain, id: uid}} : {}), updatedAt: stamp()});
    }
    for (const l of link.leave.docs) { tx.set(s.db.doc(`payrollLeave/${uid}_${l.data().day}`), {...l.data(), captainId: uid}); tx.delete(l.ref); }
    for (const c of link.regulars?.docs ?? []) {
      const regular = Object.fromEntries(Object.entries(c.data().regular ?? {}).map(([k, r]) => [k, r.captainId === link.tempId ? {...r, captainId: uid} : r]));
      tx.update(c.ref, {regular, regularCaptains: (c.data().regularCaptains ?? []).map(x => x === link.tempId ? uid : x), updatedAt: stamp()});
    }
    tx.delete(link.temp.ref);
    welcome(tx, s, uid, record, randomUUID());
  } else if (role === 'captain' && !captainExists && v.captain) {
    // Invites made on 14 Dec, before temporary records existed.
    writeCaptain(tx, s, uid, {...v.captain, phone: v.phone}, v.reviewer ?? {email: v.createdBy}, randomUUID(), cfg);
  }
  tx.create(s.db.doc(`adminAdditions/${randomUUID()}`), {kind: role, accountId: uid, inviteUsed: true, ...(link ? {linkedFrom: link.tempId, jobsMoved: link.jobs.size} : {}), createdAt: stamp()});
  return v.name ?? '';
}
export const inviteFor = (s, role, phone) => inviteRef(s, role, phone);

// 15 Dec 2026: Captain invites saved on 14 Dec (before temporary records) get their record now,
// so they appear in Captains and the planner too. Safe to run again: it skips converted ones.
export async function upgradeCaptainInvites(s, invites) {
  let upgraded = 0;
  for (const d of invites) {
    const v = d.data();
    if (v.role !== 'captain' || v.captainId || !v.captain) continue;
    const placeholderId = inviteKycKey(v.phone), captainRef = s.db.doc(`captains/${placeholderId}`);
    const cfg = await s.config();
    await s.db.runTransaction(async tx => {
      const [invite, existing] = await Promise.all([tx.get(d.ref), tx.get(captainRef)]);
      if (!invite.exists || invite.data().captainId) return;
      if (!existing.exists) writeCaptain(tx, s, placeholderId, {...v.captain, phone: v.phone, kycKey: v.captain.kycKey ?? placeholderId, pendingSignIn: true}, v.reviewer ?? {email: v.createdBy}, randomUUID(), cfg, {notify: false});
      tx.update(d.ref, {captainId: placeholderId});
      upgraded++;
    });
  }
  return upgraded;
}
