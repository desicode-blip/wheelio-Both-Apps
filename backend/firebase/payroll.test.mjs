// 7 Dec 2026 (OP-PAYROLL): payroll Captain mode. Admin-created customers, monthly UPI bills,
// the day planner, Can't do / leave reassignment, and the end-of-workday missed-job sweep.
import assert from 'node:assert/strict';
import {before, beforeEach, after, test} from 'node:test';
import {initializeApp, deleteApp} from './functions/node_modules/firebase-admin/lib/esm/app/index.js';
import {getFirestore} from './functions/node_modules/firebase-admin/lib/esm/firestore/index.js';
import {WashKrewService} from './functions/src/service.mjs';
import {MODEL_FEATURES, captainFeatures, weekday, parkingLevel, smartPlan} from './functions/src/payroll.mjs';
import {readFile} from 'node:fs/promises';

let app, db, service, clock;
const base = JSON.parse(await readFile(new URL('./operations.test.json', import.meta.url)));
const ist = s => Date.parse(`${s}+05:30`);
const admin = () => ({uid: 'reviewer', token: {email: 'reviewer@example.test', email_verified: true, auth_time: Math.floor(clock / 1000), firebase: {sign_in_provider: 'google.com'}}});
const captain = uid => ({uid, token: {phone_number: '+919876500000'}});
// 7 Dec 2026 is a Monday.
const customer = (extra = {}) => ({name: 'Ravi Kumar', phone: '98765 43210', societyId: 'soc_avatar', tower: 'T2', flat: '1203',
  vehicles: [{plate: 'KA01AB1234', vehicleKind: 'sedan', parking: 'B1-42'}], plan: {weekdays: [1, 3, 5], startHour: 7, endHour: 9, washKind: 'wetOutside'},
  monthlyPricePaise: 99900, startDate: '2026-12-01', ...extra});

before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw Error('Run only through Firebase emulators:exec.');
  app = initializeApp({projectId: 'demo-wheelio'}, 'payroll-tests'); db = getFirestore(app);
});
after(async () => { await deleteApp(app); });
beforeEach(async () => {
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-wheelio/databases/(default)/documents`, {method: 'DELETE'});
  clock = ist('2026-12-07T06:00:00');
  service = new WashKrewService({db, now: () => clock});
  await db.doc('config/operations').set(base);
  await db.doc('privateConfig/captainReviewers').set({emails: ['reviewer@example.test']});
  for (const [id, name] of [['capA', 'Anil Rao'], ['capB', 'Bala Singh']])
    await db.doc(`captains/${id}`).set({approved: true, name, paymentMode: base.paymentMode, activeJobCount: 0});
});

async function payrollOn() {
  await service.setOperatingModel(admin(), {model: 'payroll', note: 'Start Prestige High Fields'});
  await service.setCaptainEmployment(admin(), {captainId: 'capA', employment: 'payroll'});
  await service.setCaptainEmployment(admin(), {captainId: 'capB', employment: 'payroll'});
}

test('the switch turns model features on and off and is recorded', async () => {
  await assert.rejects(service.savePayrollCustomer(admin(), customer()), /Switch the operating model to Payroll/);
  const r = await service.setOperatingModel(admin(), {model: 'payroll', note: 'Start Prestige High Fields'});
  assert.deepEqual(r.features, MODEL_FEATURES.payroll);
  const cfg = (await db.doc('config/operations').get()).data();
  assert.equal(cfg.operatingModel, 'payroll');
  assert.equal(cfg.features.openJobOffers, false);
  assert.equal((await db.collection('operatingModelChanges').get()).size, 1);
  await service.setOperatingModel(admin(), {model: 'marketplace', note: 'Back to marketplace'});
  assert.equal((await db.doc('config/operations').get()).data().features.inAppPayment, true);
});

test('only an approved Captain can be marked payroll, and their app features follow', async () => {
  await db.doc('captains/new').set({approved: false, name: 'New'});
  await assert.rejects(service.setCaptainEmployment(admin(), {captainId: 'new', employment: 'payroll'}), /Approve this Captain/);
  await service.setCaptainEmployment(admin(), {captainId: 'capA', employment: 'payroll'});
  const c = (await db.doc('captains/capA').get()).data();
  assert.deepEqual(c.features, captainFeatures('payroll'));
  assert.equal(c.features.jobOffers, false);
  assert.equal(c.features.customerWhatsAppPhotos, true);
});

test('admin creates a customer once per phone number', async () => {
  await payrollOn();
  const {id} = await service.savePayrollCustomer(admin(), customer());
  const saved = (await db.doc(`payrollCustomers/${id}`).get()).data();
  assert.equal(saved.phone, '+919876543210');
  assert.equal(saved.societyName, 'My Home Avatar');
  await assert.rejects(service.savePayrollCustomer(admin(), customer({name: 'Someone else'})), /already exists/);
  await service.savePayrollCustomer(admin(), {...customer({name: 'Ravi K'}), id});
  assert.equal((await db.doc(`payrollCustomers/${id}`).get()).data().name, 'Ravi K');
});

test('monthly bills are created once and payments are recorded', async () => {
  await payrollOn();
  await service.savePayrollSettings(admin(), {upiId: 'washkrew@okicici', payeeName: 'WashKrew', billingDay: 1, workdayEndHour: 23});
  const {id} = await service.savePayrollCustomer(admin(), customer());
  const first = await service.listPayrollBills(admin(), {month: '2026-12'});
  assert.equal(first.bills.length, 1);
  assert.equal(first.upiId, 'washkrew@okicici');
  assert.equal(first.bills[0].amountPaise, 99900);
  assert.equal((await service.listPayrollBills(admin(), {month: '2026-12'})).bills.length, 1);
  await service.recordPayrollPayment(admin(), {billId: `${id}_2026-12`, amountPaise: 50000, paidOn: '2026-12-02', upiRef: '123456'});
  await assert.rejects(service.recordPayrollPayment(admin(), {billId: `${id}_2026-12`, amountPaise: 49900, paidOn: '2026-12-03', upiRef: '123456'}), /already recorded/);
  const paid = await service.recordPayrollPayment(admin(), {billId: `${id}_2026-12`, amountPaise: 49900, paidOn: '2026-12-03', upiRef: '654321'});
  assert.equal(paid.status, 'paid');
  // January shows December's balance as earlier due only while it is unpaid.
  const jan = await service.listPayrollBills(admin(), {month: '2027-01'});
  assert.equal(jan.bills[0].earlierDuePaise, 0);
});

test('the planner creates the day from plans, assigns by drag and drop, and respects leave', async () => {
  await payrollOn();
  await service.savePayrollCustomer(admin(), customer());
  assert.equal(weekday('2026-12-07'), 1);
  const day = await service.getPayrollDay(admin(), {day: '2026-12-07'});
  assert.equal(day.jobs.length, 1);
  assert.equal(day.jobs[0].status, 'planned');
  assert.equal(day.captains.length, 2);
  assert.equal((await service.getPayrollDay(admin(), {day: '2026-12-08'})).jobs.length, 0); // Tuesday is not a wash day
  const job = day.jobs[0].id;
  await service.assignPayrollJob(admin(), {orderId: job, captainId: 'capA', plannedHour: 7});
  let o = (await db.doc(`orders/${job}`).get()).data();
  assert.equal(o.status, 'onTheWay');
  assert.equal(o.captainId, 'capA');
  assert.equal(o.captainPayPaise, 0);
  assert.equal(o.customerWhatsApp, '+919876543210');
  assert.equal((await db.doc('captains/capA').get()).data().activeJobCount, 1);
  await service.assignPayrollJob(admin(), {orderId: job, captainId: null});
  assert.equal((await db.doc(`orders/${job}`).get()).data().status, 'planned');
  assert.equal((await db.doc('captains/capA').get()).data().activeJobCount, 0);
  await service.setPayrollLeave(admin(), {captainId: 'capB', day: '2026-12-07', onLeave: true});
  await assert.rejects(service.assignPayrollJob(admin(), {orderId: job, captainId: 'capB'}), /on leave/);
});

test("Can't do hands the job to another payroll Captain the same day, else the next day", async () => {
  await payrollOn();
  await service.savePayrollCustomer(admin(), customer());
  const job = (await service.getPayrollDay(admin(), {day: '2026-12-07'})).jobs[0].id;
  await service.assignPayrollJob(admin(), {orderId: job, captainId: 'capA'});
  await assert.rejects(service.payrollCantDo(captain('capB'), {orderId: job, reason: 'Bike broke down'}), /not yours/);
  const r = await service.payrollCantDo(captain('capA'), {orderId: job, reason: 'Bike broke down'});
  assert.equal(r.outcome, 'reassigned');
  assert.equal((await db.doc(`orders/${job}`).get()).data().captainId, 'capB');
  // capA is on leave, so when capB also can't do it nobody is free and it moves to the next day.
  await service.setPayrollLeave(admin(), {captainId: 'capA', day: '2026-12-07', onLeave: true});
  const moved = await service.payrollCantDo(captain('capB'), {orderId: job, reason: 'Gate closed'});
  assert.equal(moved.outcome, 'nextDay');
  assert.equal((await db.doc(`orders/${job}`).get()).data().status, 'missed');
  const copy = (await db.doc(`orders/${moved.orderId}`).get()).data();
  assert.equal(copy.day, '2026-12-08');
  assert.equal(copy.status, 'planned');
  assert.equal(copy.carriedFrom, job);
  const alerts = await service.listPayrollAlerts(admin(), {});
  assert.deepEqual(alerts.alerts.map(a => a.kind).sort(), ['cantDo', 'cantDo', 'movedNextDay', 'reassigned']);
});

test('the sweep warns when late, counts same-day completion, and moves unfinished jobs after the workday', async () => {
  await payrollOn();
  await service.savePayrollSettings(admin(), {upiId: 'washkrew@okicici', payeeName: 'WashKrew', billingDay: 1, workdayEndHour: 23, alertEmails: ['ops@example.test'], alertWhatsApp: ['9876500001']});
  await service.savePayrollCustomer(admin(), customer());
  await service.savePayrollCustomer(admin(), customer({name: 'Sita', phone: '9876543211', vehicles: [{plate: 'KA01CD5678', vehicleKind: 'hatchback'}]}));
  const jobs = (await service.getPayrollDay(admin(), {day: '2026-12-07'})).jobs.map(j => j.id).sort();
  for (const j of jobs) await service.assignPayrollJob(admin(), {orderId: j, captainId: 'capA'});
  // 10 AM: both windows (7 to 9) have passed, so admin gets one late alert per job, only once.
  clock = ist('2026-12-07T10:00:00');
  assert.deepEqual(await service.sweepPayrollJobs(), {late: 2, missed: 0});
  assert.deepEqual(await service.sweepPayrollJobs(), {late: 0, missed: 0});
  assert.equal((await db.collection('mail').get()).size, 2);
  assert.equal((await db.collection('whatsappOutbox').get()).size, 2);
  // Late is not missed: the existing booking deadline check leaves payroll jobs alone.
  await service.checkBookingDeadline(jobs[0]);
  assert.equal((await db.doc(`orders/${jobs[0]}`).get()).data().status, 'onTheWay');
  // One job is finished in the evening (washing at the sweep), the other is never started.
  await db.doc(`orders/${jobs[0]}`).update({status: 'washing', arrivedAt: new Date()});
  clock = ist('2026-12-07T23:05:00');
  const r = await service.sweepPayrollJobs();
  assert.equal(r.missed, 1);
  assert.equal((await db.doc(`orders/${jobs[0]}`).get()).data().status, 'washing');
  assert.equal((await db.doc(`orders/${jobs[1]}`).get()).data().status, 'missed');
  // Tuesday is no wash day, but the carried job is there for the planner.
  const tue = await service.getPayrollDay(admin(), {day: '2026-12-08'});
  assert.equal(tue.jobs.length, 1);
  assert.equal(tue.jobs[0].carriedFrom, jobs[1]);
});

test('a payroll Captain gets the WhatsApp message with a link to the first photo', async () => {
  await payrollOn();
  service.evidence = {signedUrl: async (path, expires) => `https://storage.example/${path}?expires=${expires}`};
  await service.savePayrollCustomer(admin(), customer());
  const job = (await service.getPayrollDay(admin(), {day: '2026-12-07'})).jobs[0].id;
  await service.assignPayrollJob(admin(), {orderId: job, captainId: 'capA'});
  await assert.rejects(service.payrollPhotoLink(captain('capA'), {orderId: job, stage: 'before'}), /Upload the before photos first/);
  await db.doc(`orders/${job}`).update({evidence: {before_0: {path: 'evidence/job/before_0.jpg'}, before_1: {path: 'evidence/job/before_1.jpg'}}});
  const r = await service.payrollPhotoLink(captain('capA'), {orderId: job, stage: 'before'});
  assert.equal(r.phone, '+919876543210');
  assert.match(r.text, /^WashKrew: Before wash photo of your sedan KA01AB1234\. https:\/\/storage\.example\/evidence\/job\/before_0\.jpg/);
  assert.ok((await db.doc(`orders/${job}`).get()).data().whatsappPhotos.before);
  await assert.rejects(service.payrollPhotoLink(captain('capB'), {orderId: job, stage: 'before'}), /not yours/);
});

test('10 Dec: parking levels are read from free text', () => {
  assert.deepEqual(['B3-42', 'basement 2', '-1', 'G-12', 'Stilt 4', 'P2-10', 'Visitor'].map(parkingLevel), ['B3', 'B2', 'B1', 'G', 'S', 'P2', '']);
});

test('10 Dec: smart plan keeps a parking level together and goes deepest first', () => {
  const j = (id, parking, startHour = 7, societyName = 'PHF') => ({id, parking, startHour, endHour: startHour + 3, societyName, tower: 'T1'});
  const jobs = [j('a', 'B1-5'), j('b', 'B3-2'), j('c', 'B3-9'), j('d', 'B1-1'), j('e', 'G-3'), j('f', 'B3-4')];
  const one = smartPlan(jobs, [{id: 'cap'}]).sort((x, y) => x.planSeq - y.planSeq).map(r => r.id);
  assert.deepEqual(one, ['b', 'f', 'c', 'd', 'a', 'e']);
  // Two Captains: whole levels go to one Captain each, loads stay close.
  const two = smartPlan(jobs, [{id: 'A'}, {id: 'B'}]);
  const level = id => parkingLevel(jobs.find(x => x.id === id).parking);
  for (const l of ['B3', 'B1', 'G']) assert.equal(new Set(two.filter(r => level(r.id) === l).map(r => r.captainId)).size, 1);
  const counts = ['A', 'B'].map(c => two.filter(r => r.captainId === c).length);
  assert.ok(Math.abs(counts[0] - counts[1]) <= 2);
  // 20 minutes per job, from the window start.
  assert.deepEqual(smartPlan(jobs, [{id: 'cap'}]).sort((x, y) => x.planSeq - y.planSeq).slice(0, 4).map(r => r.plannedMinute), [420, 440, 460, 480]);
});

test('10 Dec: smart plan assigns the day in one tap and leaves started jobs alone', async () => {
  await payrollOn();
  for (const [i, parking] of ['B3-10', 'B1-4', 'B3-2', 'G-7'].entries())
    await service.savePayrollCustomer(admin(), customer({name: 'Cust ' + i, phone: '9876500' + String(100 + i), vehicles: [{plate: 'KA01AB12' + (10 + i), vehicleKind: 'sedan', parking}]}));
  const day = await service.getPayrollDay(admin(), {day: '2026-12-07'});
  assert.equal(day.jobs.length, 4);
  const r = await service.smartPlanPayrollDay(admin(), {day: '2026-12-07'});
  assert.equal(r.planned, 4);
  const after = (await service.getPayrollDay(admin(), {day: '2026-12-07'})).jobs;
  assert.ok(after.every(x => x.captainId && x.planSeq));
  const b3 = after.filter(x => x.level === 'B3');
  assert.equal(new Set(b3.map(x => x.captainId)).size, 1);
  const total = (await db.doc('captains/capA').get()).data().activeJobCount + (await db.doc('captains/capB').get()).data().activeJobCount;
  assert.equal(total, 4);
  await assert.rejects(service.smartPlanPayrollDay(admin(), {day: '2026-12-07', captainIds: ['nobody']}), /No payroll Captain/);
});
