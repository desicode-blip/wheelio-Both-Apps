import {randomUUID} from 'node:crypto';
import {Timestamp,FieldValue} from 'firebase-admin/firestore';
import {PhotoCheckError} from './photo-checks.mjs';
import {photoModeEnabled} from './photo-policy.mjs';
const fail=(code,message)=>{throw new PhotoCheckError(code,message);};
const orderId=value=>{if(!/^[A-Za-z0-9_-]{1,100}$/.test(value??''))fail('invalid-argument','Invalid booking.');return value;};
export async function beginIdentity(service,auth,data){
  const uid=service.actor(auth),oid=orderId(data.orderId),session=randomUUID(),ref=service.db.doc(`identityChecks/${oid}`),now=service.now();
  const cfg=(await service.db.doc('privateConfig/photoChecks').get()).data();
  return service.db.runTransaction(async tx=>{
    const [order,cap,previous]=await Promise.all([tx.get(service.db.doc(`orders/${oid}`)),tx.get(service.db.doc(`captains/${uid}`)),tx.get(ref)]),o=order.data(),p=previous.data();
    if(o?.captainId!==uid||!cap.data()?.approved||o.status!=='onTheWay'||!o.arrivedAt)fail('permission-denied','Arrive at your assigned vehicle before this check.');
    if(!photoModeEnabled(cfg,o.paymentMode))fail('failed-precondition','Identity checks need operations setup for this booking mode.');
    if(o.identityStatus==='verified')return {verified:true};
    const recent=p?.captainId===uid&&now-(p.windowStartAt?.toMillis()??0)<3600000;
    if(recent&&(p.attemptCount>=5||now-p.updatedAt.toMillis()<5000))fail('resource-exhausted','Please wait before another selfie attempt, or ask Help for a review.');
    const path=`identity/${uid}/${oid}/${session}.jpg`;
    tx.update(order.ref,{identityCaptureSession:session,identityCaptureExpiresAt:Timestamp.fromMillis(now+5*60000)});
    tx.set(ref,{orderId:oid,captainId:uid,session,path,status:'uploading',priorPaths:[...(p?.priorPaths??[]),...(p?.path?[p.path]:[])].slice(-128),attemptCount:recent?p.attemptCount+1:1,windowStartAt:recent?p.windowStartAt:Timestamp.fromMillis(now),updatedAt:Timestamp.fromMillis(now),expiresAt:Timestamp.fromMillis(now+24*3600000)});
    return {session,path};
  });
}
export async function verifyIdentity(service,auth,data){
  const uid=service.actor(auth),oid=orderId(data.orderId),ref=service.db.doc(`identityChecks/${oid}`),p=(await ref.get()).data(),orderRef=service.db.doc(`orders/${oid}`),o=(await orderRef.get()).data();
  const currentCapture=order=>order?.captainId===uid&&order.status==='onTheWay'&&order.identityCaptureSession===data.session&&(order.identityCaptureExpiresAt?.toMillis()??0)>service.now();
  if(!p||p.captainId!==uid||p.session!==data.session||p.status!=='uploading'||p.expiresAt.toMillis()<service.now()||!currentCapture(o))fail('permission-denied','Reopen the identity check for your assigned job.');
  if(!photoModeEnabled((await service.db.doc('privateConfig/photoChecks').get()).data(),o.paymentMode))fail('failed-precondition','Identity checks need operations setup for this booking mode.');
  // 6 Dec 2026 (Aman): no face comparison and no review. The job selfie is kept as a
  // record of who did the wash, for as long as that booking's other evidence, and the
  // Captain carries on straight away. It only has to be a real uploaded image.
  const meta=await service.evidence.metadata(p.path);
  if(!meta||!/^image\/(jpeg|png|webp)$/.test(meta.contentType)||Number(meta.size)<=0||Number(meta.size)>8*1024*1024)fail('failed-precondition','The photo didn’t upload. Try again.');
  const keepUntil=Math.max(service.now(),(o.retentionDueAt?.toMillis?.()??0)||(o.slotEnd?.toMillis?.()??service.now())+90*86400000);
  await service.db.runTransaction(async tx=>{
    const [current,order]=await Promise.all([tx.get(ref),tx.get(orderRef)]);
    if(current.data()?.session!==p.session||current.data()?.status!=='uploading'||order.data()?.captainId!==uid||order.data()?.status!=='onTheWay')fail('failed-precondition','This booking changed. Reopen the job.');
    tx.update(ref,{status:'recorded',recordedAt:Timestamp.fromMillis(service.now()),expiresAt:Timestamp.fromMillis(keepUntil),updatedAt:Timestamp.fromMillis(service.now())});
    tx.update(orderRef,{identityStatus:'verified',identityRecordedAt:FieldValue.serverTimestamp(),identityCaptureSession:FieldValue.delete(),identityCaptureExpiresAt:FieldValue.delete(),updatedAt:FieldValue.serverTimestamp()});
  });
  return {verified:true,status:'recorded',message:'Photo saved.'};
}
export async function reviewIdentity(service,data){
  const oid=orderId(data.orderId);if(typeof data.accept!=='boolean'||typeof data.reason!=='string'||data.reason.trim().length<3||data.reason.length>500)fail('invalid-argument','Record the human review and reason.');
  const ref=service.db.doc(`identityChecks/${oid}`),orderRef=service.db.doc(`orders/${oid}`);
  await service.db.runTransaction(async tx=>{const [check,order]=await Promise.all([tx.get(ref),tx.get(orderRef)]),p=check.data(),o=order.data();if(p?.status!=='review'||o?.captainId!==p.captainId||o.status!=='onTheWay'||p.expiresAt.toMillis()<service.now())fail('failed-precondition','Review a current identity-check case first.');tx.update(ref,{status:data.accept?'manualAccepted':'retake',reviewReason:data.reason,reviewedAt:FieldValue.serverTimestamp()});tx.update(orderRef,{identityStatus:data.accept?'verified':'retake',updatedAt:FieldValue.serverTimestamp()});});return {ok:true};
}
