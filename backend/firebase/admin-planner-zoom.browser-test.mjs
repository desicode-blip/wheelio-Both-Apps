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
const page = `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><main style="padding:16px"><section id="payroll-workspace"></section></main>
<script type="module">
import {initPayroll} from './payroll-admin.mjs';
const caps=['A','B','C'].map(x=>({id:'cap'+x,name:'Captain '+x,onLeave:false}));
const jobs=[{id:'j1',status:'planned',captainId:null,customerName:'Ravi',plate:'A1',societyName:'PHF',startHour:7,endHour:12,washKind:'wetOutside'},
  {id:'j2',status:'onTheWay',captainId:'capA',plannedMinute:420,customerName:'Asha',plate:'B2',societyName:'PHF',startHour:7,endHour:9,washKind:'wetOutside'}];
window.calls=[];
const call=async (n,d)=>{window.calls.push({n,d});return n==='getPayrollDay'?{day:'2026-12-07',captains:caps,jobs}:n==='getPayrollOverview'?{model:'payroll',features:{},societies:[],settings:{workdayEndHour:23},captains:[]}:n==='listPayrollAlerts'?{alerts:[]}:{ok:true};};
window.portal=initPayroll({call,message:()=>{},root:document.getElementById('payroll-workspace')});
await window.portal.show();window.ready=true;
</script></body></html>`;

test('real drags: queue to calendar with 15-minute zoom, then drag the planned job again', async () => {
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/planner-test.html') { res.setHeader('content-type', 'text/html'); return res.end(page); }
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
