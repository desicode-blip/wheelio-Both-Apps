import assert from 'node:assert/strict';
import {initializeTestEnvironment} from '@firebase/rules-unit-testing';
import {collection,query,where,onSnapshot} from 'firebase/firestore';
import {before,beforeEach,after,test} from 'node:test';
import {initializeApp,deleteApp} from './functions/node_modules/firebase-admin/lib/esm/app/index.js';
import {getFirestore,Timestamp} from './functions/node_modules/firebase-admin/lib/esm/firestore/index.js';
import {WashKrewService} from './functions/src/service.mjs';
import {signatureMatches,PaymentProviderError} from './functions/src/payments.mjs';
import {createHmac} from 'node:crypto';
import {readFile} from 'node:fs/promises';

let app,db,service,clock,provider,counter;
const auth=uid=>({uid,token:{phone_number:'+919876543210'}});
const customer=auth('customer'), config=JSON.parse(await readFile(new URL('./operations.test.json',import.meta.url)));
const aiChoice={aiPhotoConsent:true,aiPhotoConsentVersion:'vehicle-after-photos-toggle-v2',requiredConsentPolicyVersion:'vehicle-after-photos-toggle-v2'};
const customerAi={customer:{allowed:true,version:'vehicle-after-photos-toggle-v2',revision:0}};
const input=(requestId='request-1')=>({...aiChoice,requestId,plate:'TS09AB1234',societyId:'soc_avatar',vehicleKind:'hatchback',tower:'T3',floor:'B2',parking:'42',note:'Near ramp',washKind:'wetOutside',day:'2026-11-01',startHour:8,endHour:10,pricePaise:1,acceptedCancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000}});
before(()=>{
  if(!process.env.FIRESTORE_EMULATOR_HOST)throw Error('Run only through Firebase emulators:exec.');
  app=initializeApp({projectId:'demo-wheelio'},'service-tests');db=getFirestore(app);
});
after(async()=>{await deleteApp(app);});
beforeEach(async()=>{
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-wheelio/databases/(default)/documents`,{method:'DELETE'});
  clock=Date.parse('2026-11-01T07:00:00+05:30');counter=0;
  provider={keyId:'rzp_test_fake',refundCalls:0,payments:new Map(),
    async findRefund(){return null;},
    async createOrder({amount}){return {id:`order_${++counter}`,amount,currency:'INR'};},
    verify:({signature})=>signature==='valid',async payment(id){return this.payments.get(id);},async orderPayments(id){return {items:[...this.payments.values()].filter(p=>p.order_id===id)};},
    async refund({paymentId,amount,refundId}){this.refundCalls++;return {id:`refund_${refundId}`,payment_id:paymentId,amount,status:'processed'};},
  };
  service=new WashKrewService({db,payments:provider,now:()=>clock,evidence:{exists:async()=>true,metadata:async()=>({contentType:'image/jpeg',size:100})}});
  await db.doc('config/operations').set(config);
  await service.register(customer,{role:'customer',name:'Test Customer'});
  for(const uid of ['captain1','captain2']) {await service.register(auth(uid),{role:'captain',name:`Test ${uid}`});await db.doc(`captains/${uid}`).update({approved:true,online:true,societyIds:['soc_avatar'],lastSeenAt:Timestamp.fromMillis(clock)});}
});
async function paid(requestId='request-1') {
  const booking=await service.createBooking(customer,input(requestId));const checkout=await service.checkout(customer,booking);
  const payment={id:`pay_${counter}`,order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'};provider.payments.set(payment.id,payment);
  await service.capturePayment(payment);return {...booking,payment};
}

test('combined checkout validates booking and reuses the same booking, wallet reservation and provider order',async()=>{
 await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',creditPaise:5000,freeWashes:0});
 const booking={...input('combined-checkout'),useCredit:true,expectedAmountPaise:9900};
 const first=await service.checkout(customer,{booking}),again=await service.checkout(customer,{booking});
 assert.equal(first.bookingId,again.bookingId);assert.equal(first.orderId,again.orderId);assert.equal(first.amount,9900);assert.equal(counter,1);
 assert.equal((await db.collection('orders').get()).size,1);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,0);
 await service.capturePayment({id:'pay_combined',order_id:first.orderId,amount:first.amount,currency:'INR',status:'captured',method:'upi'});
 assert.equal((await service.checkout(customer,{booking})).paid,true);assert.equal(counter,1);
 await assert.rejects(service.checkout(auth('other'),{bookingId:first.bookingId}),{code:'permission-denied'});
});

test('3 Dec: a failed UPI payment pushes "tap to go back" once; never after capture',async()=>{
 const b=await service.createBooking(customer,input('failed-upi')),c=await service.checkout(customer,b);
 const failed={id:'pay_failed_1',order_id:c.orderId,status:'failed'};
 assert.equal(await service.paymentFailedNotice(failed,'test'),true);
 assert.equal(await service.paymentFailedNotice(failed,'test'),false); // webhook retries: one push
 const notices=(await db.collection('notifications').where('kind','==','paymentFailed').get()).docs.map(d=>d.data());
 assert.equal(notices.length,1);assert.equal(notices[0].recipientId,'customer');assert.equal(notices[0].orderId,b.bookingId);
 assert.equal(notices[0].returnOnly,true);assert.match(notices[0].body,/Tap to go back to WashKrew/);
 assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'pendingPayment'); // still payable
 assert.equal(await service.paymentFailedNotice({id:'pay_other_mode',order_id:c.orderId},'live'),false);
 assert.equal(await service.paymentFailedNotice({id:'pay_unknown',order_id:'order_nope'},'test'),false);
 await service.capturePayment({id:'pay_ok',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured',method:'upi'});
 assert.equal(await service.paymentFailedNotice({id:'pay_failed_2',order_id:c.orderId},'test'),false);
});
test('combined checkout rejects anonymous, conflicting, malformed and stale-price requests before provider creation',async()=>{
 await assert.rejects(service.checkout(null,{booking:input('combined-anon')}),{code:'unauthenticated'});
 for(const booking of [null,[],false])await assert.rejects(service.checkout(customer,{booking}),{code:'invalid-argument'});
 await assert.rejects(service.checkout(customer,{bookingId:'existing',booking:input('combined-conflict')}),{code:'invalid-argument'});
 await assert.rejects(service.checkout(customer,{booking:{...input('combined-stale'),expectedAmountPaise:100}}),{code:'failed-precondition'});
 assert.equal(counter,0);assert.equal((await db.collection('orders').get()).size,0);
});

test('combined wallet-only checkout settles without opening a provider order',async()=>{
 await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',creditPaise:14900,freeWashes:0});
 const result=await service.checkout(customer,{booking:{...input('combined-wallet'),useCredit:true,expectedAmountPaise:0}});
 assert.equal(result.paid,true);assert.equal(counter,0);
 const order=(await db.doc('orders/'+result.bookingId).get()).data();assert.equal(order.paymentStatus,'captured');assert.equal(order.capacityReserved,true);
});

test('capture broadcasts atomically to all eligible captains without a follow-up dispatch; first claim alone wins',async()=>{
 service.dispatch=async()=>{throw Error('Capture must not wait for another dispatcher');};
 const b=await paid('atomic-broadcast');
 const offers=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();
 assert.equal(offers.size,2);assert.ok(offers.docs.every(d=>d.data().status==='pending'));
 const captured=(await db.doc('orders/'+b.bookingId).get()).data();
 assert.ok(offers.docs.every(d=>d.data().createdAt.toMillis()===captured.bookedAt.toMillis()));
 const claims=await Promise.allSettled(['captain1','captain2'].map(uid=>service.claim(auth(uid),{orderId:b.bookingId})));
 assert.equal(claims.filter(c=>c.status==='fulfilled').length,1);
 const order=(await db.doc('orders/'+b.bookingId).get()).data();assert.ok(['captain1','captain2'].includes(order.captainId));
 await service.claim(auth(order.captainId),{orderId:b.bookingId});
 assert.equal((await db.doc('captains/'+order.captainId).get()).data().activeJobCount,1);
 const final=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();
 assert.equal(final.docs.filter(d=>d.data().status==='accepted').length,1);
 assert.ok(final.docs.every(d=>d.data().closedReason==='assigned'));
});

test('Captain area capture reaches both covering online Captains atomically without society assignments',async()=>{
 const center=await areaSetup();for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({societyIds:[]});
 service.dispatch=async()=>{throw Error('Atomic offers must already exist');};
 const b=await payArea('customer',await areaInput('customer','atomic-area-offers',center));
 const offers=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();assert.equal(offers.size,2);
 const results=await Promise.allSettled(['captain1','captain2'].map(uid=>service.claim(auth(uid),{orderId:b.bookingId})));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
});

test('both signed-in Captain offer listeners receive capture and the losing listener sees withdrawal',async t=>{
  const env=await initializeTestEnvironment({projectId:'demo-wheelio'});
  t.after(()=>env.cleanup());
  const center=await areaSetup();
  const observe=(uid,status)=>new Promise((resolve,reject)=>{
    const client=env.authenticatedContext(uid).firestore();
    const feed=query(collection(client,'jobOffers'),where('captainId','==',uid));
    const stop=onSnapshot(feed,snap=>{
      const offer=snap.docs.map(d=>d.data()).find(o=>o.status===status);
      if(offer&&!snap.metadata.fromCache){clearTimeout(timer);stop();resolve(offer);}
    },error=>{clearTimeout(timer);reject(error);});
    const timer=setTimeout(()=>{stop();reject(Error('No '+status+' snapshot for '+uid));},15000);
    t.after(()=>{clearTimeout(timer);stop();});
  });
  const delivered=Promise.all(['captain1','captain2'].map(uid=>observe(uid,'pending')));
  const [offers,booking]=await Promise.all([delivered,(async()=>payArea('customer',await areaInput('customer','stream-capture',center)))()]);
  assert.ok(offers.every(o=>o.orderId===booking.bookingId));
  const [closed]=await Promise.all([observe('captain2','withdrawn'),service.claim(auth('captain1'),{orderId:booking.bookingId})]);
  assert.equal(closed.closedReason,'assigned');
});

test('coverage redelivery preserves pending, rejected and claimed offers across offline and area edits',async()=>{
  const center=await areaSetup();
  const {bookingId}=await payArea('customer',await areaInput('customer','coverage-redelivery',center));
  const offers=db.collection('jobOffers').where('orderId','==',bookingId);
  const captainOffer=async uid=>(await offers.where('captainId','==',uid).get()).docs[0]?.data();
  const initial=await captainOffer('captain1');
  clock+=5000;
  await service.refreshCaptainOffers('captain1');
  assert.equal((await captainOffer('captain1')).expiresAt.toMillis(),initial.expiresAt.toMillis());
  await service.reject(auth('captain2'),{orderId:bookingId});
  await db.doc('captains/captain1').update({online:false});
  await service.refreshCaptainOffers('captain1');
  assert.equal(await captainOffer('captain1'),undefined);
  await service.captainOnline(auth('captain1'),{online:true});
  assert.equal((await captainOffer('captain1')).status,'pending');
  assert.equal((await captainOffer('captain2')).status,'rejected');
  await Promise.all([service.claim(auth('captain1'),{orderId:bookingId}),service.refreshCaptainOffers('captain1')]);
  await service.refreshCaptainOffers('captain1');
  assert.equal((await captainOffer('captain1')).status,'accepted');
  assert.equal((await db.doc('orders/'+bookingId).get()).data().captainId,'captain1');
});

test('offline coverage can reserve future work but cannot sell an already-started window',async()=>{
  const position=await areaSetup(), data=await areaInput('customer','offline-now',position);
  await Promise.all(['captain1','captain2'].map(id=>db.doc('captains/'+id).update({online:false})));
  const availability=()=>service.availability(customer,{societyId:data.societyId,day:data.day,position});
  assert.equal((await availability()).slots.find(s=>s.startHour===8).available,true);
  clock=Date.parse('2026-11-01T08:00:00+05:30');
  assert.equal((await availability()).slots.find(s=>s.startHour===8).available,false);
  await assert.rejects(service.createBooking(customer,data),{code:'resource-exhausted'});
  await service.captainOnline(auth('captain1'),{online:true});
  assert.equal((await availability()).slots.find(s=>s.startHour===8).available,true);
});

test('a Captain at their daily limit cannot create phantom coverage or receive another offer',async()=>{
  const center=await areaSetup();
  await db.doc('captains/captain1').update({jobLimit:1});
  await db.doc('orders/completed').set({day:input().day,captainId:'captain1',status:'approved',paymentMode:'test'});
  const b=await payArea('customer',await areaInput('customer','daily-limit-offer',center));
  const offers=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();
  assert.deepEqual(offers.docs.map(d=>d.data().captainId),['captain2']);
  await db.doc('captains/captain2').update({approved:false});
  const order=(await db.doc('orders/'+b.bookingId).get()).data();
  const slots=await service.availability(customer,{societyId:order.societyId,position:center,day:order.day});
  assert.ok(slots.slots.length);
  assert.equal(slots.slots.some(s=>s.available),false);
});

test('going online discovers the covered booking beyond unrelated searching orders',async()=>{
  const center=await areaSetup();
  await db.doc('captains/captain1').update({online:false});
  const {bookingId}=await payArea('customer',await areaInput('customer','online-backlog',center));
  const batch=db.batch();
  for(let i=0;i<110;i++)batch.set(db.doc('orders/0-backlog-'+i),{
    status:'searching',coveragePolicy:'captainAreaV1',coverageLocation:{latitude:0,longitude:0},
  });
  await batch.commit();
  await service.captainOnline(auth('captain1'),{online:true});
  const offers=await db.collection('jobOffers').where('captainId','==','captain1').get();
  assert.deepEqual(offers.docs.map(d=>d.data().orderId),[bookingId]);
});

test('explicit wallet payment cannot become a partial gateway charge or debit insufficient credit',async()=>{
 await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',creditPaise:5000,freeWashes:0});
 await assert.rejects(service.createBooking(customer,{...input('wallet-choice-short'),paymentChoice:'wallet',useCredit:true}),{code:'failed-precondition'});
 await assert.rejects(service.createBooking(customer,{...input('gateway-choice-mixed'),paymentChoice:'razorpay',useCredit:true}),{code:'failed-precondition'});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,5000);assert.equal((await db.collection('orders').get()).size,0);
 await db.doc('wallets/customer_test').update({creditPaise:14900});
 const b=await service.createBooking(customer,{...input('wallet-choice-full'),paymentChoice:'wallet',useCredit:true,expectedAmountPaise:0});
 assert.equal((await service.checkout(customer,b)).paid,true);assert.equal(counter,0);
});

test('an expired offer never assigns itself and online dispatch can renew it',async()=>{
 const b=await paid('expired-not-assigned');clock+=61000;
 await assert.rejects(service.claim(auth('captain1'),{orderId:b.bookingId}),{code:'deadline-exceeded'});
 assert.equal((await db.doc('orders/'+b.bookingId).get()).data().captainId,null);
 await service.dispatch(b.bookingId);
 await service.claim(auth('captain1'),{orderId:b.bookingId});
 assert.equal((await db.doc('orders/'+b.bookingId).get()).data().captainId,'captain1');
});

test('wallet top-up is owner-scoped, provider-verified and credited exactly once across callback/webhook races',async()=>{
 const options=await service.createWalletTopup(customer,{requestId:'topup-one',amountPaise:10050});
 const duplicate=await service.createWalletTopup(customer,{requestId:'topup-one',amountPaise:10050});
 assert.equal(options.orderId,duplicate.orderId);assert.equal(counter,1);
 assert.equal((await db.doc('wallets/customer_test').get()).exists,false);
 await assert.rejects(service.createWalletTopup(customer,{requestId:'topup-one',amountPaise:20000}),{code:'failed-precondition'});
 await assert.rejects(service.createWalletTopup(customer,{requestId:'topup-other',amountPaise:20000}),{code:'already-exists'});
 await assert.rejects(service.checkWalletTopup(auth('other'),{topupId:options.topupId}),{code:'permission-denied'});
 await assert.rejects(service.verifyWalletTopup(customer,{topupId:options.topupId,orderId:options.orderId,paymentId:'pay_topup',signature:'wrong'}),{code:'permission-denied'});
 const payment={id:'pay_topup',order_id:options.orderId,amount:10050,currency:'INR',status:'captured',method:'upi'};provider.payments.set(payment.id,payment);
 await Promise.all([service.verifyWalletTopup(customer,{topupId:options.topupId,orderId:options.orderId,paymentId:payment.id,signature:'valid'}),service.captureWebhookPayment(payment.id,'test',options.orderId)]);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,10050);
 assert.equal((await service.checkWalletTopup(customer,{topupId:options.topupId})).status,'credited');
 assert.equal((await db.collection('orders').get()).size,0);assert.equal((await db.collection('jobOffers').get()).size,0);
 assert.equal((await service.createWalletTopup(customer,{requestId:'topup-one',amountPaise:10050})).paid,true);
 const next=await service.createBooking(customer,{...input('use-topped-wallet'),useCredit:true,expectedAmountPaise:4850});
 assert.equal(next.amount,4850);assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,0);
});

test('wallet top-up rejects forged amounts/mode, invalid input and prohibited card funding without issuing credit',async()=>{
 for(const amount of [0,99,1.5,1000001,'10000'])await assert.rejects(service.createWalletTopup(customer,{requestId:'invalid-topup',amountPaise:amount}),{code:'invalid-argument'});
 await assert.rejects(service.createWalletTopup(null,{requestId:'anon',amountPaise:10000}),{code:'unauthenticated'});
 const o=await service.createWalletTopup(customer,{requestId:'topup-credit-card',amountPaise:10000});
 const payment={id:'pay_card_topup',order_id:o.orderId,amount:10000,currency:'INR',status:'captured',method:'card',card:{type:'credit'}};
 await assert.rejects(service.capturePayment({...payment,amount:1}),{code:'permission-denied'});
 await assert.rejects(service.capturePayment(payment,'live'),{code:'permission-denied'});
 await service.capturePayment(payment);await service.capturePayment(payment);
 assert.equal((await db.doc('wallets/customer_test').get()).exists,false);
 assert.equal((await service.checkWalletTopup(customer,{topupId:o.topupId})).status,'refundPending');
 await service.processRefund(o.topupId);
 assert.equal((await db.doc('walletTopups/'+o.topupId).get()).data().refundStatus,'processed');assert.equal(provider.refundCalls,1);
});

test('scheduled top-up reconciliation recovers a lost callback and keeps unpaid top-ups uncredited',async()=>{
 const o=await service.createWalletTopup(customer,{requestId:'topup-lost',amountPaise:5000});
 assert.equal((await service.reconcileWalletTopup(o.topupId)).paymentStatus,'unpaid');
 provider.payments.set('pay_lost_topup',{id:'pay_lost_topup',order_id:o.orderId,amount:5000,currency:'INR',status:'captured',method:'netbanking'});
 assert.equal((await service.reconcileWalletTopup(o.topupId)).status,'credited');await service.reconcileWalletTopup(o.topupId);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,5000);
});

test('wallet capture after the Customer role is removed returns to source without creating stranded credit',async()=>{
 const o=await service.createWalletTopup(customer,{requestId:'topup-role-removed',amountPaise:5000});
 await db.doc('users/customer').update({'deletedRoles.customer':Timestamp.fromMillis(clock)});
 await service.capturePayment({id:'pay_removed_topup',order_id:o.orderId,amount:5000,currency:'INR',status:'captured',method:'upi'});
 assert.equal((await db.doc('wallets/customer_test').get()).exists,false);
 assert.equal((await db.doc('refunds/'+o.topupId).get()).data().amount,5000);
 await service.processRefund(o.topupId);assert.equal(provider.refundCalls,1);
});

test('Customer deletion blocks an open top-up or funded live wallet rather than silently losing paid credit',async()=>{
 service.accounts={deleteUser:async()=>{}};service.evidence.deletePrefix=async()=>{};
 const verified={...customer,token:{...customer.token,auth_time:clock/1000}};
 const o=await service.createWalletTopup(customer,{requestId:'topup-delete-guard',amountPaise:5000});
 await assert.rejects(service.deleteAccount(verified,{role:'customer',confirm:true}),{code:'failed-precondition'});
 await db.doc('walletTopups/'+o.topupId).update({status:'credited',paymentStatus:'captured'});
 await db.doc('wallets/customer_live').set({customerId:'customer',paymentMode:'live',creditPaise:5000});
 await assert.rejects(service.deleteAccount(verified,{role:'customer',confirm:true}),{code:'failed-precondition'});
 assert.equal((await db.doc('users/customer').get()).data().deletingRole,undefined);
});

const walletTimePolicy={kind:'walletByTime',creditMinutes:5,cutoffMinutes:120,lateCreditBps:5000,serviceFailure:'wallet'};
async function walletTimeBooking(requestId,patch={},funding={method:'upi'}) {
 const b=await service.createBooking(customer,{...input(requestId),acceptedCancellationPolicy:walletTimePolicy,...patch});
 const c=await service.checkout(customer,b);
 if(c.orderId) {
  const p={id:'pay_'+requestId,order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured',...funding};provider.payments.set(p.id,p);await service.capturePayment(p);
 }
 return b;
}

test('new wallet policy requires disclosed terms; early cash cancellation credits once and releases assigned Captain/capacity',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy});
 await assert.rejects(service.createBooking(customer,input('stale-client')),{code:'failed-precondition'});
 const b=await walletTimeBooking('wallet-time-early');await service.claim(auth('captain1'),{orderId:b.bookingId});
 const o=(await db.doc(`orders/${b.bookingId}`).get()).data(),q=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 assert.equal(q.walletCreditPaise,14900);assert.equal(q.cashRefundPaise,0);assert.equal(q.phase,'fullCredit');
 assert.equal(q.creditCutoffAt,o.slotStart.toMillis()-120*60000);
 await assert.rejects(service.getCancellationQuote(auth('other'),{orderId:b.bookingId}),{code:'permission-denied'});
 await assert.rejects(service.cancel(customer,{orderId:b.bookingId}),{code:'failed-precondition'});
 await Promise.all([service.cancel(customer,{orderId:b.bookingId,confirmation:q.confirmation}),service.cancel(customer,{orderId:b.bookingId,confirmation:q.confirmation})]);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,14900);
 assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).exists,false);assert.equal(provider.refundCalls,0);
 assert.equal((await db.doc(`captains/captain1`).get()).data().activeJobCount,0);
 assert.equal((await db.doc(`slotCapacity/${o.slotKey}`).get()).data().reserved,0);
 assert.equal((await db.collection('jobOffers').where('orderId','==',b.bookingId).get()).docs.every(d=>d.data().status==='withdrawn'),true);
});

test('both grace and two-hour quote boundaries require a fresh explicit confirmation',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy});
 const b=await walletTimeBooking('wallet-time-boundary',{startHour:12,endHour:14});
 const early=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 clock+=300001;await assert.rejects(service.cancel(customer,{orderId:b.bookingId,confirmation:early.confirmation}),{code:'failed-precondition'});
 const half=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 assert.equal(half.walletCreditPaise,7450);assert.equal(half.feePaise,7450);
 clock=Date.parse('2026-11-01T10:00:00+05:30');assert.equal((await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote.confirmation,half.confirmation);
 clock++;await assert.rejects(service.cancel(customer,{orderId:b.bookingId,confirmation:half.confirmation}),{code:'failed-precondition'});
 const zero=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 assert.equal(zero.walletCreditPaise,0);assert.equal(zero.feePaise,14900);assert.equal(zero.phase,'noCredit');
 await service.cancel(customer,{orderId:b.bookingId,confirmation:zero.confirmation});
 const o=(await db.doc(`orders/${b.bookingId}`).get()).data();assert.equal(o.refundStatus,'none');assert.equal(o.cancellationFeePaise,14900);assert.equal(o.cancellationBenefit.creditPaise,0);
 assert.equal((await db.collection('refunds').get()).size,0);
});

test('mixed and all-wallet payments use total value and returned credits pay for a real next booking without Razorpay',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy,vehicleTypes:config.vehicleTypes.map(t=>t.kind==='hatchback'?{...t,pricePaise:15000}:t)});
 await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',creditPaise:5000,freeWashes:0});
 const b=await walletTimeBooking('wallet-time-mixed',{useCredit:true,expectedAmountPaise:10000,startHour:12,endHour:14});clock+=300001;
 const q=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;assert.equal(q.walletCreditPaise,7500);
 await service.cancel(customer,{orderId:b.bookingId,confirmation:q.confirmation});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7500);
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({lastSeenAt:Timestamp.fromMillis(clock)});
 const next=await walletTimeBooking('wallet-time-next',{useCredit:true,expectedAmountPaise:7500,startHour:12,endHour:14});
 const full=(await service.getCancellationQuote(customer,{orderId:next.bookingId})).quote;assert.equal(full.walletCreditPaise,15000);
 await service.cancel(customer,{orderId:next.bookingId,confirmation:full.confirmation});assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,15000);
 const before=counter,covered=await walletTimeBooking('wallet-time-covered',{useCredit:true,expectedAmountPaise:0,startHour:12,endHour:14});assert.equal(counter,before);
 const cq=(await service.getCancellationQuote(customer,{orderId:covered.bookingId})).quote;await service.cancel(customer,{orderId:covered.bookingId,confirmation:cq.confirmation});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,15000);assert.equal((await db.doc('wallets/customer_live').get()).exists,false);
});

test('service failure after the no-credit deadline returns full wallet value without a refund',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy});
 const b=await walletTimeBooking('wallet-time-service-failure');clock=Date.parse('2026-11-01T10:01:00+05:30');
 await service.cancel({uid:'customer'},{orderId:b.bookingId},{expired:true});await service.cancel({uid:'customer'},{orderId:b.bookingId},{expired:true});
 const o=(await db.doc(`orders/${b.bookingId}`).get()).data();assert.equal(o.cancellationBenefit.phase,'serviceFailure');assert.equal(o.cancellationFeePaise,0);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,14900);assert.equal((await db.collection('refunds').get()).size,0);
});

test('late capture after unpaid cancellation credits cash once without restoring the same reserved credit twice',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy});
 await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',creditPaise:5000,freeWashes:0});
 const b=await service.createBooking(customer,{...input('wallet-time-late-capture'),useCredit:true,acceptedCancellationPolicy:walletTimePolicy}),c=await service.checkout(customer,b);
 await service.cancel(customer,{orderId:b.bookingId});assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,5000);
 const p={id:'pay_time_late',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured',method:'upi'};
 await service.capturePayment(p);await service.capturePayment(p);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,14900);assert.equal((await db.collection('refunds').get()).size,0);
});

test('unavailable capacity credits full wallet value but prohibited card funding is refunded to source',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy,paymentPolicy:'no-credit-card-checkout'});
 const b=await service.createBooking(customer,{...input('wallet-time-no-capacity'),acceptedCancellationPolicy:walletTimePolicy}),c=await service.checkout(customer,b);
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({approved:false});
 await service.capturePayment({id:'pay_no_capacity',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured',method:'upi'});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,14900);assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).exists,false);
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({approved:true});
 const rejected=await walletTimeBooking('wallet-time-rejected',{}, {method:'card',card:{type:'credit'}});
 assert.equal((await db.doc(`refunds/${rejected.bookingId}`).get()).data().amount,14900);assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,14900);
});

test('a human-upheld wash problem returns full wallet value once and voids the earning',async()=>{
 clock=Date.parse('2026-11-01T08:01:00+05:30');
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy});
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({lastSeenAt:Timestamp.fromMillis(clock)});
 const b=await walletTimeBooking('wallet-time-upheld');const d={orderId:b.bookingId};await service.claim(auth('captain1'),d);await service.progress(auth('captain1'),{...d,action:'arrived'});
 for(let side=0;side<4;side++)await service.evidenceUploaded(auth('captain1'),{...d,stage:'before',side});await service.progress(auth('captain1'),{...d,action:'start'});
 for(let side=0;side<4;side++)await service.evidenceUploaded(auth('captain1'),{...d,stage:'after',side});await service.progress(auth('captain1'),{...d,action:'finish'});
 await service.reportProblem(customer,{...d,kind:'notClean',note:'Approved human review fixture'});
 await service.resolveDispute({...d,outcome:'upheld',note:'Human review upheld the report'});await service.resolveDispute({...d,outcome:'upheld',note:'Human review upheld the report'});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,14900);assert.equal((await db.doc(`earnings/${b.bookingId}`).get()).data().status,'voided');assert.equal((await db.collection('refunds').get()).size,0);
});

test('wallet-by-time activation preserves previous cash-refund terms and uses the actual confirmed window after a server move',async()=>{
 const old=await paid('wallet-time-old-policy');
 await db.doc('config/operations').update({cancellationPolicy:walletTimePolicy});await service.cancel(customer,{orderId:old.bookingId});assert.equal((await db.doc(`refunds/${old.bookingId}`).get()).data().amount,14900);
 const b=await walletTimeBooking('wallet-time-pinned',{startHour:12,endHour:14});const ref=db.doc(`orders/${b.bookingId}`),o=(await ref.get()).data();
 await ref.update({slotStart:Timestamp.fromMillis(o.slotStart.toMillis()+4*3600000)});clock=o.slotStart.toMillis()-60000;
 const moved=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 assert.equal(moved.phase,'partialCredit');assert.equal(moved.creditCutoffAt,o.slotStart.toMillis()+2*3600000);
});

test('a credit-funded capture never assigns a job and queues one full original-merchant refund',async()=>{
 await db.doc('config/operations').update({paymentPolicy:'no-credit-cards',checkoutConfigId:'config_no_credit'});
 for(const [index,funding] of [{method:'card',card:{type:'credit'}},{method:'upi',upi:{payer_account_type:'credit_card'}}].entries()){
  const b=await service.createBooking(customer,input('blocked-funding-'+index)),c=await service.checkout(customer,b);
  assert.equal(c.checkoutConfigId,'config_no_credit');
  const p={id:'pay_blocked_'+index,order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured',...funding};provider.payments.set(p.id,p);
  await service.verifyPayment(customer,{...b,orderId:c.orderId,paymentId:p.id,signature:'valid'});
  await service.capturePayment(p);
  const order=(await db.doc('orders/'+b.bookingId).get()).data();assert.equal(order.status,'cancelled');assert.equal(order.cancellationReason,'paymentMethodNotAllowed');assert.equal(order.capacityReserved,false);
  assert.equal((await db.collection('jobOffers').where('orderId','==',b.bookingId).get()).empty,true);
  const refund=(await db.doc('refunds/'+b.bookingId).get()).data();assert.equal(refund.amount,c.amount);assert.equal(refund.paymentMerchant,'trustkeyper');
  await service.processRefund(b.bookingId);assert.equal((await db.doc('orders/'+b.bookingId).get()).data().refundStatus,'processed');
 }
 assert.equal(provider.refundCalls,2);
});
test('new funding policy is snapshotted and approved bank UPI remains bookable',async()=>{
 await db.doc('config/operations').update({paymentPolicy:'no-credit-cards',checkoutConfigId:'config_no_credit'});
 const b=await service.createBooking(customer,input()),c=await service.checkout(customer,b);
 await db.doc('config/operations').update({paymentPolicy:null});
 const p={id:'pay_bank',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured',method:'upi',upi:{payer_account_type:'bank_account'}};
 await service.capturePayment(p);assert.equal((await db.doc('orders/'+b.bookingId).get()).data().status,'searching');
});
test('unapproved Captain submission adopts current mode without approving or relabelling old bookings',async()=>{
 const old=await service.createBooking(customer,input('old-test-booking'));
 await service.register(auth('new-captain'),{role:'captain',name:'New Captain'});
 await service.captainPayout(auth('new-captain'),{method:'upi',upi:'applicant@bank'});
 await db.doc('config/operations').update({paymentMode:'live',paymentMerchant:'washkrew'});
 await service.submitCaptainApplication(auth('new-captain'),{societyIds:['soc_avatar']});
 const c=(await db.doc('captains/new-captain').get()).data();assert.equal(c.paymentMode,'live');assert.equal(c.approved,false);assert.equal(c.online,false);assert.equal(c.kycStatus,'underReview');
 assert.equal((await db.doc('orders/'+old.bookingId).get()).data().paymentMode,'test');
});
test('route ETA uses actual shared location, throttles refresh and rejects stale assignment results',async()=>{
  const ref=db.doc('orders/route-test');await ref.set({captainId:'captain1',status:'onTheWay',societyId:'soc_avatar',vehiclePosition:{latitude:17.4,longitude:78.35}});
  let calls=0;service.maps={arrival:async()=>{calls++;return {seconds:180,distanceMetres:1300};}};
  const location={orderId:ref.id,latitude:17.41,longitude:78.36};
  await assert.rejects(service.location(customer,location),{code:'permission-denied'});
  await service.location(auth('captain1'),location);assert.equal((await ref.get()).data().arrivalEstimateAt.toMillis(),clock+180000);
  clock+=15000;await service.location(auth('captain1'),location);assert.equal(calls,1);
  clock+=90000;service.maps={arrival:async()=>{await ref.update({status:'washing'});return {seconds:900,distanceMetres:9000};}};
  await service.location(auth('captain1'),location);assert.equal((await ref.get()).data().arrivalDistanceMetres,1300);
});
test('route provider outages retain private GPS and clear ETA instead of inventing one',async()=>{
  const ref=db.doc('orders/route-fail');await ref.set({captainId:'captain1',status:'onTheWay',societyId:'soc_avatar',vehiclePosition:{latitude:17.4,longitude:78.35}});
  service.maps={arrival:async()=>{throw Error('unavailable');}};
  await service.location(auth('captain1'),{orderId:ref.id,latitude:17.41,longitude:78.36});
  assert.equal((await ref.get()).data().arrivalStatus,'unavailable');assert.equal((await ref.get()).data().arrivalEstimateAt,undefined);
  assert.equal((await ref.collection('tracking').doc('current').get()).data().latitude,17.41);
});
test('server training rejects skipping, survives reopening and grades the current quiz',async()=>{
  const training={version:'approved-v1',required:true,videos:[0,1,2].map(()=>({url:'https://example.test/approved.mp4',seconds:20}))};
  await db.doc('config/operations').update({training});
  const captain=auth('captain1');
  await assert.rejects(service.submitQuiz(captain,{version:'wash-safety-1',answers:[0,0,1,0,0]}),{code:'failed-precondition'});
  let session=await service.startTraining(captain,{index:0});
  assert.equal((await service.trainingHeartbeat(captain,{index:0,session:session.session,positionSeconds:20})).completed,false);
  session=await service.startTraining(captain,{index:0});assert.equal(session.watchedSeconds,0);
  for(let index=0;index<3;index++){
    const s=await service.startTraining(captain,{index});
    clock+=10000;assert.equal((await service.trainingHeartbeat(captain,{index,session:s.session,positionSeconds:10})).completed,false);
    clock+=10000;assert.equal((await service.trainingHeartbeat(captain,{index,session:s.session,positionSeconds:20})).completed,true);
  }
  assert.deepEqual(await service.submitQuiz(captain,{version:'wash-safety-1',answers:[0,0,1,0,0]}),{score:5,passed:true});
  await db.doc('config/operations').update({'training.version':'approved-v2'});
  await assert.rejects(service.submitQuiz(captain,{version:'wash-safety-1',answers:[0,0,1,0,0]}),{code:'failed-precondition'});
});
test('unpublished training never reports completion and owner work restrictions cannot be bypassed',async()=>{
  await assert.rejects(service.startTraining(auth('captain1'),{index:0}),{code:'failed-precondition'});
  await service.setCaptainPolicy({captainId:'captain1',workStatus:'blocked',jobLimit:2,levelDay:1,reason:'Manual test review'});
  await assert.rejects(service.captainOnline(auth('captain1'),{online:true}),{code:'failed-precondition'});
  const available=await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'});assert.equal(available.slots.some(s=>s.available),true);
  await service.setCaptainPolicy({captainId:'captain2',workStatus:'refresher',jobLimit:2,levelDay:1,reason:'Manual test review'});
  assert.equal((await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'})).slots.some(s=>s.available),false);
  await service.scheduleIntro({captainId:'captain1',at:new Date(clock+3600000).toISOString()});
  assert.match((await db.doc('captains/captain1').get()).data().introCallLabel,/IST/);
});
test('6 Dec: a Captain can start early on the booking day after the warning; offline taps keep their time',async()=>{
  const ref=db.doc('orders/early-test');
  await ref.set({captainId:'captain1',customerId:'customer',status:'onTheWay',slotStart:Timestamp.fromMillis(clock+3*3600000),paymentMode:'test',evidence:Object.fromEntries([0,1,2,3].map(i=>[`before_${i}`,{path:`orders/early-test/captain1/before_${i}.jpg`}]))});
  await assert.rejects(service.progress(auth('captain1'),{orderId:ref.id,action:'arrived'}),{code:'failed-precondition'});
  const tappedAt=clock-60000;
  await service.progress(auth('captain1'),{orderId:ref.id,action:'arrived',early:true,tappedAt});
  let o=(await ref.get()).data();assert.equal(o.arrivedAt.toMillis(),tappedAt);assert.equal(o.startedEarly,true);
  await service.progress(auth('captain1'),{orderId:ref.id,action:'start',early:true});
  o=(await ref.get()).data();assert.equal(o.status,'washing');
  const notes=(await db.collection('notifications').where('kind','==','captainEarly').get()).docs;
  assert.equal(notes.length,1);assert.equal(notes[0].data().recipientId,'customer');
  // Another day stays closed, warning or not; a tap time in the future is ignored.
  await ref.set({captainId:'captain1',customerId:'customer',status:'onTheWay',slotStart:Timestamp.fromMillis(clock+30*3600000),paymentMode:'test'});
  await assert.rejects(service.progress(auth('captain1'),{orderId:ref.id,action:'arrived',early:true}),{code:'failed-precondition'});
});
test('6 Dec: the per-job selfie is assignment-bound, kept as a record and never compared or reviewed',async()=>{
  const ref=db.doc('orders/identity-test');await ref.set({captainId:'captain1',customerId:'customer',status:'onTheWay',arrivedAt:Timestamp.fromMillis(clock),slotStart:Timestamp.fromMillis(clock-1000),paymentMode:'test',evidence:Object.fromEntries([0,1,2,3].map(i=>[`before_${i}`,{path:`orders/identity-test/captain1/before_${i}.jpg`}]))});
  await db.doc('privateConfig/photoChecks').set({enabled:true,paymentMode:'test'});
  const removed=[];service.evidence.deletePrefix=async p=>removed.push(p);service.photoChecks={compare:async()=>{throw Error('No face comparison any more.');}};
  await assert.rejects(service.beginIdentity(customer,{orderId:ref.id}),{code:'permission-denied'});
  // 8 Dec (Aman): the selfie is optional. When the Captain takes one it is still recorded.
  const attempt=await service.beginIdentity(auth('captain1'),{orderId:ref.id});
  await assert.rejects(service.verifyIdentity(auth('captain2'),{orderId:ref.id,session:attempt.session}),{code:'permission-denied'});
  const result=await service.verifyIdentity(auth('captain1'),{orderId:ref.id,session:attempt.session});
  assert.equal(result.verified,true);assert.equal(result.status,'recorded');
  assert.equal((await db.doc(`identityChecks/${ref.id}`).get()).data().status,'recorded');
  await service.progress(auth('captain1'),{orderId:ref.id,action:'start'});assert.equal((await ref.get()).data().status,'washing');
  // Kept as documentation past the old 24-hour cleanup, then removed with the booking's evidence.
  clock+=24*3600000+1;await service.cleanupIdentityChecks();
  assert.equal((await db.doc(`identityChecks/${ref.id}`).get()).exists,true);assert.equal(removed.includes(attempt.path),false);
  clock+=91*86400000;await service.cleanupIdentityChecks();
  assert.equal((await db.doc(`identityChecks/${ref.id}`).get()).exists,false);assert.ok(removed.includes(attempt.path));
});
test('post-payment AI toggle defaults off, is Customer-only and rejects stale ON replays',async()=>{
  const b=await service.createBooking(customer,input('ai-toggle')),ref=db.doc(`orders/${b.bookingId}`);
  assert.equal((await ref.get()).data().aiPhotoConsent.customer.allowed,false);
  const change=(enabled,expectedRevision=0)=>({orderId:ref.id,enabled,expectedRevision,policyVersion:aiChoice.aiPhotoConsentVersion});
  await assert.rejects(service.setBookingPhotoAi(customer,change(true)),{code:'failed-precondition'});
  const checkout=await service.checkout(customer,b);await service.capturePayment({id:'pay_ai_toggle',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'});
  await assert.rejects(service.setBookingPhotoAi(auth('captain1'),change(true)),{code:'permission-denied'});
  await assert.rejects(service.setBookingPhotoAi(auth('other'),change(true)),{code:'permission-denied'});
  assert.equal((await service.setBookingPhotoAi(customer,change(true))).enabled,true);
  assert.equal((await ref.get()).data().aiPhotoConsent.customer.recordedAt.toMillis(),clock);
  assert.equal((await service.setBookingPhotoAi(customer,change(false))).revision,2);
  await assert.rejects(service.setBookingPhotoAi(customer,change(true,0)),{code:'aborted'});
  assert.equal((await ref.get()).data().aiPhotoConsent.customer.allowed,false);
  await assert.rejects(service.setBookingPhotoAi(customer,{...change(true,2),enabled:'true'}),{code:'invalid-argument'});
  await service.setBookingPhotoAi(customer,change(true,2));
  await ref.update({status:'photosReady'});
  await assert.rejects(service.setBookingPhotoAi(customer,change(false,3)),{code:'failed-precondition'});
});

test('AI never reads or sends images without both parties permission, and manual review can finish the wash',async()=>{
  const ref=db.doc('orders/ai-consent'),captain=auth('captain1');
  const evidence=Object.fromEntries([0,1,2,3].map(i=>[`after_${i}`,{path:`orders/${ref.id}/captain1/after_${i}.jpg`,generation:'1',uploadedAt:Timestamp.fromMillis(clock)}]));
  await ref.set({captainId:'captain1',customerId:'customer',status:'washing',paymentMode:'test',slotStart:Timestamp.fromMillis(clock-1000),captainPayPaise:11600,evidence});
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test'});
  let reads=0,calls=0;service.evidence.read=async()=>{reads++;return Buffer.from('fixture');};service.photoChecks={reviewWash:async()=>{calls++;return [];}};
  await assert.rejects(service.checkWashPhotos(customer,{orderId:ref.id,...aiChoice}),{code:'permission-denied'});
  assert.equal((await service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice})).status,'manualReview');
  assert.equal(reads,0);assert.equal(calls,0);
  await ref.update({aiPhotoConsent:customerAi});
  assert.equal((await service.checkWashPhotos(captain,{orderId:ref.id})).status,'manualReview');
  assert.equal(reads,0);assert.equal(calls,0);
  await assert.rejects(service.checkWashPhotos(captain,{orderId:ref.id,aiPhotoConsent:'true'}),{code:'invalid-argument'});
  assert.equal((await service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice})).status,'checked');
  assert.equal(reads,4);assert.equal(calls,1);
  await ref.update({'evidence.after_0.generation':'2'});
  service.evidence.metadata=async path=>({contentType:'image/jpeg',size:100,generation:path.endsWith('after_0.jpg')?'2':'1'});
  await assert.rejects(service.progress(captain,{orderId:ref.id,action:'finish'}),{code:'failed-precondition'});
  assert.equal((await service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice,aiPhotoConsent:false})).status,'manualReview');
  assert.equal(reads,4);assert.equal(calls,1);
  assert.equal((await ref.get()).data().aiPhotoConsent.captain.allowed,false);
  await service.progress(captain,{orderId:ref.id,action:'finish'});
  assert.equal((await ref.get()).data().status,'photosReady');
  assert.equal((await db.doc(`earnings/${ref.id}`).get()).data().status,'awaitingApproval');
  await service.approve(customer,{orderId:ref.id});
  assert.equal((await ref.get()).data().status,'approved');
});

test('turning OFF before model dispatch prevents inference; turning OFF after dispatch discards its result',async()=>{
  const ref=db.doc('orders/ai-toggle-race'),captain=auth('captain1');
  const evidence=Object.fromEntries([0,1,2,3].map(i=>[`after_${i}`,{path:`orders/${ref.id}/captain1/after_${i}.jpg`,uploadedAt:Timestamp.fromMillis(clock)}]));
  await ref.set({captainId:'captain1',customerId:'customer',paymentStatus:'captured',status:'washing',paymentMode:'test',evidence,aiPhotoConsent:customerAi});
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test'});
  service.evidence.read=async()=>Buffer.from('fixture');
  const change=(enabled,expectedRevision)=>service.setBookingPhotoAi(customer,{orderId:ref.id,enabled,expectedRevision,policyVersion:aiChoice.aiPhotoConsentVersion});
  let started,release,calls=0;
  let entered=new Promise(r=>started=r),waiting=new Promise(r=>release=r);
  service.photoChecks={reviewWash:async(_photos,{authorize})=>{started();await waiting;await authorize(true);calls++;return [{side:0,reason:'Old result'}];}};
  let running=service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice});await entered;
  await change(false,0);release();assert.equal((await running).status,'manualReview');assert.equal(calls,0);
  await change(true,1);
  entered=new Promise(r=>started=r);waiting=new Promise(r=>release=r);
  service.photoChecks={reviewWash:async(_photos,{authorize})=>{await authorize(true);calls++;started();await waiting;return [{side:0,reason:'Stale result must not appear'}];}};
  running=service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice});await entered;
  assert.equal((await change(false,2)).checkMayHaveStarted,true);
  release();assert.equal((await running).status,'manualReview');assert.equal(calls,1);
  assert.deepEqual((await ref.get()).data().photoReview.issues,[]);
  await change(true,3);
  entered=new Promise(r=>started=r);waiting=new Promise(r=>release=r);
  service.photoChecks={reviewWash:async(_photos,{authorize})=>{started();await waiting;await authorize(true);calls++;return [];}};
  running=service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice});await entered;
  await change(false,4);await change(true,5);release();
  assert.equal((await running).status,'settingsChanged');assert.equal(calls,1);
});

test('send-without-AI finishes directly, even with an enabled toggle, without skipping real evidence or Customer approval',async()=>{
  const ref=db.doc('orders/direct-photo-send'),captain=auth('captain1');let reads=0,calls=0;
  const evidence=Object.fromEntries([0,1,2].map(i=>[`after_${i}`,{path:`orders/${ref.id}/captain1/after_${i}.jpg`}]));
  await ref.set({captainId:'captain1',customerId:'customer',status:'washing',paymentMode:'test',slotStart:Timestamp.fromMillis(clock-1000),captainPayPaise:11600,evidence,aiPhotoConsent:customerAi});
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test'});
  service.evidence.read=async()=>{reads++;return Buffer.from('fixture');};service.photoChecks={reviewWash:async()=>{calls++;return [];}};
  const request={orderId:ref.id,action:'finish',skipPhotoAi:true,...aiChoice,aiPhotoConsent:false};
  await assert.rejects(service.progress(captain,request),{code:'failed-precondition'});
  await ref.update({'evidence.after_3':{path:`orders/${ref.id}/captain1/after_3.jpg`}});
  await service.progress(captain,request);
  assert.equal((await ref.get()).data().status,'photosReady');assert.equal((await ref.get()).data().photoReview.status,'manualReview');
  assert.equal(reads,0);assert.equal(calls,0);
  assert.equal((await db.doc(`earnings/${ref.id}`).get()).data().status,'awaitingApproval');
  await service.approve(customer,{orderId:ref.id});assert.equal((await ref.get()).data().status,'approved');
});

test('AI attempt limits survive toggle changes and identical checked photos reuse the cached result',async()=>{
  const ref=db.doc('orders/ai-cost-limit'),captain=auth('captain1');let calls=0;
  await ref.set({captainId:'captain1',customerId:'customer',paymentStatus:'captured',status:'washing',paymentMode:'test',aiPhotoConsent:customerAi,evidence:Object.fromEntries([0,1,2,3].map(i=>[`after_${i}`,{path:`orders/${ref.id}/captain1/after_${i}.jpg`}] ))});
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test'});service.evidence.read=async()=>Buffer.from('fixture');service.photoChecks={reviewWash:async()=>{calls++;return [];}};
  for(let i=0;i<5;i++){
    if(i>0){await service.setBookingPhotoAi(customer,{orderId:ref.id,enabled:false,expectedRevision:0,policyVersion:aiChoice.aiPhotoConsentVersion});await service.setBookingPhotoAi(customer,{orderId:ref.id,enabled:true,expectedRevision:i*2-1,policyVersion:aiChoice.aiPhotoConsentVersion});}
    await service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice});
    await service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice});assert.equal(calls,i+1);
  }
  await service.setBookingPhotoAi(customer,{orderId:ref.id,enabled:false,expectedRevision:8,policyVersion:aiChoice.aiPhotoConsentVersion});
  await service.setBookingPhotoAi(customer,{orderId:ref.id,enabled:true,expectedRevision:9,policyVersion:aiChoice.aiPhotoConsentVersion});
  await assert.rejects(service.checkWashPhotos(captain,{orderId:ref.id,...aiChoice}),{code:'resource-exhausted'});assert.equal(calls,5);
});

test('old Captain clients can finish manually without a popup-driven AI transfer',async()=>{
  const ref=db.doc('orders/legacy-photo-client');await ref.set({captainId:'captain1',status:'washing',paymentMode:'test',aiPhotoConsent:customerAi,evidence:Object.fromEntries([0,1,2,3].map(i=>[`after_${i}`,{path:`orders/${ref.id}/captain1/after_${i}.jpg`}]))});
  service.evidence.read=async()=>{throw Error('No legacy AI read allowed');};
  const result=await service.checkWashPhotos(auth('captain1'),{orderId:ref.id,aiPhotoConsent:true,aiPhotoConsentVersion:'vehicle-after-photos-v1'});
  assert.equal(result.status,'manualReview');assert.equal(result.consentPolicyVersion,'vehicle-after-photos-v1');
});

test('photo review binds the current evidence, requires warning acknowledgement and never approves the wash',async()=>{
  const ref=db.doc('orders/photo-review');await ref.set({aiPhotoConsent:customerAi,captainId:'captain1',customerId:'customer',status:'washing',paymentMode:'test',slotStart:Timestamp.fromMillis(clock-1000),captainPayPaise:11600,evidence:Object.fromEntries([0,1,2,3].map(i=>[`after_${i}`,{path:`orders/photo-review/captain1/after_${i}.jpg`,uploadedAt:Timestamp.fromMillis(clock)}]))});
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test'});
  service.evidence.read=async()=>Buffer.from('fixture');let calls=0;service.photoChecks={reviewWash:async()=>{calls++;return [{side:2,reason:'Visible dust; review the left side.'}];}};
  await assert.rejects(service.checkWashPhotos(customer,{orderId:ref.id,...aiChoice}),{code:'permission-denied'});
  assert.equal((await service.checkWashPhotos(auth('captain1'),{orderId:ref.id,...aiChoice})).issues[0].side,2);
  await service.checkWashPhotos(auth('captain1'),{orderId:ref.id,...aiChoice});assert.equal(calls,1);
  await assert.rejects(service.progress(auth('captain1'),{orderId:ref.id,action:'finish'}),{code:'failed-precondition'});
  await service.progress(auth('captain1'),{orderId:ref.id,action:'finish',acknowledgePhotoIssues:true});
  assert.equal((await ref.get()).data().status,'photosReady');assert.equal((await db.doc(`earnings/${ref.id}`).get()).data().status,'awaitingApproval');
});
test('photo-review outages are labelled honestly and can retry without retaking unchanged evidence',async()=>{
  const ref=db.doc('orders/review-outage');await ref.set({aiPhotoConsent:customerAi,captainId:'captain1',status:'washing',paymentMode:'test',evidence:Object.fromEntries([0,1,2,3].map(i=>[`after_${i}`,{path:`orders/review-outage/captain1/after_${i}.jpg`,uploadedAt:Timestamp.fromMillis(clock)}]))});
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test'});service.evidence.read=async()=>Buffer.from('fixture');
  service.photoChecks={reviewWash:async()=>{throw Error('Provider offline');}};
  assert.equal((await service.checkWashPhotos(auth('captain1'),{orderId:ref.id,...aiChoice})).status,'unavailable');
  clock+=31000;service.photoChecks={reviewWash:async()=>[]};
  assert.deepEqual(await service.checkWashPhotos(auth('captain1'),{orderId:ref.id,...aiChoice}),{issues:[],status:'checked',consentPolicyVersion:'vehicle-after-photos-toggle-v2'});
});

test('photo-review status recovery is read-only, current-evidence-bound and still works after submission',async()=>{
  const ref=db.doc('orders/review-response-lost'),captain=auth('captain1'),input={orderId:ref.id,...aiChoice};
  const evidence=Object.fromEntries([0,1,2,3].map(i=>[`after_${i}`,{path:`orders/${ref.id}/captain1/after_${i}.jpg`,generation:'1',uploadedAt:Timestamp.fromMillis(clock)}]));
  await ref.set({aiPhotoConsent:customerAi,captainId:'captain1',status:'washing',paymentMode:'test',evidence});
  let checks=0;service.evidence.read=async()=>Buffer.from('fixture');service.photoChecks={reviewWash:async()=>{checks++;return [];}};
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test'});
  assert.equal((await service.checkWashPhotos(captain,{...input,statusOnly:true})).status,'notChecked');assert.equal(checks,0);
  await assert.rejects(service.checkWashPhotos(customer,{...input,statusOnly:true}),{code:'permission-denied'});
  await service.checkWashPhotos(captain,input);
  assert.equal((await service.checkWashPhotos(captain,{...input,statusOnly:true})).status,'checked');assert.equal(checks,1);
  await ref.update({'evidence.after_0.generation':'2'});
  assert.equal((await service.checkWashPhotos(captain,{...input,statusOnly:true})).status,'notChecked');assert.equal(checks,1);
  await service.checkWashPhotos(captain,input);
  await ref.update({status:'photosReady'});
  assert.equal((await service.checkWashPhotos(captain,input)).status,'checked');assert.equal(checks,2);
});
test('live checkout through Customer approval enforces private identity and photos while historical test photo checks stay usable',async()=>{
  const live={...provider,keyId:'rzp_live_fixture',payments:new Map()};
  service.paymentProviders={test:provider,'washkrew:live':live};
  await db.doc('config/operations').update({paymentMode:'live',paymentMerchant:'washkrew',paymentPolicy:'no-credit-card-checkout',checkoutConfigId:'config_fixture'});
  await db.doc('captains/captain1').update({paymentMode:'live'});
  await db.doc('privateConfig/photoChecks').set({enabled:true,aiEnabled:true,paymentMode:'test',paymentModes:['test','live']});
  const calls={compare:0,quality:0,review:0};service.evidence.read=async()=>Buffer.from('isolated fixture');service.evidence.deletePrefix=async()=>{};
  service.photoChecks={compare:async()=>{calls.compare++;return {status:'candidateMatch'};},quality:async()=>{calls.quality++;return {issue:null};},reviewWash:async()=>{calls.review++;return [];}};
  const b=await service.createBooking(customer,input('live-photo-flow')),checkout=await service.checkout(customer,b),d={orderId:b.bookingId},captain=auth('captain1');
  const payment={id:'pay_live_photo_fixture',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured',method:'upi',upi:{payer_account_type:'credit_card'}};
  live.payments.set(payment.id,payment);await service.captureWebhookPayment(payment.id,'live',checkout.orderId,'washkrew');
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().paymentStatus,'captured');
  await service.setBookingPhotoAi(customer,{orderId:b.bookingId,enabled:true,expectedRevision:0,policyVersion:aiChoice.aiPhotoConsentVersion});
  await service.claim(captain,d);clock=Date.parse('2026-11-01T08:00:00+05:30');await service.progress(captain,{...d,action:'arrived'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(captain,{...d,stage:'before',side});
  // 8 Dec (Aman): no selfie needed before starting the wash.
  await service.progress(captain,{...d,action:'start'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(captain,{...d,stage:'after',side});
  await assert.rejects(service.progress(captain,{...d,action:'finish'}),{code:'failed-precondition'});
  await service.checkWashPhotos(captain,{...d,...aiChoice});await service.progress(captain,{...d,action:'finish'});
  assert.equal((await db.doc(`earnings/${b.bookingId}`).get()).data().status,'awaitingApproval');
  await assert.rejects(service.approve(captain,d),{code:'permission-denied'});await service.approve(customer,d);await service.rate(customer,{...d,stars:5});
  const earning=(await db.doc(`earnings/${b.bookingId}`).get()).data();assert.equal(earning.status,'approved');assert.equal(earning.paymentMode,'live');
  const old=db.doc('orders/historical-photo-job');await old.set({captainId:'captain2',status:'onTheWay',arrivedAt:Timestamp.fromMillis(clock),paymentMode:'test'});
  const previous=await service.beginIdentity(auth('captain2'),{orderId:old.id});assert.equal((await service.verifyIdentity(auth('captain2'),{orderId:old.id,session:previous.session})).verified,true);
  assert.deepEqual(calls,{compare:0,quality:8,review:1}); // 6 Dec: job selfies are recorded, never compared
});

test('enabled photo processing cannot be bypassed by another booking mode or malformed explicit modes',async()=>{
  const ref=db.doc('orders/mode-gate'),captain=auth('captain1'),d={orderId:ref.id};
  await ref.set({captainId:'captain1',status:'onTheWay',paymentMode:'live',arrivedAt:Timestamp.fromMillis(clock),slotStart:Timestamp.fromMillis(clock-1000)});
  for(const modes of [undefined,[],['live','unknown'],['live','live']]){
    await db.doc('privateConfig/photoChecks').set({enabled:true,paymentMode:'test',...(modes?{paymentModes:modes}:{})});
    await assert.rejects(service.beginIdentity(captain,d),{code:'failed-precondition'});
    await assert.rejects(service.evidenceUploaded(captain,{...d,stage:'before',side:0}),{code:'failed-precondition'});
    await assert.rejects(service.progress(captain,{...d,action:'start'}),{code:'failed-precondition'});
  }
  assert.equal((await ref.get()).data().evidence,undefined);
});

test('an uploaded identity capture cannot be verified after its five-minute capture session expires',async()=>{
  const ref=db.doc('orders/expired-capture'),captain=auth('captain1'),d={orderId:ref.id};
  await ref.set({captainId:'captain1',status:'onTheWay',arrivedAt:Timestamp.fromMillis(clock),paymentMode:'test'});
  await db.doc('privateConfig/photoChecks').set({enabled:true,paymentMode:'test'});
  let comparisons=0;service.photoChecks={compare:async()=>{comparisons++;return {status:'candidateMatch'};}};
  const attempt=await service.beginIdentity(captain,d);clock+=5*60000;
  await assert.rejects(service.verifyIdentity(captain,{...d,session:attempt.session}),{code:'permission-denied'});
  assert.equal(comparisons,0);assert.equal((await ref.get()).data().identityStatus,undefined);
  assert.equal((await db.doc(`identityChecks/${ref.id}`).get()).data().status,'uploading');
});

test('evidence registration notes decoded quality without blocking and cannot use an overwritten image generation',async()=>{
  const ref=db.doc('orders/quality-proof');await ref.set({captainId:'captain1',status:'onTheWay',arrivedAt:Timestamp.fromMillis(clock),slotStart:Timestamp.fromMillis(clock-1000),paymentMode:'test',identityStatus:'verified'});
  await db.doc('privateConfig/photoChecks').set({enabled:true,paymentMode:'test'});let checks=0;
  service.evidence.metadata=async()=>({contentType:'image/jpeg',size:100,generation:'1'});service.evidence.read=async()=>Buffer.from('local fixture');
  service.photoChecks={quality:async()=>{checks++;return {issue:'tooDark'};}};
  await assert.rejects(service.evidenceUploaded(customer,{orderId:ref.id,stage:'before',side:0}),{code:'permission-denied'});assert.equal(checks,0);
  // 8 Dec (Aman): a dark photo is kept with a note for the team instead of being refused.
  await service.evidenceUploaded(auth('captain1'),{orderId:ref.id,stage:'before',side:0});
  assert.equal((await ref.get()).data().evidence.before_0.photoIssue,'tooDark');
  // A checker outage never blocks the Captain either.
  service.photoChecks.quality=async()=>{throw Error('checker down');};
  await service.evidenceUploaded(auth('captain1'),{orderId:ref.id,stage:'before',side:1});
  assert.equal((await ref.get()).data().evidence.before_1.photoIssue,'notChecked');
  service.photoChecks.quality=async()=>({issue:null});
  for(let side=0;side<4;side++)await service.evidenceUploaded(auth('captain1'),{orderId:ref.id,stage:'before',side});
  service.evidence.metadata=async()=>({contentType:'image/jpeg',size:100,generation:'2'});
  await assert.rejects(service.progress(auth('captain1'),{orderId:ref.id,action:'start'}),{code:'failed-precondition'});
});
test('phone verification and server pricing cannot be bypassed',async()=>{
  await assert.rejects(service.createBooking({uid:'customer',token:{}},input()),{code:'permission-denied'});
  const b=await service.createBooking(customer,input());assert.equal(b.amount,14900);
  assert.equal((await service.createBooking(customer,input())).bookingId,b.bookingId);
  await assert.rejects(service.checkout(auth('stranger'),b),{code:'permission-denied'});
});
test('unsigned callbacks, mismatched amounts and uncaptured authorizations cannot create a paid booking',async()=>{
  const b=await service.createBooking(customer,input());const checkout=await service.checkout(customer,b);
  await assert.rejects(service.verifyPayment(customer,{...b,orderId:checkout.orderId,paymentId:'pay_bad',signature:'bad'}),{code:'permission-denied'});
  await assert.rejects(service.capturePayment({id:'pay_bad',order_id:checkout.orderId,amount:1,currency:'INR',status:'captured'}),{code:'permission-denied'});
  await service.capturePayment({id:'pay_pending',order_id:checkout.orderId,status:'authorized'});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'pendingPayment');
});
test('only one captain wins simultaneous claims; another customer cannot claim or read exact details from offers',async()=>{
  const b=await paid();
  const offer=(await db.collection('jobOffers').get()).docs[0].data();assert.equal(offer.plate,undefined);assert.equal(offer.note,undefined);assert.equal(offer.parking,undefined);
  const results=await Promise.allSettled(['captain1','captain2'].map(uid=>service.claim(auth(uid),{orderId:b.bookingId})));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const o=(await db.doc(`orders/${b.bookingId}`).get()).data();assert.equal(o.status,'onTheWay');assert.ok(['captain1','captain2'].includes(o.captainId));
});

test('shared-merchant webhooks ignore unrelated payments and still verify WashKrew captures',async()=>{
  provider.payments.set('pay_trustkeyper',{id:'pay_trustkeyper',order_id:'order_other_app',amount:50000,currency:'INR',status:'captured'});
  provider.payments.set('pay_without_order',{id:'pay_without_order',amount:50000,currency:'INR',status:'captured'});
  assert.deepEqual(await service.captureWebhookPayment('pay_trustkeyper'),{ignored:true});
  assert.deepEqual(await service.captureWebhookPayment('pay_without_order'),{ignored:true});
  assert.equal((await db.collection('orders').get()).size,0);
  const b=await service.createBooking(customer,input()),c=await service.checkout(customer,b);
  provider.payments.set('pay_owned',{id:'pay_owned',order_id:c.orderId,amount:1,currency:'INR',status:'captured'});
  await assert.rejects(service.captureWebhookPayment('pay_owned'),{code:'permission-denied'});
  provider.payments.get('pay_owned').amount=c.amount;
  assert.deepEqual(await service.captureWebhookPayment('pay_owned'),{ignored:false});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().paymentStatus,'captured');
});
test('expiry, offline and overlapping assignments are enforced by the server',async()=>{
  const b=await paid();clock+=61000;await assert.rejects(service.claim(auth('captain1'),{orderId:b.bookingId}),{code:'deadline-exceeded'});
  await service.dispatch(b.bookingId);await db.doc('captains/captain1').update({online:false});await assert.rejects(service.claim(auth('captain1'),{orderId:b.bookingId}),{code:'permission-denied'});
  await service.claim(auth('captain2'),{orderId:b.bookingId});const b2=await paid('request-2');
  await assert.rejects(service.claim(auth('captain2'),{orderId:b2.bookingId}),{code:'failed-precondition'});
});
test('wash lifecycle requires assigned captain, arrival and four uploaded photos per stage; customer alone approves',async()=>{
  const b=await paid(),d={orderId:b.bookingId};await service.claim(auth('captain1'),d);
  await assert.rejects(service.progress(auth('captain1'),{...d,action:'arrived'}),{code:'failed-precondition'});
  clock=Date.parse('2026-11-01T08:00:00+05:30');
  await assert.rejects(service.progress(auth('captain2'),{...d,action:'arrived'}),{code:'permission-denied'});
  await assert.rejects(service.progress(auth('captain1'),{...d,action:'start'}),{code:'failed-precondition'});
  await service.progress(auth('captain1'),{...d,action:'arrived'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(auth('captain1'),{...d,stage:'before',side});
  await service.progress(auth('captain1'),{...d,action:'start'});
  await assert.rejects(service.progress(auth('captain1'),{...d,action:'finish'}),{code:'failed-precondition'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(auth('captain1'),{...d,stage:'after',side});
  await service.progress(auth('captain1'),{...d,action:'finish'});
  assert.equal((await db.doc(`earnings/${b.bookingId}`).get()).data().status,'awaitingApproval');
  assert.equal((await db.doc(`earnings/${b.bookingId}`).get()).data().paymentMode,'test');
  await assert.rejects(service.approve(auth('captain1'),d),{code:'permission-denied'});
  await service.approve(customer,d);await service.approve(customer,d);
  assert.equal((await db.doc(`earnings/${b.bookingId}`).get()).data().paymentMode,'test');
  assert.equal((await db.doc('captains/captain1').get()).data().completedWashes,1);
  await service.rate(customer,{...d,stars:5});await assert.rejects(service.rate(customer,{...d,stars:1}),{code:'already-exists'});
});
test('replayed capture and cancellation produce one refund and release capacity',async()=>{
  const b=await paid();await service.capturePayment(b.payment);
  const ref=db.doc(`orders/${b.bookingId}`),slot=(await ref.get()).data().slotKey;
  assert.equal((await db.doc(`slotCapacity/${slot}`).get()).data().reserved,1);
  await service.cancel(customer,{orderId:b.bookingId});await service.cancel(customer,{orderId:b.bookingId});
  await Promise.all([service.processRefund(b.bookingId),service.processRefund(b.bookingId)]);
  assert.equal(provider.refundCalls,1);assert.equal((await ref.get()).data().refundStatus,'processed');
  assert.equal((await db.doc(`slotCapacity/${slot}`).get()).data().reserved,0);
});

test('a rejected refund stays fully due, backs off and retries with the same idempotency key',async()=>{
  const b=await paid(),requests=[];await service.cancel(customer,{orderId:b.bookingId});
  provider.refund=async request=>{requests.push(request);throw new PaymentProviderError(400,'BAD_REQUEST_ERROR');};
  await assert.rejects(service.processRefund(b.bookingId),{status:400});
  let r=(await db.doc(`refunds/${b.bookingId}`).get()).data();
  assert.equal(r.status,'retry');assert.equal(r.amount,14900);assert.equal(r.lastErrorCode,'BAD_REQUEST_ERROR');
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundStatus,'delayed');
  await service.processRefund(b.bookingId);await service.checkPayment(customer,b);
  await assert.rejects(service.checkPayment(auth('stranger'),b),{code:'permission-denied'});
  assert.equal(requests.length,1);
  clock=r.nextAttemptAt.toMillis()+1;
  provider.refund=async request=>{requests.push(request);return{id:'rfnd_recovered',payment_id:request.paymentId,amount:request.amount,status:'processed'};};
  await service.processRefund(b.bookingId);assert.deepEqual(requests[0],requests[1]);
  r=(await db.doc(`refunds/${b.bookingId}`).get()).data();assert.equal(r.status,'processed');assert.equal(r.lastErrorCode,undefined);
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundIssue,undefined);
});

test('a refund accepted before a lost response is found instead of creating another refund',async()=>{
  const b=await paid();await service.cancel(customer,{orderId:b.bookingId});
  provider.findRefund=async({paymentId,refundId})=>({id:'rfnd_existing',payment_id:paymentId,amount:14900,status:'processed',receipt:refundId});
  await service.processRefund(b.bookingId);assert.equal(provider.refundCalls,0);
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().providerRefundId,'rfnd_existing');
});

test('customer status checks reconcile an existing pending refund without issuing a second POST',async()=>{
  const b=await paid();await service.cancel(customer,{orderId:b.bookingId});
  provider.refund=async({paymentId,amount})=>{provider.refundCalls++;return{id:'rfnd_pending',payment_id:paymentId,amount,status:'pending'};};
  await service.processRefund(b.bookingId);
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundStatus,'submitted');
  provider.fetchRefund=async()=>({id:'rfnd_pending',payment_id:b.payment.id,amount:14900,status:'processed'});
  const result=await service.checkPayment(customer,b);assert.equal(result.refundStatus,'processed');assert.equal(provider.refundCalls,1);
});

test('late worker errors or pending results cannot downgrade a verified processed refund',async()=>{
  const b=await paid();await service.cancel(customer,{orderId:b.bookingId});
  let release,entered;const started=new Promise(resolve=>entered=resolve);
  provider.refund=async()=>{entered();await new Promise(resolve=>release=resolve);throw new PaymentProviderError(503);};
  const work=service.processRefund(b.bookingId);const rejected=assert.rejects(work,{status:503});await started;
  const result={id:'rfnd_webhook',payment_id:b.payment.id,amount:14900,status:'processed'};
  await service.applyRefund(b.bookingId,result);release();await rejected;
  await service.applyRefund(b.bookingId,{...result,status:'pending'});
  assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).data().status,'processed');
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundStatus,'processed');
});

test('failed or mismatched provider refunds need review and are never marked sent or recreated',async()=>{
  const b=await paid();await service.cancel(customer,{orderId:b.bookingId});
  provider.findRefund=async()=>({id:'rfnd_failed',payment_id:b.payment.id,amount:14900,status:'failed'});
  await service.processRefund(b.bookingId);await service.processRefund(b.bookingId);
  assert.equal(provider.refundCalls,0);assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).data().status,'needsReview');
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundIssue,'providerFailed');
  await assert.rejects(service.applyRefund(b.bookingId,{id:'rfnd_wrong',payment_id:b.payment.id,amount:1,status:'processed'}),{code:'internal'});
});
test('payments captured after cancellation are refunded and never dispatched',async()=>{
  const b=await service.createBooking(customer,input());const c=await service.checkout(customer,b);await service.cancel(customer,{orderId:b.bookingId});
  await service.capturePayment({id:'pay_late',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'cancelled');assert.equal((await db.collection('jobOffers').get()).size,0);
  await service.processRefund(b.bookingId);assert.equal(provider.refundCalls,1);
});
test('a captain cannot self-approve KYC or receive work without approval; mode isolation holds',async()=>{
  await service.register(auth('newcaptain'),{role:'captain',name:'New Captain'});
  await service.submitCaptainApplication(auth('newcaptain'),{societyIds:['soc_avatar'],upi:'test@upi'});
  assert.equal((await db.doc('captains/newcaptain').get()).data().approved,false);
  await assert.rejects(service.captainOnline(auth('newcaptain'),{online:true}),{code:'permission-denied'});
  await db.doc('captains/captain1').update({paymentMode:'live'});await db.doc('captains/captain2').update({approved:false});
  await assert.rejects(service.createBooking(customer,input()),{code:'resource-exhausted'});
});
test('availability reports actual capacity and expired checkout captures refund instead of dispatching',async()=>{
  let slots=await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'});assert.equal(slots.slots.find(s=>s.startHour===8).available,true);
  const b=await service.createBooking(customer,input());const c=await service.checkout(customer,b);clock+=16*60000;
  await service.capturePayment({id:'pay_expired',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'cancelled');
  await db.doc('captains/captain1').update({approved:false});await db.doc('captains/captain2').update({approved:false});
  slots=await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'});assert.ok(slots.slots.every(s=>!s.available));
});
test('scheduled reconciliation recovers a lost checkout callback',async()=>{
  const b=await service.createBooking(customer,input());const c=await service.checkout(customer,b);
  provider.payments.set('pay_recover',{id:'pay_recover',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'});
  await service.reconcilePayment(b.bookingId);await service.reconcilePayment(b.bookingId);
  const o=(await db.doc(`orders/${b.bookingId}`).get()).data();assert.equal(o.status,'searching');assert.equal(o.nextPaymentCheckAt,undefined);
});

test('historical test callbacks and refunds keep their original credentials after live cutover',async()=>{
  const b=await service.createBooking(customer,input()),c=await service.checkout(customer,b);
  provider.payments.set('pay_before_cutover',{id:'pay_before_cutover',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'});
  const live={keyId:'rzp_live_fake',async orderPayments(){assert.fail('Test reconciliation used live keys');},async refund(){assert.fail('Test refund used live keys');}};
  service.paymentProviders={test:provider,live};service.payments=live;
  await db.doc('config/operations').update({paymentMode:'live'});
  await service.reconcilePayment(b.bookingId);
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'searching');
  await service.cancel(customer,{orderId:b.bookingId});
  await service.processRefund(b.bookingId);
  assert.equal(provider.refundCalls,1);
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundStatus,'processed');
});

test('merchant snapshots keep historical refunds on archived keys and reject cross-merchant capture',async()=>{
  const old=await paid('historical-merchant');
  const legacy=(await db.doc(`orders/${old.bookingId}`).get()).data();delete legacy.paymentMerchant;await db.doc(`orders/${old.bookingId}`).set(legacy);
  const nextProvider={...provider,keyId:'rzp_test_new_merchant',payments:new Map(),refundCalls:0,async createOrder({amount}){return {id:`order_new_${++counter}`,amount,currency:'INR'};}};
  service.paymentProviders={test:provider,'washkrew:test':nextProvider};service.payments=nextProvider;
  await db.doc('config/operations').update({paymentMerchant:'washkrew'});
  const b=await service.createBooking(customer,input('new-merchant')),checkout=await service.checkout(customer,b);
  assert.equal(checkout.keyId,'rzp_test_new_merchant');
  const payment={id:'pay_new_merchant',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'};nextProvider.payments.set(payment.id,payment);
  await assert.rejects(service.captureWebhookPayment(payment.id,'test',checkout.orderId),{code:'permission-denied'});
  await service.captureWebhookPayment(payment.id,'test',checkout.orderId,'washkrew');
  await service.cancel(customer,{orderId:old.bookingId});await service.processRefund(old.bookingId);
  assert.equal(provider.refundCalls,1);assert.equal(nextProvider.refundCalls,0);
  await service.cancel(customer,{orderId:b.bookingId});await service.processRefund(b.bookingId);
  assert.equal(nextProvider.refundCalls,1);assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).data().paymentMerchant,'washkrew');
});

test('new live bookings cannot launch on the historical shared merchant',async()=>{
  await db.doc('config/operations').update({paymentMode:'live',paymentMerchant:'trustkeyper'});
  await assert.rejects(service.createBooking(customer,input('forbidden-shared-live')),{code:'failed-precondition'});
});

test('a test reservation cannot consume live capacity and historical test slot keys stay valid',async()=>{
  await db.doc('config/operations').update({capacityPerSlot:1});
  const b=await paid(),old=(await db.doc(`orders/${b.bookingId}`).get()).data();
  assert.equal((await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'})).slots.find(s=>s.startHour===8).available,false);
  const {createHash}=await import('node:crypto');
  assert.equal(old.slotKey,createHash('sha256').update('soc_avatar:2026-11-01:8').digest('hex').slice(0,32));
  const live={...provider,keyId:'rzp_live_fake',payments:new Map()};
  service.paymentProviders={test:provider,live,'washkrew:live':live};service.payments=live;
  await db.doc('captains/captain2').update({paymentMode:'live'});
  await db.doc('config/operations').update({paymentMode:'live',paymentMerchant:'washkrew'});
  assert.equal((await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'})).slots.find(s=>s.startHour===8).available,true);
  const next=await service.createBooking(customer,input('live-request')),checkout=await service.checkout(customer,next);
  assert.equal(checkout.keyId,'rzp_live_fake');assert.equal(checkout.testMode,false);
  const capture={id:'pay_live',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'};
  live.payments.set(capture.id,capture);
  await service.captureWebhookPayment(capture.id,'live',checkout.orderId,'washkrew');
  const current=(await db.doc(`orders/${next.bookingId}`).get()).data();
  assert.notEqual(current.slotKey,old.slotKey);
  for(const key of [old.slotKey,current.slotKey])assert.equal((await db.doc(`slotCapacity/${key}`).get()).data().reserved,1);
  const offers=(await db.collection('jobOffers').where('orderId','==',next.bookingId).get()).docs;
  assert.equal(offers.length,1);assert.equal(offers[0].data().paymentMode,'live');assert.equal(offers[0].data().captainId,'captain2');
  await assert.rejects(service.claim(auth('captain1'),{orderId:next.bookingId}),{code:'permission-denied'});
  await service.cancel(customer,{orderId:b.bookingId});
  assert.equal((await db.doc(`slotCapacity/${current.slotKey}`).get()).data().reserved,1);
});

test('wrong-mode captures and unconfigured live checkout cannot use test keys',async()=>{
  const b=await service.createBooking(customer,input()),c=await service.checkout(customer,b);
  const capture={id:'pay_wrong_mode',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'};
  await assert.rejects(service.capturePayment(capture,'live'),{code:'permission-denied'});
  provider.payments.set(capture.id,capture);
  await assert.rejects(service.captureWebhookPayment(capture.id,'live',c.orderId),{code:'permission-denied'});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().paymentStatus,'unpaid');
  assert.throws(()=>service.getPayments('live'),{code:'failed-precondition'});
  await service.cancel(customer,{orderId:b.bookingId});
  await db.doc('config/operations').update({paymentMode:'live',paymentMerchant:'washkrew'});
  await db.doc('captains/captain1').update({paymentMode:'live'});
  const liveBooking=await service.createBooking(customer,input('missing-live-keys'));
  await assert.rejects(service.checkout(customer,liveBooking),{code:'failed-precondition'});
  assert.equal(counter,1);
});

test('unrelated shared-merchant live events need no provider access',async()=>{
  assert.deepEqual(await service.captureWebhookPayment('pay_other_live','live','order_other_live'),{ignored:true});
  assert.deepEqual(await service.refundWebhook({id:'rfnd_other_live'},'live'),{ignored:true});
  assert.equal((await db.collection('orders').get()).size,0);
});

test('refund webhooks reject the wrong environment and verify through the archived test provider',async()=>{
  const b=await paid();await service.cancel(customer,{orderId:b.bookingId});
  provider.refund=async({paymentId,amount})=>({id:'rfnd_mode',payment_id:paymentId,amount,status:'pending'});
  await service.processRefund(b.bookingId);
  const result={id:'rfnd_mode',payment_id:b.payment.id,amount:14900,status:'processed'};
  provider.fetchRefund=async()=>result;
  const live={keyId:'rzp_live_fake',async fetchRefund(){assert.fail('Test refund webhook used live keys');}};
  service.paymentProviders={test:provider,live};service.payments=live;
  await assert.rejects(service.refundWebhook(result,'live'),{code:'permission-denied'});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundStatus,'submitted');
  assert.deepEqual(await service.refundWebhook(result,'test'),{ignored:false});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundStatus,'processed');
});
test('live location belongs to the assigned active captain and throttles rapid updates',async()=>{
  const b=await paid(),data={orderId:b.bookingId,latitude:17.385,longitude:78.4867,accuracy:12};
  await assert.rejects(service.location(auth('captain1'),data),{code:'permission-denied'});
  await service.claim(auth('captain1'),data);
  await assert.rejects(service.location(auth('captain2'),data),{code:'permission-denied'});
  await assert.rejects(service.location(auth('captain1'),{...data,latitude:91}),{code:'invalid-argument'});
  await service.location(auth('captain1'),data);
  const ref=db.doc(`orders/${b.bookingId}/tracking/current`),first=(await ref.get()).data();
  clock=first.updatedAt.toMillis()+1000;
  await service.location(auth('captain1'),{...data,latitude:17.386});
  assert.equal((await ref.get()).data().latitude,data.latitude);
  clock+=5000;
  await service.location(auth('captain1'),{...data,latitude:17.387});
  assert.equal((await ref.get()).data().latitude,17.387);
  await service.cancel(customer,{orderId:b.bookingId});
  await assert.rejects(service.location(auth('captain1'),data),{code:'permission-denied'});
});

test('assigned cancellation withdraws offers, releases the captain and prevents starting work',async()=>{
  const b=await paid(),data={orderId:b.bookingId};
  await service.claim(auth('captain1'),data);
  await service.cancel(customer,data);
  assert.equal((await db.doc('captains/captain1').get()).data().activeJobCount,0);
  assert.ok((await db.collection('jobOffers').where('orderId','==',b.bookingId).get()).docs.every(d=>d.data().status==='withdrawn'));
  await assert.rejects(service.progress(auth('captain1'),{...data,action:'arrived'}),{code:'failed-precondition'});
  await service.processRefund(b.bookingId);
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().refundStatus,'processed');
});

test('customer problems hold earnings and cannot be opened or approved by the captain',async()=>{
  const b=await paid(),data={orderId:b.bookingId};
  await service.claim(auth('captain1'),data);
  clock=Date.parse('2026-11-01T08:00:00+05:30');
  await service.progress(auth('captain1'),{...data,action:'arrived'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(auth('captain1'),{...data,stage:'before',side});
  await service.progress(auth('captain1'),{...data,action:'start'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(auth('captain1'),{...data,stage:'after',side});
  await service.progress(auth('captain1'),{...data,action:'finish'});
  await assert.rejects(service.reportProblem(auth('captain1'),{...data,kind:'notClean',note:'Test'}),{code:'permission-denied'});
  await service.reportProblem(customer,{...data,kind:'notClean',note:'Missed the rear window'});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'disputed');
  assert.equal((await db.doc(`earnings/${b.bookingId}`).get()).data().status,'onHold');
  assert.equal((await db.doc(`supportTickets/${b.bookingId}`).get()).data().customerId,'customer');
  await assert.rejects(service.approve(customer,data),{code:'failed-precondition'});
});

test('HMAC signatures are checked against original bytes and malformed signatures are rejected',()=>{
  const raw=Buffer.from('{"event":"payment.captured"}'),sig=createHmac('sha256','test-secret').update(raw).digest('hex');
  assert.equal(signatureMatches(raw,sig,'test-secret'),true);assert.equal(signatureMatches(Buffer.from('changed'),sig,'test-secret'),false);
  for(const bad of [null,'','0','z'.repeat(64),'f'.repeat(64)])assert.equal(signatureMatches(raw,bad,'test-secret'),false);
});


test('wallet reservation is atomic, free checkout uses no provider order, and cancellation restores once',async()=>{
  await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',freeWashes:1,creditPaise:0});
  const b=await service.createBooking(customer,{...input(),useFreeWash:true,expectedAmountPaise:0});
  assert.equal(b.amount,0);
  assert.equal((await db.doc('wallets/customer_test').get()).data().freeWashes,0);
  const checkout=await service.checkout(customer,b);assert.equal(checkout.paid,true);assert.equal(counter,0);
  await service.checkout(customer,b);
  await service.cancel(customer,{orderId:b.bookingId});await service.cancel(customer,{orderId:b.bookingId});
  assert.equal((await db.doc('wallets/customer_test').get()).data().freeWashes,1);
  assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).exists,false);
});
test('payment expiry restores reserved credit; late capture refunds only cash without restoring twice',async()=>{
  await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',freeWashes:0,creditPaise:7500});
  const b=await service.createBooking(customer,{...input(),useCredit:true,expectedAmountPaise:7400});
  const checkout=await service.checkout(customer,b);
  assert.equal(checkout.amount,7400);
  clock+=16*60000;
  await service.cancel({uid:'customer'},{orderId:b.bookingId},{paymentExpired:true});
  assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7500);
  await service.capturePayment({id:'pay_late',order_id:checkout.orderId,amount:7400,currency:'INR',status:'captured'});
  assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7500);
  assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).data().amount,7400);
});
test('wallet cancellation snapshots grant early free wash or late credit only once and never cross modes',async()=>{
  await db.doc('config/operations').update({cancellationPolicy:{kind:'wallet',freeWashMinutes:15,lateCreditBps:5000}});
  const b=await paid();await service.cancel(customer,{orderId:b.bookingId});await service.cancel(customer,{orderId:b.bookingId});
  assert.equal((await db.doc('wallets/customer_test').get()).data().freeWashes,1);
  const b2=await paid('second');clock+=16*60000;
  await service.cancel(customer,{orderId:b2.bookingId});
  assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7500);
  assert.equal((await db.doc('wallets/customer_live').get()).exists,false);
  assert.equal((await db.collection('refunds').get()).size,0);
});
test('five-minute cash refund requires owner confirmation and queues one original-method refund',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000}});
 await assert.rejects(service.createBooking(customer,{...input(),acceptedCancellationPolicy:null}),{code:'failed-precondition'});
 const b=await paid();
 await assert.rejects(service.getCancellationQuote(auth('other'),{orderId:b.bookingId}),{code:'permission-denied'});
 await assert.rejects(service.getCancellationQuote(null,{orderId:b.bookingId}),{code:'unauthenticated'});
 await assert.rejects(service.cancel(customer,{orderId:b.bookingId}),{code:'failed-precondition'});
 const {quote}=await service.getCancellationQuote(customer,{orderId:b.bookingId});
 assert.equal(quote.cashRefundPaise,14900);assert.equal(quote.feePaise,0);
 await Promise.all([service.cancel(customer,{orderId:b.bookingId,confirmation:quote.confirmation}),service.cancel(customer,{orderId:b.bookingId,confirmation:quote.confirmation})]);
 await service.processRefund(b.bookingId);await service.processRefund(b.bookingId);
 assert.equal(provider.refundCalls,1);assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).data().amount,14900);
 assert.equal((await db.doc('wallets/customer_test').get()).exists,false);
});
test('confirmation time starts the window and crossing five minutes requires a new fee confirmation',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000}});
 const b=await service.createBooking(customer,input()),checkout=await service.checkout(customer,b);
 clock+=7*60000;
 await db.doc('captains/captain1').update({lastSeenAt:Timestamp.fromMillis(clock)});
 await service.capturePayment({id:'pay_delayed_checkout',order_id:checkout.orderId,amount:14900,currency:'INR',status:'captured'});
 const captured=(await db.doc(`orders/${b.bookingId}`).get()).data();assert.equal(captured.bookedAt.toMillis(),clock);
 await service.claim(auth('captain1'),{orderId:b.bookingId});
 clock+=5*60000;
 const early=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 assert.equal(early.cashRefundPaise,14900);
 clock++;
 await assert.rejects(service.cancel(customer,{orderId:b.bookingId,confirmation:early.confirmation}),{code:'failed-precondition'});
 assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'onTheWay');
 const late=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 assert.equal(late.feePaise,7450);assert.equal(late.walletCreditPaise,7450);
 await Promise.all([service.cancel(customer,{orderId:b.bookingId,confirmation:late.confirmation}),service.cancel(customer,{orderId:b.bookingId,confirmation:late.confirmation})]);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7450);
 assert.equal((await db.doc(`refunds/${b.bookingId}`).get()).exists,false);
 assert.equal((await db.doc('captains/captain1').get()).data().activeJobCount,0);
 assert.equal((await db.doc(`slotCapacity/${captured.slotKey}`).get()).data().reserved,0);
});
test('mixed ₹150 bookings refund ₹100 cash plus ₹50 credit early, but return only ₹75 wallet credit late',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000},vehicleTypes:config.vehicleTypes.map(t=>t.kind==='hatchback'?{...t,pricePaise:15000}:t)});
 await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',freeWashes:0,creditPaise:5000});
 async function mixed(requestId){const b=await service.createBooking(customer,{...input(requestId),useCredit:true,expectedAmountPaise:10000}),c=await service.checkout(customer,b);await service.capturePayment({id:'pay_'+requestId,order_id:c.orderId,amount:10000,currency:'INR',status:'captured'});return b;}
 const early=await mixed('early-mixed'),q=(await service.getCancellationQuote(customer,{orderId:early.bookingId})).quote;
 await service.cancel(customer,{orderId:early.bookingId,confirmation:q.confirmation});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,5000);
 assert.equal((await db.doc(`refunds/${early.bookingId}`).get()).data().amount,10000);
 const late=await mixed('late-mixed');clock+=300001;
 const lq=(await service.getCancellationQuote(customer,{orderId:late.bookingId})).quote;
 await service.cancel(customer,{orderId:late.bookingId,confirmation:lq.confirmation});
 await service.cancel(customer,{orderId:late.bookingId,confirmation:lq.confirmation});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7500);
 assert.equal((await db.doc(`orders/${late.bookingId}`).get()).data().cancellationFeePaise,7500);
 assert.equal((await db.doc(`refunds/${late.bookingId}`).get()).exists,false);
 assert.equal((await db.doc('wallets/customer_live').get()).exists,false);
});
test('wallet-only cancellation returns half once and automatic service failure still restores the full value',async()=>{
 await db.doc('config/operations').update({cancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000}});
 await db.doc('wallets/customer_test').set({customerId:'customer',paymentMode:'test',creditPaise:14900,freeWashes:0});
 const b=await service.createBooking(customer,{...input('wallet-only'),useCredit:true,expectedAmountPaise:0});
 await service.checkout(customer,b);assert.equal(counter,0);clock+=300001;
 const q=(await service.getCancellationQuote(customer,{orderId:b.bookingId})).quote;
 await service.cancel(customer,{orderId:b.bookingId,confirmation:q.confirmation});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7450);
 const next=await service.createBooking(customer,{...input('automatic'),useCredit:true,expectedAmountPaise:7450}),c=await service.checkout(customer,next);
 await service.capturePayment({id:'pay_auto_failure',order_id:c.orderId,amount:7450,currency:'INR',status:'captured'});
 clock=Date.parse('2026-11-01T10:01:00+05:30');
 await service.cancel({uid:'customer'},{orderId:next.bookingId},{expired:true});
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,7450);
 assert.equal((await db.doc(`refunds/${next.bookingId}`).get()).data().amount,7450);
 assert.equal((await db.doc(`orders/${next.bookingId}`).get()).data().cancellationFeePaise,0);
});
test('a new cancellation policy never relabels an older booking and permitted provider wallets can fund jobs',async()=>{
 const old=await paid('historical');
 await db.doc('config/operations').update({cancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000},paymentPolicy:'no-credit-card-checkout',checkoutPresentation:'allNonCredit',checkoutConfigId:'config_archived'});
 assert.equal((await service.getCancellationQuote(customer,{orderId:old.bookingId})).quote,null);
 await service.cancel(customer,{orderId:old.bookingId});
 assert.equal((await db.doc(`refunds/${old.bookingId}`).get()).data().amount,14900);
 const b=await service.createBooking(customer,input('provider-wallet')),c=await service.checkout(customer,b);
 assert.equal(c.checkoutConfigId,null);
 await service.capturePayment({id:'pay_wallet',order_id:c.orderId,amount:14900,currency:'INR',status:'captured',method:'wallet',wallet:'mobikwik'});
 assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().status,'searching');
});
test('multiple windows choose capacity, expire into the next window and respect captain hours',async()=>{
  for(const uid of ['captain1','captain2'])await service.captainPreferences(auth(uid),{workingWindows:[{startHour:10,endHour:14}]});
  await assert.rejects(service.createBooking(customer,input()),{code:'resource-exhausted'});
  const b=await service.createBooking(customer,{...input(),windows:[{startHour:8,endHour:10},{startHour:10,endHour:12},{startHour:12,endHour:14}]});
  const checkout=await service.checkout(customer,b);
  await service.capturePayment({id:'pay_windows',order_id:checkout.orderId,amount:14900,currency:'INR',status:'captured'});
  let o=(await db.doc(`orders/${b.bookingId}`).get()).data();assert.equal(o.startHour,10);
  clock=Date.parse('2026-11-01T12:01:00+05:30');await service.dispatch(b.bookingId);
  o=(await db.doc(`orders/${b.bookingId}`).get()).data();assert.equal(o.startHour,12);
  assert.equal((await db.doc(`slotCapacity/${o.slotKey}`).get()).data().reserved,1);
});

test('all nine selected 4 AM–10 PM windows survive booking, capture and Captain offers',async()=>{
  const b=await service.createBooking(customer,{...input('all-day-nine'),day:'2026-11-02',windows:config.slotWindows,anyTime:true});
  const checkout=await service.checkout(customer,b);
  await service.capturePayment({id:'pay_all_day_nine',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'});
  const o=(await db.doc(`orders/${b.bookingId}`).get()).data();
  assert.equal(o.anyTime,true);assert.deepEqual(o.requestedWindows,config.slotWindows);
  assert.equal(o.startHour,4);assert.equal(o.status,'searching');
  const offers=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();
  assert.equal(offers.size,2);
  for(const offer of offers.docs){assert.equal(offer.data().anyTime,true);assert.deepEqual(offer.data().requestedWindows,config.slotWindows);}
});

test('exact half-hour preferences persist and match early/late booking, payment, offers and claim',async()=>{
  clock=Date.parse('2026-11-01T03:30:00+05:30');
  const slots=[{startMinute:240,endMinute:300},{startMinute:1230,endMinute:1320}];
  await service.captainPreferences(auth('captain1'),{workingSlots:slots,areaPreference:{mode:'all'}});
  await db.doc('captains/captain2').update({approved:false});
  assert.deepEqual((await db.doc('captains/captain1').get()).data().workingSlots,slots);
  const available=await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'});
  assert.deepEqual(available.slots.filter(s=>s.available).map(s=>s.startHour),[4,20]);
  clock=Date.parse('2026-11-01T05:30:00+05:30');
  assert.deepEqual((await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'})).slots.filter(s=>s.available).map(s=>s.startHour),[20]);
  clock=Date.parse('2026-11-01T03:30:00+05:30');
  const b=await service.createBooking(customer,{...input('late-exact'),startHour:20,endHour:22});
  const checkout=await service.checkout(customer,b);
  await db.doc('captains/captain1').update({lastSeenAt:Timestamp.fromMillis(clock)});
  await service.capturePayment({id:'pay_exact',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'});
  const offers=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();
  assert.deepEqual(offers.docs.map(d=>d.data().captainId),['captain1']);
  await service.claim(auth('captain1'),{orderId:b.bookingId});
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().captainId,'captain1');
});

test('under-review work preferences save without granting capacity or online eligibility',async()=>{
  for(const uid of ['captain1','captain2'])await db.doc(`captains/${uid}`).update({approved:false,online:false});
  await service.captainPreferences(auth('captain1'),{workingSlots:[{startMinute:540,endMinute:600}],areaPreference:{mode:'all'}});
  const slots=await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'});
  assert.ok(slots.slots.every(s=>!s.available));
  await assert.rejects(service.captainOnline(auth('captain1'),{online:true}),{code:'permission-denied'});
  await db.doc('captains/captain1').update({approved:true});
  assert.deepEqual((await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'})).slots.filter(s=>s.available).map(s=>s.startHour),[8]);
});

test('a saved break removes booking capacity between exact work periods',async()=>{
  clock=Date.parse('2026-11-01T05:30:00+05:30');
  await db.doc('captains/captain2').update({approved:false});
  const workingSlots=[{startMinute:360,endMinute:480},{startMinute:600,endMinute:720}];
  await service.captainPreferences(auth('captain1'),{workingSlots,areaPreference:{mode:'all'}});
  assert.deepEqual((await db.doc('captains/captain1').get()).data().workingSlots,workingSlots);
  assert.deepEqual((await service.availability(customer,{societyId:'soc_avatar',day:'2026-11-01'})).slots.filter(s=>s.available).map(s=>s.startHour),[6,10]);
  await assert.rejects(service.createBooking(customer,{...input('break-booking'),startHour:8,endHour:10}),{code:'resource-exhausted'});
});

test('changing exact work periods invalidates an outstanding offer before claim',async()=>{
  await db.doc('captains/captain2').update({approved:false});
  await service.captainPreferences(auth('captain1'),{workingSlots:[{startMinute:480,endMinute:720}]});
  const booking=await paid('hours-edited-before-claim');
  assert.equal((await db.collection('jobOffers').where('orderId','==',booking.bookingId).get()).size,1);
  await service.captainPreferences(auth('captain1'),{workingSlots:[{startMinute:600,endMinute:720}]});
  await assert.rejects(service.claim(auth('captain1'),{orderId:booking.bookingId}),{code:'failed-precondition'});
  assert.equal((await db.doc('orders/'+booking.bookingId).get()).data().status,'searching');
});

test('work periods validate half-hour bounds, breaks and legacy edits without broadening exact hours',async()=>{
  for(const workingSlots of [[{startMinute:239,endMinute:300}],[{startMinute:240,endMinute:270}],[{startMinute:270,endMinute:1330}],[{startMinute:541,endMinute:630}],Array(5).fill({startMinute:240,endMinute:300})]){
    await assert.rejects(service.captainPreferences(auth('captain1'),{workingSlots}),{code:'invalid-argument'});
  }
  await service.captainPreferences(auth('captain1'),{workingSlots:[{startMinute:780,endMinute:1140},{startMinute:540,endMinute:600}]});
  assert.deepEqual((await db.doc('captains/captain1').get()).data().workingSlots,[{startMinute:540,endMinute:600},{startMinute:780,endMinute:1140}]);
  await service.captainPreferences(auth('captain1'),{workingSlots:[]});
  assert.deepEqual((await db.doc('captains/captain1').get()).data().workingSlots,[]);
  await service.captainPreferences(auth('captain1'),{workingWindows:[{startHour:6,endHour:10}]});
  assert.equal((await db.doc('captains/captain1').get()).data().workingSlots,undefined);
});
test('typed addresses need a served society or operator mapping and cannot forge approval',async()=>{
  const a={name:'My Home Avatar',area:'Narsingi',city:'Hyderabad',pincode:'500089'};
  const ok=await service.checkAddress(customer,a);assert.equal(ok.served,true);
  const b=await service.createBooking(customer,{...input(),addressKey:ok.addressKey});assert.equal(b.amount,14900);
  await service.cancel(customer,{orderId:b.bookingId});
  assert.equal((await service.checkAddress(customer,{...a,name:'Unserved building'})).served,false);
  await assert.rejects(service.createBooking(customer,{...input('forged'),addressKey:'forged'}),{code:'failed-precondition'});
});

test('recorded notes are owner-only, bounded, and locked after payment',async()=>{
  const b=await service.createBooking(customer,input());
  service.evidence.metadata=async()=>({contentType:'audio/mp4',size:1000});
  const d={orderId:b.bookingId,kind:'note_audio',seconds:12};
  await assert.rejects(service.customerMedia(auth('stranger'),d),{code:'permission-denied'});
  await service.customerMedia(customer,d);
  assert.equal((await db.doc(`orders/${b.bookingId}`).get()).data().customerMedia.note_audio.seconds,12);
  await assert.rejects(service.customerMedia(customer,{...d,seconds:100}),{code:'invalid-argument'});
  service.evidence.metadata=async()=>({contentType:'text/html',size:100});
  await assert.rejects(service.customerMedia(customer,d),{code:'invalid-argument'});
  service.evidence.metadata=async()=>({contentType:'audio/mp4',size:100});
  const c=await service.checkout(customer,b);
  await service.capturePayment({id:'pay_media',order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'});
  await assert.rejects(service.customerMedia(customer,d),{code:'permission-denied'});
});
test('support requests are authenticated, idempotent and rate limited',async()=>{
  const data={requestId:'help-one',kind:'accountDeletion',note:'Please review my account deletion request.'};
  await assert.rejects(service.supportRequest(null,data),{code:'unauthenticated'});
  const r=await service.supportRequest(customer,data);await service.supportRequest(customer,data);
  assert.equal((await db.doc(`supportTickets/${r.requestId}`).get()).data().status,'open');
  await assert.rejects(service.supportRequest(customer,{...data,requestId:'help-two'}),{code:'resource-exhausted'});
});

test('push registration honors owner preferences, token removal and private inbox acknowledgements',async()=>{
 const token='test-token-long-enough-for-registration';
 await assert.rejects(service.registerPushToken(customer,{token,role:'customer'}),{code:'permission-denied'});
 await service.setPushPreference(customer,{role:'customer',enabled:true});
 await service.registerPushToken(customer,{token,role:'customer'});
 await service.removePushToken(auth('stranger'),{token});assert.equal((await db.collection('deviceTokens').get()).size,1);
 await service.setPushPreference(customer,{role:'customer',enabled:false});assert.equal((await db.collection('deviceTokens').get()).size,0);
 await db.doc('notifications/notice').set({recipientId:'customer',read:false});
 await assert.rejects(service.readNotification(auth('stranger'),{notificationId:'notice'}),{code:'permission-denied'});
 await service.readNotification(customer,{notificationId:'notice'});assert.equal((await db.doc('notifications/notice').get()).data().read,true);
});

test('revoked manual service mappings cannot be reused for a new booking',async()=>{
 const a={name:'Mapped building',area:'Area',city:'Hyderabad',pincode:'500089'};
 await service.checkAddress(customer,a);
 const req=(await db.collection('addressRequests').get()).docs[0].data();
 await db.doc(`serviceAddresses/${req.addressKey}`).set({approved:true,societyId:'soc_avatar'});
 const approved=await service.checkAddress(customer,a);assert.equal(approved.served,true);
 await db.doc(`serviceAddresses/${req.addressKey}`).update({approved:false});
 await assert.rejects(service.createBooking(customer,{...input(),addressKey:req.addressKey}),{code:'failed-precondition'});
});
async function areaSetup(){
  await db.doc('config/operations').update({coveragePolicy:'captainAreaV1'});
  const center={latitude:17.4,longitude:78.4};
  for(const uid of ['captain1','captain2'])await service.saveCaptainArea(auth(uid),{center,radiusKm:3,label:'QA public work area',workingSlots:[{startMinute:4*60,endMinute:22*60}]});
  return center;
}
async function areaInput(uid,requestId,location){
  const r=await service.checkAddress(auth(uid),{name:'QA home '+requestId,area:'QA area',city:'Hyderabad',pincode:'500001',location});
  return {...input(requestId),societyId:r.society.id,vehiclePosition:location};
}
async function payArea(uid,data){
  const b=await service.createBooking(auth(uid),data),c=await service.checkout(auth(uid),b);
  const payment={id:'pay_area_'+data.requestId,order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'};
  provider.payments.set(payment.id,payment);await service.capturePayment(payment);return b;
}
test('Captain area validates radius, centre, hours; GPS heartbeat never moves the chosen area',async()=>{
  const center=await areaSetup();
  for(const radiusKm of [0,11,3.5])await assert.rejects(service.saveCaptainArea(auth('captain1'),{center,radiusKm,label:'Area',workingSlots:[]}),{code:'invalid-argument'});
  await assert.rejects(service.saveCaptainArea(auth('captain1'),{center:{latitude:999,longitude:0},radiusKm:3,label:'Area',workingSlots:[]}),{code:'invalid-argument'});
  await service.captainPosition(auth('captain1'),{latitude:18,longitude:79});
  assert.deepEqual((await db.doc('captains/captain1').get()).data().serviceArea.center,center);
  await service.register(auth('unapproved'),{role:'captain',name:'QA Unapproved'});
  await service.saveCaptainArea(auth('unapproved'),{center,radiusKm:10,label:'Area',workingSlots:[]});
  await assert.rejects(service.captainOnline(auth('unapproved'),{online:true}),{code:'permission-denied'});
});
test('any confirmed home uses approved Captain radius and hours without society approval',async()=>{
  const center=await areaSetup(),inside=await areaInput('customer','inside',center),outside=await areaInput('customer','outside',{latitude:18,longitude:79});
  assert.ok(inside.societyId.startsWith('loc_'));
  assert.equal((await service.availability(customer,{societyId:inside.societyId,day:inside.day})).slots.find(w=>w.startHour===8).available,true);
  assert.equal((await service.availability(customer,{societyId:outside.societyId,day:outside.day})).slots.some(w=>w.available),false);
  for(const uid of ['captain1','captain2'])await service.saveCaptainArea(auth(uid),{center,radiusKm:3,label:'Area',workingSlots:[{startMinute:12*60,endMinute:14*60}]});
  const slots=(await service.availability(customer,{societyId:inside.societyId,day:inside.day})).slots;
  assert.equal(slots.find(w=>w.startHour===8).available,false);assert.equal(slots.find(w=>w.startHour===12).available,true);
  assert.ok((await db.doc('availabilitySignals/current').get()).data().revision>=4);
  await assert.rejects(service.createBooking(customer,{...inside,vehiclePosition:{latitude:19,longitude:79}}),{code:'failed-precondition'});
});
test('3 Dec: working days limit which booking days a Captain is offered; none saved means every day',async()=>{
  const center=await areaSetup(),inside=await areaInput('customer','days',center);
  const weekday=new Date(`${inside.day}T00:00:00Z`).getUTCDay()||7,other=weekday%7+1;
  const open=async()=>(await service.availability(customer,{societyId:inside.societyId,day:inside.day})).slots.find(w=>w.startHour===8).available;
  assert.equal(await open(),true);
  for(const uid of ['captain1','captain2'])await service.saveCaptainArea(auth(uid),{center,radiusKm:3,label:'Area',workingSlots:[{startMinute:4*60,endMinute:22*60}],workingDays:[other]});
  assert.deepEqual((await db.doc('captains/captain1').get()).data().workingDays,[other]);
  assert.equal(await open(),false);
  await service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'Area',workingSlots:[{startMinute:4*60,endMinute:22*60}],workingDays:[other,weekday]});
  assert.deepEqual((await db.doc('captains/captain1').get()).data().workingDays,[other,weekday].sort((a,b)=>a-b));
  assert.equal(await open(),true);
  for(const workingDays of [[],[0],[8],[1,1],'mon'])
    await assert.rejects(service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'Area',workingSlots:[],workingDays}),{code:'invalid-argument'});
});
test('paid capacity is shared across different homes; another customer cannot oversell one Captain',async()=>{
  const center=await areaSetup();await db.doc('captains/captain2').update({approved:false});
  await service.register(auth('other'),{role:'customer',name:'QA Other'});
  const a=await areaInput('customer','area-a',center),b=await areaInput('other','area-b',{latitude:17.401,longitude:78.4});
  // Both checkouts precede capture. The payment transactions must serialize capacity.
  const ba=await service.createBooking(customer,a),bb=await service.createBooking(auth('other'),b);
  const ca=await service.checkout(customer,ba),cb=await service.checkout(auth('other'),bb);
  for(const [c,id] of [[ca,'a'],[cb,'b']])provider.payments.set('pay_area_'+id,{id:'pay_area_'+id,order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured'});
  await Promise.all(['a','b'].map(id=>service.capturePayment(provider.payments.get('pay_area_'+id))));
  const orders=await Promise.all([ba,bb].map(b=>db.doc('orders/'+b.bookingId).get()));
  assert.equal(orders.filter(d=>d.data().capacityReserved).length,1);
  assert.equal(orders.filter(d=>d.data().status==='cancelled').length,1);
});
test('online background Captains receive offers and authenticated Accept refreshes presence atomically',async()=>{
  const center=await areaSetup();
  for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({lastSeenAt:Timestamp.fromMillis(clock-5*60000)});
  const b=await payArea('customer',await areaInput('customer','background-presence',center));
  const offers=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();
  assert.deepEqual(new Set(offers.docs.map(d=>d.data().captainId)),new Set(['captain1','captain2']));
  await service.claim(auth('captain1'),{orderId:b.bookingId});
  assert.equal((await db.doc('orders/'+b.bookingId).get()).data().captainId,'captain1');
  assert.ok((await db.doc('captains/captain1').get()).data().lastSeenAt.toMillis()>=clock);
});

test('area edit removes eligibility at claim; booked job remains finishable after later area changes',async()=>{
  const center=await areaSetup(),data=await areaInput('customer','claim-area',center),b=await payArea('customer',data);
  await service.saveCaptainArea(auth('captain1'),{center:{latitude:18,longitude:79},radiusKm:1,label:'Moved area',workingSlots:[]});
  await assert.rejects(service.claim(auth('captain1'),{orderId:b.bookingId}),{code:'permission-denied'});
  await service.claim(auth('captain2'),{orderId:b.bookingId});
  assert.equal((await db.doc('orders/'+b.bookingId).get()).data().captainId,'captain2');
  await service.saveCaptainArea(auth('captain2'),{center:{latitude:18,longitude:79},radiusKm:1,label:'New future area',workingSlots:[]});
  clock=Date.parse('2026-11-01T08:01:00+05:30');await service.progress(auth('captain2'),{orderId:b.bookingId,action:'arrived'});
  assert.ok((await db.doc('orders/'+b.bookingId).get()).data().arrivedAt);
});
test('area policy submits and human-approves documents without manual society selection',async()=>{
 const center=await areaSetup(),uid='new-area-captain';
 await service.register(auth(uid),{role:'captain',name:'QA New Captain'});
 await service.saveCaptainArea(auth(uid),{center,radiusKm:3,label:'QA work area',workingSlots:[{startMinute:480,endMinute:1080}]});
 await service.captainPayout(auth(uid),{method:'upi',upi:'qa@bank'});
 await service.submitCaptainApplication(auth(uid),{societyIds:[]});
 await db.doc('privateConfig/captainReviewers').set({emails:['reviewer@example.test']});
 const reviewer={uid:'qa-reviewer',token:{email:'reviewer@example.test',email_verified:true,auth_time:clock/1000,firebase:{sign_in_provider:'google.com'}}};
 const detail=await service.getCaptainApplication(reviewer,{captainId:uid});
 assert.equal(detail.coveragePolicy,'captainAreaV1');assert.equal(detail.serviceArea.radiusKm,3);
 await service.reviewCaptainApplication(reviewer,{captainId:uid,decision:'approve',expectedVersion:detail.version,reason:'QA identity and payout reviewed',identityReviewed:true,payoutReviewed:true,societyIds:[]});
 assert.equal((await db.doc('captains/'+uid).get()).data().approved,true);
 assert.equal((await db.doc('captains/'+uid).get()).data().online,false);
 await service.captainOnline(auth(uid),{online:true});
 assert.equal((await db.doc('captains/'+uid).get()).data().online,true);
});
test('guest map previews use the chosen pin without moving phone login ahead of checkout',async()=>{
 const center=await areaSetup();
 const preview=await service.availability(null,{societyId:'manual',day:'2026-11-01',position:center});
 assert.equal(preview.slots.find(s=>s.startHour===8).available,true);
 await assert.rejects(service.availability(null,{societyId:'manual',day:'2026-11-01',position:{latitude:999,longitude:78}}),{code:'invalid-argument'});
 await assert.rejects(service.createBooking(null,input('guest-unpaid')),{code:'unauthenticated'});
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({approved:false});
 assert.equal((await service.availability(null,{societyId:'manual',day:'2026-11-01',position:center})).slots.some(s=>s.available),false);
});

test('approved Captain goes Online with a saved map area and no approved societies',async()=>{
 await areaSetup();
 await db.doc('captains/captain1').update({societyIds:[],online:false});
 assert.deepEqual(await service.captainOnline(auth('captain1'),{online:true}),{online:true});
 const captain=(await db.doc('captains/captain1').get()).data();
 assert.equal(captain.online,true);assert.deepEqual(captain.societyIds,[]);
 await service.captainOnline(auth('captain1'),{online:false});
 assert.equal((await db.doc('captains/captain1').get()).data().online,false);
 await db.doc('captains/captain1').update({workingSlots:null});
 await assert.rejects(service.captainOnline(auth('captain1'),{online:true}),{code:'failed-precondition'});
});

test('area slots follow each covering Captain working hours without society assignments',async()=>{
 const center=await areaSetup(),home=await areaInput('customer','hour-union',center);
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({societyIds:[]});
 await service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'Morning area',workingSlots:[{startMinute:480,endMinute:600}]});
 await service.saveCaptainArea(auth('captain2'),{center,radiusKm:3,label:'Later area',workingSlots:[{startMinute:600,endMinute:720}]});
 const available=async()=>new Set((await service.availability(customer,{societyId:home.societyId,day:home.day})).slots.filter(s=>s.available).map(s=>s.startHour));
 assert.deepEqual(await available(),new Set([8,10]));
 const before=(await db.doc('availabilitySignals/current').get()).data().revision;
 await service.saveCaptainArea(auth('captain2'),{center,radiusKm:3,label:'Afternoon area',workingSlots:[{startMinute:720,endMinute:840}]});
 assert.deepEqual(await available(),new Set([8,12]));
 assert.ok((await db.doc('availabilitySignals/current').get()).data().revision>before);
 await service.saveCaptainArea(auth('captain1'),{center:{latitude:18,longitude:79},radiusKm:1,label:'Different area',workingSlots:[{startMinute:480,endMinute:600}]});
 assert.deepEqual(await available(),new Set([12]));
});

test('two covering Captains allow two paid bookings, then the slot closes and cancellation reopens it',async()=>{
 const center=await areaSetup();
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({societyIds:[]});
 for(const uid of ['other-area-user','third-area-user'])await service.register(auth(uid),{role:'customer',name:'QA Customer'});
 const first=await areaInput('customer','two-cap-first',center);
 const second=await areaInput('other-area-user','two-cap-second',{latitude:17.401,longitude:78.4});
 const third=await areaInput('third-area-user','two-cap-third',{latitude:17.402,longitude:78.4});
 const available=async()=>(await service.availability(auth('third-area-user'),{societyId:third.societyId,day:third.day})).slots.find(s=>s.startHour===8).available;
 const a=await payArea('customer',first);assert.equal(await available(),true);
 const b=await payArea('other-area-user',second);assert.equal(await available(),false);
 const orders=await Promise.all([a,b].map(x=>db.doc('orders/'+x.bookingId).get()));
 assert.equal(new Set(orders.map(d=>d.data().capacityCaptainId)).size,2);
 await assert.rejects(service.createBooking(auth('third-area-user'),third),{code:'resource-exhausted'});
 await service.cancel(customer,{orderId:a.bookingId});
 assert.equal(await available(),true);
 assert.ok((await service.createBooking(auth('third-area-user'),third)).bookingId);
});

test('simultaneous captures across three homes cannot sell two Captains to three Customers',async()=>{
 const center=await areaSetup(),prepared=[];
 for(const uid of ['captain1','captain2'])await db.doc('captains/'+uid).update({societyIds:[]});
 for(const [i,uid] of ['customer','concurrent-area-a','concurrent-area-b'].entries()){
  if(uid!=='customer')await service.register(auth(uid),{role:'customer',name:'QA Customer'});
  const input=await areaInput(uid,'two-cap-concurrent-'+i,{latitude:center.latitude+i*0.001,longitude:center.longitude});
  const booking=await service.createBooking(auth(uid),input),checkout=await service.checkout(auth(uid),booking);
  const payment={id:'pay_two_cap_'+i,order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'};
  provider.payments.set(payment.id,payment);prepared.push({booking,payment});
 }
 await Promise.all(prepared.map(p=>service.capturePayment(p.payment)));
 const orders=await Promise.all(prepared.map(p=>db.doc('orders/'+p.booking.bookingId).get()));
 const reserved=orders.filter(d=>d.data().capacityReserved);
 assert.equal(reserved.length,2);assert.equal(new Set(reserved.map(d=>d.data().capacityCaptainId)).size,2);
 assert.equal(orders.filter(d=>d.data().status==='cancelled').length,1);
 const home=await areaInput('new-capacity-viewer','two-cap-full',center);
 assert.equal((await service.availability(auth('new-capacity-viewer'),{societyId:home.societyId,day:home.day})).slots.find(s=>s.startHour===8).available,false);
});

test('whole booking window must fit one continuous Captain work period, including after the window starts',async()=>{
 const center=await areaSetup(),home=await areaInput('customer','whole-window',center);
 await db.doc('captains/captain2').update({approved:false});
 await service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'Nine to six',workingSlots:[{startMinute:540,endMinute:1080}]});
 const available=async()=>new Set((await service.availability(customer,{societyId:home.societyId,day:home.day})).slots.filter(w=>w.available).map(w=>w.startHour));
 assert.deepEqual(await available(),new Set([10,12,14,16]));
 await assert.rejects(service.createBooking(customer,home),{code:'resource-exhausted'});
 clock=Date.parse('2026-11-01T08:45:00+05:30');
 assert.equal((await available()).has(8),false);
 await service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'With a break',workingSlots:[{startMinute:480,endMinute:540},{startMinute:570,endMinute:690}]});
 assert.equal((await available()).has(8),false);
 await service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'Continuous hours',workingSlots:[{startMinute:480,endMinute:540},{startMinute:540,endMinute:600}]});
 assert.equal((await available()).has(8),true);
 await db.doc('captains/captain1').update({workingSlots:null,workingWindows:[{startHour:4,endHour:22}]});
 assert.equal((await available()).size,0);
 await assert.rejects(service.captainOnline(auth('captain1'),{online:true}),{code:'failed-precondition'});
});

test('whole booking window is rechecked at claim after a Captain edits working hours',async()=>{
 const center=await areaSetup(),home=await areaInput('customer','whole-window-claim',center);
 await db.doc('captains/captain2').update({approved:false});
 const booking=await payArea('customer',home);
 await service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'Later start',workingSlots:[{startMinute:540,endMinute:1080}]});
 await assert.rejects(service.claim(auth('captain1'),{orderId:booking.bookingId}),{code:'failed-precondition'});
 assert.equal((await db.doc('orders/'+booking.bookingId).get()).data().captainId,null);
 await service.saveCaptainArea(auth('captain1'),{center,radiusKm:3,label:'Matching hours',workingSlots:[{startMinute:480,endMinute:600}]});
 await service.claim(auth('captain1'),{orderId:booking.bookingId});
 assert.equal((await db.doc('orders/'+booking.bookingId).get()).data().captainId,'captain1');
});


test('checkout retry cannot switch a vehicle or turn an old wallet payment into a new free booking',async()=>{
 const payload=input('identity-locked');const b=await service.createBooking(customer,payload);
 assert.deepEqual(await service.createBooking(customer,payload),b);
 for(const patch of [{plate:'TS09XY5678'},{paymentChoice:'wallet',useCredit:true,expectedAmountPaise:0},{vehicleKind:'bike'}])await assert.rejects(service.createBooking(customer,{...payload,...patch}),{code:'failed-precondition'});
 assert.equal((await db.collection('orders').get()).size,1);
});
test('abandon unpaid checkout releases reserved credit once and permits another vehicle immediately',async()=>{
 await db.doc('wallets/customer_test').set({creditPaise:5000,freeWashes:0});
 const b=await service.createBooking(customer,{...input('abandon-first'),useCredit:true});await service.checkout(customer,b);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,0);
 const result=await service.abandonCheckout(customer,b);assert.equal(result.checkoutCancelled,true);
 await service.abandonCheckout(customer,b);assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,5000);
 assert.equal((await db.doc('customerState/customer').get()).data().pendingBookingId,null);
 const next=await service.createBooking(customer,{...input('abandon-second'),plate:'TS09XY5678'});assert.notEqual(next.bookingId,b.bookingId);
 await assert.rejects(service.abandonCheckout(auth('other'),next),{code:'permission-denied'});
});
test('abandon reconciles a captured payment and never cancels or fees a paid wash',async()=>{
 const b=await service.createBooking(customer,input('capture-before-close')),checkout=await service.checkout(customer,b);
 provider.payments.set('pay_after_return',{id:'pay_after_return',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'});
 const r=await service.abandonCheckout(customer,b);assert.equal(r.paymentStatus,'captured');assert.equal(r.checkoutCancelled,false);assert.equal(r.status,'searching');
 assert.equal((await db.collection('refunds').get()).size,0);
});
test('late capture of an abandoned checkout cannot clear a newer pending checkout',async()=>{
 const b=await service.createBooking(customer,input('late-old')),checkout=await service.checkout(customer,b);await service.abandonCheckout(customer,b);
 const next=await service.createBooking(customer,input('late-new'));
 await service.capturePayment({id:'pay_late_old',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'});
 assert.equal((await db.doc('customerState/customer').get()).data().pendingBookingId,next.bookingId);
 assert.equal((await db.doc('orders/'+b.bookingId).get()).data().status,'cancelled');
});
test('new Captain policy deducts only actual provider fee including GST and wallet washes pay full value',async()=>{
 await db.doc('config/operations').update({captainEarningsPolicy:'netGatewayV1'});
 const b=await service.createBooking(customer,input('net-fee')),checkout=await service.checkout(customer,b);
 await assert.rejects(service.capturePayment({id:'pay_net',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured'}),{code:'failed-precondition'});
 await service.capturePayment({id:'pay_net',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured',fee:352,tax:54});
 assert.equal((await db.doc('orders/'+b.bookingId).get()).data().captainPayPaise,14900-352);
 const offers=await db.collection('jobOffers').where('orderId','==',b.bookingId).get();assert.ok(offers.docs.every(o=>o.data().captainPayPaise===14548));
 await db.doc('wallets/customer_test').set({creditPaise:20000,freeWashes:0});
 const wallet=await service.checkout(customer,{booking:{...input('net-wallet'),vehicleKind:'bike',useCredit:true,paymentChoice:'wallet',expectedAmountPaise:0}});
 assert.equal((await db.doc('orders/'+wallet.bookingId).get()).data().captainPayPaise,6900);assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,13100);
});
test('dynamic top-up credits net amount once; source refund includes the captured fee and old top-ups retain original math',async()=>{
 await db.doc('config/operations').update({walletTopupFeePolicy:'customerAtTopupV1',walletFeeMerchantReady:false});
 await assert.rejects(service.createWalletTopup(customer,{requestId:'new-fee',amountPaise:10000}),{code:'failed-precondition'});
 await db.doc('config/operations').update({walletFeeMerchantReady:true});
 provider.createOrder=async({amount,convenienceFeeConfig})=>({id:`order_${++counter}`,amount,currency:'INR',convenience_fee_config:convenienceFeeConfig});
 const topup=await service.createWalletTopup(customer,{requestId:'new-fee',amountPaise:10000});
 const payment={id:'pay_topup_fee',order_id:topup.orderId,amount:10200,fee:200,tax:31,currency:'INR',status:'captured',method:'upi'};
 await service.capturePayment(payment);await service.capturePayment(payment);
 assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,10000);
 const saved=(await db.doc('walletTopups/'+topup.topupId).get()).data();assert.equal(saved.paidAmountPaise,10200);assert.equal(saved.gatewayFeePaise,200);
 const forbidden=await service.createWalletTopup(customer,{requestId:'banned-fee',amountPaise:10000});
 await service.capturePayment({...payment,id:'pay_forbidden_fee',order_id:forbidden.orderId,method:'card',card:{type:'credit'}});
 assert.equal((await db.doc('refunds/'+forbidden.topupId).get()).data().amount,10200);assert.equal((await db.doc('wallets/customer_test').get()).data().creditPaise,10000);
});

test('replacement checkout reconciles and releases an old vehicle in one server request',async()=>{
 const first=await service.createBooking(customer,input('one-vehicle'));await service.checkout(customer,first);
 const next=await service.checkout(customer,{booking:{...input('other-vehicle'),plate:'TS09XY5678',replaceUnpaidCheckout:true}});
 assert.notEqual(next.bookingId,first.bookingId);assert.equal((await db.doc('orders/'+first.bookingId).get()).data().status,'cancelled');
 assert.equal((await db.doc('customerState/customer').get()).data().pendingBookingId,next.bookingId);
});
test('a prohibited payment is refunded even while its gateway fee is unavailable',async()=>{
 await db.doc('config/operations').update({captainEarningsPolicy:'netGatewayV1',paymentPolicy:'no-credit-card-checkout'});
 const b=await service.createBooking(customer,input('prohibited-net')),checkout=await service.checkout(customer,b);
 await service.capturePayment({id:'pay_prohibited_net',order_id:checkout.orderId,amount:checkout.amount,currency:'INR',status:'captured',method:'card',card:{type:'credit'}});
 assert.equal((await db.doc('orders/'+b.bookingId).get()).data().status,'cancelled');assert.equal((await db.doc('refunds/'+b.bookingId).get()).data().amount,14900);
});
