// 13 Dec 2026 (Aman): the Captains page is one searchable table (name, phone or Captain ID,
// locality, status and employment filters, today's jobs, Manage). The portal filters on the
// page, so this returns every Captain in one read (capped) with today's job counts.
import {requireCaptainReviewer} from './captain-review.mjs';

const millis=v=>v?.toMillis?.()??null;
export const captainCode=(id,c)=>c?.captainCode??('CA-'+id.replace(/[^A-Za-z0-9]/g,'').slice(0,6).toUpperCase());
export function directoryStatus(c){
  if(c.deactivated===true)return 'deactivated';
  if(c.pausedAt)return 'paused';
  // 15 Dec 2026: added from the admin portal, has not signed in to the Captain app yet.
  if(c.pendingSignIn===true)return 'invited';
  if(c.approved===true)return c.online===true?'online':'active';
  return c.kycStatus??'notSubmitted';
}

export async function listCaptainDirectory(s,auth){
  await requireCaptainReviewer(s,auth);
  const today=new Date(s.now()+19800000).toISOString().slice(0,10);
  const [rows,jobs,cfg]=await Promise.all([
    s.db.collection('captains').limit(1000).get(),
    s.db.collection('orders').where('day','==',today).limit(2000).get(),
    s.config(),
  ]);
  const count=new Map();
  for(const d of jobs.docs){
    const o=d.data();if(!o.captainId||['cancelled','pendingPayment','expired'].includes(o.status))continue;
    const n=count.get(o.captainId)??{total:0,done:0};n.total++;if(['completed','photosReady'].includes(o.status)||o.completedAt)n.done++;count.set(o.captainId,n);
  }
  const societies=new Map((cfg.societies??[]).map(x=>[x.id,x]));
  const captains=rows.docs.filter(d=>!d.data().deletionStatus).map(d=>{
    const c=d.data(),ids=c.societyIds?.length?c.societyIds:(c.requestedSocietyIds??[]);
    const places=ids.map(id=>societies.get(id)).filter(Boolean);
    const localities=[...new Set([c.serviceArea?.label,...places.map(p=>p.area),...places.map(p=>p.name)].filter(Boolean))];
    return {id:d.id,code:captainCode(d.id,c),name:c.name??'',phone:c.phone??'',status:directoryStatus(c),kycStatus:c.kycStatus??'notSubmitted',
      employment:c.employment??'marketplace',online:c.online===true,approved:c.approved===true,pendingSignIn:c.pendingSignIn===true,
      area:c.serviceArea?.label??places.map(p=>p.name).join(', '),localities,radiusKm:c.serviceArea?.radiusKm??null,
      today:count.get(d.id)??{total:0,done:0},submittedAt:millis(c.submittedAt),updatedAt:millis(c.updatedAt)};
  }).sort((a,b)=>(a.name||'~').localeCompare(b.name||'~'));
  return {today,paymentMode:cfg.paymentMode??'test',captains,capped:rows.size>=1000};
}
