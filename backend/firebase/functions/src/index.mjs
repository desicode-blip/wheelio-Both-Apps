import {maintainRetention} from './retention.mjs';
import {requestDeletion} from './deletion-requests.mjs';
import {areaPolicy,signal,CaptainAreaError} from './captain-area.mjs';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getAuth } from 'firebase-admin/auth';
import { createHash, randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { orderNotices, pushDelivery } from './notifications.mjs';
import { getStorage } from 'firebase-admin/storage';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { setGlobalOptions } from 'firebase-functions/v2';
import { defineSecret } from 'firebase-functions/params';
import { logger } from 'firebase-functions';
import { RazorpayPayments, signatureMatches } from './payments.mjs';
import { WashKrewService, ServiceError } from './service.mjs';
import { GoogleRoutes } from './maps.mjs';
import {GooglePlaces,PlaceSearchError} from './place-search.mjs';
import { TrainingError } from './training.mjs';
import {PrivatePhotoChecks,PhotoCheckError} from './photo-checks.mjs';
import {removedAppAccess} from './account-access.mjs';
import {readObjectMetadata} from './storage-evidence.mjs';
import {CaptainReviewError} from './captain-review.mjs';
import {callableRuntime} from './runtime-policy.mjs';
import {pushResultSummary} from './push-results.mjs';
import {WalletTopupError} from './wallet-topup.mjs';
import {AiPhotoConsentError} from './ai-photo-consent.mjs';
import {CouponError} from './coupon-ledger.mjs';
import {VertexVehicleAi,VehicleCareError} from './vehicle-care.mjs';
import {MonthlyPlanError} from './monthly-plan.mjs';
import {PayrollError,daysAround} from './payroll.mjs';
import {GoogleAuth} from 'google-auth-library';

initializeApp();
// These controllers mostly wait for Firestore, Storage and Razorpay. Fractional
// CPU keeps the web rollout within the new project's regional CPU quota.
setGlobalOptions({ region: 'asia-south1', maxInstances: 5, minInstances: 0, memory: '256MiB', cpu: 'gcf_gen1', concurrency: 1, timeoutSeconds: 60 });
const keyId = defineSecret('RAZORPAY_KEY_ID'), keySecret = defineSecret('RAZORPAY_KEY_SECRET'), webhookSecret = defineSecret('RAZORPAY_WEBHOOK_SECRET');
const testKeyId=defineSecret('RAZORPAY_TEST_KEY_ID'),testKeySecret=defineSecret('RAZORPAY_TEST_KEY_SECRET');
const liveWebhookSecret=defineSecret('RAZORPAY_LIVE_WEBHOOK_SECRET');
const washkrewLiveKeyId=defineSecret('WASHKREW_RAZORPAY_LIVE_KEY_ID'),washkrewLiveKeySecret=defineSecret('WASHKREW_RAZORPAY_LIVE_KEY_SECRET'),washkrewWebhookSecret=defineSecret('WASHKREW_RAZORPAY_LIVE_WEBHOOK_SECRET');
const paymentSecrets=[keyId,keySecret,testKeyId,testKeySecret,washkrewLiveKeyId,washkrewLiveKeySecret];
const db = getFirestore();
const mapsKey = defineSecret('GOOGLE_MAPS_SERVER_KEY');
function service(withPayment = false, withMaps = false) {
  const current=withPayment?new RazorpayPayments({keyId:keyId.value(),keySecret:keySecret.value()}):null;
  const test=withPayment?new RazorpayPayments({keyId:testKeyId.value(),keySecret:testKeySecret.value()}):null;
  const washkrew=withPayment?new RazorpayPayments({keyId:washkrewLiveKeyId.value(),keySecret:washkrewLiveKeySecret.value()}):null;
  return new WashKrewService({ db, payments:current, paymentProviders:withPayment?{test,live:current,'washkrew:live':washkrew}:undefined,
    evidence: {
      async exists(path) { const [exists] = await getStorage().bucket().file(path).exists(); return exists; },
      metadata: path => readObjectMetadata(getStorage().bucket().file(path)),
      async read(path,generation){const [bytes]=await getStorage().bucket().file(path,{generation}).download();return bytes;},
      async deletePrefix(prefix) { await getStorage().bucket().deleteFiles({prefix}); },
      // OP-PAYROLL: a read-only link to one wash photo for the customer's WhatsApp message.
      // A signed link needs Service Account Token Creator on the Functions account (not granted
      // yet, so "Open WhatsApp" failed, 15 Dec 2026) and lasts at most 7 days. Otherwise the photo
      // gets a Firebase download token: a long random link to that one photo only.
      async signedUrl(path,expires){
        const file=getStorage().bucket().file(path);
        try{const [url]=await file.getSignedUrl({version:'v4',action:'read',expires:Math.min(expires,Date.now()+7*86400000-60000)});return url;}
        catch(e){console.warn('signed photo link unavailable, using a download token',e?.message);}
        const [meta]=await file.getMetadata();
        let token=String(meta?.metadata?.firebaseStorageDownloadTokens??'').split(',').filter(Boolean)[0];
        if(!token){token=randomUUID();await file.setMetadata({metadata:{firebaseStorageDownloadTokens:token}});}
        return `https://firebasestorage.googleapis.com/v0/b/${file.bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
      },
    },
    accounts:{deleteUser:uid=>getAuth().deleteUser(uid),findByPhone:phone=>getAuth().getUserByPhoneNumber(phone),createByPhone:phoneNumber=>getAuth().createUser({phoneNumber})},
    maps:withMaps?new GoogleRoutes(mapsKey.value()):undefined,
    places:withMaps?new GooglePlaces(mapsKey.value()):undefined,
    photoChecks:new PrivatePhotoChecks(db),
    vehicleAi:new VertexVehicleAi(db,new GoogleAuth()),
  });
}
const cors = ['https://wheelio-apps.web.app', 'https://wheelio-apps.firebaseapp.com', /^http:\/\/(localhost|127\.0\.0\.1):\d+$/];
function callable(method, payment = false, maps = false) {
  // Domain-restricted sharing forbids allUsers IAM bindings. The owner-only
  // configure-api-access operation enables the HTTP gateway after deployment;
  // Firebase ID tokens and service authorization below remain mandatory.
  return onCall({ cors, invoker: 'private', ...callableRuntime(method), secrets:[...(payment?paymentSecrets:[]),...(maps?[mapsKey]:[])] }, async request => {
    try {
      if(request.auth?.uid&&removedAppAccess((await db.doc(`users/${request.auth.uid}`).get()).data(),method,request.data??{}))throw new ServiceError('permission-denied','This app account has been removed or is being deleted. Log in with a fresh SMS code to register again.');
      return await service(payment,maps)[method](request.auth, request.data ?? {},{clientKey:request.rawRequest.ip??'unknown'});
    }
    catch (error) {
      if (error instanceof PayrollError || error instanceof CouponError || error instanceof AiPhotoConsentError || error instanceof WalletTopupError || error instanceof CaptainAreaError || error instanceof ServiceError || error instanceof TrainingError || error instanceof PhotoCheckError || error instanceof CaptainReviewError || error instanceof PlaceSearchError || error instanceof VehicleCareError || error instanceof MonthlyPlanError) throw new HttpsError(error.code, error.message);
      logger.error('WashKrew operation failed', { operation: method, code: error.code ?? 'internal' });
      throw new HttpsError('internal', 'This action could not be completed. Please try again.');
    }
  });
}
export const registerAccount = callable('register');
export const getAvailability = callable('availability');
export const checkServiceAddress = callable('checkAddress');
export const createBooking = callable('createBooking', true);
export const createCheckout = callable('checkout', true);
export const verifyPayment = callable('verifyPayment', true);
export const checkPayment = callable('checkPayment', true);
export const abandonCheckout = callable('abandonCheckout', true);
export const getWallet = callable('getWallet');
export const prepareMyCoupons = callable('prepareMyCoupons');
export const previewRefundCoupon = callable('previewCoupon');
export const getVehiclePricing = callable('getVehiclePricing');
export const updateVehiclePricing = callable('updateVehiclePricing');
export const getAreaPricing = callable('getAreaPricing');
export const saveAreaPricing = callable('saveAreaPricing');
export const listCaptainDirectory = callable('listCaptainDirectory');
// 7 Dec 2026 (OP-PAYROLL): payroll Captain mode, admin portal and Captain app.
export const setOperatingModel = callable('setOperatingModel');
export const getPayrollOverview = callable('getPayrollOverview');
export const savePayrollSettings = callable('savePayrollSettings');
export const setCaptainEmployment = callable('setCaptainEmployment');
export const savePayrollCustomer = callable('savePayrollCustomer');
export const listPayrollCustomers = callable('listPayrollCustomers');
export const listAdminCustomers = callable('listAdminCustomers');
export const smartPlanPayrollDay = callable('smartPlanPayrollDay');
export const setCaptainAccess = callable('setCaptainAccess');
export const getAdminCustomer = callable('getAdminCustomer');
// 14 Dec 2026 (Aman): admin Home page, Add customer and Add Captain.
export const getAdminHome = callable('getAdminHome');
export const createAdminCustomer = callable('createAdminCustomer');
export const createAdminCaptain = callable('createAdminCaptain');
export const listPayrollBills = callable('listPayrollBills');
export const recordPayrollPayment = callable('recordPayrollPayment');
export const markPayrollReminder = callable('markPayrollReminder');
export const getPayrollDay = callable('getPayrollDay');
export const getCaptainMonth = callable('getCaptainMonth');
export const assignPayrollJob = callable('assignPayrollJob');
export const setPayrollLeave = callable('setPayrollLeave');
export const payrollCantDo = callable('payrollCantDo');
export const payrollPhotoLink = callable('payrollPhotoLink');
export const listPayrollAlerts = callable('listPayrollAlerts');
export const markPayrollAlertRead = callable('markPayrollAlertRead');
export const listRefundRequests = callable('listRefundRequests');
export const reviewRefundRequest = callable('reviewRefundRequest', true);
export const listIdentityReviews = callable('listIdentityReviews');
export const listWashReports = callable('listWashReports');
export const reviewWashReport = callable('reviewWashReport');
export const reviewCaptainIdentity = callable('reviewCaptainIdentity');
export const listDeletionRequests = callable('listDeletionRequests');
export const reviewDeletionRequest = callable('reviewDeletionRequest');
export const accountDeletionRequest = onRequest({invoker:'private',cors:false},async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(req.method!=='POST'){res.status(405).send('POST required');return;}
  const origin=req.get('origin');
  if(origin&&!['https://washkrew.com','https://www.washkrew.com','https://washkrew.web.app'].includes(origin)){res.status(403).send('Use the WashKrew website.');return;}
  if(!req.is('application/json')||(req.rawBody?.length??0)>8192||!req.body||Array.isArray(req.body)||typeof req.body!=='object'){res.status(400).send('Invalid request.');return;}
  try{res.json(await requestDeletion(service(),req.body??{},req.ip??'unknown'));}
  catch(e){res.status(e.code==='resource-exhausted'?429:e.code==='invalid-argument'?400:503).json({error:e.code==='invalid-argument'||e.code==='resource-exhausted'?e.message:'Request unavailable. Email info@washkrew.com.'});}
});
export const createWalletTopup = callable('createWalletTopup', true);
export const verifyWalletTopup = callable('verifyWalletTopup', true);
export const checkWalletTopup = callable('checkWalletTopup', true);
export const setCaptainOnline = callable('captainOnline');
export const saveCaptainServiceArea = callable('saveCaptainArea');
export const setCaptainPreferences = callable('captainPreferences');
export const setCaptainPosition = callable('captainPosition');
export const matchServiceLocation = callable('serviceLocation');
export const searchPlaceSuggestions = callable('searchPlaces',false,true);
export const selectPlaceSuggestion = callable('selectPlace',false,true);
export const submitCaptainApplication = callable('submitCaptainApplication');
export const startCaptainTraining = callable('startTraining');
export const recordTrainingProgress = callable('trainingHeartbeat');
export const submitTrainingQuiz = callable('submitQuiz');
export const beginCaptainIdentity = callable('beginIdentity');
export const verifyCaptainIdentity = callable('verifyIdentity');
export const checkWashPhotos = callable('checkWashPhotos');
export const identifyVehicle = callable('identifyVehicle');
export const setBookingPhotoAi = callable('setBookingPhotoAi');
export const saveCaptainPayout = callable('captainPayout');
export const claimJob = callable('claim');
export const rejectJob = callable('reject');
export const updateWashProgress = callable('progress');
export const recordWashEvidence = callable('evidenceUploaded');
export const recordCustomerPhoto = callable('customerPhoto');
export const recordCustomerMedia = callable('customerMedia');
export const updateCaptainLocation = callable('location', false, true);
export const approveWash = callable('approve');
export const rateWash = callable('rate');
export const cancelBooking = callable('cancel');
export const getCancellationQuote = callable('getCancellationQuote');
export const reportWashProblem = callable('reportProblem');
export const recordCaptainDisputeResponse = callable('captainDisputeResponse');
export const createSupportRequest = callable('supportRequest');
export const registerPushToken = callable('registerPushToken');
export const setPushPreference = callable('setPushPreference');
export const removePushToken = callable('removePushToken');
export const readNotification = callable('readNotification');
export const saveNotificationPreferences = callable('notificationPreferences');
export const updateVehicleHelp = callable('vehicleHelp');
export const saveProfilePhoto = callable('profilePhoto');
export const saveCustomerPlace = callable('savePlace');
export const syncVerifiedPhone = callable('syncVerifiedPhone');
export const deleteOwnAccount = callable('deleteAccount');
export const createBookingDocument = callable('createDocument');
export const listCaptainApplications = callable('listCaptainApplications');
export const getCaptainApplication = callable('getCaptainApplication');
export const reviewCaptainApplication = callable('reviewCaptainApplication');
export const captainApplicationPhoto = onRequest({invoker:'private',cors,timeoutSeconds:60},async(request,response)=>{
  response.set('Cache-Control','private, no-store');response.set('X-Content-Type-Options','nosniff');response.set('Referrer-Policy','no-referrer');
  if(request.method!=='GET'){response.status(405).send('GET required');return;}
  try{
    const token=request.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];
    if(!token){response.status(401).send('Sign in with your approved Google account.');return;}
    let decoded;
    try{decoded=await getAuth().verifyIdToken(token);}catch{response.status(401).send('Sign in again.');return;}
    const backend=service(),photo=await backend.captainReviewEvidence({uid:decoded.uid,token:decoded},request.query);
    const bytes=await backend.evidence.read(photo.path,photo.generation);
    response.set('Content-Type',photo.contentType);response.status(200).send(bytes);
  }catch(error){
    if(error instanceof CaptainReviewError){response.status(error.code==='not-found'?404:error.code==='invalid-argument'?400:error.code==='unauthenticated'?401:403).send(error.message);return;}
    logger.error('Captain review photo unavailable',{code:error.code??'internal'});response.status(503).send('The private photo could not be loaded. Try again.');
  }
});
export const washReportPhoto = onRequest({invoker:'private',cors,timeoutSeconds:60},async(request,response)=>{
  response.set('Cache-Control','private, no-store');response.set('X-Content-Type-Options','nosniff');response.set('Referrer-Policy','no-referrer');
  if(request.method!=='GET'){response.status(405).send('GET required');return;}
  try{
    const token=request.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];
    if(!token){response.status(401).send('Sign in again.');return;}
    let decoded;try{decoded=await getAuth().verifyIdToken(token);}catch{response.status(401).send('Sign in again.');return;}
    const backend=service(),photo=await backend.washReportEvidence({uid:decoded.uid,token:decoded},request.query);
    response.set('Content-Type',photo.contentType);response.status(200).send(await backend.evidence.read(photo.path,photo.generation));
  }catch(error){
    if(error instanceof CaptainReviewError){response.status(error.code==='not-found'?404:error.code==='invalid-argument'?400:error.code==='unauthenticated'?401:403).send(error.message);return;}
    logger.error('Wash report evidence unavailable',{code:error.code??'internal'});response.status(503).send('Evidence could not be loaded. Refresh and try again.');
  }
});
export const identityReviewPhoto = onRequest({invoker:'private',cors,timeoutSeconds:60},async(request,response)=>{
  response.set('Cache-Control','private, no-store');response.set('X-Content-Type-Options','nosniff');response.set('Referrer-Policy','no-referrer');
  if(request.method!=='GET'){response.status(405).send('GET required');return;}
  try{
    const token=request.get('Authorization')?.match(/^Bearer (.+)$/)?.[1];
    if(!token){response.status(401).send('Sign in with your approved Google account.');return;}
    let decoded;
    try{decoded=await getAuth().verifyIdToken(token);}catch{response.status(401).send('Sign in again.');return;}
    const backend=service(),photo=await backend.identityReviewEvidence({uid:decoded.uid,token:decoded},request.query);
    const bytes=await backend.evidence.read(photo.path,photo.generation);
    response.set('Content-Type',photo.contentType);response.status(200).send(bytes);
  }catch(error){
    if(error instanceof CaptainReviewError){response.status(error.code==='not-found'?404:error.code==='invalid-argument'?400:error.code==='unauthenticated'?401:403).send(error.message);return;}
    logger.error('Captain review photo unavailable',{code:error.code??'internal'});response.status(503).send('The private photo could not be loaded. Try again.');
  }
});
export const downloadBookingDocument = onRequest({invoker:'private',cors:false,timeoutSeconds:120},async(request,response)=>{
  response.set('Cache-Control','private, no-store');response.set('X-Content-Type-Options','nosniff');response.set('Referrer-Policy','no-referrer');
  if(request.method!=='GET'){response.status(405).send('GET required');return;}
  try{
    const {download,order}=await service().consumeDocument(request.query.token);
    // Document codecs are unnecessary on the availability/booking cold path.
    const {receiptPdf,evidenceFiles}=await import('./documents.mjs');
    const safeRef=String(order.ref??download.orderId).replace(/[^A-Za-z0-9_-]/g,'');
    if(download.kind==='receipt'){
      response.set('Content-Type','application/pdf');response.set('Content-Disposition',`attachment; filename="WashKrew-${safeRef}-receipt.pdf"`);response.send(await receiptPdf(order));return;
    }
    const files=evidenceFiles(download.orderId,order),bucket=getStorage().bucket();
    for(const f of files)if(!(await bucket.file(f.path).exists())[0])throw new ServiceError('failed-precondition','An evidence image is not available. Contact support.');
    const [events,tracking]=await Promise.all([db.collection(`orders/${download.orderId}/events`).orderBy('createdAt').get(),db.doc(`orders/${download.orderId}/tracking/current`).get()]);
    const {ZipFile}=await import('yazl');
    const zip=new ZipFile();
    zip.on('error',()=>response.destroy());response.on('close',()=>{if(!response.writableFinished)zip.outputStream.destroy();});
    zip.addBuffer(Buffer.from(JSON.stringify({booking:order,events:events.docs.map(d=>d.data()),foregroundLocation:tracking.data()??null,callLogAvailable:false},null,2)),'booking-record.json');
    zip.addBuffer(await receiptPdf(order),'receipt.pdf');
    for(const f of files)zip.addReadStreamLazy(f.name,{compress:false},cb=>cb(null,bucket.file(f.path).createReadStream()));
    response.set('Content-Type','application/zip');response.set('Content-Disposition',`attachment; filename="WashKrew-${safeRef}-evidence.zip"`);
    await new Promise((resolve,reject)=>{response.once('finish',resolve);response.once('error',reject);response.once('close',resolve);zip.outputStream.once('error',reject);zip.outputStream.pipe(response);zip.end();});
  }catch(error){if(response.headersSent){response.destroy();return;}response.status(error instanceof ServiceError?403:500).send(error instanceof ServiceError?error.message:'Download unavailable. Open the booking and try again.');}
});

function paymentWebhook(mode, signatureSecret,merchant='trustkeyper') {
  return onRequest({ secrets: [...paymentSecrets, signatureSecret], invoker: 'private', cors: false }, async (request, response) => {
    if (request.method !== 'POST') { response.status(405).send('POST required'); return; }
    if (!signatureMatches(request.rawBody, request.get('x-razorpay-signature'), signatureSecret.value())) { response.status(401).send('Invalid signature'); return; }
    const event = request.body;
    try {
      if (event.event === 'payment.captured' || event.event === 'order.paid') {
        const paymentId = event.payload?.payment?.entity?.id;
        if (!paymentId) { response.status(400).send('Missing payment'); return; }
        // A callback alone cannot prove capture. The service fetches the payment
        // with the matching mode's keys and verifies the server-owned booking.
        await service(true).captureWebhookPayment(paymentId, mode, event.payload?.payment?.entity?.order_id ?? null,merchant);
      } else if (event.event === 'payment.failed') {
        // 3 Dec (Aman): iOS can't switch back from GPay/CRED/PhonePe by itself; this push
        // lands on top of the UPI app and its tap brings the customer back to retry.
        await service(true).paymentFailedNotice(event.payload?.payment?.entity, mode);
      } else if (event.event === 'refund.processed') {
        const refund = event.payload?.refund?.entity;
        if (!refund?.id) { response.status(400).send('Missing refund'); return; }
        await service(true).refundWebhook(refund, mode,merchant);
      }
      response.status(200).send('OK');
    } catch (error) { logger.error('Payment webhook failed', { code: error.code ?? 'internal', event: event.event }); response.status(500).send('Retry later'); }
  });
}
export const razorpayWebhook=paymentWebhook('test',webhookSecret);
export const razorpayLiveWebhook=paymentWebhook('live',liveWebhookSecret);
export const washkrewRazorpayLiveWebhook=paymentWebhook('live',washkrewWebhookSecret,'washkrew');

export const captainCoverageChanged = onDocumentUpdated('captains/{captainId}',async event=>{
  const before=event.data.before.data(),after=event.data.after.data();
  const keys=['approved','serviceArea','workingSlots','workingDays','workingWindows','online','workStatus','jobLimit','paymentMode'];
  if(keys.every(k=>JSON.stringify(before[k]??null)===JSON.stringify(after[k]??null)))return;
  const backend=service(),cfg=await backend.config();if(!areaPolicy(cfg))return;
  await db.runTransaction(async tx=>signal(tx,backend));
  await backend.refreshCaptainOffers(event.params.captainId);
});
export const dispatchPaidBooking = onDocumentUpdated('orders/{orderId}', async event => {
  const before=event.data.before.data(),after=event.data.after.data();
  if(after.coveragePolicy==='captainAreaV1'&&['capacityReserved','capacityCaptainId','status','startHour'].some(k=>before[k]!==after[k]))await db.runTransaction(async tx=>signal(tx,service()));
  if (event.data.after.data().status === 'searching') await service().dispatch(event.params.orderId);
});
export const refundCancelledBooking = onDocumentCreated({ document: 'refunds/{orderId}', secrets: paymentSecrets, retry: true },
  event => service(true).processRefund(event.params.orderId));

export const maintainDataRetention = onSchedule({schedule:'every 60 minutes',timeoutSeconds:540},()=>maintainRetention(service()));
export const maintainBookings = onSchedule({ schedule: 'every 5 minutes', timeoutSeconds:300, secrets: paymentSecrets }, async () => {
  const backend = service(true), now = Date.now();
  // A previously requested deletion must not stay stuck after a transient
  // Storage/provider failure. Only server-owned pending markers authorize this.
  try{await backend.resumePendingDeletions();}
  catch(error){logger.error('Account cleanup needs a retry',{code:error.code??'cleanup'});}
  try{await backend.cleanupIdentityChecks();}
  catch(error){logger.error('Private identity cleanup needs a retry',{code:error.code??'storage'});}
  const due=await db.collection('orders').where('nextPaymentCheckAt','<=',new Date(now)).orderBy('nextPaymentCheckAt').limit(20).get();
  for(const doc of due.docs) {
    try { await backend.reconcilePayment(doc.id); }
    catch(error) { logger.error('Scheduled payment reconciliation failed',{bookingId:doc.id,code:error.code??'provider'}); }
  }
  // 13 Nov (monthly plans): paid plan visits start looking for a Captain about a day ahead.
  const scheduled = await db.collection('orders').where('status', '==', 'scheduled').where('day', 'in', daysAround(now, 6, 2)).limit(200).get();
  for (const doc of scheduled.docs) {
    try { await backend.activatePlanVisit(doc.id); }
    catch (error) { logger.error('Plan visit activation failed', { bookingId: doc.id, code: error.code ?? 'internal' }); }
  }
  const searching = await db.collection('orders').where('status', '==', 'searching').limit(200).get();
  const topups=await db.collection('walletTopups').where('nextPaymentCheckAt','<=',new Date(now)).orderBy('nextPaymentCheckAt').limit(20).get();
  for(const doc of topups.docs){try{await backend.reconcileWalletTopup(doc.id);}catch(error){logger.error('Wallet reconciliation needs retry',{code:error.code??'provider'});}}
  for (const doc of searching.docs) {
    try { await backend.dispatch(doc.id); }
    catch (error) { logger.error('Scheduled dispatch failed', { bookingId: doc.id, code: error.code ?? 'internal' }); }
  }
  const retries = await db.collection('refunds').where('status', 'in', ['queued', 'retry', 'processing', 'submitted']).limit(50).get();
  for (const doc of retries.docs) {
    // A provider outage for one refund must not block other refunds or expiry.
    try { await backend.processRefund(doc.id); }
    catch (error) { logger.error('Scheduled refund failed', { bookingId: doc.id, code: error.code ?? 'provider' }); }
  }
  const pending = await db.collection('orders').where('status', '==', 'pendingPayment').limit(200).get();
  for (const doc of pending.docs) {
    if (doc.data().paymentExpiresAt.toMillis() < now)
      await backend.cancel({uid:doc.data().customerId},{orderId:doc.id},{paymentExpired:true});
  }
  const stalled = await db.collection('orders').where('status', 'in', ['searching', 'onTheWay']).where('day', 'in', daysAround(now, 6, 0)).limit(200).get();
  for (const doc of stalled.docs) if ((doc.data().status==='searching' ? doc.data().lastSlotEnd??doc.data().slotEnd : doc.data().slotEnd).toMillis() < now) {
    const o = doc.data();
    try { await backend.checkBookingDeadline(doc.id); }
    catch(error) { if (!(error instanceof ServiceError)) throw error; }
  }
  // 7 Dec 2026 (OP-PAYROLL): late alerts, missed jobs to the next day, and tomorrow's planned jobs.
  try { await backend.sweepPayrollJobs(); }
  catch (error) { logger.error('Payroll sweep failed', { code: error.code ?? 'internal' }); }
  const review = await db.collection('orders').where('status','==','photosReady').limit(200).get();
  for(const doc of review.docs)if(doc.data().autoApproveAt?.toMillis()<=now){
    try{await backend.approve(null,{orderId:doc.id},{automatic:true});}
    catch(error){if(!(error instanceof ServiceError))throw error;}
  }
});


async function saveNotice(key,notice) {
  const ref=db.doc(`notifications/${createHash('sha256').update(key).digest('hex').slice(0,32)}`);
  await db.runTransaction(async tx=>{if((await tx.get(ref)).exists)return;tx.create(ref,{...notice,read:false,createdAt:FieldValue.serverTimestamp()});});
}
export const notifyBookingUpdate = onDocumentUpdated('orders/{orderId}',async event=>{
  for(const notice of orderNotices(event.data.before.data(),event.data.after.data()))
    await saveNotice(`${event.id}:${notice.recipientId}:${notice.role}:${notice.kind}`,{...notice,orderId:event.params.orderId});
});
export const notifyJobOffer = onDocumentCreated('jobOffers/{offerId}',async event=>{
  const o=event.data.data();
  if(o.status!=='pending'||o.expiresAt.toMillis()<=Date.now())return;
  await saveNotice(event.id,{recipientId:o.captainId,role:'captain',kind:'offer',orderId:o.orderId,offerExpiresAt:o.expiresAt,title:'New wash offer',body:'Open WashKrew Captain to review this offer before it expires.'});
});
export const sendInboxPush = onDocumentCreated({document:'notifications/{notificationId}',retry:true},async event=>{
  const notice=event.data.data();
  if(notice.offerExpiresAt?.toMillis()<=Date.now())return;
  const profile=(await db.doc(`users/${notice.recipientId}`).get()).data()??{};
  const preference=profile.notificationPreferences?.[notice.role];
  const delivery=pushDelivery(notice,preference,Date.now(),profile[`${notice.role}PushEnabled`]);
  if(!delivery.send)return;
  const devices=await db.collection('deviceTokens').where('uid','==',notice.recipientId).get();
  const eligible=devices.docs.filter(d=>d.data().role===notice.role).slice(0,50);
  if(!eligible.length)return;
  try {
    const result=await getMessaging().sendEachForMulticast({tokens:eligible.map(d=>d.data().token),notification:{title:notice.title,body:notice.body},data:{orderId:notice.orderId??'',role:notice.role,...(notice.returnOnly?{returnOnly:'1'}:{})},apns:{headers:{'apns-priority':'10'},payload:{aps:delivery.sound?{sound:delivery.tone==='loud'?'job_alert.wav':'default'}:{}}},android:{priority:'high',notification:delivery.tone==='loud'?{channelId:'job_alerts',sound:'job_alert'}:delivery.sound?{sound:'default'}:{}}});
    const summary=pushResultSummary(result,eligible.length);
    for(const index of summary.invalidTokenIndexes)await eligible[index].ref.delete();
    if(summary.failed)logger.error('Push provider rejected deliveries; inbox entry retained',{
      notificationId:event.params.notificationId,role:notice.role,sent:summary.sent,failed:summary.failed,
      errors:summary.errors,configurationError:summary.configurationError,
    });
  }catch(error){logger.error('Push delivery failed; inbox entry retained',{code:error.code??'messaging'});throw error;}
});
