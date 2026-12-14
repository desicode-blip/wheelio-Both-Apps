// 14 Dec 2026 (Aman): "whenever we are using an entry field for asking for location, the same
// level of UX and UI ... first three words are typed and then we show the Google suggestions.
// Should be used everywhere."
// One location field for the whole admin. After 3 characters it shows matching WashKrew
// societies first, then Google suggestions from the same server search the Customer app uses
// (searchPlaceSuggestions / selectPlaceSuggestion). Keyboard: up/down, Enter, Escape.
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
};
export const MIN_CHARS = 3;
const norm = v => String(v ?? '').trim().toLowerCase();
const token = () => (globalThis.crypto?.randomUUID?.() ?? (Date.now().toString(36) + Math.random().toString(36).slice(2) + 'xxxxxxxxxxxxxxxx')).slice(0, 36);
let uid = 0;

/** Societies whose name or area contains the typed text (pure, exported for tests). */
export function matchSocieties(list, query, max = 5) {
  const q = norm(query);
  if (q.length < MIN_CHARS) return [];
  return (list ?? []).filter(s => norm(s.name).includes(q) || norm(s.area).includes(q)).slice(0, max);
}

// 14 Dec 2026, round 3 (Aman: "copy the apps' location search exactly", "city pre-selected,
// Hyderabad, changeable"): same words and look as the Customer app's "Where is your vehicle?"
// search (label "Society or building", search icon, a location icon per suggestion with the typed
// part in bold, "Google Maps" under Google results, "Can't find it?" to keep the typed text).
// The city starts as Hyderabad, like the app's address form, and can be changed; Google results
// are searched in that city.
export const CITIES = ['Hyderabad', 'Secunderabad', 'Bengaluru', 'Chennai', 'Pune', 'Mumbai', 'Delhi', 'Gurugram', 'Noida', 'Kolkata', 'Ahmedabad'];
export const DEFAULT_CITY = 'Hyderabad';
/** The text sent to Google: the typed words, plus the city when it is not already in them (pure). */
export function cityQuery(q, city) {
  const t = String(q ?? '').trim(), c = String(city ?? '').trim();
  return c && !norm(t).includes(norm(c)) ? `${t}, ${c}` : t;
}
function bold(name, q) {
  const i = norm(name).indexOf(norm(q));
  if (!q || i < 0) return h('strong', {}, name);
  return h('span', {class: 'place-name'}, name.slice(0, i), h('strong', {}, name.slice(i, i + q.trim().length)), name.slice(i + q.trim().length));
}

/**
 * @param call      the admin's callable helper
 * @param label     visible label (default "Society or building", as in the app)
 * @param societies () => [{id, name, area, city, state}] WashKrew societies, shown first when they match
 * @param saved     () => [{name, area, city, latitude, longitude}] places used before, shown next
 * @param onPick    ({kind: 'society'|'place'|'typed', name, area, city, state, pincode, latitude, longitude, societyId}) => void
 * @param onType    (text) => void, for every change of the typed text (a pick also sets the text)
 * @param text      (picked) => string written into the box after a pick
 * @param city      starting city (Hyderabad); null hides the city picker
 */
export function placeField({call, label = 'Society or building', placeholder = 'Search society or building', value = '', societies = () => [], saved = () => [], onPick, onType, hint, text = p => [p.name, p.area && p.area !== p.name ? p.area : null].filter(Boolean).join(', '), googleOnly = false, localTag = 'WashKrew', savedTag = 'Used before', city = DEFAULT_CITY, required = false}) {
  const id = 'place-' + (++uid), listId = id + '-list';
  const input = h('input', {type: 'text', id, value, placeholder, autocomplete: 'off', role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': listId, 'aria-required': required ? 'true' : null});
  const list = h('ul', {class: 'place-list', id: listId, role: 'listbox', hidden: true});
  const note = h('small', {class: 'place-note muted'}, hint ?? `Type ${MIN_CHARS} or more letters to see suggestions.`);
  let currentCity = city;
  const cityOther = h('input', {type: 'text', class: 'city-other', maxlength: 60, placeholder: 'Type the city', 'aria-label': 'Other city', hidden: true});
  const citySelect = h('select', {'aria-label': 'City'}, ...CITIES.map(c => h('option', {value: c, selected: c === city ? true : null}, c)), h('option', {value: '__other'}, 'Other city…'));
  if (city && !CITIES.includes(city)) { citySelect.value = '__other'; cityOther.hidden = false; cityOther.value = city; }
  const cityChanged = () => { currentCity = citySelect.value === '__other' ? cityOther.value.trim() : citySelect.value; cityOther.hidden = citySelect.value !== '__other'; session = token(); if (input.value.trim().length >= MIN_CHARS) { clearTimeout(timer); timer = setTimeout(search, 300); } };
  citySelect.addEventListener('change', () => { cityChanged(); if (!cityOther.hidden) cityOther.focus(); });
  cityOther.addEventListener('input', cityChanged);
  const cityRow = city === null ? null : h('div', {class: 'place-city'}, h('span', {class: 'muted'}, 'City'), citySelect, cityOther);
  const wrap = h('div', {class: 'place-field field'}, label ? h('label', {for: id}, label, required ? h('span', {class: 'req', 'aria-hidden': 'true'}, ' *') : null) : null, cityRow,
    h('div', {class: 'place-box'}, h('span', {class: 'place-search-ico', 'aria-hidden': 'true'}, '⌕'), input, list), note);
  let session = token(), seq = 0, timer = null, items = [], active = -1, picked = null;

  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); active = -1; };
  function paint(loading = false, error = '') {
    const q = input.value.trim(), option = (it, i) => it.kind === 'typed'
      ? h('li', {id: `${listId}-${i}`, role: 'option', class: 'place-option typed' + (i === active ? ' active' : ''), 'aria-selected': String(i === active), onmousedown: e => { e.preventDefault(); choose(i); }},
        h('span', {class: 'place-ico', 'aria-hidden': 'true'}, '↵'), h('span', {}, h('small', {}, 'Can’t find it?'), h('strong', {}, `Use “${it.name}” as typed`)))
      : h('li', {id: `${listId}-${i}`, role: 'option', class: 'place-option' + (i === active ? ' active' : ''), 'aria-selected': String(i === active), onmousedown: e => { e.preventDefault(); choose(i); }},
        h('span', {class: 'place-ico', 'aria-hidden': 'true'}, it.kind === 'society' ? '⌂' : '⌖'),
        h('span', {}, bold(it.name, q), h('small', {}, it.address || '')),
        it.kind === 'society' ? h('span', {class: 'pill ok'}, localTag) : it.kind === 'saved' ? h('span', {class: 'pill'}, savedTag) : null);
    const google = items.filter(i => i.kind === 'place'), others = items.filter(i => i.kind !== 'place' && i.kind !== 'typed'), last = items.find(i => i.kind === 'typed');
    list.replaceChildren(...[
      ...others.map(it => option(it, items.indexOf(it))),
      ...google.map(it => option(it, items.indexOf(it))),
      google.length && !loading ? h('li', {class: 'place-powered'}, 'Google Maps') : null,
      loading ? h('li', {class: 'place-status'}, h('span', {class: 'spin'}), 'Searching…') : null,
      error ? h('li', {class: 'place-status'}, error) : null,
      !loading && !error && !others.length && !google.length ? h('li', {class: 'place-status'}, 'No matching places. Try another name, or use what you typed.') : null,
      last ? option(last, items.indexOf(last)) : null].filter(Boolean));
    list.hidden = false; input.setAttribute('aria-expanded', 'true');
    if (active >= 0) input.setAttribute('aria-activedescendant', `${listId}-${active}`); else input.removeAttribute('aria-activedescendant');
  }

  // 14 Dec 2026 (Aman: "after typing the name of a place, I'm not able to enter it"): the typed
  // text is always the last option, and Enter with nothing highlighted uses it.
  const typed = () => ({kind: 'typed', name: input.value.trim(), address: 'Use what I typed'});
  async function search() {
    const q = input.value.trim(), n = ++seq;
    const local = googleOnly ? [] : matchSocieties(societies(), q).map(s => ({kind: 'society', name: s.name, address: [s.area, s.city].filter(Boolean).join(', '), society: s}));
    const taken = new Set(local.map(l => norm(l.name)));
    const before = googleOnly ? [] : matchSocieties(saved(), q, 4).filter(p => !taken.has(norm(p.name))).map(p => ({kind: 'saved', name: p.name, address: [p.area, p.city].filter(Boolean).join(', '), place: p}));
    items = [...local, ...before, typed()]; active = -1; paint(true);
    try {
      const r = await call('searchPlaceSuggestions', {query: cityQuery(q, currentCity), sessionToken: session});
      if (n !== seq) return;
      const seen = new Set([...local, ...before].map(l => norm(l.name)));
      items = [...[...local, ...before, ...(r?.suggestions ?? []).filter(s => !seen.has(norm(s.name))).map(s => ({kind: 'place', name: s.name, address: s.address, placeId: s.placeId}))].slice(0, 9), typed()];
      paint();
    } catch (e) {
      if (n !== seq) return;
      paint(false, local.length || before.length ? '' : (e?.message || 'Google suggestions are unavailable. You can keep what you typed.'));
    }
  }

  async function choose(i) {
    const it = items[i]; if (!it) return;
    close(); seq++;
    if (it.kind === 'typed') {
      if (it.name.length < 2) { note.textContent = 'Type the name first.'; return; }
      picked = {kind: 'typed', name: it.name, area: '', city: currentCity ?? '', state: ''};
    } else if (it.kind === 'society') {
      const s = it.society;
      picked = {kind: 'society', societyId: s.id, name: s.name, area: s.area ?? '', city: s.city ?? '', state: s.state ?? '', latitude: s.location?.latitude, longitude: s.location?.longitude};
    } else if (it.kind === 'saved') {
      const p = it.place;
      picked = {kind: 'place', saved: true, name: p.name, area: p.area ?? '', city: p.city ?? '', state: p.state ?? '', latitude: p.latitude, longitude: p.longitude, societyId: p.id ?? null};
    } else {
      note.textContent = 'Loading the place…';
      try {
        const r = await call('selectPlaceSuggestion', {placeId: it.placeId, sessionToken: session});
        const p = r.place ?? {};
        picked = {kind: 'place', placeId: p.placeId, name: p.name || it.name, address: p.address ?? '', area: p.area ?? '', city: p.city ?? '', state: p.state ?? '', pincode: p.pincode ?? '',
          latitude: p.latitude, longitude: p.longitude, societyId: r.societyId ?? null};
      } catch (e) { note.textContent = e?.message || 'This place could not be loaded. Try another suggestion.'; return; }
      finally { session = token(); }
    }
    input.value = picked.kind === 'typed' ? picked.name : text(picked);
    note.textContent = [picked.kind === 'society' ? 'WashKrew society' : picked.kind === 'typed' ? 'Typed by you' : picked.saved ? 'Used before' : 'Google Maps place', [picked.area, picked.city, picked.state].filter(Boolean).filter((x, j, a) => a.indexOf(x) === j).join(', ')].filter(Boolean).join(' · ');
    wrap.classList.remove('invalid'); wrap.querySelector(':scope > .error-text')?.remove();
    onType?.(input.value); onPick?.(picked);
  }

  input.addEventListener('input', () => {
    picked = null; onType?.(input.value); clearTimeout(timer);
    note.textContent = hint ?? `Type ${MIN_CHARS} or more letters to see suggestions.`;
    if (input.value.trim().length < MIN_CHARS) { seq++; items = []; close(); return; }
    timer = setTimeout(search, 300);
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (list.hidden || active < 0)) {
      // Never submit the surrounding form from this box: Enter accepts the typed text.
      e.preventDefault();
      if (input.value.trim().length >= 2) { clearTimeout(timer); items = [typed()]; choose(0); }
      return;
    }
    if (list.hidden || !items.length) { if (e.key === 'Escape') close(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; paint(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; paint(); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(active); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));

  return {
    el: wrap, input,
    get value() { return input.value; },
    set value(v) { input.value = v ?? ''; picked = null; },
    get picked() { return picked; },
    get city() { return currentCity; },
    clear() { input.value = ''; picked = null; close(); note.textContent = hint ?? `Type ${MIN_CHARS} or more letters to see suggestions.`; },
  };
}
