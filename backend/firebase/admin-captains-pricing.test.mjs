// 13 Dec 2026 (Aman): Captains table and prices by state, city and locality.
import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {areaPrice,stateOf} from './functions/src/area-pricing.mjs';
import {directoryStatus,captainCode} from './functions/src/captain-directory.mjs';

const dom = new JSDOM('<!doctype html><div id="root"></div>');
globalThis.document = dom.window.document;
const {resolveAreaPrice, initAreaPricing} = await import('../../apps/admin/public/area-pricing-admin.mjs');
const {filterCaptains, initCaptains} = await import('../../apps/admin/public/captains-admin.mjs');
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };

const rules = [
  {id: 'ap_000000000001', level: 'state', state: 'Telangana', prices: {hatchback: 15000, sedan: 18000}},
  {id: 'ap_000000000002', level: 'city', state: 'Telangana', city: 'Hyderabad', prices: {hatchback: 16000}},
  {id: 'ap_000000000003', level: 'locality', state: 'Telangana', city: 'Hyderabad', locality: 'Narsingi', prices: {hatchback: 17500}},
  {id: 'ap_000000000004', level: 'city', state: 'Karnataka', city: 'Bengaluru', prices: {suv: 30000}},
];
const narsingi = {area: 'Narsingi', city: 'Hyderabad'}, kondapur = {area: 'Kondapur', city: 'hyderabad'}, warangal = {area: 'Hanamkonda', city: 'Warangal'};

test('the most specific area price wins; missing vehicles fall through to the wider price', () => {
  for (const fn of [areaPrice, resolveAreaPrice]) {
    assert.equal(fn(rules, narsingi, 'hatchback', 14900).pricePaise, 17500);
    assert.equal(fn(rules, kondapur, 'hatchback', 14900).pricePaise, 16000);
    assert.equal(fn(rules, narsingi, 'sedan', 17900).pricePaise, 18000);
    assert.equal(fn(rules, narsingi, 'bike', 6900).pricePaise, 6900);
    assert.equal(fn(rules, narsingi, 'bike', 6900).rule, null);
    assert.equal(fn([], narsingi, 'hatchback', 14900).pricePaise, 14900);
  }
  // State from the built-in city list (server) and from a city rule's own state.
  assert.equal(areaPrice(rules, warangal, 'hatchback', 14900).pricePaise, 15000);
  assert.equal(stateOf({city: 'Bengaluru'}, rules), 'karnataka');
  assert.equal(areaPrice(rules, {area: 'HSR', city: 'Bengaluru'}, 'suv', 21900).pricePaise, 30000);
  assert.equal(areaPrice(rules, {area: 'HSR', city: 'Bengaluru'}, 'hatchback', 14900).pricePaise, 14900);
  // A locality with the same name in another city does not match.
  assert.equal(areaPrice(rules, {area: 'Narsingi', city: 'Pune'}, 'hatchback', 14900).pricePaise, 14900);
});

test('Captain statuses and IDs for the table', () => {
  assert.equal(directoryStatus({approved: true, online: true}), 'online');
  assert.equal(directoryStatus({approved: true, pausedAt: 1}), 'paused');
  assert.equal(directoryStatus({approved: true, deactivated: true}), 'deactivated');
  assert.equal(directoryStatus({kycStatus: 'underReview'}), 'underReview');
  assert.equal(captainCode('aB3-x9yZ1'), 'CA-AB3X9Y');
  assert.equal(captainCode('x', {captainCode: 'CA0001'}), 'CA0001');
});

const captains = [
  {id: 'c1', code: 'CA-C1', name: 'Ravi Reddy', phone: '+919100000000', status: 'paused', employment: 'marketplace', localities: ['Prestige High Fields'], area: 'Prestige High Fields', today: {total: 0, done: 0}},
  {id: 'c2', code: 'CA-C2', name: 'Suresh Reddy', phone: '+919100000001', status: 'active', employment: 'payroll', localities: ['My Home Avatar', 'Narsingi'], area: 'My Home Avatar', today: {total: 3, done: 1}},
  {id: 'c3', code: 'CA-C3', name: 'Mahesh', phone: '+919100000002', status: 'online', employment: 'marketplace', localities: ['Kondapur'], area: 'Kondapur', today: {total: 2, done: 0}},
  {id: 'c4', code: 'CA-C4', name: 'Applicant', phone: '+919100000003', status: 'underReview', employment: 'marketplace', localities: [], area: '', today: {total: 0, done: 0}},
];

test('search by name, phone or Captain ID and filter by locality, status and employment', () => {
  const ids = f => filterCaptains(captains, f).map(c => c.id);
  assert.deepEqual(ids({q: 'reddy'}), ['c1', 'c2']);
  assert.deepEqual(ids({q: '0001'}), ['c2']);
  assert.deepEqual(ids({q: 'ca-c3'}), ['c3']);
  assert.deepEqual(ids({locality: 'narsingi'}), ['c2']);
  assert.deepEqual(ids({status: 'working'}), ['c2', 'c3']);
  assert.deepEqual(ids({employment: 'marketplace', status: 'underReview'}), ['c4']);
  assert.deepEqual(ids({employment: 'payroll'}), ['c2']);
});

test('the Captains page follows the master switch and Manage opens the Captain', async () => {
  let model = 'marketplace'; const opened = [];
  const root = document.getElementById('root');
  const portal = initCaptains({call: async name => { assert.equal(name, 'listCaptainDirectory'); return {captains, paymentMode: 'live'}; }, message: () => {}, root, getModel: () => model, onManage: c => opened.push(c.id)});
  await portal.load();
  assert.match(root.textContent, /Online now/);
  assert.equal(root.querySelectorAll('tbody tr').length, 3);
  assert.doesNotMatch(root.querySelector('tbody').textContent, /Suresh/);
  root.querySelector('tbody tr[data-id="c3"] button.manage').click();
  assert.deepEqual(opened, ['c3']);
  model = 'payroll'; portal.render();
  assert.match(root.textContent, /Jobs planned today/);
  assert.equal(root.querySelectorAll('tbody tr').length, 1);
  assert.match(root.querySelector('tbody').textContent, /3 planned · 1 done/);
  assert.match(root.querySelector('thead').textContent, /Society/);
  const emp = root.querySelector('#captain-employment'); emp.value = 'all'; emp.dispatchEvent(new dom.window.Event('change'));
  assert.equal(root.querySelectorAll('tbody tr').length, 4);
  assert.match(root.querySelector('thead').textContent, /Employment/);
});

test('area prices: add a locality price and save the payroll default package with the shown version', async () => {
  const root = document.getElementById('root'), writes = []; let model = 'payroll';
  const places = {states: ['Telangana'], cities: [{city: 'Hyderabad', state: 'Telangana'}], localities: [{locality: 'Narsingi', city: 'Hyderabad', state: 'Telangana'}]};
  const call = async (name, data) => {
    if (name === 'getAreaPricing') return data.model === 'payroll'
      ? {model: 'payroll', version: '7:1', unit: 'perMonth', vehicleTypes: [{kind: 'hatchback', name: 'Hatchback', basePaise: 99900}, {kind: 'sedan', name: 'Sedan', basePaise: null}], rules: [], places}
      : {model: 'marketplace', version: '9:2', unit: 'perWash', vehicleTypes: [{kind: 'hatchback', name: 'Hatchback', basePaise: 14900}], rules: [rules[1]], places};
    if (name === 'searchPlaceSuggestions') return {suggestions: []};
    writes.push({name, data}); return {ok: true};
  };
  const toasts = [];
  const portal = initAreaPricing({call, message: (t, e) => { if (e) throw Error(t); }, toast: t => toasts.push(t), root, getModel: () => model});
  await portal.load();
  assert.match(root.textContent, /Default monthly package/);
  const base = root.querySelectorAll('.price-grid input');
  base[1].value = '1299';
  [...root.querySelectorAll('button')].find(b => b.textContent === 'Save package prices').click(); await settle();
  assert.deepEqual(writes[0].data, {model: 'payroll', expectedVersion: '7:1', action: 'base', base: {hatchback: 99900, sedan: 129900}});
  model = 'marketplace'; await portal.load();
  assert.doesNotMatch(root.textContent, /Default monthly package/);
  assert.match(root.textContent, /Hyderabad/);
  [...root.querySelectorAll('button')].find(b => b.textContent === '+ Add area price').click();
  const editor = root.querySelector('.area-editor'), [level] = editor.querySelectorAll('select');
  level.value = 'locality'; level.dispatchEvent(new dom.window.Event('change'));
  const inputs = editor.querySelectorAll('input');
  // 14 Dec 2026: the locality box is the shared location search; picking a saved locality fills the city.
  inputs[2].value = 'Nars'; inputs[2].dispatchEvent(new dom.window.Event('input'));
  await new Promise(r => setTimeout(r, 350)); await settle();
  const option = [...editor.querySelectorAll('.place-option')].find(o => o.textContent.includes('Narsingi'));
  option.dispatchEvent(new dom.window.MouseEvent('mousedown', {bubbles: true})); await settle();
  assert.equal(inputs[2].value, 'Narsingi');
  assert.equal(inputs[1].value, 'Hyderabad');
  inputs[3].value = '175';
  [...editor.querySelectorAll('button')].find(b => b.textContent === 'Add area price').click(); await settle();
  assert.equal(writes[1].data.expectedVersion, '9:2');
  assert.deepEqual(writes[1].data.rule, {id: undefined, level: 'locality', state: 'Telangana', city: 'Hyderabad', locality: 'Narsingi', prices: {hatchback: 17500}});
  assert.match(toasts.at(-1), /Narsingi/);
});
