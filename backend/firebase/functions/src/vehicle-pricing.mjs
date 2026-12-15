import {allVehicleTypes} from './vehicle-types.mjs';
import {DEFAULT_WASH_PRICES} from './vehicle-care.mjs';
import {DEFAULT_PRICING,vehicleClass} from './monthly-plan.mjs';
import {randomUUID} from 'node:crypto';
import {FieldValue} from 'firebase-admin/firestore';
import {requireCaptainReviewer,CaptainReviewError} from './captain-review.mjs';
const fail=(code,message)=>{throw new CaptainReviewError(code,message);};
const version=s=>`${s.updateTime.seconds}:${s.updateTime.nanoseconds}`;
export async function getVehiclePricing(s,auth){
 await requireCaptainReviewer(s,auth);
 const snapshot=await s.db.doc('config/operations').get(),cfg=snapshot.data();
 return {version:version(snapshot),currency:'INR',vehicleTypes:(cfg.vehicleTypes??[]).map(v=>({kind:v.kind,name:v.name,pricePaise:v.pricePaise,active:v.active!==false})),platformFeeBps:cfg.platformFeeBps??0,
  // 15 Dec 2026: the full grid (one-time and monthly, every category) and the two app switches.
  grid:priceGrid(cfg),monthlyPlans:cfg.monthlyPlans===true,washTiers:cfg.washTiers===true};
}
export async function updateVehiclePricing(s,auth,data){
 if(Array.isArray(data?.vehicles))return savePriceGrid(s,auth,data);
 const reviewer=await requireCaptainReviewer(s,auth,{fresh:true}),prices=data.prices,note=(typeof data.note==='string'&&data.note.trim())?data.note.trim():'Prices updated in admin portal';// 10 Dec 2026 (Aman): no change note needed.
 if(!Array.isArray(prices)||prices.length<1||prices.length>20||new Set(prices.map(v=>v?.kind)).size!==prices.length||prices.some(v=>typeof v?.kind!=='string'||!Number.isSafeInteger(v.pricePaise)||v.pricePaise<100||v.pricePaise>1000000)||note.length>1000||typeof data.expectedVersion!=='string')fail('invalid-argument','Enter valid wash prices from ₹1 to ₹10,000 and a change note.');
 const ref=s.db.doc('config/operations'),audit=s.db.doc('pricingReviews/'+randomUUID());
 await s.db.runTransaction(async tx=>{
  const snapshot=await tx.get(ref),cfg=snapshot.data();
  if(data.expectedVersion!==version(snapshot))fail('aborted','Prices or settings changed. Refresh and review the latest prices before saving.');
  const types=cfg.vehicleTypes??[];
  if(prices.some(v=>!types.some(t=>t.kind===v.kind)))fail('invalid-argument','Edit only existing vehicle categories.');
  const next=types.map(v=>({...v,pricePaise:prices.find(p=>p.kind===v.kind)?.pricePaise??v.pricePaise}));
  tx.update(ref,{vehicleTypes:next,pricingUpdatedAt:FieldValue.serverTimestamp()});
  tx.create(audit,{reviewer,note,before:types.map(v=>({kind:v.kind,pricePaise:v.pricePaise})),after:next.map(v=>({kind:v.kind,pricePaise:v.pricePaise})),createdAt:FieldValue.serverTimestamp()});
 });
 return {ok:true};
}

// ---------- 15 Dec 2026 (Aman): one price grid for the Customer app ----------
// Every vehicle category with its one-time prices (Basic, Premium, Extra Premium) and its
// monthly package tariff (base + per wash day + extra per day for each tier up). Admin can
// change any price, switch monthly packages and Premium on or off, and add a new category
// ("looks like" a car, SUV or bike). Both apps read config/operations, so they follow at once.
const BASES=['hatchback','sedan','suv','bike'];
const rupees=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
const money=(v,label,min=1)=>{if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>100000||Math.round(v*100)!==v*100)fail('invalid-argument',`Check ${label}.`);return v;};
export function priceGrid(cfg){
 return allVehicleTypes(cfg).map(v=>{
  const base=v.baseKind??v.kind,cls=vehicleClass(cfg,v.kind),wp=cfg.washPrices?.[v.kind],def=DEFAULT_WASH_PRICES[base]??DEFAULT_WASH_PRICES[cls==='bike'?'bike':'sedan'];
  const m=cfg.monthlyPlanPricing?.[v.kind]??cfg.monthlyPlanPricing?.[cls]??DEFAULT_PRICING[cls];
  return {kind:v.kind,name:v.name,baseKind:base,minutes:v.minutes??20,active:v.active!==false,captainPayPaise:v.captainPayPaise??null,
   oneTime:{basic:v.pricePaise/100,premium:rupees(wp?.premium?.exterior)??def.premium.exterior,extraPremium:rupees(wp?.extraPremium?.exterior)??def.extraPremium.exterior},
   monthly:{base:m.base,perDay:m.perDay,levelPerDay:m.levelPerDay},custom:!BASES.includes(v.kind)};
 });
}
export async function savePriceGrid(s,auth,data){
 const reviewer=await requireCaptainReviewer(s,auth,{fresh:true});
 const rows=data.vehicles;
 if(!Array.isArray(rows)||rows.length<1||rows.length>20||typeof data.expectedVersion!=='string')fail('invalid-argument','Check the price grid.');
 const ref=s.db.doc('config/operations'),audit=s.db.doc('pricingReviews/'+randomUUID());
 await s.db.runTransaction(async tx=>{
  const snapshot=await tx.get(ref),cfg=snapshot.data();
  if(data.expectedVersion!==version(snapshot))fail('aborted','Prices changed in another window. Refresh and try again.');
  const original=cfg.vehicleTypes??[],old=allVehicleTypes(cfg),seen=new Set(),types=[],washPrices={...(cfg.washPrices??{})},monthly={...(cfg.monthlyPlanPricing??{})};
  for(const r of rows){
   const name=typeof r?.name==='string'?r.name.trim():'';
   if(name.length<2||name.length>40)fail('invalid-argument','Give every vehicle category a name of 2 to 40 letters.');
   const prev=old.find(v=>v.kind===r.kind);
   let kind=prev?.kind;
   if(!kind){
    // A new category: an id made from its name, never reusing one.
    kind=name.toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,30)||'vehicle';
    if(!/^[a-z]/.test(kind))kind='v_'+kind;
    while(old.some(v=>v.kind===kind)||seen.has(kind))kind+='_2';
   }
   if(seen.has(kind))fail('invalid-argument','Each vehicle category appears once.');seen.add(kind);
   const baseKind=prev?(prev.baseKind??prev.kind):r.baseKind;
   if(!BASES.includes(baseKind))fail('invalid-argument',`Choose what ${name} looks like (car, SUV or bike).`);
   const basic=money(r.oneTime?.basic,`the one-time Basic price for ${name}`),premium=money(r.oneTime?.premium,`the Premium price for ${name}`),extra=money(r.oneTime?.extraPremium,`the Extra Premium price for ${name}`);
   const minutes=Number.isInteger(r.minutes)&&r.minutes>=5&&r.minutes<=180?r.minutes:prev?.minutes??20;
   const pricePaise=Math.round(basic*100);
   // Captain pay keeps its share of the price (used only by older earnings rules).
   const captainPayPaise=prev?.captainPayPaise&&prev.pricePaise?Math.round(prev.captainPayPaise*pricePaise/prev.pricePaise):Math.round(pricePaise*0.78);
   types.push({...(prev??{}),kind,name,baseKind,minutes,pricePaise,captainPayPaise,active:r.active!==false});
   const cls=baseKind==='bike'?'bike':'car',def=DEFAULT_WASH_PRICES[baseKind];
   const keepInterior=lvl=>washPrices[kind]?.[lvl]?.exteriorInterior??def[lvl]?.exteriorInterior;
   washPrices[kind]={basic:{exterior:basic,...(keepInterior('basic')!=null?{exteriorInterior:keepInterior('basic')}:{})},premium:{exterior:premium,...(keepInterior('premium')!=null?{exteriorInterior:keepInterior('premium')}:{})},extraPremium:{exterior:extra,...(keepInterior('extraPremium')!=null?{exteriorInterior:keepInterior('extraPremium')}:{})}};
   const m=r.monthly??{},prevM=monthly[kind]??monthly[cls]??DEFAULT_PRICING[cls];
   monthly[kind]={base:money(m.base,`the monthly base for ${name}`,0),perDay:money(m.perDay,`the monthly price per wash day for ${name}`,0),levelPerDay:money(m.levelPerDay,`the monthly Premium step for ${name}`,0),interiorPerDay:prevM.interiorPerDay??0};
  }
  // Older Customer app builds read one car tariff: keep it equal to the hatchback's.
  if(monthly.hatchback)monthly.car=monthly.hatchback;
  for(const v of old)if(!seen.has(v.kind))fail('invalid-argument',`${v.name} is missing. Switch a category off instead of removing it.`);
  if(!types.some(t=>t.active))fail('invalid-argument','Keep at least one vehicle category on.');
  const switches={...(typeof data.monthlyPlans==='boolean'?{monthlyPlans:data.monthlyPlans}:{}),...(typeof data.washTiers==='boolean'?{washTiers:data.washTiers}:{})};
  // The four original kinds stay in vehicleTypes; added categories go to extraVehicleTypes.
  const keep=new Set(original.map(v=>v.kind));
  tx.update(ref,{vehicleTypes:types.filter(t=>keep.has(t.kind)),extraVehicleTypes:types.filter(t=>!keep.has(t.kind)),washPrices,monthlyPlanPricing:monthly,...switches,pricingUpdatedAt:FieldValue.serverTimestamp()});
  tx.create(audit,{reviewer,note:'Price grid saved in admin portal',before:{vehicleTypes:original,extraVehicleTypes:cfg.extraVehicleTypes??[],washPrices:cfg.washPrices??null,monthlyPlanPricing:cfg.monthlyPlanPricing??null,monthlyPlans:cfg.monthlyPlans??false,washTiers:cfg.washTiers??false},
   after:{vehicleTypes:types.filter(t=>keep.has(t.kind)),extraVehicleTypes:types.filter(t=>!keep.has(t.kind)),washPrices,monthlyPlanPricing:monthly,...switches},createdAt:FieldValue.serverTimestamp()});
 });
 return {ok:true};
}
