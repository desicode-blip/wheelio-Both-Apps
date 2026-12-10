import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewRequirements} from '../../apps/admin/public/review-form.mjs';
const app={status:'underReview',paymentMode:'live',paymentModeConfigured:'live',photos:[{kind:'aadhaar',available:true},{kind:'selfie',available:true}],training:{required:false},societies:[{id:'society'}],requestedSocietyIds:['society']};
const ready={note:'Reviewed the submitted evidence.',identityReviewed:true,payoutReviewed:true,societyIds:['society'],issues:[]};
test('10 Dec 2026: approving needs no note or tick-boxes, only a society when societies apply',()=>{
 const missing=reviewRequirements('approve',app,{...ready,note:'',identityReviewed:false,payoutReviewed:false,societyIds:[]});
 assert.equal(missing.length,1);assert.ok(missing[0].includes('society'));
 assert.deepEqual(reviewRequirements('approve',app,{...ready,note:''}),[]);
 assert.deepEqual(reviewRequirements('approve',{...app,coveragePolicy:'captainAreaV1'},{...ready,note:'',societyIds:[]}),[]);
});
test('corrections use their own requirements without requiring approval acknowledgments',()=>{
 assert.deepEqual(reviewRequirements('requestChanges',app,{...ready,identityReviewed:false,payoutReviewed:false,societyIds:[],issues:['selfie']}),[]);
 assert.ok(reviewRequirements('requestChanges',app,ready).some(s=>s.includes('fixing')));
});
test('missing uploads, mode mismatch, invalid societies and required training remain blocked',()=>{
 for(const patch of [{photos:[]},{paymentMode:'test'},{requestedSocietyIds:[]},{training:{required:true,completed:false,quizPassed:false}},{status:'approved'}])assert.ok(reviewRequirements('approve',{...app,...patch},ready).length);
});
