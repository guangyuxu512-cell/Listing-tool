import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {BitBrowserService,profileOption} from './bitbrowser-service.ts';
import {CHANNEL_URL,uniquePort} from './login-window.js';
import {VendorSession} from './vendor.js';
import {LoginRecovery,hasPendingLoginVerification,isInMemoryLoginPending,loginObservationEpoch,clearExpiredLogin,
  reserveLoginObservation,markExpiredLogin,markLoginObservationUnknown} from './login-recovery.js';
import {createLoginWriteGate} from './login-write-gate.js';
import {createVendorAuth} from './vendor-auth.js';
import {createVendorFetcher} from './vendor-transport.js';
import {CloudClient} from './cloud.js';
import {listShops,listFreight,categoryTree} from './shops.js';
import {brandFields} from './shop-brand.js';
import {inspectListingSet} from './listing-checks.js';
import {ListingInspector} from './listing-inspector.js';
import {assertClosureSource,assertExpectedLibrary,streamListingResults,validateListingTargets,selectListingPlan,refreshListingHistory} from './listing-selection.js';
import {VendorApi} from './vendor-api.js';
import {PublisherRunner} from './publisher.js';
import {createImageCheck} from './listing-image-service.js';
import {PublisherProcess} from './publisher-process.js';
import {recoverPrevious,releaseResolvedCarrierLeases} from './recovery.js';
import {pendingTasks,sameAccount,pendingLocks,visibleJob,completedHistory} from './pending.js';
import {validSaleType} from './sale-mode.js';
import {journalRevision,retryBackupJobs,carrierPendingInAccount,readAccountJobs} from './account-journal.js';
import {completionText, loginFailureText, verificationFailureText, queueFeishuNotice, validFeishuWebhook} from './feishu.js';
import {createVendorPacer,validVendorConcurrency,VENDOR_REQUEST_CONCURRENCY} from './vendor-pacer.js';
import {createWorkspaceRemoteAgent} from './workspace-remote.js';
import {SessionObserver} from './session-observer.js';
import {createWorkspaceRemoteJobs} from './workspace-remote-jobs.js';
import {DEFAULT_REMOTE_BASE} from './remote-client.js';
import {checkReports,publishReports} from './listing-feedback.js';
import {FeedbackDelivery} from './feedback-delivery.js';
import {ReceiptDelivery} from './receipt-delivery.js';
import {StoreProgressReporting} from './store-progress-reporting.js';
import {assertReceiptLibrary,receiptScope} from './listing-receipts.js';
import {safeMessage} from './safe-message.js';
import {CarrierPreparation} from './carrier-preparation.js';
import {RemoteCarrierLock} from './remote-carrier-lock.js';
import {remoteListingHistory} from './remote-listing-history.js';
import {ShopDirectory} from './shop-directory.js';
import {identity} from './live-fetch.js';
import {LocalStoreTasks} from './local-store-tasks.js';
import {assertWindow,windowBinding,sameWindow,vendorAccountKey,duplicateLogin,loginCheckFor} from './window-binding.js';
import {RemoteTaskView} from './remote-task-view.js';
import {selectionCloud} from './selection-cache.js';
import {restoreResumePlan} from './resume-plan.js';
import {stopReason as describeStop,manualStopReason} from './job-stop-reason.js';
import {createLoginEventLog} from './login-events.js';
import {createFailureSceneRecorder} from './failure-scene.js';
import {writeJournal} from './journal-store.js';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';

export {safeMessage} from './safe-message.js';

function profileName(window) {
  return (window.seq != null ? window.seq + ' 号' : '比特窗口') + (window.name ? ' · ' + window.name : '');
}

export function createWorkspace({store, notificationStore, directoryFor, boundProfile, openProfile, openExternal,
  claimProfile, publishCoordinator, templatePath, buildPayload, carrierPending, runSliderAttempt, publisherScript, engineDirectory, encodeImage,
  remoteAgentOptions={},checks=null,storeChecks=checks,autoEnrollment=null,carrierPreparationEnabled=false,resumeRetryMs=60000,vendorPacerFactory=createVendorPacer,
  watchdogActivity=null,watchdogWindows=null,sessionProbeQueue=null,legacyRenderRetryPermit=null,reviewMode=false,
  peerStores=()=>[],confirmAccountChange=null}) {
  function reviewBinding(nonce=reviewMode?.nonce){
    if(!nonce)return '';
    try{
      const state=store.readCurrent(),{vendor,remote}=state;
      if(!vendor.profileId||!vendor.secret||(boundProfile&&vendor.profileId!==boundProfile.id))return '';
      const account=identity(JSON.parse(store.decrypt(vendor.secret)).token).key;
      if(remote?.workerToken&&(remote.profileId!==vendor.profileId||remote.accountKey!==account))return '';
      return createHash('sha256').update(JSON.stringify([nonce,vendor.profileId,account,vendor.revision,
        remote?.workerId,remote?.base,state.cloud.base])).digest('hex');
    }catch{return '';}
  }
  let confirmed=reviewMode&&reviewMode.confirmed.has(reviewBinding(reviewMode.bindingNonce))?reviewBinding():'';
  const awaitingRemote=()=>!!reviewMode&&(!confirmed||confirmed!==reviewBinding());
  async function enrollWindow(target){
    if(pairing||storeChecks&&!(await target.read()).cloud?.secret)return false;
    if(!reviewMode)return autoEnrollment.enroll(target);
    if(awaitingRemote())return false;
    const before=target.readCurrent(),binding=confirmed;
    const saved=await autoEnrollment.enroll(target);
    // First registration assigns a worker ID. Carry the choice only for that same account and window.
    const current=target.readCurrent();
    if(saved&&confirmed===binding&&sameWindow(current,windowBinding(before))&&
      vendorAccountKey(target,before)===vendorAccountKey(target,current))confirmed=reviewBinding();
    return saved;
  }
  let runner=null;
  let accountContext=null;
  const extraJobs=new Map();
  let preflightRunning=false,preflightCancelled=false,preflightController=null,prepared=null,starting=false,startCancelled=false,connecting=false,pairing=false,startController=null;
  let remoteAgent=null,remoteSender=null;
  let remoteClosed=false;
  let carrierTimer=null;
  let autoResumePending=false,resumeTimer=null,resumeAttempts=0,resumeCancelled=false,resumeContext=null;
  const vendorPacer=vendorPacerFactory();
  const vendorPacerReady=store.read().then(state=>{
    const saved=state.performance?.vendorConcurrency;
    vendorPacer.setConcurrency(validVendorConcurrency(saved)?saved:VENDOR_REQUEST_CONCURRENCY);
  });
  const shopDirectory=new ShopDirectory();
  const handlers = new Map();
  const guardedHandlers=new Set(['vendor-connect','open-bit','auto-login','previous','check-group','preflight','start','store-start','enable-new']);
  const register = (name, fn) => {
    // The test host never delegates to a publisher, even if an old or
    // modified renderer invokes a lower-level IPC handler directly.
    if(checks && ['start','previous','enable-new','remote-enable','remote-pair','preflight','check-group'].includes(name)){
      handlers.set(name,async()=>{throw new Error('本机仅执行店铺预检，不提交或领取任务');});
      return;
    }
    if(!guardedHandlers.has(name)){handlers.set(name,fn);return;}
    handlers.set(name,async (...args)=>{
      if(['vendor-connect','open-bit','auto-login'].includes(name)&&loginRecovery.windowRelease.closing)
        await loginRecovery.windowRelease.closing.catch(()=>{});
      if(loginRecovery.switchingWindow)throw new Error('当前比特窗口正在重开，请稍后');
      const finishActivity=watchdogActivity?.begin();let uncertain=false;
      try{return await fn(...args);}
      catch(error){uncertain=!!error?.requiresReview;throw error;}
      finally{finishActivity?.(uncertain);}
    });
  };
  function requireIdle(){
    if(feedbackDelivery.unstaged.size)throw Object.assign(new Error('上架反馈无法保存，任务已中止，请勿关闭软件'),{code:'FEEDBACK_UNSAVED'});
    if(connecting)throw new Error('正在读取聚水潭登录，请稍后');
    if(runner||starting||preflightRunning)throw new Error('任务进行中，请先停止或等待完成');
  }
  function requireConnectionIdle(){
    requireIdle();
    if(pairing)throw new Error('窗口配对中，请稍后');
    if(feedbackDelivery.pendingDeliveries)throw new Error('上架反馈同步中，请稍后');
    if(remoteAgent?.claiming)throw new Error('远程任务连接处理中，请稍后');
    if(localTasks.busy||remoteAgent?.executions?.size)throw new Error('任务进行中，请先停止或等待完成');
  }
  function pairedWindow(state){
    const remote=state.remote;
    return !!remote?.workerToken&&(!storeChecks||remote.profileId===state.vendor.profileId&&
      !!remote.accountKey&&remote.accountKey===vendorAccountKey(store,state));
  }
  async function config() {
    const [state, shared] = await Promise.all([store.read(), notificationStore.read(),vendorPacerReady]);
    const feishu = shared.feishu || {};
    const login=shared.autoLogin?.[state.vendor.profileId]||{};
    const owner=vendorAccountKey(store,state),autoLoginMatches=!!login.accountKey&&login.accountKey===owner;
    const duplicate=await duplicateLogin(peerStores(),store,state.vendor.profileId,owner);
    const mismatch=!!(owner&&state.remote?.workerToken&&state.remote.accountKey!==owner);
    const accountWarning=[duplicate?'与 '+duplicate+' 重复登录。':'',
      mismatch?'当前账号与原接单账号不一致，未向中转上报。请在本窗口切回原账号，再点「读取登录」。':'',
      !mismatch&&login.secret&&!autoLoginMatches?'自动登录资料属于另一账号，请核对后重新保存。':''].join('');
    return {awaitingRemote:awaitingRemote(),bitPort:state.bit.port,hasBitKey:!!state.bit.key, cloudBase:state.cloud.base,
      hasCloudToken:!!state.cloud.secret,hasVendor:!!state.vendor.secret && (!boundProfile || state.vendor.profileId===boundProfile.id),
      profileId:state.vendor.profileId,accountWarning,
      profileName:state.vendor.profileName || boundProfile?.name || '', boundProfileId:boundProfile?.id || '',
      feishu:{enabled:!!feishu.enabled, configured:!!feishu.webhook, hasSigningSecret:!!feishu.signingSecret},
      accountVersion:state.vendor.revision||'',shopIds:Array.isArray(state.selected.shopIds)?state.selected.shopIds:
        (state.selected.shopId?[state.selected.shopId]:[]),groupId:state.selected.groupId,
      shopSettings:state.selected.shopSettings || {},freightByShop:state.selected.freightByShop || {},
      carrierPreparation:carrierPreparationEnabled?carrierPreparation.status():null,
      vendorConcurrency:vendorPacer.concurrency(),
      autoLogin:{configured:!!login.secret&&autoLoginMatches,enabled:!!login.enabled&&autoLoginMatches,
        status:login.secret&&!autoLoginMatches?'账号已变化，请重新设置':loginRecovery.status||''},
      remote:{base:state.remote?.base||DEFAULT_REMOTE_BASE,paired:pairedWindow(state),mismatch,
        enabled:!!state.remote?.enabled,status:remoteAgent?.installationStatus||remoteAgent?.status||'未配对'}};
  }
  async function bitService() {
    const state = await store.read();
    return new BitBrowserService(() => ({port:state.bit.port,token:state.bit.key ? store.decrypt(state.bit.key) : null}));
  }
  async function cloudClient() {
    const state = await store.read();
    return new CloudClient(state.cloud.base,store.decrypt(state.cloud.secret));
  }
  const feedbackDelivery=new FeedbackDelivery({directoryFor,cloudClient,activity:watchdogActivity,
    canDeliver:async(accountKey,base)=>{
      try{return !connecting&&(await cloudClient()).base===base&&(await vendorAuth({refresh:false})).accountKey===accountKey;}
      catch{return false;}
    }});
  const receiptDelivery=new ReceiptDelivery({store,directoryFor,activity:watchdogActivity});
  const storeProgress=new StoreProgressReporting({store,directoryFor});
  const queueFeedback=checks?()=>{}:feedbackDelivery.queue.bind(feedbackDelivery);
  let sessionObserver=null;
  const userDataDirectory=notificationStore.file?path.dirname(notificationStore.file):tmpdir();
  const loginEvents=createLoginEventLog({file:path.join(userDataDirectory,'login-events.jsonl')});
  const failureScenes=createFailureSceneRecorder({directory:path.join(userDataDirectory,'failure-scenes'),
    readSetting:async profileId=>(await notificationStore.read()).autoLogin?.[profileId]||null,
    readEventsTail:count=>loginEvents.tail(count)});
  const captureJobStopScene=async (reason,profileId)=>{
    if(!['authorization','verification'].includes(reason?.kind))return;
    try{
      loginEvents.append({event:'job_stopped',profileId,gate:reason.kind,code:reason.code||'',status:reason.message||''});
      await failureScenes.capture({profileId,event:'job_stopped',gate:reason.kind,
        reasonCode:reason.code||'',status:reason.message||''});
    }catch{}
  };
  const boundProfileId=String(boundProfile?.id||'').toLowerCase();
  const allowedRetryProfile=id=>!boundProfileId||String(id).toLowerCase()===boundProfileId;
  const taskBusy=()=>!!(runner||preflightRunning||starting||connecting||autoResumePending);
  const listingBusy=()=>taskBusy()||!!(localTasks.busy||remoteAgent?.executions?.size);
  const loginRecovery=new LoginRecovery({store,credentialsStore:notificationStore,bitService,runSliderAttempt,activity:watchdogActivity,boundProfileId,loginEvents,failureScenes,
    confirmAfterRecovery:!!storeChecks,
    // A background catalogue read prevents closing Bit, but can overlap a read-only shop check.
    windowBusy:()=>listingBusy()||!!carrierPreparation.active,
    windowInUse:()=>connecting,
    allowLegacyRenderRetry:id=>allowedRetryProfile(id)&&!!legacyRenderRetryPermit?.profileId&&!legacyRenderRetryPermit.consumed&&
      String(id).toLowerCase()===legacyRenderRetryPermit.profileId,
    consumeLegacyRenderRetry:id=>{
      if(!allowedRetryProfile(id)||!legacyRenderRetryPermit?.profileId||legacyRenderRetryPermit.consumed||
        String(id).toLowerCase()!==legacyRenderRetryPermit.profileId)return false;
      legacyRenderRetryPermit.consumed=true;return true;
    },
    onChallengeObservation:(status,expected,observedAt)=>sessionObserver?.observe(status,expected,observedAt),
    onStatus:(status,observation)=>{
      if(observation?.timedOut)sessionObserver?.refreshSoon();
      if(remoteSender&&!remoteSender.isDestroyed())remoteSender.send('publisher:login-state',{status});
      const expected={profileId:observation?.profileId||loginRecovery.pendingProfile,
        accountKey:observation?.accountKey||loginRecovery.pendingAccount};
      if(status==='登录已恢复'||status==='登录已恢复，验证待确认'){
        if(observation?.verificationVisible)void sessionObserver?.observe(observation.challengeObserved?'needs_verification':'unknown',
          {...expected,secret:observation.secret},observation.observedAt||null).catch(()=>{});
        else if(observation?.observedAt)void sessionObserver?.observe('valid',
          {...expected,secret:observation.secret},observation.observedAt).catch(()=>{});
        else sessionObserver?.refreshSoon();
        if(status==='登录已恢复')setTimeout(()=>{retryResumeNow();startCarrierPreparation();},0);
      }
    },
    notify:notifyLoginFailure});
  const loginWriteGate=createLoginWriteGate({store,credentialsStore:notificationStore,requestProbe:()=>loginRecovery.checkExpired()});
  const vendorAuth=createVendorAuth({store,boundProfile,bitService,openSession:port=>VendorSession.open(port),waitForWrite:loginWriteGate,
    windowRelease:loginRecovery.windowRelease,
    recoverLogin:auth=>loginRecovery.recover(auth),
    activeRecovery:auth=>loginRecovery.pendingAccount===auth.accountKey?loginRecovery.pending:null});
  if(watchdogWindows)sessionObserver=new SessionObserver({store,vendorAuth,windows:watchdogWindows,queue:sessionProbeQueue,boundProfile,loginEvents,failureScenes,
    hasPendingVerification:id=>{
      const state=store.readCurrent(),saved=JSON.parse(store.decrypt(state.vendor?.secret||'')),account=identity(saved.token);
      const login=loginCheckFor(notificationStore.readCurrent(),id,account.key);
      return state.vendor?.profileId!==id||hasPendingLoginVerification(login)||
        isInMemoryLoginPending(id,account.key,state.vendor.secret,saved.token);
    },
    isBusy:()=>listingBusy()&&!loginRecovery.pending,
    isRecovering:()=>!!loginRecovery.pending,
    observationEpoch:loginObservationEpoch,
    reserveExpiredObservation:(auth,binding)=>reserveLoginObservation(binding.profileId,auth.accountKey),
    onExpiredObservationUnknown:(auth,binding)=>markLoginObservationUnknown(binding.profileId,auth.accountKey),
    onExpiredObserved:(auth,binding)=>{
      // Keep the reservation if this state is still being written or cannot
      // be read. A definite different token/profile is a stale observation.
      const current=store.readCurrent();
      if(current.vendor?.profileId!==binding.profileId)return false;
      const saved=JSON.parse(store.decrypt(current.vendor?.secret||'')),account=identity(saved.token);
      if(saved.token!==auth.token||account.key!==auth.accountKey)return false;
      markExpiredLogin(binding.profileId,auth.accountKey,current.vendor.secret,saved.token);return true;
    },
    onValidated:(auth,binding,epoch)=>clearExpiredLogin(binding.profileId,auth.accountKey,binding.secret,epoch,auth.token),
    onExpired:(auth,binding)=>loginRecovery.recover(auth,binding,{platformExpired:true})});
  function observeVerification(state,auth,profileId){
    const expected={profileId,accountKey:auth?.accountKey,token:auth?.token};
    if(state==='waiting'||state==='automatic')void sessionObserver?.observe('needs_verification',expected).catch(()=>{});
    else if(state==='resolved')void sessionObserver?.observe('valid',expected).catch(()=>{});
  }
  const mayAutoVerify=async(profileId,accountKey)=>{
    try{
      const current=await store.read();
      if(current.vendor?.profileId!==profileId||!current.vendor.secret)return false;
      const saved=JSON.parse(store.decrypt(current.vendor.secret));
      if(identity(saved.token).key!==accountKey)return false;
      const login=loginCheckFor(await notificationStore.read(),profileId,accountKey);
      return !hasPendingLoginVerification(login)&&!isInMemoryLoginPending(profileId,accountKey,current.vendor.secret,saved.token);
    }catch{return false;}
  };
  const openVendorFetcher=createVendorFetcher({store,bitService,vendorPacer,runSliderAttempt,notifyVerificationFailure,mayAutoVerify,
    windowRelease:loginRecovery.windowRelease,
    waitForWrite:loginWriteGate,failureScenes,recordDetailOutcome:event=>loginEvents.append(event),
    recoverLogin:(auth,binding)=>loginRecovery.recover(auth,binding,{platformExpired:true}),currentLogin:()=>loginRecovery.current,
    onSessionStatus:(status,auth,binding)=>sessionObserver?.observe(status,{...binding,accountKey:auth?.accountKey,token:auth?.token})});
  const vendorFetcher=async (...args)=>{await vendorPacerReady;return openVendorFetcher(...args);};
  const carrierPreparation=new CarrierPreparation({directoryFor,
    getAuth:async signal=>{
      const state=await store.read();
      if(!state.vendor?.secret||!state.vendor.profileId||
        (boundProfile&&state.vendor.profileId!==boundProfile.id))return null;
      return vendorAuth({requireUsable:true,signal});
    },
    openTransport:async(auth,isCancelled)=>{
      const transport=await vendorFetcher(auth,{isCancelled});
      return {...transport,api:new VendorApi(auth,transport.fetcher)};
    },
    onChange:status=>{
      if(remoteSender&&!remoteSender.isDestroyed())remoteSender.send('publisher:carrier-preparation',status);
    }});
  const startCarrierPreparation=()=>{if(!awaitingRemote()&&carrierPreparationEnabled&&!loginRecovery.switchingWindow&&!runner&&!preflightRunning&&!starting&&!connecting&&!feedbackDelivery.unstaged.size)carrierPreparation.start();};
  async function withVendorFetcher(auth,work){
    const transport=await vendorFetcher(auth);
    try{return await work(transport.fetcher);}finally{transport.close();}
  }

  async function notifyVerificationFailure(name,reason,detail=null) {
    const settings=(await notificationStore.read()).feishu;
    if(!settings?.enabled)return;
    await queueFeishuNotice({webhook:notificationStore.decrypt(settings.webhook),
      signingSecret:notificationStore.decrypt(settings.signingSecret),text:verificationFailureText(name,reason,detail)});
  }

  async function notifyLoginFailure(name,status,detail=null) {
    const settings=(await notificationStore.read()).feishu;
    if(!settings?.enabled||!settings.webhook)return false;
    const windowName=String(name||'').match(/^\d+\s*号/)?.[0]||'聚水潭窗口';
    await queueFeishuNotice({webhook:notificationStore.decrypt(settings.webhook),
      signingSecret:notificationStore.decrypt(settings.signingSecret),
      text:loginFailureText(windowName,{reasonCode:detail?.reasonCode})});
    return true;
  }

  let reportingIssue=null;
  function onReportingIssue(reason,vendor){
    if(!reason){reportingIssue=null;return;}
    if(remoteClosed||!vendor)return;
    const {profileId,profileName}=vendor;
    if(reportingIssue?.reason!==reason||reportingIssue.profileId!==profileId){
      loginEvents.append({event:'reporting_interrupted',profileId,code:reason});
      reportingIssue={reason,profileId,sent:false};
    }
    const issue=reportingIssue;
    if(issue.sent||issue.sending)return;
    issue.sending=true;
    void notifyLoginFailure(profileName,'',{reasonCode:reason}).then(sent=>{issue.sent=sent;})
      .catch(()=>{loginEvents.append({event:'login_notice_failed',profileId});})
      .finally(()=>{issue.sending=false;});
  }

  async function notifyCompletion(job, name) {
    try {
      const settings = (await notificationStore.read()).feishu;
      if (!settings?.enabled) return null;
      await queueFeishuNotice({webhook:notificationStore.decrypt(settings.webhook),
        signingSecret:notificationStore.decrypt(settings.signingSecret), text:completionText(job, name)});
      return {sent:true, message:'飞书通知已发送'};
    } catch (error) { return {sent:false, message:safeMessage(error)}; }
  }

  async function remoteCarrierLock(auth,profileId) {
    const state=await store.read(),remote=state.remote;
    if(!remote?.workerToken || remote.profileId!==profileId || remote.accountKey!==auth.accountKey)return null;
    return new RemoteCarrierLock({client:remoteAgent.clientFactory(remote.base||DEFAULT_REMOTE_BASE),
      token:store.decrypt(remote.workerToken),profileId,accountKey:auth.accountKey,
      checkListing:!!remote.workerId&&remoteAgent.historyWorker===remote.workerId});
  }

  async function sharedListingHistory(auth,profileId,libraryBase){
    const state=await store.read(),remote=state.remote;
    if(!remote?.workerToken || remote.profileId!==profileId || remote.accountKey!==auth.accountKey)return null;
    return remoteListingHistory({client:remoteAgent.clientFactory(remote.base||DEFAULT_REMOTE_BASE),
      token:store.decrypt(remote.workerToken),profileId,
      libraryBase:remote.workerId&&remoteAgent.legacyHistoryWorker===remote.workerId?undefined:libraryBase});
  }

  async function acquireCarrier(accountKey, key, signal, tryOnly=false,remoteLock=null) {
    const localRelease=tryOnly?publishCoordinator.tryAcquireCarrier(key,signal):await publishCoordinator.acquireCarrier(key,signal);
    if(!localRelease)return null;
    try {
      if (carrierPending(accountKey,key)||carrierPendingInAccount(directoryFor(accountKey),key))
        throw Object.assign(new Error('这份货源仍有结果待确认'),{code:'CARRIER_WAITING'});
      if(!remoteLock)return localRelease;
      const remoteRelease=await remoteLock.acquire(key,{signal,tryOnly});
      if(!remoteRelease){localRelease();return null;}
      const release=async options=>{try{await remoteRelease(options);}finally{localRelease();}};
      release.remoteLeaseId=remoteRelease.remoteLeaseId;
      release.beginWrite=remoteRelease.beginWrite;
      return release;
    } catch (error) { localRelease(); throw error; }
  }

  // Start and restart use the same worker, result feedback and locks.
  function launchPrepared({chosen,sender,auth,cloud,vendor,transport,release,template,sharedCarrierLock,directory}){
    resumeContext={file:path.join(directory,'publisher-job.json'),accountKey:auth.accountKey,profileId:vendor.profileId};
    const contextFor=key=>key&&key!=='initial'?extraJobs.get(key):{sender,chosen,release};
    const onProgress=(data,key)=>{
      const context=contextFor(key);if(!context)return;
      if(data?.shopId&&data.total>0&&data.completed>=data.total)context.release?.shop?.(data.shopId);
      if(!context.sender.isDestroyed())context.sender.send('publisher:progress',data);
    };
    const onCheck=(row,key)=>{const context=contextFor(key);if(context)
      queueFeedback(cloud,auth.accountKey,checkReports([row],undefined,{accountKey:auth.accountKey}),context.sender);};
    const onRecover=async (task,key)=>{
      const context=contextFor(key);if(!context)return false;
      queueFeedback(cloud,auth.accountKey,publishReports({tasks:[task]},context.chosen),context.sender);
      if(!task.carrierLeaseId||!sharedCarrierLock)return false;
      try{await sharedCarrierLock.releaseConfirmed(task.carrierLeaseId,task.status==='success');return true;}catch{return false;}
    };
    let initialReport=null;
    const onVerification=(state,observedAuth)=>{
      observeVerification(state,observedAuth||auth,vendor.profileId);
      const targets=initialReport?[]:[sender];
      for(const {sender:target} of extraJobs.values())targets.push(target);
      for(const target of targets)
        if(!target.isDestroyed())target.send('publisher:verification',{state});
    };
    const willResume=job=>!!job?.autoResume&&job.tasks?.some(task=>task.status==='queued')&&
      (job.status==='stopped'||job.status==='error');
    const reportInitial=async (job,error)=>{
      const finished=job || {...current.job,status:'error',saleType:chosen.saleType};
      queueFeedback(cloud,auth.accountKey,publishReports(finished,chosen),sender);
      const notification=await notifyCompletion(finished,vendor.profileName);
      const tasks=[...(finished.pendingTasks||[]).filter(t=>sameAccount(t,auth.accountKey)),...(finished.tasks||[])].map(t=>({
        shopId:t.shopId,shopName:t.shopName,productId:t.productId,title:t.title,status:t.status,message:t.message,
        carrierFallback:!!t.carrierFallback,result:t.result||null}));
      const reason=finished.stopReason||null;
      await captureJobStopScene(reason,vendor.profileId);
      const result=error ? {status:'error',error:safeMessage(error),stopReason:reason,tasks} :
        {status:job.status,stopReason:reason,tasks};
      if(!sender.isDestroyed())sender.send('publisher:finished',{...result,notification});
    };
    const checkImages=encodeImage&&((request,signal)=>{
      const task=contextFor(request.jobKey)?.chosen,shopId=String(request.shopId);
      if(!task?.plan.some(target=>String(target.shop.id)===shopId))throw new Error('图片任务与店铺不匹配');
      const upload=async (image,active)=>{
        const state=await store.read(),scope=task.receiptScope||task.resumeJob?.receiptScope;
        const current=receiptScope({state,accountKey:auth.accountKey,libraryBase:state.cloud.base});
        if(!scope?.workerId||!state.remote?.workerToken||current?.workerId!==scope.workerId||
          current.relayBase!==scope.relayBase||current.profileId!==scope.profileId||
          current.libraryBase!==scope.libraryBase||current.libraryBase!==cloud.base||
          current.profileId!==vendor.profileId||state.vendor.revision!==vendor.revision)
          throw new Error('超限图片需要当前窗口、店铺与商品库的有效上架绑定');
        const client=remoteAgent.clientFactory(scope.relayBase);
        return client.uploadImageCopy(store.decrypt(state.remote.workerToken),
          {...image,shopId,libraryBase:scope.libraryBase,profileId:scope.profileId},active);
      };
      return createImageCheck({encode:encodeImage,upload})(request,signal);
    });
    let workerInput=chosen;
    if(publisherScript){
      runner=new PublisherProcess({script:publisherScript,directory,vendorFetch:transport.fetcher,checkImages,
        mayAutoVerify:()=>mayAutoVerify(vendor.profileId,auth.accountKey),
        acquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,false,sharedCarrierLock),
        tryAcquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,true,sharedCarrierLock),
        onProgress,onCheck,onRecover,onVerification,onRateLimited:()=>vendorPacer.blockFor(),
        onJobResult:(key,job,error)=>{
          if(key!=='initial'||initialReport||willResume(job))return;
          // The account process may still serve other shops. The final shop
          // report can arrive without a 100% progress event, e.g. manual stop.
          if(job&&!error&&['finished','stopped'].includes(job.status))
            for(const target of chosen.plan)release.shop?.(target.shop.id);
          initialReport=reportInitial(job,error).catch(failure=>console.error(safeMessage(failure)));
        },
        onVerificationFailure:reason=>notifyVerificationFailure(vendor.profileName,reason)});
      workerInput={auth,cloud:{base:cloud.base,token:cloud.token},
        template,prepared:chosen,directory,engineDirectory,vendorLastStartedAt:vendorPacer.lastStartedAt(),useParentVendor:true};
    }else{
      if(chosen.resumeJob)throw new Error('当前版本无法恢复多店任务');
      runner=new PublisherRunner({cloud,api:new VendorApi(auth,transport.fetcher,checkImages,{readOnly:false}),auth,template,engine:buildPayload,directory,fetcher:transport.fetcher,
        acquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,false,sharedCarrierLock),
        tryAcquireCarrier:(key,signal)=>acquireCarrier(auth.accountKey,key,signal,true,sharedCarrierLock),onProgress,onCheck,onRecover});
    }
    const current=runner;
    accountContext={current,auth,cloud,selectionCloud:selectionCloud(cloud),vendor,transport,template,sharedCarrierLock,directory,initialTaskId:chosen.remoteTaskId||'',
      accountDirectory:directoryFor(auth.accountKey)};
    const finish=async (job,error)=>{
      let resumeAfter=false;
      try {
        const finished=job || {...current.job,status:'error',saleType:chosen.saleType};
        resumeAfter=willResume(finished);
        if(!resumeAfter){if(!initialReport)initialReport=reportInitial(job,error);await initialReport;}
      } finally {
        transport.close();release();if(runner===current){runner=null;accountContext=null;}autoResumePending=false;startCarrierPreparation();
        if(resumeAfter&&!resumeCancelled)scheduleResume(sender);
      }
    };
    current.run(workerInput).then(job=>finish(job),error=>finish(null,error)).catch(error=>console.error(safeMessage(error)));
  }

  const {appendRemote,recoverRemote,stopRemoteTask}=createWorkspaceRemoteJobs({
    getContext:()=>accountContext,getRunner:()=>runner,getStarting:()=>starting,getPreflightRunning:()=>preflightRunning,
    getAutoResumePending:()=>autoResumePending,getRemoteClosed:()=>remoteClosed,directoryFor,extraJobs,publishCoordinator,
    vendorAuth,store,sharedListingHistory,carrierPreparation,carrierPreparationEnabled,queueFeedback,notifyCompletion,
    listAvailableShops:(auth,fetcher,required=[])=>shopDirectory.get(auth,fetcher,{required}),
    withVendorFetcher,resumeSavedJob,resumeRetryMs});

  const taskIdentity=async()=>{const [auth,state]=await Promise.all([vendorAuth({refresh:false}),store.read()]);
    if(!auth.accountKey||vendorAccountKey(store,state)!==auth.accountKey)throw new Error('聚水潭账号已变化');
    return {accountKey:auth.accountKey,...windowBinding(state)};};
  const remoteTaskView=new RemoteTaskView({store,identity:taskIdentity,
    send:(channel,value)=>{if(remoteSender&&!remoteSender.isDestroyed())remoteSender.send(channel,value);}});
  async function checkStore(item,sender,signal){
    const auth=await vendorAuth({requireUsable:true,signal});
    const state=await store.read();
    if(item.accountKey!==auth.accountKey||item.profileId!==state.vendor.profileId)
      throw new Error('当前窗口或账号已切换');
    const cloud=await cloudClient();
    const transport=await vendorFetcher(auth,{isCancelled:()=>signal.aborted});
    try{
      const directory=directoryFor(auth.accountKey);
      const jobs=[...readAccountJobs(directory,auth.accountKey).map(record=>record.job),...retryBackupJobs(directory,auth.accountKey)]
        .filter(job=>!job.receiptScope||job.receiptScope.libraryBase===cloud.base);
      return await storeChecks.run({item,auth,cloud,fetcher:transport.fetcher,signal,
        completed:completedHistory(jobs,auth.accountKey),
        relatedPending:jobs.flatMap(pendingTasks).filter(task=>sameAccount(task,auth.accountKey)),
        remoteHistory:await sharedListingHistory(auth,item.profileId,cloud.base),
        onProgress:value=>sender.send('publisher:progress',value)});
    }finally{transport.close();}
  }
  const localTasks=new LocalStoreTasks({store,identity:taskIdentity,checkOnly:storeChecks?checkStore:null,
    append:appendRemote,recover:recoverRemote,stopTask:stopRemoteTask,
    stopBootstrap:()=>handlers.get('stop')(),
    isBusy:()=>taskBusy()||loginRecovery.switchingWindow,
    canAppend:()=>!!(accountContext&&runner&&typeof runner.add==='function'),
    ...(!checks&&{onTask:item=>storeProgress.local(item),onProgress:(id,value,item)=>storeProgress.progress(id,value,item)}),activity:watchdogActivity,
    send:(sender,channel,value)=>{if(sender&&!sender.isDestroyed())sender.send(channel,value);},
    bootstrap:async(task,sender,signal,onLaunching)=>{
      try{
        const checked=await handlers.get('preflight')({...task.payload,stream:true},{sender,remoteTask:true,localTask:true});
        if(signal.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
        if(checked.blocked)throw Object.assign(new Error('上次提交结果待确认'),{requiresReview:true});
        if(!prepared||prepared.id!==checked.planId)throw new Error('任务准备已变化，请重试');
        prepared.remoteTaskId=task.taskId;prepared.localTaskId=task.taskId;
        await onLaunching();
        const result=await handlers.get('start')({planId:checked.planId},{sender});
        if(!result?.started){if(signal.aborted||result?.stopped)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
          throw new Error('店铺任务未启动');}
        return true;
      }catch(error){
        if(error?.code==='BATCH_BUSY'||/任务进行中|正在读取聚水潭登录|上架记录已更新/.test(String(error?.message||'')))return false;
        throw error;
      }
    }});

  function resumeNotice(sender,state,message=''){
    if(sender&&!sender.isDestroyed())sender.send('publisher:resume-state',{state,message});
  }
  function scheduleResume(sender){
    if(resumeCancelled||resumeTimer)return;
    autoResumePending=true;resumeAttempts++;
    const wait=Math.min(900000,resumeRetryMs*2**Math.min(resumeAttempts-1,4));
    const directory=resumeContext?.file?path.dirname(resumeContext.file):undefined;
    resumeTimer=setTimeout(()=>{resumeTimer=null;void resumeSavedJob(sender,directory);},wait);
    resumeTimer.unref?.();
  }
  function retryResumeNow(){
    if(!autoResumePending||resumeCancelled||!remoteSender)return;
    if(resumeTimer)clearTimeout(resumeTimer);
    const directory=resumeContext?.file?path.dirname(resumeContext.file):undefined;
    resumeTimer=setTimeout(()=>{resumeTimer=null;void resumeSavedJob(remoteSender,directory);},0);
    resumeTimer.unref?.();
  }
  async function markSavedJobStopped(){
    try{
      const context=resumeContext;
      if(!context)return;
      const {file,accountKey,profileId}=context;
      const job=JSON.parse(fs.readFileSync(file,'utf8'));
      if(job.accountKey!==accountKey||job.resumePlan?.profileId!==profileId||!job.autoResume)return;
      job.status='stopped';job.autoResume=false;job.stopReason=manualStopReason();delete job.nextRetryAt;
      writeJournal(file,job);
    }catch{}
  }
  async function resumeSavedJob(sender,directoryOverride){
    if(resumeCancelled||sender.isDestroyed())return;
    if(runner||starting||preflightRunning||connecting||loginRecovery.switchingWindow){scheduleResume(sender);return;}
    starting=true;startCancelled=false;startController=new AbortController();
    let release,transport,file,job,directory,expectedRevision,eligible=false;
    const cancelled=()=>{if(resumeCancelled||startCancelled)throw Object.assign(new Error('已停止'),{code:'STOPPED'});};
    try{
      const state=await store.read();
      if(!state.vendor?.secret || !state.vendor.profileId || (boundProfile&&state.vendor.profileId!==boundProfile.id))return;
      const savedAuth=await vendorAuth({refresh:false});directory=directoryOverride||directoryFor(savedAuth.accountKey);
      file=path.join(directory,'publisher-job.json');
      if(!fs.existsSync(file))return;
      expectedRevision=journalRevision(directory);
      job=JSON.parse(fs.readFileSync(file,'utf8'));
      if(job.accountKey!==savedAuth.accountKey||!['running','waiting','stopped'].includes(job.status) ||
        job.stopReason?.kind==='manual'||!job.tasks?.some(task=>task.status==='queued'))return;
      if(job.remoteTaskId&&job.receiptScope?.source==='remote'){
        // Only the remote agent can resume an AI assignment after its
        // heartbeat. A stale root journal is not an outstanding assignment.
        const active=remoteAgent.activeMap(state.remote||{})[job.remoteTaskId];
        if(!directoryOverride||!active||active.final)return;
      }
      if(!job.autoResume||![1,2].includes(job.resumePlan?.version)||job.resumePlan?.profileId!==state.vendor.profileId)return;
      eligible=true;autoResumePending=true;
      if(journalRevision(directory)!==expectedRevision)throw new Error('原任务记录已变化');
      resumeContext={file,accountKey:savedAuth.accountKey,profileId:state.vendor.profileId};
      let chosen=restoreResumePlan(job,state.vendor.profileId);
      if(!chosen)return;
      validateListingTargets(chosen.plan.map(target=>({shopId:target.shop.id,groupId:target.groupId,freightId:target.freightId})),{freight:true});
      if(!validSaleType(chosen.saleType))throw new Error('原任务上架方式无效');
      resumeNotice(sender,'checking','正在恢复上次未执行商品');
      await carrierPreparation.stop();cancelled();
      const auth=await vendorAuth({requireUsable:true,signal:startController.signal}),cloud=await cloudClient(),{vendor}=await store.read();
      if(auth.accountKey!==job.accountKey||vendor.profileId!==state.vendor.profileId)throw new Error('原任务账号已变化');
      assertReceiptLibrary(job,cloud);
      release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey,accountKey:auth.accountKey,
        shopIds:chosen.plan.map(target=>target.shop.id)});
      if(journalRevision(directory)!==expectedRevision)throw new Error('原任务记录已变化');
      transport=await vendorFetcher(auth,{verification:{},isCancelled:()=>resumeCancelled||startCancelled||!!runner?.stopRequested,
        onVerification:(value,observedAuth)=>{observeVerification(value,observedAuth||auth,vendor.profileId);if(!sender.isDestroyed())sender.send('publisher:verification',{state:value});}});
      const api=new VendorApi(auth,transport.fetcher);
      job=await recoverPrevious({directory,api,accountKey:auth.accountKey});cancelled();
      chosen=restoreResumePlan(job,vendor.profileId);
      if(!chosen||!job.tasks.some(task=>task.status==='queued')){eligible=false;return;}
      const sharedCarrierLock=await remoteCarrierLock(auth,vendor.profileId);
      await releaseResolvedCarrierLeases({directory,job,accountKey:auth.accountKey,lock:sharedCarrierLock});
      const recoveredRevision=journalRevision(directory);
      expectedRevision=recoveredRevision;
      const template=JSON.parse(fs.readFileSync(templatePath,'utf8'));
      const relatedPending=pendingTasks(job).filter(task=>sameAccount(task,auth.accountKey));
      const locks=relatedPending.length?await pendingLocks({tasks:relatedPending,cloud,template}):{unknown:false,keys:[]};
      if(locks.unknown)throw new Error('上次提交的商品资料待确认，暂不能安全恢复');
      const [shops,groups]=await Promise.all([listShops(auth,transport.fetcher),cloud.groups()]);
      for(const target of chosen.plan){
        if(!shops.some(shop=>shop.enabled&&shop.id===target.shop.id))throw new Error(target.shop.name+'店铺未授权或已停用');
        if(!groups.some(group=>group.id===target.groupId))throw new Error(target.shop.name+'原商品分组不可用');
        const freight=await listFreight(auth,target.shop.id,transport.fetcher);
        if(!freight.items.some(item=>item.id===target.freightId))throw new Error(target.shop.name+'原运费模板不可用');
      }
      cancelled();
      // Recovery itself writes confirmed results. Re-read only if another
      // actor changed the journal after that recovery, never replace it blindly.
      if(journalRevision(directory)!==recoveredRevision)throw new Error('原任务记录已变化');
      await refreshListingHistory(chosen,await sharedListingHistory(auth,vendor.profileId,cloud.base));
      chosen.resumeJob=job;chosen.pendingLocks=locks;chosen.verification={};
      if(job.remoteTaskId)chosen.remoteTaskId=job.remoteTaskId;
      if(carrierPreparationEnabled){
        chosen.carrierCandidates=await carrierPreparation.ensureFirstPage(auth.accountKey,api,startController.signal);
        chosen.requirePreparedCarriers=true;
      }
      cancelled();
      if(journalRevision(directory)!==recoveredRevision)throw new Error('原任务记录已变化');
      resumeNotice(sender,'running','正在继续上次未执行商品');
      launchPrepared({chosen,sender,auth,cloud,vendor,transport,release,template,sharedCarrierLock,directory});
      transport=null;release=null;resumeAttempts=0;
    }catch(error){
      if(eligible&&!resumeCancelled&&error?.code!=='STOPPED'){
        const reason=describeStop(error);
        // Preserve the last known task snapshot and only update the reason
        // while this workspace owns the account's publishing lock.
        if(release&&file&&job){try{
          if(journalRevision(directory)===expectedRevision){job.status='stopped';job.stopReason=reason;writeJournal(file,job);}
        }catch{}}
        await captureJobStopScene(reason,resumeContext?.profileId||'');
        resumeNotice(sender,'waiting',reason.message+'，稍后自动重试');scheduleResume(sender);
      }
    }finally{
      if(eligible&&resumeCancelled&&!runner)await markSavedJobStopped();
      transport?.close();release?.();starting=false;startController=null;
      if(!runner&&!resumeTimer){
        if(autoResumePending)resumeNotice(sender,'stopped',resumeCancelled?'已停止自动恢复':'上次任务无需继续');
        autoResumePending=false;startCarrierPreparation();
      }
    }
  }

  register('config', config);
  register('vendor-concurrency', async input => {
    await vendorPacerReady;
    const value=input?.value;
    if(!validVendorConcurrency(value))throw new Error('聚水潭请求并发数须为 1 至 20 的整数');
    await store.update(state=>{state.performance={...state.performance,vendorConcurrency:value};});
    vendorPacer.setConcurrency(value);
    return config();
  });
  register('open-product', async input => {
    const id=String(input.productId||'');
    if(!/^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$/i.test(id))throw new Error('商品 ID 无效');
    if(typeof openExternal!=='function')throw new Error('无法打开商品库');
    const {cloud}=await store.read();let base;
    try{base=new URL(cloud.base);}catch{throw new Error('商品库地址无效');}
    if(base.protocol!=='https:'||base.username||base.password||base.search||base.hash)throw new Error('商品库地址无效');
    base.pathname=base.pathname.replace(/\/+$/,'')+'/';
    base.hash='/products?productId='+encodeURIComponent(id);
    await openExternal(base.href);return true;
  });
  register('windows', async () => {
    const bit = await bitService();
    const [windows, ports] = await Promise.all([bit.listWindows(),bit.ports()]);
    return windows.map(item => profileOption(item,!!ports[item.id]));
  });
  register('open-profile', async input => {
    const id = String(input.profileId || '');
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('请选择比特窗口');
    const windows = await (await bitService()).listWindows();
    const win = windows.find(item => item.id === id);
    if (!win) throw new Error('找不到这个比特窗口');
    await openProfile({id, name:profileName(win)}, await store.read());
    return true;
  });
  register('feishu', async input => {
    const replace = String(input.webhook || '').trim();
    const signingSecret = String(input.signingSecret || '').trim();
    if (signingSecret.length > 256 || /[\r\n]/.test(signingSecret)) throw new Error('飞书签名密钥无效');
    const webhook = replace ? validFeishuWebhook(replace) : '';
    await notificationStore.update(state => {
      const old = state.feishu || {webhook:'', signingSecret:''};
      if (input.disable === true) {state.feishu = {...old, enabled:false};return;}
      if (!webhook && !old.webhook) throw new Error('请填写飞书机器人 Webhook');
      const changed = webhook && webhook !== notificationStore.decrypt(old.webhook);
      state.feishu = {enabled:true, webhook:webhook ? notificationStore.encrypt(webhook) : old.webhook,
        signingSecret:signingSecret ? notificationStore.encrypt(signingSecret) : changed ? '' : old.signingSecret};
    });
    return config();
  });
  register('bit', async input => {
    requireConnectionIdle();
    const port = Number(input.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('比特 API 端口无效');
    const key = String(input.key || '').trim();
    if (/[\r\n]/.test(key)) throw new Error('比特 API 密钥无效');
    const encrypted = key ? store.encrypt(key) : null;
    await store.update(state => {state.bit.port=port;if(encrypted)state.bit.key=encrypted;});
    return config();
  });
  function selectedProfile(input){
    const id = String(input.profileId || boundProfile?.id || '');
    if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error('请选择比特窗口');
    if (boundProfile && id !== boundProfile.id) throw new Error('请为其他比特配置另开上架窗口');
    return id;
  }
  register('open-bit',async input=>{
    const id=selectedProfile(input);
    if(connecting)throw new Error('当前窗口正在连接');
    connecting=true;
    let release;
    try{
      release=await claimProfile(id);
      const bit=await bitService();
      const windows=await bit.listWindows();
      if(!windows.some(w=>w.id===id))throw new Error('找不到这个比特窗口');
      const ports=await bit.ports();
      const saved=(await store.read()).vendor.profileId;
      if(boundProfile&&saved&&saved!==id)throw new Error('当前工作区的比特窗口已变化');
      // An explicit open never starts login recovery or takes ownership of a user's browser.
      const existing=ports[id];
      const port=existing||await bit.open(id,CHANNEL_URL);
      if(!uniquePort(existing?ports:await bit.ports(),id,port))throw new Error('无法确认对应比特窗口，请刷新后核对');
      return {alreadyOpen:!!existing};
    }finally{release?.();connecting=false;}
  });
  register('vendor-connect', async input => {
    requireConnectionIdle();
    const id=selectedProfile(input);
    connecting=true;
    let session,unclaim,connected=false;
    try {
      await carrierPreparation.stop();
      carrierPreparation.reset();
      unclaim=await claimProfile(id);
      const before=await store.read();
      if(boundProfile&&before.vendor.profileId&&before.vendor.profileId!==id)throw new Error('当前工作区的比特窗口已变化');
      const bit = await bitService();
      const [windows,ports] = await Promise.all([bit.listWindows(),bit.ports()]);
      const win = windows.find(x => x.id === id);
      if (!win || !ports[id]) throw new Error('请先打开所选比特窗口，并登录聚水潭');
      if(!uniquePort(ports,id,ports[id]))throw new Error('比特窗口端口冲突，请重新读取登录');
      session = await VendorSession.open(ports[id]);
      const auth = {token:session.token,gwfp:session.env.gwfp,version:session.env.version || '',
        accountKey:session.account.key,companyKey:session.account.companyKey};
      const shops = await listShops(auth,session.fetch.bind(session));
      const name = profileName(win),oldAccount=vendorAccountKey(store,before);
      const original=before.remote?.workerToken&&before.remote.profileId===id?before.remote.accountKey:'';
      const duplicate=await duplicateLogin(peerStores(),store,id,auth.accountKey);
      const changing=before.vendor.profileId===id&&oldAccount&&oldAccount!==auth.accountKey;
      if((changing&&original!==auth.accountKey)||duplicate&&oldAccount!==auth.accountKey){
        if(!await confirmAccountChange?.({name,shops,paired:!!original&&original!==auth.accountKey,duplicate}))
          throw new Error('已保留原账号，请在对应比特窗口确认登录后再读取');
        const current=await VendorSession.open(ports[id]);
        try{if(current.account.key!==auth.accountKey||current.token!==auth.token)throw new Error('登录已变化，请重新读取');}
        finally{current.close();}
      }
      bit.resetCache();
      if(!uniquePort(await bit.ports(),id,ports[id]))throw new Error('比特窗口连接已变化，请重新读取登录');
      await shopDirectory.seed(auth,shops);
      const encrypted = store.encrypt(JSON.stringify(auth));
      await store.update(state => {
        assertWindow(state,windowBinding(before));
        if(state.vendor.secret!==before.vendor.secret||state.remote?.workerId!==before.remote?.workerId||
          state.remote?.accountKey!==before.remote?.accountKey)throw new Error('账号连接已变化，请重新读取');
        const old = state.vendor.secret ? state.vendor.profileId : '';
        state.vendor = {profileId:id,profileName:name,secret:encrypted,
          revision:old!==id || oldAccount!==auth.accountKey ? randomUUID() : (state.vendor.revision||randomUUID())};
        if (old !== id || oldAccount !== auth.accountKey) {
          if(original&&oldAccount===original)state.pairedSelectionV1={accountKey:original,selected:state.selected};
          state.selected=original&&auth.accountKey===original&&state.pairedSelectionV1?.accountKey===original?
            state.pairedSelectionV1.selected:{shopIds:[],groupId:'',freightByShop:{},shopSettings:{}};
          if(original===auth.accountKey)delete state.pairedSelectionV1;
        }
        else state.selected.shopIds=(state.selected.shopIds || []).filter(id=>shops.some(shop=>shop.enabled && shop.id===id));
        delete state.selected.shopId;
      });
      await loginRecovery.manualLogin(id,auth);
      if(original&&original!==auth.accountKey&&before.remote.enabled)onReportingIssue('mismatch',{profileId:id,profileName:name});
      if(original===auth.accountKey)remoteAgent.lastCatalog=0;
      void sessionObserver?.observe('valid',{profileId:id,accountKey:auth.accountKey}).catch(()=>{});
      prepared=null;
      connected=true;
      return {shops,profileName:name,config:await config()};
    } finally { session?.close();unclaim?.();connecting=false;if(connected){retryResumeNow();startCarrierPreparation();
      if(!awaitingRemote()&&autoEnrollment&&remoteAgent){remoteAgent.nextEnrollment=0;void remoteAgent.tick();}} }
  });
  register('auto-login',async input=>{
    if(connecting)throw new Error('正在读取聚水潭登录，请稍后');
    connecting=true;
    try{await loginRecovery.configure(input||{});}finally{connecting=false;}
    void loginRecovery.checkExpired();
    return config();
  });
  register('shops', async (input,event) => {const auth=await vendorAuth({requireUsable:true});
    if(!reviewMode)try{queueFeedback(await cloudClient(),auth.accountKey,[],event.sender);}catch{}
    return withVendorFetcher(auth,fetcher=>shopDirectory.get(auth,fetcher,{force:input?.force===true}));});
  register('previous', async () => {
    if(reviewMode)return null;
    if(runner || preflightRunning || starting || autoResumePending)return null;
    const auth=await vendorAuth({requireUsable:true});
    const {vendor}=await store.read();
    const release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey});
    try {
      return await withVendorFetcher(auth,async fetcher=>{
        const directory=directoryFor(auth.accountKey),job=await recoverPrevious({directory,
          api:new VendorApi(auth,fetcher),accountKey:auth.accountKey});
        try {const lock=await remoteCarrierLock(auth,vendor.profileId);
          await releaseResolvedCarrierLeases({directory,job,accountKey:auth.accountKey,lock});}catch{}
        return visibleJob(job,auth.accountKey);
      });
    } finally { release(); }
  });
  async function shopMetadata(input,read){
    if(input.windowBinding)assertWindow(await store.read(),input.windowBinding);
    const auth=await vendorAuth({requireUsable:true});
    return withVendorFetcher(auth,async fetcher=>{
      const shops=await shopDirectory.get(auth,fetcher,{required:[input.shopId]});
      if (!shops.some(shop => shop.enabled && shop.id === String(input.shopId || ''))) throw new Error('请选择当前账号下的可用店铺');
      return read(auth,String(input.shopId),fetcher);
    });
  }
  register('freight',input=>shopMetadata(input,listFreight));
  register('brand-options',input=>shopMetadata(input,async(auth,shopId,fetcher)=>{
    const path=input.categoryData||[];
    if(!input.leaf)return (await categoryTree(auth,shopId,path.at(-1)??'0',fetcher)).items.filter(item=>item.enabled);
    const brands=await new VendorApi(auth,fetcher,undefined,{readOnly:true}).authorizedBrands(shopId,path);
    return brands.map(row=>({id:row.brandId,name:row.brandName}));
  }));
  register('cloud-connect', async input => {
    requireConnectionIdle();
    // A remote claim may already be awaiting a heartbeat or network response.
    // Do not switch libraries until that operation has settled.
    if(remoteAgent?.ticking)throw new Error('远程任务连接处理中，请稍后');
    connecting=true;
    try {
      const current = await store.read();
      const base = String(input.base || '').trim();
      if(storeChecks&&!String(input.token||'').trim()&&base.replace(/\/+$/,'')!==current.cloud.base)
        throw new Error('商品库地址已变化，请重新填写密钥');
      const token = String(input.token || '').trim() || store.decrypt(current.cloud.secret);
      const cloud = new CloudClient(base, token);
      const groups = await cloud.groups();
      const secret = store.encrypt(token);
      await store.update(state => {
        if(state.cloud.base!==cloud.base){
          for(const settings of Object.values(state.selected.shopSettings||{}))settings.groupId='';
          state.selected.groupId='';
        }else if(!groups.some(g=>g.id===state.selected.groupId))state.selected.groupId='';
        state.cloud={base:cloud.base,secret};
      });
      prepared=null;
      return {groups,config:await config()};
    } finally { connecting=false;retryResumeNow(); }
  });
  register('groups', async () => (await cloudClient()).groups());
  register('products', async input => (await cloudClient()).products(input));
  register('select', async input => {
    if(connecting)throw new Error('正在读取聚水潭登录，请稍后');
    const shopIds=Array.isArray(input.shopIds)?[...new Set(input.shopIds.map(String))]:[];
    const groupId = String(input.groupId || '');
    if (shopIds.length>100 || shopIds.some(id=>!/^\d+$/.test(id))) throw new Error('店铺无效');
    if (groupId && !/^[a-f0-9-]{36}$/i.test(groupId)) throw new Error('分组无效');
    await store.update(state => {
      assertWindow(state,input.windowBinding);
      state.selected={...state.selected,shopIds,groupId};delete state.selected.shopId;
    });
    if(!preflightRunning&&!starting)prepared=null;
    return true;
  });
  register('shop-settings', async input => {
    if(connecting)throw new Error('正在读取聚水潭登录，请稍后');
    const shopId=String(input.shopId || ''), freightId=String(input.freightId ?? ''),groupId=String(input.groupId || '');
    const count=String(input.count ?? '').trim(),saleType=String(input.saleType??'');
    if (!/^\d+$/.test(shopId) || (freightId && !/^\d+$/.test(freightId))) throw new Error('运费模板无效');
    if (groupId && !/^[a-f0-9-]{36}$/i.test(groupId)) throw new Error('商品库分组无效');
    if (count && (!/^\d+$/.test(count) || Number(count)<1 || !Number.isSafeInteger(Number(count)))) throw new Error('发布数量无效');
    if(saleType&&!['0','1','2'].includes(saleType))throw new Error('请选择上架方式');
    await store.update(state => {
      assertWindow(state,input.windowBinding);
      state.selected.shopSettings ||= {};
      const choice=Object.hasOwn(input,'shopBrand')?input.shopBrand:state.selected.shopSettings[shopId]?.shopBrand;
      state.selected.shopSettings[shopId]={groupId,freightId,count,saleType,...brandFields(choice)};
    });
    if(!preflightRunning&&!starting)prepared=null;
    return true;
  });
  register('check-group', async (input,event) => {
    requireIdle();
    const targets=Array.isArray(input.targets)?input.targets:[];
    validateListingTargets(targets);
    preflightRunning=true;preflightCancelled=false;preflightController=new AbortController();prepared=null;
    let transport,release,cloud,auth,unsent=[];
    const results=[],verification={};
    const flush=()=>{if(cloud&&auth&&unsent.length){queueFeedback(cloud,auth.accountKey,checkReports(unsent,undefined,{accountKey:auth.accountKey}),event.sender);unsent=[];}};
    try {
      await carrierPreparation.stop();
      cloud=await cloudClient();auth=await vendorAuth({requireUsable:true,signal:preflightController.signal});
      const {vendor,selected}=await store.read();
      release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey,accountKey:auth.accountKey,
        shopIds:targets.map(t=>String(t.shopId))});
      transport=await vendorFetcher(auth,{verification,isCancelled:()=>preflightCancelled,
        onVerification:(state,observedAuth)=>{observeVerification(state,observedAuth||auth,vendor.profileId);if(!event.sender.isDestroyed())event.sender.send('publisher:verification',{state});}});
      const fetcher=transport.fetcher,[shops,groups]=await Promise.all([listShops(auth,fetcher),cloud.groups()]);
      const pools=new Map();
      const inspector=new ListingInspector({cloud,auth,vendor:new VendorApi(auth,fetcher),fetcher,
        cancelled:()=>preflightCancelled});
      for(const target of targets){
        if(preflightCancelled)throw new Error('已停止');
        const shop=shops.find(s=>s.enabled&&s.id===String(target.shopId)),groupId=String(target.groupId);
        if(!shop)throw new Error('所选店铺不在当前聚水潭账号中');
        if(!groups.some(group=>group.id===groupId))throw new Error(shop.name+'的商品库分组不可用');
        let pool=pools.get(groupId);
        if(!pool){
          pool=[];let offset=0,total=null;
          for(;;){
            if(preflightCancelled)throw new Error('已停止');
            const page=await cloud.products({groupId,offset,limit:200});
            if(total===null)total=page.total;
            else if(total!==page.total)throw new Error('商品库分组内容发生变化，请重新检查');
            pool.push(...page.items.map(row=>row.id));
            if(!page.items.length||offset+page.items.length>=total)break;
            offset+=page.items.length;
          }
          if(new Set(pool).size!==total)throw new Error('商品库分组内容发生变化，请重新检查');
          pools.set(groupId,pool);
        }
        const history=await inspector.loadHistory(pool);
        const result={shopId:shop.id,shopName:shop.name,groupId,reports:[]};results.push(result);
        await inspectListingSet({inspector,target:{shop,groupId,productIds:pool,...brandFields(selected?.shopSettings?.[shop.id]?.shopBrand)},productIds:pool,history,cancelled:()=>preflightCancelled,
          onProgress:value=>{if(!event.sender.isDestroyed())event.sender.send('publisher:progress',value);},
          onResult:report=>{
          result.reports.push(report);unsent.push({shopId:shop.id,shopName:shop.name,groupId,reports:[report]});
          if(unsent.length>=25)flush();
        }});
      }
      return {results:results.map(row=>({...row,reports:row.reports.map(({sourceEvidence,...report})=>report)}))};
    } catch(error) {
      if(!results.length)throw error;
      return {results:results.map(row=>({...row,reports:row.reports.map(({sourceEvidence,...report})=>report)})),
        stopped:preflightCancelled,error:preflightCancelled?'已停止':safeMessage(error)};
    } finally {try{flush();}finally{transport?.close();release?.();preflightRunning=false;preflightController=null;startCarrierPreparation();}}
  });
  register('preflight', async (input,event) => {
    requireIdle();
    if(autoResumePending)throw new Error('上次任务正在等待自动恢复，请先停止该任务');
    if(!validSaleType(input.saleType))throw new Error('请选择上架方式');
    if(input.allowRepeat!==undefined && typeof input.allowRepeat!=='boolean')throw new Error('重复上架设置无效');
    if(input.stream!==undefined && typeof input.stream!=='boolean')throw new Error('检查模式无效');
    const targets=Array.isArray(input.targets)?input.targets:[];
    const candidates=input.candidates && typeof input.candidates==='object'?input.candidates:{};
    const closure=event.remoteTask?input.closure:undefined;
    validateListingTargets(targets,{freight:true});
    preflightRunning=true;preflightCancelled=false;preflightController=new AbortController();
    prepared=null;
    let transport,release,cloud,auth,unsent=[];
    const verification={};
    const ensureRunning=()=>{if(preflightCancelled)throw new Error('已停止');};
    const flush=()=>{if(cloud&&auth&&unsent.length){queueFeedback(cloud,auth.accountKey,checkReports(unsent,undefined,{accountKey:auth.accountKey}),event.sender);unsent=[];}};
    try {
      await carrierPreparation.stop();
      cloud=await cloudClient();assertClosureSource(closure,cloud);
      if(event.remoteTask)assertExpectedLibrary(input.expectedLibraryBase,cloud);
      auth=await vendorAuth({requireUsable:true,signal:preflightController.signal});
      const {vendor,selected}=await store.read();
      const directory=directoryFor(auth.accountKey);
      release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey,accountKey:auth.accountKey,shopIds:targets.map(t=>String(t.shopId))});
      ensureRunning();
      transport=await vendorFetcher(auth,{verification,isCancelled:()=>preflightCancelled,
        onVerification:(state,observedAuth)=>{observeVerification(state,observedAuth||auth,vendor.profileId);if(!event.sender.isDestroyed())event.sender.send('publisher:verification',{state});}});
      const fetcher=transport.fetcher,shops=await listShops(auth,fetcher);
      const previous=reviewMode?null:await recoverPrevious({directory,api:new VendorApi(auth,fetcher),accountKey:auth.accountKey});
      const sharedCarrierLock=await remoteCarrierLock(auth,vendor.profileId);
      await releaseResolvedCarrierLeases({directory,job:previous,accountKey:auth.accountKey,lock:sharedCarrierLock});
      const accountJobs=readAccountJobs(directory,auth.accountKey).map(item=>item.job);
      const allPending=pendingTasks({accountKey:auth.accountKey,tasks:[],pendingTasks:accountJobs.flatMap(pendingTasks)});
      const relatedPending=allPending.filter(task=>sameAccount(task,auth.accountKey));
      const previousForAccount=visibleJob(previous,auth.accountKey)||visibleJob({accountKey:auth.accountKey,tasks:allPending},auth.accountKey);
      const history=[previousForAccount,...accountJobs,...retryBackupJobs(directory,auth.accountKey)]
        .filter(job=>!job?.receiptScope||job.receiptScope.libraryBase===cloud.base);
      const completed=completedHistory(history,auth.accountKey);
      let locks={unknown:false,keys:[]};
      if(relatedPending.length){
        const template=JSON.parse(fs.readFileSync(templatePath,'utf8'));
        locks=await pendingLocks({tasks:relatedPending,cloud,template});
        if(locks.unknown)return {blocked:true,previous:previousForAccount};
      }
      const sameLibraryPending=relatedPending.filter(task=>!task.receipt?.scope||task.receipt.scope.libraryBase===cloud.base);
      const plan=await selectListingPlan({targets,shopSettings:event.localTask?null:selected?.shopSettings||{},
        candidates,closure,shops,cloud,completed,relatedPending:sameLibraryPending,
        readFreight:shopId=>listFreight(auth,shopId,fetcher),allowRepeat:input.allowRepeat===true,
        deferFreight:input.stream===true,remoteHistory:await sharedListingHistory(auth,vendor.profileId,cloud.base),ensureRunning});
      if(!plan)return {blocked:true,previous:previousForAccount};
      if(event.remoteTask&&plan.reduce((sum,target)=>sum+target.productIds.length,0)>10000)
        throw new Error('单次远程任务最多处理 10000 条商品，请拆分任务');
      if(input.stream===true){
        // Reserve the exact selection, but inspect each item in the worker
        // immediately before submission instead of waiting for the whole set.
        const results=streamListingResults(plan);
        prepared={id:randomUUID(),plan,results,allowRepeat:input.allowRepeat===true,libraryBase:cloud.base,streamChecks:true,saleType:input.saleType,accountKey:auth.accountKey,
          profileId:vendor.profileId,journalRevision:journalRevision(directory),pendingTasks:allPending,
          completedTasks:completed,pendingLocks:locks,verification,closure};
        return {planId:prepared.id,results};
      }
      const inspector=new ListingInspector({cloud,auth,vendor:new VendorApi(auth,fetcher),fetcher,
        cancelled:()=>preflightCancelled});
      const results=[];
      for(const target of plan){
        ensureRunning();
        const reports=await inspectListingSet({inspector,target,productIds:target.productIds,cancelled:()=>preflightCancelled,
          onProgress:value=>{if(!event.sender.isDestroyed())event.sender.send('publisher:progress',value);},
          onResult:report=>{
          unsent.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[report]});
          if(unsent.length>=25)flush();
        }});
        results.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports});
      }
      ensureRunning();prepared={id:randomUUID(),plan,results,allowRepeat:input.allowRepeat===true,libraryBase:cloud.base,saleType:input.saleType,accountKey:auth.accountKey,
        profileId:vendor.profileId,journalRevision:journalRevision(directory),pendingTasks:allPending,
        completedTasks:completed,pendingLocks:locks,verification};
      // Internal lookup evidence is passed to the worker, not the renderer.
      const publicResults=results.map(result=>({...result,reports:result.reports.map(({sourceEvidence,...report})=>report)}));
      return {planId:prepared.id,results:publicResults};
    } finally {try{flush();}finally{transport?.close();release?.();preflightRunning=false;preflightController=null;}}
  });
  register('start', async (input,event) => {
    requireIdle();
    if(autoResumePending)throw new Error('上次任务正在等待自动恢复，请先停止该任务');
    resumeCancelled=false;
    if(!prepared || String(input.planId||'')!==prepared.id)throw new Error('请重新检查当前商品');
    if(!prepared.results.some(result=>result.reports.some(report=>!report.issues.length)))throw new Error('没有通过检查的商品');
    starting=true;startCancelled=false;startController=new AbortController();
    let transport, release;
    try {
      await carrierPreparation.stop();
      const auth=await vendorAuth({requireUsable:true,signal:startController.signal}),cloud=await cloudClient();
      assertClosureSource(prepared.closure,cloud);
      assertExpectedLibrary(prepared.libraryBase,cloud);
      const connectedState=await store.read(),{vendor}=connectedState;
      if(auth.accountKey!==prepared.accountKey || vendor.profileId!==prepared.profileId){prepared=null;throw new Error('聚水潭账号已切换，请刷新店铺后重新选择');}
      const sharedCarrierLock=await remoteCarrierLock(auth,vendor.profileId);
      if(startCancelled){prepared=null;return {started:false,stopped:true};}
      release=publishCoordinator.acquireBatch({profileId:vendor.profileId,companyKey:auth.companyKey,accountKey:auth.accountKey,
        shopIds:prepared.plan.map(target=>target.shop.id)});
      const accountDirectory=directoryFor(auth.accountKey);
      if(journalRevision(accountDirectory)!==prepared.journalRevision){prepared=null;throw new Error('上架记录已更新，请重新检查');}
      const localTaskId=String(prepared.localTaskId||(reviewMode?prepared.remoteTaskId:'')||'');
      if(reviewMode&&!localTaskId)throw new Error('请通过店铺任务新建上架');
      if(localTaskId&&!/^[a-f0-9]{32}$/.test(localTaskId))throw new Error('店铺任务无效');
      const directory=localTaskId?path.join(accountDirectory,'remote-jobs',localTaskId):accountDirectory;
      if(localTaskId&&fs.existsSync(path.join(directory,'publisher-job.json')))
        throw Object.assign(new Error('店铺任务已有记录，结果待确认'),{requiresReview:true});
      transport=await vendorFetcher(auth,{verification:prepared.verification,isCancelled:()=>startCancelled||!!runner?.stopRequested,
        onVerification:(state,observedAuth)=>{observeVerification(state,observedAuth||auth,vendor.profileId);if(!event.sender.isDestroyed())event.sender.send('publisher:verification',{state});}});
      if(startCancelled){prepared=null;return {started:false,stopped:true};}
      const template=JSON.parse(fs.readFileSync(templatePath,'utf8'));
      const carrierCandidates=carrierPreparationEnabled?
        await carrierPreparation.ensureFirstPage(auth.accountKey,new VendorApi(auth,transport.fetcher),startController.signal):null;
      if(startCancelled){prepared=null;return {started:false,stopped:true};}
      await refreshListingHistory(prepared,await sharedListingHistory(auth,vendor.profileId,cloud.base));
      if(startCancelled){prepared=null;return {started:false,stopped:true};}
      const chosen=prepared;prepared=null;
      chosen.receiptScope=receiptScope({state:connectedState,accountKey:auth.accountKey,libraryBase:cloud.base,
        source:chosen.remoteTaskId&&!chosen.localTaskId?'remote':'desktop'});
      if(carrierPreparationEnabled){chosen.carrierCandidates=carrierCandidates;chosen.requirePreparedCarriers=true;}
      launchPrepared({chosen,sender:event.sender,auth,cloud,vendor,transport,release,template,sharedCarrierLock,directory});
      transport=null;release=null;
      return {started:true};
    } finally {transport?.close();release?.();starting=false;startController=null;if(!runner)startCarrierPreparation();}
  });
  register('stop', async () => {
    resumeCancelled=true;
    if(resumeTimer){clearTimeout(resumeTimer);resumeTimer=null;}
    if(preflightRunning){preflightCancelled=true;preflightController?.abort();}
    if(starting){startCancelled=true;startController?.abort();}
    if(runner){if(typeof runner.stopJob==='function')runner.stopJob('initial');else runner.stop();}
    if(autoResumePending&&!runner&&!starting)await markSavedJobStopped();
    const stopping=!!(runner||preflightRunning||starting||autoResumePending);
    if(!runner&&!starting){autoResumePending=false;resumeNotice(remoteSender,'stopped','已停止自动恢复');}
    return {stopping};
  });

  register('store-tasks',async()=>{const [local,remote]=await Promise.all([localTasks.list(),remoteTaskView.list()]);return [...local,...remote];});
  register('store-start',async(input,event)=>{
    if(connecting)throw new Error('正在读取聚水潭登录，请稍后');
    const targets=Array.isArray(input.targets)?input.targets:[];
    validateListingTargets(targets,{freight:true});
    if(input.allowRepeat!==undefined&&typeof input.allowRepeat!=='boolean')throw new Error('重复上架设置无效');
    for(const target of targets){
      const mode=target.saleType??input.saleType;
      if(!['0','1','2'].includes(String(mode??''))||!validSaleType(Number(mode)))throw new Error('请选择上架方式');
      const count=String(target.count??'');
      if(count&&(!/^\d+$/.test(count)||!Number.isSafeInteger(Number(count))||Number(count)<1))throw new Error('发布数量无效');
    }
    // Old Mac renderers and interrupted previews must never turn into a publication.
    const publish=!checks&&(!storeChecks||input.publish===true);
    const accepted=await localTasks.start({targets,publish,saleType:Number(input.saleType),allowRepeat:input.allowRepeat===true,windowBinding:input.windowBinding},event.sender);
    if(publish&&accepted.tasks.length)startReporting();
    return accepted;
  });
  register('store-stop',async(input,event)=>{
    const taskId=String(input.taskId||''),state=await store.read();
    assertWindow(state,input.windowBinding);
    if(state.localStoreTasks?.[taskId])return localTasks.stop(taskId,event.sender);
    const remote=await remoteTaskView.item(taskId);
    if(!remote)throw new Error('找不到当前窗口的店铺任务');
    if(remote.targets.length!==1)throw new Error('该旧版远程批次包含多家店，请在远程接口停止整个批次');
    if(!remoteAgent?.stopByUi(taskId))throw new Error('远程任务未在本机运行，请查看结果');
    event.sender.send('publisher:store-task',{id:taskId,shopId:remote.targets[0].shopId,status:'stopping',source:'remote',independent:true});
    return {stopping:true};
  });
  register('store-result',async input=>{
    const state=await store.read(),taskId=String(input.taskId||'');
    const item=state.localStoreTasks?.[taskId]||await remoteTaskView.item(taskId);
    if(!item||item.profileId!==String(state.vendor?.profileId||''))throw new Error('找不到当前窗口的店铺任务');
    const auth=await vendorAuth({refresh:false});
    if(item.accountKey!==auth.accountKey)throw new Error('聚水潭账号已切换');
    if(item.checkOnly){
      if(!storeChecks)throw new Error('当前版本无法读取本机预检记录');
      return storeChecks.result(item);
    }
    const directory=directoryFor(auth.accountKey),files=[path.join(directory,'remote-jobs',taskId,'publisher-job.json'),path.join(directory,'publisher-job.json')];
    let job;for(const file of files){try{
      const candidate=JSON.parse(fs.readFileSync(file,'utf8'));if(candidate.remoteTaskId===taskId){job=candidate;break;}
    }catch(error){if(error.code!=='ENOENT')throw new Error('店铺任务记录无法读取');}}
    if(!job)return {status:item.status,error:item.message||'',tasks:[]};
    if(job.accountKey!==auth.accountKey||job.remoteTaskId!==taskId)throw new Error('店铺任务记录不匹配');
    return {status:job.status,stopReason:job.stopReason||null,tasks:job.tasks||[]};
  });

  remoteAgent=createWorkspaceRemoteAgent({store,vendorAuth,cloudClient,withVendorFetcher,requireLibrary:!!storeChecks,
    onFreightIssue:issue=>loginEvents.append({event:'freight_query_failed',...issue}),
    listAvailableShops:(auth,fetcher)=>shopDirectory.get(auth,fetcher),
    directoryFor,handlers,getPrepared:()=>prepared,getSender:()=>remoteSender,appendRemote,recoverRemote,stopTask:stopRemoteTask,
    canClaim:()=>!checks&&!pairing&&!awaitingRemote()&&!loginRecovery.switchingWindow&&!connecting&&!preflightRunning&&!starting&&!autoResumePending&&!feedbackDelivery.unstaged.size&&(!runner||typeof runner.add==='function'),
    isConnecting:()=>connecting,
    busyShops:()=>accountContext?publishCoordinator.busyShops(accountContext.vendor.profileId):[],
    isBusy:()=>taskBusy()||loginRecovery.switchingWindow,
    onLocalTask:value=>{void storeProgress.task(value).catch(()=>{});return remoteTaskView.record(value);},
    onLocalProgress:(id,value,origin)=>{void storeProgress.progress(id,value,origin).catch(()=>{});return remoteTaskView.progress(id,value);},
    options:{onReportingIssue,...remoteAgentOptions,activity:watchdogActivity,newTasksOnly:!!reviewMode,...(autoEnrollment?{enroll:enrollWindow,
      ensureInstallation:target=>autoEnrollment.ensureBound(target),onInstallationStatus:status=>{
        if(remoteSender&&!remoteSender.isDestroyed())remoteSender.send('publisher:remote-state',{installationStatus:status});
      }}:{})}});
  register('remote-pair',async input=>{
    if(awaitingRemote())throw new Error('远程调用尚未启用');
    requireConnectionIdle();
    pairing=true;
    try{
      const before=await store.read();
      assertWindow(before,input.windowBinding);
      if(storeChecks){
        if(!input.windowBinding)throw new Error('请确认当前窗口后配对');
        if(!before.cloud?.secret)throw new Error('请先连接商品库');
        if(pairedWindow(before))throw new Error('当前窗口已有配对，请刷新设置');
      }
      await vendorAuth({refresh:true});
      await vendorAuth({requireUsable:true});
      assertWindow(await store.read(),windowBinding(before));
      await remoteAgent.pair(storeChecks?DEFAULT_REMOTE_BASE:input.base||DEFAULT_REMOTE_BASE,input.pairCode);
      return config();
    }finally{pairing=false;}
  });
  register('remote-enable',async input=>{
    if(awaitingRemote())throw new Error('远程调用尚未启用');
    requireConnectionIdle();if(typeof input.enabled!=='boolean')throw new Error('远程设置无效');
    await remoteAgent.setEnabled(input.enabled,input.windowBinding);return config();
  });
  register('remote-status',config);
  register('enable-new',async input=>{
    requireConnectionIdle();
    const state=await store.read();
    if(!awaitingRemote()||!remoteSender||remoteClosed||!state.vendor.secret||!state.vendor.profileId||
      input.profileId!==state.vendor.profileId||input.accountVersion!==(state.vendor.revision||'')||
      (boundProfile&&boundProfile.id!==state.vendor.profileId))throw new Error('请先确认当前窗口的登录');
    if(state.remote?.active || Object.keys(state.remote?.activeTasks||{}).length)
      throw new Error('有远程任务待核对');
    const binding=reviewBinding();
    if(!binding)throw new Error('窗口绑定待核对，请重新读取登录');
    if(state.remote?.workerToken&&!state.remote.enabled)await remoteAgent.setEnabled(true,windowBinding(state));
    if(binding!==reviewBinding())throw new Error('窗口绑定已变化，请重新读取登录');
    confirmed=binding;
    startRemoteServices();
    return config();
  });
  function startReporting(){
    receiptDelivery.start();
    storeProgress.start();
  }
  function startRemoteServices(){
    startReporting();
    if(reviewMode)remoteAgent.start();
    else void resumeSavedJob(remoteSender).finally(()=>{remoteAgent.start();startCarrierPreparation();void localTasks.resume(remoteSender).catch(()=>{});});
    if(carrierPreparationEnabled&&!carrierTimer){carrierTimer=setInterval(startCarrierPreparation,30*60*1000);carrierTimer.unref?.();}
  }

  return {handlers, get hasUnstagedFeedback(){return feedbackDelivery.unstaged.size>0;},
    get confirmedBinding(){return confirmed&&confirmed===reviewBinding()?confirmed:'';},
    get busy(){return !!(runner || preflightRunning || starting || localTasks.busy ||
      remoteAgent?.executions?.size || (remoteAgent?.quiescing&&remoteAgent?.ticking));},
    stop:async()=>{remoteAgent.stopAllByUi();await localTasks.stopAll(remoteSender);return handlers.get('stop')();},startRemote:sender=>{
      remoteSender=sender;resumeCancelled=false;remoteClosed=false;
      // Local use and session checks do not require permission to receive AI tasks.
      sessionObserver?.start();
      loginRecovery.start();
      if(storeChecks)void localTasks.finishInterrupted(sender).catch(()=>{});
      if(!checks&&!awaitingRemote())startRemoteServices();
    },
    closeRemote:()=>{resumeCancelled=true;remoteClosed=true;loginRecovery.close();try{sessionObserver?.close();}catch{}if(resumeTimer)clearTimeout(resumeTimer);resumeTimer=null;
      receiptDelivery.close();const drained=Promise.all([storeProgress.close(),feedbackDelivery.tail]);remoteAgent.stopAllByUi();remoteAgent.close();
      if(carrierTimer)clearInterval(carrierTimer);carrierTimer=null;void carrierPreparation.close();return drained;}};
}
