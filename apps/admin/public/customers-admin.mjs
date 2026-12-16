// 10 Dec 2026 (Aman): "Find a customer" is the admin home page.
// Three ways to find someone: everyone registered, by phone number, or by locality
// (pick a society/area and see everyone registered there). Click a row for details.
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
const rupees = p => typeof p === 'number' ? '₹' + (p / 100).toLocaleString('en-IN', {maximumFractionDigits: 0}) : '—';
const when = t => t ? new Intl.DateTimeFormat('en-IN', {dateStyle: 'medium', timeZone: 'Asia/Kolkata'}).format(t) : '—';
const initials = n => (n || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || '?';
const phoneText = p => { const d = String(p ?? '').replace(/\D/g, ''); return d.length >= 12 && d.startsWith('91') ? `+91 ${d.slice(2, 7)} ${d.slice(7)}` : (p || '—'); };
const waLink = p => 'https://wa.me/' + String(p ?? '').replace(/\D/g, '');
// 14 Dec 2026 (Aman): colour-coded statuses. Green done/active, amber in progress or paused,
// red needs attention, blue booked, grey closed.
export const STATUS_TONE = {active: 's-good', paused: 's-wait', stopped: 's-off', pendingPayment: 's-wait', paid: 's-info', planned: 's-info', onTheWay: 's-wait', washing: 's-wait',
  photosReady: 's-good', approved: 's-good', completed: 's-good', cancelled: 's-off', expired: 's-off', disputed: 's-bad', missed: 's-bad'};
const CUSTOMER_STATUS = {active: 'Active', paused: 'Paused', stopped: 'Stopped'};
const STATUS = {pendingPayment: 'Awaiting payment', paid: 'Booked', onTheWay: 'On the way', washing: 'Washing', photosReady: 'Photos sent', approved: 'Done', cancelled: 'Cancelled', disputed: 'Disputed', planned: 'Planned', missed: 'Missed'};

export function initCustomers({call, message, root, getModel = () => null, onAdd = null}) {
  let mode = 'all', locality = '', phone = '', nameQuery = '', data = null, seq = 0, timer = null, drawer = null;

  async function load(extra = {}) {
    const n = ++seq, digits = phone.replace(/\D/g, '');
    const query = mode === 'phone' ? (digits.length >= 3 ? {phone} : {}) : mode === 'locality' ? (locality ? {locality} : {}) : (nameQuery ? {query: nameQuery} : {});
    try {
      const model = getModel();
      const r = await call('listAdminCustomers', {...query, ...extra, ...(model ? {model} : {})});
      if (n !== seq) return;
      data = extra.offset ? {...r, customers: [...(data?.customers ?? []), ...r.customers]} : r;
      render();
    } catch (e) { if (n === seq) message(e.message || 'Customers could not be loaded.', true); }
  }

  function kpis() {
    const d = data;
    const tile = (label, value, href, cls) => h(href ? 'a' : 'div', {class: 'kpi' + (cls ? ' ' + cls : ''), href}, h('small', {}, label), h('strong', {}, value ?? '—'));
    const n = v => v?.toLocaleString('en-IN');
    // 15 Dec 2026 (Aman: "I am working in Customers and it is getting added in Captains"): this
    // page shows customers only. Captain numbers live on Home and Captains.
    if (getModel() === 'payroll') return h('div', {class: 'kpis'},
      tile('All customers', n(d?.total)), tile('Joined in the app', n(d?.appCustomers ?? 0)),
      tile('Added by us', n(d?.offlineCustomers ?? 0)), tile('Localities', n(d?.localities?.length)));
    return h('div', {class: 'kpis'},
      tile('App customers', n(d?.total)), tile('Localities', n(d?.localities?.length)));
  }

  function controls() {
    const seg = (id, label) => h('button', {type: 'button', 'aria-pressed': String(mode === id), onclick: () => { mode = id; nameQuery = ''; if (id !== 'locality') locality = ''; render(); load(); if (id === 'phone') root.querySelector('#customer-phone')?.focus(); }}, label);
    const box = h('div', {class: 'card'}, h('div', {class: 'segmented', role: 'group', 'aria-label': 'Find customers by'},
      seg('all', 'All customers'), seg('phone', 'Phone number'), seg('locality', 'Locality')));
    if (mode === 'phone') {
      const input = h('input', {id: 'customer-phone', type: 'tel', inputmode: 'tel', autocomplete: 'off', placeholder: '98765 43210', value: phone, 'aria-label': 'Phone number'});
      input.addEventListener('input', () => { phone = input.value; clearTimeout(timer); timer = setTimeout(() => load(), 250); });
      box.append(h('div', {class: 'search-big'}, h('span', {}, '+91'), input), h('p', {class: 'muted'}, 'Type any 3 or more digits.'));
    }
    if (mode === 'locality') {
      const list = data?.localities ?? [];
      const filter = h('input', {type: 'search', placeholder: 'Filter localities', 'aria-label': 'Filter localities'});
      const chips = h('div', {class: 'chips'});
      const paint = () => {
        const f = filter.value.trim().toLowerCase();
        chips.replaceChildren(...list.filter(l => !f || l.name.toLowerCase().includes(f)).map(l =>
          h('button', {type: 'button', class: 'chip', 'aria-pressed': String(locality.toLowerCase() === l.name.toLowerCase()), onclick: () => { locality = l.name; render(); load(); }}, l.name, h('b', {}, String(l.count)))));
        if (!chips.children.length) chips.append(h('p', {class: 'muted'}, list.length ? 'No locality matches.' : 'No saved addresses yet.'));
      };
      filter.addEventListener('input', paint); paint();
      box.append(h('div', {style: 'max-width:360px'}, filter), chips);
    }
    return box;
  }

  function results() {
    const box = h('div', {class: 'card', style: 'margin-top:16px'});
    if (mode === 'locality' && !locality) { box.append(h('div', {class: 'empty'}, h('h2', {}, 'Choose a locality'), h('p', {}, 'Everyone registered there will show up here.'))); return box; }
    if (mode === 'phone' && phone.replace(/\D/g, '').length < 3) { box.append(h('div', {class: 'empty'}, h('h2', {}, 'Search by phone number'), h('p', {}, 'Start typing the number above.'))); return box; }
    if (!data) { box.append(h('div', {class: 'loader'}, h('span', {class: 'spin'}), h('span', {}, 'Loading customers…'))); return box; }
    const title = mode === 'locality' ? `${data.matched} in ${locality}` : mode === 'phone' || nameQuery ? `${data.matched} match${data.matched === 1 ? '' : 'es'}${nameQuery ? ` for “${nameQuery}”` : ''}` : `${data.matched} customers`;
    box.append(h('div', {class: 'results-head'}, h('h2', {style: 'margin:0'}, title), data.truncated ? h('small', {}, 'Showing the newest 5,000 app customers.') : null));
    if (!data.customers.length) { box.append(h('div', {class: 'empty'}, h('p', {}, 'No customers found.'))); return box; }
    const body = h('tbody', {}, data.customers.map(c => {
      const row = h('tr', {class: 'clickable', tabindex: '0', 'data-id': c.id, onclick: () => open(c), onkeydown: e => { if (e.key === 'Enter') open(c); }},
        h('td', {}, h('div', {class: 'who'}, h('span', {class: 'avatar'}, initials(c.name)), h('div', {}, h('strong', {}, c.name || 'No name'), h('small', {}, phoneText(c.phone))))),
        h('td', {class: 'hide-sm'}, c.localities.join(', ') || h('span', {class: 'muted'}, '—')),
        h('td', {}, h('span', {class: 'tag ' + c.kind}, c.kind === 'offline' ? 'Offline' : 'App')),
        h('td', {}, h('span', {class: 'status ' + (STATUS_TONE[c.status ?? 'active'] ?? 's-info')}, CUSTOMER_STATUS[c.status ?? 'active'] ?? c.status)),
        h('td', {class: 'hide-sm'}, when(c.createdAt)));
      return row;
    }));
    box.append(h('table', {class: 'grid'}, h('thead', {}, h('tr', {}, h('th', {}, 'Customer'), h('th', {class: 'hide-sm'}, 'Locality'), h('th', {}, 'Type'), h('th', {}, 'Status'), h('th', {class: 'hide-sm'}, 'Joined'))), body));
    if (data.nextOffset) box.append(h('button', {type: 'button', style: 'margin-top:12px', onclick: () => load({offset: data.nextOffset})}, 'Show more'));
    return box;
  }

  async function open(c) {
    close();
    for (const r of root.querySelectorAll('tr[data-id]')) r.setAttribute('aria-selected', String(r.dataset.id === c.id));
    const panel = h('aside', {class: 'drawer', role: 'dialog', 'aria-label': 'Customer details'});
    const shut = h('button', {type: 'button', 'aria-label': 'Close', onclick: close}, '✕');
    panel.append(h('div', {class: 'drawer-head'}, h('div', {class: 'who'}, h('span', {class: 'avatar'}, initials(c.name)), h('div', {}, h('h2', {style: 'margin:0'}, c.name || 'No name'), h('small', {}, phoneText(c.phone)))), shut),
      h('div', {class: 'row-actions'}, h('a', {class: 'button', href: 'tel:' + c.phone}, 'Call'), h('a', {class: 'button wa', href: waLink(c.phone), target: '_blank', rel: 'noopener'}, 'WhatsApp')),
      h('p', {class: 'muted'}, 'Loading…'));
    drawer = panel; document.body.append(panel);
    const onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey); panel._off = () => document.removeEventListener('keydown', onKey);
    shut.focus();
    try {
      const d = await call('getAdminCustomer', {id: c.id, kind: c.kind});
      if (drawer !== panel) return;
      panel.lastChild.remove();
      const cu = d.customer, facts = h('div', {class: 'facts'});
      const fact = (label, value) => h('div', {class: 'fact'}, h('small', {}, label), h('span', {}, value || '—'));
      facts.append(fact('Type', cu.kind === 'offline' ? (cu.appLinked ? 'Payroll · uses the Customer app' : 'Offline (payroll)') : 'App customer'), fact('Joined', when(cu.createdAt)));
      if (cu.kind === 'offline') facts.append(fact('Monthly package', rupees(cu.monthlyPricePaise)), fact('Started', cu.startDate), fact('Flat', [cu.tower, cu.flat].filter(Boolean).join(' ')), fact('Status', h('span', {class: 'status ' + (STATUS_TONE[cu.status] ?? 's-info')}, CUSTOMER_STATUS[cu.status] ?? cu.status)));
      else facts.append(fact('Email', cu.email), fact('Free washes left', String(cu.freeWashes ?? 0)));
      panel.append(facts);
      const places = cu.places ?? (cu.localities.length ? [{societyName: cu.localities[0], tower: cu.tower, floor: cu.flat}] : []);
      panel.append(h('h3', {}, 'Addresses'), places.length ? h('div', {}, places.map(p => h('div', {class: 'fact', style: 'margin-bottom:8px'}, h('strong', {}, p.societyName || '—'), h('small', {}, [p.area, p.city].filter(Boolean).join(', ')), h('small', {}, [p.tower && 'Tower ' + p.tower, p.floor && 'Floor ' + p.floor, p.parking && 'Parking ' + p.parking].filter(Boolean).join(' · '))))) : h('p', {class: 'muted'}, 'No saved address.'));
      if (cu.vehicles?.length) panel.append(h('h3', {}, 'Vehicles'), h('p', {}, cu.vehicles.map(v => [v.name, v.plate].filter(Boolean).join(' · ')).join(', ')));
      if (cu.notes) panel.append(h('h3', {}, 'Notes'), h('p', {}, cu.notes));
      panel.append(h('h3', {style: 'margin-top:16px'}, `Washes (${d.orders.length})`));
      panel.append(d.orders.length ? h('table', {class: 'grid'}, h('tbody', {}, d.orders.map(o => h('tr', {},
        h('td', {}, h('strong', {}, o.day ? when(Date.parse(o.day + 'T12:00:00+05:30')) : when(o.createdAt)), h('small', {style: 'display:block'}, [o.vehicleName, o.plate].filter(Boolean).join(' · '))),
        h('td', {}, h('span', {class: 'status ' + (STATUS_TONE[o.status] ?? '')}, STATUS[o.status] ?? o.status)),
        h('td', {style: 'text-align:right'}, rupees(o.pricePaise)))))) : h('p', {class: 'muted'}, 'No washes yet.'));
    } catch (e) { if (drawer === panel) panel.lastChild.textContent = e.message || 'Details could not be loaded.'; }
  }

  function close() {
    if (!drawer) return;
    drawer._off?.(); drawer.remove(); drawer = null;
    for (const r of root.querySelectorAll('tr[aria-selected=true]')) r.setAttribute('aria-selected', 'false');
  }

  function render() {
    const focused = document.activeElement?.id;
    root.replaceChildren(
      h('div', {class: 'page-head'}, h('div', {}, h('h1', {}, 'Customers'), h('p', {class: 'muted'}, 'Find anyone who has registered, by phone number or locality.')),
        onAdd ? h('div', {class: 'tools'}, h('button', {type: 'button', class: 'primary', onclick: onAdd}, '+ Add customer')) : null),
      kpis(), controls(), results());
    if (focused === 'customer-phone') { const i = root.querySelector('#customer-phone'); i?.focus(); i?.setSelectionRange(i.value.length, i.value.length); }
  }

  return {
    async show() { render(); await load(); },
    hide() { close(); clearTimeout(timer); seq++; data = null; root.replaceChildren(); },
    search(value) { const v = value.trim(); if (/\d/.test(v)) { mode = 'phone'; phone = v; nameQuery = ''; } else { mode = 'all'; nameQuery = v; } locality = ''; render(); return load(); },
    close,
  };
}
