import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
import {reviewRequirements} from '../../apps/admin/public/review-form.mjs';
import {renderPriceGrid} from '../../apps/admin/public/price-grid-admin.mjs';

const fixture={id:'wash-fixture',reference:'WH-FIXTURE',version:'1:2',kind:'damage',paymentMode:'test',note:'Scratch visible after wash',createdAt:1,media:['customer/front.jpg','captain/after_0.jpg','captain/response.m4a']};
const settle=async()=>{for(let i=0;i<10;i++)await new Promise(setImmediate);};
async function portal(call,fetchMedia=async()=>({ok:true,blob:async()=>new Blob(['fixture'])})){
 const html=await readFile(new URL('../../apps/admin/public/index.html',import.meta.url),'utf8');
 const source=(await readFile(new URL('../../apps/admin/public/admin.mjs',import.meta.url),'utf8')).replace(/^import .*;\r?\n/gm,'');
 const dom=new JSDOM(html,{url:'http://localhost/admin/'}),user={uid:'reviewer-fixture',email:'reviewer@example.test',getIdToken:async()=>'demo-token'},auth={currentUser:user};
 let listener;const revoked=[];
 const context=vm.createContext({document:dom.window.document,location:dom.window.location,Intl,URLSearchParams,Blob,console,reviewRequirements,renderPriceGrid,
  config:{firebase:{projectId:'demo-wheelio'},emulator:true},initializeApp:()=>({}),getAuth:()=>auth,getFunctions:()=>({}),
  setPersistence:async()=>{},browserSessionPersistence:{},GoogleAuthProvider:class{},signInWithPopup:async()=>{},reauthenticateWithPopup:async()=>{},signOut:async()=>{},
  connectAuthEmulator:()=>{},connectFunctionsEmulator:()=>{},onAuthStateChanged:(_,fn)=>{listener=fn;},httpsCallable:(_,name)=>async data=>({data:await call(name,data)}),fetch:fetchMedia,
  URL:{createObjectURL:()=>`blob:demo-${Math.random()}`,revokeObjectURL:url=>revoked.push(url)},
 });
 await vm.runInContext('(async()=>{'+source+';globalThis.qa={loadWashReports,loadRefundRequests,loadVehiclePricing};})()',context);
 return {dom,auth,qa:context.qa,revoked,logout:async()=>{auth.currentUser=null;await listener(null);},close:()=>dom.window.close()};
}
test('actual admin DOM loads private report media; explicit confirmed decision submits once with pinned version',async()=>{
 let reviewed=false,resolve,calls=0,payload;const names=[];
 const p=await portal(async(name,data)=>{
  names.push(name);if(name==='listWashReports')return {reports:reviewed?[]:[fixture]};
  assert.equal(name,'reviewWashReport');calls++;payload=data;await new Promise(r=>resolve=r);reviewed=true;return {ok:true};
 });
 try{
  await p.qa.loadWashReports();const doc=p.dom.window.document;
  assert.equal(doc.getElementById('wash-reports-workspace').hidden,false);
  const button=text=>[...doc.querySelectorAll('button')].find(b=>b.textContent===text);
  button('Load private evidence').click();await settle();assert.equal(doc.querySelectorAll('#wash-reports img').length,2);assert.equal(doc.querySelectorAll('#wash-reports audio[controls]').length,1);
  button('Uphold report').click();await settle();assert.equal(calls,0);
  doc.querySelector('#wash-reports textarea').value='Reviewed all evidence; damage report upheld.';
  doc.querySelector('#wash-reports input[type=checkbox]').checked=true;
  button('Uphold report').click();button('Uphold report').click();await settle();assert.equal(calls,1);
  assert.equal(payload.expectedVersion,'1:2');assert.equal(payload.orderId,'wash-fixture');assert.equal(payload.evidenceReviewed,true);
  resolve();await settle();assert.match(doc.getElementById('wash-reports').textContent,/No wash reports awaiting review/);
  assert.equal(p.revoked.length,3);assert.deepEqual(names,['listWashReports','reviewWashReport','listWashReports']);
 }finally{p.close();}
});
test('refund form requires confirmation; pricing saves in one click with the displayed version and exact paise',async()=>{
 const requests=[{id:'refund-fixture',version:'2:3',bookingRef:'WH-FIXTURE',paymentMode:'test',status:'pending',reason:'customerCancellation',paidValuePaise:10000,gatewayFeePaise:200,amountPaise:4800,createdAt:1}];
 let reviewed=false;const writes=[];
 const p=await portal(async(name,data)=>{
  if(name==='listRefundRequests')return {requests:reviewed?[]:requests};
  if(name==='getVehiclePricing')return {version:'3:4',platformFeeBps:300,vehicleTypes:[{kind:'bike',name:'Bike',pricePaise:6900}],monthlyPlans:false,washTiers:false,
   grid:[{kind:'bike',name:'Bike',baseKind:'bike',minutes:15,active:true,oneTime:{basic:69,premium:199,extraPremium:249},monthly:{base:99,perDay:66,levelPerDay:40}}]};
  writes.push({name,data});if(name==='reviewRefundRequest')reviewed=true;return {ok:true};
 });
 try{
  await p.qa.loadRefundRequests();await p.qa.loadVehiclePricing();const doc=p.dom.window.document;
  const refund=doc.getElementById('refund-requests'),pricing=doc.getElementById('pricing-editor');
  assert.match(refund.textContent,/₹48\.00/);
  const issue=[...refund.querySelectorAll('button')].find(b=>b.textContent==='Issue single-use coupon');
  issue.click();await settle();assert.equal(writes.length,0);
  refund.querySelector('textarea').value='Verified captured payment and refund timing.';
  refund.querySelector('input[type=checkbox]').checked=true;
  issue.click();issue.click();await settle();
  assert.equal(writes.length,1);assert.equal(writes[0].name,'reviewRefundRequest');assert.equal(writes[0].data.expectedVersion,'2:3');assert.equal(writes[0].data.confirm,true);
  // 15 Dec 2026: the price grid (every vehicle, one-time and monthly) saves in one click.
  const basic=pricing.querySelector('input.price-in');basic.value='72.35';basic.dispatchEvent(new p.dom.window.Event('input'));
  assert.match(pricing.textContent,/₹417/,'monthly at 3 days a week is worked out live');
  pricing.querySelector('#grid-monthly').checked=true;
  [...pricing.querySelectorAll('button')].find(b=>b.textContent==='Save prices').click();await settle();
  assert.equal(writes.length,2);assert.equal(writes[1].name,'updateVehiclePricing');assert.equal(writes[1].data.expectedVersion,'3:4');
  assert.equal(writes[1].data.vehicles[0].oneTime.basic,72.35);assert.equal(writes[1].data.monthlyPlans,true);
 }finally{p.close();}
});
test('sign-out discards a late private report response and failed evidence load remains retryable',async()=>{
 let resolve;const p=await portal(async()=>new Promise(r=>resolve=r));
 try{
  const pending=p.qa.loadWashReports();await settle();await p.logout();resolve({reports:[fixture]});await pending;
  assert.equal(p.dom.window.document.getElementById('wash-reports').children.length,0);assert.equal(p.dom.window.document.getElementById('wash-reports-workspace').hidden,true);
 }finally{p.close();}
 const q=await portal(async()=>({reports:[fixture]}),async()=>({ok:false}));
 try{
  await q.qa.loadWashReports();const view=[...q.dom.window.document.querySelectorAll('button')].find(b=>b.textContent==='Load private evidence');view.click();await settle();
  assert.equal(view.disabled,false);assert.match(q.dom.window.document.getElementById('wash-reports').textContent,/evidence is unavailable/);
 }finally{q.close();}
});
