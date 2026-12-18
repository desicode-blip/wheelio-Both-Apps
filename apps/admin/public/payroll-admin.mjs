// Payroll Captain mode in the admin portal (OP-PAYROLL), 7 Dec 2026, Aman.
// Plain-language guide: docs/v2/OP-PAYROLL.md. Server side: backend/firebase/functions/src/payroll.mjs.
//
// Tabs: Day planner, Customers, Payments due, Alerts, Settings and Captains.
// The operating-model switch sits above the tabs; the tabs only show in Payroll mode.

import {resolveAreaPrice} from './area-pricing-admin.mjs';
import {placeField} from './place-field.mjs';
import {openModal, closeModal, modalOpen} from './modal.mjs';
import {star, checkForm, markServerError} from './form-check.mjs';
import {createLane, BASE_MINUTE, JOB_MINUTES} from './planner-lane.mjs';

const WEEKDAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']];
const rupees = paise => '₹' + (paise / 100).toLocaleString('en-IN', {maximumFractionDigits: 2});
const hourLabel = h => { const x = h % 24, am = x < 12; return `${x % 12 || 12} ${am ? 'AM' : 'PM'}`; };
const todayIST = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
const monthIST = () => todayIST().slice(0, 7);
const monthName = m => new Intl.DateTimeFormat('en-IN', {month: 'long', year: 'numeric', timeZone: 'UTC'}).format(new Date(m + '-01T00:00:00Z'));

function h(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e[k] = v;
    else if (k === 'className') e.className = v;
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = v;
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}
// replaceChildren would print null/false as text, so leave them out.
const put = (el, ...kids) => el.replaceChildren(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
// Vehicle types: the Customer app's four, plus Scooter and a typed "Others" (14 Dec 2026, Aman).
export const VEHICLE_KINDS = [['hatchback', 'Hatchback'], ['sedan', 'Sedan or compact SUV'], ['suv', 'SUV or MUV'], ['bike', 'Bike'], ['scooter', 'Scooter'], ['other', 'Others (type it)']];
// The Customer app's parking floors (booking.dart, "Where is it parked?").
export const FLOORS = ['B3', 'B2', 'B1', 'Ground', 'Open'];
export const STATUS_NAMES = {active: 'Active', paused: 'Paused', stopped: 'Stopped'};
export const statusClass = st => ({active: 's-good', paused: 's-wait', stopped: 's-off'})[st] ?? 's-info';
// The app's monthly plan levels (monthly-plan.mjs): price = base + per day x days, + level and inside per day.
const LEVELS = [['basic', 'Basic', 0], ['premium', 'Premium', 1], ['extraPremium', 'Extra premium', 2]];
const DEFAULT_TARIFF = {car: {base: 199, perDay: 106, levelPerDay: 72, interiorPerDay: 80}, bike: {base: 99, perDay: 66, levelPerDay: 40, interiorPerDay: 0}};
const isTwoWheeler = k => k === 'bike' || k === 'scooter';
/** Every package for these vehicles and days, with its monthly price in paise (pure, tested). */
export function packageOptions({vehicles, frequency, pricing, place}) {
  const list = vehicles?.length ? vehicles : [{vehicleKind: 'hatchback', kindChoice: 'hatchback'}];
  const kindOf = x => x.kindChoice === 'other' ? 'other' : (x.vehicleKind === 'car' ? 'sedan' : x.vehicleKind);
  const out = [];
  const area = list.map(x => { const k = kindOf(x), key = k === 'scooter' ? 'bike' : k; return pricing ? resolveAreaPrice(pricing.rules, place, key, pricing.vehicleTypes?.find(t => t.kind === key)?.basePaise) : {pricePaise: null}; });
  if (area.every(x => Number.isInteger(x.pricePaise))) {
    const rule = area.find(x => x.rule)?.rule;
    out.push({id: 'payroll', name: 'Payroll price', detail: rule ? `From Pricing (${rule.locality || rule.city || rule.state})` : 'From Pricing (default)', pricePaise: area.reduce((a, x) => a + x.pricePaise, 0)});
  }
  const tariff = pricing?.planTariff ?? DEFAULT_TARIFF, days = Math.max(1, frequency || 0);
  const hasCar = list.some(x => !isTwoWheeler(kindOf(x)));
  for (const inside of hasCar ? [false, true] : [false]) for (const [level, label, step] of LEVELS) {
    const total = list.reduce((sum, x) => {
      const t = isTwoWheeler(kindOf(x)) ? tariff.bike : tariff.car;
      return sum + Math.round((t.base + t.perDay * days + t.levelPerDay * days * step + (inside && !isTwoWheeler(kindOf(x)) ? t.interiorPerDay * days : 0)) * 100);
    }, 0);
    out.push({id: `${level}-${inside ? 'in' : 'out'}`, name: `${label}${inside ? ', outside + inside' : ', outside'}`, detail: `App monthly plan, ${days} day${days === 1 ? '' : 's'} a week`, pricePaise: total, washKind: inside ? 'wetOutsideDryInside' : 'wetOutside'});
  }
  out.push({id: 'custom', name: 'Custom price', detail: 'Type any monthly price', pricePaise: null});
  return out;
}
/** One-time job prices (18 Dec 2026): the app's one-time wash price per vehicle, from Pricing. Pure, tested. */
export function oneTimeOptions({vehicles, pricing, place}) {
  const list = vehicles?.length ? vehicles : [{vehicleKind: 'hatchback', kindChoice: 'hatchback'}];
  const kindOf = x => x.kindChoice === 'other' ? 'other' : (x.vehicleKind === 'car' ? 'sedan' : x.vehicleKind === 'scooter' ? 'bike' : x.vehicleKind);
  const out = [];
  if (pricing) {
    const each = list.map(x => resolveAreaPrice(pricing.rules ?? [], place, kindOf(x), pricing.vehicleTypes?.find(t => t.kind === kindOf(x))?.basePaise));
    if (each.every(x => Number.isInteger(x.pricePaise))) out.push({id: 'once', name: 'One-time wash', detail: 'App one-time price, from Pricing', pricePaise: each.reduce((a, x) => a + x.pricePaise, 0)});
  }
  out.push({id: 'custom', name: 'Custom price', detail: 'Type the price for this wash', pricePaise: null});
  return out;
}
const WASH_NAMES = {wetOutside: 'Wet wash outside', dryOutside: 'Dry wash (dusting)', wetOutsideDryInside: 'Wet outside + dry inside'};
const field = (label, input, hint) => h('label', {className: 'field'}, label, input, hint ? h('small', {}, hint) : null);

// WhatsApp needs the number without "+"; the UPI link opens any UPI app with the amount filled.
export function upiLink({upiId, payeeName, amountPaise, month}) {
  const q = new URLSearchParams({pa: upiId, pn: payeeName, am: (amountPaise / 100).toFixed(2), cu: 'INR', tn: `WashKrew ${month}`});
  return 'upi://pay?' + q.toString().replace(/\+/g, '%20');
}
export function reminderText(template, {name, month, amountPaise, upiId, link}) {
  return template.replaceAll('{name}', name.split(' ')[0]).replaceAll('{month}', monthName(month))
    .replaceAll('{amount}', (amountPaise / 100).toLocaleString('en-IN')).replaceAll('{upi}', upiId).replaceAll('{link}', link);
}
export const whatsappURL = (phone, text) => `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;

export function initPayroll({call, message, root, onCustomerSaved}) {
  let overview = null, tab = 'planner', alertTimer = null, generation = 0;
  const run = async (work, success) => {
    try { const r = await work(); if (success) message(success); return r; }
    catch (e) { message(e.message || 'This action could not be completed.', true); throw e; }
  };

  async function show() {
    const seq = ++generation;
    root.hidden = false;
    try { overview = await call('getPayrollOverview'); }
    catch (e) { if (seq === generation) { root.hidden = true; } return; }
    if (seq !== generation) return;
    render();
    clearInterval(alertTimer);
    alertTimer = setInterval(refreshAlertCount, 60000);
    refreshAlertCount();
  }
  function hide() { generation++; clearInterval(alertTimer); clearInterval(plannerTimer); root.hidden = true; put(root); }

  function render() {
    const payroll = overview.model === 'payroll';
    const body = h('div', {id: 'payroll-body'});
    put(root, 
      h('div', {className: 'page-head'},
        h('div', {}, h('h1', {}, 'Payroll & planner'), h('p', {className: 'muted'}, 'How jobs reach Captains, the day plan, offline customers and monthly payments.')),
        // 14 Dec 2026 (Aman read "Payroll Captains" as "this customer was added as a Captain"): it is the business mode.
        h('span', {className: 'badge ' + (payroll ? 'payroll' : ''), id: 'model-badge', title: 'Business mode, switched on Home'}, payroll ? 'Business mode: Payroll' : 'Business mode: Marketplace')),
      payroll ? h('nav', {className: 'tabs', role: 'tablist'},
        ...[['planner', 'Day planner'], ['customers', 'Payroll customers'], ['payments', 'Payments due'], ['alerts', 'Alerts'], ['settings', 'Settings and Captains']]
          .map(([id, label]) => h('button', {role: 'tab', 'aria-selected': String(tab === id), id: 'tab-' + id, onclick: () => { tab = id; render(); }}, label,
            id === 'alerts' ? h('span', {className: 'count', id: 'alert-count', hidden: true}) : null))) : null,
      payroll ? body : h('p', {className: 'muted'}, 'Payroll is off. Use the Business mode switch on the Customers page to turn it on.'));
    if (!payroll) return;
    ({planner, customers, payments, alerts, settings})[tab](body);
    refreshAlertCount();
  }

  let plannerDay = todayIST();
  // 10 Dec 2026 (Aman): pick one Captain (or see everyone), drag customers or a whole
  // parking-level group onto their day, or let Smart plan group the day so each Captain
  // finishes one basement level before moving to the next.
  let plannerCaptain = '', plannerTimer = null;
  // 15 Dec 2026 (Aman): up to 3 Captains side by side (✕ closes one, Previous/Next Captains pages
  // through the rest). Hourly by default; a column zooms to 15-minute slots while a dragged job
  // hovers on it for a second, or for good with its "15-minute view" button.
  const MAX_SHOWN = 3;
  let plannerShown = null, plannerZoom = new Set(), plannerDragging = false, plannerDragIds = [];
  // 16 Dec 2026 (Aman): one Captain's whole month ({captainId, month}), and its last load.
  let plannerMonth = null, monthCache = null;
  // Each Captain's calendar remembers the minute at its top across refreshes.
  const plannerScroll = new Map();
  // 15 Dec 2026 (Aman: "slows down", "must sync with the Captain app"): the planner loads the day
  // once, then each drag or pick updates the screen at once (no full reload after every move),
  // and it refreshes itself every 30 seconds so Captain progress (arrived, washing, done) shows up.
  const minuteLabel = m => `${(Math.floor(m / 60) % 12) || 12}:${String(m % 60).padStart(2, '0')} ${Math.floor(m / 60) < 12 ? 'AM' : 'PM'}`;
  const plannedAt = j => j.plannedMinute ?? (j.plannedHour != null ? j.plannedHour * 60 : null);
  async function planner(body, {quiet = false} = {}) {
    clearInterval(plannerTimer);
    if (!quiet) put(body, h('div', {className: 'loader'}, h('span', {className: 'spin'}), h('span', {}, 'Loading the day…')));
    let day;
    try { day = await call('getPayrollDay', {day: plannerDay}); }
    catch (e) { if (!quiet) put(body, h('p', {className: 'error'}, e.message || 'The day could not be loaded.')); return; }
    if (tab !== 'planner' || !body.isConnected && quiet) return;
    day.jobs = day.jobs.filter(j => j.status !== 'cancelled');
    // 15 Dec 2026 (Aman: "not able to drag again"): a background refresh that lands while a job is
    // being dragged, or a details box is open, must not replace the board under the pointer.
    // It skips this round and the timer keeps running, so the next round picks the changes up.
    if (!(quiet && plannerBusy())) { monthCache = null; drawPlanner(body, day); }
    startPlannerTimer(body);
  }
  const plannerBusy = () => plannerDragging || !!document.querySelector('.job.dragging') || modalOpen();
  function startPlannerTimer(body) {
    clearInterval(plannerTimer);
    plannerTimer = setInterval(() => {
      if (tab !== 'planner' || !body.isConnected) { clearInterval(plannerTimer); return; }
      if (!plannerBusy()) planner(body, {quiet: true});
    }, 30000);
  }
  function drawPlanner(body, day) {
    const date = h('input', {type: 'date', value: plannerDay, onchange: () => { plannerDay = date.value; planner(body); }});
    const prev = h('button', {onclick: () => { plannerDay = shift(plannerDay, -1); planner(body); }, 'aria-label': 'Previous day'}, '‹');
    const next = h('button', {onclick: () => { plannerDay = shift(plannerDay, 1); planner(body); }, 'aria-label': 'Next day'}, '›');
    const capLabel = c => c.name + (c.onLeave ? ' (on leave)' : c.paused ? ' (paused)' : c.pendingSignIn ? ' (not signed in yet)' : '');
    const canTake = c => !c.onLeave && !c.paused;
    // The Captains on screen (at most 3): the ones the admin picked, else the first page.
    plannerShown = (plannerShown ?? day.captains.slice(0, MAX_SHOWN).map(c => c.id)).filter(id => day.captains.some(c => c.id === id));
    if (!plannerShown.length) plannerShown = day.captains.slice(0, MAX_SHOWN).map(c => c.id);
    plannerCaptain = plannerShown.length === 1 ? plannerShown[0] : '';
    const redraw = () => drawPlanner(body, day);
    const who = h('select', {'aria-label': 'Add a Captain to the view', onchange: () => {
      const id = who.value; who.value = '';
      if (!id) return;
      if (plannerShown.length >= MAX_SHOWN) { message(`Up to ${MAX_SHOWN} Captains side by side. Close one with ✕ first.`, true); return; }
      plannerShown = [...plannerShown, id]; redraw();
    }}, h('option', {value: ''}, plannerShown.length >= MAX_SHOWN ? `Showing ${MAX_SHOWN} Captains (close one to add)` : '+ Show another Captain'),
      day.captains.filter(c => !plannerShown.includes(c.id)).map(c => h('option', {value: c.id}, capLabel(c))));
    const firstShown = Math.max(0, day.captains.findIndex(c => c.id === plannerShown[0]));
    const page = n => { const start = Math.min(Math.max(0, firstShown + n * MAX_SHOWN), Math.max(0, day.captains.length - MAX_SHOWN)); plannerShown = day.captains.slice(start, start + MAX_SHOWN).map(c => c.id); redraw(); };
    const paging = day.captains.length > MAX_SHOWN ? h('span', {className: 'captain-paging'},
      h('button', {onclick: () => page(-1), disabled: firstShown === 0}, 'Previous Captains'),
      h('small', {className: 'muted'}, `${firstShown + 1}–${Math.min(firstShown + MAX_SHOWN, day.captains.length)} of ${day.captains.length} Captains`),
      h('button', {onclick: () => page(1), disabled: firstShown + MAX_SHOWN >= day.captains.length}, 'Next Captains')) : null;
    const smart = async replanAll => {
      const r = await run(() => call('smartPlanPayrollDay', {day: plannerDay, replanAll, ...(plannerCaptain ? {captainIds: [plannerCaptain]} : {})}));
      if (r) message(r.planned ? `Smart plan placed ${r.planned} job(s). ` + r.captains.filter(c => c.jobs).map(c => `${c.name}: ${c.places.join(', ') || c.jobs + ' job(s)'}`).join(' · ') + (r.late ? ` Past the customer's window: ${r.lateJobs?.join(', ') || r.late + ' job(s)'}. Move them or tell the customer.` : '') : 'Nothing left to plan.');
      planner(body);
    };
    // One move: save, then update this screen only. A failed save puts the job back.
    // If another drag already started, wait for it to end before putting the job back on screen.
    const redrawSoon = () => plannerDragging ? document.addEventListener('dragend', () => setTimeout(() => drawPlanner(body, day), 0), {once: true}) : drawPlanner(body, day);
    // 16 Dec 2026 (Aman): a monthly job placed on a Captain fills every later wash day of that
    // customer (same Captain and time) unless "only this day" is chosen in its details.
    const assign = async (job, captainId, minute, {series = true} = {}) => {
      const before = {...job};
      const cap = day.captains.find(c => c.id === captainId);
      const whole = series && !!captainId && !!job.recurring;
      Object.assign(job, {captainId, status: captainId ? (job.status === 'scheduled' ? 'scheduled' : 'onTheWay') : job.source === 'app' ? (job.status === 'scheduled' ? 'scheduled' : 'searching') : 'planned', plannedMinute: captainId ? minute : null, plannedHour: captainId && minute != null ? Math.floor(minute / 60) : null, planSeq: null});
      if (plannerMonth) monthOptimistic(job, before);
      drawPlanner(body, day);
      try {
        const r = await call('assignPayrollJob', {orderId: job.id, captainId: captainId || null, plannedMinute: captainId ? minute : null, ...(whole ? {series: true} : {})});
        if (whole && r?.series != null) message(`${job.customerName ?? 'Customer'} (${job.plate ?? ''}) is on ${cap?.name ?? 'the Captain'}'s calendar for ${r.series + 1} wash day${r.series ? 's' : ''}${r.skipped?.length ? `. Not on ${r.skipped.map(shortDay).join(', ')} (on leave or already started)` : ''}.`);
        if (plannerMonth) { monthCache = null; if (!plannerDragging) drawPlanner(body, day); }
        return true;
      }
      catch (e) { Object.assign(job, before); monthCache = null; redrawSoon(); message(e.message || 'Not saved.', true); return false; }
      finally { if (cap?.pendingSignIn && captainId) message(`Planned for ${cap.name}. They see it as soon as they sign in to the Captain app with their number.`); }
    };
    // 15 Dec 2026 (Aman): before planning, warn if the time is outside the customer's window or
    // the Captain does not cover that place. The admin can still go ahead.
    const issuesFor = (job, captainId, minute) => {
      if (!captainId) return [];
      const cap = day.captains.find(c => c.id === captainId), out = [];
      const who = `${job.customerName ?? 'Customer'} (${job.plate ?? ''})`;
      if (minute != null && job.startHour != null && job.endHour != null && (minute < job.startHour * 60 || minute >= job.endHour * 60))
        out.push(`${who} asked for ${hourLabel(job.startHour)} to ${hourLabel(job.endHour)}. You are planning ${minuteLabel(minute)}.`);
      if (cap?.hasArea && Array.isArray(job.coveredBy) && !job.coveredBy.includes(captainId))
        out.push(`${cap.name} does not cover ${job.societyName ?? 'this place'}${cap.areaLabel ? ` (works in ${cap.areaLabel})` : ''}.`);
      return out;
    };
    const confirmPlan = issues => new Promise(resolve => {
      let done = false; const finish = v => { if (done) return; done = true; closeModal(); resolve(v); };
      const go = h('button', {className: 'primary', type: 'button', onclick: () => finish(true)}, 'Plan anyway'), stop = h('button', {type: 'button', onclick: () => finish(false)}, 'Cancel');
      openModal({title: 'Check before you plan', sub: 'This does not match what was booked.', onClose: () => { if (!done) { done = true; resolve(false); } },
        body: h('div', {className: 'plan-warning'}, h('ul', {}, issues.map(t => h('li', {}, t))),
          h('div', {className: 'actions'}, stop, go))});
      stop.focus();
    });
    const planMany = async moves => {
      const issues = moves.flatMap(([job, captainId, minute]) => issuesFor(job, captainId, minute));
      if (issues.length && !(await confirmPlan(issues))) { drawPlanner(body, day); return false; }
      for (const [job, captainId, minute, opts] of moves) await assign(job, captainId, minute, opts);
      return true;
    };
    // Next free time in an hour for this Captain: 20 minutes per job, so the Captain's list keeps the order you dropped them in.
    const nextMinute = (captainId, hour, movingId = null) => {
      const taken = day.jobs.filter(j => j.captainId === captainId && j.id !== movingId && plannedAt(j) != null).map(plannedAt);
      let m = hour * 60; while (taken.includes(m) && m < hour * 60 + 59) m += 20; return Math.min(m, hour * 60 + 59);
    };
    const end = overview.settings.workdayEndHour ?? 23;
    const hoursList = []; for (let x = 5; x < end; x++) hoursList.push(x);
    const ids = e => (e.dataTransfer.getData('text/plain') || '').split(',').filter(Boolean);
    // A job on today's board, or (in the month view) on another day of the month.
    const findJob = id => day.jobs.find(j => j.id === id) ?? monthCache?.data?.jobs?.find(j => j.id === id);
    // Every column's "close the hover zoom and cancel its timer" (a drop anywhere, or a drag ending).
    const collapsers = [];
    const unzoom = () => { plannerDragging = false; for (const f of collapsers) f(); };
    // minute: an exact 15-minute slot; else the next free time in that hour.
    const drop = (el, captainId, hour, minute = null) => {
      el.ondragover = e => { e.preventDefault(); e.stopPropagation?.(); el.classList.add('over'); };
      el.ondragleave = () => el.classList.remove('over');
      el.ondrop = async e => {
        e.preventDefault(); e.stopPropagation?.(); el.classList.remove('over');
        // A 15-minute slot counts only when that column shows 15-minute slots; in the hourly view
        // a drop (even on top of another job) takes the next free time in that hour.
        const exact = minute != null && !!el.closest?.('.captain-col.zoom, .captain-col.hover-zoom');
        unzoom();
        if (!exact) minute = null;
        const jobs = ids(e).map(findJob).filter(Boolean);
        // A group dropped on a 15-minute slot is laid out 15 minutes apart from there.
        await planMany(jobs.map((job, i) => [job, captainId, !captainId ? null : minute != null ? Math.min(minute + 15 * i, 1439) : nextMinute(captainId, hour ?? job.startHour)]));
      };
    };
    const card = job => {
      const status = jobStatus(job), movable = !job.arrivedAt && ['planned', 'onTheWay', 'searching', 'scheduled'].includes(job.status), at = plannedAt(job);
      const c = h('div', {className: 'job ' + status.cls, draggable: String(movable), dataset: {id: job.id}},
        h('strong', {}, `${job.captainId && at != null ? minuteLabel(at) + ' · ' : ''}${job.customerName} · ${job.plate}`),
        h('small', {}, `${job.societyName}${job.tower ? ' · ' + job.tower : ''}${job.parking ? ' · ' + job.parking : ''}`),
        h('small', {}, `Customer window ${hourLabel(job.startHour)} to ${hourLabel(job.endHour)} · ${WASH_NAMES[job.washKind] ?? job.washKind}`),
        h('span', {className: 'status'}, status.label), job.carriedFrom ? h('span', {className: 'status'}, 'Moved from yesterday') : null,
        // 15 Dec 2026: a booking the customer made and paid for in the app.
        job.source === 'app' ? h('span', {className: 'status s-info', title: 'Booked and paid in the Customer app'}, `App booking${job.pricePaise != null ? ' · ₹' + Math.round(job.pricePaise / 100) + ' paid' : ''}${job.planVisit ? ' · monthly plan' : ''}`) : null);
      c.ondragstart = e => { e.stopPropagation(); plannerDragging = true; plannerDragIds = [job.id]; c.classList.add('dragging'); e.dataTransfer.setData('text/plain', job.id); };
      c.ondragend = () => { c.classList.remove('dragging'); unzoom(); };
      // Keyboard and phone fallback for drag and drop.
      if (movable) {
        const pick = h('select', {'aria-label': 'Assign to', onchange: () => planMany([[job, pick.value || null, pick.value ? nextMinute(pick.value, job.startHour) : null]])},
          h('option', {value: ''}, job.source === 'app' ? 'Offer to marketplace Captains' : 'Unassigned'), day.captains.filter(x => canTake(x) || x.id === job.captainId).map(x => h('option', {value: x.id, selected: x.id === job.captainId}, capLabel(x))));
        c.append(pick);
      }
      return c;
    };
    // A job on a Captain's calendar: compact, draggable again, and a click opens its details.
    const calCard = job => {
      const status = jobStatus(job), movable = !job.arrivedAt && ['planned', 'onTheWay', 'searching', 'scheduled'].includes(job.status), at = plannedAt(job) ?? job.startHour * 60;
      const c = h('div', {className: 'job ' + status.cls + (movable ? '' : ' locked'), draggable: movable ? 'true' : 'false', dataset: {id: job.id}, tabindex: '0', role: 'button',
        title: `${job.customerName} · ${job.plate} · ${minuteLabel(at)} · ${status.label}${movable ? ' · drag to move, click for details' : ' · already started, so it stays with this Captain'}`},
        h('strong', {}, job.customerName ?? 'Customer'),
        h('small', {}, `${minuteLabel(at)} · ${job.plate ?? ''}${job.source === 'app' ? ' · App' : ''}${job.oneTime ? ' · One-time' : ''}`),
        h('small', {className: 'cal-status'}, movable ? status.label : '🔒 ' + status.label + ' · can’t move'));
      c.ondragstart = e => { e.stopPropagation(); plannerDragging = true; plannerDragIds = [job.id]; c.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', job.id); };
      c.ondragend = () => { c.classList.remove('dragging'); unzoom(); };
      const open = () => jobDetails(job);
      c.onclick = open; c.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
      return c;
    };
    // Details and a keyboard/phone way to move a job: Captain and exact time.
    const jobDetails = job => {
      const status = jobStatus(job), movable = !job.arrivedAt && ['planned', 'onTheWay', 'searching', 'scheduled'].includes(job.status), at = plannedAt(job);
      const who = h('select', {'aria-label': 'Captain', disabled: !movable},
        h('option', {value: ''}, job.source === 'app' ? 'Offer to marketplace Captains' : 'Not assigned'),
        day.captains.filter(x => canTake(x) || x.id === job.captainId).map(x => h('option', {value: x.id, selected: x.id === job.captainId}, capLabel(x))));
      const time = h('input', {type: 'time', step: '900', value: at != null ? `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}` : `${String(job.startHour).padStart(2, '0')}:00`, disabled: !movable, 'aria-label': 'Time'});
      const save = h('button', {className: 'primary', type: 'button', disabled: !movable, onclick: async () => {
        const [hh, mm] = time.value.split(':').map(Number), minute = hh * 60 + mm;
        closeModal();
        await planMany([[job, who.value || null, who.value ? minute : null, {series: !(onlyDay?.checked)}]]);
      }}, 'Save');
      const onlyDay = job.recurring ? h('input', {type: 'checkbox', disabled: !movable}) : null;
      openModal({title: `${job.customerName ?? 'Customer'} · ${job.plate ?? ''}`, sub: status.label, body: h('div', {className: 'form job-details'},
        h('p', {}, `${job.societyName ?? ''}${job.tower ? ' · ' + job.tower : ''}${job.parking ? ' · ' + job.parking : ''}`),
        h('p', {}, `Customer window ${hourLabel(job.startHour)} to ${hourLabel(job.endHour)} · ${WASH_NAMES[job.washKind] ?? job.washKind}`),
        job.source === 'app' ? h('p', {}, `App booking${job.pricePaise != null ? ' · ₹' + Math.round(job.pricePaise / 100) + ' paid' : ''}${job.planVisit ? ' · monthly plan' : ''}`) : null,
        movable ? null : h('p', {className: 'muted'}, 'The Captain has started this job, so it can no longer be moved.'),
        job.oneTime ? h('p', {className: 'recurring-note'}, 'One-time job: washed once, on this day.') : null,
        job.recurring ? h('p', {className: 'recurring-note'}, `↻ Monthly job${job.weekdays?.length ? ' · ' + job.weekdays.map(d => DOW[d - 1]).join(', ') : ''}. Saving moves every later visit this month to the same Captain and time.`) : null,
        h('label', {}, 'Captain', who), h('label', {}, 'Time', time),
        onlyDay ? h('label', {className: 'check'}, onlyDay, h('span', {}, 'Only this day')) : null,
        h('div', {className: 'actions'}, h('button', {type: 'button', onclick: closeModal}, 'Close'), save))});
    };
    // Left side: customers still to plan, grouped by place so a whole basement can be dragged at once.
    const open = day.jobs.filter(j => !j.captainId && j.status !== 'missed');
    const groups = new Map();
    for (const j of open.sort((a, b) => a.startHour - b.startHour)) {
      const k = `${j.societyName}${j.level ? ' · ' + j.level : ''}`;
      if (!groups.has(k)) groups.set(k, []); groups.get(k).push(j);
    }
    const target = plannerCaptain ? day.captains.find(c => c.id === plannerCaptain) : null;
    const unassigned = h('div', {className: 'unassigned'}, h('h3', {}, `Customers to wash (${open.length})`),
      h('small', {className: 'muted drop-hint'}, 'Drop here to unassign. An app booking dropped here is offered to marketplace Captains.'),
      open.length ? null : h('p', {className: 'muted'}, 'Everyone is planned.'),
      [...groups].map(([name, jobs]) => {
        const movable = jobs.filter(j => !j.arrivedAt);
        const head = h('div', {className: 'group-head', draggable: 'true', title: 'Drag the whole group'},
          h('strong', {}, name), h('small', {}, `${jobs.length} car${jobs.length === 1 ? '' : 's'}`),
          target && canTake(target) ? h('button', {className: 'small', onclick: async () => {
            await planMany(movable.map(j => [j, target.id, nextMinute(target.id, j.startHour)]));
          }}, `Give to ${target.name.split(' ')[0]}`) : null);
        head.ondragstart = e => { plannerDragging = true; plannerDragIds = movable.map(j => j.id); e.dataTransfer.setData('text/plain', movable.map(j => j.id).join(',')); };
        head.ondragend = unzoom;
        return h('div', {className: 'group'}, head, jobs.map(card));
      }));
    drop(unassigned, null, null);
    const shown = plannerShown.map(id => day.captains.find(c => c.id === id)).filter(Boolean);
    const columns = shown.map(cap => {
      const leave = h('label', {className: 'check'}, h('input', {type: 'checkbox', checked: cap.onLeave, onchange: async e => {
        const r = await run(() => call('setPayrollLeave', {captainId: cap.id, day: plannerDay, onLeave: e.target.checked}));
        if (r?.reassigned) message(`${r.reassigned} job(s) moved to other Captains or the next day.`);
        planner(body);
      }}), h('span', {}, 'On leave'));
      const mine = day.jobs.filter(j => j.captainId === cap.id).sort((a, b) => (plannedAt(a) ?? a.startHour * 60) - (plannedAt(b) ?? b.startHour * 60) || (a.planSeq ?? 999) - (b.planSeq ?? 999));
      const levels = [...new Set(mine.map(j => [j.societyName, j.level].filter(Boolean).join(' ')))];
      const done = mine.filter(j => jobStatus(j).cls === 'done').length;
      const fixed = plannerZoom.has(cap.id);
      const hint = h('small', {className: 'muted snap-hint'}, fixed ? 'Snap: every 15 minutes' : 'Snap: every hour · rest 1 s to see 15 minutes');
      const zoomBtn = h('button', {className: 'small', type: 'button', 'aria-pressed': String(fixed), onclick: () => {
        if (plannerZoom.has(cap.id)) plannerZoom.delete(cap.id); else plannerZoom.add(cap.id); redraw();
      }}, fixed ? 'Hourly view' : '15-minute view');
      const close = shown.length > 1 ? h('button', {className: 'icon-close', type: 'button', 'aria-label': `Close ${cap.name}`, title: 'Close this Captain (view only)',
        onclick: () => { plannerShown = plannerShown.filter(id => id !== cap.id); redraw(); }}, '✕') : null;
      const col = h('div', {className: 'captain-col' + (cap.onLeave || cap.paused ? ' leave' : '') + (fixed ? ' zoom' : ''), dataset: {captain: cap.id}},
        h('div', {className: 'captain-head'}, h('div', {className: 'captain-title'}, h('strong', {}, cap.name), close),
          cap.pendingSignIn ? h('span', {className: 'status s-info', title: 'Added in admin. Jobs wait in the Captain app for their first sign-in.'}, 'Not signed in yet') : null,
          cap.paused ? h('span', {className: 'status s-wait'}, 'Paused') : null,
          h('small', {}, `${done}/${mine.length} done${levels.length ? ' · ' + levels.join(' → ') : cap.areaLabel ? ' · ' + cap.areaLabel : ''}`),
          h('div', {className: 'captain-row'}, leave, zoomBtn,
            h('button', {className: 'small', type: 'button', title: 'See this Captain\'s whole month', onclick: () => { plannerMonth = {captainId: cap.id, month: plannerDay.slice(0, 7)}; monthCache = null; redraw(); }}, '📅 Month')), hint));
      const firstJob = mine.map(j => plannedAt(j) ?? j.startHour * 60).sort((a, b) => a - b)[0];
      const lane = createLane({h, col, endMinute: end * 60, canDrop: canTake(cap), fixedZoom: fixed, ids,
        jobs: mine.map(j => ({job: j, start: Math.max(BASE_MINUTE, plannedAt(j) ?? j.startHour * 60)})),
        renderCard: job => calCard(job),
        // 18 Dec 2026 (Aman): click a time to add a customer whose order lands right there.
        onSlotClick: minute => customerForm(body, null, {day: plannerDay, minute, captainId: cap.id, captainName: cap.name, done: () => planner(body, {quiet: true})}),
        previewMinute: hourStart => nextMinute(cap.id, hourStart / 60),
        // The dragged job's customer window, shaded on the calendar while dragging.
        want: () => { const j = day.jobs.find(x => x.id === plannerDragIds[0]); return j?.startHour != null && j?.endHour != null ? {start: j.startHour * 60, end: Math.min(j.endHour * 60, end * 60)} : null; },
        onZoomChange: on => { hint.textContent = on || fixed ? 'Snap: every 15 minutes' : 'Snap: every hour · rest 1 s to see 15 minutes'; },
        onDrop: async (dropped, minute, exact) => {
          const jobs = dropped.map(id => day.jobs.find(j => j.id === id)).filter(Boolean);
          plannerDragging = false;
          await planMany(jobs.map((job, i) => [job, cap.id, exact ? Math.min(minute + 15 * i, 1439) : nextMinute(cap.id, minute / 60, job.id)]));
        },
        scroll: {get: () => plannerScroll.get(cap.id) ?? Math.max(BASE_MINUTE, (firstJob ?? 7 * 60) - 30), set: m => plannerScroll.set(cap.id, m)}});
      collapsers.push(() => lane.collapse());
      col.append(lane.scroller);
      col._restore = lane.restore;
      return col;
    });
    // ----- 16 Dec 2026 (Aman): one Captain's month -----
    // Every day of the month with this Captain's jobs. Drag a customer from the list onto their
    // day: a monthly customer fills all their wash days at once, in front of you. Drag a job back
    // to the list to take that one day off. Click a job to change its Captain or time.
    function monthOptimistic(job, before) {
      const data = monthCache?.data; if (!data) return;
      const mine = j => j.captainId === plannerMonth.captainId;
      data.jobs = data.jobs.filter(j => j.id !== job.id);
      if (mine(job)) data.jobs.push({...job});
      // A monthly job placed here shows on its other wash days at once (the server confirms).
      if (mine(job) && job.recurring && job.weekdays?.length && !before.captainId) {
        for (const d of monthDays(data.month)) if (d > job.day && job.weekdays.includes(isoWeekday(d)) && !data.leaveDays.includes(d) && !data.jobs.some(j => j.day === d && j.plate === job.plate))
          data.jobs.push({...job, id: `${job.id}~${d}`, day: d, pending: true});
      }
    }
    function monthPane() {
      const cap = day.captains.find(c => c.id === plannerMonth.captainId);
      const [y, m] = plannerMonth.month.split('-').map(Number);
      const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-IN', {month: 'long', year: 'numeric', timeZone: 'UTC'});
      const go = n => { plannerMonth = {...plannerMonth, month: new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7)}; monthCache = null; redraw(); };
      const pick = h('select', {'aria-label': 'Captain for the month view', onchange: () => { plannerMonth = {...plannerMonth, captainId: pick.value}; monthCache = null; redraw(); }},
        day.captains.map(c => h('option', {value: c.id, selected: c.id === plannerMonth.captainId}, capLabel(c))));
      const sum = h('small', {className: 'muted month-sum'}, '');
      const grid = h('div', {className: 'month-grid', role: 'grid', 'aria-label': `${cap.name}, ${label}`});
      const pane = h('div', {className: 'month-pane'},
        h('div', {className: 'month-head'},
          h('button', {className: 'small', type: 'button', onclick: () => { plannerMonth = null; redraw(); }}, '← Day view'), pick,
          h('div', {className: 'month-nav'}, h('button', {className: 'small', type: 'button', 'aria-label': 'Previous month', onclick: () => go(-1)}, '‹'), h('strong', {}, label),
            h('button', {className: 'small', type: 'button', 'aria-label': 'Next month', onclick: () => go(1)}, '›')), sum),
        h('p', {className: 'muted'}, `Drag a customer onto their day. A monthly customer (↻) fills every wash day this month at the same time. Drag a job to the list to take that day off. Click a job to change it.`),
        grid);
      const key = `${plannerMonth.captainId}|${plannerMonth.month}`;
      const render = data => {
        put(grid);
        const today = todayIST(), leave = new Set(data.leaveDays);
        sum.textContent = `${data.jobs.filter(j => !j.pending).length} job${data.jobs.length === 1 ? '' : 's'} this month${leave.size ? ` · ${leave.size} leave day${leave.size === 1 ? '' : 's'}` : ''}`;
        for (const d of DOW) grid.append(h('div', {className: 'month-dow'}, d));
        const days = monthDays(data.month), lead = isoWeekday(days[0]) - 1;
        for (let i = 0; i < lead; i++) grid.append(h('div', {className: 'month-cell blank'}));
        const cells = [];
        let fillTimer = null;
        for (const iso of days) {
          const jobs = data.jobs.filter(j => j.day === iso).sort((a, b) => (plannedAt(a) ?? a.startHour * 60) - (plannedAt(b) ?? b.startHour * 60));
          const cell = h('div', {className: 'month-cell' + (iso === today ? ' today' : '') + (iso === plannerDay ? ' selected' : '') + (leave.has(iso) ? ' leave' : '') + (iso < today ? ' past' : ''), dataset: {day: iso}},
            h('div', {className: 'month-date'},
              h('button', {className: 'link', type: 'button', title: 'Open this day', onclick: () => { plannerDay = iso; plannerMonth = null; planner(body); }}, String(Number(iso.slice(8)))),
              leave.has(iso) ? h('span', {className: 'status s-wait'}, 'Leave') : jobs.length ? h('small', {className: 'muted'}, `${jobs.length}`) : null),
            jobs.map(j => {
              const st = jobStatus(j), movable = !j.pending && !j.arrivedAt && ['planned', 'onTheWay', 'searching', 'scheduled'].includes(j.status);
              const chip = h('div', {className: `mchip ${st.cls}${j.recurring ? ' recurring' : ''}${j.pending ? ' pending' : ''}${movable ? '' : ' locked'}`, draggable: movable ? 'true' : 'false', tabindex: '0', role: 'button',
                title: `${j.customerName} · ${j.plate} · ${minuteLabel(plannedAt(j) ?? j.startHour * 60)} · ${st.label}${j.recurring ? ' · monthly' : ''}`},
                h('b', {}, minuteLabel(plannedAt(j) ?? j.startHour * 60).replace(':00', '')), ' ', j.customerName ?? 'Customer', j.recurring ? h('span', {className: 'rec', 'aria-label': 'monthly'}, ' ↻') : null);
              chip.ondragstart = e => { e.stopPropagation(); plannerDragging = true; plannerDragIds = [j.id]; chip.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', j.id); };
              chip.ondragend = () => { chip.classList.remove('dragging'); clearFill(); unzoom(); };
              if (!j.pending) { chip.onclick = () => jobDetails(j); chip.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jobDetails(j); } }; }
              return chip;
            }));
          cell.ondragover = e => { e.preventDefault(); clearTimeout(fillTimer); showFill(); for (const c of cells) if (c !== cell) c.classList.remove('over'); cell.classList.add('over'); };
          cell.ondragleave = () => cell.classList.remove('over');
          cell.ondrop = async e => {
            e.preventDefault(); cell.classList.remove('over'); clearFill();
            const moves = [];
            for (const job of ids(e).map(findJob).filter(Boolean)) {
              if (job.day !== iso) { message(`${job.customerName ?? 'This customer'} is booked for ${shortDay(job.day)}. Drop it on that day.`, true); continue; }
              if (job.captainId === plannerMonth.captainId) continue;
              moves.push([job, plannerMonth.captainId, plannedAt(job) ?? (job.day === plannerDay ? nextMinute(plannerMonth.captainId, job.startHour, job.id) : job.startHour * 60)]);
            }
            plannerDragging = false;
            if (moves.length) await planMany(moves);
          };
          cells.push(cell); grid.append(cell);
        }
        // While a monthly job is dragged, its wash days light up: that is where it will land.
        let filled = false;
        function showFill() {
          if (filled) return; filled = true;
          const job = findJob(plannerDragIds[0]);
          if (!job?.recurring || !job.weekdays?.length) return;
          for (const c of cells) if (c.dataset.day >= job.day && job.weekdays.includes(isoWeekday(c.dataset.day))) c.classList.add('will-fill');
        }
        function clearFill() { filled = false; for (const c of cells) c.classList.remove('will-fill', 'over'); }
        // Chromium often gives no relatedTarget on dragleave, so wait a moment: a dragover inside cancels it.
        grid.ondragleave = e => { if (e.relatedTarget && grid.contains(e.relatedTarget)) return; clearTimeout(fillTimer); fillTimer = setTimeout(clearFill, 150); };
      };
      if (monthCache?.key === key && monthCache.data) render(monthCache.data);
      else {
        put(grid, h('div', {className: 'loader'}, h('span', {className: 'spin'}), h('span', {}, 'Loading the month…')));
        const want = key;
        call('getCaptainMonth', {captainId: plannerMonth.captainId, month: plannerMonth.month}).then(data => {
          monthCache = {key: want, data};
          if (plannerMonth && `${plannerMonth.captainId}|${plannerMonth.month}` === want && grid.isConnected) render(data);
        }).catch(e => { if (grid.isConnected) put(grid, h('p', {className: 'error'}, e.message || 'The month could not be loaded.')); });
      }
      return pane;
    }
    put(body,
      h('div', {className: 'tools planner-tools'}, prev, date, next, who, paging,
        h('button', {className: 'primary', onclick: () => smart(false), title: 'Groups jobs by society and parking level (deepest basement first) so each Captain walks less'}, '✨ Smart plan'),
        h('button', {onclick: () => smart(true)}, plannerCaptain ? 'Re-plan this Captain' : 'Re-plan everyone'),
        h('button', {onclick: () => planner(body), title: 'Load the latest from the Captain app'}, '↻ Refresh')),
      h('p', {className: 'muted'}, (plannerCaptain ? `Drag customers, or a whole group, onto ${target?.name ?? 'this Captain'}'s day.` : 'Drag customers onto a Captain. Smart plan groups each basement level together.') + ' The Captain app shows the same order and times. This page updates every 30 seconds.'),
      day.captains.length ? null : h('p', {className: 'notice'}, 'No payroll Captains yet. Add one with + Add Captain (choose Payroll).'),
      h('div', {className: 'planner'}, unassigned, plannerMonth && day.captains.some(c => c.id === plannerMonth.captainId) ? monthPane() : h('div', {className: 'calendars', style: `--cols:${Math.max(1, columns.length)}`}, columns)));
    for (const col of columns) col._restore?.();
  }

  const shift = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const isoWeekday = d => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w === 0 ? 7 : w; };
  const shortDay = d => `${DOW[isoWeekday(d) - 1]} ${Number(d.slice(8))} ${new Date(d + 'T00:00:00Z').toLocaleString('en-IN', {month: 'short', timeZone: 'UTC'})}`;
  const monthDays = month => { const [y, m] = month.split('-').map(Number), n = new Date(Date.UTC(y, m, 0)).getUTCDate(); return Array.from({length: n}, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`); };
  function jobStatus(j) {
    if (j.finishedAt || ['photosReady', 'approved'].includes(j.status)) return {label: 'Done', cls: 'done'};
    if (j.status === 'missed') return {label: 'Missed, moved to next day', cls: 'missed'};
    if (j.status === 'disputed') return {label: 'Customer reported a problem', cls: 'missed'};
    if (j.status === 'washing') return {label: 'Washing', cls: 'active'};
    if (j.arrivedAt) return {label: 'Arrived', cls: 'active'};
    if (j.lateAlerted) return {label: 'Late (still counts today)', cls: 'late'};
    return j.captainId ? {label: 'Assigned', cls: 'assigned'} : j.status === 'searching' ? {label: 'Offered to marketplace Captains', cls: ''} : {label: 'Not assigned', cls: ''};
  }

  // ----- customers -----
  async function customers(body) {
    put(body, h('div', {className: 'tools'}, h('button', {className: 'primary', onclick: () => customerForm(body)}, '+ Add customer')), h('p', {className: 'muted'}, 'Loading…'));
    let list;
    try { list = (await call('listPayrollCustomers', {})).customers; }
    catch (e) { body.lastChild.textContent = e.message; return; }
    put(body, body.firstChild, list.length ? h('table', {className: 'grid'},
      h('thead', {}, h('tr', {}, ['Name', 'Flat', 'Vehicles', 'Days and time', 'Monthly', 'Status', ''].map(x => h('th', {}, x)))),
      h('tbody', {}, list.map(c => h('tr', {},
        h('td', {}, c.name, h('br'), h('small', {}, c.phone)),
        h('td', {}, [c.societyName, c.tower, c.flat].filter(Boolean).join(' · ')),
        h('td', {}, c.vehicles.map(v => v.plate).join(', ')),
        h('td', {}, c.plan.oneTime ? `One-time · ${shortDay(c.startDate)}` : WEEKDAYS.filter(([n]) => c.plan.weekdays.includes(n)).map(([, l]) => l).join(' '), h('br'), h('small', {}, `${hourLabel(c.plan.startHour)} to ${hourLabel(c.plan.endHour)}`)),
        h('td', {}, rupees(c.monthlyPricePaise)),
        h('td', {}, h('span', {className: 'status ' + statusClass(c.status)}, STATUS_NAMES[c.status] ?? c.status)),
        h('td', {}, h('button', {onclick: () => customerForm(body, c)}, 'Edit'))))))
      : h('p', {className: 'empty'}, 'No payroll customers yet. Press + Add customer to add the first one.'));
  }

  // 14 Dec 2026, round 3 (Aman): Add customer opens as a pop-up wherever it is pressed (Home,
  // Customers, here); every package is offered as a choice and fills an editable price; Scooter
  // and "Others" vehicle types; the Customer app's parking floor and slot; required fields starred
  // and marked red. The society is what is in the box when saving (it used to keep a default).
  // 18 Dec 2026 (Aman): `slot` = {day, minute, captainId, captainName, done} when opened by clicking a time
  // on a Captain's calendar: the order lands on that Captain at that time. It starts as a one-time job.
  function customerForm(body, c = null, slot = null) {
    const wrapBody = h('div', {className: 'form customer-form'});
    const slotHour = slot ? Math.min(22, Math.floor(slot.minute / 60)) : 7;
    const v = c ?? {name: '', phone: '', societyId: '', societyName: '', tower: '', flat: '', notes: '', status: 'active',
      vehicles: [{plate: '', vehicleKind: 'hatchback', parking: '', floor: ''}],
      plan: slot ? {weekdays: [isoWeekday(slot.day)], startHour: slotHour, endHour: Math.min(23, slotHour + 2), washKind: 'wetOutside', oneTime: true} : {weekdays: [1, 3, 5], startHour: 7, endHour: 10, washKind: 'wetOutside'},
      monthlyPricePaise: null, startDate: slot?.day ?? todayIST()};
    const input = (value, attrs = {}) => h('input', {type: 'text', value: value ?? '', ...attrs});
    const name = input(v.name, {maxlength: 80, autocomplete: 'off'}), phone = input(v.phone.replace(/^\+91/, ''), {inputmode: 'tel', placeholder: '98765 43210', autocomplete: 'off'});
    let chosen = {id: v.societyId || '', name: v.societyId ? (overview.societies.find(s => s.id === v.societyId)?.name ?? v.societyName) : v.societyName,
      area: v.area ?? '', city: v.city ?? '', pincode: v.pincode ?? '', location: v.location ?? null};
    const society = placeField({call, label: 'Society or building', required: true, value: chosen.name, societies: () => overview.societies, text: p => p.name, city: v.city || 'Hyderabad',
      onType: t => { chosen = {id: '', name: t.trim(), area: '', city: society?.city ?? '', pincode: '', location: null}; },
      onPick: p => { chosen = {id: p.kind === 'society' ? p.societyId : (overview.societies.some(x => x.id === p.societyId) ? p.societyId : ''), name: p.name, area: p.area ?? '', city: p.city || society.city || '', pincode: p.pincode ?? '',
        location: Number.isFinite(p.latitude) && Number.isFinite(p.longitude) ? {latitude: p.latitude, longitude: p.longitude} : null}; suggest(); }});
    const tower = input(v.tower, {placeholder: 'Tower or building'}), flat = input(v.flat, {placeholder: 'Flat number'}), notes = h('textarea', {maxlength: 1000, placeholder: 'Example: use the B2 ramp near the gym, white car next to the pillar'}, v.notes ?? '');
    const vehicleRows = h('div', {className: 'vehicles'});
    const addVehicle = (x = {plate: '', vehicleKind: 'hatchback', parking: '', floor: ''}) => {
      const known = VEHICLE_KINDS.some(([k]) => k === x.vehicleKind) || x.vehicleKind === 'car';
      const kind = h('select', {'aria-label': 'Vehicle type'}, VEHICLE_KINDS.map(([k, l]) => h('option', {value: k, selected: k === (x.vehicleKind === 'car' ? 'sedan' : known ? x.vehicleKind : 'other')}, l)));
      const other = input(known ? '' : x.vehicleKind, {placeholder: 'Type the vehicle type', 'aria-label': 'Other vehicle type', maxlength: 30, className: 'other-kind'});
      const floors = [...FLOORS, 'Other'];
      const floorKnown = !x.floor || FLOORS.includes(x.floor);
      const floor = h('select', {'aria-label': 'Parking floor'}, h('option', {value: ''}, 'Parking floor'), floors.map(f => h('option', {value: f, selected: f === (floorKnown ? x.floor : 'Other')}, f)));
      const floorOther = input(floorKnown ? '' : x.floor, {placeholder: 'Type the floor', 'aria-label': 'Other parking floor', maxlength: 30, className: 'other-kind'});
      const plate = input(x.plate, {placeholder: 'TS 09 EA 4521', 'aria-label': 'Vehicle number', maxlength: 15});
      const model = input(x.name ?? '', {placeholder: 'Make and model (optional)', 'aria-label': 'Make and model', maxlength: 60});
      const slot = input(x.parking, {placeholder: 'Slot number (optional)', 'aria-label': 'Slot number', maxlength: 60});
      const sync = () => { other.hidden = kind.value !== 'other'; floorOther.hidden = floor.value !== 'Other'; };
      kind.addEventListener('change', () => { sync(); if (kind.value === 'other') other.focus(); suggest(); });
      floor.addEventListener('change', () => { sync(); if (floor.value === 'Other') floorOther.focus(); });
      const row = h('div', {className: 'vehicle-row'},
        h('label', {className: 'field'}, h('span', {}, 'Vehicle number', h('span', {className: 'req', 'aria-hidden': 'true'}, ' *')), plate),
        h('label', {className: 'field'}, h('span', {}, 'Vehicle type', h('span', {className: 'req', 'aria-hidden': 'true'}, ' *')), kind, other),
        h('label', {className: 'field'}, h('span', {}, 'Make and model'), model),
        h('label', {className: 'field'}, h('span', {}, 'Parking floor'), floor, floorOther),
        h('label', {className: 'field'}, h('span', {}, 'Slot number'), slot),
        h('button', {type: 'button', className: 'link-button', onclick: () => { if (vehicleRows.children.length > 1) { row.remove(); suggest(); } }}, 'Remove'));
      row._read = () => ({plate: plate.value.trim(), vehicleKind: kind.value === 'other' ? other.value.trim() : kind.value, kindChoice: kind.value, name: model.value.trim(), floor: floor.value === 'Other' ? floorOther.value.trim() : floor.value, parking: slot.value.trim()});
      row._fields = {plate, kind, other, floor, floorOther};
      sync(); vehicleRows.append(row);
    };
    v.vehicles.forEach(addVehicle);
    const days = WEEKDAYS.map(([n, l]) => h('label', {className: 'day'}, h('input', {type: 'checkbox', value: n, checked: v.plan.weekdays.includes(n)}), l));
    // 18 Dec 2026 (Aman): "One-time job" instead of weekdays: washed once, on the date below, billed once.
    const oneTime = h('input', {type: 'checkbox', checked: v.plan.oneTime === true});
    const daysRow = h('div', {className: 'days'}, days, h('label', {className: 'day one-time', title: 'Wash once, on the date chosen below'}, oneTime, 'One-time job'));
    const daysBox = h('fieldset', {className: 'days-box'}, h('legend', {}, 'Wash days'), daysRow);
    const hourSelect = sel => h('select', {}, Array.from({length: 20}, (_, i) => i + 4).map(x => h('option', {value: x, selected: x === sel}, hourLabel(x))));
    const start = hourSelect(v.plan.startHour), end = hourSelect(v.plan.endHour);
    const washKind = h('select', {}, [['wetOutside', 'Wet wash outside'], ['dryOutside', 'Dry wash (dusting)'], ['wetOutsideDryInside', 'Wet outside + dry inside']].map(([k, l]) => h('option', {value: k, selected: k === v.plan.washKind}, l)));
    const price = input(v.monthlyPricePaise ? (v.monthlyPricePaise / 100).toString() : '', {inputmode: 'decimal', placeholder: 'Pick a package or type the price'}), startDate = h('input', {type: 'date', value: v.startDate});
    // Packages: the Pricing page's payroll price for this place, and the app's monthly plans
    // (Basic, Premium, Extra premium; outside, or outside + inside) for the chosen days.
    const picker = h('div', {className: 'package-picker', role: 'radiogroup', 'aria-label': 'Package'});
    let pricing = null, packageId = c?.packageName ? 'saved' : '', packageName = c?.packageName ?? '', typed = !!c;
    const hint = h('small', {className: 'muted'});
    price.addEventListener('input', () => { typed = true; if (packageId && packageId !== 'custom') { hint.textContent = 'Price edited. The package name is kept.'; } });
    const vehiclesNow = () => [...vehicleRows.children].map(r => r._read());
    const weekdaysNow = () => days.map(d => d.firstChild).filter(x => x.checked).map(x => +x.value);
    let oncePricing = null;
    function suggest() {
      const list = vehiclesNow(), frequency = weekdaysNow().length;
      const place = {area: chosen.area, city: chosen.city || society.city || 'Hyderabad', ...(overview.societies.find(x => x.id === chosen.id) ?? {})};
      const options = oneTime.checked ? oneTimeOptions({vehicles: list, pricing: oncePricing, place}) : packageOptions({vehicles: list, frequency, pricing, place});
      if (packageId && packageId !== 'saved' && !options.some(o => o.id === packageId)) { packageId = ''; packageName = ''; }
      picker.replaceChildren(...options.map(o => h('label', {className: 'package' + (o.id === packageId ? ' picked' : '')},
        h('input', {type: 'radio', name: 'package', value: o.id, checked: o.id === packageId}),
        h('strong', {}, o.name), h('small', {}, o.detail), h('b', {}, o.pricePaise === null ? 'Type a price' : rupees(o.pricePaise) + ' / month'))));
      picker.querySelectorAll('input').forEach(r => r.addEventListener('change', () => {
        const o = options.find(x => x.id === r.value); packageId = o.id; packageName = o.id === 'custom' ? '' : o.name;
        if (o.pricePaise !== null) { price.value = String(o.pricePaise / 100); typed = false; }
        else { price.value = ''; price.focus(); }
        if (o.washKind) washKind.value = o.washKind;
        hint.textContent = o.id === 'custom' ? 'Type the monthly price.' : 'You can still change the price.';
        suggest();
      }));
      const current = options.find(o => o.id === packageId);
      if (current && current.pricePaise !== null && !typed) price.value = String(current.pricePaise / 100);
    }
    vehicleRows.addEventListener('change', suggest);
    daysBox.addEventListener('change', suggest);
    call('getAreaPricing', {model: 'payroll'}).then(r => { pricing = r; suggest(); }).catch(() => suggest());
    call('getAreaPricing', {model: 'marketplace'}).then(r => { oncePricing = r; if (oneTime.checked) suggest(); }).catch(() => {});
    const syncOnce = () => {
      const once = oneTime.checked;
      days.forEach(d => { d.firstChild.disabled = once; });
      daysRow.classList.toggle('off', once);
      startLabel.firstChild.textContent = once ? 'Date of the wash' : 'Start date';
      priceLabel.firstChild.textContent = once ? 'Price for this wash (₹, paid in advance)' : 'Monthly price (₹, paid in advance)';
      planHead.textContent = once ? 'One-time job' : 'Monthly plan';
    };
    oneTime.addEventListener('change', () => { syncOnce(); suggest(); });
    const status = h('select', {className: 'status-select'}, [['active', 'Active'], ['paused', 'Paused (travel)'], ['stopped', 'Stopped']].map(([k, l]) => h('option', {value: k, selected: k === v.status}, l)));
    const paintStatus = () => { status.dataset.status = status.value; };
    status.addEventListener('change', paintStatus); paintStatus();
    const f = (label, el, hint2, req) => { const x = field(label, el, hint2); if (req) star(x); return x; };
    const nameField = f('Name', name, null, true), phoneField = f('WhatsApp number', phone, 'Reminders and wash photos go to this number.', true);
    const priceLabel = f('Monthly price (₹, paid in advance)', price, null, true), priceField = h('div', {}, priceLabel, hint);
    const startLabel = f('Start date', startDate, null, true), planHead = h('h3', {}, 'Monthly plan');
    const formStatus = h('p', {role: 'status', 'aria-live': 'polite'});
    const save = h('button', {className: 'primary', type: 'button', onclick: async () => {
      // What is in the box is the society, even if it was typed after a pick (or filled by the browser).
      if (society.value.trim() !== chosen.name) chosen = {id: '', name: society.value.trim(), area: '', city: society.city ?? '', pincode: '', location: null};
      const list = vehiclesNow().filter((x, i) => x.plate || i === 0);
      const checks = [
        {el: name, ok: name.value.trim().length >= 2, message: 'Enter the customer’s name (at least 2 letters).'},
        {el: phone, ok: /^[6-9]\d{9}$/.test(phone.value.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '')), message: 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.'},
        {el: society.input, ok: chosen.name.length >= 2, message: 'Choose or type the society or building.'},
        ...[...vehicleRows.children].flatMap(r => { const x = r._read(); return [
          {el: r._fields.plate, ok: /^[A-Z0-9]{4,15}$/.test(x.plate.toUpperCase().replace(/[\s-]/g, '')), message: 'Enter the vehicle number, like TS09EA4521.'},
          {el: r._fields.other, ok: x.kindChoice !== 'other' || x.vehicleKind.length >= 2, message: 'Type the vehicle type.'}]; }),
        {el: days[0].firstChild, ok: oneTime.checked || weekdaysNow().length > 0, message: 'Choose at least one wash day, or One-time job.'},
        {el: end, ok: +end.value > +start.value, message: 'The end time must be after the start time.'},
        {el: price, ok: Number(price.value) >= 1 && Number(price.value) <= 100000, message: 'Pick a package or type the price.'},
        {el: startDate, ok: /^\d{4}-\d{2}-\d{2}$/.test(startDate.value) && (!oneTime.checked || c || startDate.value >= todayIST()), message: oneTime.checked ? 'Choose today or a later date.' : 'Choose the start date.'},
      ];
      if (!checkForm(wrapBody, checks)) { const n = checks.filter(x => !x.ok).length; formStatus.className = 'error-text'; formStatus.textContent = n === 1 ? 'Fix the field marked in red.' : `Fix the ${n} fields marked in red.`; return; }
      formStatus.className = 'muted'; formStatus.textContent = 'Saving…'; save.disabled = true;
      const data = {...(c ? {id: c.id} : {}), name: name.value.trim(), phone: phone.value, societyId: chosen.id || null, societyName: chosen.name,
        area: chosen.area, city: chosen.city, pincode: /^\d{6}$/.test(chosen.pincode ?? '') ? chosen.pincode : '', ...(chosen.location ? {location: chosen.location} : {}),
        tower: tower.value, flat: flat.value, notes: notes.value, packageName: packageName.slice(0, 80),
        vehicles: list.map(x => ({plate: x.plate.toUpperCase().replace(/[\s-]/g, ''), vehicleKind: x.vehicleKind, name: x.name, floor: x.floor, parking: x.parking})),
        plan: {weekdays: oneTime.checked ? [isoWeekday(startDate.value)] : weekdaysNow(), startHour: +start.value, endHour: +end.value, washKind: washKind.value, oneTime: oneTime.checked},
        monthlyPricePaise: Math.round(Number(price.value) * 100), startDate: startDate.value, status: status.value,
        ...(slot && startDate.value === slot.day ? {placeOn: {captainId: slot.captainId, minute: slot.minute}} : {})};
      let saved;
      try {
        saved = await call('savePayrollCustomer', data);
      } catch (e) {
        save.disabled = false; formStatus.className = 'error-text'; formStatus.textContent = e.message || 'Not saved. Try again.';
        markServerError(wrapBody, e.message, {'the name': name, 'phone|mobile': phone, 'society': society.input, 'number plate|vehicle': vehicleRows.firstChild?._fields.plate, 'price': price, 'start date': startDate, 'wash days': days[0].firstChild, 'time window': end});
        return;
      }
      closeModal();
      if (slot && data.placeOn && saved?.placeProblems?.length) message(`Customer added, but not placed on ${slot.captainName}: ${saved.placeProblems[0]} It is in Customers to wash.`, true);
      else if (slot && data.placeOn) message(`Order added on ${slot.captainName}'s calendar at ${minuteLabel(slot.minute)}.`);
      else message(c ? 'Customer updated.' : oneTime.checked ? 'One-time job added. It appears in the planner on its date.' : 'Customer added. Their jobs appear in the planner on their wash days.');
      slot?.done?.();
      if (tab === 'customers' && !root.hidden && document.getElementById('payroll-body')) customers(document.getElementById('payroll-body'));
      onCustomerSaved?.();
    }}, c ? 'Save changes' : 'Add customer');
    wrapBody.append(
      h('div', {className: 'facts'}, nameField, phoneField),
      h('h3', {}, 'Where is the vehicle?'),
      h('div', {className: 'facts'}, society.el, f('Tower or building', tower), f('Flat', flat)),
      h('h3', {}, 'Vehicles'), vehicleRows, h('button', {type: 'button', onclick: () => { addVehicle(); suggest(); }}, '+ Add another vehicle'),
      planHead, daysBox,
      h('div', {className: 'facts'}, f('From', start), f('To', end, 'The Captain should finish in this window. It still counts if done the same day.'), f('Wash', washKind)),
      h('h3', {}, 'Package', h('span', {className: 'req', 'aria-hidden': 'true'}, ' *')), picker,
      h('div', {className: 'facts'}, priceField, startLabel, f('Status', status)),
      f('Notes for the Captain (gate pass, key, cover)', notes),
      h('p', {className: 'muted small'}, h('span', {className: 'req'}, '*'), ' Required'),
      h('div', {className: 'actions'}, save, h('button', {type: 'button', onclick: closeModal}, 'Cancel')), formStatus);
    openModal({title: c ? 'Edit customer' : slot ? `New order · ${shortDay(slot.day)}, ${minuteLabel(slot.minute)}` : 'Add customer',
      sub: slot ? `Add the customer. The order goes on ${slot.captainName}'s calendar at ${minuteLabel(slot.minute)}.` : 'Payroll: an offline customer whose washes are planned for your salaried Captains.', body: wrapBody, wide: true});
    syncOnce();
    suggest();
  }

  // ----- payments due -----
  let paymentsMonth = monthIST();
  async function payments(body) {
    const month = h('input', {type: 'month', value: paymentsMonth, onchange: () => { paymentsMonth = month.value; payments(body); }});
    put(body, h('div', {className: 'tools'}, field('Month', month)), h('p', {className: 'muted'}, 'Loading…'));
    let data;
    try { data = await call('listPayrollBills', {month: paymentsMonth}); }
    catch (e) { body.lastChild.textContent = e.message; return; }
    if (data.upiId) body.lastChild.remove();
    else body.lastChild.replaceWith(h('p', {className: 'notice'}, 'Add the company UPI ID in Settings and Captains before sending reminders.'));
    const due = data.bills.filter(b => b.status !== 'paid');
    const total = due.reduce((n, b) => n + b.amountPaise - b.paidPaise + b.earlierDuePaise, 0);
    body.append(h('p', {}, h('strong', {}, `${due.length} of ${data.bills.length} customers still to pay · ${rupees(total)} due`), h('br'),
      h('small', {className: 'muted'}, 'WhatsApp opens on this computer or phone with the message ready. Press Send in WhatsApp, then come back.')),
    h('table', {className: 'grid'}, h('thead', {}, h('tr', {}, ['Customer', 'This month', 'Paid', 'Earlier due', 'Status', 'Last reminder', ''].map(x => h('th', {}, x)))),
      h('tbody', {}, data.bills.map(b => {
        const owed = b.amountPaise - b.paidPaise + b.earlierDuePaise;
        const text = reminderText(data.reminderTemplate, {name: b.name, month: data.month, amountPaise: owed, upiId: data.upiId, link: upiLink({upiId: data.upiId, payeeName: data.payeeName, amountPaise: owed, month: data.month})});
        const remind = h('a', {className: 'button', href: whatsappURL(b.phone, text), target: '_blank', rel: 'noopener', onclick: () => { call('markPayrollReminder', {billId: b.id}).catch(() => {}); }}, 'WhatsApp');
        const pay = h('button', {onclick: () => payForm(body, b)}, 'Mark paid');
        return h('tr', {className: b.status},
          h('td', {}, b.name, h('br'), h('small', {}, b.flat || b.societyName)),
          h('td', {}, rupees(b.amountPaise)), h('td', {}, rupees(b.paidPaise)), h('td', {}, b.earlierDuePaise ? rupees(b.earlierDuePaise) : '—'),
          h('td', {}, h('span', {className: 'status ' + b.status}, {due: 'Due', partial: 'Part paid', paid: 'Paid'}[b.status])),
          h('td', {}, b.lastRemindedAt ? new Intl.DateTimeFormat('en-IN', {dateStyle: 'medium', timeZone: 'Asia/Kolkata'}).format(b.lastRemindedAt) : '—'),
          h('td', {}, b.status === 'paid' ? null : h('div', {className: 'row-actions'}, remind, pay)));
      }))));
  }
  function payForm(body, b) {
    const amount = h('input', {type: 'text', inputmode: 'decimal', value: ((b.amountPaise - b.paidPaise) / 100).toString()});
    const paidOn = h('input', {type: 'date', value: todayIST()}), ref = h('input', {type: 'text', maxlength: 40, placeholder: 'UPI reference (UTR), optional'});
    const dialog = h('div', {className: 'form'}, h('h3', {}, `Payment from ${b.name}`), h('div', {className: 'facts'}, field('Amount received (₹)', amount), field('Date', paidOn), field('UPI reference', ref)),
      h('div', {className: 'actions'}, h('button', {className: 'approve', onclick: async () => {
        await run(() => call('recordPayrollPayment', {billId: b.id, amountPaise: Math.round(Number(amount.value) * 100), paidOn: paidOn.value, upiRef: ref.value.trim()}), 'Payment recorded.');
        payments(body);
      }}, 'Record payment'), h('button', {onclick: () => payments(body)}, 'Cancel')));
    put(body, dialog);
  }

  // ----- alerts -----
  async function alerts(body) {
    put(body, h('p', {className: 'muted'}, 'Loading…'));
    let list;
    try { list = (await call('listPayrollAlerts', {})).alerts; }
    catch (e) { body.firstChild.textContent = e.message; return; }
    put(body, h('p', {className: 'muted'}, 'Late jobs, jobs a Captain could not do, reassignments and jobs moved to the next day. Copies go to the alert email and WhatsApp numbers in Settings.'),
      list.length ? h('div', {}, list.map(a => h('div', {className: 'alert ' + a.kind + (a.read ? ' read' : '')},
        h('strong', {}, {late: 'Running late', cantDo: 'Captain can\'t do it', reassigned: 'Reassigned', movedNextDay: 'Moved to next day'}[a.kind] ?? 'Alert'),
        h('p', {}, a.message), h('small', {}, new Intl.DateTimeFormat('en-IN', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata'}).format(a.createdAt) + ' IST'),
        a.read ? null : h('button', {onclick: async () => { await run(() => call('markPayrollAlertRead', {alertId: a.id})); alerts(body); }}, 'Mark as seen'))))
        : h('p', {className: 'empty'}, 'No alerts.'));
  }
  async function refreshAlertCount() {
    const badge = document.getElementById('alert-count'); if (!badge) return;
    try { const n = (await call('listPayrollAlerts', {unreadOnly: true})).alerts.length; badge.textContent = String(n); badge.hidden = !n; }
    catch { /* the count is a hint only */ }
  }

  // ----- settings and Captains -----
  function settings(body) {
    const s = overview.settings;
    const upi = h('input', {type: 'text', value: s.upiId, placeholder: 'company@bank'}), payee = h('input', {type: 'text', value: s.payeeName});
    const billingDay = h('input', {type: 'number', min: 1, max: 28, value: s.billingDay}), workday = h('select', {}, Array.from({length: 13}, (_, i) => i + 12).map(x => h('option', {value: x, selected: x === s.workdayEndHour}, x === 24 ? 'Midnight' : hourLabel(x))));
    const template = h('textarea', {maxlength: 600}, s.reminderTemplate);
    const emails = h('input', {type: 'text', value: s.alertEmails.join(', '), placeholder: 'you@example.com'}), whatsapp = h('input', {type: 'text', value: s.alertWhatsApp.map(p => p.replace(/^\+91/, '')).join(', '), placeholder: '10-digit numbers'});
    const save = h('button', {className: 'primary', onclick: async () => {
      await run(() => call('savePayrollSettings', {upiId: upi.value.trim(), payeeName: payee.value.trim(), billingDay: +billingDay.value, workdayEndHour: +workday.value, reminderTemplate: template.value,
        alertEmails: emails.value.split(',').map(x => x.trim()).filter(Boolean), alertWhatsApp: whatsapp.value.split(',').map(x => x.trim()).filter(Boolean)}), 'Settings saved.');
      await show();
    }}, 'Save settings');
    put(body, h('div', {className: 'form'}, h('h3', {}, 'Payments and alerts'),
      h('div', {className: 'facts'}, field('Company UPI ID', upi), field('Payee name', payee), field('Billing day of the month', billingDay), field('Workday ends at', workday, 'A job not finished by then moves to the next day.'),
        field('Alert emails', emails, 'Comma separated.'), field('Alert WhatsApp numbers', whatsapp, 'Comma separated. Sent once a WhatsApp Business sender is connected.')),
      field('Reminder message', template, 'Use {name}, {month}, {amount}, {upi} and {link}.'), h('div', {className: 'actions'}, save)),
    h('div', {className: 'section'}, h('h3', {}, 'Captains'), h('p', {className: 'muted'}, 'A payroll Captain sees planned jobs only, with no job offers, no per-job earnings and no penalties, and sends the customer the before and after photo on WhatsApp. The app changes as soon as you switch.'),
      overview.captains.length ? h('table', {className: 'grid'}, h('tbody', {}, overview.captains.map(c => h('tr', {},
        h('td', {}, c.name), h('td', {}, h('span', {className: 'status ' + c.employment}, c.employment === 'payroll' ? 'Payroll' : 'Marketplace')),
        h('td', {}, h('button', {onclick: async () => {
          const to = c.employment === 'payroll' ? 'marketplace' : 'payroll';
          await run(() => call('setCaptainEmployment', {captainId: c.id, employment: to}), `${c.name} is now ${to === 'payroll' ? 'a payroll' : 'a marketplace'} Captain.`);
          await show();
        }}, c.employment === 'payroll' ? 'Make marketplace' : 'Make payroll'))))))
        : h('p', {className: 'empty'}, 'No approved Captains yet. Approve one in Captain reviews first.')));
  }

  // 14 Dec 2026 (Aman): Add customer from Home or the Customers page, in Payroll mode, opens the
  // form as a pop-up right there (it used to jump to Payroll & planner).
  async function addCustomer() {
    if (!overview) { try { overview = await call('getPayrollOverview'); } catch (e) { message(e.message || 'Payroll details could not be loaded.', true); return; } }
    customerForm(null);
  }

  return {show, hide, addCustomer};
}
