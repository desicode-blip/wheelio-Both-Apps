// 15 Dec 2026 (Aman): the Day planner's Captain calendar, rebuilt on a real timeline.
// Modelled on the reference planner Aman shared (GPT's washkrew-admin js/planner-board.js) and
// improved where it fell short:
//   - jobs sit at their exact time and length; overlapping jobs share the row side by side
//   - every job on a calendar can be dragged again (to another time, Captain, or back to the list)
//   - while a job is dragged over a calendar, a time marker follows the pointer and says exactly
//     where it will land; resting ~1 s opens 15-minute slots (the hour under the pointer stays put,
//     with a short animation), and the calendar goes back to hours when the job leaves or drops
//   - each calendar scrolls by itself and keeps its place across refreshes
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

/**
 * One Captain's calendar. Returns {scroller, collapse, restore}.
 *  h: element helper; jobs: [{job, start}] already planned for this Captain
 *  canDrop: false for a Captain on leave or paused (shown, but drops are refused)
 *  fixedZoom: the "15-minute view" button is on
 *  renderCard(job, item): the card element (the lane positions it)
 *  previewMinute(hourStart): in the hourly view, the time a drop in that hour gets
 *  onDrop(ids, minute, exact): a drop; exact is true for a 15-minute slot
 *  onDragState(bool): drag started or ended over this lane
 *  scroll: {get(), set(minuteAtTop)} remembers where this calendar was scrolled
 */
export function createLane({h, col, jobs, endMinute, canDrop, fixedZoom, renderCard, previewMinute, onDrop, onZoomChange, scroll, ids}) {
  const minutes = endMinute - BASE_MINUTE;
  const timeline = h('div', {className: 'timeline', style: `--minutes:${minutes}`});
  const scroller = h('div', {className: 'timeline-scroll'}, timeline);
  // Hour and quarter lines.
  for (let m = BASE_MINUTE; m < endMinute; m += 15) {
    const hour = m % 60 === 0;
    timeline.append(h('div', {className: hour ? 'hour-line' : 'quarter-line', style: `--at:${m - BASE_MINUTE}`, dataset: {minute: String(m)}},
      h('small', {}, hour ? label(m).replace(':00', '') : `:${String(m % 60).padStart(2, '0')}`)));
  }
  // Jobs at their time.
  for (const it of layoutJobs(jobs)) {
    const card = renderCard(it.job, it);
    card.classList.add('cal-job');
    if (it.overlaps) card.classList.add('has-overlap');
    card.style.cssText += `--at:${it.start - BASE_MINUTE};--len:${JOB_MINUTES};--col:${it.column};--cols:${it.columns}`;
    timeline.append(card);
  }
  const ghost = h('div', {className: 'drop-ghost', hidden: true}, h('span', {}));
  timeline.append(ghost);

  const zoomed = () => fixedZoom || col.classList.contains('hover-zoom');
  const pxPerMinute = () => (zoomed() ? ZOOM_HOUR_PX : HOUR_PX) / 60;
  const topOf = () => timeline.getBoundingClientRect().top;
  // Change the zoom while keeping the minute at screen height y under the pointer, through the
  // whole animation (the timeline's scale changes smoothly, so the scroll follows it each frame).
  function setZoom(on, y) {
    if (col.classList.contains('hover-zoom') === on) return;
    const box = scroller.getBoundingClientRect();
    const anchorY = (y ?? box.top + box.height / 2) - box.top;
    const before = pxPerMinute();
    const minuteAt = (scroller.scrollTop + anchorY) / before;
    col.classList.toggle('hover-zoom', on);
    onZoomChange?.(on);
    const start = performance.now(), from = before, to = pxPerMinute(), ms = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 0 : 220;
    const step = now => {
      const t = ms ? Math.min(1, (now - start) / ms) : 1, ease = 1 - Math.pow(1 - t, 3);
      const scale = from + (to - from) * ease;
      timeline.style.setProperty('--mh', `${scale}px`);
      scroller.scrollTop = Math.max(0, minuteAt * scale - anchorY);
      if (t < 1) frame(step); else timeline.style.removeProperty('--mh');
    };
    step(start);
  }

  let dwell = null, leaving = null, anchor = null;
  const clearTimers = () => { clearTimeout(dwell); clearTimeout(leaving); dwell = leaving = null; anchor = null; };
  const collapse = y => { clearTimers(); ghost.hidden = true; if (!fixedZoom) setZoom(false, y); };
  const show = e => {
    const offset = e.clientY - topOf();
    const z = zoomed(), step = z ? 15 : 60;
    let m = snapMinute(offset, pxPerMinute(), step, endMinute);
    if (!z) m = previewMinute(m);
    ghost.hidden = false;
    ghost.style.setProperty('--at', String(m - BASE_MINUTE));
    ghost.firstChild.textContent = canDrop ? `Drop at ${label(m)}` : 'Captain is not available';
    ghost.classList.toggle('refused', !canDrop);
    return m;
  };
  timeline.addEventListener('dragover', e => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = canDrop ? 'move' : 'none';
    clearTimeout(leaving); leaving = null;
    // Near the top or bottom edge the calendar scrolls by itself, so any hour can be reached
    // in one drag (the reference planner cannot do this). No zoom starts while it scrolls.
    const box = scroller.getBoundingClientRect(), EDGE = 36;
    const edge = box.height > 2 * EDGE ? (e.clientY < box.top + EDGE ? -1 : e.clientY > box.bottom - EDGE ? 1 : 0) : 0;
    if (edge) { scroller.scrollTop += edge * (zoomed() ? 24 : 12); clearTimeout(dwell); dwell = null; anchor = null; }
    show(e);
    if (edge || !canDrop || zoomed()) return;
    // Rest ~1 s in one place (moving more than 8 px restarts the wait) to open 15-minute slots.
    const moved = !anchor || Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) > 8;
    if (moved) {
      anchor = {x: e.clientX, y: e.clientY};
      clearTimeout(dwell);
      dwell = setTimeout(() => { dwell = null; setZoom(true, anchor?.y); }, DWELL_MS);
    }
  });
  timeline.addEventListener('dragleave', e => {
    if (e.relatedTarget && timeline.contains(e.relatedTarget)) return;
    clearTimeout(leaving);
    leaving = setTimeout(() => collapse(e.clientY), LEAVE_MS);
  });
  timeline.addEventListener('drop', e => {
    e.preventDefault();
    const z = zoomed(), m = snapMinute(e.clientY - topOf(), pxPerMinute(), z ? 15 : 60, endMinute);
    collapse(e.clientY);
    if (!canDrop) return;
    onDrop(ids(e), m, z);
  });
  scroller.addEventListener('scroll', () => scroll.set(Math.round(BASE_MINUTE + scroller.scrollTop / pxPerMinute())), {passive: true});
  const restore = () => { scroller.scrollTop = Math.max(0, (scroll.get() - BASE_MINUTE) * pxPerMinute()); };
  return {scroller, collapse, restore, setZoom};
}
