// 13 Dec 2026 (Aman): prices by state, city and locality; Captain directory.
import assert from 'node:assert/strict';
import {before,beforeEach,after,test} from 'node:test';
import {initializeApp,deleteApp} from './functions/node_modules/firebase-admin/lib/esm/app/index.js';
import {getFirestore,Timestamp} from './functions/node_modules/firebase-admin/lib/esm/firestore/index.js';
import {WashKrewService} from './functions/src/service.mjs';
import {readFile} from 'node:fs/promises';

let app,db,service,clock;
const project='demo-wheelio-area-pricing',email='reviewer@example.test';
const admin=(fresh=true)=>({uid:'reviewer',token:{email,email_verified:true,firebase:{sign_in_provider:'google.com'},auth_time:Math.floor((fresh?clock:clock-3600000)/1000)}});
const customer={uid:'customer',token:{phone_number:'+919876543210'}};
const input=(requestId,extra={})=>({aiPhotoConsent:true,aiPhotoConsentVersion:'vehicle-after-photos-toggle-v2',requiredConsentPolicyVersion:'vehicle-after-photos-toggle-v2',requestId,plate:'TS09AB1234',societyId:'soc_avatar',vehicleKind:'hatchback',tower:'T3',floor:'B2',parking:'42',note:'',washKind:'wetOutside',day:'2026-11-01',startHour:8,endHour:10,acceptedCancellationPolicy:{kind:'refundThenCredit',refundMinutes:5,lateCreditBps:5000},...extra});
before(()=>{if(!process.env.FIRESTORE_EMULATOR_HOST)throw Error('Emulator required.');app=initializeApp({projectId:project},'area-pricing-tests');db=getFirestore(app);});
after(()=>deleteApp(app));
beforeEach(async()=>{
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${project}/databases/(default)/documents`,{method:'DELETE'});
  clock=Date.parse('2026-11-01T07:00:00+05:30');
  service=new WashKrewService({db,payments:{keyId:'rzp_test_fake',async createOrder({amount}){return {id:'order_1',amount,currency:'INR'};}},now:()=>clock,evidence:{exists:async()=>true,metadata:async()=>({contentType:'image/jpeg',size:100})}});
  await db.doc('config/operations').set(JSON.parse(await readFile(new URL('./operations.test.json',import.meta.url))));
  await db.doc('privateConfig/captainReviewers').set({emails:[email]});
});

test('area prices are saved per model with version checks, fresh sign-in and an audit row',async()=>{
  const m=await service.getAreaPricing(admin(),{model:'marketplace'});
  assert.equal(m.rules.length,0);assert.ok(m.places.localities.some(p=>p.locality==='Narsingi'&&p.state==='Telangana'));
  await assert.rejects(service.saveAreaPricing(admin(false),{model:'marketplace',expectedVersion:m.version,action:'save',rule:{level:'city',state:'Telangana',city:'Hyderabad',prices:{hatchback:16000}}}),/Verify your Google session/);
  await assert.rejects(service.saveAreaPricing(admin(),{model:'marketplace',expectedVersion:m.version,action:'save',rule:{level:'city',state:'Telangana',city:'Hyderabad',prices:{tractor:16000}}}),{code:'invalid-argument'});
  const saved=await service.saveAreaPricing(admin(),{model:'marketplace',expectedVersion:m.version,action:'save',rule:{level:'locality',state:'Telangana',city:'Hyderabad',locality:'Narsingi',prices:{hatchback:17500}}});
  assert.match(saved.rule.id,/^ap_[a-f0-9]{12}$/);
  await assert.rejects(service.saveAreaPricing(admin(),{model:'marketplace',expectedVersion:m.version,action:'save',rule:{level:'city',state:'Telangana',city:'Hyderabad',prices:{hatchback:16000}}}),{code:'aborted'});
  const m2=await service.getAreaPricing(admin(),{model:'marketplace'});
  await assert.rejects(service.saveAreaPricing(admin(),{model:'marketplace',expectedVersion:m2.version,action:'save',rule:{level:'locality',state:'Telangana',city:'hyderabad',locality:'narsingi',prices:{sedan:20000}}}),{code:'already-exists'});
  // Public config carries marketplace area prices for the Customer app; payroll stays private.
  assert.equal((await db.doc('config/operations').get()).data().marketplaceAreaPrices[0].prices.hatchback,17500);
  const p=await service.getAreaPricing(admin(),{model:'payroll'});
  assert.equal(p.rules.length,0);assert.equal(p.unit,'perMonth');
  await service.saveAreaPricing(admin(),{model:'payroll',expectedVersion:p.version,action:'base',base:{hatchback:99900,sedan:119900}});
  const p2=await service.getAreaPricing(admin(),{model:'payroll'});
  await service.saveAreaPricing(admin(),{model:'payroll',expectedVersion:p2.version,action:'save',rule:{level:'state',state:'Karnataka',prices:{hatchback:129900}}});
  const p3=await service.getAreaPricing(admin(),{model:'payroll'});
  assert.equal(p3.vehicleTypes.find(v=>v.kind==='sedan').basePaise,119900);assert.equal(p3.rules[0].state,'Karnataka');
  assert.equal((await db.doc('config/operations').get()).data().rules,undefined);
  await service.saveAreaPricing(admin(),{model:'payroll',expectedVersion:p3.version,action:'delete',id:p3.rules[0].id});
  assert.equal((await service.getAreaPricing(admin(),{model:'payroll'})).rules.length,0);
  assert.equal((await db.collection('pricingReviews').where('kind','==','areaPricing').get()).size,4);
  await assert.rejects(service.getAreaPricing({uid:'x',token:{phone_number:'+919876543210'}},{model:'payroll'}),{code:'permission-denied'});
});

test('a booking from an app that shows area prices pays the locality price; older apps keep the base price',async()=>{
  await service.register(customer,{role:'customer',name:'Test Customer'});
  for(const uid of ['captain1','captain2']){await service.register({uid,token:{phone_number:'+919876543210'}},{role:'captain',name:uid});await db.doc(`captains/${uid}`).update({approved:true,online:true,societyIds:['soc_avatar','soc_avali'],lastSeenAt:Timestamp.fromMillis(clock)});}
  const m=await service.getAreaPricing(admin(),{model:'marketplace'});
  await service.saveAreaPricing(admin(),{model:'marketplace',expectedVersion:m.version,action:'save',rule:{level:'locality',state:'Telangana',city:'Hyderabad',locality:'Narsingi',prices:{hatchback:17500}}});
  const fresh=await service.createBooking(customer,input('area-1',{areaPricing:true,expectedAmountPaise:17500}));
  let order=(await db.doc(`orders/${fresh.bookingId}`).get()).data();
  assert.equal(order.pricePaise,17500);assert.equal(order.basePricePaise,17500);
  await service.abandonCheckout(customer,{bookingId:fresh.bookingId});
  const old=await service.createBooking(customer,input('area-2',{expectedAmountPaise:14900}));
  order=(await db.doc(`orders/${old.bookingId}`).get()).data();assert.equal(order.pricePaise,14900);
  await service.abandonCheckout(customer,{bookingId:old.bookingId});
  // Another locality in the same city uses the base price.
  const other=await service.createBooking(customer,input('area-3',{areaPricing:true,societyId:'soc_avali',expectedAmountPaise:14900}));
  assert.equal((await db.doc(`orders/${other.bookingId}`).get()).data().pricePaise,14900);
});

test('the Captain directory lists every Captain with status, locality and today’s jobs',async()=>{
  await db.doc('captains/a1').set({name:'Ravi Reddy',phone:'+919100000000',approved:true,online:true,societyIds:['soc_avatar'],kycStatus:'approved'});
  await db.doc('captains/a2').set({name:'Suresh',phone:'+919100000001',approved:true,employment:'payroll',pausedAt:Timestamp.fromMillis(clock),kycStatus:'approved',serviceArea:{label:'Narsingi',radiusKm:3}});
  await db.doc('captains/a3').set({name:'Gone',deletionStatus:'processing'});
  await db.doc('orders/o1').set({day:'2026-11-01',captainId:'a1',status:'onTheWay'});
  await db.doc('orders/o2').set({day:'2026-11-01',captainId:'a1',status:'photosReady'});
  await db.doc('orders/o3').set({day:'2026-11-01',captainId:'a1',status:'cancelled'});
  await db.doc('orders/o4').set({day:'2026-10-31',captainId:'a1',status:'onTheWay'});
  const r=await service.listCaptainDirectory(admin(false),{});
  assert.equal(r.today,'2026-11-01');assert.deepEqual(r.captains.map(c=>c.id),['a1','a2']);
  const [a1,a2]=r.captains;
  assert.equal(a1.status,'online');assert.deepEqual(a1.today,{total:2,done:1});assert.ok(a1.localities.includes('Narsingi'));assert.match(a1.code,/^CA-A1/);
  assert.equal(a2.status,'paused');assert.equal(a2.employment,'payroll');assert.equal(a2.area,'Narsingi');
});
