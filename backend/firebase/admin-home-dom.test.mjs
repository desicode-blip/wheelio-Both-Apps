// 14 Dec 2026 (Aman): admin Home page, Add customer and Add Captain forms.
import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';

const dom = new JSDOM('<!doctype html><div id="root"></div><section id="switch"></section>');
globalThis.document = dom.window.document;
const {initHome, alertItems} = await import('../../apps/admin/public/home-admin.mjs');
const {initPeople, captainRequest, validMobile} = await import('../../apps/admin/public/people-admin.mjs');
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };

const home = {model: 'marketplace', today: '2026-12-14', counts: {customers: 120, captains: 8, online: 3, paused: 1, awaitingReview: 2, jobs: 3, unassigned: 1, active: 1, done: 1, problems: 0, cancelled: 1, payrollAlerts: 0, paymentsDue: 0, paymentsDuePaise: 0},
  jobs: [{id: 'o1', ref: 'WH-1', state: 'done', startHour: 6, endHour: 8, customer: 'Asha', plate: 'TS09AB1234', vehicle: 'Sedan', place: 'PHF, Gachibowli', captain: 'Anil'},
    {id: 'o2', ref: 'WH-2', state: 'unassigned', startHour: 9, endHour: 11, customer: 'Ravi', plate: 'TS08ZZ0001', vehicle: 'SUV', place: 'Avali', captain: null},
    {id: 'o3', ref: 'WH-3', state: 'cancelled', startHour: 10, customer: 'Kiran', plate: 'X', place: '', captain: null}],
  moreJobs: 0, societies: [{id: 'soc_phf', name: 'Prestige High Fields', area: 'Gachibowli', mapped: true}]};

test('alerts list what needs the admin in each business mode', () => {
  const m = alertItems('marketplace', home, {reports: 1, refunds: 0, selfies: 2, deletions: 1});
  assert.deepEqual(m.map(i => i.href), ['#home-jobs', '#/captains', '#/reports', '#/selfies', '#/deletions']);
  const p = alertItems('payroll', {counts: {unassigned: 0, problems: 1, awaitingReview: 0, payrollAlerts: 3, paymentsDue: 2, paymentsDuePaise: 199800}}, {reports: 5});
  assert.deepEqual(p.map(i => i.href), ['#/payroll', '#/payroll', '#/payroll']);
  assert.match(p[2].detail, /₹1,998 due/);
  assert.deepEqual(alertItems('marketplace', {counts: {}}, {}), []);
});

test('Home shows the switch, KPIs, today’s jobs with filters, alerts and quick actions', async () => {
  const root = document.getElementById('root'), sw = document.getElementById('switch');
  const clicks = [];
  const portal = initHome({call: async name => { assert.equal(name, 'getAdminHome'); return home; }, message: () => {}, root, switchRoot: sw, getModel: () => 'marketplace',
    getCounts: () => ({reports: 1}), onAddCustomer: () => clicks.push('customer'), onAddCaptain: () => clicks.push('captain'), onFind: () => clicks.push('find')});
  await portal.load();
  assert.ok(root.contains(sw), 'the master switch sits on Home');
  assert.match(root.querySelector('h1').textContent, /Home/);
  const kpis = [...root.querySelectorAll('.home-kpi strong')].map(e => e.textContent);
  assert.deepEqual(kpis, ['120', '8', '3', '2']);
  const rows = () => [...root.querySelectorAll('#home-jobs tbody tr')].map(r => r.cells[1].querySelector('strong').textContent);
  assert.deepEqual(rows(), ['Asha', 'Ravi'], 'cancelled jobs are left out of All');
  [...root.querySelectorAll('#home-jobs .segmented button')].find(b => b.textContent === 'Needs a Captain').click();
  assert.deepEqual(rows(), ['Ravi']);
  assert.match(root.querySelector('.home-alerts').textContent, /1 wash problem to decide/);
  [...root.querySelectorAll('.page-head button')].forEach(b => b.click());
  [...root.querySelectorAll('.quick-action')].slice(0, 3).forEach(b => b.click());
  assert.deepEqual(clicks, ['captain', 'customer', 'customer', 'captain', 'find']);
});

test('Add Captain form checks the details before sending', () => {
  const base = {name: 'Ravi Kumar', phone: '98765 43210', employment: 'marketplace', societyIds: ['soc_phf'], radiusKm: '5', payoutMethod: 'upi', upi: 'ravi@okaxis', identityChecked: true};
  const ok = captainRequest(base);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.request, {name: 'Ravi Kumar', phone: '9876543210', employment: 'marketplace', societyIds: ['soc_phf'], areas: [], radiusKm: 5, payout: {method: 'upi', upi: 'ravi@okaxis'}, identityChecked: true});
  assert.equal(captainRequest({...base, employment: 'payroll'}).request.radiusKm, null);
  assert.deepEqual(captainRequest({...base, payoutMethod: 'bank', accountNumber: '1234 5678 9012', ifsc: 'HDFC0001234'}).request.payout, {method: 'bank', accountNumber: '123456789012', ifsc: 'HDFC0001234'});
  assert.match(captainRequest({...base, phone: '123'}).problems[0].message, /10-digit/);
  assert.match(captainRequest({...base, societyIds: [], areas: []}).problems[0].message, /area/);
  assert.match(captainRequest({...base, identityChecked: false}).problems[0].message, /identity/);
  // Every missing field is reported at once, so each can be marked red.
  assert.deepEqual(captainRequest({employment: 'payroll', payoutMethod: 'upi'}).problems.map(p => p.field), ['name', 'phone', 'area', 'upi', 'identity']);
  const many = captainRequest({...base, societyIds: [], areas: [{label: 'Kondapur'}, {label: 'Narsingi, Hyderabad', latitude: 17.39, longitude: 78.35, city: 'Hyderabad'}]});
  assert.deepEqual(many.request.areas, [{label: 'Kondapur'}, {label: 'Narsingi, Hyderabad', latitude: 17.39, longitude: 78.35, city: 'Hyderabad'}]);
  assert.ok(validMobile('+91 98765 43210'));
});

test('Add Captain and Add customer dialogs send the request and report back', async () => {
  const sent = [], added = [];
  const people = initPeople({call: async (name, data) => { if (name === 'searchPlaceSuggestions') return {suggestions: [{placeId: 'abcdef', name: 'Prestige High Fields Road', address: 'Gachibowli'}]}; sent.push([name, data]); return {id: 'u1'}; }, toast: () => {}, getModel: () => 'payroll', getSocieties: () => home.societies,
    onCustomerAdded: r => added.push(['customer', r]), onCaptainAdded: r => added.push(['captain', r])});
  people.addCaptain();
  const modal = document.querySelector('.modal');
  assert.ok(modal);
  const inputs = modal.querySelectorAll('input[type=text], input[type=tel]');
  inputs[0].value = 'Bala Singh'; inputs[1].value = '9000000001';
  assert.ok(modal.querySelectorAll('.req').length >= 5, 'required fields are starred');
  assert.equal(modal.querySelector('.place-city select').value, 'Hyderabad', 'the city starts as Hyderabad');
  assert.equal(modal.querySelectorAll('.doc-tile input[type=file]').length, 4, 'Aadhaar, PAN, selfie and bank proof');
  const area = modal.querySelector('.place-box input');
  area.value = 'Prest'; area.dispatchEvent(new dom.window.Event('input'));
  await new Promise(r => setTimeout(r, 350)); await settle();
  assert.ok(modal.querySelector('.place-option').textContent.includes('Prestige High Fields'), 'our society is suggested first');
  modal.querySelector('.place-option').dispatchEvent(new dom.window.MouseEvent('mousedown', {bubbles: true})); await settle();
  assert.match(modal.querySelector('.picked-chips').textContent, /Prestige High Fields/);
  modal.querySelector('input[placeholder="name@bank"]').value = 'bala@okhdfc';
  modal.querySelector('form').dispatchEvent(new dom.window.Event('submit', {cancelable: true}));
  assert.match(modal.querySelector('[role=status]').textContent, /marked in red/);
  assert.ok(modal.querySelector('.confirm-id').classList.contains('invalid'), 'the missing tick is marked red');
  assert.match(modal.querySelector('.confirm-id .error-text').textContent, /identity/);
  assert.equal(sent.length, 0);
  modal.querySelector('.confirm-id input').checked = true;
  modal.querySelector('form').dispatchEvent(new dom.window.Event('submit', {cancelable: true}));
  await settle();
  assert.deepEqual(sent[0], ['createAdminCaptain', {name: 'Bala Singh', phone: '9000000001', employment: 'payroll', societyIds: ['soc_phf'], areas: [], radiusKm: null, payout: {method: 'upi', upi: 'bala@okhdfc'}, identityChecked: true, documents: []}]);
  assert.equal(document.querySelector('.modal'), null, 'closes after saving');
  people.addCustomer();
  const c = document.querySelector('.modal');
  c.querySelector('form').dispatchEvent(new dom.window.Event('submit', {cancelable: true}));
  assert.equal(c.querySelectorAll('.invalid').length, 2, 'both empty fields are marked red');
  c.querySelector('input[type=text]').value = 'Meera Shah'; c.querySelector('input[type=tel]').value = '91234 56780';
  c.querySelector('form').dispatchEvent(new dom.window.Event('submit', {cancelable: true}));
  await settle();
  assert.deepEqual(sent[1], ['createAdminCustomer', {name: 'Meera Shah', phone: '9123456780'}]);
  assert.deepEqual(added.map(a => a[0]), ['captain', 'customer']);
});

test('the location box accepts typed text with Enter and never submits the form', async () => {
  const {placeField} = await import('../../apps/admin/public/place-field.mjs');
  const picks = [];
  const f = placeField({call: async () => ({suggestions: []}), label: 'Area', onPick: p => picks.push(p)});
  const form = document.createElement('form'); let submitted = 0;
  form.addEventListener('submit', e => { e.preventDefault(); submitted++; }); form.append(f.el); document.body.append(form);
  f.input.value = 'prestige High Fields';
  f.input.dispatchEvent(new dom.window.KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true}));
  await settle();
  assert.deepEqual(picks.map(p => [p.kind, p.name]), [['typed', 'prestige High Fields']]);
  assert.equal(submitted, 0);
  assert.doesNotMatch(f.el.textContent, /null/);
  form.remove();
});

test('Google is searched in the chosen city; the list looks like the app (Google Maps, Can’t find it?)', async () => {
  const {placeField, cityQuery} = await import('../../apps/admin/public/place-field.mjs');
  assert.equal(cityQuery('My Home Avatar', 'Hyderabad'), 'My Home Avatar, Hyderabad');
  assert.equal(cityQuery('Gachibowli hyderabad', 'Hyderabad'), 'Gachibowli hyderabad');
  const queries = [];
  const f = placeField({call: async (n, d) => { queries.push(d.query); return {suggestions: [{placeId: 'p1', name: 'My Home Avatar', address: 'Narsingi, Hyderabad'}]}; },
    saved: () => [{name: 'My Home Avali', area: 'Kokapet', city: 'Hyderabad', latitude: 17.4, longitude: 78.3}]});
  document.body.append(f.el);
  f.input.value = 'My Home'; f.input.dispatchEvent(new dom.window.Event('input'));
  await new Promise(r => setTimeout(r, 350)); await settle();
  assert.deepEqual(queries, ['My Home, Hyderabad']);
  const text = f.el.querySelector('.place-list').textContent;
  assert.match(text, /My Home Avali.*Used before/);
  assert.match(text, /Google Maps/);
  assert.match(text, /Can’t find it\?.*Use “My Home” as typed/);
  f.el.querySelector('.place-city select').value = 'Pune'; f.el.querySelector('.place-city select').dispatchEvent(new dom.window.Event('change'));
  await new Promise(r => setTimeout(r, 350)); await settle();
  assert.equal(queries.at(-1), 'My Home, Pune');
  f.el.remove();
});
