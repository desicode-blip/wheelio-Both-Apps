// 7 Dec 2026 (OP-PAYROLL): the admin portal's payroll tools, run against a fake server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';

const dom = new JSDOM('<!doctype html><main><section id="payroll-workspace" hidden></section></main>', {url: 'http://localhost/admin/'});
Object.assign(globalThis, {document: dom.window.document});
const {initPayroll, upiLink, reminderText, whatsappURL} = await import('../../apps/admin/public/payroll-admin.mjs');
let portal = null;
test.afterEach(() => portal?.hide());
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

function fakeServer(model = 'payroll') {
  const calls = [];
  const overview = {model, features: {}, societies: [{id: 'soc_phf', name: 'Prestige High Fields'}],
    settings: {upiId: 'washkrew@okicici', payeeName: 'WashKrew', billingDay: 1, reminderTemplate: 'Hi {name}, {month} is ₹{amount}. UPI {upi} {link}', alertEmails: [], alertWhatsApp: [], workdayEndHour: 23},
    captains: [{id: 'capA', name: 'Anil Rao', employment: 'payroll'}]};
  const day = {day: '2026-12-07', captains: [{id: 'capA', name: 'Anil Rao', onLeave: false}],
    jobs: [{id: 'job1', status: 'planned', captainId: null, customerName: 'Ravi', plate: 'KA01AB1234', societyName: 'Prestige High Fields', startHour: 7, endHour: 9, washKind: 'wetOutside'}]};
  const bills = {month: '2026-12', upiId: 'washkrew@okicici', payeeName: 'WashKrew', reminderTemplate: overview.settings.reminderTemplate,
    bills: [{id: 'pc1_2026-12', name: 'Ravi Kumar', phone: '+919876543210', flat: 'T2 1203', amountPaise: 99900, paidPaise: 0, earlierDuePaise: 0, status: 'due'}]};
  const call = async (name, data) => {
    calls.push({name, data});
    return {getPayrollOverview: overview, getPayrollDay: day, listPayrollBills: bills, listPayrollAlerts: {alerts: []}, listPayrollCustomers: {customers: []}}[name] ?? {ok: true};
  };
  return {call, calls};
}

test('the UPI link and WhatsApp reminder carry the exact amount', () => {
  const link = upiLink({upiId: 'washkrew@okicici', payeeName: 'WashKrew', amountPaise: 99900, month: '2026-12'});
  assert.equal(link, 'upi://pay?pa=washkrew%40okicici&pn=WashKrew&am=999.00&cu=INR&tn=WashKrew%202026-12');
  const text = reminderText('Hi {name}, {month}: ₹{amount} to {upi}', {name: 'Ravi Kumar', month: '2026-12', amountPaise: 99900, upiId: 'washkrew@okicici', link});
  assert.equal(text, 'Hi Ravi, December 2026: ₹999 to washkrew@okicici');
  assert.match(whatsappURL('+91 98765 43210', 'hi'), /^https:\/\/wa\.me\/919876543210\?text=hi$/);
});

test('marketplace mode hides the planner and points to the home-page master switch', async () => {
  const {call, calls} = fakeServer('marketplace');
  portal = initPayroll({call, message: () => {}, root: document.getElementById('payroll-workspace')});
  await portal.show(); await settle();
  assert.equal(document.querySelector('.tabs'), null);
  assert.equal(document.getElementById('switch-model'), null);
  assert.match(document.getElementById('payroll-workspace').textContent, /Business mode switch/);
  assert.equal(calls.some(c => c.name === 'setOperatingModel'), false);
  portal.hide();
});

test('the planner assigns a job by drop and by the fallback picker', async () => {
  const {call, calls} = fakeServer();
  portal = initPayroll({call, message: () => {}, root: document.getElementById('payroll-workspace')});
  await portal.show(); await settle();
  assert.ok(document.querySelector('.unassigned .job'));
  const slot = [...document.querySelectorAll('.captain-col .slot')].find(s => s.querySelector('.hour').textContent === '8 AM');
  const drop = new dom.window.Event('drop', {bubbles: true});
  drop.dataTransfer = {getData: () => 'job1'}; drop.preventDefault = () => {};
  slot.dispatchEvent(drop); await settle();
  // 15 Dec 2026: minute-level time, and the job moves on screen at once (no reload).
  assert.deepEqual(calls.find(c => c.name === 'assignPayrollJob').data, {orderId: 'job1', captainId: 'capA', plannedMinute: 480});
  assert.match(document.querySelector('.captain-col .job strong').textContent, /^8:00 AM · /);
  const pick = document.querySelector('.captain-col .job select');
  pick.value = ''; pick.dispatchEvent(new dom.window.Event('change')); await settle();
  assert.deepEqual(calls.filter(c => c.name === 'assignPayrollJob').at(-1).data, {orderId: 'job1', captainId: null, plannedMinute: null});
  assert.ok(document.querySelector('.unassigned .job'), 'back on the left');
  portal.hide();
});

test('payments due opens WhatsApp with the reminder and records a payment', async () => {
  const {call, calls} = fakeServer();
  portal = initPayroll({call, message: () => {}, root: document.getElementById('payroll-workspace')});
  await portal.show(); await settle();
  document.getElementById('tab-payments').click(); await settle();
  const wa = document.querySelector('a.button');
  assert.match(wa.href, /^https:\/\/wa\.me\/919876543210\?text=/);
  assert.match(decodeURIComponent(wa.href), /Hi Ravi, December 2026 is ₹999\. UPI washkrew@okicici upi:\/\/pay\?pa=washkrew%40okicici/);
  [...document.querySelectorAll('button')].find(b => b.textContent === 'Mark paid').click(); await settle();
  document.querySelector('.form input[placeholder^="UPI reference"]').value = '123456';
  [...document.querySelectorAll('button')].find(b => b.textContent === 'Record payment').click(); await settle();
  assert.deepEqual(calls.find(c => c.name === 'recordPayrollPayment').data, {billId: 'pc1_2026-12', amountPaise: 99900, paidOn: new Date(Date.now() + 19800000).toISOString().slice(0, 10), upiRef: '123456'});
  portal.hide();
});

test('10 Dec: Smart plan runs for the day, and one Captain can take a whole parking group', async () => {
  const {call, calls} = fakeServer();
  const base = call;
  const wrapped = async (name, data) => name === 'getPayrollDay'
    ? {day: '2026-12-07', captains: [{id: 'capA', name: 'Anil Rao', onLeave: false}], jobs: [
        {id: 'j1', status: 'planned', captainId: null, customerName: 'Ravi', plate: 'A1', societyName: 'PHF', parking: 'B3-1', level: 'B3', startHour: 7, endHour: 9, washKind: 'wetOutside'},
        {id: 'j2', status: 'planned', captainId: null, customerName: 'Asha', plate: 'A2', societyName: 'PHF', parking: 'B3-4', level: 'B3', startHour: 7, endHour: 9, washKind: 'wetOutside'}]}
    : name === 'smartPlanPayrollDay' ? (calls.push({name, data}), {planned: 2, late: 0, captains: [{id: 'capA', name: 'Anil Rao', jobs: 2, places: ['PHF B3']}]})
    : base(name, data);
  const messages = [];
  portal = initPayroll({call: wrapped, message: t => messages.push(t), root: document.getElementById('payroll-workspace')});
  await portal.show(); await settle();
  assert.match(document.querySelector('.group-head').textContent, /PHF · B3.*2 cars/);
  [...document.querySelectorAll('button')].find(b => b.textContent.includes('Smart plan')).click(); await settle();
  assert.equal(calls.find(c => c.name === 'smartPlanPayrollDay').data.replanAll, false);
  assert.match(messages.join(' '), /Smart plan placed 2 job\(s\)\. Anil Rao: PHF B3/);
  const who = document.querySelector('.planner-tools select');
  who.value = 'capA'; who.dispatchEvent(new dom.window.Event('change')); await settle();
  [...document.querySelectorAll('button')].find(b => b.textContent === 'Give to Anil').click(); await settle();
  assert.deepEqual(calls.filter(c => c.name === 'assignPayrollJob').map(c => c.data.orderId), ['j1', 'j2']);
  portal.hide();
});

test('14 Dec: every package is offered for the vehicles and days, and fills an editable price', async () => {
  const {packageOptions} = await import('../../apps/admin/public/payroll-admin.mjs');
  const pricing = {rules: [], vehicleTypes: [{kind: 'hatchback', basePaise: 99900}, {kind: 'bike', basePaise: 49900}], planTariff: {car: {base: 199, perDay: 106, levelPerDay: 72, interiorPerDay: 80}, bike: {base: 99, perDay: 66, levelPerDay: 40, interiorPerDay: 0}}};
  const car = packageOptions({vehicles: [{vehicleKind: 'hatchback', kindChoice: 'hatchback'}], frequency: 3, pricing, place: {city: 'Hyderabad'}});
  assert.deepEqual(car.map(o => o.id), ['payroll', 'basic-out', 'premium-out', 'extraPremium-out', 'basic-in', 'premium-in', 'extraPremium-in', 'custom']);
  assert.equal(car[0].pricePaise, 99900);
  assert.equal(car.find(o => o.id === 'basic-out').pricePaise, (199 + 106 * 3) * 100);
  assert.equal(car.find(o => o.id === 'premium-in').pricePaise, (199 + 106 * 3 + 72 * 3 + 80 * 3) * 100);
  const scooter = packageOptions({vehicles: [{vehicleKind: 'scooter', kindChoice: 'scooter'}], frequency: 2, pricing, place: {}});
  assert.ok(!scooter.some(o => o.id.endsWith('-in')), 'no inside cleaning for two-wheelers');
  assert.equal(scooter[0].pricePaise, 49900, 'a scooter uses the bike price');
  const other = packageOptions({vehicles: [{vehicleKind: 'Tempo', kindChoice: 'other'}], frequency: 1, pricing, place: {}});
  assert.notEqual(other[0].id, 'payroll', 'no Pricing price for a typed vehicle type');
});

test('14 Dec: Add customer opens as a pop-up, marks missing fields red, and saves what is in the society box', async () => {
  const {call, calls} = fakeServer();
  const messages = [];
  portal = initPayroll({call, message: (t, e) => messages.push([t, !!e]), root: document.getElementById('payroll-workspace')});
  await portal.addCustomer(); await settle();
  const modal = document.querySelector('.modal');
  assert.ok(modal, 'a pop-up, not a jump to Payroll & planner');
  assert.equal(document.getElementById('payroll-workspace').hidden, true);
  assert.ok(modal.querySelectorAll('.req').length >= 6, 'required fields are starred');
  assert.ok([...modal.querySelectorAll('select[aria-label="Vehicle type"] option')].some(o => o.textContent === 'Scooter'));
  assert.ok([...modal.querySelectorAll('select[aria-label="Parking floor"] option')].map(o => o.textContent).join() .includes('B3,B2,B1,Ground,Open'));
  const save = [...modal.querySelectorAll('button')].find(b => b.textContent === 'Add customer');
  save.click(); await settle();
  assert.ok(modal.querySelectorAll('.invalid').length >= 4, 'name, phone, society, vehicle number (and price) are marked red');
  assert.ok(!calls.some(c => c.name === 'savePayrollCustomer'));
  const text = (label, value) => { const el = modal.querySelector(`input[aria-label="${label}"]`) ?? [...modal.querySelectorAll('label.field')].find(l => l.textContent.startsWith(label))?.querySelector('input'); el.value = value; el.dispatchEvent(new dom.window.Event('input', {bubbles: true})); };
  text('Name', 'Aman Test'); text('WhatsApp number', '7724916260');
  const society = modal.querySelector('.place-box input');
  society.value = 'My Home Avatar'; // as a browser fills it, with no typing event
  text('Vehicle number', 'ts 09 ea 4521');
  const kind = modal.querySelector('select[aria-label="Vehicle type"]'); kind.value = 'other'; kind.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  text('Other vehicle type', 'Tempo');
  const floor = modal.querySelector('select[aria-label="Parking floor"]'); floor.value = 'B2'; floor.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  const pick = modal.querySelector('.package input[value="custom"]'); pick.checked = true; pick.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  const price = [...modal.querySelectorAll('label.field')].find(l => l.textContent.startsWith('Monthly price')).querySelector('input');
  price.value = '1200';
  [...modal.querySelectorAll('button')].find(b => b.textContent === 'Add customer').click(); await settle();
  const sent = calls.find(c => c.name === 'savePayrollCustomer')?.data;
  assert.ok(sent, 'saved');
  assert.equal(sent.societyName, 'My Home Avatar');
  assert.equal(sent.societyId, null);
  assert.deepEqual(sent.vehicles, [{plate: 'TS09EA4521', vehicleKind: 'Tempo', name: '', floor: 'B2', parking: ''}]);
  assert.equal(sent.monthlyPricePaise, 120000);
  assert.equal(document.querySelector('.modal'), null, 'the pop-up closes');
  assert.deepEqual(messages.at(-1), ['Customer added. Their jobs appear in the planner on their wash days.', false]);
});
