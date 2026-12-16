// 15 Dec 2026 (Aman): one grid with every price the Customer app shows, for every vehicle:
// one-time Basic, Premium and Extra Premium, and the monthly package tariff (with the monthly
// price at 3 days a week worked out live). Admin can add a vehicle category; it shows in the
// Customer app (1.0.7 and later) and its jobs reach the Captain app with its name.
let doc = globalThis.document;
const h = (tag, attrs = {}, ...kids) => {
  const e = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
};
const LOOKS = [['hatchback', 'Car (hatchback)'], ['sedan', 'Car (sedan)'], ['suv', 'SUV'], ['bike', 'Bike or scooter']];
const TARIFF = {car: {base: 199, perDay: 106, levelPerDay: 72}, bike: {base: 99, perDay: 66, levelPerDay: 40}};
const ONE_TIME = {car: {basic: 149, premium: 392, extraPremium: 492}, bike: {basic: 69, premium: 199, extraPremium: 249}};

export function renderPriceGrid({root, data, call, message, onSaved}) {
  doc = root.ownerDocument;
  const rows = data.grid.map(v => ({...v, oneTime: {...v.oneTime}, monthly: {...v.monthly}}));
  const monthly = h('input', {type: 'checkbox', checked: data.monthlyPlans, id: 'grid-monthly'});
  const tiers = h('input', {type: 'checkbox', checked: data.washTiers, id: 'grid-tiers'});
  const body = h('tbody');
  const num = (obj, key, label) => {
    const i = h('input', {type: 'text', inputmode: 'decimal', value: String(obj[key] ?? ''), 'aria-label': label, class: 'price-in'});
    i.oninput = () => { obj[key] = i.value.trim() === '' ? null : Number(i.value); draw(false); };
    return i;
  };
  const rupees = v => Number.isFinite(v) ? '₹' + Math.round(v).toLocaleString('en-IN') : '—';
  const at3 = (m, level) => m.base + m.perDay * 3 + m.levelPerDay * 3 * level;
  function draw(full = true) {
    if (!full) {
      for (const [i, r] of rows.entries()) {
        const cell = body.querySelector(`[data-month="${i}"]`);
        if (cell) cell.textContent = [0, 1, 2].map(l => rupees(at3(r.monthly, l))).join(' / ');
      }
      return;
    }
    body.replaceChildren(...rows.map((r, i) => {
      const name = r.kind ? h('strong', {}, r.name) : num(r, 'name', 'New category name');
      if (!r.kind) { name.inputMode = 'text'; name.placeholder = 'e.g. Luxury car'; name.oninput = () => { r.name = name.value; }; }
      const looks = r.kind ? h('small', {class: 'muted'}, LOOKS.find(([k]) => k === r.baseKind)?.[1] ?? r.baseKind)
        : h('select', {'aria-label': 'Looks like', onchange: e => {
          r.baseKind = e.target.value; const cls = r.baseKind === 'bike' ? 'bike' : 'car';
          Object.assign(r.oneTime, ONE_TIME[cls]); Object.assign(r.monthly, TARIFF[cls]); draw();
        }}, LOOKS.map(([k, l]) => h('option', {value: k, selected: k === r.baseKind}, l)));
      const on = h('input', {type: 'checkbox', checked: r.active, 'aria-label': `${r.name || 'New category'} shown in the app`, onchange: e => { r.active = e.target.checked; }});
      return h('tr', {},
        h('td', {}, name, h('div', {}, looks)),
        h('td', {}, num(r.oneTime, 'basic', `${r.name} one-time Basic`)),
        h('td', {}, num(r.oneTime, 'premium', `${r.name} one-time Premium`)),
        h('td', {}, num(r.oneTime, 'extraPremium', `${r.name} one-time Extra Premium`)),
        h('td', {class: 'col-split'}, num(r.monthly, 'base', `${r.name} monthly base`)),
        h('td', {}, num(r.monthly, 'perDay', `${r.name} monthly per wash day`)),
        h('td', {}, num(r.monthly, 'levelPerDay', `${r.name} monthly step per tier per day`)),
        h('td', {'data-month': String(i), class: 'muted'}, [0, 1, 2].map(l => rupees(at3(r.monthly, l))).join(' / ')),
        h('td', {}, on));
    }));
  }
  const status = h('p', {role: 'status', class: 'muted'});
  const save = h('button', {class: 'primary', type: 'button', onclick: async () => {
    const bad = rows.find(r => !r.name || r.name.trim().length < 2 || ![...Object.values(r.oneTime), ...Object.values(r.monthly)].every(v => Number.isFinite(v) && v >= 0));
    if (bad) { status.textContent = `Check the prices for ${bad.name || 'the new category'}: every box needs a number.`; status.className = 'error'; return; }
    save.disabled = true; status.className = 'muted'; status.textContent = 'Saving…';
    try {
      await call('updateVehiclePricing', {expectedVersion: data.version, monthlyPlans: monthly.checked, washTiers: tiers.checked,
        vehicles: rows.map(r => ({kind: r.kind ?? null, name: r.name.trim(), baseKind: r.baseKind, minutes: r.minutes, active: r.active, oneTime: r.oneTime, monthly: r.monthly}))});
      message('Prices saved. The Customer app shows them now. Existing bookings keep their price.');
      onSaved?.();
    } catch (e) { save.disabled = false; status.className = 'error'; status.textContent = e.message || 'Not saved.'; }
  }}, 'Save prices');
  const add = h('button', {type: 'button', onclick: () => {
    rows.push({kind: null, name: '', baseKind: 'sedan', minutes: 20, active: true, oneTime: {...ONE_TIME.car}, monthly: {...TARIFF.car}});
    draw(); body.querySelector('tr:last-child input')?.focus();
  }}, '+ Add vehicle category');
  draw();
  root.replaceChildren(
    h('div', {class: 'switch-row'},
      h('label', {class: 'check'}, monthly, h('span', {}, 'Monthly packages in the app')),
      h('label', {class: 'check'}, tiers, h('span', {}, 'Premium and Extra Premium in the app'))),
    h('div', {class: 'grid-scroll'}, h('table', {class: 'grid price-table'},
      h('thead', {},
        h('tr', {}, h('th', {}, ''), h('th', {colspan: '3'}, 'One-time wash (₹)'), h('th', {colspan: '4', class: 'col-split'}, 'Monthly package (₹)'), h('th', {}, '')),
        h('tr', {}, h('th', {}, 'Vehicle'), h('th', {}, 'Basic'), h('th', {}, 'Premium'), h('th', {}, 'Extra Premium'),
          h('th', {class: 'col-split'}, 'Base'), h('th', {}, 'Per wash day'), h('th', {}, 'Extra per day, each tier up'), h('th', {}, 'At 3 days a week: Basic / Premium / Extra'), h('th', {}, 'In app'))),
      body)),
    h('p', {class: 'muted'}, 'Monthly price = base + per wash day × days a week, plus the tier step × days for Premium (once) or Extra Premium (twice). Captains on payroll get no per-wash pay; marketplace Captains earn from the price as before.'),
    h('div', {class: 'row-actions'}, add, save), status);
}
