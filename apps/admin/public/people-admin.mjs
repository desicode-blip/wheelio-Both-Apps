// 14 Dec 2026 (Aman): "I should be able to add a customer and a captain from my side using
// the admin portal only."
//   Add Captain: name, phone, employment, areas, payout and (optional) ID photos. The Captain is
//     approved at once, with no application in the app; they sign in to the Captain app with
//     this phone number.
//   Add customer (Marketplace): name and phone; the customer signs in to the Customer app with
//     this number and adds their address and car there. In Payroll mode, Add customer opens the
//     offline-customer form (payroll-admin.mjs openCustomerForm) in the same kind of pop-up.
// Round 3 (same day): any number of areas as chips (our societies, places used before, Google
// places or typed names); Aadhaar / PAN / selfie / bank proof uploads; required fields starred
// and marked red where they are missing.
// Server: createAdminCaptain / createAdminCustomer in functions/src/admin-people.mjs.
import {placeField} from './place-field.mjs';
import {openModal, closeModal} from './modal.mjs';
import {star, checkForm, markServerError} from './form-check.mjs';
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
export const DOCUMENTS = [['aadhaar', 'Aadhaar'], ['pan', 'PAN card'], ['selfie', 'Selfie'], ['bank', 'Bank proof (passbook or cheque)']];

/**
 * Form values to the createAdminCaptain request (pure, tested).
 * problems: [{field, message}] for every missing or wrong field, in form order.
 */
export function captainRequest(v) {
  const problems = [], add = (field, message) => problems.push({field, message});
  if ((v.name ?? '').trim().length < 2) add('name', 'Enter the Captain’s full name.');
  if (!validMobile(v.phone)) add('phone', 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.');
  const areas = v.areas ?? [];
  if (!v.societyIds?.length && !areas.length) add('area', 'Add at least one society or area.');
  if (v.payoutMethod === 'upi' && !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test((v.upi ?? '').trim())) add('upi', 'Enter a UPI ID like name@bank.');
  if (v.payoutMethod === 'bank' && !/^\d{9,18}$/.test(String(v.accountNumber ?? '').replace(/\s/g, ''))) add('account', 'Enter the bank account number (9 to 18 digits).');
  if (v.payoutMethod === 'bank' && (v.ifsc ?? '').trim() && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(v.ifsc.trim().toUpperCase())) add('ifsc', 'Check the IFSC code (like HDFC0001234).');
  if (!v.identityChecked) add('identity', 'Tick that you have checked their identity.');
  const request = {name: (v.name ?? '').trim(), phone: tenDigits(v.phone), employment: v.employment, societyIds: v.societyIds ?? [],
    areas: areas.map(a => ({label: a.label, ...(Number.isFinite(a.latitude) && Number.isFinite(a.longitude) ? {latitude: a.latitude, longitude: a.longitude} : {}), ...(a.city ? {city: a.city} : {})})),
    radiusKm: v.employment === 'payroll' || !v.radiusKm ? null : Number(v.radiusKm),
    payout: v.payoutMethod === 'bank' ? {method: 'bank', accountNumber: String(v.accountNumber).replace(/\s/g, ''), ...(v.ifsc?.trim() ? {ifsc: v.ifsc.trim().toUpperCase()} : {})} : {method: 'upi', upi: (v.upi ?? '').trim()},
    identityChecked: v.identityChecked === true};
  return {problems, request};
}

/** A phone photo or scan, made a JPEG of at most 2000 px (Storage accepts images up to 8 MB). */
export async function toJpeg(file) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(file?.type ?? '')) throw Error('Upload a photo or scan (JPG or PNG).');
  if (typeof createImageBitmap !== 'function') { if (file.size > 8 * 1024 * 1024) throw Error('Use a photo under 8 MB.'); return file; }
  const bitmap = await createImageBitmap(file), scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
  if (!blob || blob.size > 8 * 1024 * 1024) throw Error('This photo is too large. Use a smaller one.');
  return blob;
}

export function initPeople({call, toast, upload, getModel, getSocieties, getPlaces = () => [], onCustomerAdded, onCaptainAdded}) {
  const field = (label, input, hint) => h('label', {class: 'field'}, label, input, hint ? h('small', {}, hint) : null);
  const phoneInput = () => h('div', {class: 'phone-field'}, h('span', {}, '+91'), h('input', {type: 'tel', inputmode: 'numeric', autocomplete: 'off', maxlength: 14, placeholder: '98765 43210', 'aria-label': 'Mobile number'}));
  async function submit(wrap, button, status, work) {
    wrap.dataset.busy = '1'; button.disabled = true; status.className = 'muted'; status.textContent = 'Saving…';
    try { await work(); }
    catch (e) { delete wrap.dataset.busy; button.disabled = false; status.className = 'error-text'; status.textContent = e.message || 'Not saved. Try again.'; return e; }
  }

  function addCustomer() {
    const name = h('input', {type: 'text', maxlength: 80, autocomplete: 'off'}), phone = phoneInput();
    const status = h('p', {role: 'status', 'aria-live': 'polite'}), save = h('button', {type: 'submit', class: 'primary'}, 'Add customer');
    const nameField = field('Full name', name), phoneField = field('Mobile number', phone, 'They sign in to the WashKrew app with this number. Their address and car are added in the app when they book.');
    star(nameField); star(phoneField);
    const form = h('form', {class: 'people-form', novalidate: true}, nameField, phoneField,
      h('p', {class: 'muted small'}, h('span', {class: 'req'}, '*'), ' Required'),
      h('div', {class: 'actions'}, save, h('button', {type: 'button', onclick: closeModal}, 'Cancel')), status);
    const wrap = openModal({title: 'Add customer', sub: 'Marketplace: an app customer who books and pays in the WashKrew app.', body: form});
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const number = phone.querySelector('input').value;
      if (!checkForm(form, [{el: name, ok: name.value.trim().length >= 2, message: 'Enter the customer’s full name.'},
        {el: phone.querySelector('input'), ok: validMobile(number), message: 'Enter a 10-digit mobile number starting with 6, 7, 8 or 9.'}])) { status.textContent = ''; return; }
      const error = await submit(wrap, save, status, async () => {
        const r = await call('createAdminCustomer', {name: name.value.trim(), phone: tenDigits(number)});
        closeModal();
        toast(r.invited ? `${name.value.trim()} is added. Their customer account is ready the first time they sign in to the app with +91 ${tenDigits(number)}.`
          : `${name.value.trim()} is added. They can sign in to the app with +91 ${tenDigits(number)}.`);
        onCustomerAdded?.({...r, phone: tenDigits(number)});
      });
      if (error) markServerError(form, error.message, {'name': name, 'mobile|phone|number': phone.querySelector('input')});
    });
  }

  function addCaptain() {
    const model = getModel(), societies = getSocieties() ?? [];
    const v = {employment: model, payoutMethod: 'upi', societyIds: [], areas: []};
    const name = h('input', {type: 'text', maxlength: 80, autocomplete: 'off'}), phone = phoneInput();
    const emp = h('div', {class: 'mode-toggle small-toggle', role: 'group', 'aria-label': 'Employment'});
    const areaBox = h('div'), payBox = h('div');
    const status = h('p', {role: 'status', 'aria-live': 'polite'}), save = h('button', {type: 'submit', class: 'primary'}, 'Add and approve Captain');
    // Any number of areas, shown as chips. Suggestions after 3 letters: our societies, places
    // used before (other Captains' areas and earlier Google picks), then Google Maps.
    const radius = h('select', {'aria-label': 'Radius'}, h('option', {value: ''}, 'Captain chooses in the app'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(k => h('option', {value: k}, `${k} km`)));
    const chips = h('div', {class: 'chips picked-chips'});
    const search = placeField({call, label: 'Societies or areas they work in', placeholder: 'Search society, building or area', required: true, societies: () => societies, saved: getPlaces,
      hint: 'Type 3 letters, pick a suggestion or press Enter. Add as many as you need.',
      onPick: p => {
        if (p.kind === 'society' && p.societyId) { if (!v.societyIds.includes(p.societyId)) v.societyIds = [...v.societyIds, p.societyId]; }
        else {
          const label = [p.name, p.area && p.area !== p.name ? p.area : null].filter(Boolean).join(', ').slice(0, 120);
          if (!v.areas.some(a => a.label.toLowerCase() === label.toLowerCase())) v.areas = [...v.areas, {label, latitude: p.latitude, longitude: p.longitude, city: p.city || search.city || ''}];
        }
        search.clear(); paintChips(); paintRadius(); search.input.focus();
      }});
    const paintChips = () => {
      const remove = fn => e => { e.preventDefault(); fn(); paintChips(); paintRadius(); };
      chips.replaceChildren(...v.societyIds.map(id => { const x = societies.find(s => s.id === id); return h('span', {class: 'chip picked'}, x?.name ?? id, h('b', {}, 'WashKrew'), h('button', {type: 'button', 'aria-label': 'Remove ' + (x?.name ?? id), onclick: remove(() => { v.societyIds = v.societyIds.filter(i => i !== id); })}, '✕')); }),
        ...v.areas.map(a => h('span', {class: 'chip picked area'}, a.label, h('b', {}, Number.isFinite(a.latitude) ? 'On map' : 'Typed'), h('button', {type: 'button', 'aria-label': 'Remove ' + a.label, onclick: remove(() => { v.areas = v.areas.filter(x => x !== a); })}, '✕'))));
      chips.hidden = !chips.children.length;
    };
    const radiusBox = h('div');
    const paintRadius = () => {
      const mapped = v.areas.some(a => Number.isFinite(a.latitude)) || v.societyIds.some(id => societies.find(x => x.id === id)?.mapped);
      radiusBox.replaceChildren(...(v.employment === 'payroll' ? [] : [h('label', {class: 'field'}, 'Radius around the first mapped place', radius, h('small', {}, mapped ? 'Jobs within this distance reach them.' : 'They confirm the exact spot on the map in the Captain app before going online.'))]));
    };
    areaBox.append(search.el, chips, radiusBox);
    const paintEmp = () => emp.replaceChildren(...[['marketplace', 'Marketplace'], ['payroll', 'Payroll']].map(([k, t]) => h('button', {type: 'button', 'aria-pressed': String(v.employment === k), onclick: () => { v.employment = k; paintEmp(); paintRadius(); }}, t)));
    const upi = h('input', {type: 'text', maxlength: 100, autocomplete: 'off', placeholder: 'name@bank'});
    const account = h('input', {type: 'text', inputmode: 'numeric', maxlength: 22, autocomplete: 'off'}), ifsc = h('input', {type: 'text', maxlength: 11, autocomplete: 'off', placeholder: 'Optional'});
    const upiField = star(field('UPI ID', upi)), accountField = star(field('Account number', account)), ifscField = field('IFSC', ifsc);
    const payToggle = h('div', {class: 'segmented', role: 'group', 'aria-label': 'Payout method'});
    const paintPay = () => {
      payToggle.replaceChildren(...[['upi', 'UPI'], ['bank', 'Bank account']].map(([k, t]) => h('button', {type: 'button', 'aria-pressed': String(v.payoutMethod === k), onclick: () => { v.payoutMethod = k; paintPay(); }}, t)));
      payBox.replaceChildren(h('h3', {}, 'Payout details'), payToggle, v.payoutMethod === 'upi' ? upiField : h('div', {class: 'two'}, accountField, ifscField));
    };
    // Optional ID photos. They are stored privately with the Captain's record (kyc/…), like the
    // photos a Captain uploads in the app, and removed with it.
    const files = {};
    const docs = h('div', {class: 'doc-grid'}, DOCUMENTS.map(([kind, label]) => {
      const input = h('input', {type: 'file', accept: 'image/*', 'aria-label': label});
      const state = h('small', {class: 'muted'}, 'Optional');
      const tile = h('label', {class: 'doc-tile'}, h('span', {class: 'doc-ico', 'aria-hidden': 'true'}, kind === 'selfie' ? '☺' : '▤'), h('strong', {}, label), state, input);
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) { delete files[kind]; state.textContent = 'Optional'; tile.classList.remove('done'); return; }
        state.textContent = 'Preparing…';
        try { files[kind] = await toJpeg(file); state.textContent = '✓ ' + file.name.slice(0, 28); tile.classList.add('done'); tile.classList.remove('invalid'); }
        catch (e) { delete files[kind]; input.value = ''; state.textContent = e.message; tile.classList.remove('done'); tile.classList.add('invalid'); }
      });
      return tile;
    }));
    const checked = h('input', {type: 'checkbox'});
    const nameField = star(field('Full name', name)), phoneField = star(field('Mobile number', phone, 'They sign in to the Captain app with this number.'));
    const identity = h('label', {class: 'check confirm-id'}, checked, h('span', {}, 'I have checked this person’s identity and payout details myself.', h('span', {class: 'req', 'aria-hidden': 'true'}, ' *'), h('small', {class: 'muted'}, 'They are approved straight away and skip the photo application in the app.')));
    paintEmp(); paintChips(); paintRadius(); paintPay();
    const form = h('form', {class: 'people-form', novalidate: true},
      h('div', {class: 'two'}, nameField, phoneField),
      h('div', {class: 'employment-row'}, h('strong', {}, 'Employment'), emp, h('small', {class: 'muted'}, 'Payroll: salaried, gets planned jobs. Marketplace: takes app bookings nearby.')),
      areaBox, payBox,
      h('h3', {}, 'ID documents ', h('span', {class: 'muted small'}, '(optional)')), docs,
      identity,
      h('p', {class: 'muted small'}, h('span', {class: 'req'}, '*'), ' Required'),
      h('div', {class: 'actions'}, save, h('button', {type: 'button', onclick: closeModal}, 'Cancel')), status);
    const wrap = openModal({title: 'Add Captain', sub: 'Approved straight away. No application needed in the Captain app.', body: form, wide: true});
    const fieldFor = {name, phone: phone.querySelector('input'), area: search.input, upi, account, ifsc, identity: checked};
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const {problems, request} = captainRequest({...v, name: name.value, phone: phone.querySelector('input').value, radiusKm: radius.value,
        upi: upi.value, accountNumber: account.value, ifsc: ifsc.value, identityChecked: checked.checked});
      if (!checkForm(form, problems.map(p => ({el: fieldFor[p.field], ok: false, message: p.message})))) { status.className = 'error-text'; status.textContent = problems.length === 1 ? 'Fix the field marked in red.' : `Fix the ${problems.length} fields marked in red.`; return; }
      const kinds = Object.keys(files);
      const error = await submit(wrap, save, status, async () => {
        if (kinds.length) {
          if (!upload) throw Error('Uploads are not available right now. Add the Captain without documents, or try again.');
          status.textContent = 'Uploading documents…';
          const {kycKey} = await call('createAdminCaptain', {prepare: true, phone: request.phone});
          for (const kind of kinds) await upload(`kyc/${kycKey}/${kind}.jpg`, files[kind]);
          status.textContent = 'Saving…';
        }
        const r = await call('createAdminCaptain', {...request, documents: kinds});
        closeModal();
        toast(r.invited
          ? `${request.name} is added and approved as a ${request.employment === 'payroll' ? 'Payroll' : 'Marketplace'} Captain. You can plan jobs for them now; they see them when they sign in to the Captain app with +91 ${request.phone}.`
          : `${request.name} is added and approved as a ${request.employment === 'payroll' ? 'Payroll' : 'Marketplace'} Captain.`);
        onCaptainAdded?.(r);
      });
      if (error) markServerError(form, error.message, {'the name': name, 'mobile|phone number': phone.querySelector('input'), 'area|societ': search.input, 'upi': upi, 'account number': account, 'ifsc': ifsc, 'identity': checked});
    });
  }
  return {addCustomer, addCaptain, close: closeModal};
}
