// 15 Dec 2026 (Aman: "the customer app, Captain app and admin must talk to each other freely").
// A payroll customer added from the admin portal who signs in to the Customer app with the
// same mobile number is linked to that app account. The link is one field, appCustomerId,
// on the customer and on each of their jobs. Firestore and Storage rules let that account
// read those jobs and their photos. The job's own customerId stays `payroll_<id>`, so none of
// the marketplace booking actions (pay, approve, report, cancel, refund) apply to these jobs.
//
// (15 Dec, later: Aman chose that customers use the app exactly as designed, so the app has no
// separate plan screen; the link lets admin see that this customer also uses the app.)
import {FieldValue} from 'firebase-admin/firestore';
import {PayrollError} from './payroll.mjs';

const fail = (code, message) => { throw new PayrollError(code, message); };
const stamp = () => FieldValue.serverTimestamp();

// Sets appCustomerId on every job of this customer (past ones too, so the history shows).
export async function linkCustomerJobs(s, customerId, uid) {
  const jobs = await s.db.collection('orders').where('payrollCustomerId', '==', customerId).limit(1000).get();
  let batch = s.db.batch(), n = 0, changed = 0;
  for (const j of jobs.docs) {
    if ((j.data().appCustomerId ?? null) === (uid ?? null)) continue;
    batch.update(j.ref, {appCustomerId: uid ?? null});
    changed++;
    if (++n === 400) { await batch.commit(); batch = s.db.batch(); n = 0; }
  }
  if (n) await batch.commit();
  return changed;
}

// Finds the payroll customer for this phone and links it to the app account. Safe to call on
// every sign-in. Returns the customer document or null.
export async function linkPayrollCustomer(s, uid, phone) {
  const found = await s.db.collection('payrollCustomers').where('phone', '==', phone).limit(1).get();
  const doc = found.docs[0];
  if (!doc) return null;
  if (doc.data().appUid !== uid) {
    await s.db.runTransaction(async tx => {
      const user = await tx.get(s.db.doc(`users/${uid}`));
      tx.update(doc.ref, {appUid: uid, appLinkedAt: stamp()});
      if (user.exists) tx.update(user.ref, {payrollCustomerId: doc.id});
    });
    await linkCustomerJobs(s, doc.id, uid);
    return (await doc.ref.get());
  }
  return doc;
}

// Called after the admin saves a payroll customer: links an app account that already has the
// same number, or unlinks one whose number no longer matches.
export async function relinkAfterSave(s, customerId, phone) {
  const ref = s.db.doc(`payrollCustomers/${customerId}`);
  const cust = (await ref.get()).data();
  if (!cust) return null;
  const users = await s.db.collection('users').where('phone', '==', phone).limit(1).get();
  const user = users.docs[0];
  const appUid = user && (user.data().roles ?? ['customer']).includes('customer') && user.data().deletionStatus !== 'completed' ? user.id : null;
  if ((cust.appUid ?? null) === appUid) return appUid;
  await ref.update({appUid, appLinkedAt: appUid ? stamp() : null});
  if (cust.appUid && cust.appUid !== appUid) await s.db.doc(`users/${cust.appUid}`).update({payrollCustomerId: FieldValue.delete()}).catch(() => {});
  if (appUid) await user.ref.update({payrollCustomerId: customerId});
  await linkCustomerJobs(s, customerId, appUid);
  return appUid;
}
