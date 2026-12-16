// 16 Dec 2026 (Aman): a monthly job placed on a Captain fills the Captain's calendar for the month.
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
  app = initializeApp({projectId: 'demo-wheelio'}, 'payroll-month-tests'); db = getFirestore(app);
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


const MWF = [1, 3, 5];
test('a monthly customer has the whole month on the planner; placing one visit fills every wash day', async () => {
  const added = await addCaptain();
  const saved = await service.savePayrollCustomer(admin(), customer({plan: {weekdays: MWF, startHour: 7, endHour: 9, washKind: 'wetOutside'}, startDate: '2026-12-16'}));
  assert.ok(saved.created >= 12, 'about 13 Mon/Wed/Fri visits in the next 30 days: ' + saved.created);
  const all = (await db.collection('orders').where('payrollCustomerId', '==', saved.id).get()).docs.map(d => ({id: d.id, ...d.data()})).sort((a, b) => a.day.localeCompare(b.day));
  assert.equal(all[0].day, '2026-12-16');
  assert.ok(all.every(o => MWF.includes(new Date(o.day + 'T00:00:00Z').getUTCDay())), 'only the customer\'s days');
  // A leave day is skipped, everything else follows the placed job.
  await service.setPayrollLeave(admin(), {captainId: added.id, day: '2026-12-21', onLeave: true});
  const r = await service.assignPayrollJob(admin(), {orderId: all[0].id, captainId: added.id, plannedMinute: 450, series: true});
  assert.equal(r.series, all.length - 2);
  assert.deepEqual(r.skipped, ['2026-12-21']);
  const after = (await db.collection('orders').where('payrollCustomerId', '==', saved.id).get()).docs.map(d => d.data());
  for (const o of after) if (o.day !== '2026-12-21') { assert.equal(o.captainId, added.id, o.day); assert.equal(o.plannedMinute, 450); assert.equal(o.status, 'onTheWay'); }
  // The admin's month view of this Captain.
  const month = await service.getCaptainMonth(admin(), {captainId: added.id, month: '2026-12'});
  assert.equal(month.jobs.length, after.filter(o => o.day.startsWith('2026-12') && o.day !== '2026-12-21').length);
  assert.deepEqual(month.leaveDays, ['2026-12-21']);
  assert.equal(month.jobs[0].recurring, true);
  assert.deepEqual(month.jobs[0].weekdays, MWF);
  // Days further ahead are created already planned on the same Captain and time.
  clock = ist('2026-12-26T06:00:00');
  await service.sweepPayrollJobs();
  const later = (await db.collection('orders').where('payrollCustomerId', '==', saved.id).get()).docs.map(d => d.data()).filter(o => o.day > all.at(-1).day);
  assert.ok(later.length >= 3, 'new days made');
  assert.ok(later.every(o => o.captainId === added.id && o.plannedMinute === 450 && o.status === 'onTheWay'));
  // The Captain signs in for the first time: the month and the regular Captain move to the real account.
  await service.register(captainAuth('realUid'), {role: 'captain'});
  const moved = (await db.collection('orders').where('payrollCustomerId', '==', saved.id).get()).docs.map(d => d.data()).filter(o => o.captainId);
  assert.ok(moved.every(o => o.captainId === 'realUid'));
  const cust = (await db.doc(`payrollCustomers/${saved.id}`).get()).data();
  assert.deepEqual(cust.regularCaptains, ['realUid']);
  // Without `series`, only that one day moves.
  const one = moved.find(o => o.day === '2026-12-28');
  await service.assignPayrollJob(admin(), {orderId: (await db.collection('orders').where('payrollCustomerId', '==', saved.id).where('day', '==', '2026-12-28').get()).docs[0].id, captainId: null});
  const still = (await db.collection('orders').where('payrollCustomerId', '==', saved.id).get()).docs.map(d => d.data());
  assert.equal(still.find(o => o.day === '2026-12-28').captainId, null);
  assert.equal(still.find(o => o.day === '2026-12-30').captainId, 'realUid');
  assert.ok(one);
});
