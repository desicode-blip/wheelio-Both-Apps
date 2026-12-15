// 13 Dec 2026 (Aman): Captains page, borrowing the layout GPT drew (search by name, phone or
// Captain ID; locality, status and employment filters; one table with a Manage button) and
// adapted to our two business modes. The page follows the home-page master switch:
//   Marketplace: app Captains, service areas, who is online, today's jobs.
//   Payroll:     salaried Captains, their societies, today's planned and finished jobs.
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
const initials = n => (n || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || '?';
const phoneText = p => { const d = String(p ?? '').replace(/\D/g, ''); return d.length >= 12 && d.startsWith('91') ? `+91 ${d.slice(2, 7)} ${d.slice(7)}` : (p || '—'); };
const norm = v => String(v ?? '').trim().toLowerCase();
export const STATUS = {
  online: ['Online', 'ok', '●'], active: ['Active', 'ok', '✓'], invited: ['Not signed in yet', 'info', '✉'], paused: ['Paused', 'warn', 'Ⅱ'], underReview: ['Awaiting review', 'info', '◷'],
  changesRequested: ['Corrections asked', 'warn', '!'], notSubmitted: ['Not submitted', 'grey', '…'], deactivated: ['Deactivated', 'bad', '✕'],
};
const STATUS_FILTERS = [['all', 'All statuses'], ['working', 'Active (incl. online)'], ['invited', 'Not signed in yet'], ['online', 'Online now'], ['underReview', 'Awaiting review'],
  ['changesRequested', 'Corrections asked'], ['paused', 'Paused'], ['notSubmitted', 'Not submitted'], ['deactivated', 'Deactivated']];

/** Pure filter, exported for tests. */
export function filterCaptains(list, {q = '', locality = '', status = 'all', employment = 'all'} = {}) {
  const query = norm(q), digits = q.replace(/\D/g, '');
  return list.filter(c => {
    if (employment !== 'all' && c.employment !== employment) return false;
    if (status === 'working' ? !['active', 'online', 'invited'].includes(c.status) : status !== 'all' && c.status !== status) return false;
    if (locality && !c.localities.some(l => norm(l) === norm(locality))) return false;
    if (!query) return true;
    return norm(c.name).includes(query) || norm(c.code).includes(query) || norm(c.id) === query || (digits.length >= 3 && String(c.phone).replace(/\D/g, '').includes(digits));
  });
}

export function initCaptains({call, message, root, getModel, onManage}) {
  let data = null, seq = 0, timer = null;
  const filters = {q: '', locality: '', status: 'all', employment: getModel()};
  let lastModel = getModel();

  async function load() {
    const n = ++seq;
    if (!data) root.replaceChildren(h('div', {class: 'loader'}, h('span', {class: 'spin'}), h('span', {}, 'Loading Captains…')));
    try {
      const r = await call('listCaptainDirectory', {});
      if (n !== seq) return null;
      data = r; render(); return r;
    } catch (e) {
      if (n === seq) { root.replaceChildren(h('p', {class: 'muted'}, 'Captains could not be loaded.')); message(e.message || 'Captains could not be loaded.', true); }
      return null;
    }
  }

  function kpis(model) {
    const mine = (data?.captains ?? []).filter(c => c.employment === model);
    const count = f => mine.filter(f).length;
    const tile = (label, value, cls, onclick) => h(onclick ? 'button' : 'div', {class: 'kpi' + (cls ? ' ' + cls : ''), type: onclick ? 'button' : undefined, onclick}, h('small', {}, label), h('strong', {}, String(value)));
    const jump = status => () => { filters.status = status; filters.employment = model; render(); };
    if (model === 'payroll') {
      const jobs = mine.reduce((a, c) => a + c.today.total, 0), done = mine.reduce((a, c) => a + c.today.done, 0);
      return h('div', {class: 'kpis'},
        tile('Payroll Captains', count(c => ['active', 'online', 'paused', 'invited'].includes(c.status)), '', jump('all')),
        tile('Working today', count(c => c.today.total > 0)),
        tile('Jobs planned today', jobs), tile('Finished today', done, done && done === jobs ? 'ok-kpi' : ''));
    }
    const waiting = count(c => c.status === 'underReview');
    return h('div', {class: 'kpis'},
      tile('Online now', count(c => c.status === 'online'), '', jump('online')),
      tile('Active Captains', count(c => ['active', 'online'].includes(c.status)), '', jump('working')),
      tile('Awaiting review', waiting, waiting ? 'alert-kpi' : '', jump('underReview')),
      tile('Paused', count(c => c.status === 'paused'), '', jump('paused')));
  }

  function select(id, label, value, options, onchange) {
    const s = h('select', {id, 'aria-label': label}, options.map(([v, t]) => h('option', {value: v, selected: v === value}, t)));
    s.addEventListener('change', () => onchange(s.value));
    return h('div', {class: 'filter'}, h('label', {for: id}, label), s);
  }

  function render() {
    const model = getModel();
    if (model !== lastModel) { lastModel = model; filters.employment = model; filters.locality = ''; filters.status = 'all'; }
    const all = data?.captains ?? [];
    const localities = [...new Set(all.filter(c => filters.employment === 'all' || c.employment === filters.employment).flatMap(c => c.localities))].sort((a, b) => a.localeCompare(b));
    const search = h('input', {id: 'captain-search', type: 'search', autocomplete: 'off', placeholder: 'Name, phone number or Captain ID', value: filters.q, 'aria-label': 'Find a Captain'});
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { filters.q = search.value; renderTable(); }, 120); });
    const filterCard = h('div', {class: 'card filters-card'},
      h('div', {class: 'filters-top'},
        h('div', {class: 'filter grow'}, h('label', {for: 'captain-search'}, 'Find a Captain'), h('div', {class: 'search-field'}, search)),
        select('captain-locality', model === 'payroll' ? 'Society or locality' : 'Locality or service area', filters.locality,
          [['', model === 'payroll' ? 'All societies & localities' : 'All localities & areas'], ...localities.map(l => [l, l])], v => { filters.locality = v; renderTable(); })),
      h('div', {class: 'filters-row'},
        select('captain-status', 'Status', filters.status, STATUS_FILTERS, v => { filters.status = v; renderTable(); }),
        select('captain-employment', 'Employment', filters.employment, [['all', 'All employment'], ['marketplace', 'Marketplace'], ['payroll', 'Payroll']], v => { filters.employment = v; render(); })),
      h('div', {id: 'captain-table'}));
    root.replaceChildren(kpis(model), filterCard);
    if (data?.capped) root.append(h('p', {class: 'notice'}, 'Showing the first 1,000 Captains.'));
    renderTable();
  }

  function renderTable() {
    const box = root.querySelector('#captain-table'); if (!box) return;
    const model = getModel(), payroll = model === 'payroll', showEmployment = filters.employment === 'all';
    const rows = filterCaptains(data?.captains ?? [], filters);
    const head = h('tr', {}, h('th', {}, 'Captain'), h('th', {class: 'hide-sm'}, payroll ? 'Society' : 'Service area'), h('th', {}, 'Status'),
      showEmployment && h('th', {class: 'hide-sm'}, 'Employment'), h('th', {class: 'hide-sm'}, payroll ? 'Today’s jobs' : 'Today'), h('th', {}, h('span', {class: 'sr-only'}, 'Actions')));
    const body = h('tbody', {}, rows.map(c => {
      const [label, tone, icon] = STATUS[c.status] ?? [c.status, 'grey', '•'];
      const today = payroll ? (c.today.total ? `${c.today.total} planned · ${c.today.done} done` : 'No jobs') : `${c.today.total} job${c.today.total === 1 ? '' : 's'}`;
      const manage = h('button', {type: 'button', class: 'manage', onclick: () => onManage(c)}, 'Manage');
      const tr = h('tr', {class: 'clickable', 'data-id': c.id},
        h('td', {}, h('div', {class: 'who'}, h('span', {class: 'avatar sq'}, initials(c.name)), h('div', {}, h('strong', {}, c.name || 'Unnamed Captain'), h('small', {}, `${c.code} · ${phoneText(c.phone)}`)))),
        h('td', {class: 'hide-sm'}, c.area || h('span', {class: 'muted'}, 'Not set'), c.radiusKm && !payroll ? h('small', {class: 'block muted'}, `${c.radiusKm} km radius`) : null),
        h('td', {}, h('span', {class: 'pill ' + tone}, h('span', {'aria-hidden': 'true'}, icon), label)),
        showEmployment && h('td', {class: 'hide-sm'}, h('span', {class: 'pill ' + (c.employment === 'payroll' ? 'payroll' : 'info')}, c.employment === 'payroll' ? 'Payroll' : 'Marketplace')),
        h('td', {class: 'hide-sm'}, today),
        h('td', {class: 'right'}, manage));
      tr.addEventListener('click', e => { if (e.target !== manage) onManage(c); });
      return tr;
    }));
    const empty = !rows.length && h('div', {class: 'empty'}, h('h2', {}, data?.captains?.length ? 'No Captains match' : 'No Captains yet'),
      h('p', {}, data?.captains?.length ? 'Clear the search or change the filters.' : payroll ? 'Approve a Captain, then mark them Payroll from Manage.' : 'Captains appear here when they register in the Captain app.'));
    box.replaceChildren(h('div', {class: 'results-head'}, h('small', {class: 'muted'}, `${rows.length} of ${(data?.captains ?? []).length} Captains`)),
      rows.length ? h('div', {class: 'table-wrap'}, h('table', {class: 'grid captains-table'}, h('thead', {}, head), body)) : empty);
  }

  return {load, render, get data() { return data; }, reset() { data = null; seq++; }};
}
