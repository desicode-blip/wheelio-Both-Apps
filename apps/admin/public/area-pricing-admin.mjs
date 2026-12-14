// 13 Dec 2026 (Aman): prices by state, city and locality, kept separately for Marketplace
// (price per wash, shown in the Customer app) and Payroll (monthly package per vehicle).
// The most specific price wins: locality, then city, then state, then the base price.
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
};
const rupees = p => Number.isInteger(p) ? '₹' + (p / 100).toLocaleString('en-IN', {maximumFractionDigits: 2}) : '—';
const paise = v => { const t = String(v ?? '').trim().replace(/[₹,\s]/g, ''); if (!t) return null; return /^\d{1,6}(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : NaN; };
import {placeField} from './place-field.mjs';
import {star, checkForm} from './form-check.mjs';
const norm = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const LEVEL = {state: 'State', city: 'City', locality: 'Locality'};
const ORDER = {state: 0, city: 1, locality: 2};

/** Same order as the server (area-pricing.mjs): locality, city, state, base. For the payroll form. */
export function resolveAreaPrice(rules, place, kind, basePaise) {
  const stateOf = p => norm(p?.state) || norm((rules ?? []).find(r => r.level !== 'state' && norm(r.city) === norm(p?.city))?.state) || (norm(p?.city) === 'hyderabad' || norm(p?.city) === 'secunderabad' ? 'telangana' : '');
  const fits = r => r.level === 'locality' ? norm(r.locality) && norm(r.locality) === norm(place?.area) && (!norm(r.city) || !norm(place?.city) || norm(r.city) === norm(place?.city))
    : r.level === 'city' ? norm(r.city) && norm(r.city) === norm(place?.city) : r.level === 'state' && norm(r.state) && norm(r.state) === stateOf(place);
  for (const level of ['locality', 'city', 'state']) {
    const r = (rules ?? []).find(x => x.level === level && Number.isInteger(x.prices?.[kind]) && fits(x));
    if (r) return {pricePaise: r.prices[kind], rule: r};
  }
  return {pricePaise: basePaise ?? null, rule: null};
}

export function initAreaPricing({call, message, toast, root, getModel, onSaved = () => {}}) {
  let data = null, seq = 0, editing = null;

  async function load() {
    const n = ++seq, model = getModel();
    root.replaceChildren(h('div', {class: 'loader'}, h('span', {class: 'spin'}), h('span', {}, 'Loading area prices…')));
    try { const r = await call('getAreaPricing', {model}); if (n !== seq) return; data = r; editing = null; render(); }
    catch (e) { if (n === seq) { root.replaceChildren(h('p', {class: 'muted'}, 'Area prices could not be loaded.')); message(e.message || 'Area prices could not be loaded.', true); } }
  }

  async function save(payload, done) {
    try { await call('saveAreaPricing', {model: data.model, expectedVersion: data.version, ...payload}); toast(done); onSaved(); await load(); return true; }
    catch (e) { message(e.message || 'Not saved. Refresh and try again.', true); return false; }
  }

  function payrollBase() {
    const inputs = data.vehicleTypes.map(v => ({kind: v.kind, input: h('input', {type: 'text', inputmode: 'decimal', placeholder: 'Not set', value: v.basePaise ? (v.basePaise / 100).toFixed(0) : '', 'aria-label': v.name + ' monthly package in rupees'})}));
    const btn = h('button', {type: 'button', class: 'primary'}, 'Save package prices');
    btn.onclick = async () => {
      const base = {}; for (const {kind, input} of inputs) { const p = paise(input.value); if (Number.isNaN(p) || (p !== null && p < 100)) { message('Enter package prices in rupees, like 999.', true); return; } if (p) base[kind] = p; }
      btn.disabled = true; if (!await save({action: 'base', base}, 'Payroll package prices saved.')) btn.disabled = false;
    };
    return h('div', {class: 'card'}, h('h2', {}, 'Default monthly package'), h('p', {class: 'muted'}, 'Price per vehicle per month when no area price applies. New payroll customers start from this; you can still change any one customer.'),
      h('div', {class: 'price-grid'}, inputs.map(({kind, input}) => h('label', {}, data.vehicleTypes.find(v => v.kind === kind).name + ' (₹ / month)', input))), btn);
  }

  function editor(rule) {
    const r = rule ?? {level: 'city', state: data.places.states[0] ?? 'Telangana', city: '', locality: '', prices: {}};
    const level = h('select', {'aria-label': 'Area type'}, Object.entries(LEVEL).map(([v, t]) => h('option', {value: v, selected: v === r.level}, t)));
    // 14 Dec 2026 (Aman): the same location search as everywhere: after 3 letters, places we
    // already price and Google suggestions; Enter keeps what was typed. Picking fills the wider fields.
    const known = list => () => list;
    const state = placeField({call, label: 'State', value: r.state, placeholder: 'e.g. Telangana', localTag: 'Saved', city: null, text: p => p.kind === 'place' ? (p.state || p.name) : p.name,
      societies: known(data.places.states.map(x => ({id: x, name: x, area: ''}))), onPick: p => { if (p.kind === 'place' && p.state) state.value = p.state; }});
    const city = placeField({call, label: 'City', value: r.city, placeholder: 'e.g. Hyderabad', localTag: 'Saved', city: null, text: p => p.kind === 'place' ? (p.city || p.name) : p.name,
      societies: known(data.places.cities.map(x => ({id: x.city, name: x.city, area: '', state: x.state}))), onPick: p => { if (p.state) state.value = p.state; }});
    const locality = placeField({call, label: 'Locality', value: r.locality, placeholder: 'e.g. Narsingi', localTag: 'Saved', city: null, text: p => p.kind === 'place' ? (p.area || p.name) : p.name,
      societies: known(data.places.localities.map(x => ({id: x.locality, name: x.locality, area: '', city: x.city, state: x.state}))), onPick: p => { if (p.city) city.value = p.city; if (p.state) state.value = p.state; }});
    const cityWrap = city.el, locWrap = locality.el;
    const sync = () => { cityWrap.hidden = level.value === 'state'; locWrap.hidden = level.value !== 'locality'; };
    level.onchange = sync; sync();
    const prices = data.vehicleTypes.map(v => ({kind: v.kind, input: h('input', {type: 'text', inputmode: 'decimal', value: Number.isInteger(r.prices?.[v.kind]) ? (r.prices[v.kind] / 100).toString() : '', placeholder: v.basePaise ? 'Base ' + rupees(v.basePaise) : 'Same as base', 'aria-label': v.name + ' price in rupees'})}));
    const unit = data.unit === 'perMonth' ? ' (₹ / month)' : ' (₹ / wash)';
    const saveBtn = h('button', {type: 'button', class: 'primary'}, rule ? 'Save changes' : 'Add area price'), cancel = h('button', {type: 'button'}, 'Cancel');
    cancel.onclick = () => { editing = null; render(); };
    saveBtn.onclick = async () => {
      // 14 Dec 2026 (Aman): mark missing or wrong fields in red instead of only a message.
      const out = {}, bad = prices.filter(({input}) => { const p = paise(input.value); return Number.isNaN(p) || (p !== null && p < 100); });
      for (const {kind, input} of prices) { const p = paise(input.value); if (Number.isInteger(p) && p >= 100) out[kind] = p; }
      const place = level.value === 'state' ? state : level.value === 'city' ? city : locality;
      const checks = [{el: place.input, ok: place.value.trim().length >= 2, message: `Enter the ${level.value === 'state' ? 'state' : level.value === 'city' ? 'city' : 'locality'}.`},
        ...bad.map(({input}) => ({el: input, ok: false, message: 'Enter the price in rupees, like 149 or 149.50.'})),
        ...(!bad.length && !Object.keys(out).length ? [{el: prices[0].input, ok: false, message: 'Enter at least one price. Leave a vehicle empty to use the wider price.'}] : [])];
      if (!checkForm(box, checks)) return;
      saveBtn.disabled = true;
      const where = level.value === 'state' ? state.value : level.value === 'city' ? city.value : locality.value;
      const ok = await save({action: 'save', rule: {id: rule?.id, level: level.value, state: state.value, city: city.value, locality: locality.value, prices: out}}, `Prices for ${where.trim()} saved.`);
      if (!ok) saveBtn.disabled = false;
    };
    const box = h('div', {class: 'area-editor'},
      h('div', {class: 'price-grid place-grid'}, h('label', {}, 'Area type', level), state.el, cityWrap, locWrap),
      h('p', {class: 'muted'}, 'Leave a vehicle empty to use the city, state or base price for it.'),
      h('div', {class: 'price-grid'}, prices.map(({kind, input}) => h('label', {class: 'field'}, data.vehicleTypes.find(v => v.kind === kind).name + unit, input))),
      h('div', {class: 'actions'}, saveBtn, cancel));
    for (const f of [state.el, city.el, locality.el]) star(f);
    return box;
  }

  function rulesCard() {
    const payroll = data.model === 'payroll';
    const rules = [...data.rules].sort((a, b) => norm(a.state).localeCompare(norm(b.state)) || ORDER[a.level] - ORDER[b.level] || norm(a.city).localeCompare(norm(b.city)) || norm(a.locality).localeCompare(norm(b.locality)));
    const add = h('button', {type: 'button', class: 'primary'}, '+ Add area price');
    add.onclick = () => { editing = 'new'; render(); };
    const confirmBox = h('div', {class: 'confirm-box', hidden: true});
    const table = h('table', {class: 'grid area-table'},
      h('thead', {}, h('tr', {}, h('th', {}, 'Area'), data.vehicleTypes.map(v => h('th', {}, v.name)), h('th', {}, h('span', {class: 'sr-only'}, 'Actions')))),
      h('tbody', {},
        h('tr', {class: 'base-row'}, h('td', {}, h('strong', {}, 'Everywhere else'), h('small', {class: 'block muted'}, payroll ? 'Default package' : 'Base price')), data.vehicleTypes.map(v => h('td', {}, rupees(v.basePaise))), h('td', {})),
        rules.map(r => {
          if (editing === r.id) return h('tr', {}, h('td', {colspan: String(data.vehicleTypes.length + 2)}, editor(r)));
          const edit = h('button', {type: 'button', class: 'small'}, 'Edit'), del = h('button', {type: 'button', class: 'small danger-outline'}, 'Remove');
          edit.onclick = () => { editing = r.id; render(); };
          const name = r.level === 'state' ? r.state : r.level === 'city' ? r.city : r.locality;
          del.onclick = () => {
            const yes = h('button', {type: 'button', class: 'danger'}, 'Yes, remove'), no = h('button', {type: 'button'}, 'Cancel');
            no.onclick = () => { confirmBox.hidden = true; };
            yes.onclick = async () => { yes.disabled = true; if (!await save({action: 'delete', id: r.id}, `${name} now uses the wider price.`)) yes.disabled = false; };
            confirmBox.replaceChildren(h('p', {}, `Remove the prices for ${name}? It will use the ${r.level === 'locality' ? 'city' : r.level === 'city' ? 'state' : 'base'} price instead.`), yes, no);
            confirmBox.hidden = false; yes.focus();
          };
          return h('tr', {class: 'level-' + r.level},
            h('td', {}, h('span', {class: 'pill ' + (r.level === 'state' ? 'grey' : r.level === 'city' ? 'info' : 'ok')}, LEVEL[r.level]), ' ', h('strong', {}, name),
              h('small', {class: 'block muted'}, [r.level === 'locality' ? r.city : null, r.level !== 'state' ? r.state : null].filter(Boolean).join(', '))),
            data.vehicleTypes.map(v => h('td', {}, Number.isInteger(r.prices?.[v.kind]) ? rupees(r.prices[v.kind]) : h('span', {class: 'muted'}, 'inherits'))),
            h('td', {class: 'right'}, h('div', {class: 'row-actions'}, edit, del)));
        })));
    return h('div', {class: 'card'},
      h('div', {class: 'card-head'}, h('div', {}, h('h2', {}, 'Prices by area'),
        h('p', {class: 'muted'}, payroll ? 'Monthly package per vehicle for payroll customers in a state, city or locality.' : 'Price per wash in the Customer app for a state, city or locality. The most specific price wins: locality, then city, then state.')), editing === 'new' ? null : add),
      editing === 'new' ? editor(null) : null,
      h('div', {class: 'table-wrap'}, table), confirmBox,
      !payroll && h('p', {class: 'muted small-note'}, 'Area prices apply to the basic one-time wash. Premium washes and monthly plans keep their own prices. Existing bookings keep their price. Customers see area prices from the next Customer app update; until then the app charges the base price.'));
  }

  function render() {
    if (!data) return;
    root.replaceChildren(...(data.model === 'payroll' ? [payrollBase()] : []), rulesCard());
  }
  return {load, get data() { return data; }};
}
