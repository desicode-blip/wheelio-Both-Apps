// Payroll Captain mode in the admin portal (OP-PAYROLL), 7 Dec 2026, Aman.
// Plain-language guide: docs/v2/OP-PAYROLL.md. Server side: backend/firebase/functions/src/payroll.mjs.
//
// Tabs: Day planner, Customers, Payments due, Alerts, Settings and Captains.
// The operating-model switch sits above the tabs; the tabs only show in Payroll mode.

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

export function initPayroll({call, message, root}) {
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
  function hide() { generation++; clearInterval(alertTimer); root.hidden = true; put(root); }

  function render() {
    const payroll = overview.model === 'payroll';
    const body = h('div', {id: 'payroll-body'});
    put(root, 
      h('div', {className: 'heading'},
        h('div', {}, h('span', {className: 'eyebrow'}, 'OPERATIONS'), h('h2', {}, 'Operating model')),
        h('span', {className: 'badge ' + (payroll ? 'payroll' : ''), id: 'model-badge'}, payroll ? 'Payroll Captains' : 'Open marketplace')),
      modelSwitch(),
      payroll ? h('nav', {className: 'tabs', role: 'tablist'},
        ...[['planner', 'Day planner'], ['customers', 'Customers'], ['payments', 'Payments due'], ['alerts', 'Alerts'], ['settings', 'Settings and Captains']]
          .map(([id, label]) => h('button', {role: 'tab', 'aria-selected': String(tab === id), id: 'tab-' + id, onclick: () => { tab = id; render(); }}, label,
            id === 'alerts' ? h('span', {className: 'count', id: 'alert-count', hidden: true}) : null))) : null,
      payroll ? body : h('p', {className: 'muted'}, 'Switch to Payroll to plan jobs for salaried Captains, add customers yourself and collect monthly payments by UPI.'));
    if (!payroll) return;
    ({planner, customers, payments, alerts, settings})[tab](body);
    refreshAlertCount();
  }

  // ----- the switch -----
  function modelSwitch() {
    const payroll = overview.model === 'payroll', target = payroll ? 'marketplace' : 'payroll';
    const changes = target === 'payroll'
      ? ['Customers are added by admin; the app sign-up stays open but new jobs come from the planner.', 'Customers pay a fixed monthly package to the company UPI ID.', 'Payroll Captains get planned jobs only: no job offers, no per-job earnings, no penalties.', 'Jobs not finished by the end of the workday move to the next day and you are alerted.']
      : ['Customers book and pay in the app again.', 'Jobs are offered to nearby online Captains.', 'Planned payroll jobs that already exist stay as they are.'];
    const note = h('textarea', {maxlength: 500, placeholder: 'Why are you switching? (for the record)'});
    const box = h('div', {className: 'switch-confirm', hidden: true},
      h('h3', {}, `Switch to ${target === 'payroll' ? 'Payroll' : 'Marketplace'}?`), h('ul', {}, changes.map(c => h('li', {}, c))), field('Change note', note),
      h('div', {className: 'actions'},
        h('button', {className: 'primary', onclick: async () => {
          if (note.value.trim().length < 5) return message('Write a short change note first.', true);
          await run(() => call('setOperatingModel', {model: target, note: note.value.trim()}), `Switched to ${target === 'payroll' ? 'Payroll' : 'Marketplace'}.`);
          await show();
        }}, 'Confirm switch'),
        h('button', {onclick: () => { box.hidden = true; }}, 'Cancel')));
    return h('div', {className: 'model-switch'},
      h('p', {}, payroll ? 'Payroll mode is on. Captains marked as payroll see planned jobs only.' : 'Marketplace mode is on. Jobs are offered to nearby Captains.'),
      h('button', {id: 'switch-model', onclick: () => { box.hidden = false; }}, payroll ? 'Switch to Marketplace' : 'Switch to Payroll'), box);
  }

  // ----- day planner -----
  let plannerDay = todayIST();
  async function planner(body) {
    const date = h('input', {type: 'date', value: plannerDay, onchange: () => { plannerDay = date.value; planner(body); }});
    const prev = h('button', {onclick: () => { plannerDay = shift(plannerDay, -1); planner(body); }}, '‹ Previous day');
    const next = h('button', {onclick: () => { plannerDay = shift(plannerDay, 1); planner(body); }}, 'Next day ›');
    put(body, h('div', {className: 'tools'}, prev, date, next, h('span', {className: 'muted'}, 'Drag a job onto a Captain\'s hour. Drag it back to the left to unassign.')), h('p', {className: 'muted'}, 'Loading…'));
    let day;
    try { day = await call('getPayrollDay', {day: plannerDay}); }
    catch (e) { body.lastChild.textContent = e.message; return; }
    const end = overview.settings.workdayEndHour ?? 23;
    const hoursList = []; for (let x = 5; x < end; x++) hoursList.push(x);
    const drop = (el, captainId, hour) => {
      el.ondragover = e => { e.preventDefault(); el.classList.add('over'); };
      el.ondragleave = () => el.classList.remove('over');
      el.ondrop = async e => {
        e.preventDefault(); el.classList.remove('over');
        const orderId = e.dataTransfer.getData('text/plain'); if (!orderId) return;
        await run(() => call('assignPayrollJob', {orderId, captainId, plannedHour: hour ?? null}));
        planner(body);
      };
    };
    const card = job => {
      const status = jobStatus(job), movable = !job.arrivedAt && ['planned', 'onTheWay'].includes(job.status);
      const c = h('div', {className: 'job ' + status.cls, draggable: String(movable), dataset: {id: job.id}},
        h('strong', {}, `${job.customerName} · ${job.plate}`),
        h('small', {}, `${job.societyName}${job.tower ? ' · ' + job.tower : ''}${job.parking ? ' · ' + job.parking : ''}`),
        h('small', {}, `${hourLabel(job.startHour)} to ${hourLabel(job.endHour)} · ${WASH_NAMES[job.washKind] ?? job.washKind}`),
        h('span', {className: 'status'}, status.label), job.carriedFrom ? h('span', {className: 'status'}, 'Moved from yesterday') : null);
      c.ondragstart = e => e.dataTransfer.setData('text/plain', job.id);
      // Keyboard and phone fallback for drag and drop.
      if (movable) {
        const pick = h('select', {'aria-label': 'Assign to', onchange: async () => {
          await run(() => call('assignPayrollJob', {orderId: job.id, captainId: pick.value || null, plannedHour: pick.value ? job.startHour : null}));
          planner(body);
        }}, h('option', {value: ''}, 'Unassigned'), day.captains.filter(x => !x.onLeave).map(x => h('option', {value: x.id, selected: x.id === job.captainId}, x.name)));
        c.append(pick);
      }
      return c;
    };
    const unassigned = h('div', {className: 'unassigned'}, h('h3', {}, `Jobs to plan (${day.jobs.filter(j => !j.captainId && j.status === 'planned').length})`),
      day.jobs.filter(j => !j.captainId).sort((a, b) => a.startHour - b.startHour).map(card));
    drop(unassigned, null, null);
    const columns = day.captains.map(cap => {
      const leave = h('label', {className: 'check'}, h('input', {type: 'checkbox', checked: cap.onLeave, onchange: async e => {
        const r = await run(() => call('setPayrollLeave', {captainId: cap.id, day: plannerDay, onLeave: e.target.checked}));
        if (r?.reassigned) message(`${r.reassigned} job(s) moved to other Captains or the next day.`);
        planner(body);
      }}), h('span', {}, 'On leave'));
      const mine = day.jobs.filter(j => j.captainId === cap.id);
      const col = h('div', {className: 'captain-col' + (cap.onLeave ? ' leave' : '')}, h('div', {className: 'captain-head'}, h('strong', {}, cap.name), h('small', {}, `${mine.length} job(s)`), leave));
      for (const hour of hoursList) {
        const slot = h('div', {className: 'slot'}, h('small', {className: 'hour'}, hourLabel(hour)),
          mine.filter(j => (j.plannedHour ?? j.startHour) === hour).map(card));
        if (!cap.onLeave) drop(slot, cap.id, hour);
        col.append(slot);
      }
      return col;
    });
    put(body, body.firstChild,
      day.captains.length ? null : h('p', {className: 'notice'}, 'No payroll Captains yet. Mark an approved Captain as payroll in Settings and Captains.'),
      h('div', {className: 'planner'}, unassigned, h('div', {className: 'calendars'}, columns)));
  }
  const shift = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  function jobStatus(j) {
    if (j.finishedAt || ['photosReady', 'approved'].includes(j.status)) return {label: 'Done', cls: 'done'};
    if (j.status === 'missed') return {label: 'Missed, moved to next day', cls: 'missed'};
    if (j.status === 'washing') return {label: 'Washing', cls: 'active'};
    if (j.arrivedAt) return {label: 'Arrived', cls: 'active'};
    if (j.lateAlerted) return {label: 'Late (still counts today)', cls: 'late'};
    return j.captainId ? {label: 'Assigned', cls: 'assigned'} : {label: 'Not assigned', cls: ''};
  }

  // ----- customers -----
  async function customers(body) {
    put(body, h('div', {className: 'tools'}, h('button', {className: 'primary', onclick: () => customerForm(body)}, 'Add customer')), h('p', {className: 'muted'}, 'Loading…'));
    let list;
    try { list = (await call('listPayrollCustomers', {})).customers; }
    catch (e) { body.lastChild.textContent = e.message; return; }
    put(body, body.firstChild, list.length ? h('table', {className: 'grid'},
      h('thead', {}, h('tr', {}, ['Name', 'Flat', 'Vehicles', 'Days and time', 'Monthly', 'Status', ''].map(x => h('th', {}, x)))),
      h('tbody', {}, list.map(c => h('tr', {},
        h('td', {}, c.name, h('br'), h('small', {}, c.phone)),
        h('td', {}, [c.societyName, c.tower, c.flat].filter(Boolean).join(' · ')),
        h('td', {}, c.vehicles.map(v => v.plate).join(', ')),
        h('td', {}, WEEKDAYS.filter(([n]) => c.plan.weekdays.includes(n)).map(([, l]) => l).join(' '), h('br'), h('small', {}, `${hourLabel(c.plan.startHour)} to ${hourLabel(c.plan.endHour)}`)),
        h('td', {}, rupees(c.monthlyPricePaise)),
        h('td', {}, h('span', {className: 'status ' + c.status}, c.status)),
        h('td', {}, h('button', {onclick: () => customerForm(body, c)}, 'Edit'))))))
      : h('p', {className: 'empty'}, 'No customers yet. Add the first customer from Prestige High Fields.'));
  }

  function customerForm(body, c = null) {
    const v = c ?? {name: '', phone: '', societyId: overview.societies[0]?.id ?? '', societyName: '', tower: '', flat: '', notes: '', status: 'active',
      vehicles: [{plate: '', vehicleKind: 'car', parking: ''}], plan: {weekdays: [1, 3, 5], startHour: 7, endHour: 10, washKind: 'wetOutside'}, monthlyPricePaise: 99900, startDate: todayIST()};
    const input = (value, attrs = {}) => h('input', {type: 'text', value: value ?? '', ...attrs});
    const name = input(v.name, {maxlength: 80}), phone = input(v.phone.replace(/^\+91/, ''), {inputmode: 'tel', placeholder: '10-digit mobile'});
    const society = h('select', {}, overview.societies.map(s => h('option', {value: s.id, selected: s.id === v.societyId}, s.name)), h('option', {value: '', selected: !v.societyId}, 'Other (type below)'));
    const societyName = input(v.societyId ? '' : v.societyName, {placeholder: 'Society name, if not in the list'});
    const tower = input(v.tower), flat = input(v.flat), notes = h('textarea', {maxlength: 1000}, v.notes ?? '');
    const vehicleRows = h('div', {className: 'vehicles'});
    const addVehicle = (x = {plate: '', vehicleKind: 'car', parking: ''}) => {
      const row = h('div', {className: 'vehicle-row'}, input(x.plate, {placeholder: 'Number plate', 'aria-label': 'Number plate'}),
        h('select', {'aria-label': 'Vehicle type'}, ['car', 'hatchback', 'sedan', 'suv', 'bike'].map(k => h('option', {value: k, selected: k === x.vehicleKind}, k))),
        input(x.parking, {placeholder: 'Parking slot', 'aria-label': 'Parking slot'}), h('button', {type: 'button', onclick: () => row.remove()}, 'Remove'));
      vehicleRows.append(row);
    };
    v.vehicles.forEach(addVehicle);
    const days = WEEKDAYS.map(([n, l]) => h('label', {className: 'day'}, h('input', {type: 'checkbox', value: n, checked: v.plan.weekdays.includes(n)}), l));
    const hourSelect = sel => h('select', {}, Array.from({length: 20}, (_, i) => i + 4).map(x => h('option', {value: x, selected: x === sel}, hourLabel(x))));
    const start = hourSelect(v.plan.startHour), end = hourSelect(v.plan.endHour);
    const washKind = h('select', {}, [['wetOutside', 'Wet wash outside'], ['dryOutside', 'Dry wash (dusting)'], ['wetOutsideDryInside', 'Wet outside + dry inside']].map(([k, l]) => h('option', {value: k, selected: k === v.plan.washKind}, l)));
    const price = input((v.monthlyPricePaise / 100).toString(), {inputmode: 'decimal'}), startDate = h('input', {type: 'date', value: v.startDate});
    const status = h('select', {}, [['active', 'Active'], ['paused', 'Paused (travel)'], ['stopped', 'Stopped']].map(([k, l]) => h('option', {value: k, selected: k === v.status}, l)));
    const save = h('button', {className: 'primary', onclick: async () => {
      const data = {...(c ? {id: c.id} : {}), name: name.value, phone: phone.value, societyId: society.value || null, societyName: societyName.value, tower: tower.value, flat: flat.value, notes: notes.value,
        vehicles: [...vehicleRows.children].map(r => ({plate: r.children[0].value, vehicleKind: r.children[1].value, parking: r.children[2].value})).filter(x => x.plate.trim()),
        plan: {weekdays: days.map(d => d.firstChild).filter(x => x.checked).map(x => +x.value), startHour: +start.value, endHour: +end.value, washKind: washKind.value},
        monthlyPricePaise: Math.round(Number(price.value) * 100), startDate: startDate.value, status: status.value};
      await run(() => call('savePayrollCustomer', data), c ? 'Customer updated.' : 'Customer added. Their jobs appear in the planner on their wash days.');
      customers(body);
    }}, c ? 'Save changes' : 'Add customer');
    put(body, h('div', {className: 'form'}, h('h3', {}, c ? 'Edit customer' : 'Add customer'),
      h('div', {className: 'facts'}, field('Name', name), field('WhatsApp number', phone, 'Reminders and wash photos go to this number.'), field('Society', society), field('Other society', societyName), field('Tower', tower), field('Flat', flat)),
      h('h3', {}, 'Vehicles'), vehicleRows, h('button', {type: 'button', onclick: () => addVehicle()}, 'Add vehicle'),
      h('h3', {}, 'Monthly plan'), h('div', {className: 'days'}, days),
      h('div', {className: 'facts'}, field('From', start), field('To', end, 'The Captain should finish in this window. It still counts if done the same day.'), field('Wash', washKind), field('Monthly package (₹, paid in advance)', price), field('Start date', startDate), field('Status', status)),
      field('Notes for the Captain (gate pass, key, cover)', notes),
      h('div', {className: 'actions'}, save, h('button', {onclick: () => customers(body)}, 'Cancel'))));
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

  return {show, hide};
}
