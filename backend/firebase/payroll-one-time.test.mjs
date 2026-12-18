// 18 Dec 2026 (Aman): "One-time job" in Add customer, and an order made by clicking a time on a
// Captain's calendar. Python-only behaviour: run through python-parity/run.sh
//   bash backend/firebase/python-parity/run.sh payroll-one-time.test.mjs
import assert from 'node:assert/strict';
import {before, beforeEach, after, test} from 'node:test';
import {initializeApp, deleteApp} from './functions/node_modules/firebase-admin/lib/esm/app/index.js';
import {getFirestore} from './functions/node_modules/firebase-admin/lib/esm/firestore/index.js';
import {WashKrewService} from './functions/src/service.mjs';
import {readFile} from 'node:fs/promises';

let app, db, service, clock;
const base = JSON.parse(await readFile(new URL('./operations.test.json', import.meta.url)));
const ist = s => Date.parse(`${s}+05:30`);
const admin = () => ({uid: 'reviewer', token: {email: 'reviewer@example.test', email_verified: true, auth_time: Math.floor(clock / 1000), firebase: {sign_in_provider: 'google.com'}}});
const customer = (extra = {}) => ({name: 'Ravi Kumar', phone: '98765 43210', societyId: 'soc_avatar', tower: 'T2', flat: '1203',
  vehicles: [{plate: 'KA01AB1234', vehicleKind: 'sedan', parking: '42', floor: 'B2'}], plan: {weekdays: [1, 2, 3, 4, 5, 6, 7], startHour: 7, endHour: 9, washKind: 'wetOutside'},
  monthlyPricePaise: 39900, startDate: '2026-12-18', ...extra});
const addCaptain = () => service.createAdminCaptain(admin(), {name: 'Shivaji Rao', phone: '9000011111', employment: 'payroll', societyIds: ['soc_avatar'],
  payout: {method: 'upi', upi: 'shivaji@okaxis'}, identityChecked: true});
const jobsOf = async id => (await db.collection('orders').where('payrollCustomerId', '==', id).get()).docs.map(d => ({id: d.id, ...d.data()})).filter(o => o.status !== 'cancelled');

before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw Error('Run only through Firebase emulators:exec.');
  app = initializeApp({projectId: 'demo-wheelio'}, 'payroll-one-time-tests'); db = getFirestore(app);
});
after(async () => { await deleteApp(app); });
beforeEach(async () => {
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-wheelio/databases/(default)/documents`, {method: 'DELETE'});
  clock = ist('2026-12-18T06:00:00');
  service = new WashKrewService({db, now: () => clock, evidence: {exists: async () => true, metadata: async () => null}});
  await db.doc('config/operations').set(base);
  await db.doc('privateConfig/captainReviewers').set({emails: ['reviewer@example.test']});
  await service.setOperatingModel(admin(), {model: 'payroll'});
});

test('a one-time job is planned once, on its date, and billed once', async () => {
  const saved = await service.savePayrollCustomer(admin(), customer({startDate: '2026-12-20', plan: {oneTime: true, startHour: 9, endHour: 11, washKind: 'wetOutside'}}));
  assert.equal(saved.created, 1);
  const jobs = await jobsOf(saved.id);
  assert.deepEqual(jobs.map(j => j.day), ['2026-12-20']);
  assert.equal(jobs[0].oneTime, true);
  const day = await service.getPayrollDay(admin(), {day: '2026-12-20'});
  const shown = day.jobs.find(j => j.id === jobs[0].id);
  assert.equal(shown.oneTime, true); assert.equal(shown.recurring, false);
  assert.equal((await service.listPayrollBills(admin(), {month: '2026-12'})).bills.length, 1);
  assert.equal((await service.listPayrollBills(admin(), {month: '2027-01'})).bills.length, 0);
  // Editing it keeps the one job; a date in the past is refused for a new one.
  await service.savePayrollCustomer(admin(), customer({id: saved.id, startDate: '2026-12-20', plan: {oneTime: true, startHour: 10, endHour: 12, washKind: 'wetOutside'}}));
  assert.deepEqual((await jobsOf(saved.id)).map(j => [j.day, j.startHour]), [['2026-12-20', 10]]);
  await assert.rejects(service.savePayrollCustomer(admin(), customer({phone: '9876500000', startDate: '2026-12-17', plan: {oneTime: true, startHour: 9, endHour: 11}})), /today or a later date/);
});

test('an order made from a time on the calendar lands on that Captain at that time', async () => {
  const captain = await addCaptain();
  const saved = await service.savePayrollCustomer(admin(), customer({
    vehicles: [{plate: 'KA01AB1234', vehicleKind: 'sedan'}, {plate: 'KA01AB9999', vehicleKind: 'bike'}],
    plan: {oneTime: true, startHour: 7, endHour: 10, washKind: 'wetOutside'}, placeOn: {captainId: captain.id, minute: 435}}));
  assert.equal(saved.placed, 2);
  const jobs = (await jobsOf(saved.id)).sort((a, b) => a.plannedMinute - b.plannedMinute);
  assert.deepEqual(jobs.map(j => [j.day, j.captainId, j.plannedMinute]), [['2026-12-18', captain.id, 435], ['2026-12-18', captain.id, 455]]);
  // A repeating customer made the same way keeps that Captain and time on every wash day.
  const weekly = await service.savePayrollCustomer(admin(), customer({phone: '9876511111', vehicles: [{plate: 'TS09EA4521', vehicleKind: 'hatchback'}],
    plan: {weekdays: [5], startHour: 8, endHour: 10, washKind: 'wetOutside'}, placeOn: {captainId: captain.id, minute: 480}}));
  const all = await jobsOf(weekly.id);
  assert.ok(all.length >= 4);
  for (const o of all) { assert.equal(o.captainId, captain.id, o.day); assert.equal(o.plannedMinute, 480); }
});
