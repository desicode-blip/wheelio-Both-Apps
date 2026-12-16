// 13 Dec 2026 (Aman): prices can differ by state, city and locality, and separately for
// Marketplace and Payroll. The admin portal edits them on the Pricing page.
//
// Marketplace (per wash, basic exterior):
//   base     = config/operations.vehicleTypes[].pricePaise   (edited with updateVehiclePricing)
//   by area  = config/operations.marketplaceAreaPrices       (public: the Customer app shows them)
// Payroll (monthly package per vehicle):
//   base     = privateConfig/payrollPricing.base {kind: paise}
//   by area  = privateConfig/payrollPricing.rules
// A rule is {id, level: 'state'|'city'|'locality', state, city, locality, prices: {kind: paise}}.
// The most specific matching rule that prices the vehicle wins: locality, then city, then
// state, then the base price. A rule may leave some vehicles out; those fall through.
import {randomUUID} from 'node:crypto';
import {FieldValue} from 'firebase-admin/firestore';
import {requireCaptainReviewer,CaptainReviewError} from './captain-review.mjs';

const fail=(code,message)=>{throw new CaptainReviewError(code,message);};
const version=s=>s?.updateTime?`${s.updateTime.seconds}:${s.updateTime.nanoseconds}`:'new';
import {planTariff} from './monthly-plan.mjs';
import {allVehicleTypes} from './vehicle-types.mjs';
export const LEVELS=['locality','city','state'];
export const PAYROLL_KINDS=[['hatchback','Hatchback'],['sedan','Sedan or compact SUV'],['suv','SUV or MUV'],['bike','Bike or scooter']];
// Places usually carry a city but no state; these fill the state for common cities.
// A city rule's own state also counts (see stateOf).
const CITY_STATE={hyderabad:'Telangana',secunderabad:'Telangana',cyberabad:'Telangana',warangal:'Telangana',bengaluru:'Karnataka',bangalore:'Karnataka',mysuru:'Karnataka',mysore:'Karnataka',
  chennai:'Tamil Nadu',coimbatore:'Tamil Nadu',mumbai:'Maharashtra',pune:'Maharashtra',nagpur:'Maharashtra','navi mumbai':'Maharashtra',thane:'Maharashtra',delhi:'Delhi','new delhi':'Delhi',
  gurugram:'Haryana',gurgaon:'Haryana',faridabad:'Haryana',noida:'Uttar Pradesh',ghaziabad:'Uttar Pradesh',lucknow:'Uttar Pradesh',kolkata:'West Bengal',ahmedabad:'Gujarat',surat:'Gujarat',
  vadodara:'Gujarat',jaipur:'Rajasthan',kochi:'Kerala',thiruvananthapuram:'Kerala',visakhapatnam:'Andhra Pradesh',vijayawada:'Andhra Pradesh',guntur:'Andhra Pradesh',tirupati:'Andhra Pradesh',
  bhubaneswar:'Odisha',indore:'Madhya Pradesh',bhopal:'Madhya Pradesh',chandigarh:'Chandigarh',goa:'Goa',panaji:'Goa'};
export const norm=v=>String(v??'').trim().toLowerCase().replace(/\s+/g,' ');
export function stateOf(place,rules=[]){
  if(norm(place?.state))return norm(place.state);
  const city=norm(place?.city);if(!city)return '';
  const own=rules.find(r=>r.level!=='state'&&norm(r.city)===city&&norm(r.state));
  return own?norm(own.state):norm(CITY_STATE[city]);
}
function matches(rule,place,rules){
  if(rule.level==='locality')return !!norm(rule.locality)&&norm(rule.locality)===norm(place?.area)&&(!norm(rule.city)||!norm(place?.city)||norm(rule.city)===norm(place?.city));
  if(rule.level==='city')return !!norm(rule.city)&&norm(rule.city)===norm(place?.city);
  if(rule.level==='state')return !!norm(rule.state)&&norm(rule.state)===stateOf(place,rules);
  return false;
}
/** The price for one vehicle at a place: {pricePaise, rule} (rule null = base price). */
export function areaPrice(rules,place,kind,basePaise){
  for(const level of LEVELS){
    const rule=(rules??[]).find(r=>r.level===level&&Number.isSafeInteger(r.prices?.[kind])&&matches(r,place,rules));
    if(rule)return {pricePaise:rule.prices[kind],rule};
  }
  return {pricePaise:basePaise,rule:null};
}
const text=(v,max)=>typeof v==='string'?v.trim().replace(/\s+/g,' ').slice(0,max):'';
function cleanRule(raw,kinds){
  const level=raw?.level;if(!LEVELS.includes(level))fail('invalid-argument','Choose state, city or locality.');
  const rule={id:typeof raw.id==='string'&&/^ap_[a-f0-9]{12}$/.test(raw.id)?raw.id:'ap_'+randomUUID().replace(/-/g,'').slice(0,12),level,state:text(raw.state,60),city:level==='state'?'':text(raw.city,80),locality:level==='locality'?text(raw.locality,120):'',prices:{}};
  if(rule.state.length<2)fail('invalid-argument','Enter the state.');
  if(level!=='state'&&rule.city.length<2)fail('invalid-argument','Enter the city.');
  if(level==='locality'&&rule.locality.length<2)fail('invalid-argument','Enter the locality.');
  for(const [kind,paise] of Object.entries(raw.prices??{})){
    if(paise===null||paise===undefined||paise==='')continue;
    if(!kinds.includes(kind))fail('invalid-argument','Price only the listed vehicles.');
    if(!Number.isSafeInteger(paise)||paise<100||paise>10000000)fail('invalid-argument','Enter prices from ₹1 to ₹1,00,000.');
    rule.prices[kind]=paise;
  }
  if(!Object.keys(rule.prices).length)fail('invalid-argument','Enter at least one price for this area.');
  return rule;
}
const placeKey=r=>[r.level,norm(r.state),norm(r.city),norm(r.locality)].join('|');

async function knownPlaces(s,cfg,rules){
  const locs=await s.db.collection('coverageLocations').limit(300).get().catch(()=>({docs:[]}));
  const places=[...(cfg.societies??[]).filter(x=>x.active!==false),...locs.docs.map(d=>d.data())].map(p=>({area:text(p.area,120),city:text(p.city??'Hyderabad',80),state:text(p.state,60)}));
  const states=new Set(['Telangana']),cities=new Map(),localities=new Map();
  for(const p of places){
    const key=stateOf(p,rules),state=p.state||[...Object.values(CITY_STATE),...rules.map(r=>r.state)].find(v=>norm(v)===key)||'';
    if(state)states.add(state);
    if(p.city)cities.set(norm(p.city),{city:p.city,state});
    if(p.area&&p.city)localities.set(norm(p.area)+'|'+norm(p.city),{locality:p.area,city:p.city,state});
  }
  for(const r of rules){if(r.state)states.add(r.state);if(r.city&&!cities.has(norm(r.city)))cities.set(norm(r.city),{city:r.city,state:r.state});}
  const by=(a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b));
  return {states:[...states].sort(),cities:[...cities.values()].sort(by),localities:[...localities.values()].sort(by)};
}

export async function getAreaPricing(s,auth,data){
  await requireCaptainReviewer(s,auth);
  const model=data?.model==='payroll'?'payroll':'marketplace';
  const [ops,pay]=await Promise.all([s.db.doc('config/operations').get(),s.db.doc('privateConfig/payrollPricing').get()]);
  const cfg=ops.data()??{};
  if(model==='marketplace'){
    const rules=cfg.marketplaceAreaPrices??[];
    return {model,version:version(ops),unit:'perWash',vehicleTypes:allVehicleTypes(cfg).map(v=>({kind:v.kind,name:v.name,basePaise:v.pricePaise??null})),rules,places:await knownPlaces(s,cfg,rules)};
  }
  const p=pay.data()??{},rules=p.rules??[];
  // 14 Dec 2026: the app's monthly plan tariff, so Add customer can offer every package.
  return {model,version:version(pay),unit:'perMonth',vehicleTypes:PAYROLL_KINDS.map(([kind,name])=>({kind,name,basePaise:p.base?.[kind]??null})),rules,places:await knownPlaces(s,cfg,rules),planTariff:planTariff(cfg)};
}

/** data: {model, expectedVersion, action: 'save'|'delete'|'base', rule?, id?, base?} */
export async function saveAreaPricing(s,auth,data){
  const reviewer=await requireCaptainReviewer(s,auth,{fresh:true});
  const model=data?.model==='payroll'?'payroll':data?.model==='marketplace'?'marketplace':fail('invalid-argument','Choose Marketplace or Payroll.');
  if(!['save','delete','base'].includes(data.action))fail('invalid-argument','Choose what to change.');
  if(data.action==='base'&&model==='marketplace')fail('invalid-argument','Marketplace base prices are saved with the vehicle prices.');
  if(typeof data.expectedVersion!=='string')fail('invalid-argument','Refresh prices before saving.');
  const ref=s.db.doc(model==='marketplace'?'config/operations':'privateConfig/payrollPricing'),field=model==='marketplace'?'marketplaceAreaPrices':'rules';
  const audit=s.db.doc('pricingReviews/'+randomUUID());
  let saved=null;
  await s.db.runTransaction(async tx=>{
    const snap=await tx.get(ref),cur=snap.data()??{};
    if(data.expectedVersion!==version(snap))fail('aborted','Prices changed in another window. Refresh and try again.');
    const kinds=model==='marketplace'?allVehicleTypes(cur).map(v=>v.kind):PAYROLL_KINDS.map(([k])=>k);
    let rules=[...(cur[field]??[])],patch;
    if(data.action==='base'){
      const base={};for(const [kind,paise] of Object.entries(data.base??{})){if(paise===null||paise==='')continue;if(!kinds.includes(kind)||!Number.isSafeInteger(paise)||paise<100||paise>10000000)fail('invalid-argument','Enter package prices from ₹1 to ₹1,00,000.');base[kind]=paise;}
      patch={base};saved={base};
    }else if(data.action==='delete'){
      if(!rules.some(r=>r.id===data.id))fail('not-found','This area price was already removed.');
      rules=rules.filter(r=>r.id!==data.id);patch={[field]:rules};
    }else{
      const rule=cleanRule(data.rule,kinds);
      if(rules.some(r=>r.id!==rule.id&&placeKey(r)===placeKey(rule)))fail('already-exists','This area already has prices. Edit that row instead.');
      if(rules.length>=300&&!rules.some(r=>r.id===rule.id))fail('resource-exhausted','Too many area prices. Remove some first.');
      rules=rules.some(r=>r.id===rule.id)?rules.map(r=>r.id===rule.id?rule:r):[...rules,rule];patch={[field]:rules};saved=rule;
    }
    tx.set(ref,{...patch,areaPricingUpdatedAt:FieldValue.serverTimestamp()},{merge:true});
    tx.create(audit,{reviewer,kind:'areaPricing',model,action:data.action,before:cur[field]??[],after:patch[field]??null,base:patch.base??null,createdAt:FieldValue.serverTimestamp()});
  });
  return {ok:true,rule:saved};
}
