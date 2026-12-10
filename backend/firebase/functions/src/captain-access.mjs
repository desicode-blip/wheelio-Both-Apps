// 10 Dec 2026 (Aman): after approval an admin can Pause (and Resume) a Captain,
// Deactivate them permanently, or start a full account deletion.
// Pause uses the existing 'blocked' work status, so no job reaches a paused Captain.
// Deactivate removes approval for good: the Captain can't re-apply from the app.
// Delete deactivates and opens an Account deletion request, which an admin finishes on
// the Account deletion page with the existing safeguards (open jobs, payouts, wallets).
import {createHash, randomUUID} from 'node:crypto';
import {FieldValue, Timestamp} from 'firebase-admin/firestore';
import {requireCaptainReviewer, CaptainReviewError} from './captain-review.mjs';

const fail = (code, message) => { throw new CaptainReviewError(code, message); };
const stamp = () => FieldValue.serverTimestamp();
const OPEN = ['onTheWay', 'washing', 'photosReady'];

export async function setCaptainAccess(s, auth, data = {}) {
  const reviewer = await requireCaptainReviewer(s, auth, {fresh: true});
  const id = typeof data.captainId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(data.captainId) ? data.captainId : fail('invalid-argument', 'Choose a Captain.');
  const action = data.action;
  if (!['pause', 'resume', 'deactivate', 'delete'].includes(action)) fail('invalid-argument', 'Choose pause, resume, deactivate or delete.');
  const ref = s.db.doc(`captains/${id}`);
  if (action === 'deactivate' || action === 'delete') {
    const open = await s.db.collection('orders').where('captainId', '==', id).where('status', 'in', OPEN).limit(1).get();
    if (!open.empty) fail('failed-precondition', 'This Captain has a job in progress. Wait for it to finish or move it to someone else first.');
  }
  const now = s.now();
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
  return result;
}
