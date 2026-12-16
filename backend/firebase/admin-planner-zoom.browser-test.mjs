// 15 Dec 2026: the Day planner in a real browser (jsdom has no layout or native drag).
// Real mouse drags: queue -> calendar, rest to open 15-minute slots (the hour under the pointer
// stays put), drop at an exact time, then drag the same job again on the calendar.
// Run: node --test admin-planner-zoom.browser-test.mjs   (uses Playwright's Chromium)
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';

const root = new URL('../../apps/admin/public/', import.meta.url);
const page = q => `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><main style="padding:16px"><section id="payroll-workspace"></section></main>
<script type="module">
import {initPayroll} from './payroll-admin.mjs';
const caps=['A','B','C'].map(x=>({id:'cap'+x,name:'Captain '+x,onLeave:false}));
const jobs=[{id:'j1',status:'planned',captainId:null,customerName:'Ravi',plate:'A1',societyName:'PHF',startHour:7,endHour:12,washKind:'wetOutside'},
  {id:'j2',status:'onTheWay',captainId:'capA',plannedMinute:420,customerName:'Asha',plate:'B2',societyName:'PHF',startHour:7,endHour:9,washKind:'wetOutside'}];
if(location.search.includes('evening'))jobs.push({id:'j3',status:'onTheWay',captainId:'capA',plannedMinute:480,customerName:'Shivaji',plate:'C3',societyName:'PHF',startHour:20,endHour:22,washKind:'wetOutside'});
window.calls=[];
const call=async (n,d)=>{window.calls.push({n,d});
  if(n==='assignPayrollJob'){const j=jobs.find(x=>x.id===d.orderId);Object.assign(j,{captainId:d.captainId,plannedMinute:d.plannedMinute,status:d.captainId?'onTheWay':'planned'});}
  if(n==='getPayrollDay')return {day:'2026-12-07',captains:caps,jobs:jobs.map(j=>({...j}))};return n==='getPayrollDay'?{day:'2026-12-07',captains:caps,jobs}:n==='getPayrollOverview'?{model:'payroll',features:{},societies:[],settings:{workdayEndHour:23},captains:[]}:n==='listPayrollAlerts'?{alerts:[]}:{ok:true};};
window.portal=initPayroll({call,message:()=>{},root:document.getElementById('payroll-workspace')});
await window.portal.show();window.ready=true;
</script></body></html>`;

test('real drags: queue to calendar with 15-minute zoom, then drag the planned job again', async () => {
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/planner-test.html') { res.setHeader('content-type', 'text/html'); return res.end(page()); }
    try { const body = await readFile(new URL('.' + path, root)); res.setHeader('content-type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(body); }
    catch { res.statusCode = 404; res.end(); }
  }).listen(0);
  const {chromium} = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch();
  try {
    const p = await browser.newPage({viewport: {width: 1440, height: 1000}});
    await p.goto(`http://127.0.0.1:${server.address().port}/planner-test.html`);
    await p.waitForFunction(() => window.ready && document.querySelector('.captain-col .timeline'));
    const lane = '.captain-col[data-captain="capA"]';
    // Where 11:00 AM is on Captain A's calendar right now.
    const pointAt = minute => p.evaluate(([sel, m]) => {
      const t = document.querySelector(sel + ' .timeline'), s = document.querySelector(sel + ' .timeline-scroll');
      const line = t.querySelector(`[data-minute="${m}"]`); line.scrollIntoView({block: 'center'});
      const r = line.getBoundingClientRect(), b = s.getBoundingClientRect();
      return {x: b.left + b.width * 0.7, y: r.top + 4};
    }, [lane, minute]);
    const minuteUnder = pt => p.evaluate(([sel, pt]) => {
      const lines = [...document.querySelectorAll(sel + ' .hour-line')];
      return lines.filter(l => l.getBoundingClientRect().top <= pt.y).map(l => Number(l.dataset.minute)).at(-1);
    }, [lane, pt]);

    const at11 = await pointAt(660);
    const src = await p.locator('.unassigned .job').boundingBox();
    await p.mouse.move(src.x + 40, src.y + 20); await p.mouse.down();
    await p.mouse.move(at11.x, at11.y, {steps: 12});
    await p.mouse.move(at11.x + 2, at11.y + 1);
    assert.match(await p.locator(lane + ' .drop-ghost').textContent(), /Drop at 11:00 AM/);
    await p.waitForTimeout(1300);
    for (let i = 0; i < 3; i++) { await p.mouse.move(at11.x + 2, at11.y + 1 + (i % 2)); await p.waitForTimeout(80); }
    assert.ok(await p.locator(lane).evaluate(e => e.classList.contains('hover-zoom')), '15-minute slots open');
    assert.equal(await minuteUnder(at11), 660, '11 AM stays under the pointer after zooming');
    // Move to the 11:30 line and drop.
    const y1130 = await p.evaluate(sel => document.querySelector(sel + ' [data-minute="690"]').getBoundingClientRect().top + 6, lane);
    await p.mouse.move(at11.x, y1130, {steps: 6});
    assert.match(await p.locator(lane + ' .drop-ghost').textContent(), /Drop at 11:30 AM/);
    await p.mouse.up();
    await p.waitForTimeout(400);
    let saves = await p.evaluate(() => window.calls.filter(c => c.n === 'assignPayrollJob').map(c => c.d));
    assert.deepEqual(saves.at(-1), {orderId: 'j1', captainId: 'capA', plannedMinute: 690});
    assert.ok(!(await p.locator(lane).evaluate(e => e.classList.contains('hover-zoom'))), 'back to hours after the drop');
    if (process.env.SHOT) await p.screenshot({path: process.env.SHOT});

    // Drag the planned job again: to Captain B at about 9 AM (hourly: next free time 9:00).
    const card = await p.locator(lane + ' .cal-job[data-id="j1"]').boundingBox();
    assert.ok(card, 'the planned job is on the calendar');
    const b9 = await pointAt.call(null, 540).then(() => p.evaluate(() => {
      const t = document.querySelector('.captain-col[data-captain="capB"] .timeline'), line = t.querySelector('[data-minute="540"]');
      line.scrollIntoView({block: 'center'}); const r = line.getBoundingClientRect(); return {x: r.left + r.width * 0.7, y: r.top + 20};
    }));
    const again = await p.locator(lane + ' .cal-job[data-id="j1"]').boundingBox();
    await p.mouse.move(again.x + again.width / 2, again.y + 10); await p.mouse.down();
    await p.mouse.move(b9.x, b9.y, {steps: 12});
    await p.mouse.up();
    await p.waitForTimeout(400);
    saves = await p.evaluate(() => window.calls.filter(c => c.n === 'assignPayrollJob').map(c => c.d));
    assert.deepEqual(saves.at(-1), {orderId: 'j1', captainId: 'capB', plannedMinute: 540}, 'a planned job drags again');
    if (process.env.SHOT2) await p.screenshot({path: process.env.SHOT2});
  } finally { await browser.close(); server.close(); }
});

// Aman's case (15 Dec, his screenshot): a job planned at 8 AM whose customer asked for 8-10 PM.
// One drag 8 AM -> 8:15 PM (edge auto-scroll + split hour), then to 9:30 PM, then back to the list,
// with the 30-second refresh landing in the middle of a drag.
test('evening move in one drag, again, then back to the list, refresh mid-drag', async () => {
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/planner-test.html') { res.setHeader('content-type', 'text/html'); return res.end(page()); }
    try { const body = await readFile(new URL('.' + path, root)); res.setHeader('content-type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(body); }
    catch { res.statusCode = 404; res.end(); }
  }).listen(0);
  const {chromium} = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch();
  try {
    // Aman's laptop window (1512 x 772): the calendar runs past the bottom of the window.
    const p = await browser.newPage({viewport: {width: 1512, height: 772}});
    await p.clock.install();
    await p.goto(`http://127.0.0.1:${server.address().port}/planner-test.html?evening`);
    await p.clock.runFor(50);
    await p.waitForFunction(() => window.ready && document.querySelector('.cal-job[data-id="j3"]'));
    const lane = '.captain-col[data-captain="capA"]';
    const saves = () => p.evaluate(() => window.calls.filter(c => c.n === 'assignPayrollJob').map(c => c.d));
    // The part of the calendar that is on screen (on a laptop its bottom can be below the window).
    const box = async () => { const b = await p.locator(lane + ' .timeline-scroll').boundingBox(), vh = p.viewportSize().height, top = Math.max(0, b.y); return {...b, y: top, height: Math.min(b.y + b.height, vh) - top}; };
    const lineY = m => p.evaluate(([sel, m]) => document.querySelector(`${sel} [data-minute="${m}"]`).getBoundingClientRect().top, [lane, m]);
    const ghost = () => p.locator(lane + ' .drop-ghost').textContent();
    // Hold the job at the bottom edge until 8 PM comes into view.
    const scrollTo = async minute => {
      for (let i = 0; i < 400; i++) {
        const b = await box();
        const y = await lineY(minute);
        if (y > b.y + 80 && y < b.y + b.height - 80) return y;
        const down = y >= b.y + b.height - 80;
        await p.mouse.move(b.x + b.width * 0.7, down ? b.y + b.height - 20 - (i % 2) : b.y + 20 + (i % 2));
        await p.clock.runFor(50);
      }
      throw new Error('could not scroll to ' + minute);
    };
    const restAt = async (x, y) => { for (let i = 0; i < 14; i++) { await p.mouse.move(x + (i % 2), y); await p.clock.runFor(100); } await p.clock.runFor(300); };

    const card = await p.locator(lane + ' .cal-job[data-id="j3"]').boundingBox();
    await p.mouse.move(card.x + card.width / 2, card.y + 12); await p.mouse.down();
    await p.mouse.move(card.x + card.width / 2, card.y + 60, {steps: 6});
    assert.ok(await p.locator(lane + ' .want-band').isVisible(), "the customer's window is shaded");
    // The 30-second refresh lands mid-drag: the board is not replaced.
    await p.evaluate(() => { window.marker = document.querySelector('.cal-job[data-id="j3"]'); });
    await p.clock.runFor(31000);
    assert.ok(await p.evaluate(() => window.marker.isConnected), 'refresh did not replace the board mid-drag');
    const b = await box();
    let y = await scrollTo(1200);
    await restAt(b.x + b.width * 0.7, y + 3);
    assert.ok(await p.locator(lane).evaluate(e => e.classList.contains('hover-zoom')), '8 PM split into 15 minutes');
    const h = await p.locator(lane + ' .timeline').evaluate(e => e.getBoundingClientRect().height);
    assert.ok(h < 18 * 80 + 200, 'only one hour opened, not the whole day (' + h + ' px)');
    if (process.env.SHOT4) await p.screenshot({path: process.env.SHOT4});
    assert.match(await ghost(), /Drop at 8:\d\d PM/, 'the marker keeps up with the auto-scroll');
    y = await lineY(1215);
    await p.mouse.move(b.x + b.width * 0.7, y + 6, {steps: 4});
    assert.match(await ghost(), /Drop at 8:15 PM/);
    await p.mouse.up(); await p.clock.runFor(400);
    assert.deepEqual((await saves()).at(-1), {orderId: 'j3', captainId: 'capA', plannedMinute: 1215});
    assert.ok(!(await p.locator(lane).evaluate(e => e.classList.contains('hover-zoom'))), 'back to hours');

    // Again: 8:15 PM -> 9:30 PM.
    await p.evaluate(sel => { const s = document.querySelector(sel + ' .timeline-scroll'); s.scrollTop = 1200 * 4 / 3 - 300 - 200; }, lane); await p.clock.runFor(50);
    const c2 = await p.locator(lane + ' .cal-job[data-id="j3"]').boundingBox();
    await p.mouse.move(c2.x + c2.width / 2, c2.y + 10); await p.mouse.down();
    y = await lineY(1260);
    await p.mouse.move(b.x + b.width * 0.7, y + 3, {steps: 8});
    await restAt(b.x + b.width * 0.7, y + 3);
    y = await lineY(1290);
    await p.mouse.move(b.x + b.width * 0.7, y + 6, {steps: 4});
    assert.match(await ghost(), /Drop at 9:30 PM/);
    await p.mouse.up(); await p.clock.runFor(400);
    assert.deepEqual((await saves()).at(-1), {orderId: 'j3', captainId: 'capA', plannedMinute: 1290});

    // Back to the list.
    const c3 = await p.locator(lane + ' .cal-job[data-id="j3"]').boundingBox();
    const q = await p.locator('.unassigned').boundingBox();
    await p.mouse.move(c3.x + c3.width / 2, c3.y + 10); await p.mouse.down();
    await p.mouse.move(q.x + q.width / 2, q.y + 60, {steps: 12});
    await p.mouse.up(); await p.clock.runFor(400);
    assert.deepEqual((await saves()).at(-1), {orderId: 'j3', captainId: null, plannedMinute: null});
    if (process.env.SHOT3) await p.screenshot({path: process.env.SHOT3});
  } finally { await browser.close(); server.close(); }
});

// 16 Dec 2026 (Aman): one Captain's month. Dragging a monthly customer onto their day fills all
// their wash days on that Captain's month at once (series), and a day can be dragged back off.
const monthPage = `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><main style="padding:16px"><section id="payroll-workspace"></section></main>
<script type="module">
import {initPayroll} from './payroll-admin.mjs';
const iso=d=>d.toISOString().slice(0,10), today=iso(new Date(Date.now()+19800000)), wd=d=>{const w=new Date(d+'T00:00:00Z').getUTCDay();return w===0?7:w;};
const days=[wd(today),(wd(today)+1)%7+1,(wd(today)+3)%7+1];
const caps=[{id:'capA',name:'Captain A'},{id:'capB',name:'Captain B'}];
const jobs=[];
for(let i=0;i<=30;i++){const d=iso(new Date(Date.parse(today+'T00:00:00Z')+i*86400000));if(days.includes(wd(d)))jobs.push({id:'r_'+d,day:d,status:'planned',captainId:null,customerName:'Ravi',plate:'A1',societyName:'PHF',startHour:7,endHour:9,washKind:'wetOutside',recurring:true,weekdays:days,coveredBy:['capA','capB']});}
window.calls=[];window.today=today;window.days=days;
const call=async(n,d)=>{window.calls.push({n,d});
  if(n==='getPayrollDay')return {day:d.day,captains:caps,jobs:jobs.filter(j=>j.day===d.day).map(j=>({...j}))};
  if(n==='getCaptainMonth')return {month:d.month,captain:caps.find(c=>c.id===d.captainId),leaveDays:[],jobs:jobs.filter(j=>j.captainId===d.captainId&&j.day.startsWith(d.month)).map(j=>({...j}))};
  if(n==='assignPayrollJob'){const j=jobs.find(x=>x.id===d.orderId);const set=x=>Object.assign(x,{captainId:d.captainId,plannedMinute:d.plannedMinute,status:d.captainId?'onTheWay':'planned'});set(j);let n2=0;if(d.series)for(const x of jobs)if(x.day>j.day){set(x);n2++;}return {ok:true,...(d.series?{series:n2,skipped:[]}:{})};}
  return n==='getPayrollOverview'?{model:'payroll',features:{},societies:[],settings:{workdayEndHour:23},captains:[]}:n==='listPayrollAlerts'?{alerts:[]}:{ok:true};};
window.portal=initPayroll({call,message:m=>{window.lastMessage=m;},root:document.getElementById('payroll-workspace')});
await window.portal.show();window.ready=true;
</script></body></html>`;
test('month view: a monthly customer dropped on their day fills every wash day; one day can come off', async () => {
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/month.html') { res.setHeader('content-type', 'text/html'); return res.end(monthPage); }
    try { const body = await readFile(new URL('.' + path, root)); res.setHeader('content-type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(body); }
    catch { res.statusCode = 404; res.end(); }
  }).listen(0);
  const {chromium} = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch();
  try {
    const p = await browser.newPage({viewport: {width: 1512, height: 900}});
    await p.goto(`http://127.0.0.1:${server.address().port}/month.html`);
    await p.waitForFunction(() => window.ready && document.querySelector('.captain-col'));
    const today = await p.evaluate(() => window.today);
    await p.locator('.captain-col[data-captain="capA"] button', {hasText: 'Month'}).click();
    await p.waitForSelector('.month-cell[data-day]');
    assert.equal(await p.locator('.mchip').count(), 0, 'nothing planned yet');
    const src = await p.locator('.unassigned .job').first().boundingBox();
    const cell = await p.locator(`.month-cell[data-day="${today}"]`).boundingBox();
    await p.mouse.move(src.x + 30, src.y + 15); await p.mouse.down();
    await p.mouse.move(cell.x + cell.width / 2, cell.y + cell.height / 2, {steps: 10});
    await p.mouse.move(cell.x + cell.width / 2 + 3, cell.y + cell.height / 2 + 2);
    assert.ok(await p.locator('.month-cell.will-fill').count() >= 3, 'the wash days light up while dragging');
    if (process.env.SHOT5) await p.screenshot({path: process.env.SHOT5});
    await p.mouse.up();
    await p.waitForFunction(() => window.calls.some(c => c.n === 'assignPayrollJob'));
    const save = await p.evaluate(() => window.calls.find(c => c.n === 'assignPayrollJob').d);
    assert.equal(save.captainId, 'capA'); assert.equal(save.series, true); assert.equal(save.orderId, 'r_' + today);
    await p.waitForFunction(() => document.querySelectorAll('.mchip:not(.pending)').length > 3);
    const month = today.slice(0, 7);
    const expected = await p.evaluate(m => window.calls.filter(c => c.n === 'getCaptainMonth').length && document.querySelectorAll('.mchip').length, month);
    assert.ok(expected >= 3, 'every wash day of this month now shows the job');
    assert.match(await p.evaluate(() => window.lastMessage), /calendar for \d+ wash days/);
    if (process.env.SHOT6) await p.screenshot({path: process.env.SHOT6});
    // Drag one later day back to the list: only that day comes off.
    const chips = p.locator('.mchip');
    const second = await chips.nth(1).boundingBox(), q = await p.locator('.unassigned').boundingBox();
    const before = await chips.count();
    await p.mouse.move(second.x + 10, second.y + 6); await p.mouse.down();
    await p.mouse.move(q.x + q.width / 2, q.y + 40, {steps: 10}); await p.mouse.up();
    await p.waitForFunction(n => document.querySelectorAll('.mchip').length === n - 1, before);
    const last = await p.evaluate(() => window.calls.filter(c => c.n === 'assignPayrollJob').at(-1).d);
    assert.equal(last.captainId, null); assert.equal(last.series, undefined);
  } finally { await browser.close(); server.close(); }
});
