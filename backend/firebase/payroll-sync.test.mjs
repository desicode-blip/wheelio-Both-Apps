// 15 Dec 2026 (Aman: "the admin portal and the Captain app must sync without any glitch").
// End to end through the real service code on the Firestore emulator: admin adds a payroll
// Captain who has never opened the app, adds a customer, plans the day, the Captain signs in
// for the first time and finds the job, does it, and the admin sees it done. Plus the audit
// fixes (A06, A08, A10, A12, A16).
import assert from 'node:assert/strict';
import {before, beforeEach, after, test} from 'node:test';
import {initializeApp, deleteApp} from './functions/node_modules/firebase-admin/lib/esm/app/index.js';
import {getFirestore} from './functions/node_modules/firebase-admin/lib/esm/firestore/index.js';
import {WashKrewService} from './functions/src/service.mjs';
import {inviteKycKey} from './functions/src/admin-people.mjs';
import {readFile} from 'node:fs/promises';

let app, db, service, clock;
const base = JSON.parse(await readFile(new URL('./operations.test.json', import.meta.url)));
const ist = s => Date.parse(`${s}+05:30`);
const admin = () => ({uid: 'reviewer', token: {email: 'reviewer@example.test', email_verified: true, auth_time: Math.floor(clock / 1000), firebase: {sign_in_provider: 'google.com'}}});
const PHONE = '+919000011111';
const captainAuth = uid => ({uid, token: {phone_number: PHONE, auth_time: Math.floor(clock / 1000)}});
const customer = (extra = {}) => ({name: 'Ravi Kumar', phone: '98765 43210', societyId: 'soc_avatar', tower: 'T2', flat: '1203',
  vehicles: [{plate: 'KA01AB1234', vehicleKind: 'sedan', parking: '42', floor: 'B2'}], plan: {weekdays: [1, 2, 3, 4, 5, 6, 7], startHour: 7, endHour: 9, washKind: 'wetOutside'},
  monthlyPricePaise: 99900, startDate: '2026-12-01', ...extra});
const addCaptain = (extra = {}) => service.createAdminCaptain(admin(), {name: 'Shivaji Rao', phone: PHONE.slice(3), employment: 'payroll', societyIds: ['soc_avatar'],
  payout: {method: 'upi', upi: 'shivaji@okaxis'}, identityChecked: true, ...extra});

before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw Error('Run only through Firebase emulators:exec.');
  app = initializeApp({projectId: 'demo-wheelio'}, 'payroll-sync-tests'); db = getFirestore(app);
});
after(async () => { await deleteApp(app); });
beforeEach(async () => {
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-wheelio/databases/(default)/documents`, {method: 'DELETE'});
  clock = ist('2026-12-16T06:00:00');
  service = new WashKrewService({db, now: () => clock, evidence: {exists: async () => true, metadata: async () => null}});
  await db.doc('config/operations').set(base);
  await db.doc('privateConfig/captainReviewers').set({emails: ['reviewer@example.test']});
  await service.setOperatingModel(admin(), {model: 'payroll'});
});

test('golden path: add Captain, add customer, plan, Captain signs in and sees the job, finishes, admin sees done', async () => {
  const added = await addCaptain();
  const temp = inviteKycKey(PHONE);
  assert.equal(added.id, temp);
  // Shows on the planner at once, marked as not signed in yet.
  await service.savePayrollCustomer(admin(), customer());
  let day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  const cap = day.captains.find(c => c.id === temp);
  assert.ok(cap, 'the new Captain is on the planner before signing in');
  assert.equal(cap.pendingSignIn, true);
  assert.equal(day.jobs.length, 1);
  await service.assignPayrollJob(admin(), {orderId: day.jobs[0].id, captainId: temp, plannedMinute: 7 * 60 + 30});
  const jobId = day.jobs[0].id;
  let o = (await db.doc(`orders/${jobId}`).get()).data();
  assert.equal(o.status, 'onTheWay');
  assert.equal(o.plannedMinute, 450);
  assert.equal(o.floor, 'B2', 'the parking floor reaches the Captain');
  assert.equal(o.tower, 'T2 · 1203');
  // Captain directory shows them as invited.
  const dir = await service.listCaptainDirectory(admin(), {});
  assert.equal(dir.captains.find(c => c.id === temp).status, 'invited');

  // First SMS sign-in in the Captain app.
  const reg = await service.register(captainAuth('realUid'), {role: 'captain'});
  assert.equal(reg.name, 'Shivaji Rao');
  o = (await db.doc(`orders/${jobId}`).get()).data();
  assert.equal(o.captainId, 'realUid', 'the planned job is now in the Captain app (orders where captainId == uid)');
  assert.equal(o.captain.id, 'realUid');
  const c = (await db.doc('captains/realUid').get()).data();
  assert.equal(c.approved, true);
  assert.equal(c.employment, 'payroll');
  assert.equal(c.features.plannedJobs, true);
  assert.equal(c.kycKey, temp, 'ID photos stay findable');
  assert.equal((await db.doc(`captains/${temp}`).get()).exists, false);
  day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  assert.deepEqual(day.captains.map(x => x.id), ['realUid']);
  assert.equal(day.jobs[0].captainId, 'realUid');

  // The Captain works the job; the window opened at 7:00.
  clock = ist('2026-12-16T07:31:00');
  const me = captainAuth('realUid');
  await service.progress(me, {orderId: jobId, action: 'arrived'});
  await service.progress(me, {orderId: jobId, action: 'start'}).catch(() => {});
  // Photos are checked by Storage in production; set them as the app would after uploads.
  await db.doc(`orders/${jobId}`).update({evidence: Object.fromEntries(['before', 'after'].flatMap(s => [0, 1, 2, 3].map(i => [`${s}_${i}`, {path: `orders/${jobId}/realUid/${s}_${i}.jpg`}])))});
  await service.progress(me, {orderId: jobId, action: 'start'});
  await service.progress(me, {orderId: jobId, action: 'finish', skipPhotoAi: true, aiPhotoConsentVersion: (await import('./functions/src/ai-photo-consent.mjs')).AI_PHOTO_CONSENT_VERSION});
  day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  assert.equal(day.jobs[0].status, 'photosReady');
  assert.ok(day.jobs[0].finishedAt, 'admin sees it finished');
  const home = await service.getAdminHome(admin(), {});
  assert.equal(home.counts.done, 1);
});

test('a Captain added before 15 Dec (invite only) gets a record when Home opens', async () => {
  const temp = inviteKycKey(PHONE);
  await db.doc(`adminInvites/captain_${PHONE}`).set({role: 'captain', phone: PHONE, name: 'Old Invite', captain: {name: 'Old Invite', phone: PHONE, approved: true, kycStatus: 'approved', employment: 'payroll', societyIds: ['soc_avatar'], kycKey: temp, addedByAdmin: {by: 'x'}}, reviewer: {email: 'reviewer@example.test'}});
  await service.getAdminHome(admin(), {});
  assert.equal((await db.doc(`captains/${temp}`).get()).data().pendingSignIn, true);
  assert.equal((await db.doc(`adminInvites/captain_${PHONE}`).get()).data().captainId, temp);
  await service.register(captainAuth('u9'), {role: 'captain'});
  assert.equal((await db.doc('captains/u9').get()).data().approved, true);
});

test('removing a Captain who never signed in puts their jobs back and frees the number', async () => {
  const {id} = await addCaptain();
  await service.savePayrollCustomer(admin(), customer());
  const day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  await service.assignPayrollJob(admin(), {orderId: day.jobs[0].id, captainId: id, plannedHour: 7});
  const r = await service.setCaptainAccess(admin(), {captainId: id, action: 'delete'});
  assert.equal(r.status, 'removed');
  assert.equal((await db.doc(`orders/${day.jobs[0].id}`).get()).data().captainId, null);
  assert.equal((await db.doc(`adminInvites/captain_${PHONE}`).get()).exists, false);
  await addCaptain();
});

test('A06: paused or closed Captains cannot be planned; pausing releases their unstarted jobs', async () => {
  await db.doc('captains/capA').set({approved: true, name: 'Anil', employment: 'payroll', activeJobCount: 0});
  await service.savePayrollCustomer(admin(), customer());
  const day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  const id = day.jobs[0].id;
  await service.assignPayrollJob(admin(), {orderId: id, captainId: 'capA', plannedHour: 7});
  const r = await service.setCaptainAccess(admin(), {captainId: 'capA', action: 'pause'});
  assert.equal(r.releasedJobs, 1);
  assert.equal((await db.doc(`orders/${id}`).get()).data().status, 'planned');
  await assert.rejects(service.assignPayrollJob(admin(), {orderId: id, captainId: 'capA', plannedHour: 7}), /paused/);
});

test('A08: smart plan keeps a job that already has a time; A07 late jobs are named', async () => {
  await db.doc('captains/capA').set({approved: true, name: 'Anil', employment: 'payroll', activeJobCount: 0});
  await service.savePayrollCustomer(admin(), customer({plan: {weekdays: [1, 2, 3, 4, 5, 6, 7], startHour: 6, endHour: 7, washKind: 'wetOutside'}}));
  await service.savePayrollCustomer(admin(), customer({name: 'Sita', phone: '9876543211', vehicles: [{plate: 'KA01ZZ0001', vehicleKind: 'sedan', parking: '1', floor: 'B1'}], plan: {weekdays: [1, 2, 3, 4, 5, 6, 7], startHour: 6, endHour: 9, washKind: 'wetOutside'}}));
  const day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  const ravi = day.jobs.find(j => j.plate === 'KA01AB1234'), sita = day.jobs.find(j => j.plate === 'KA01ZZ0001');
  await service.assignPayrollJob(admin(), {orderId: ravi.id, captainId: 'capA', plannedMinute: 6 * 60});
  const r = await service.smartPlanPayrollDay(admin(), {day: '2026-12-16'});
  assert.equal((await db.doc(`orders/${ravi.id}`).get()).data().plannedMinute, 360, 'kept at 6:00');
  assert.equal((await db.doc(`orders/${sita.id}`).get()).data().plannedMinute, 380, 'new job goes after it');
  assert.equal(r.late, 0);
});

test('A10: editing a customer updates or cancels their future jobs, and they return when active again', async () => {
  const {id} = await service.savePayrollCustomer(admin(), customer());
  const day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  const jobId = day.jobs[0].id;
  await service.savePayrollCustomer(admin(), customer({id, tower: 'T9', notes: 'Gate 2'}));
  let o = (await db.doc(`orders/${jobId}`).get()).data();
  assert.equal(o.tower, 'T9 · 1203');
  assert.equal(o.note, 'Gate 2');
  await service.savePayrollCustomer(admin(), customer({id, status: 'paused'}));
  o = (await db.doc(`orders/${jobId}`).get()).data();
  assert.equal(o.status, 'cancelled');
  await service.savePayrollCustomer(admin(), customer({id, status: 'active'}));
  await service.getPayrollDay(admin(), {day: '2026-12-16'});
  assert.equal((await db.doc(`orders/${jobId}`).get()).data().status, 'planned');
});

test('A12: a missed job is not doubled when the vehicle already has a wash the next day', async () => {
  await service.savePayrollCustomer(admin(), customer());
  await service.getPayrollDay(admin(), {day: '2026-12-16'});
  await service.getPayrollDay(admin(), {day: '2026-12-17'});
  clock = ist('2026-12-16T23:30:00');
  await service.sweepPayrollJobs();
  const tomorrow = (await db.collection('orders').where('day', '==', '2026-12-17').get()).docs;
  assert.equal(tomorrow.length, 1, 'one visit tomorrow, not two');
});

test('A16: payments cannot exceed what is due and a UPI reference is used once', async () => {
  await service.savePayrollCustomer(admin(), customer());
  const {bills} = await service.listPayrollBills(admin(), {month: '2026-12'});
  await assert.rejects(service.recordPayrollPayment(admin(), {billId: bills[0].id, amountPaise: 100000, paidOn: '2026-12-16'}), /more than what is due/);
  await service.recordPayrollPayment(admin(), {billId: bills[0].id, amountPaise: 50000, paidOn: '2026-12-16', upiRef: 'UPI123'});
  await assert.rejects(service.recordPayrollPayment(admin(), {billId: bills[0].id, amountPaise: 100, paidOn: '2026-12-16', upiRef: 'UPI123'}), /already recorded/);
});

// 15 Dec 2026: a payroll customer who also uses the Customer app is linked by phone.
const custAuth = (uid, phone = '+919876543210') => ({uid, token: {phone_number: phone, auth_time: Math.floor(clock / 1000)}});

test('payroll customer and Customer app account with the same number are linked, both ways round', async () => {
  await service.savePayrollCustomer(admin(), customer());
  const day = await service.getPayrollDay(admin(), {day: '2026-12-16'});
  const jobId = day.jobs[0].id;
  await service.register(custAuth('cust1'), {role: 'customer', name: 'Ravi'});
  const o = (await db.doc(`orders/${jobId}`).get()).data();
  assert.equal(o.appCustomerId, 'cust1');
  assert.match(o.customerId, /^payroll_/, 'customerId stays the payroll id, so app booking actions never apply');
  await assert.rejects(service.approve(custAuth('cust1'), {orderId: jobId}));
  const next = await service.getPayrollDay(admin(), {day: '2026-12-17'});
  assert.equal((await db.doc(`orders/${next.jobs[0].id}`).get()).data().appCustomerId, 'cust1');
  // Other way round: app account first, admin adds the payroll customer later.
  await service.register(custAuth('cust2', '+919876500000'), {role: 'customer', name: 'Asha'});
  const {id} = await service.savePayrollCustomer(admin(), customer({name: 'Asha K', phone: '98765 00000'}));
  assert.equal((await db.doc(`payrollCustomers/${id}`).get()).data().appUid, 'cust2');
  assert.equal((await db.doc('users/cust2').get()).data().payrollCustomerId, id);
  const detail = await service.getAdminCustomer(admin(), {kind: 'offline', id});
  assert.equal(detail.customer.appLinked, true);
});
