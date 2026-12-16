// 14 Dec 2026 (Aman): the admin Home page, after GPT's new admin portal (Operations overview):
// master business-mode switch, KPIs, today's jobs, things that need you, and quick actions
// (Add customer, Add Captain, find a customer). Follows the Marketplace / Payroll switch.
// Server: getAdminHome in backend/firebase/functions/src/admin-people.mjs.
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
const n = v => Number.isFinite(v) ? v.toLocaleString('en-IN') : '—';
const rupees = p => '₹' + ((p ?? 0) / 100).toLocaleString('en-IN', {maximumFractionDigits: 0});
const hour = x => { if (!Number.isInteger(x)) return '—'; const y = x % 24; return `${y % 12 || 12} ${y < 12 ? 'AM' : 'PM'}`; };
const dayText = d => d ? new Intl.DateTimeFormat('en-IN', {weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC'}).format(new Date(d + 'T00:00:00Z')) : '';
export const JOB_STATES = {unassigned: ['Needs a Captain', 'warn'], assigned: ['Assigned', 'info'], active: ['In progress', 'info'], done: ['Done', 'ok'], problem: ['Problem', 'bad'], cancelled: ['Cancelled', 'grey']};

/** Things that need the admin, from Home data and the menu counts. Pure, exported for tests. */
export function alertItems(model, data, counts = {}) {
  const c = data?.counts ?? {};
  const items = [];
  const add = (show, label, detail, href, tone = 'warn') => { if (show) items.push({label, detail, href, tone}); };
  add(c.unassigned > 0, `${c.unassigned} job${c.unassigned === 1 ? '' : 's'} today without a Captain`, model === 'payroll' ? 'Plan them in the day planner.' : 'Paid bookings no Captain has taken yet.', model === 'payroll' ? '#/payroll' : '#home-jobs', 'bad');
  add(c.problems > 0, `${c.problems} job${c.problems === 1 ? '' : 's'} today with a problem`, 'Missed or disputed.', model === 'payroll' ? '#/payroll' : '#/reports', 'bad');
  add(c.awaitingReview > 0, `${c.awaitingReview} Captain application${c.awaitingReview === 1 ? '' : 's'} to review`, 'Approve or ask for corrections.', '#/captains');
  if (model === 'payroll') {
    add(c.payrollAlerts > 0, `${c.payrollAlerts} unread payroll alert${c.payrollAlerts === 1 ? '' : 's'}`, 'Late jobs, can’t-do and moved jobs.', '#/payroll');
    add(c.paymentsDue > 0, `${c.paymentsDue} customer${c.paymentsDue === 1 ? '' : 's'} still to pay this month`, `${rupees(c.paymentsDuePaise)} due. Send WhatsApp reminders.`, '#/payroll');
  } else {
    add(counts.reports > 0, `${counts.reports} wash problem${counts.reports === 1 ? '' : 's'} to decide`, 'Customer reports about a wash.', '#/reports', 'bad');
    add(counts.refunds > 0, `${counts.refunds} refund request${counts.refunds === 1 ? '' : 's'}`, 'Awaiting review.', '#/refunds');
    add(counts.selfies > 0, `${counts.selfies} selfie check${counts.selfies === 1 ? '' : 's'}`, 'Job selfies that need a person.', '#/selfies');
  }
  // Added from the portal, waiting for their first SMS sign-in (then their account opens by itself).
  add(c.invitedCaptains > 0, `${c.invitedCaptains} added Captain${c.invitedCaptains === 1 ? '' : 's'} not signed in yet`, 'Approved and on the planner already. Ask them to sign in to the Captain app with their number to see their jobs.', '#/captains', 'info');
  add(counts.deletions > 0, `${counts.deletions} account deletion request${counts.deletions === 1 ? '' : 's'}`, 'Call the registered number to confirm.', '#/deletions');
  return items;
}

export function initHome({call, message, root, switchRoot, getModel, getCounts = () => ({}), onAddCustomer, onAddCaptain, onFind}) {
  let data = null, seq = 0, filter = 'all';

  async function load() {
    const n = ++seq;
    if (!data) paint();
    try {
      const r = await call('getAdminHome', {});
      if (n !== seq) return null;
      data = r; paint(); return r;
    } catch (e) {
      if (n === seq) { message(e.message || 'Home could not be loaded.', true); paint(e.message || 'Home could not be loaded.'); }
      return null;
    }
  }

  function head() {
    const payroll = getModel() === 'payroll';
    return h('div', {class: 'page-head'},
      h('div', {}, h('p', {class: 'eyebrow'}, 'Operations overview'), h('h1', {}, 'Home'),
        h('p', {class: 'muted'}, data?.today ? `${dayText(data.today)} · ${payroll ? 'Payroll: salaried Captains, planned jobs' : 'Marketplace: customers book in the app'}` : 'Today at a glance.')),
      h('div', {class: 'tools'},
        h('button', {type: 'button', onclick: onAddCaptain}, '+ Add Captain'),
        h('button', {type: 'button', class: 'primary', onclick: onAddCustomer}, '+ Add customer')));
  }

  function kpis() {
    const c = data?.counts ?? {}, payroll = getModel() === 'payroll';
    const tile = (label, value, sub, href, cls) => h('a', {class: 'kpi home-kpi' + (cls ? ' ' + cls : ''), href}, h('small', {}, label), h('strong', {}, value), h('span', {class: 'kpi-sub'}, sub));
    if (!data) return h('div', {class: 'kpis'}, ['Customers', 'Captains', 'Today’s jobs', payroll ? 'Payments due' : 'To review'].map(l => h('div', {class: 'kpi home-kpi'}, h('small', {}, l), h('strong', {}, '…'))));
    return h('div', {class: 'kpis'},
      tile(payroll ? 'Payroll customers' : 'App customers', n(c.customers), payroll ? 'Active monthly packages' : 'Registered in the app', '#/customers'),
      tile(payroll ? 'Payroll Captains' : 'Active Captains', n(c.captains), payroll ? (c.paused ? `${c.paused} paused` : 'Ready for planned jobs') : `${n(c.online)} online now`, '#/captains'),
      tile('Today’s jobs', n(c.jobs), `${n(c.done)} done · ${n(c.active)} on the way or washing`, '#home-jobs'),
      payroll ? tile('Payments due', n(c.paymentsDue), rupees(c.paymentsDuePaise) + ' outstanding', '#/payroll', c.paymentsDue ? 'alert-kpi' : '')
        : tile('Captains to review', n(c.awaitingReview), 'Applications waiting', '#/captains', c.awaitingReview ? 'alert-kpi' : ''));
  }

  function alerts() {
    const items = data ? alertItems(getModel(), data, getCounts()) : [];
    const box = h('section', {class: 'card home-alerts', 'aria-labelledby': 'home-alerts-title'}, h('div', {class: 'card-head'}, h('h2', {id: 'home-alerts-title', style: 'margin:0'}, 'Needs you')));
    if (!data) box.append(h('div', {class: 'loader'}, h('span', {class: 'spin'})));
    else if (!items.length) box.append(h('div', {class: 'all-clear'}, h('span', {'aria-hidden': 'true'}, '✓'), h('div', {}, h('strong', {}, 'All clear'), h('small', {}, 'Nothing is waiting for you right now.'))));
    else box.append(h('ul', {class: 'alert-list'}, items.map(i => h('li', {}, h('a', {href: i.href, class: 'alert-item ' + i.tone, onclick: i.href === '#home-jobs' ? jumpToJobs : undefined},
      h('span', {class: 'dot', 'aria-hidden': 'true'}), h('span', {}, h('strong', {}, i.label), h('small', {}, i.detail)), h('span', {class: 'go', 'aria-hidden': 'true'}, '›'))))));
    return box;
  }

  function quick() {
    const payroll = getModel() === 'payroll';
    const act = (icon, title, text, onclick, href) => h(href ? 'a' : 'button', {type: href ? undefined : 'button', class: 'quick-action', href, onclick}, h('span', {class: 'qa-ico', 'aria-hidden': 'true'}, icon), h('span', {}, h('strong', {}, title), h('small', {}, text)));
    return h('section', {class: 'card', 'aria-labelledby': 'home-quick-title'}, h('h2', {id: 'home-quick-title'}, 'Quick actions'),
      h('div', {class: 'quick-grid'},
        act('+', 'Add customer', payroll ? 'Offline customer with a monthly plan' : 'Sets up their app account by phone', onAddCustomer),
        act('★', 'Add Captain', 'Approved straight away, no app application', onAddCaptain),
        act('⌕', 'Find a customer', 'By phone number, name or locality', onFind),
        payroll ? act('▦', 'Day planner', 'Plan today’s jobs for your Captains', null, '#/payroll') : act('₹', 'Pricing', 'Wash prices by area', null, '#/pricing')));
  }

  function jumpToJobs(e) { e?.preventDefault(); root.querySelector('#home-jobs')?.scrollIntoView({behavior: 'smooth', block: 'start'}); }

  function jobs() {
    const box = h('section', {class: 'card', id: 'home-jobs', 'aria-labelledby': 'home-jobs-title'});
    const payroll = getModel() === 'payroll';
    const all = data?.jobs ?? [];
    const groups = [['all', 'All'], ['unassigned', 'Needs a Captain'], ['moving', 'In progress'], ['done', 'Done']];
    const pick = j => filter === 'all' ? j.state !== 'cancelled' : filter === 'moving' ? ['assigned', 'active'].includes(j.state) : j.state === filter;
    const rows = all.filter(pick);
    const seg = h('div', {class: 'segmented', role: 'group', 'aria-label': 'Show jobs'}, groups.map(([id, label]) =>
      h('button', {type: 'button', 'aria-pressed': String(filter === id), onclick: () => { filter = id; paint(); root.querySelector('#home-jobs')?.focus?.(); }}, label)));
    box.append(h('div', {class: 'card-head'}, h('div', {}, h('h2', {id: 'home-jobs-title', style: 'margin:0'}, 'Today’s jobs'), h('p', {class: 'muted'}, payroll ? 'Planned payroll jobs for today, IST.' : 'Paid bookings for today, IST.')),
      payroll ? h('a', {class: 'button ghost', href: '#/payroll'}, 'Open day planner') : null), seg);
    if (!data) { box.append(h('div', {class: 'loader'}, h('span', {class: 'spin'}), h('span', {}, 'Loading today…'))); return box; }
    if (!rows.length) { box.append(h('div', {class: 'empty'}, h('p', {}, all.length ? 'No jobs in this view.' : 'No jobs today yet.'))); return box; }
    box.append(h('div', {class: 'table-wrap'}, h('table', {class: 'grid home-jobs'},
      h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, 'Customer & vehicle'), h('th', {class: 'hide-sm'}, 'Place'), h('th', {}, 'Captain'), h('th', {}, 'Status'))),
      h('tbody', {}, rows.map(j => { const [label, tone] = JOB_STATES[j.state] ?? [j.status, 'grey'];
        return h('tr', {}, h('td', {class: 'nowrap'}, hour(j.startHour), j.endHour != null ? h('small', {class: 'block muted'}, 'to ' + hour(j.endHour)) : null),
          h('td', {}, h('strong', {}, j.customer || '—'), h('small', {class: 'block muted'}, [j.vehicle, j.plate].filter(Boolean).join(' · ') || j.ref),
            j.source === 'app' ? h('small', {class: 'block muted'}, 'App booking' + (j.paid != null ? ' · ₹' + Math.round(j.paid / 100) + ' paid' : '')) : null),
          h('td', {class: 'hide-sm'}, j.place || h('span', {class: 'muted'}, '—')),
          h('td', {}, j.captain || h('span', {class: 'muted'}, 'Not yet')),
          h('td', {}, h('span', {class: 'pill ' + tone}, label))); })))));
    if (data.moreJobs) box.append(h('p', {class: 'muted small-note'}, `${data.moreJobs} more not shown.`));
    return box;
  }

  function paint(error) {
    root.replaceChildren(...[head(), switchRoot, error && !data ? h('p', {class: 'notice'}, error) : null, kpis(), h('div', {class: 'home-grid'}, jobs(), h('div', {class: 'home-side'}, alerts(), quick()))].filter(Boolean));
  }

  return {
    load,
    render() { paint(); },
    refreshAlerts() { const old = root.querySelector('.home-alerts'); if (old && data) old.replaceWith(alerts()); },
    reset() { data = null; seq++; filter = 'all'; },
    get data() { return data; },
  };
}
