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

// 15 Dec 2026 (Aman): customers book and pay in the app as designed. A paid booking goes to a
// WashKrew payroll Captain first (no marketplace ring), else to marketplace Captains. Payroll
// Captains earn no per-wash amount. Admin sees app bookings on the planner and can move them.
let app,db,service,clock,provider,counter;
const auth=uid=>({uid,token:{phone_number:'+919876543210'}});
const customer=auth('customer'), config=JSON.parse(await readFile(new URL('./operations.test.json',import.meta.url)));
const aiChoice={aiPhotoConsent:true,aiPhotoConsentVersion:'vehicle-after-photos-toggle-v2',requiredConsentPolicyVersion:'vehicle-after-photos-toggle-v2'};
const input=(requestId='request-1')=>({...aiChoice,requestId,plate:'TS09AB1234',societyId:'soc_avatar',vehicleKind:'hatchback',tower:'T3',floor:'B2',parking:'42',note:'Near ramp',washKind:'wetOutside',day:'2026-11-01',startHour:8,endHour:10,pricePaise:1,acceptedCancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000}});
const admin=()=>({uid:'reviewer',token:{email:'reviewer@example.test',email_verified:true,auth_time:Math.floor(clock/1000),firebase:{sign_in_provider:'google.com'}}});
const center={latitude:17.4,longitude:78.4};
before(()=>{
  if(!process.env.FIRESTORE_EMULATOR_HOST)throw Error('Run only through Firebase emulators:exec.');
  app=initializeApp({projectId:'demo-wheelio'},'app-dispatch-tests');db=getFirestore(app);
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
  await db.doc('config/operations').set({...config,coveragePolicy:'captainAreaV1'});
  await db.doc('privateConfig/captainReviewers').set({emails:['reviewer@example.test']});
  await service.register(customer,{role:'customer',name:'Test Customer'});
  for(const uid of ['market1','market2','team1']){
    await service.register(auth(uid),{role:'captain',name:`Test ${uid}`});
    await db.doc(`captains/${uid}`).update({approved:true,online:true,societyIds:[],lastSeenAt:Timestamp.fromMillis(clock)});
    await service.saveCaptainArea(auth(uid),{center,radiusKm:3,label:'QA area',workingSlots:[{startMinute:4*60,endMinute:22*60}]});
  }
  // team1 is on WashKrew payroll, and does not need to be Online.
  await db.doc('captains/team1').update({employment:'payroll',online:false});
});
async function book(requestId,extra={}){
  const r=await service.checkAddress(customer,{name:'QA home '+requestId,area:'QA area',city:'Hyderabad',pincode:'500001',location:center});
  const b=await service.createBooking(customer,{...input(requestId),societyId:r.society.id,vehiclePosition:center,...extra}),c=await service.checkout(customer,b);
  const payment={id:'pay_'+requestId,order_id:c.orderId,amount:c.amount,currency:'INR',status:'captured',...(extra.plan?{fee:600}:{})};
  provider.payments.set(payment.id,payment);await service.capturePayment(payment);
  // The orders trigger runs dispatch when a booking becomes "searching".
  await service.dispatch(b.bookingId);
  return b.bookingId;
}
const order=async id=>(await db.doc('orders/'+id).get()).data();
const offers=async id=>(await db.collection('jobOffers').where('orderId','==',id).get()).docs.map(d=>d.data());

test('a paid app booking goes straight to the payroll Captain; no marketplace Captain is rung; no per-wash earning',async()=>{
  const id=await book('team-first');
  let o=await order(id);
  assert.equal(o.status,'onTheWay');assert.equal(o.captainId,'team1');assert.equal(o.captainEmployment,'payroll');assert.equal(o.assignedBy,'auto');
  assert.equal(o.customerId,'customer','still the customer\'s own booking');
  assert.equal((await offers(id)).filter(f=>f.status==='pending').length,0);
  assert.equal((await db.doc('captains/team1').get()).data().activeJobCount,1);
  clock=Date.parse('2026-11-01T08:05:00+05:30');
  const d={orderId:id},me=auth('team1');
  await service.progress(me,{...d,action:'arrived'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(me,{...d,stage:'before',side});await service.progress(me,{...d,action:'start'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(me,{...d,stage:'after',side});await service.progress(me,{...d,action:'finish'});
  assert.equal((await order(id)).status,'photosReady');
  let e=(await db.doc('earnings/'+id).get()).data();assert.equal(e.amount,0);assert.equal(e.payroll,true);
  await service.approve(customer,d);
  e=(await db.doc('earnings/'+id).get()).data();assert.equal(e.amount,0);assert.equal(e.status,'approved');
});

test('a second car in the same window also goes to the payroll Captain; a paused one sends bookings to the marketplace',async()=>{
  const a=await book('team-a'),b=await book('team-b');
  assert.equal((await order(a)).captainId,'team1');assert.equal((await order(b)).captainId,'team1');
  await service.setCaptainAccess(admin(),{captainId:'team1',action:'pause'});
  const c=await book('market-c');
  const o=await order(c);
  assert.equal(o.status,'searching');assert.equal(o.captainId??null,null);
  const rung=(await offers(c)).filter(f=>f.status==='pending').map(f=>f.captainId).sort();
  assert.deepEqual(rung,['market1','market2']);
  await service.claim(auth('market1'),{orderId:c});
  assert.equal((await order(c)).captainEmployment,undefined,'a marketplace Captain earns as before');
});

test('admin sees app bookings on the planner, can send one to the marketplace and take it back',async()=>{
  await service.setOperatingModel(admin(),{model:'payroll'});
  const id=await book('planner');
  let day=await service.getPayrollDay(admin(),{day:'2026-11-01'});
  const job=day.jobs.find(j=>j.id===id);
  assert.equal(job.source,'app');assert.equal(job.captainId,'team1');
  // Send to marketplace Captains: it is offered to them and not grabbed back automatically.
  await service.assignPayrollJob(admin(),{orderId:id,captainId:null});
  let o=await order(id);assert.equal(o.status,'searching');assert.equal(o.autoAssign,false);
  await service.dispatch(id);
  assert.deepEqual((await offers(id)).filter(f=>f.status==='pending').map(f=>f.captainId).sort(),['market1','market2']);
  assert.equal((await db.doc('captains/team1').get()).data().activeJobCount,0);
  // Give it back to the payroll Captain at 8:20.
  await service.assignPayrollJob(admin(),{orderId:id,captainId:'team1',plannedMinute:500});
  o=await order(id);assert.equal(o.captainId,'team1');assert.equal(o.status,'onTheWay');assert.equal(o.plannedMinute,500);assert.equal(o.captainEmployment,'payroll');
  assert.equal((await offers(id)).filter(f=>f.status==='pending').length,0);
  await assert.rejects(service.claim(auth('market1'),{orderId:id}));
  // Smart plan keeps it with team1.
  await service.smartPlanPayrollDay(admin(),{day:'2026-11-01',replanAll:true});
  assert.equal((await order(id)).captainId,'team1');
  const home=await service.getAdminHome(admin(),{});
  assert.ok(home.jobs.some(j=>j.id===id&&j.source==='app'));
});

test('price grid: the app prices per vehicle, monthly and Premium switches, and a new category customers can book',async()=>{
  const g=await service.getVehiclePricing(admin(),{});
  const hatch=g.grid.find(v=>v.kind==='hatchback'),bike=g.grid.find(v=>v.kind==='bike');
  assert.equal(hatch.oneTime.basic,config.vehicleTypes.find(v=>v.kind==='hatchback').pricePaise/100);
  assert.deepEqual([hatch.oneTime.premium,hatch.oneTime.extraPremium,bike.oneTime.premium],[392,492,199]);
  assert.deepEqual(hatch.monthly,{base:199,perDay:106,levelPerDay:72});
  const vehicles=[...g.grid,{name:'Luxury car',baseKind:'suv',minutes:30,active:true,oneTime:{basic:299,premium:449,extraPremium:599},monthly:{base:299,perDay:150,levelPerDay:90}}];
  await service.updateVehiclePricing(admin(),{expectedVersion:g.version,vehicles,monthlyPlans:true,washTiers:true});
  const cfg=(await db.doc('config/operations').get()).data();
  assert.equal(cfg.vehicleTypes.length,config.vehicleTypes.length,'the original list is unchanged for older app builds');
  assert.equal(cfg.extraVehicleTypes.length,1);assert.equal(cfg.extraVehicleTypes[0].kind,'luxury_car');
  assert.equal(cfg.monthlyPlans,true);assert.equal(cfg.washTiers,true);
  assert.equal(cfg.washPrices.luxury_car.premium.exterior,449);
  assert.deepEqual(cfg.monthlyPlanPricing.car,cfg.monthlyPlanPricing.hatchback);
  const id=await book('luxury',{vehicleKind:'luxury_car'});
  const o=await order(id);
  assert.equal(o.vehicleName,'Luxury car');assert.equal(o.vehicleBaseKind,'suv');assert.equal(o.basePricePaise??o.pricePaise,29900);
  const {planPricePaise}=await import('./functions/src/monthly-plan.mjs');
  assert.equal(planPricePaise(cfg,'luxury_car',3,'premium','exterior'),(299+150*3+90*3)*100);
  // Removing a category is refused; switching it off is how to hide it.
  const g2=await service.getVehiclePricing(admin(),{});
  await assert.rejects(service.updateVehiclePricing(admin(),{expectedVersion:g2.version,vehicles:g2.grid.filter(v=>v.kind!=='luxury_car')}),{code:'invalid-argument'});
});

test('Can\'t do and leave move a paid app booking to another payroll Captain, then to the marketplace',async()=>{
  await db.doc('captains/market2').update({employment:'payroll',online:false});
  const id=await book('cant-do');
  const first=(await order(id)).captainId,second=first==='team1'?'market2':'team1';
  assert.ok(['team1','market2'].includes(first));
  const r=await service.payrollCantDo(auth(first),{orderId:id,reason:'Tyre puncture'});
  let o=await order(id);
  assert.equal(r.outcome,'reassigned');assert.equal(o.captainId,second);assert.equal(o.status,'onTheWay');assert.equal(o.captainEmployment,'payroll');
  assert.deepEqual(o.payrollExcluded,[first]);
  assert.equal((await db.doc('captains/'+first).get()).data().activeJobCount,0);
  assert.ok((await db.collection('payrollAlerts').where('kind','==','cantDo').get()).size===1,'admin is alerted');
  // The second payroll Captain goes on leave: nobody on payroll is left, so marketplace Captains are offered it.
  const leave=await service.setPayrollLeave(admin(),{captainId:second,day:'2026-11-01',onLeave:true});
  o=await order(id);
  assert.equal(leave.reassigned,1);assert.equal(o.status,'searching');assert.equal(o.captainId,null);
  assert.deepEqual((await offers(id)).filter(f=>f.status==='pending').map(f=>f.captainId),['market1']);
  await assert.rejects(service.payrollCantDo(auth(second),{orderId:id,reason:'x again'}),{code:'permission-denied'});
});

test('pausing the payroll Captain sends their paid app bookings to marketplace Captains',async()=>{
  const id=await book('pause');
  assert.equal((await order(id)).captainId,'team1');
  await service.setCaptainAccess(admin(),{captainId:'team1',action:'pause'});
  const o=await order(id);
  assert.equal(o.status,'searching');assert.equal(o.captainId,null);assert.equal(o.releaseReason,'Captain paused');
  assert.deepEqual((await offers(id)).filter(f=>f.status==='pending').map(f=>f.captainId).sort(),['market1','market2']);
  assert.equal((await db.doc('captains/team1').get()).data().activeJobCount,0);
});

test('every visit of a paid monthly plan goes to the payroll Captain',async()=>{
  await db.doc('config/operations').update({monthlyPlans:true,captainEarningsPolicy:'netGatewayV1'});
  const id=await book('plan',{plan:{frequency:1,weekdays:[7],start:'2026-11-01'},windows:[{startHour:8,endHour:10}]});
  const first=await order(id);
  assert.equal(first.planVisit,1);assert.equal(first.captainId,'team1');assert.equal(first.captainEmployment,'payroll');
  const visits=(await db.collection('orders').where('planId','==',id).get()).docs.filter(d=>d.id!==id).sort((a,b)=>a.data().planVisit-b.data().planVisit);
  // 16 Dec 2026 (Aman): the whole month is on the Captain's calendar at once; later visits wait
  // as scheduled, already planned on team1, and open straight on team1 when their day comes.
  for(const v of visits){assert.equal(v.data().status,'scheduled');assert.equal(v.data().captainId,'team1');assert.equal(v.data().captainEmployment,'payroll');}
  clock=Date.parse('2026-11-07T21:00:00+05:30');
  assert.equal(await service.activatePlanVisit(visits[0].id),'assigned');
  const o=await order(visits[0].id);
  assert.equal(o.captainId,'team1');assert.equal(o.status,'onTheWay');assert.equal(o.captainEmployment,'payroll');
  assert.equal((await offers(visits[0].id)).filter(f=>f.status==='pending').length,0,'no marketplace Captain is rung');
  // If the planned Captain is on leave that day, another payroll Captain or the marketplace takes it.
  await db.doc('payrollLeave/team1_2026-11-15').set({captainId:'team1',day:'2026-11-15'});
  clock=Date.parse('2026-11-14T21:00:00+05:30');
  assert.equal(await service.activatePlanVisit(visits[1].id),'searching');
  const v2=await order(visits[1].id);
  assert.equal(v2.captainId,null);assert.ok((await offers(visits[1].id)).some(f=>f.status==='pending'),'offered to marketplace Captains');
});

test('16 Dec: a job finished after the admin switches the Captain to payroll pays the Captain nothing',async()=>{
  await db.doc('captains/team1').update({employment:'marketplace',online:true});
  const id=await book('switch');
  let o=await order(id);
  const claimer=o.captainId??(await offers(id)).find(f=>f.status==='pending')?.captainId;
  if(!o.captainId)await service.claim(auth(claimer),{orderId:id});
  o=await order(id);assert.equal(o.captainEmployment==='payroll',false,'taken as a marketplace job');
  await service.setCaptainEmployment(admin(),{captainId:o.captainId,employment:'payroll'});
  assert.equal((await order(id)).captainEmployment,'payroll','open jobs follow the switch at once');
  clock=Date.parse('2026-11-01T08:05:00+05:30');
  const d={orderId:id},me=auth(o.captainId);
  await service.progress(me,{...d,action:'arrived'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(me,{...d,stage:'before',side});await service.progress(me,{...d,action:'start'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(me,{...d,stage:'after',side});await service.progress(me,{...d,action:'finish'});
  const e=(await db.doc('earnings/'+id).get()).data();assert.equal(e.amount,0);assert.equal(e.paidTo,'company');
});

test('16 Dec: a wash finished as a marketplace Captain keeps its pay if the switch to payroll comes before approval',async()=>{
  await db.doc('captains/team1').update({employment:'marketplace',online:true});
  const id=await book('settled');
  let o=await order(id);
  const claimer=o.captainId??(await offers(id)).find(f=>f.status==='pending')?.captainId;
  if(!o.captainId)await service.claim(auth(claimer),{orderId:id});
  o=await order(id);
  clock=Date.parse('2026-11-01T08:05:00+05:30');
  const d={orderId:id},me=auth(o.captainId);
  await service.progress(me,{...d,action:'arrived'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(me,{...d,stage:'before',side});await service.progress(me,{...d,action:'start'});
  for(let side=0;side<4;side++)await service.evidenceUploaded(me,{...d,stage:'after',side});await service.progress(me,{...d,action:'finish'});
  const pay=(await db.doc('earnings/'+id).get()).data().amount;
  assert.ok(pay>0,'a marketplace wash earns');
  await service.setCaptainEmployment(admin(),{captainId:o.captainId,employment:'payroll'});
  await service.approve(customer,d);
  const e=(await db.doc('earnings/'+id).get()).data();assert.equal(e.amount,pay);assert.equal(e.status,'approved');
});
test('planner area check: societies, named places, nearby mapped places and the Captain\'s own map area',async()=>{
  const {coversJob,captainArea}=await import('./functions/src/payroll.mjs');
  const cfg={societies:[{id:'soc_phf',name:'Prestige High Fields',location:{latitude:17.40,longitude:78.40}},{id:'soc_mha',name:'My Home Avatar',location:{latitude:17.60,longitude:78.60}}]};
  const phf={societyId:'soc_phf',societyName:'Prestige High Fields'},mha={societyId:'soc_mha',societyName:'My Home Avatar'};
  assert.equal(coversJob({},mha,cfg),true,'no area saved: no warning');
  assert.equal(captainArea({}).hasArea,false);
  assert.equal(coversJob({societyIds:['soc_phf']},phf,cfg),true);
  assert.equal(coversJob({societyIds:['soc_phf']},mha,cfg),false);
  assert.equal(coversJob({adminArea:{places:[{label:'My Home Avatar, Narsingi'}]}},mha,cfg),true,'by name');
  assert.equal(coversJob({adminArea:{places:[{label:'Gachibowli',latitude:17.41,longitude:78.40}]}},phf,cfg),true,'within 3 km');
  assert.equal(coversJob({adminArea:{places:[{label:'Gachibowli',latitude:17.41,longitude:78.40}]}},mha,cfg),false);
  assert.equal(coversJob({serviceArea:{center:{latitude:17.6,longitude:78.6},radiusKm:3}},mha,cfg),true,'Captain app map area');
});
