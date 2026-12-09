import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('post-deploy gateway setup reaches vehicle identification and keeps event handlers private',async()=>{
 const source=await readFile(new URL('./operations.cjs',import.meta.url),'utf8');
 const configured=[];
 const context={
  require(name){
   if(name==='firebase-tools/lib/auth.js')return {getAllAccounts:()=>[{user:{email:'ajay@trustkeyper.com'},tokens:{expires_at:Date.now()+120000,access_token:'fixture'}}]};
   if(['node:fs','node:child_process','node:path'].includes(name))return {};
   throw Error('Unexpected dependency: '+name);
  },
  process:{argv:['node','operations.cjs','configure-api-access'],env:{}},
  AbortSignal,Date,console:{log(){},error(message){throw Error(message);}},
  async fetch(url,options){
   assert.equal(options.headers.Authorization,'Bearer fixture');
   const name=url.split('/').at(-1);
   if(url.startsWith('https://cloudfunctions.googleapis.com/'))return {ok:true,json:async()=>({serviceConfig:{service:'projects/wheelio-apps/locations/asia-south1/services/'+name}})};
   assert.ok(url.startsWith('https://run.googleapis.com/v2/projects/wheelio-apps/locations/asia-south1/services/'));
   assert.equal(options.method,undefined,'Already enabled gateways need no mutation');
   configured.push(name);
   return {ok:true,json:async()=>({invokerIamDisabled:true})};
  },
 };
 await vm.runInNewContext(source,context);
 assert.ok(configured.includes('identifyVehicle'),'New callable must be reachable after the normal gateway step');
 for(const name of ['createBooking','setCaptainOnline','claimJob','setOperatingModel','getPayrollDay','payrollPhotoLink','markPayrollAlertRead'])assert.ok(configured.includes(name));
 for(const name of ['captainCoverageChanged','dispatchPaidBooking','notifyJobOffer','sendInboxPush','maintainBookings','maintainDataRetention','refundCancelledBooking'])assert.ok(!configured.includes(name),name+' must retain IAM authentication');
 assert.equal(configured.length,new Set(configured).size);
});
