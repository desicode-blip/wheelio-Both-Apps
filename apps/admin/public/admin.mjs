import {initializeApp} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js';
import {getAuth,setPersistence,browserSessionPersistence,GoogleAuthProvider,signInWithPopup,reauthenticateWithPopup,onAuthStateChanged,signOut,connectAuthEmulator} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js';
import {getFunctions,httpsCallable,connectFunctionsEmulator} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-functions.js';
import {getStorage,ref as storageRef,uploadBytes} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-storage.js';
import {config} from './config.mjs';
import {reviewRequirements} from './review-form.mjs';
import {initPayroll} from './payroll-admin.mjs';
import {initCustomers} from './customers-admin.mjs';
import {initCaptains} from './captains-admin.mjs';
import {initAreaPricing} from './area-pricing-admin.mjs';
import {initHome} from './home-admin.mjs';
import {initPeople} from './people-admin.mjs';
const $=id=>document.getElementById(id),app=initializeApp(config.firebase,'washkrew-admin'),auth=getAuth(app),functions=getFunctions(app,'asia-south1');
if(config.emulator){
  if(!['localhost','127.0.0.1'].includes(location.hostname)||!config.firebase.projectId.startsWith('demo-'))throw Error('Emulator configuration is restricted to local demo projects.');
  connectAuthEmulator(auth,'http://127.0.0.1:9099',{disableWarnings:true});connectFunctionsEmulator(functions,'127.0.0.1',5001);
}
await setPersistence(auth,browserSessionPersistence);
const base=config.emulator?'http://127.0.0.1:5001/'+config.firebase.projectId+'/asia-south1/':'https://asia-south1-'+config.firebase.projectId+'.cloudfunctions.net/';
// 14 Dec 2026 (Aman: login felt slow): wake the first server functions while the person is
// still choosing a Google account, so they are not cold (2-3 s each) after sign-in. These
// requests carry no sign-in and are refused by the server; they only start the functions.
if(!config.emulator){for(const n of ['getPayrollOverview','getAdminHome','listAdminCustomers','listCaptainDirectory','listCaptainApplications','listDeletionRequests'])fetch(base+n,{method:'POST',headers:{'Content-Type':'application/json'},body:'{"data":{}}',keepalive:true}).catch(()=>{});}
const labels={underReview:'Awaiting review',notSubmitted:'Not submitted',changesRequested:'Corrections requested',approved:'Approved',deactivated:'Deactivated'};
let deletionCursor=null,deletionGeneration=0;
let generation=0,selection=0,cursor=null,selected=null,mode='test',busy=false,photoURLs=[];
// 10 Dec 2026: actions that change things need a Google sign-in from the last 30 minutes.
// Instead of a separate "Verify Google session" button, re-verify automatically when needed.
const FRESH=new Set(['reviewCaptainApplication','reviewDeletionRequest','reviewCaptainIdentity','updateVehiclePricing','reviewRefundRequest','reviewWashReport','setOperatingModel','saveAreaPricing','setCaptainAccess','setCaptainEmployment','createAdminCustomer','createAdminCaptain']);
async function reverify(){const u=auth.currentUser;if(!u)return;const provider=new GoogleAuthProvider();provider.setCustomParameters({login_hint:u.email??''});await reauthenticateWithPopup(u,provider);await u.getIdToken(true);}
async function ensureFresh(){const u=auth.currentUser;if(!u?.getIdTokenResult)return;const t=await u.getIdTokenResult();if(Date.now()-Date.parse(t.authTime)>25*60000)await reverify();}
let pendingCalls=0;
function busyBar(d){pendingCalls=Math.max(0,pendingCalls+d);document.body.classList.toggle('busy',pendingCalls>0);}
const rawCall=async(name,data={})=>{busyBar(1);try{return (await httpsCallable(functions,name,{timeout:30000})(data)).data;}finally{busyBar(-1);}};
const call=async(name,data={})=>{
  if(!FRESH.has(name))return rawCall(name,data);
  try{await ensureFresh();}catch{throw Error('Please finish the Google sign-in pop-up to save this.');}
  try{return await rawCall(name,data);}
  catch(e){if(!/Verify your Google session/.test(e?.message??''))throw e;await reverify();return rawCall(name,data);}
};
const element=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;};
const date=t=>t?new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Kolkata'}).format(t)+' IST':'—';
// 10 Dec 2026 (Aman): confirmations pop up as a toast; "…" progress texts show the loader instead.
function toast(text,kind='ok'){
  const t=element('div',undefined,'toast '+kind);t.setAttribute('role',kind==='ok'?'status':'alert');
  t.append(element('span',kind==='ok'?'✓':'!','toast-icon'),element('span',text));document.body.append(t);
  setTimeout(()=>t.classList.add('out'),kind==='ok'?3500:6000);setTimeout(()=>t.remove(),kind==='ok'?4000:6500);
}
// 14 Dec 2026 (Aman: an old "Check the name. [400]" stayed on top after a successful save):
// a success message now clears the red banner.
function message(text,error=false){
  if(!text||text.endsWith('…')){if(!text){$('message').hidden=true;$('message').textContent='';}return;}
  if(error){$('message').textContent=text;$('message').className='error';$('message').hidden=false;}
  else{$('message').hidden=true;$('message').textContent='';}
  toast(text,error?'error':'ok');
}
const spinner=(text='Loading…')=>{const e=element('div',undefined,'loader');e.append(element('span',undefined,'spin'),element('span',text));return e;};
const unspin=el=>el.querySelector(':scope > .loader')?.remove();
// 7 Dec 2026 (OP-PAYROLL): operating-model switch and payroll tools. See payroll-admin.mjs.
const payrollPortal=typeof initPayroll==='function'?initPayroll({call:(n,d)=>call(n,d),message,root:$('payroll-workspace'),onCustomerSaved:()=>{homePortal?.load();if(location.hash==='#/customers')customersPortal?.show?.();}}):null;
// 13 Dec 2026 (Aman): Captains table and prices by area. Both follow the master switch.
// 14 Dec 2026: declared before the portals below read it (a later declaration crashed the page and the sign-in button did nothing).
let operatingModel='marketplace';
const captainsPortal=typeof initCaptains==='function'&&$('captains-directory')?initCaptains({call:(n,d)=>call(n,d),message,root:$('captains-directory'),getModel:()=>operatingModel,onManage:c=>openCaptain(c.id)}):null;
const areaPricing=typeof initAreaPricing==='function'&&$('area-pricing')?initAreaPricing({call:(n,d)=>call(n,d),message,toast,root:$('area-pricing'),getModel:()=>operatingModel,onSaved:()=>{if(operatingModel!=='payroll')loadVehiclePricing();}}):null;
const customersPortal=typeof initCustomers==='function'&&$('customers-workspace')?initCustomers({call:(n,d)=>call(n,d),message,root:$('customers-workspace'),getModel:()=>operatingModel,onAdd:()=>addCustomer()}):null;
// 14 Dec 2026 (Aman): Home overview page, and adding customers and Captains from the portal.
const menuCounts={};
const homePortal=typeof initHome==='function'&&$('home-workspace')?initHome({call:(n,d)=>call(n,d),message,root:$('home-workspace'),switchRoot:$('model-switch'),getModel:()=>operatingModel,getCounts:()=>menuCounts,
  onAddCustomer:()=>addCustomer(),onAddCaptain:()=>peoplePortal?.addCaptain(),onFind:()=>{location.hash='#/customers';setTimeout(()=>$('quick-phone')?.focus(),50);}}):null;
// 14 Dec 2026, round 3: Add Captain may upload ID photos to kyc/{key}/ (storage.rules lets an
// approved reviewer do that only before the Captain record exists).
const storage=config.emulator?null:getStorage(app);
const upload=storage?async(path,blob)=>{await uploadBytes(storageRef(storage,path),blob,{contentType:'image/jpeg'});}:null;
const peoplePortal=typeof initPeople==='function'?initPeople({call:(n,d)=>call(n,d),toast,upload,getModel:()=>operatingModel,getSocieties:()=>homePortal?.data?.societies??[],getPlaces:()=>homePortal?.data?.places??[],
  onCustomerAdded:async r=>{homePortal?.load();if(!r.invited){location.hash='#/customers';await customersPortal?.search(r.phone);}},
  onCaptainAdded:async r=>{homePortal?.load();location.hash='#/captains';await loadList();if(r.id)openCaptain(r.id);}}):null;
// Add customer opens a pop-up where the admin is, in both business modes (it used to jump to Payroll & planner).
function addCustomer(){if(operatingModel==='payroll')payrollPortal?.addCustomer();else peoplePortal?.addCustomer();}
if($('add-captain'))$('add-captain').onclick=()=>peoplePortal?.addCaptain();
// 10 Dec 2026 (Aman): side menu + one page at a time. 14 Dec: #/home is the overview page.
const PAGES=['home','customers','captains','payroll','reports','refunds','selfies','deletions','pricing'];
function route(){
  const page=PAGES.includes(location.hash.replace(/^#\/?/,''))?location.hash.replace(/^#\/?/,''):'home';
  for(const p of document.querySelectorAll('.page'))p.hidden=p.dataset.page!==page;
  for(const a of document.querySelectorAll('.nav nav a'))a.setAttribute('aria-current',a.dataset.page===page?'page':'false');
  customersPortal?.close?.();peoplePortal?.close();closeCaptain();menu(false);message('');globalThis.scrollTo?.(0,0);
}
function menu(open){$('nav')?.classList.toggle('open',open);if($('scrim'))$('scrim').hidden=!open;$('menu')?.setAttribute('aria-expanded',String(open));}
function badge(name,n,more=false){menuCounts[name]=n;homePortal?.refreshAlerts();const e=document.querySelector(`[data-count="${name}"]`);if(!e)return;e.textContent=n+(more?'+':'');e.hidden=!n;}
if($('menu')){$('menu').onclick=()=>menu(!$('nav').classList.contains('open'));$('scrim').onclick=()=>menu(false);}
globalThis.addEventListener?.('hashchange',route);
if($('quick-search'))$('quick-search').onsubmit=e=>{e.preventDefault();const v=$('quick-phone').value;if(!v.trim())return;if(location.hash!=='#/customers')location.hash='#/customers';customersPortal?.search(v);};
function clearPhotos(){photoURLs.forEach(u=>URL.revokeObjectURL(u));photoURLs=[];}
function emptyDetail(){clearPhotos();selected=null;$('detail').replaceChildren();}
async function login(fresh=false){try{message('');const provider=new GoogleAuthProvider();provider.setCustomParameters({prompt:'select_account'});if(fresh&&auth.currentUser)await reauthenticateWithPopup(auth.currentUser,provider);else await signInWithPopup(auth,provider);}catch(e){message(e.message||'Google sign-in did not finish.',true);}}
$('google').onclick=()=>login();
$('signout').onclick=async()=>{generation++;selection++;emptyDetail();$('wash-reports-workspace').hidden=true;$('wash-reports').replaceChildren();await signOut(auth);};
$('refresh').onclick=()=>loadList();
function openCaptain(id){$('captain-drawer').hidden=false;$('captain-scrim').hidden=false;loadDetail(id);}
function closeCaptain(){if(busy)return;if($('captain-drawer'))$('captain-drawer').hidden=true;if($('captain-scrim'))$('captain-scrim').hidden=true;}
if($('captain-drawer-close')){$('captain-drawer-close').onclick=()=>{closeCaptain();emptyDetail();};$('captain-scrim').onclick=()=>{closeCaptain();emptyDetail();};}
globalThis.addEventListener?.('keydown',e=>{if(e.key==='Escape'&&!$('captain-drawer')?.hidden){closeCaptain();emptyDetail();}});
async function loadList(){
  const current=++generation;$('refresh').disabled=true;$('workspace').hidden=false;
  const payroll=operatingModel==='payroll';
  $('captains-eyebrow').textContent=payroll?'Payroll team':'People & coverage';
  $('captains-sub').textContent=payroll?'Your salaried Captains, their societies and today’s planned jobs.':'Search, review and support the Captains who take app bookings.';
  try{
    const data=await captainsPortal.load();if(current!==generation||!data)return;
    mode=data.paymentMode;$('mode').textContent=(config.emulator?'Local emulator · ':'')+(mode==='live'?'Live booking mode':'Test booking mode');
    badge('captains',data.captains.filter(c=>c.status==='underReview'&&c.employment===(payroll?'payroll':'marketplace')).length);
  }finally{if(current===generation)$('refresh').disabled=false;}
}
async function loadDetail(id){
  if(busy)return;const current=++selection;emptyDetail();message('Loading application…');
  $('detail').replaceChildren(spinner('Opening application…'));
  try{const data=await call('getCaptainApplication',{captainId:id});if(current!==selection)return;selected=data;renderDetail(data);message('');}
  catch(e){if(current===selection)message(e.message||'Application could not be loaded.',true);}
}
function fact(label,value){const e=element('div',undefined,'fact');e.append(element('small',label),element('span',value??'—'));return e;}
function section(title){const e=element('section',undefined,'section');e.append(element('h3',title));return e;}
function check(label,onChange){const row=element('label',undefined,'check'),input=element('input');input.type='checkbox';row.append(input,element('span',label));if(onChange)input.onchange=onChange;return {row,input};}
function renderDetail(c){
  const root=$('detail');root.replaceChildren();
  const head=element('div',undefined,'identity-head'),title=element('div');title.append(element('h2',c.name||'Unnamed applicant'),element('p',c.phone,'muted'));head.append(title,element('span',labels[c.status]??c.status,'badge'));root.append(head);
  // 10 Dec 2026 (Aman): a big, clear status at the top.
  const stampInfo=c.deactivated?['Deactivated','bad']:c.paused?['Paused','warn']:c.status==='approved'?['✓ Approved','ok']:c.status==='changesRequested'?['Corrections requested','warn']:null;
  if(stampInfo)root.append(element('div',stampInfo[0],'stamp '+stampInfo[1]));
  const facts=element('div',undefined,'facts');facts.append(fact('Submitted',date(c.submittedAt)),fact('Application mode',c.paymentMode));if(c.training.enabled)facts.append(fact('Training',c.training.required?(c.training.completed?'Current training completed':'Current training incomplete'):'Not required by current configuration'),fact('Quiz',c.training.quizPassed?'Current quiz passed':c.training.required?'Current quiz incomplete':'Not required by current configuration'));else facts.append(fact('Approval process','Admin document review'));root.append(facts);
  if(c.training.required&&(!c.training.completed||!c.training.quizPassed))root.append(element('p','Approval is blocked until the configured training and quiz are completed. Design placeholders cannot complete training.','notice'));
  if(c.status==='notSubmitted')root.append(element('p','The Captain has not submitted an application. They must finish onboarding and agree to the rules before a review can be recorded.','notice'));
  if(c.reviewReason)root.append(element('p','Last review: '+c.reviewReason,'notice'));
  const photos=section('Identity photos'),grid=element('div',undefined,'photos');
  for(const p of c.photos){
    const box=element('div',undefined,'photo');box.append(element('h3',p.kind==='aadhaar'?'Aadhaar photo':p.kind==='selfie'?'Captain selfie':'Bank proof'));
    if(!p.available)box.append(element('p','Not uploaded','muted'));
    else{const button=element('button','Load photo');button.onclick=async()=>{
      button.disabled=true;button.textContent='Loading…';
      try{const token=await auth.currentUser.getIdToken(),r=await fetch(base+'captainApplicationPhoto?captainId='+encodeURIComponent(c.id)+'&kind='+encodeURIComponent(p.kind),{headers:{Authorization:'Bearer '+token},cache:'no-store'});
        if(!r.ok)throw Error(await r.text());const blob=await r.blob();if(selected!==c)return;const url=URL.createObjectURL(blob);photoURLs.push(url);const image=element('img');image.alt=p.kind==='selfie'?'Submitted Captain selfie':'Submitted '+p.kind+' photo';image.src=url;box.append(image);button.hidden=true;
      }catch(e){message(e.message||'Private photo could not be loaded.',true);button.disabled=false;button.textContent='Retry private photo';}
    };box.append(button);setTimeout(()=>{if(selected===c)button.click();});}grid.append(box);
  }photos.append(grid);root.append(photos);
  const payout=section('Payout details'),p=c.payout;
  payout.append(fact('Method',p?.method??'Not supplied'));
  if(p?.method==='upi')payout.append(fact('UPI ID',p.upi));
  else if(p?.method==='bank')payout.append(fact('Account number',p.accountNumber));
  root.append(payout);
  // 10 Dec 2026 (Aman): one-click Approve. No review note or tick-boxes; approving means you checked
  // the photos and payout. Corrections: tick what to fix, optionally add a message, send.
  const form=section('Decision'),societies=element('div'),societyInputs=[];
  if(c.coveragePolicy==='captainAreaV1')form.append(element('p',c.serviceArea?('Serving area: '+c.serviceArea.label+' · '+c.serviceArea.radiusKm+' km.'):'Serving area not set yet. You can approve; the Captain chooses an area before going online.','muted'));
  for(const society of (c.coveragePolicy==='captainAreaV1'?[]:c.societies).filter(s=>c.requestedSocietyIds.includes(s.id))){const ch=check(society.name+(society.area?' · '+society.area:''));ch.input.value=society.id;ch.input.checked=true;ch.input.disabled=c.status!=='underReview';societies.append(ch.row);societyInputs.push(ch.input);}
  if(c.coveragePolicy!=='captainAreaV1'){form.append(element('label','Societies to approve'));if(!societyInputs.length)societies.append(element('p','No active requested societies.','muted'));form.append(societies);}
  const issues=element('fieldset'),issueInputs=[];issues.hidden=true;issues.append(element('legend','What needs fixing?'));
  for(const [value,label] of [['aadhaar','Aadhaar photo'],['selfie','Selfie'],['payout','Payout details']]){const ch=check(label);ch.input.value=value;issues.append(ch.row);issueInputs.push(ch.input);}
  const note=element('textarea');note.id='review-note';note.maxLength=1000;note.placeholder='Message to the Captain (optional)';note.setAttribute('aria-label','Message to the Captain (optional)');issues.append(note);
  const sendFix=element('button','Send corrections','primary');issues.append(sendFix);form.append(issues);
  const actions=element('div',undefined,'actions'),approve=element('button','Approve','approve'),correct=element('button','Ask for corrections');
  const actionStatus=element('p',undefined,'muted');actionStatus.setAttribute('role','status');actionStatus.setAttribute('aria-live','polite');
  const values=()=>({note:note.value,societyIds:societyInputs.filter(i=>i.checked).map(i=>i.value),issues:issueInputs.filter(i=>i.checked).map(i=>i.value)});
  const update=()=>{
    const open=c.status==='underReview';approve.disabled=busy||!open;correct.disabled=busy||!open;sendFix.disabled=busy;
    if(!busy){const missing=open?reviewRequirements('approve',c,values()):[];actionStatus.className=missing.length?'notice':'muted';actionStatus.textContent=missing.length?'Can’t approve yet: '+missing.join(' '):'';}
  };
  form.addEventListener('input',update);form.addEventListener('change',update);
  const issueNames={aadhaar:'Aadhaar photo',selfie:'selfie',payout:'payout details'};
  async function decide(decision){
    if(busy)return;
    const missing=reviewRequirements(decision,c,values());if(missing.length){actionStatus.className='error';actionStatus.textContent=missing.join(' ');return;}
    const changes=issueInputs.filter(i=>i.checked).map(i=>i.value);
    const reason=note.value.trim().length>=5?note.value.trim():decision==='approve'?'Approved by WashKrew.':'Please update your '+changes.map(i=>issueNames[i]).join(', ')+'.';
    busy=true;update();actionStatus.textContent='Saving…';
    try{await call('reviewCaptainApplication',{captainId:c.id,decision,expectedVersion:c.version,reason,societyIds:societyInputs.filter(i=>i.checked).map(i=>i.value),issues:changes,identityReviewed:decision==='approve',payoutReviewed:decision==='approve'});busy=false;await loadList();await loadDetail(c.id);message(decision==='approve'?c.name+' is approved.':'Corrections sent to '+c.name+'.');}
    catch(e){busy=false;update();actionStatus.className='error';actionStatus.textContent=e.message||'Not saved. Refresh and try again.';}
  }
  approve.onclick=()=>decide('approve');
  correct.onclick=()=>{issues.hidden=!issues.hidden;if(!issues.hidden)issueInputs[0].focus();};
  sendFix.onclick=()=>decide('requestChanges');
  actions.append(approve,correct);form.append(actions,actionStatus);update();if(c.status==='underReview')root.append(form);
  if(c.approved||c.paused||(c.status==='approved'&&!c.deactivated))root.append(accessSection(c));
  const history=section('Review history');if(!c.history.length)history.append(element('p','No recorded reviews.','muted'));
  for(const review of c.history){const entry=element('div',undefined,'history');entry.append(element('strong',review.decision==='approve'?'Approved':'Corrections requested'),element('p',review.reason),element('small',review.reviewer+' · '+date(review.createdAt)));history.append(entry);}root.append(history);
}
// 10 Dec 2026 (Aman): after approval, a Captain can be paused, resumed, deactivated for good or deleted.
function accessSection(c){
  const box=section('Captain access'),row=element('div',undefined,'actions'),confirmBox=element('div',undefined,'confirm-box');confirmBox.hidden=true;
  box.append(element('p',c.paused?'Paused: this Captain gets no new jobs until you resume.':'Approved and able to take jobs.','muted'));
  const act=async(action,done)=>{
    for(const b of box.querySelectorAll('button'))b.disabled=true;
    try{const r=await call('setCaptainAccess',{captainId:c.id,action});toast(done+(r.deletionReference?' Finish it under Account deletion.':''));await loadList();await loadDetail(c.id);if(action==='delete')loadDeletionRequests();}
    catch(e){message(e.message||'Not saved.',true);for(const b of box.querySelectorAll('button'))b.disabled=false;}
  };
  const ask=(text,label,action,done)=>{confirmBox.replaceChildren(element('p',text));const yes=element('button',label,'danger'),no=element('button','Cancel');yes.onclick=()=>act(action,done);no.onclick=()=>{confirmBox.hidden=true;};confirmBox.append(yes,no);confirmBox.hidden=false;yes.focus();};
  const pause=element('button',c.paused?'Resume work':'Pause',c.paused?'approve':'');
  pause.onclick=()=>c.paused?act('resume',c.name+' can take jobs again.'):act('pause',c.name+' is paused.');
  const deactivate=element('button','Deactivate permanently','danger-outline');
  deactivate.onclick=()=>ask('Deactivate '+c.name+' for good? They lose approval, go offline and cannot apply again.','Yes, deactivate','deactivate',c.name+' is deactivated.');
  const del=element('button','Delete account','danger-outline');
  del.onclick=()=>ask('Delete '+c.name+'’s Captain account? They are deactivated now, and the data deletion is finished under Account deletion.','Yes, delete','delete',c.name+' is deactivated and a deletion request was created.');
  row.append(pause,deactivate,del);box.append(row,confirmBox);
  // 13 Dec 2026 (Aman): move an approved Captain between Marketplace and Payroll from here.
  if(!c.deactivated){
    const emp=element('div',undefined,'mode-toggle small-toggle');emp.setAttribute('role','group');emp.setAttribute('aria-label','Employment');
    for(const [value,label] of [['marketplace','Marketplace'],['payroll','Payroll']]){
      const b=element('button',label);b.setAttribute('aria-pressed',String((c.employment??'marketplace')===value));
      b.onclick=async()=>{if((c.employment??'marketplace')===value)return;for(const x of emp.querySelectorAll('button'))x.disabled=true;
        try{await call('setCaptainEmployment',{captainId:c.id,employment:value});toast(c.name+' is now a '+label+' Captain.');await loadList();await loadDetail(c.id);}
        catch(e){message(e.message||'Not saved.',true);for(const x of emp.querySelectorAll('button'))x.disabled=false;}};
      emp.append(b);
    }
    const empBox=element('div',undefined,'employment-row');empBox.append(element('strong','Employment'),emp,element('small',(c.employment==='payroll')?'Salaried: gets planned jobs from the day planner, no job offers.':'Takes app bookings offered nearby.','muted'));
    box.append(empBox);
  }
  return box;
}
// 10 Dec 2026 (Aman): one master switch on the home page. Marketplace and Payroll have
// different customers, Captains and tools, so the menu and every list follow the mode.
const MODEL_PAGES={marketplace:['home','customers','captains','reports','refunds','selfies','deletions','pricing'],payroll:['home','customers','captains','payroll','reports','refunds','selfies','deletions','pricing']};
function applyModel(m){
  operatingModel=m==='payroll'?'payroll':'marketplace';document.body.dataset.model=operatingModel;try{localStorage.setItem('washkrew-admin-model',operatingModel);}catch{}
  const allowed=MODEL_PAGES[operatingModel];
  for(const a of document.querySelectorAll('.nav nav a'))a.hidden=!allowed.includes(a.dataset.page);
  let label=null,any=false;const finish=()=>{if(label)label.hidden=!any;};
  for(const e of document.querySelectorAll('.nav nav > *')){if(e.classList.contains('nav-label')){finish();label=e;any=false;}else if(!e.hidden)any=true;}finish();
  const current=location.hash.replace(/^#\/?/,'');if(current&&!allowed.includes(current))location.hash='#/home';
  renderModelSwitch();
}
function renderModelSwitch(){
  const root=$('model-switch');if(!root)return;
  const payroll=operatingModel==='payroll',seg=element('div',undefined,'mode-toggle');seg.setAttribute('role','group');seg.setAttribute('aria-label','Business mode');
  const confirmBox=element('div',undefined,'confirm-box');confirmBox.hidden=true;
  for(const [m,label] of [['marketplace','Marketplace'],['payroll','Payroll']]){
    const b=element('button',label);b.setAttribute('aria-pressed',String(operatingModel===m));
    b.onclick=()=>{if(operatingModel===m)return;
      const changes=m==='payroll'?['Customers still book and pay in the app; their bookings go to your payroll Captains first.','Captains: only payroll Captains; they get planned jobs and app bookings, no job offers.','Day planner, payments due and alerts appear in the menu. You can also add customers yourself.','Refunds, wash problems and selfie checks stay available.']:['Customers: people who signed up in the app.','Captains: marketplace Captains; jobs are offered to nearby Captains.','Customers book and pay in the app.','The payroll planner is hidden. Planned payroll jobs stay as they are.'];
      const yes=element('button','Switch to '+label,'primary'),no=element('button','Cancel'),list=element('ul');for(const t of changes)list.append(element('li',t));
      confirmBox.replaceChildren(element('strong','Switch the whole business to '+label+'?'),list,yes,no);confirmBox.hidden=false;
      no.onclick=()=>{confirmBox.hidden=true;};
      yes.onclick=async()=>{yes.disabled=true;try{await call('setOperatingModel',{model:m});toast('Switched to '+label+'. Everything now shows '+label+' data.');payrollPortal?.hide();homePortal?.reset();applyModel(m);await loadAll();}catch(e){yes.disabled=false;message(e.message||'Not switched.',true);}};
    };seg.append(b);
  }
  const text=element('div');text.append(element('small','Business mode'),element('strong',payroll?'Payroll: app bookings go to salaried Captains; you can also plan jobs':'Marketplace: customers book in the app, nearby Captains take jobs'));
  root.replaceChildren(text,seg,confirmBox);root.className='model-card'+(payroll?' payroll':'');
}
async function loadAll(){
  const jobs=[homePortal?.load(),loadList(),customersPortal?.show(),loadDeletionRequests(),loadPricingPage()];
  // 15 Dec 2026 (Aman): customers book and pay in the app in both modes, so refunds, wash
  // problems and selfie checks show in Payroll mode too.
  if(operatingModel==='payroll')jobs.push(payrollPortal?.show());
  jobs.push(loadIdentityReviews(),loadWashReports(),loadRefundRequests());
  await Promise.allSettled(jobs);
}
onAuthStateChanged(auth,async user=>{
  generation++;selection++;emptyDetail();$('wash-reports-workspace').hidden=true;$('wash-reports').replaceChildren();$('email').textContent=user?.email??'';$('signin').hidden=!!user;if($('shell'))$('shell').hidden=!user;$('workspace').hidden=true;customersPortal?.hide();captainsPortal?.reset();homePortal?.reset();peoplePortal?.close();for(const k in menuCounts)delete menuCounts[k];if($('captain-drawer')){$('captain-drawer').hidden=true;$('captain-scrim').hidden=true;}if($('area-pricing'))$('area-pricing').replaceChildren();
  reportGeneration++;reportURLs.forEach(u=>URL.revokeObjectURL(u));reportURLs=[];$('refund-workspace').hidden=true;$('refund-requests').replaceChildren();$('pricing-workspace').hidden=true;$('pricing-editor').replaceChildren();refundGeneration++;pricingGeneration++;
  $('identity-workspace').hidden=true;$('identity-checks').replaceChildren();$('deletion-workspace').hidden=true;$('deletion-requests').replaceChildren();deletionGeneration++;
  payrollPortal?.hide();
  if(user){
    $('signin-note')?.remove();
    route();if($('model-switch'))$('model-switch').replaceChildren(spinner());
    // 14 Dec 2026 (Aman: login felt slow): start every section at once using the last known
    // business mode, then confirm the mode with the server and reload only if it changed.
    let cached=null;try{cached=localStorage.getItem('washkrew-admin-model');}catch{}
    const first=cached?(applyModel(cached),loadAll()):null;
    let model;try{model=(await call('getPayrollOverview')).model;}catch(e){
      // 15 Dec 2026: a Google account without admin access goes back to the sign-in card with a
      // clear message (it used to show the whole portal full of red errors and endless loaders).
      if(/review access|permission/i.test(e?.message??'')||e?.code==='functions/permission-denied'){const who=user.email;generation++;await signOut(auth);message('');$('signin-note')?.remove();const note=element('p',who+' is not an admin account. Sign in with your WashKrew admin Google account.','error');note.id='signin-note';$('google').before(note);return;}
      message(e.message||'The admin portal could not load.',true);return;}
    try{localStorage.setItem('washkrew-admin-model',model==='payroll'?'payroll':'marketplace');}catch{}
    if(first&&model===operatingModel){await first;return;}
    applyModel(model);await loadAll();
  }else message('');
});


$('deletion-status').onchange=()=>loadDeletionRequests();
$('deletion-refresh').onclick=()=>loadDeletionRequests();
$('deletion-more').onclick=()=>loadDeletionRequests(true);
async function loadDeletionRequests(append=false){
  const seq=++deletionGeneration,account=auth.currentUser?.uid;if(!account)return;
  if(!append){deletionCursor=null;$('deletion-workspace').hidden=false;$('deletion-requests').replaceChildren(spinner());}
  try{
    const data=await call('listDeletionRequests',{status:$('deletion-status').value,...(append&&deletionCursor?{cursor:deletionCursor}:{})});
    if(seq!==deletionGeneration||auth.currentUser?.uid!==account)return;unspin($('deletion-requests'));
    $('deletion-workspace').hidden=false;if($('deletion-status').value==='new'&&!append)badge('deletions',data.requests.length,!!data.nextCursor);deletionCursor=data.nextCursor;$('deletion-more').hidden=!deletionCursor;
    for(const r of data.requests){
      const box=section(r.reference),facts=element('div',undefined,'facts');
      facts.append(fact('Name',r.name),fact('Registered mobile',r.phone),fact('App',r.role),fact('Status',r.status),fact('Received',date(r.createdAt)),fact('Complete by',date(r.dueAt)));box.append(facts,element('p',r.email),element('p',r.reason));
      if(r.note)box.append(element('p','Last review: '+r.note));
      if(!['completed','declined'].includes(r.status)){
        const label=element('label','Review note'),note=element('textarea');note.maxLength=1000;label.append(note);box.append(label);
        const verified=check('I contacted the registered number and verified ownership. No SMS code was requested.');
        const permanent=check('I confirm permanent deletion of the requested app account(s).');
        if(['acknowledged','verified','processing'].includes(r.status))box.append(verified.row);
        if(['verified','processing'].includes(r.status))box.append(permanent.row);
        const actions=element('div',undefined,'actions'),status=element('p');status.setAttribute('role','status');
        const targets=r.status==='new'?['acknowledged','declined']:r.status==='acknowledged'?['verified','declined']:['verified','completed','declined'];
        for(const target of targets){const btn=element('button',target==='completed'?'Delete verified account(s)':target==='verified'?'Confirm ownership':target==='acknowledged'?'Acknowledge':'Decline');
          btn.onclick=async()=>{for(const b of actions.children)b.disabled=true;status.textContent='Saving…';try{await call('reviewDeletionRequest',{id:r.id,version:r.version,status:target,note:note.value,ownershipConfirmed:verified.input.checked,confirmDeletion:permanent.input.checked});await loadDeletionRequests();}catch(e){status.textContent=e.message;for(const b of actions.children)b.disabled=false;}};actions.append(btn);}
        box.append(actions,status);
      }
      $('deletion-requests').append(box);
    }
    if(!$('deletion-requests').children.length)$('deletion-requests').append(element('p','No deletion requests in this status.','muted'));
  }catch(e){if(seq===deletionGeneration&&auth.currentUser?.uid===account)message(e.message||'Deletion requests could not be loaded.',true);}
}

$('identity-refresh').onclick=()=>loadIdentityReviews();
async function loadIdentityReviews(){
  const account=auth.currentUser?.uid;if(!account)return;
  $('identity-workspace').hidden=false;$('identity-checks').replaceChildren(spinner());
  try{
    const data=await call('listIdentityReviews');if(auth.currentUser?.uid!==account)return;
    $('identity-workspace').hidden=false;$('identity-checks').replaceChildren();badge('selfies',data.checks.length);
    for(const item of data.checks){
      const box=section('Booking '+item.id),view=element('button','View current private selfie'),note=element('textarea'),label=element('label','Verification note');label.append(note);
      const confirmed=check('I verified this is the assigned Captain through a human identity check.');
      view.onclick=async()=>{view.disabled=true;try{const token=await auth.currentUser.getIdToken(),r=await fetch(base+'identityReviewPhoto?orderId='+encodeURIComponent(item.id),{headers:{Authorization:'Bearer '+token},cache:'no-store'});if(!r.ok)throw Error('Selfie unavailable. Refresh this review.');const url=URL.createObjectURL(await r.blob());if(auth.currentUser?.uid!==account){URL.revokeObjectURL(url);return;}photoURLs.push(url);const img=element('img');img.src=url;img.alt='Current job selfie';img.style.maxWidth='280px';box.append(img);}catch(e){message(e.message,true);}finally{view.disabled=false;}};
      box.append(element('p','Captain '+item.captainId+' · Review before '+date(item.expiresAt)),view,label,confirmed.row);
      for(const accept of [true,false]){const b=element('button',accept?'Accept verified selfie':'Request retake');b.onclick=async()=>{if(accept&&!confirmed.input.checked){message('Complete and confirm the human identity check first.',true);return;}b.disabled=true;try{await call('reviewCaptainIdentity',{orderId:item.id,accept,reason:note.value});await loadIdentityReviews();}catch(e){message(e.message,true);b.disabled=false;}};box.append(b);}
      $('identity-checks').append(box);
    }
    if(!data.checks.length)$('identity-checks').append(element('p','No current selfies awaiting human review.','muted'));
  }catch(e){if(auth.currentUser?.uid===account)message(e.message,true);}
}

let reportGeneration=0,reportURLs=[];
$('wash-reports-refresh').onclick=()=>loadWashReports();
async function loadWashReports(){
 const seq=++reportGeneration,account=auth.currentUser?.uid;if(!account)return;
 reportURLs.forEach(u=>URL.revokeObjectURL(u));reportURLs=[];$('wash-reports-workspace').hidden=false;$('wash-reports').replaceChildren(spinner());
 try{
  const data=await call('listWashReports');if(seq!==reportGeneration||auth.currentUser?.uid!==account)return;
  unspin($('wash-reports'));$('wash-reports-workspace').hidden=false;badge('reports',data.reports.length);
  for(const item of data.reports){
   const box=section(item.reference+' · '+item.kind+' · '+item.paymentMode),status=element('p');status.setAttribute('role','status');
   box.append(element('p',item.note||'No description added.'),element('p','Received '+date(item.createdAt)));
   const media=element('div',undefined,'facts'),view=element('button','Load private evidence');box.append(view,media);
   view.onclick=async()=>{
    view.disabled=true;media.replaceChildren();status.textContent='Loading evidence…';
    try{
     for(const name of item.media){
      const token=await auth.currentUser.getIdToken(),r=await fetch(base+'washReportPhoto?'+new URLSearchParams({orderId:item.id,name}),{headers:{Authorization:'Bearer '+token},cache:'no-store'});
      if(!r.ok)throw Error('Some evidence is unavailable. Refresh and investigate before deciding.');
      const blob=await r.blob();if(seq!==reportGeneration||auth.currentUser?.uid!==account)return;
      const url=URL.createObjectURL(blob);reportURLs.push(url);const label=element('figure'),m=element(name.endsWith('.m4a')?'audio':'img');
      m.src=url;if(name.endsWith('.m4a'))m.controls=true;else{m.alt=name;m.width=240;m.style.maxWidth='100%';}
      label.append(m,element('figcaption',name));media.append(label);
     }
     status.textContent=item.media.length?'Evidence loaded. Review every available angle.':'No media attached; investigate with the parties before deciding.';
    }catch(e){status.textContent=e.message;view.disabled=false;}
   };
   const label=element('label','Decision note (visible to both parties)'),note=element('textarea');note.maxLength=1000;label.append(note);box.append(label);
   const confirmed=check('I reviewed the report and available evidence and confirm this human decision.');box.append(confirmed.row);
   const actions=element('div',undefined,'actions');let saving=false;
   for(const [outcome,title] of [['upheld','Uphold report'],['rejected','Reject report'],['damagePriority','Escalate damage review']]){
    const button=element('button',title);button.onclick=async()=>{
     if(saving)return;
     if(!confirmed.input.checked||note.value.trim().length<5){status.textContent='Confirm your review and add a clear decision note.';return;}
     saving=true;for(const b of actions.querySelectorAll('button'))b.disabled=true;
     try{await call('reviewWashReport',{orderId:item.id,expectedVersion:item.version,outcome,note:note.value.trim(),evidenceReviewed:true});await loadWashReports();}
     catch(e){status.textContent=e.message;saving=false;for(const b of actions.querySelectorAll('button'))b.disabled=false;}
    };actions.append(button);
   }
   box.append(actions,status);$('wash-reports').append(box);
  }
  if(!data.reports.length)$('wash-reports').append(element('p','No wash reports awaiting review.','muted'));
 }catch(e){if(auth.currentUser?.uid===account)message(e.message,true);}
}

let refundGeneration=0,refundCursor=null,pricingGeneration=0;
const money=paise=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(paise/100);
$('refund-status').onchange=()=>loadRefundRequests();$('refund-refresh').onclick=()=>loadRefundRequests();$('refund-more').onclick=()=>loadRefundRequests(true);
async function loadRefundRequests(append=false){
 const seq=++refundGeneration,account=auth.currentUser?.uid;if(!account)return;
 if(!append){refundCursor=null;$('refund-workspace').hidden=false;$('refund-requests').replaceChildren(spinner());}
 try{
  const data=await call('listRefundRequests',{status:$('refund-status').value,...(append&&refundCursor?{cursor:refundCursor}:{})});
  if(seq!==refundGeneration||auth.currentUser?.uid!==account)return;unspin($('refund-requests'));
  $('refund-workspace').hidden=false;if($('refund-status').value==='pending'&&!append)badge('refunds',data.requests.length,!!data.nextCursor);refundCursor=data.nextCursor;$('refund-more').hidden=!refundCursor;
  for(const item of data.requests){
   const box=section((item.bookingRef??item.id)+' · '+item.paymentMode),facts=element('div',undefined,'facts');
   facts.append(fact('Paid booking value',money(item.paidValuePaise)),fact('Gateway fee',item.gatewayFeePaise==null?'Historical entitlement preserved':money(item.gatewayFeePaise)),fact('Eligible coupon',money(item.amountPaise)),fact('Status',item.status),fact('Reason',({customerCancellation:'Customer cancellation',serviceUnavailable:'Service unavailable',washProblemUpheld:'Upheld wash report'})[item.reason]??item.reason),fact('Received',date(item.createdAt)));box.append(facts);
   if(item.calculation==='savedHistoricalEntitlement')box.append(element('p','This amount preserves an earlier saved refund entitlement. It is not charged another gateway fee.','muted'));
   if(item.note)box.append(element('p',item.note));if(item.couponCode)box.append(element('p','Issued private coupon: '+item.couponCode));
   if(['pending','ineligible'].includes(item.status)){
    const label=element('label','Decision note (visible to the Customer)'),note=element('textarea');note.maxLength=1000;label.append(note);box.append(label);
    const confirmed=check('I reviewed this booking, payment and refund calculation and confirm this decision.');box.append(confirmed.row);
    const actions=element('div',undefined,'actions'),status=element('p');status.setAttribute('role','status');let saving=false;
    for(const [decision,title] of [['issue','Issue single-use coupon'],['decline','Decline request']]){
     const button=element('button',title,decision==='issue'?'approve':undefined);button.disabled=decision==='issue'&&item.amountPaise<=0;
     button.onclick=async()=>{
      if(saving)return;if(!confirmed.input.checked||note.value.trim().length<5){status.textContent='Confirm your review and add a clear decision note.';return;}
      saving=true;for(const b of actions.querySelectorAll('button'))b.disabled=true;
      try{await call('reviewRefundRequest',{requestId:item.id,expectedVersion:item.version,decision,note:note.value.trim(),confirm:true});await loadRefundRequests();}
      catch(e){status.textContent=e.message;saving=false;for(const b of actions.querySelectorAll('button'))b.disabled=b.textContent==='Issue single-use coupon'&&item.amountPaise<=0;}
     };actions.append(button);
    }box.append(actions,status);
   }
   $('refund-requests').append(box);
  }
  if(!append&&!data.requests.length)$('refund-requests').append(element('p','No refund requests in this status.','muted'));
 }catch(e){if(auth.currentUser?.uid===account)message(e.message,true);}
}
$('pricing-refresh').onclick=()=>loadPricingPage();
// 13 Dec 2026 (Aman): Pricing follows the master switch. Marketplace: base price per wash plus
// prices by area. Payroll: default monthly package plus prices by area.
async function loadPricingPage(){
 const payroll=operatingModel==='payroll';
 $('pricing-eyebrow').textContent=payroll?'Payroll':'Marketplace';
 $('pricing-sub').textContent=payroll?'Monthly package prices for payroll customers, by state, city or locality.':'Wash prices in the Customer app, by state, city or locality. Existing bookings keep their price.';
 $('pricing-workspace').hidden=payroll;
 await Promise.allSettled([payroll?null:loadVehiclePricing(),areaPricing?.load()]);
}
async function loadVehiclePricing(){
 const seq=++pricingGeneration,account=auth.currentUser?.uid;if(!account)return;
 $('pricing-workspace').hidden=false;$('pricing-editor').replaceChildren(spinner());
 try{
  const data=await call('getVehiclePricing');if(seq!==pricingGeneration||auth.currentUser?.uid!==account)return;
  $('pricing-workspace').hidden=false;const box=$('pricing-editor');box.replaceChildren();
  box.append(element('p','WashKrew commission: '+(data.platformFeeBps/100)+'% of wash value, in addition to actual gateway fees.','muted'));
  const inputs=[];
  for(const v of data.vehicleTypes){
   const label=element('label',v.name+' (₹)'),input=element('input');input.type='text';input.inputMode='decimal';input.value=(v.pricePaise/100).toFixed(2);input.setAttribute('aria-label',v.name+' price in rupees');label.append(input);box.append(label);inputs.push({kind:v.kind,input});
  }
  const save=element('button','Save prices','primary'),status=element('p');status.setAttribute('role','status');let saving=false;
  save.onclick=async()=>{
   if(saving)return;
   const prices=inputs.map(({kind,input})=>({kind,pricePaise:/^\d{1,5}(\.\d{1,2})?$/.test(input.value.trim())?Math.round(Number(input.value)*100):null}));
   if(prices.some(v=>!Number.isInteger(v.pricePaise)||v.pricePaise<100||v.pricePaise>1000000)){status.textContent='Enter prices from ₹1 to ₹10,000.';return;}
   saving=true;save.disabled=true;
   try{await call('updateVehiclePricing',{expectedVersion:data.version,prices});await loadVehiclePricing();areaPricing?.load();message('Vehicle prices saved. Existing bookings keep their agreed prices.');}
   catch(e){status.textContent=e.message;saving=false;save.disabled=false;}
  };box.append(save,status);
 }catch(e){if(auth.currentUser?.uid===account)message(e.message,true);}
}

// 15 Dec 2026 (Aman): an admin tab left open keeps running old code after an update, which looks
// like "the portal does not sync". Every 2 minutes, check whether a new version was published and
// offer a one-click reload.
if(!config.emulator){
  const versionOf=async()=>{const r=await fetch(new URL('admin.mjs',location.href.split('#')[0]),{method:'HEAD',cache:'no-store'});return r.headers.get('etag')||r.headers.get('last-modified')||'';};
  let first=null;versionOf().then(v=>{first=v;}).catch(()=>{});
  setInterval(async()=>{
    if(!first||document.getElementById('new-version'))return;
    try{const now=await versionOf();if(now&&now!==first){const bar=element('div',undefined,'update-bar');bar.id='new-version';bar.setAttribute('role','status');
      const b=element('button','Reload now','primary');b.onclick=()=>location.reload();bar.append(element('span','A new version of the admin portal is ready.'),b);document.body.append(bar);}}catch{}
  },120000);
}
