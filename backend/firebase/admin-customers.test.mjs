// 10 Dec 2026 (Aman): "Find a customer" home page: all, by phone, by locality.
import assert from 'node:assert/strict';
import {before, beforeEach, after, test} from 'node:test';
import {initializeApp, deleteApp} from './functions/node_modules/firebase-admin/lib/esm/app/index.js';
import {getFirestore, Timestamp} from './functions/node_modules/firebase-admin/lib/esm/firestore/index.js';
import {WashKrewService} from './functions/src/service.mjs';

let app, db, service;
const now = Date.parse('2026-12-10T10:00:00+05:30');
const admin = () => ({uid: 'reviewer', token: {email: 'reviewer@example.test', email_verified: true, auth_time: Math.floor(now / 1000), firebase: {sign_in_provider: 'google.com'}}});
const place = (societyName, area) => ({societyId: 's', societyName, area, city: 'Hyderabad', tower: 'T1', floor: '2', parking: 'P1'});

before(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw Error('Run only through Firebase emulators:exec.');
  app = initializeApp({projectId: 'demo-wheelio'}, 'admin-customer-tests'); db = getFirestore(app);
});
after(async () => { await deleteApp(app); });
beforeEach(async () => {
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-wheelio/databases/(default)/documents`, {method: 'DELETE'});
  service = new WashKrewService({db, now: () => now});
  await db.doc('privateConfig/captainReviewers').set({emails: ['reviewer@example.test']});
  await db.doc('users/u1').set({roles: ['customer'], customerName: 'Asha Reddy', phone: '+919876543210', createdAt: Timestamp.fromMillis(now - 3000), savedPlaces: [place('Prestige High Fields', 'Gachibowli')]});
  await db.doc('users/u2').set({roles: ['customer', 'captain'], customerName: 'Vikram', phone: '+919811122233', createdAt: Timestamp.fromMillis(now - 2000), savedPlaces: [place('My Home Avatar', 'Narsingi')]});
  await db.doc('users/u3').set({roles: ['captain'], name: 'Only Captain', phone: '+919800000000'});
  await db.doc('users/u4').set({roles: ['customer'], customerName: 'Gone', phone: '+919800000001', deletionStatus: 'completed'});
  await db.doc('payrollCustomers/pc1').set({name: 'Ravi Kumar', phone: '+919812345678', societyName: 'Prestige High Fields', status: 'active', monthlyPricePaise: 99900, createdAt: Timestamp.fromMillis(now - 1000)});
  await db.doc('captains/c1').set({approved: true, kycStatus: 'approved'});
  await db.doc('captains/c2').set({approved: false, kycStatus: 'underReview'});
  await db.doc('orders/o1').set({customerId: 'u1', ref: 'WH-O1', status: 'approved', day: '2026-12-09', vehicleName: 'Sedan', plate: 'TS09AB1234', societyName: 'Prestige High Fields', pricePaise: 19900, createdAt: Timestamp.fromMillis(now - 500)});
});

test('lists every registered customer (app and offline) with counts and localities', async () => {
  const r = await service.listAdminCustomers(admin(), {});
  assert.equal(r.total, 3); assert.equal(r.appCustomers, 2); assert.equal(r.offlineCustomers, 1);
  assert.deepEqual(r.customers.map(c => c.name), ['Ravi Kumar', 'Vikram', 'Asha Reddy']);
  assert.deepEqual(r.localities[0], {name: 'Prestige High Fields', count: 2});
  assert.deepEqual(r.captains, {approved: 1, awaitingReview: 1});
});

test('searches by phone digits and by locality', async () => {
  assert.deepEqual((await service.listAdminCustomers(admin(), {phone: '98765 43210'})).customers.map(c => c.id), ['u1']);
  assert.deepEqual((await service.listAdminCustomers(admin(), {phone: '+91 98123'})).customers.map(c => c.id), ['pc1']);
  const local = await service.listAdminCustomers(admin(), {locality: 'prestige high fields'});
  assert.deepEqual(local.customers.map(c => c.id).sort(), ['pc1', 'u1']);
  assert.deepEqual((await service.listAdminCustomers(admin(), {locality: 'Narsingi'})).customers.map(c => c.id), ['u2']);
  await assert.rejects(service.listAdminCustomers(admin(), {phone: '9'}), /3 digits/);
});

test('customer detail shows addresses and recent washes; only reviewers can search', async () => {
  const d = await service.getAdminCustomer(admin(), {id: 'u1'});
  assert.equal(d.customer.places[0].societyName, 'Prestige High Fields');
  assert.deepEqual(d.orders.map(o => o.ref), ['WH-O1']);
  const off = await service.getAdminCustomer(admin(), {id: 'pc1', kind: 'offline'});
  assert.equal(off.customer.monthlyPricePaise, 99900);
  await assert.rejects(service.listAdminCustomers({uid: 'x', token: {phone_number: '+919800000000'}}, {}), /verified Google account|Captain review access/);
});
