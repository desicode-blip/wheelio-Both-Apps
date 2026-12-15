// 15 Dec 2026 (Aman): customers book and pay in the Customer app exactly as before, in both
// business modes. A paid booking goes to one of WashKrew's own payroll Captains first; only if
// none can take it is it offered to marketplace Captains. For a payroll Captain the customer's
// payment stays with WashKrew (no per-wash earning); a marketplace Captain earns as before.
// The customer sees no difference. Admin sees app bookings on the day planner and can move them.
import {FieldValue} from 'firebase-admin/firestore';
import {covers} from './captain-area.mjs';

const stamp = () => FieldValue.serverTimestamp();
const ms = v => v?.toMillis?.() ?? (typeof v === 'number' ? v : 0);
const ACTIVE = ['onTheWay', 'washing', 'photosReady'];
// How many cars one payroll Captain can be booked for in the same customer window.
export const PAYROLL_WINDOW_CAPACITY = 6;
export const windowCapacity = c => Number.isInteger(c?.windowCapacity) && c.windowCapacity > 0 ? c.windowCapacity : PAYROLL_WINDOW_CAPACITY;

// A paid Customer app booking (not an admin-planned payroll job).
export const isAppBooking = o => !!o && o.operatingModel !== 'payroll' && o.paymentStatus === 'captured';

export const payrollReady = c => c?.employment === 'payroll' && c.approved === true && !c.deactivated && !c.pausedAt && !['blocked', 'refresher'].includes(c.workStatus);

// Does this payroll Captain cover the booking's place? Their saved map area, or a society or
// place the admin gave them.
export const payrollCovers = (c, o) => (o.coveragePolicy === 'captainAreaV1' && covers(c, o.coverageLocation)) || (Array.isArray(c.societyIds) && c.societyIds.includes(o.societyId));

const overlaps = (a, b) => ms(a.slotStart) < ms(b.slotEnd) && ms(a.slotEnd) > ms(b.slotStart);

// The order fields for a booking assigned to (or taken from) a Captain by WashKrew.
export function assignmentFields(captainId, c, by) {
  return {captainId, capacityCaptainId: captainId,
    captain: {id: captainId, name: (c.name ?? 'Captain').split(' ')[0], rating: c.rating ?? 0, washes: c.completedWashes ?? 0},
    captainEmployment: c.employment === 'payroll' ? 'payroll' : 'marketplace',
    status: 'onTheWay', assignedAt: stamp(), assignedBy: by, updatedAt: stamp()};
}

// Inside a transaction, before any write: picks the payroll Captain for a paid booking that is
// still searching. Returns a function that writes the assignment, or null when nobody fits.
export async function preparePayrollAssignment(service, tx, ref, o) {
  if (!isAppBooking(o) || o.status !== 'searching' || o.autoAssign === false || o.captainId) return null;
  const [pick, offers] = await Promise.all([findPayrollCaptain(service, tx, ref.id, o), tx.get(service.db.collection('jobOffers').where('orderId', '==', ref.id))]);
  if (!pick) return null;
  const c = pick.data();
  return () => {
    tx.update(ref, assignmentFields(pick.id, c, 'auto'));
    tx.update(pick.ref, {activeJobCount: (c.activeJobCount ?? 0) + 1, updatedAt: stamp()});
    for (const f of offers.docs) if (f.data().status === 'pending') tx.update(f.ref, {status: 'withdrawn', closedReason: 'assigned', updatedAt: stamp()});
    tx.create(ref.collection('events').doc(), {type: 'captainAssigned', captainId: pick.id, status: 'onTheWay', by: 'payrollAuto', createdAt: stamp()});
    return pick.id;
  };
}

// 15 Dec 2026: a paid app booking held by a payroll Captain who goes on leave, is paused or
// taps "Can't do this job" is taken off them and dispatched again: another payroll Captain if
// one fits, else marketplace Captains are offered it. That Captain is never picked for it again.
// Returns true when the booking was released.
export async function releaseAppBooking(service, orderId, {captainId, reason}) {
  const ref = service.db.doc(`orders/${orderId}`);
  const released = await service.db.runTransaction(async tx => {
    const o = (await tx.get(ref)).data();
    if (!o || !isAppBooking(o) || o.captainEmployment !== 'payroll' || o.captainId !== captainId || o.status !== 'onTheWay' || o.arrivedAt) return false;
    const cap = await tx.get(service.db.doc(`captains/${captainId}`));
    if (cap.exists) tx.update(cap.ref, {activeJobCount: Math.max(0, (cap.data().activeJobCount ?? 1) - 1), updatedAt: stamp()});
    tx.update(ref, {captainId: null, captain: null, capacityCaptainId: null, captainEmployment: FieldValue.delete(), status: 'searching',
      payrollExcluded: FieldValue.arrayUnion(captainId), releasedFrom: captainId, releaseReason: reason,
      plannedHour: null, plannedMinute: null, planSeq: null, updatedAt: stamp()});
    tx.create(ref.collection('events').doc(), {type: 'captainUnassigned', captainId, reason, by: 'payrollRelease', createdAt: stamp()});
    return true;
  });
  if (released) { try { await service.dispatch(orderId); } catch (e) { console.error('dispatch after release failed', orderId, e?.message); } }
  return released;
}

// Reads only: the payroll Captain who should take this booking (slot times on `o`), or null.
export async function findPayrollCaptain(service, tx, orderId, o) {
  if (o.operatingModel === 'payroll' || o.autoAssign === false) return null;
  const [captains, leave, sameDay] = await Promise.all([
    tx.get(service.db.collection('captains').where('employment', '==', 'payroll').limit(100)),
    tx.get(service.db.collection('payrollLeave').where('day', '==', o.day).limit(100)),
    tx.get(service.db.collection('orders').where('day', '==', o.day)),
  ]);
  const ref = {id: orderId};
  const off = new Set(leave.docs.map(d => d.data().captainId));
  const jobs = sameDay.docs.filter(d => d.id !== ref.id).map(d => d.data()).filter(j => j.status !== 'cancelled');
  const fits = captains.docs.filter(d => {
    const c = d.data();
    if (!payrollReady(c) || off.has(d.id) || d.id === o.customerId || !payrollCovers(c, o) || (o.payrollExcluded ?? []).includes(d.id)) return false;
    if (c.paymentMode && o.paymentMode && c.paymentMode !== o.paymentMode) return false;
    if (Number.isInteger(c.jobLimit) && c.jobLimit > 0 && jobs.filter(j => j.captainId === d.id).length >= c.jobLimit) return false;
    if (!service.worksWindow(c, o, o.day, false)) return false;
    return jobs.filter(j => j.captainId === d.id && ACTIVE.includes(j.status) && overlaps(j, o)).length < windowCapacity(c);
  });
  if (!fits.length) return null;
  // The Captain who held the capacity for this booking, else the one with the fewest jobs that day.
  const load = id => jobs.filter(j => j.captainId === id).length;
  return fits.find(d => d.id === o.capacityCaptainId) ?? [...fits].sort((a, b) => load(a.id) - load(b.id))[0];
}
