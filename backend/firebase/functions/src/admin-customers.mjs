// 10 Dec 2026 (Aman): the admin portal opens on "Find a customer".
// Three ways to search: everyone registered, by phone number, or by locality
// (every customer with a saved address in that society or area).
// App customers come from users/{uid} (role 'customer'); offline payroll customers
// from payrollCustomers. Read-only; same reviewer access as the rest of the portal.
import {requireCaptainReviewer, CaptainReviewError} from './captain-review.mjs';

const fail = (code, message) => { throw new CaptainReviewError(code, message); };
const millis = v => v?.toMillis?.() ?? (typeof v === 'number' ? v : null);
const digits = v => String(v ?? '').replace(/\D/g, '');
const key = v => String(v ?? '').trim().toLowerCase();
const MAX_SCAN = 5000;
const PAGE = 100;

function localitiesOf(places) {
  const out = [];
  for (const p of places) for (const name of [p.societyName, p.area]) {
    const n = String(name ?? '').trim();
    if (n && !out.some(o => key(o) === key(n))) out.push(n);
  }
  return out;
}

function appCustomer(doc) {
  const u = doc.data();
  if (!(u.roles ?? ['customer']).includes('customer') || u.deletionStatus === 'completed' || u.deletingRole === 'customer') return null;
  const places = Array.isArray(u.savedPlaces) ? u.savedPlaces : [];
  return {
    id: doc.id, kind: 'app', name: u.customerName ?? u.name ?? '', phone: u.phone ?? '',
    localities: localitiesOf(places), city: places[0]?.city ?? '', createdAt: millis(u.createdAt),
  };
}

function offlineCustomer(doc) {
  const c = doc.data();
  if (c.status === 'deleted') return null;
  return {
    id: doc.id, kind: 'offline', name: c.name ?? '', phone: c.phone ?? '',
    localities: localitiesOf([{societyName: c.societyName}]), city: '', createdAt: millis(c.createdAt),
    status: c.status ?? 'active',
  };
}

export async function listAdminCustomers(s, auth, data = {}) {
  await requireCaptainReviewer(s, auth);
  const phone = digits(data.phone).slice(-10), locality = key(data.locality), q = key(data.query);
  if (data.phone && phone.length < 3) fail('invalid-argument', 'Type at least 3 digits of the phone number.');
  const payrollMode = data.model === 'payroll';
  const [users, offline, approved, waiting] = await Promise.all([
    data.model === 'payroll' ? {docs: [], size: 0} : s.db.collection('users').where('roles', 'array-contains', 'customer').limit(MAX_SCAN).get(),
    data.model === 'marketplace' ? {docs: [], size: 0} : s.db.collection('payrollCustomers').limit(MAX_SCAN).get(),
    payrollMode ? s.db.collection('captains').where('employment', '==', 'payroll').count().get() : s.db.collection('captains').where('approved', '==', true).count().get(),
    s.db.collection('captains').where('kycStatus', '==', 'underReview').count().get(),
  ]);
  const all = [...users.docs.map(appCustomer), ...offline.docs.map(offlineCustomer)].filter(Boolean);
  const counts = new Map();
  for (const c of all) if (!data.model || c.kind === (data.model === 'payroll' ? 'offline' : 'app')) for (const l of c.localities) {
    const k = key(l), e = counts.get(k) ?? {name: l, count: 0};
    e.count++; counts.set(k, e);
  }
  // 10 Dec 2026 (Aman): master switch. Payroll mode lists offline (payroll) customers, Marketplace lists app customers.
  const model = data.model === 'payroll' ? 'offline' : data.model === 'marketplace' ? 'app' : null;
  let rows = model ? all.filter(c => c.kind === model) : all;
  if (phone) rows = rows.filter(c => digits(c.phone).includes(phone));
  if (locality) rows = rows.filter(c => c.localities.some(l => key(l) === locality));
  if (q) rows = rows.filter(c => key(c.name).includes(q) || digits(c.phone).includes(digits(q) || '\u0000'));
  rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const start = Math.max(0, Number.isInteger(data.offset) ? data.offset : 0);
  return {
    total: all.length,
    appCustomers: all.filter(c => c.kind === 'app').length,
    offlineCustomers: all.filter(c => c.kind === 'offline').length,
    matched: rows.length,
    customers: rows.slice(start, start + PAGE),
    nextOffset: start + PAGE < rows.length ? start + PAGE : null,
    localities: [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    captains: {approved: approved.data().count, awaitingReview: waiting.data().count},
    // 15 Dec 2026: the Customers page shows customer numbers only (Captain tiles there looked like customers were added as Captains).
    statusCounts: all.filter(c => c.kind === 'offline').reduce((m, c) => ({...m, [c.status]: (m[c.status] ?? 0) + 1}), {}),
    truncated: users.size >= MAX_SCAN,
  };
}

export async function getAdminCustomer(s, auth, data = {}) {
  await requireCaptainReviewer(s, auth);
  const id = typeof data.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(data.id) ? data.id : fail('invalid-argument', 'Choose a customer.');
  if (data.kind === 'offline') {
    const doc = await s.db.doc(`payrollCustomers/${id}`).get();
    if (!doc.exists) fail('not-found', 'This customer was not found.');
    const c = doc.data();
    const orders = await s.db.collection('orders').where('customerId', '==', 'payroll_' + id).limit(60).get();
    return {customer: {...offlineCustomer(doc), tower: c.tower ?? '', flat: c.flat ?? '', notes: c.notes ?? '',
      vehicles: (c.vehicles ?? []).map(v => ({name: v.name ?? v.kind ?? '', plate: v.plate ?? ''})),
      monthlyPricePaise: c.monthlyPricePaise ?? null, startDate: c.startDate ?? ''}, orders: orderRows(orders)};
  }
  const doc = await s.db.doc(`users/${id}`).get(), customer = doc.exists ? appCustomer(doc) : null;
  if (!customer) fail('not-found', 'This customer was not found.');
  const u = doc.data();
  const orders = await s.db.collection('orders').where('customerId', '==', id).limit(60).get();
  return {customer: {...customer, email: u.email ?? '', freeWashes: u.freeWashes ?? 0,
    places: (u.savedPlaces ?? []).map(p => ({societyName: p.societyName ?? '', area: p.area ?? '', city: p.city ?? '', tower: p.tower ?? '', floor: p.floor ?? '', parking: p.parking ?? ''}))},
  orders: orderRows(orders)};
}

function orderRows(snapshot) {
  return snapshot.docs.map(d => {
    const o = d.data();
    return {id: d.id, ref: o.ref ?? d.id, status: o.status ?? '', day: o.day ?? '', startHour: o.startHour ?? null,
      vehicleName: o.vehicleName ?? '', plate: o.plate ?? '', societyName: o.societyName ?? '',
      pricePaise: o.pricePaise ?? o.basePricePaise ?? null, createdAt: millis(o.createdAt) ?? millis(o.slotStart)};
  }).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 30);
}
