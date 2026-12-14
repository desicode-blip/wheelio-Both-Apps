// 14 Dec 2026 (Aman): "I should be able to add a customer and a captain from my side using
// the admin portal only."
//   Add Captain: name, phone, employment, area and payout. The Captain is approved at once,
//     with no application in the app; they sign in to the Captain app with this phone number.
//   Add customer (Marketplace): name and phone; the customer signs in to the Customer app with
//     this number and adds their address and car there. In Payroll mode, Add customer opens the
//     existing offline-customer form (Payroll & planner > Payroll customers).
// Server: createAdminCaptain / createAdminCustomer in functions/src/admin-people.mjs.
import {placeField} from './place-field.mjs';
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
};
export const tenDigits = v => { const d = String(v ?? '').replace(/\D/g, ''); return d.length === 12 && d.startsWith('91') ? d.slice(2) : d; };
export const validMobile = v => /^[6-9]\d{9}$/.test(tenDigits(v));

/** Form values to the createAdminCaptain request, with the first problem found (pure, tested). */
export function captainRequest(v) {
  const problems = [];
  if ((v.name ?? '').trim().length < 2) problems.push('Enter the Captain’s name.');
  if (!validMobile(v.phone)) problems.push('Enter a 10-digit mobile number.');
  if (!v.societyIds?.length && (v.areaLabel ?? '').trim().length < 2) problems.push(v.employment === 'payroll' ? 'Choose a society or type an area.' : 'Choose a society or type the area.');
  if (v.payoutMethod === 'upi' && !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test((v.upi ?? '').trim())) problems.push('Enter a UPI ID like name@bank.');
  if (v.payoutMethod === 'bank' && !/^\d{9,18}$/.test(String(v.accountNumber ?? '').replace(/\s/g, ''))) problems.push('Enter the bank account number (9 to 18 digits).');
  if (!v.identityChecked) problems.push('Tick that you have checked their identity.');
  const request = {name: (v.name ?? '').trim(), phone: tenDigits(v.phone), employment: v.employment, societyIds: v.societyIds ?? [],
    ...((v.areaLabel ?? '').trim() ? {areaLabel: v.areaLabel.trim()} : {}),
    ...(Number.isFinite(v.areaPlace?.latitude) && Number.isFinite(v.areaPlace?.longitude) ? {areaPlace: {latitude: v.areaPlace.latitude, longitude: v.areaPlace.longitude}} : {}), radiusKm: v.employment === 'payroll' || !v.radiusKm ? null : Number(v.radiusKm),
    payout: v.payoutMethod === 'bank' ? {method: 'bank', accountNumber: String(v.accountNumber).replace(/\s/g, ''), ...(v.ifsc?.trim() ? {ifsc: v.ifsc.trim()} : {})} : {method: 'upi', upi: (v.upi ?? '').trim()},
    identityChecked: v.identityChecked === true};
  return {problems, request};
}

export function initPeople({call, toast, getModel, getSocieties, onCustomerAdded, onCaptainAdded}) {
  let open = null;
  function close() { if (!open) return; open.remove(); open = null; document.removeEventListener('keydown', esc); last?.focus?.(); }
  const esc = e => { if (e.key === 'Escape' && !open?.dataset.busy) close(); };
  let last = null;
  function dialog(title, sub, body) {
    close(); last = document.activeElement;
    const shut = h('button', {type: 'button', 'aria-label': 'Close', onclick: close}, '✕');
    const panel = h('div', {class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'people-title'},
      h('div', {class: 'drawer-head'}, h('div', {}, h('h2', {id: 'people-title', style: 'margin:0'}, title), h('p', {class: 'muted', style: 'margin:4px 0 0'}, sub)), shut), body);
    const wrap = h('div', {class: 'modal-wrap', onclick: e => { if (e.target === wrap && !wrap.dataset.busy) close(); }}, panel);
    open = wrap; document.body.append(wrap); document.addEventListener('keydown', esc);
    wrap.querySelector('input')?.focus();
    return wrap;
  }
  const field = (label, input, hint) => h('label', {class: 'field'}, label, input, hint ? h('small', {}, hint) : null);
  const phoneInput = () => h('div', {class: 'phone-field'}, h('span', {}, '+91'), h('input', {type: 'tel', inputmode: 'numeric', autocomplete: 'off', maxlength: 14, placeholder: '98765 43210', 'aria-label': 'Mobile number'}));
  async function submit(wrap, button, status, work) {
    wrap.dataset.busy = '1'; button.disabled = true; status.className = 'muted'; status.textContent = 'Saving…';
    try { await work(); }
    catch (e) { delete wrap.dataset.busy; button.disabled = false; status.className = 'error-text'; status.textContent = e.message || 'Not saved. Try again.'; }
  }

  function addCustomer() {
    const name = h('input', {type: 'text', maxlength: 80, autocomplete: 'off'}), phone = phoneInput();
    const status = h('p', {role: 'status', 'aria-live': 'polite'}), save = h('button', {type: 'submit', class: 'primary'}, 'Add customer');
    const form = h('form', {class: 'people-form', novalidate: true},
      field('Full name', name), field('Mobile number', phone, 'They sign in to the WashKrew app with this number. Their address and car are added in the app when they book.'),
      h('div', {class: 'actions'}, save, h('button', {type: 'button', onclick: close}, 'Cancel')), status);
    const wrap = dialog('Add customer', 'Marketplace: an app customer who books and pays in the WashKrew app.', form);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const number = phone.querySelector('input').value;
      if (name.value.trim().length < 2) { status.className = 'error-text'; status.textContent = 'Enter the customer’s name.'; name.focus(); return; }
      if (!validMobile(number)) { status.className = 'error-text'; status.textContent = 'Enter a 10-digit mobile number.'; phone.querySelector('input').focus(); return; }
      submit(wrap, save, status, async () => {
        const r = await call('createAdminCustomer', {name: name.value.trim(), phone: tenDigits(number)});
        close(); toast(`${name.value.trim()} is added. They can sign in to the app with +91 ${tenDigits(number)}.`);
        onCustomerAdded?.({...r, phone: tenDigits(number)});
      });
    });
  }

  function addCaptain() {
    const model = getModel(), societies = getSocieties() ?? [];
    const v = {employment: model, payoutMethod: 'upi', societyIds: []};
    const name = h('input', {type: 'text', maxlength: 80, autocomplete: 'off'}), phone = phoneInput();
    const emp = h('div', {class: 'mode-toggle small-toggle', role: 'group', 'aria-label': 'Employment'});
    const areaBox = h('div'), payBox = h('div');
    const status = h('p', {role: 'status', 'aria-live': 'polite'}), save = h('button', {type: 'submit', class: 'primary'}, 'Add and approve Captain');
    // 14 Dec 2026 (Aman): one search box for the area, like the apps: after 3 letters it suggests
    // our societies and Google places; Enter keeps exactly what was typed. Choices show as chips.
    v.area = null;
    const radius = h('select', {'aria-label': 'Radius'}, h('option', {value: ''}, 'Captain chooses in the app'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(k => h('option', {value: k}, `${k} km`)));
    const chips = h('div', {class: 'chips picked-chips'});
    const search = placeField({call, label: null, placeholder: 'Type 3 letters of a society or area', societies: () => societies,
      onPick: p => {
        if (p.kind === 'society') { if (!v.societyIds.includes(p.societyId)) v.societyIds = [...v.societyIds, p.societyId]; }
        else v.area = {label: [p.name, p.area && p.area !== p.name ? p.area : null].filter(Boolean).join(', ').slice(0, 120), latitude: p.latitude, longitude: p.longitude};
        search.clear(); paintChips(); paintArea(); search.input.focus();
      }});
    const paintChips = () => {
      const remove = fn => e => { e.preventDefault(); fn(); paintChips(); paintArea(); };
      chips.replaceChildren(...v.societyIds.map(id => { const x = societies.find(s => s.id === id); return h('span', {class: 'chip picked'}, x?.name ?? id, x?.area ? h('b', {}, x.area) : null, h('button', {type: 'button', 'aria-label': 'Remove ' + (x?.name ?? id), onclick: remove(() => { v.societyIds = v.societyIds.filter(i => i !== id); })}, '✕')); }),
        ...(v.area ? [h('span', {class: 'chip picked area'}, v.area.label, h('b', {}, Number.isFinite(v.area.latitude) ? 'On map' : 'Typed'), h('button', {type: 'button', 'aria-label': 'Remove ' + v.area.label, onclick: remove(() => { v.area = null; })}, '✕'))] : []));
      chips.hidden = !chips.children.length;
    };
    const paintArea = () => {
      const payroll = v.employment === 'payroll', mapped = Number.isFinite(v.area?.latitude) || v.societyIds.some(id => societies.find(x => x.id === id)?.mapped);
      areaBox.replaceChildren(...[h('h3', {}, payroll ? 'Societies or area they work in' : 'Area'), search.el, chips,
        payroll ? null : h('label', {class: 'field'}, 'Radius around that place', radius, h('small', {}, mapped ? 'Jobs within this distance reach them.' : 'They confirm the exact spot on the map in the Captain app before going online.'))].filter(Boolean));
    };
    const paintEmp = () => emp.replaceChildren(...[['marketplace', 'Marketplace'], ['payroll', 'Payroll']].map(([k, t]) => h('button', {type: 'button', 'aria-pressed': String(v.employment === k), onclick: () => { v.employment = k; paintEmp(); paintArea(); }}, t)));
    const upi = h('input', {type: 'text', maxlength: 100, autocomplete: 'off', placeholder: 'name@bank'});
    const account = h('input', {type: 'text', inputmode: 'numeric', maxlength: 22, autocomplete: 'off'}), ifsc = h('input', {type: 'text', maxlength: 11, autocomplete: 'off', placeholder: 'Optional'});
    const payToggle = h('div', {class: 'segmented', role: 'group', 'aria-label': 'Payout method'});
    const paintPay = () => {
      payToggle.replaceChildren(...[['upi', 'UPI'], ['bank', 'Bank account']].map(([k, t]) => h('button', {type: 'button', 'aria-pressed': String(v.payoutMethod === k), onclick: () => { v.payoutMethod = k; paintPay(); }}, t)));
      payBox.replaceChildren(h('h3', {}, 'Payout details'), payToggle, v.payoutMethod === 'upi' ? field('UPI ID', upi) : h('div', {class: 'two'}, field('Account number', account), field('IFSC', ifsc)));
    };
    const checked = h('input', {type: 'checkbox'});
    paintEmp(); paintChips(); paintArea(); paintPay();
    const form = h('form', {class: 'people-form', novalidate: true},
      h('div', {class: 'two'}, field('Full name', name), field('Mobile number', phone, 'They sign in to the Captain app with this number.')),
      h('div', {class: 'employment-row'}, h('strong', {}, 'Employment'), emp, h('small', {class: 'muted'}, 'Payroll: salaried, gets planned jobs. Marketplace: takes app bookings nearby.')),
      areaBox, payBox,
      h('label', {class: 'check confirm-id'}, checked, h('span', {}, 'I have checked this person’s identity and payout details myself.', h('small', {class: 'muted'}, 'They are approved straight away and skip the photo application in the app.'))),
      h('div', {class: 'actions'}, save, h('button', {type: 'button', onclick: close}, 'Cancel')), status);
    const wrap = dialog('Add Captain', 'Approved straight away. No application needed in the Captain app.', form);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const {problems, request} = captainRequest({...v, name: name.value, phone: phone.querySelector('input').value, areaLabel: v.area?.label ?? '', areaPlace: v.area, radiusKm: radius.value,
        upi: upi.value, accountNumber: account.value, ifsc: ifsc.value, identityChecked: checked.checked});
      if (problems.length) { status.className = 'error-text'; status.textContent = problems[0]; return; }
      submit(wrap, save, status, async () => {
        const r = await call('createAdminCaptain', request);
        close();
        toast(`${request.name} is added and approved as a ${request.employment === 'payroll' ? 'Payroll' : 'Marketplace'} Captain.`);
        onCaptainAdded?.(r);
      });
    });
  }
  return {addCustomer, addCaptain, close};
}
