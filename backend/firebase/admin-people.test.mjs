// 14 Dec 2026 (Aman): admin Home page, Add customer (Marketplace) and Add Captain.
// Runs without emulators: a small in-memory Firestore stands in for the database and a fake
// sign-in directory stands in for Firebase Auth, so the linking by phone number is checked too.
import test from 'node:test';
import assert from 'node:assert/strict';
import {getAdminHome, createAdminCustomer, createAdminCaptain, jobState, normalPhone} from './functions/src/admin-people.mjs';
import {captainFeatures} from './functions/src/payroll.mjs';

class Snap {
  constructor(ref, data) { this.ref = ref; this.id = ref.id; this.exists = data !== undefined; this._d = data; }
  data() { return this._d === undefined ? undefined : structuredClone(this._d); }
}
class Query {
  constructor(db, path, filters = [], max = Infinity) { Object.assign(this, {db, path, filters, max}); }
  where(field, op, value) { return new Query(this.db, this.path, [...this.filters, [field, op, value]], this.max); }
  limit(n) { return new Query(this.db, this.path, this.filters, n); }
  orderBy() { return this; }
  doc(id) { return this.db.doc(`${this.path}/${id}`); }
  rows() {
    const out = [];
    for (const [p, d] of this.db.store) {
      if (!p.startsWith(this.path + '/') || p.slice(this.path.length + 1).includes('/')) continue;
      if (this.filters.every(([f, op, v]) => op === '==' ? d[f] === v : op === 'array-contains' ? (d[f] ?? []).includes(v) : false)) out.push(new Snap(this.db.doc(p), d));
    }
    return out.slice(0, this.max);
  }
  async get() { const docs = this.rows(); return {docs, size: docs.length, empty: !docs.length}; }
  count() { return {get: async () => ({data: () => ({count: this.rows().length})})}; }
}
class Ref {
  constructor(db, path) { this.db = db; this.path = path; this.id = path.split('/').at(-1); }
  async get() { return new Snap(this, this.db.store.get(this.path)); }
  collection(name) { return new Query(this.db, `${this.path}/${name}`); }
  async set(d) { this.db.store.set(this.path, {...d}); }
}
class FakeDb {
  store = new Map();
  doc(path) { return new Ref(this, path); }
  collection(name) { return new Query(this, name); }
  async runTransaction(fn) {
    const writes = [];
    const tx = {
      get: r => r.get(),
      set: (r, d, o) => writes.push(() => this.store.set(r.path, o?.merge ? {...this.store.get(r.path), ...d} : {...d})),
      update: (r, d) => writes.push(() => { if (!this.store.has(r.path)) throw Error('missing ' + r.path); this.store.set(r.path, {...this.store.get(r.path), ...d}); }),
      create: (r, d) => writes.push(() => { if (this.store.has(r.path)) throw Error('exists ' + r.path); this.store.set(r.path, {...d}); }),
    };
    const result = await fn(tx);
    for (const w of writes) w();
    return result;
  }
}
function accounts() {
  const byPhone = new Map();
  let n = 0;
  return {
    byPhone,
    async findByPhone(phone) { if (!byPhone.has(phone)) throw Object.assign(Error('none'), {code: 'auth/user-not-found'}); return {uid: byPhone.get(phone)}; },
    async createByPhone(phone) { const uid = 'u' + (++n); byPhone.set(phone, uid); return {uid}; },
  };
}
const now = Date.parse('2026-12-14T09:00:00+05:30');
const admin = (fresh = true) => ({uid: 'reviewer', token: {email: 'ops@example.test', email_verified: true, auth_time: Math.floor((fresh ? now : now - 3600000) / 1000), firebase: {sign_in_provider: 'google.com'}}});
const stranger = {uid: 'x', token: {email: 'x@example.test', email_verified: true, auth_time: Math.floor(now / 1000), firebase: {sign_in_provider: 'google.com'}}};
async function setup(cfg = {}) {
  const db = new FakeDb(), acc = accounts();
  const s = {db, accounts: acc, now: () => now, config: async () => (await db.doc('config/operations').get()).data() ?? {}};
  await db.doc('privateConfig/captainReviewers').set({emails: ['ops@example.test']});
  await db.doc('config/operations').set({paymentMode: 'live', coveragePolicy: 'captainAreaV1',
    societies: [{id: 'soc_phf', name: 'Prestige High Fields', area: 'Gachibowli', city: 'Hyderabad', active: true, location: {latitude: 17.42, longitude: 78.34}},
      {id: 'soc_old', name: 'Closed Society', active: false}], ...cfg});
  return {s, db, acc};
}
const captainInput = (extra = {}) => ({name: 'Ravi Kumar', phone: '98765 43210', employment: 'marketplace', societyIds: ['soc_phf'], radiusKm: 5,
  payout: {method: 'upi', upi: 'ravi@okaxis'}, identityChecked: true, ...extra});

test('phone numbers are normalised to +91 and bad numbers are refused', () => {
  assert.equal(normalPhone('98765 43210'), '+919876543210');
  assert.equal(normalPhone('+91 98765-43210'), '+919876543210');
  assert.throws(() => normalPhone('12345'), /10-digit/);
  assert.throws(() => normalPhone('5876543210'), /10-digit/);
});

test('only approved admins with a recent Google sign-in can add people', async () => {
  const {s} = await setup();
  await assert.rejects(createAdminCaptain(s, stranger, captainInput()), /does not have Captain review access/);
  await assert.rejects(createAdminCaptain(s, admin(false), captainInput()), /Verify your Google session/);
  await assert.rejects(createAdminCustomer(s, {uid: 'p', token: {phone_number: '+919876543210'}}, {name: 'A', phone: '9876543210'}), /verified Google account/);
  await assert.rejects(getAdminHome(s, stranger), /does not have Captain review access/);
});

test('an admin-added Captain is approved, needs no application, and is linked to the phone sign-in account', async () => {
  const {s, db, acc} = await setup();
  const r = await createAdminCaptain(s, admin(), captainInput());
  assert.equal(acc.byPhone.get('+919876543210'), r.id, 'the SMS sign-in for this number opens this account');
  const c = (await db.doc(`captains/${r.id}`).get()).data();
  assert.equal(c.approved, true);
  assert.equal(c.kycStatus, 'approved');
  assert.equal(c.online, false);
  assert.equal(c.employment, 'marketplace');
  assert.deepEqual(c.features, captainFeatures('marketplace'));
  assert.equal(c.paymentMode, 'live');
  assert.deepEqual(c.payout, {method: 'upi', upi: 'ravi@okaxis'});
  assert.equal(c.serviceArea.radiusKm, 5);
  assert.deepEqual(c.serviceArea.center, {latitude: 17.42, longitude: 78.34});
  assert.equal(c.serviceArea.label, 'Prestige High Fields, Gachibowli');
  assert.equal(c.addedByAdmin.by, 'ops@example.test');
  const u = (await db.doc(`users/${r.id}`).get()).data();
  assert.deepEqual(u.roles, ['captain']);
  assert.equal(u.captainName, 'Ravi Kumar');
  assert.equal((await db.doc(`captains/${r.id}`).collection('applicationReviews').get()).size, 1);
  assert.equal((await db.collection('adminAdditions').get()).size, 1);
});

test('a payroll Captain gets payroll features and their societies; bank payouts are checked', async () => {
  const {s, db} = await setup();
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({employment: 'payroll', payout: {method: 'bank', accountNumber: '12'}})), /bank account number/);
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({employment: 'payroll', payout: {method: 'bank', accountNumber: '123456789012', ifsc: 'BAD'}})), /IFSC/);
  const r = await createAdminCaptain(s, admin(), captainInput({employment: 'payroll', radiusKm: null, payout: {method: 'bank', accountNumber: '1234 5678 9012', ifsc: 'hdfc0001234'}}));
  const c = (await db.doc(`captains/${r.id}`).get()).data();
  assert.equal(c.employment, 'payroll');
  assert.equal(c.features.jobOffers, false);
  assert.deepEqual(c.societyIds, ['soc_phf']);
  assert.deepEqual(c.payout, {method: 'bank', accountNumber: '123456789012', ifsc: 'HDFC0001234'});
  assert.equal(c.upi, '');
  assert.equal(c.serviceArea, undefined, 'no radius chosen: the Captain confirms the map area in the app');
});

test('an area name alone is kept for the Captain to confirm on the map', async () => {
  const {s, db} = await setup();
  const r = await createAdminCaptain(s, admin(), captainInput({societyIds: [], areaLabel: 'Kondapur', radiusKm: 4}));
  const c = (await db.doc(`captains/${r.id}`).get()).data();
  assert.equal(c.serviceArea, undefined);
  assert.deepEqual(c.adminArea, {label: 'Kondapur', radiusKm: 4, societyIds: []});
  assert.equal(r.areaSet, false);
});

test('a Google place picked for the area becomes the map centre', async () => {
  const {s, db} = await setup();
  const r = await createAdminCaptain(s, admin(), captainInput({societyIds: [], areaLabel: 'Kondapur, Hyderabad', areaPlace: {latitude: 17.46, longitude: 78.36}, radiusKm: 3}));
  const c = (await db.doc(`captains/${r.id}`).get()).data();
  assert.deepEqual(c.serviceArea.center, {latitude: 17.46, longitude: 78.36});
  assert.equal(c.serviceArea.label, 'Kondapur, Hyderabad');
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({phone: '9000000009', areaPlace: {latitude: 'x'}})), /suggestions/);
});

test('Add Captain refuses missing checks, unknown societies and duplicate numbers', async () => {
  const {s} = await setup();
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({identityChecked: false})), /checked this person/);
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({employment: 'boss'})), /Payroll or Marketplace/);
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({societyIds: ['soc_old']})), /from the list/);
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({societyIds: [], areaLabel: ''})), /area/);
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({radiusKm: 25})), /1 to 10 km/);
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({payout: {method: 'upi', upi: 'nope'}})), /UPI/);
  await createAdminCaptain(s, admin(), captainInput());
  await assert.rejects(createAdminCaptain(s, admin(), captainInput({name: 'Someone Else'})), /already has a Captain account/);
});

test('an existing customer keeps their customer account when added as a Captain', async () => {
  const {s, db, acc} = await setup();
  acc.byPhone.set('+919876543210', 'cust1');
  await db.doc('users/cust1').set({phone: '+919876543210', roles: ['customer'], name: 'Ravi', customerName: 'Ravi', savedPlaces: [{societyName: 'X'}]});
  const r = await createAdminCaptain(s, admin(), captainInput());
  assert.equal(r.id, 'cust1');
  const u = (await db.doc('users/cust1').get()).data();
  assert.deepEqual(u.roles, ['customer', 'captain']);
  assert.equal(u.customerName, 'Ravi');
  assert.deepEqual(u.savedPlaces, [{societyName: 'X'}]);
});

test('a number whose Captain account was deleted, or is being deleted, is not re-added', async () => {
  const {s, db, acc} = await setup();
  acc.byPhone.set('+919876543210', 'old');
  await db.doc('users/old').set({roles: ['customer'], deletedRoles: {captain: 1}});
  await assert.rejects(createAdminCaptain(s, admin(), captainInput()), /deleted its Captain account/);
  await db.doc('users/old').set({roles: ['captain'], deletingRole: 'captain'});
  await assert.rejects(createAdminCaptain(s, admin(), captainInput()), /being deleted/);
});

test('Add customer (Marketplace) makes an app customer the person signs in to with their phone', async () => {
  const {s, db, acc} = await setup();
  await assert.rejects(createAdminCustomer(s, admin(), {name: 'A', phone: '9876543210'}), /the name/);
  const r = await createAdminCustomer(s, admin(), {name: 'Meera Shah', phone: '9123456780'});
  assert.equal(acc.byPhone.get('+919123456780'), r.id);
  assert.equal(r.newAccount, true);
  const u = (await db.doc(`users/${r.id}`).get()).data();
  assert.deepEqual(u.roles, ['customer']);
  assert.equal(u.customerName, 'Meera Shah');
  assert.equal(u.freeWashes, 0);
  await assert.rejects(createAdminCustomer(s, admin(), {name: 'Meera S', phone: '91234 56780'}), /already has a customer account/);
  // A Captain who becomes a customer keeps the Captain role.
  const cap = await createAdminCaptain(s, admin(), captainInput({phone: '9000000001'}));
  await createAdminCustomer(s, admin(), {name: 'Ravi Kumar', phone: '9000000001'});
  assert.deepEqual((await db.doc(`users/${cap.id}`).get()).data().roles, ['captain', 'customer']);
});

test('Home counts today’s jobs for the current business mode only', async () => {
  const {s, db} = await setup();
  await db.doc('captains/c1').set({approved: true, name: 'Anil', online: true});
  await db.doc('captains/c2').set({approved: true, name: 'Bala', employment: 'payroll'});
  await db.doc('captains/c3').set({approved: true, name: 'Paused', pausedAt: 1});
  await db.doc('captains/c4').set({kycStatus: 'underReview'});
  await db.doc('users/a').set({roles: ['customer']});
  await db.doc('users/b').set({roles: ['captain']});
  const order = (id, o) => db.doc(`orders/${id}`).set({day: '2026-12-14', ref: id, ...o});
  await order('o1', {status: 'paid', startHour: 9, customerFirstName: 'Asha', plate: 'TS09AB1234'});
  await order('o2', {status: 'onTheWay', captainId: 'c1', startHour: 7});
  await order('o3', {status: 'approved', captainId: 'c1', startHour: 6});
  await order('o4', {status: 'pendingPayment', startHour: 8});
  await order('o5', {status: 'planned', operatingModel: 'payroll', startHour: 7});
  await order('o6', {status: 'cancelled', startHour: 10});
  await db.doc('orders/o7').set({day: '2026-12-15', status: 'paid'});
  const home = await getAdminHome(s, admin(false));
  assert.equal(home.model, 'marketplace');
  assert.equal(home.today, '2026-12-14');
  assert.deepEqual(home.jobs.map(j => j.id), ['o3', 'o2', 'o1', 'o6']);
  assert.equal(home.jobs[1].captain, 'Anil');
  assert.equal(home.counts.jobs, 3);
  assert.equal(home.counts.unassigned, 1);
  assert.equal(home.counts.active, 1);
  assert.equal(home.counts.done, 1);
  assert.equal(home.counts.cancelled, 1);
  assert.equal(home.counts.customers, 1);
  assert.equal(home.counts.captains, 1);
  assert.equal(home.counts.online, 1);
  assert.equal(home.counts.paused, 1);
  assert.equal(home.counts.awaitingReview, 1);

  await db.doc('config/operations').set({...(await s.config()), operatingModel: 'payroll'});
  await db.doc('payrollCustomers/p1').set({status: 'active'});
  await db.doc('payrollCustomers/p2').set({status: 'stopped'});
  await db.doc('payrollAlerts/a1').set({read: false});
  await db.doc('payrollBills/p1_2026-12').set({month: '2026-12', amountPaise: 99900, paidPaise: 40000, status: 'partial'});
  await db.doc('payrollBills/p3_2026-12').set({month: '2026-12', amountPaise: 99900, paidPaise: 99900, status: 'paid'});
  const pay = await getAdminHome(s, admin(false));
  assert.deepEqual(pay.jobs.map(j => j.id), ['o5']);
  assert.equal(pay.counts.customers, 1);
  assert.equal(pay.counts.captains, 1);
  assert.equal(pay.counts.payrollAlerts, 1);
  assert.equal(pay.counts.paymentsDue, 1);
  assert.equal(pay.counts.paymentsDuePaise, 59900);
  assert.equal((await db.collection('payrollBills').get()).size, 2, 'Home never creates bills');
});

test('job states read from the order', () => {
  assert.equal(jobState({status: 'paid'}), 'unassigned');
  assert.equal(jobState({status: 'paid', captainId: 'c'}), 'assigned');
  assert.equal(jobState({status: 'washing', captainId: 'c'}), 'active');
  assert.equal(jobState({status: 'photosReady'}), 'done');
  assert.equal(jobState({status: 'planned', finishedAt: 1}), 'done');
  assert.equal(jobState({status: 'missed'}), 'problem');
  assert.equal(jobState({status: 'cancelled'}), 'cancelled');
});
