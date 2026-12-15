// 15 Dec 2026: the planner's hover zoom must keep the hour under the pointer in place, which needs
// real layout (jsdom has none). Run: node --test admin-planner-zoom.browser-test.mjs (uses Playwright's Chromium).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';

const root = new URL('../../apps/admin/public/', import.meta.url);
const page = `<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body style="width:1440px"><main><section id="payroll-workspace"></section></main>
<script type="module">
import {initPayroll} from './payroll-admin.mjs';
const caps=['A','B','C'].map(x=>({id:'cap'+x,name:'Captain '+x,onLeave:false}));
const jobs=[{id:'j1',status:'planned',captainId:null,customerName:'Ravi',plate:'A1',societyName:'PHF',startHour:7,endHour:12,washKind:'wetOutside'}];
const call=async n=>n==='getPayrollDay'?{day:'2026-12-07',captains:caps,jobs}:n==='getPayrollOverview'?{model:'payroll',features:{},societies:[],settings:{workdayEndHour:23},captains:[]}:n==='listPayrollAlerts'?{alerts:[]}:{ok:true};
window.portal=initPayroll({call,message:()=>{},root:document.getElementById('payroll-workspace')});
await window.portal.show();window.ready=true;
</script></body></html>`;

test('hover zoom and collapse keep the same hour under the pointer', async () => {
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/planner-test.html') { res.setHeader('content-type', 'text/html'); return res.end(page); }
    try { const body = await readFile(new URL('.' + path, root)); res.setHeader('content-type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(body); }
    catch { res.statusCode = 404; res.end(); }
  }).listen(0);
  const {chromium} = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch();
  try {
    const p = await browser.newPage({viewport: {width: 1440, height: 900}});
    await p.goto(`http://127.0.0.1:${server.address().port}/planner-test.html`);
    await p.waitForFunction(() => window.ready && document.querySelector('.captain-col'));
    const hourAt = () => p.evaluate(() => {
      const col = document.querySelector('.captain-col[data-captain="capA"]');
      const slot = col.querySelector('.slot[data-hour="11"]');
      if (!window.pt) { slot.scrollIntoView({block: 'center'}); const r = slot.getBoundingClientRect(); window.pt = {x: r.left + 40, y: r.top + r.height * 0.6}; }
      return document.elementFromPoint(window.pt.x, window.pt.y)?.closest('.slot')?.dataset.hour;
    });
    assert.equal(await hourAt(), '11');
    const fire = type => p.evaluate(t => {
      const col = document.querySelector('.captain-col[data-captain="capA"]');
      const e = new DragEvent(t, {bubbles: true, clientX: window.pt.x, clientY: window.pt.y, relatedTarget: null});
      col.dispatchEvent(e);
    }, type);
    await fire('dragenter'); await fire('dragover');
    await p.waitForTimeout(1200);
    assert.ok(await p.evaluate(() => document.querySelector('.captain-col[data-captain="capA"]').classList.contains('hover-zoom')));
    assert.equal(await hourAt(), '11', 'zooming in keeps 11 AM under the pointer');
    const minute = await p.evaluate(() => document.elementFromPoint(window.pt.x, window.pt.y)?.closest('.quarter')?.dataset.minute);
    assert.ok(['660', '675', '690', '705'].includes(minute), `a 11 AM quarter is under the pointer (${minute})`);
    await fire('dragleave');
    await p.waitForTimeout(400);
    assert.ok(!(await p.evaluate(() => document.querySelector('.captain-col[data-captain="capA"]').classList.contains('hover-zoom'))));
    assert.equal(await hourAt(), '11', 'collapsing keeps 11 AM under the pointer');
    if (process.env.SHOT) await p.screenshot({path: process.env.SHOT});
  } finally { await browser.close(); server.close(); }
});
