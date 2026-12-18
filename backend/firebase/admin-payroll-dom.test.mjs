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
  // 15 Dec 2026 (second pass): a real timeline. 80 px per hour from 5 AM, so 8 AM is 240 px down.
  const timeline = document.querySelector('.captain-col .timeline');
  const drop = new dom.window.Event('drop', {bubbles: true});
  Object.assign(drop, {dataTransfer: {getData: () => 'job1'}, clientX: 100, clientY: 240});
  timeline.dispatchEvent(drop); await settle();
  assert.deepEqual(calls.find(c => c.name === 'assignPayrollJob').data, {orderId: 'job1', captainId: 'capA', plannedMinute: 480});
  const placed = document.querySelector('.captain-col .cal-job');
  assert.match(placed.textContent, /8:00 AM/);
  assert.equal(placed.getAttribute('draggable'), 'true', 'a planned job can be dragged again');
  // Click opens its details, where it can be moved without dragging.
  placed.click(); await settle();
  const sheet = document.querySelector('.modal');
  sheet.querySelector('select').value = '';
  [...sheet.querySelectorAll('button')].find(b => b.textContent === 'Save').click(); await settle();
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

test('15 Dec: up to 3 Captains side by side; a dragged job zooms a column to 15 minutes; off-window or off-area drops warn first', async () => {
  const caps = ['A', 'B', 'C', 'D'].map((x, i) => ({id: 'cap' + x, name: `Captain ${x}`, onLeave: false, hasArea: true, areaLabel: i ? 'My Home Avatar' : 'Prestige High Fields'}));
  const jobs = [{id: 'j1', status: 'planned', captainId: null, customerName: 'Ravi', plate: 'A1', societyName: 'Prestige High Fields', startHour: 7, endHour: 10, washKind: 'wetOutside', coveredBy: ['capA']}];
  const calls = [];
  const call = async (name, data) => { calls.push({name, data}); return name === 'getPayrollDay' ? {day: '2026-12-07', captains: caps, jobs}
    : name === 'getPayrollOverview' ? {model: 'payroll', features: {}, societies: [], settings: {workdayEndHour: 23}, captains: []} : name === 'listPayrollAlerts' ? {alerts: []} : {ok: true}; };
  portal = initPayroll({call, message: () => {}, root: document.getElementById('payroll-workspace')});
  await portal.show(); await settle();
  let cols = [...document.querySelectorAll('.captain-col')];
  assert.deepEqual(cols.map(c => c.dataset.captain), ['capA', 'capB', 'capC']);
  assert.match(document.querySelector('.captain-paging').textContent, /1–3 of 4 Captains/);
  [...document.querySelectorAll('button')].find(b => b.textContent === 'Next Captains').click(); await settle();
  assert.deepEqual([...document.querySelectorAll('.captain-col')].map(c => c.dataset.captain), ['capB', 'capC', 'capD']);
  [...document.querySelectorAll('button')].find(b => b.textContent === 'Previous Captains').click(); await settle();
  document.querySelector('[aria-label="Close Captain C"]').click(); await settle();
  assert.deepEqual([...document.querySelectorAll('.captain-col')].map(c => c.dataset.captain), ['capA', 'capB']);
  const who = document.querySelector('.planner-tools select');
  who.value = 'capD'; who.dispatchEvent(new dom.window.Event('change')); await settle();
  cols = [...document.querySelectorAll('.captain-col')];
  assert.deepEqual(cols.map(c => c.dataset.captain), ['capA', 'capB', 'capD']);
  // Drag over a calendar: a marker says where it lands; resting ~1 s opens 15-minute slots; leaving closes them.
  const tl = c => document.querySelector(`.captain-col[data-captain="${c}"] .timeline`);
  const ev = (type, y, extra = {}) => Object.assign(new dom.window.Event(type, {bubbles: true}), {clientX: 120, clientY: y, dataTransfer: {getData: () => 'j1'}}, extra);
  const colA = document.querySelector('.captain-col[data-captain="capA"]');
  tl('capA').dispatchEvent(ev('dragover', 480));
  assert.match(colA.querySelector('.drop-ghost').textContent, /Drop at 11:00 AM/);
  await new Promise(r => setTimeout(r, 1000));
  assert.ok(colA.classList.contains('hover-zoom'));
  assert.match(colA.querySelector('.snap-hint').textContent, /every 15 minutes/);
  tl('capA').dispatchEvent(ev('dragleave', 480, {relatedTarget: null}));
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!colA.classList.contains('hover-zoom'));
  // Hourly view: a drop low in 11 AM still takes the next free time in that hour (11:00), outside 7–10 AM: warn; Cancel saves nothing.
  tl('capA').dispatchEvent(ev('drop', 500)); await settle();
  let modal = document.querySelector('.modal');
  assert.match(modal.textContent, /Ravi \(A1\) asked for 7 AM to 10 AM\. You are planning 11:00 AM\./);
  assert.doesNotMatch(modal.textContent, /does not cover/);
  [...modal.querySelectorAll('button')].find(b => b.textContent === 'Cancel').click(); await settle();
  assert.equal(calls.filter(c => c.name === 'assignPayrollJob').length, 0);
  assert.ok(document.querySelector('.unassigned .job'));
  // 15-minute view: 240 px an hour, so 11:15 AM is (675 - 300) × 4 = 1500 px down. Captain B does not cover the place: both warnings.
  for (const c of ['capA', 'capB']) [...document.querySelectorAll(`.captain-col[data-captain="${c}"] button`)].find(b => b.textContent === '15-minute view').click();
  await settle();
  tl('capB').dispatchEvent(ev('drop', 1500)); await settle();
  modal = document.querySelector('.modal');
  assert.match(modal.textContent, /You are planning 11:15 AM\./);
  assert.match(modal.textContent, /Captain B does not cover Prestige High Fields \(works in My Home Avatar\)\./);
  [...modal.querySelectorAll('button')].find(b => b.textContent === 'Plan anyway').click(); await settle();
  assert.deepEqual(calls.find(c => c.name === 'assignPayrollJob').data, {orderId: 'j1', captainId: 'capB', plannedMinute: 675});
  // Drag it again from Captain B's calendar to 7:30 AM on Captain A (covers it, inside the window): no warning.
  const again = document.querySelector('.captain-col[data-captain="capB"] .cal-job');
  assert.equal(again.getAttribute('draggable'), 'true');
  tl('capA').dispatchEvent(ev('drop', (450 - 300) * 4)); await settle();
  assert.equal(document.querySelector('.modal'), null);
  assert.deepEqual(calls.filter(c => c.name === 'assignPayrollJob').at(-1).data, {orderId: 'j1', captainId: 'capA', plannedMinute: 450});
  portal.hide();
});

test('18 Dec: clicking a time on a Captain\'s calendar opens Add customer as a one-time order placed there', async () => {
  const {call, calls} = fakeServer();
  const messages = [];
  portal = initPayroll({call, message: (t, e) => messages.push([t, !!e]), root: document.getElementById('payroll-workspace')});
  await portal.show(); await settle();
  const tl = document.querySelector('.captain-col[data-captain="capA"] .timeline');
  const at = y => new dom.window.MouseEvent('mousemove', {bubbles: true, clientY: y});
  tl.dispatchEvent(at(180));
  assert.match(tl.querySelector('.slot-hover').textContent, /\+ New order 7:15 AM/);
  tl.dispatchEvent(new dom.window.MouseEvent('click', {bubbles: true, clientY: 180})); await settle();
  const modal = document.querySelector('.modal');
  assert.match(modal.textContent, /New order · .*7:15 AM/);
  assert.match(modal.textContent, /Anil Rao's calendar at 7:15 AM/);
  const once = [...modal.querySelectorAll('label.day')].find(l => l.textContent === 'One-time job').querySelector('input');
  assert.equal(once.checked, true, 'starts as a one-time job');
  assert.ok([...modal.querySelectorAll('label.day:not(.one-time) input')].every(x => x.disabled), 'weekdays are off for a one-time job');
  assert.match(modal.textContent, /Date of the wash/);
  assert.match(modal.textContent, /Price for this wash/);
  const text = (label, value) => { const el = modal.querySelector(`input[aria-label="${label}"]`) ?? [...modal.querySelectorAll('label.field')].find(l => l.textContent.startsWith(label))?.querySelector('input'); el.value = value; el.dispatchEvent(new dom.window.Event('input', {bubbles: true})); };
  text('Name', 'Priya Shah'); text('WhatsApp number', '9876500001');
  modal.querySelector('.place-box input').value = 'Prestige High Fields';
  text('Vehicle number', 'TS09EA4521');
  const pick = modal.querySelector('.package input[value="custom"]'); pick.checked = true; pick.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  text('Price for this wash', '399');
  [...modal.querySelectorAll('button')].find(b => b.textContent === 'Add customer').click(); await settle();
  const sent = calls.find(c => c.name === 'savePayrollCustomer')?.data;
  assert.ok(sent, 'saved');
  assert.equal(sent.plan.oneTime, true);
  assert.equal(sent.plan.startHour, 7);
  assert.deepEqual(sent.placeOn, {captainId: 'capA', minute: 435});
  assert.equal(sent.monthlyPricePaise, 39900);
  assert.deepEqual(messages.at(-1), ['Order added on Anil Rao\'s calendar at 7:15 AM.', false]);
  // Unticking One-time job brings the weekdays back.
  await portal.addCustomer(); await settle();
  const m2 = document.querySelector('.modal');
  const once2 = [...m2.querySelectorAll('label.day')].find(l => l.textContent === 'One-time job').querySelector('input');
  assert.equal(once2.checked, false);
  once2.checked = true; once2.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  assert.match(m2.querySelector('h3').parentElement.textContent, /One-time job/);
  once2.checked = false; once2.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
  assert.ok([...m2.querySelectorAll('label.day:not(.one-time) input')].every(x => !x.disabled));
  portal.hide();
});
