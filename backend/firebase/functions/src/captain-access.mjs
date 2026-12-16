// 10 Dec 2026 (Aman): after approval an admin can Pause (and Resume) a Captain,
// Deactivate them permanently, or start a full account deletion.
// Pause uses the existing 'blocked' work status, so no job reaches a paused Captain.
// Deactivate removes approval for good: the Captain can't re-apply from the app.
// Delete deactivates and opens an Account deletion request, which an admin finishes on
// the Account deletion page with the existing safeguards (open jobs, payouts, wallets).
import {createHash, randomUUID} from 'node:crypto';
import {FieldValue, Timestamp} from 'firebase-admin/firestore';
import {requireCaptainReviewer, CaptainReviewError} from './captain-review.mjs';
import {releaseAppBooking} from './app-dispatch.mjs';

const fail = (code, message) => { throw new CaptainReviewError(code, message); };
const stamp = () => FieldValue.serverTimestamp();
const OPEN = ['onTheWay', 'washing', 'photosReady'];
const unstartedPayroll = o => o.operatingModel === 'payroll' && ['planned', 'onTheWay'].includes(o.status) && !o.arrivedAt;
async function releasePayrollJobs(s, id) {
  const jobs = await s.db.collection('orders').where('captainId', '==', id).where('status', '==', 'onTheWay').limit(400).get();
  let n = 0;
  for (const j of jobs.docs) {
    await s.db.runTransaction(async tx => {
      const o = (await tx.get(j.ref)).data();
      if (!o || o.captainId !== id || !unstartedPayroll(o)) return;
      tx.update(j.ref, {captainId: null, captain: null, status: 'planned', planSeq: null, plannedMinute: null, plannedHour: null, releasedFrom: id, updatedAt: stamp()});
      n++;
    });
  }
  if (n) await s.db.doc(`captains/${id}`).update({activeJobCount: FieldValue.increment(-n), updatedAt: stamp()}).catch(() => {});
  // 15 Dec 2026: paid app bookings they held go to another Captain (releaseAppBooking).
  for (const j of jobs.docs) if (await releaseAppBooking(s, j.id, {captainId: id, reason: 'Captain paused'})) n++;
  return n;
}

export async function setCaptainAccess(s, auth, data = {}) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const id = typeof data.captainId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(data.captainId) ? data.captainId : fail('invalid-argument', 'Choose a Captain.');
  const action = data.action;
  if (!['pause', 'resume', 'deactivate', 'delete'].includes(action)) fail('invalid-argument', 'Choose pause, resume, deactivate or delete.');
  const ref = s.db.doc(`captains/${id}`);
  const now = s.now();
  // 15 Dec 2026: a Captain added in admin who never signed in has only a temporary record.
  // Deactivate/Delete removes it and its invite, and puts their unstarted jobs back to unassigned.
  const first = (await ref.get()).data();
  if (first?.pendingSignIn === true && (action === 'deactivate' || action === 'delete')) {
    const jobs = await s.db.collection('orders').where('captainId', '==', id).limit(400).get();
    await s.db.runTransaction(async tx => {
      const fresh = await Promise.all(jobs.docs.map(j => tx.get(j.ref)));
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      for (const j of fresh) {
        const o = j.data();
        if (o && ['planned', 'onTheWay'].includes(o.status) && !o.arrivedAt) tx.update(j.ref, {captainId: null, captain: null, status: 'planned', planSeq: null, plannedMinute: null, plannedHour: null, updatedAt: stamp()});
      }
      tx.delete(s.db.doc(`adminInvites/captain_${snap.data().phone}`));
      tx.delete(ref);
      tx.create(s.db.doc(`adminAdditions/${randomUUID()}`), {kind: 'captainRemoved', captainId: id, beforeSignIn: true, reviewer: reviewer.email, createdAt: stamp()});
    });
    return {status: 'removed'};
  }
  if (action === 'deactivate' || action === 'delete') {
    // 15 Dec 2026: planned payroll jobs that were not started do not block; they are released below.
    const open = await s.db.collection('orders').where('captainId', '==', id).where('status', 'in', OPEN).limit(400).get();
    if (open.docs.some(d => !unstartedPayroll(d.data()))) fail('failed-precondition', 'This Captain has a job in progress. Wait for it to finish or move it to someone else first.');
  }
  // 15 Dec 2026 (audit A06): a paused or closed payroll Captain keeps no planned jobs. They go
  // back to "Not assigned" on the day planner so the admin can give them to someone else.
  const released = ['pause', 'deactivate', 'delete'].includes(action) ? await releasePayrollJobs(s, id) : 0;
  const result = await s.db.runTransaction(async tx => {
    const snap = await tx.get(ref), c = snap.data();
    if (!c) fail('not-found', 'This Captain no longer exists.');
    const note = (kind, title, body) => tx.create(s.db.collection('notifications').doc(), {recipientId: id, role: 'captain', kind, title, body, read: false, createdAt: stamp()});
    if (action === 'pause') {
      if (!c.approved) fail('failed-precondition', 'Only an approved Captain can be paused.');
      if (c.pausedAt) return {status: 'paused'};
      tx.update(ref, {workStatus: 'blocked', pausedFrom: c.workStatus ?? 'active', pausedAt: Timestamp.fromMillis(now), pausedBy: reviewer.email, online: false, workStatusReason: 'Paused by WashKrew', updatedAt: stamp()});
      note('blocked', 'Your work is paused', 'WashKrew has paused new jobs for now. We will contact you.');
      return {status: 'paused'};
    }
    if (action === 'resume') {
      if (!c.pausedAt || c.deactivated) fail('failed-precondition', 'This Captain is not paused.');
      tx.update(ref, {workStatus: c.pausedFrom ?? 'active', pausedFrom: FieldValue.delete(), pausedAt: FieldValue.delete(), pausedBy: FieldValue.delete(), workStatusReason: 'Resumed by WashKrew', updatedAt: stamp()});
      note('levelUp', 'You can take jobs again', 'WashKrew has resumed your work. Go online to get jobs.');
      return {status: 'approved'};
    }
    // deactivate or delete
    tx.update(ref, {approved: false, deactivated: true, deactivatedAt: Timestamp.fromMillis(now), deactivatedBy: reviewer.email, kycStatus: 'deactivated',
      workStatus: 'blocked', online: false, workStatusReason: 'Deactivated by WashKrew', updatedAt: stamp()});
    note('blocked', 'Your Captain account is closed', 'WashKrew has closed your Captain account. Contact info@washkrew.com with questions.');
    if (action === 'delete') {
      const phone = c.phone ?? '';
      const reqRef = s.db.doc('accountDeletionRequests/' + createHash('sha256').update(`admin:${id}:${now}`).digest('hex'));
      const reference = 'DEL-' + randomUUID().toUpperCase();
      tx.create(reqRef, {reference, name: c.name ?? 'Captain', phone, email: '', reason: 'Deleted from the admin portal by ' + reviewer.email, role: 'captain',
        source: 'admin portal', status: 'new', createdAt: Timestamp.fromMillis(now), acknowledgeBy: Timestamp.fromMillis(now + 2 * 86400000),
        dueAt: Timestamp.fromMillis(now + 90 * 86400000), updatedAt: Timestamp.fromMillis(now), version: 1});
      return {status: 'deactivated', deletionReference: reference};
    }
    return {status: 'deactivated'};
  });
  return {...result, releasedJobs: released};
}
