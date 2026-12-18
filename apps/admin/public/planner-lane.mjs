// 15 Dec 2026 (Aman): the Day planner's Captain calendar, rebuilt on a real timeline.
// Modelled on the reference planner Aman shared (GPT's washkrew-admin js/planner-board.js) and
// improved where it fell short:
//   - jobs sit at their exact time and length; overlapping jobs share the row side by side
//   - every job on a calendar can be dragged again (to another time, Captain, or back to the list)
//   - while a job is dragged over a calendar, a time marker follows the pointer and says exactly
//     where it will land; resting ~1 s splits ONLY the hour under the pointer into 15-minute slots
//     (the reference stretches the whole day to ~4x, pushing evening hours far out of reach); the
//     split follows the pointer to the next hour, and everything goes back to hours on leave/drop
//   - dragging near the top or bottom edge scrolls the calendar, faster closer to the edge
//   - the customer's asked-for window is shaded during a drag; if it is off screen, a chip at the
//     edge says so, scrolls to it when the job is held on it, and takes a drop at the window start
//   - each calendar keeps its place across refreshes
// Pure helpers are exported for tests.

export const BASE_MINUTE = 5 * 60;
export const HOUR_PX = 80;          // hourly view: 80 px per hour
export const ZOOM_HOUR_PX = 240;    // 15-minute view: 60 px per 15 minutes
export const DWELL_MS = 900;        // rest this long to open 15-minute slots
export const LEAVE_MS = 200;        // leaving for this long closes them
export const JOB_MINUTES = 20;      // a wash on the calendar (Smart plan and "next free time" use 20)

const label = m => `${(Math.floor(m / 60) % 12) || 12}:${String(m % 60).padStart(2, '0')} ${Math.floor(m / 60) % 24 < 12 ? 'AM' : 'PM'}`;
export const minuteLabel = label;
const frame = f => (globalThis.requestAnimationFrame ? globalThis.requestAnimationFrame(f) : setTimeout(() => f(performance.now()), 16));

/** The minute a pointer at `offsetPx` from the top of the timeline means, snapped down. */
export function snapMinute(offsetPx, pxPerMinute, step, endMinute) {
  const raw = BASE_MINUTE + offsetPx / pxPerMinute;
  const clamped = Math.max(BASE_MINUTE, Math.min(endMinute - step, raw));
  return Math.floor(clamped / step) * step;
}

/** Side-by-side columns for jobs that overlap on screen. Returns [{job, start, column, columns, overlaps}]. */
export function layoutJobs(items, minutes = JOB_MINUTES, minVisual = 34) {
  const sorted = [...items].sort((a, b) => a.start - b.start);
  const out = [];
  let group = [], groupEnd = -1;
  const flush = () => {
    const cols = [];
    for (const it of group) {
      let c = cols.findIndex(end => end <= it.start);
      if (c < 0) { c = cols.length; cols.push(0); }
      cols[c] = it.start + Math.max(minutes, minVisual);
      it.column = c;
    }
    for (const it of group) it.columns = cols.length;
    out.push(...group); group = []; groupEnd = -1;
  };
  for (const it of sorted) {
    if (group.length && it.start >= groupEnd) flush();
    group.push({...it});
    groupEnd = Math.max(groupEnd, it.start + Math.max(minutes, minVisual));
  }
  if (group.length) flush();
  for (const it of out) it.overlaps = out.filter(o => o !== it && o.start < it.start + minutes && it.start < o.start + minutes).length;
  return out;
}

/** Where minute m sits (px from the timeline top). zoom: null, 'all', or [from, to) minutes; k: 0..1 of the zoom. */
export function yOf(m, zoom, k = 1) {
  const base = (m - BASE_MINUTE) * HOUR_PX / 60, extra = (ZOOM_HOUR_PX - HOUR_PX) / 60 * k;
  if (!zoom) return base;
  if (zoom === 'all') return base + (m - BASE_MINUTE) * extra;
  const [a, b] = zoom;
  return base + Math.max(0, Math.min(m, b) - a) * extra;
}
/** The minute at y px (inverse of yOf). */
export function minuteAt(y, zoom, k = 1) {
  const slow = HOUR_PX / 60, fast = slow + (ZOOM_HOUR_PX - HOUR_PX) / 60 * k;
  if (!zoom) return BASE_MINUTE + y / slow;
  if (zoom === 'all') return BASE_MINUTE + y / fast;
  const [a, b] = zoom, ya = yOf(a, zoom, k), yb = yOf(b, zoom, k);
  if (y < ya) return BASE_MINUTE + y / slow;
  if (y < yb) return a + (y - ya) / fast;
  return b + (y - yb) / slow;
}
/** The drop minute at y: 15-minute steps inside the open zoom, whole hours elsewhere. Returns {minute, exact}. */
export function snapAt(y, zoom, endMinute) {
  const raw = minuteAt(y, zoom);
  const exact = zoom === 'all' || (Array.isArray(zoom) && raw >= zoom[0] && raw < zoom[1]);
  const step = exact ? 15 : 60;
  const m = Math.max(BASE_MINUTE, Math.min(endMinute - step, raw));
  return {minute: Math.floor(m / step) * step, exact};
}

/**
 * One Captain's calendar. Returns {scroller, collapse, restore, setZoom}.
 *  h: element helper; jobs: [{job, start}] already planned for this Captain
 *  canDrop: false for a Captain on leave or paused (shown, but drops are refused)
 *  fixedZoom: the "15-minute view" button is on (the whole day in 15-minute slots)
 *  renderCard(job, item): the card element (the lane positions it)
 *  previewMinute(hourStart): in the hourly part, the time a drop in that hour gets
 *  onDrop(ids, minute, exact): a drop; exact is true for a 15-minute slot
 *  want(): the dragged job's customer window {start, end} in minutes, or null
 *  scroll: {get(), set(minuteAtTop)} remembers where this calendar was scrolled
 *  onSlotClick(minute): a click on an empty time (15-minute steps); 18 Dec 2026, Aman: new order there
 */
export function createLane({h, col, jobs, endMinute, canDrop, fixedZoom, renderCard, previewMinute, onDrop, onZoomChange, scroll, ids, want = () => null, onSlotClick = null}) {
  const timeline = h('div', {className: 'timeline', style: `--minutes:${endMinute - BASE_MINUTE}`});
  const scroller = h('div', {className: 'timeline-scroll'}, timeline);
  const chipUp = h('div', {className: 'want-chip up', hidden: true}, h('span', {}));
  const chipDown = h('div', {className: 'want-chip down', hidden: true}, h('span', {}));
  const wrap = h('div', {className: 'timeline-wrap'}, scroller, chipUp, chipDown);
  const lines = [];
  for (let m = BASE_MINUTE; m < endMinute; m += 15) {
    const hour = m % 60 === 0;
    const el = h('div', {className: hour ? 'hour-line' : 'quarter-line', dataset: {minute: String(m)}},
      h('small', {}, hour ? label(m).replace(':00', '') : `:${String(m % 60).padStart(2, '0')}`));
    lines.push([m, el]); timeline.append(el);
  }
  const band = h('div', {className: 'want-band', hidden: true}, h('small', {}));
  timeline.prepend(band);
  const cards = [];
  for (const it of layoutJobs(jobs)) {
    const card = renderCard(it.job, it);
    card.classList.add('cal-job');
    if (it.overlaps) card.classList.add('has-overlap');
    card.style.setProperty('--col', String(it.column)); card.style.setProperty('--cols', String(it.columns));
    cards.push([it.start, card]); timeline.append(card);
  }
  const ghost = h('div', {className: 'drop-ghost', hidden: true}, h('span', {}));
  timeline.append(ghost);

  // zoom: 'all' (button), [from, to) (the hour under a resting pointer), or null (hours).
  let zoom = fixedZoom ? 'all' : null, k = 1, ghostAt = null, wanted = null, animId = 0;
  const zoomed = () => !!zoom;
  const px = n => `${Math.round(n * 100) / 100}px`;
  function layout() {
    const y = m => yOf(m, zoom, k);
    timeline.style.height = px(y(endMinute));
    for (const [m, el] of lines) {
      el.style.top = px(y(m));
      if (el.className.startsWith('quarter')) el.classList.toggle('open', zoom === 'all' || (Array.isArray(zoom) && m > zoom[0] && m < zoom[1]));
    }
    for (const [m, el] of cards) { el.style.top = px(y(m) + 1); el.style.height = px(Math.max(42, y(m + JOB_MINUTES) - y(m) - 2)); }
    if (ghostAt != null) { ghost.style.top = px(y(ghostAt)); ghost.style.height = px(Math.max(28, y(ghostAt + 15) - y(ghostAt))); }
    if (wanted) { band.style.top = px(y(wanted.start)); band.style.height = px(Math.max(8, y(wanted.end) - y(wanted.start))); }
  }
  const topOf = () => timeline.getBoundingClientRect().top;
  // The part of the calendar inside the window.
  const onScreen = () => {
    const b = scroller.getBoundingClientRect(), top = Math.max(b.top, 0), bottom = Math.min(b.bottom, globalThis.innerHeight || b.bottom);
    return {top, bottom, height: bottom - top, clipped: top > b.top || bottom < b.bottom, below: Math.max(0, b.bottom - bottom), above: top - b.top};
  };
  // Change the zoom while keeping the minute at screen height pointerY where it is, animated.
  function setZoom(next, pointerY) {
    if (fixedZoom) return;
    const same = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a[0] === b[0]);
    if (same(zoom, next)) return;
    const box = scroller.getBoundingClientRect();
    const anchorY = (pointerY ?? box.top + box.height / 2) - box.top;
    const minute = minuteAt(scroller.scrollTop + anchorY, zoom, k);
    const fromZoom = zoom, fromK = k, my = ++animId;
    zoom = next; col.classList.toggle('hover-zoom', !!next); onZoomChange?.(!!next);
    const ms = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 0 : 200, start = performance.now();
    const step = () => {
      const t = ms ? Math.min(1, (performance.now() - start) / ms) : 1, e = 1 - Math.pow(1 - t, 3);
      // Opening grows the new hour from 0; closing shrinks the old one to 0; moving swaps at once.
      if (next && !fromZoom) k = e; else if (!next && fromZoom) { zoom = t < 1 ? fromZoom : null; k = fromK * (1 - e); } else k = 1;
      layout();
      // While the edge auto-scroll runs, it owns the scroll position.
      if (my === animId && !scrolling) scroller.scrollTop = Math.max(0, yOf(minute, zoom, k) - anchorY);
      if (t < 1) frame(step); else { zoom = next; k = 1; layout(); }
    };
    step();
  }
  const hourZoom = m => { const a = Math.floor(m / 60) * 60; return [a, Math.min(a + 60, endMinute)]; };

  let dwell = null, leaving = null, anchor = null, scrolling = null, edgeSpeed = 0;
  const stopScroll = () => { clearInterval(scrolling); scrolling = null; edgeSpeed = 0; };
  const clearTimers = () => { clearTimeout(dwell); clearTimeout(leaving); dwell = leaving = null; anchor = null; stopScroll(); };
  const hideWant = () => { wanted = null; band.hidden = chipUp.hidden = chipDown.hidden = true; };
  const collapse = y => { clearTimers(); ghost.hidden = true; ghostAt = null; hideWant(); if (!fixedZoom) setZoom(null, y); };
  // Edge auto-scroll keeps going while the pointer stays at the edge (dragover pauses when still).
  const startScroll = speed => { animId++; edgeSpeed = speed; if (!scrolling) scrolling = setInterval(() => { scroller.scrollTop += edgeSpeed; refreshWant(); if (lastY != null && !ghost.hidden) show({clientY: lastY}); }, 16); };
  let lastY = null; // the pointer during edge auto-scroll, so the "Drop at" marker keeps up with the scroll
  function refreshWant() {
    if (!wanted) return;
    const top = scroller.scrollTop, bottom = top + scroller.clientHeight;
    const y0 = yOf(wanted.start, zoom, k), y1 = yOf(wanted.end, zoom, k);
    const text = `Customer asked ${label(wanted.start)} – ${label(wanted.end)}`;
    band.hidden = false; band.firstChild.textContent = text;
    chipUp.hidden = !(scroller.clientHeight && y1 <= top);
    chipDown.hidden = !(scroller.clientHeight && y0 >= bottom);
    const seen = onScreen(); chipUp.style.marginTop = px(seen.above); chipDown.style.marginBottom = px(seen.below);
    chipUp.firstChild.textContent = '▲ ' + text; chipDown.firstChild.textContent = '▼ ' + text;
  }
  const show = (e, at) => {
    const z = at ?? snapAt(e.clientY - topOf(), zoom, endMinute);
    const m = z.exact ? z.minute : previewMinute(z.minute);
    ghostAt = m; ghost.hidden = false;
    ghost.firstChild.textContent = canDrop ? `Drop at ${label(m)}` : 'Captain is not available';
    ghost.classList.toggle('refused', !canDrop);
    layout();
  };
  const startWant = () => { if (!wanted) { const w = want(); if (w && w.end > w.start) { wanted = w; layout(); } } refreshWant(); };
  // A drop target must accept dragenter too, or Chromium stops sending dragover to it.
  for (const el of [timeline, chipUp, chipDown]) el.addEventListener('dragenter', e => { e.preventDefault(); clearTimeout(leaving); leaving = null; });
  timeline.addEventListener('dragover', e => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = canDrop ? 'move' : 'none';
    clearTimeout(leaving); leaving = null;
    startWant();
    // Near the top or bottom edge the calendar scrolls by itself, faster closer to the edge.
    // The split hour closes so the hours fly past at the normal scale.
    // On a laptop the calendar can run past the window, so the edge is the part that is on screen,
    // and reaching it slides the whole calendar into view.
    const box = onScreen(), EDGE = 48;
    const into = box.height > 2 * EDGE ? (e.clientY < box.top + EDGE ? -(box.top + EDGE - e.clientY) : e.clientY > box.bottom - EDGE ? e.clientY - (box.bottom - EDGE) : 0) : 0;
    if (into) {
      if (box.clipped) wrap.scrollIntoView?.({block: 'nearest'});
      clearTimeout(dwell); dwell = null; anchor = null;
      if (Array.isArray(zoom)) setZoom(null, e.clientY);
      startScroll(Math.sign(into) * Math.round(4 + 26 * Math.min(1, Math.abs(into) / EDGE)));
      lastY = e.clientY; show(e); return;
    }
    stopScroll();
    const at = snapAt(e.clientY - topOf(), zoom, endMinute);
    // The open hour follows the pointer into the next hour (a few minutes past the edge, to avoid flicker).
    if (Array.isArray(zoom)) {
      const raw = minuteAt(e.clientY - topOf(), zoom, k);
      if (raw < zoom[0] - 5 || raw >= zoom[1] + 5) setZoom(hourZoom(raw), e.clientY);
    }
    show(e, Array.isArray(zoom) ? snapAt(e.clientY - topOf(), zoom, endMinute) : at);
    if (!canDrop || zoom) return;
    // Rest ~1 s in one place (moving more than 8 px restarts the wait) to split that hour into 15 minutes.
    const moved = !anchor || Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) > 8;
    if (moved) {
      anchor = {x: e.clientX, y: e.clientY};
      clearTimeout(dwell);
      dwell = setTimeout(() => { dwell = null; if (!anchor) return; setZoom(hourZoom(minuteAt(anchor.y - topOf(), zoom, k)), anchor.y); show({clientY: anchor.y}); }, DWELL_MS);
    }
  });
  timeline.addEventListener('dragleave', e => {
    if (e.relatedTarget && wrap.contains(e.relatedTarget)) return;
    clearTimeout(leaving);
    leaving = setTimeout(() => collapse(e.clientY), LEAVE_MS);
  });
  timeline.addEventListener('drop', e => {
    e.preventDefault();
    const at = snapAt(e.clientY - topOf(), zoom, endMinute);
    collapse(e.clientY);
    if (!canDrop) return;
    onDrop(ids(e), at.minute, at.exact);
  });
  // The off-screen window chips: holding a job on one scrolls there; dropping on it plans the window start.
  for (const [chip, dir] of [[chipUp, -1], [chipDown, 1]]) {
    chip.addEventListener('dragover', e => {
      e.preventDefault(); clearTimeout(leaving); leaving = null; clearTimeout(dwell); dwell = null;
      if (e.dataTransfer) e.dataTransfer.dropEffect = canDrop ? 'move' : 'none';
      if (wanted) {
        const target = yOf(wanted.start, zoom, k) - 40, gap = target - scroller.scrollTop;
        if ((dir > 0 && gap > 0) || (dir < 0 && gap < 0)) startScroll(dir * Math.min(40, Math.max(12, Math.abs(gap) / 8))); else stopScroll();
      }
    });
    chip.addEventListener('dragleave', e => { if (e.relatedTarget && chip.contains(e.relatedTarget)) return; stopScroll(); if (e.relatedTarget && wrap.contains(e.relatedTarget)) return; clearTimeout(leaving); leaving = setTimeout(() => collapse(e.clientY), LEAVE_MS); });
    chip.addEventListener('drop', e => {
      e.preventDefault();
      const w = wanted; collapse(e.clientY);
      if (!canDrop || !w) return;
      onDrop(ids(e), w.start, true);
    });
  }
  // 18 Dec 2026 (Aman): pointing at an empty time shows "+ New order 7:15 AM"; a click opens the form there.
  if (onSlotClick && canDrop) {
    const hover = h('div', {className: 'slot-hover', hidden: true, 'aria-hidden': 'true'}, h('span', {}));
    timeline.append(hover);
    const slotAt = e => { const raw = minuteAt(e.clientY - topOf(), zoom, k); return Math.max(BASE_MINUTE, Math.min(endMinute - 15, Math.floor(raw / 15) * 15)); };
    const onEmpty = e => !e.target.closest?.('.cal-job, .drop-ghost, .want-band');
    timeline.addEventListener('mousemove', e => {
      if (!ghost.hidden || !onEmpty(e)) { hover.hidden = true; return; }
      const m = slotAt(e);
      hover.hidden = false; hover.firstChild.textContent = `+ New order ${label(m)}`;
      hover.style.top = px(yOf(m, zoom, k)); hover.style.height = px(Math.max(18, yOf(m + 15, zoom, k) - yOf(m, zoom, k)));
    });
    timeline.addEventListener('mouseleave', () => { hover.hidden = true; });
    timeline.addEventListener('click', e => { if (!onEmpty(e)) return; hover.hidden = true; onSlotClick(slotAt(e)); });
    timeline.classList.add('clickable');
  }
  scroller.addEventListener('scroll', () => { scroll.set(Math.round(minuteAt(scroller.scrollTop, zoom, k))); refreshWant(); }, {passive: true});
  const restore = () => { scroller.scrollTop = Math.max(0, yOf(scroll.get(), zoom, k)); };
  if (fixedZoom) col.classList.add('zoom');
  layout();
  return {scroller: wrap, collapse, restore, setZoom: (on, y) => setZoom(on ? (fixedZoom ? 'all' : hourZoom(minuteAt((y ?? 0) - topOf() + 0, zoom, k))) : null, y)};
}
