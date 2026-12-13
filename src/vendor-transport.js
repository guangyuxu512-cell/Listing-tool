import {VendorSession} from './vendor.js';
import {setTimeout as delay} from 'node:timers/promises';
import {DETAIL_PATH,detailIds,verificationRequired} from './verification-wait.js';
import {authHeaders} from './shops.js';
import {retryableRead,withSignal,withCancellation} from './vendor-pacer.js';
import {reserveLoginObservation,markExpiredLogin,markLoginObservationUnknown} from './login-recovery.js';
import {identity} from './live-fetch.js';
import {persistLiveAuth} from './vendor-refresh.js';

async function loginExpired(response,{signal,timeoutMs=90000}={}){
  if(response.status===401)return true;
  if(!response.ok)return false;
  let timer,abort;
  try{
    const parsing=Promise.resolve().then(()=>response.clone().json()).then(value=>String(value?.code)==='1006',()=>false);
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(
      new Error('聚水潭响应读取超时'),{code:'VENDOR_NETWORK'})),timeoutMs);});
    const cancelled=new Promise((_,reject)=>{
      abort=()=>reject(Object.assign(new Error('请求已中断'),{code:signal?.reason?.name==='TimeoutError'?'VENDOR_NETWORK':'STOPPED'}));
      if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
    });
    return await Promise.race([parsing,timeout,cancelled]);
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}

async function needsDetailBrowser(url,options,response) {
  if(options.method!=='POST'||!response.ok)return false;
  try {
    const target=new URL(typeof url==='string'?url:url.url);
    if(target.origin!=='https://gyl.scm121.com'||target.pathname!==DETAIL_PATH||!detailIds(options.body))return false;
    const result=await response.clone().json();
    return result?.success!==true&&['10209998','1020200'].includes(String(result?.code));
  } catch {return false;}
}

async function detailResultCode(response){
  try{
    const result=await response.clone().json();
    return result?.success===true?'ok':String(result?.code||'unknown');
  }catch{return 'unknown';}
}

// Normal requests use the saved account. Specific detail failures fall back to
// the same account's browser, which can read the current product context.
export function createVendorFetcher({store,bitService,vendorPacer,runSliderAttempt,notifyVerificationFailure,
  openSession=port=>VendorSession.open(port),fetchDirect=(url,options)=>fetch(url,options),recoverLogin,currentLogin,onSessionStatus,
  mayAutoVerify=async()=>true,waitForWrite=async()=>{},responseCheckTimeoutMs=2000,
  failureScenes=null,recordDetailOutcome=()=>{},saveLiveAuth=persistLiveAuth,windowRelease}){
  return async (auth,{onVerification,isCancelled,verification}={})=>{
    const canVerify=typeof onVerification==='function';
    let vendor;
    try{vendor=(await withCancellation(store.read(),undefined,isCancelled)).vendor||{};}
    catch(error){
      if(error?.beforeRequest)throw error;
      throw Object.assign(new Error('聚水潭登录信息无法读取，未发送'),{code:'AUTH',beforeRequest:true,cause:error});
    }
    const verificationAllowed=async()=>{
      try{return await mayAutoVerify(vendor?.profileId,auth.accountKey)===true;}catch{return false;}
    };
    let session,opening,closed=false;
    const isWrite=(url,options)=>{
      try{return new URL(typeof url==='string'?url:url.url).origin==='https://gyl.scm121.com'&&!retryableRead(url,options);}
      catch{return false;}
    };
    const waitForPermission=(url,options)=>isWrite(url,options)?waitForWrite({profileId:vendor.profileId,
      accountKey:auth.accountKey,signal:options.signal,isCancelled:()=>closed||!!isCancelled?.()}):Promise.resolve();
    async function openForVerification(){
      let candidate;
      const release=await windowRelease?.acquire();
      try {
        // The browser is temporary: open the Bit window only when a
        // verification actually needs it, and close it again when the
        // session ends if this fetcher opened it.
        const bit=await bitService();
        let port=(await bit.ports())[vendor.profileId];
        let openedWindow=false;
        if(!port&&!closed&&!isCancelled?.()&&typeof bit.open==='function'){
          port=await bit.open(vendor.profileId,'about:blank');
          openedWindow=true;
        }
        if(!port||closed||isCancelled?.()){release?.();return null;}
        let instance=await windowRelease?.identify(vendor.profileId,port,openedWindow);
        candidate=await openSession(port);
        if(windowRelease&&!instance)instance=await windowRelease.identify(vendor.profileId,port,openedWindow);
        candidate.openedWindow=openedWindow;
        candidate.windowUse={release,instance,port,readers:0,failed:false};
      }catch(error){
        release?.();
        if(error?.code==='AUTH')throw error;
        return null;
      }
      if(candidate.account.key!==auth.accountKey){
        try{candidate.close();}finally{release?.();}
        throw Object.assign(new Error('聚水潭账号已切换，请重新读取登录'),{code:'AUTH'});
      }
      if(closed||isCancelled?.()){
        try{candidate.close();}finally{release?.();}
        return null;}
      session=candidate;
      session.onVerification=onVerification;
      session.canAutomateVerification=verificationAllowed;
      session.isCancelled=()=>closed||!!isCancelled?.();
      session.verification=verification;
      if(typeof runSliderAttempt==='function')session.runSliderAttempt=page=>runSliderAttempt({port:session.port,targetId:page.targetId});
      session.onVerificationFailure=async(reason,info={})=>{
        let scene=null;
        try{
          scene=await failureScenes?.capture({profileId:vendor.profileId,
            event:reason==='unconfirmed'?'verification_unconfirmed':'verification_blocked',
            gate:'detail_verification',reasonCode:'10209998',page:info.page||null,verdict:info.verdict||null});
        }catch{}
        if(scene)session.sceneCaptured=true;
        return notifyVerificationFailure?.(vendor.profileName,reason,
          scene?{sceneId:scene.sceneId,scenePath:scene.dir,reasonCode:'10209998'}:null);
      };
      return session;
    }
    const closeSession=(confirmed=false)=>{
      const current=session;session=null;opening=null;
      if(!current)return;
      const {release,port,instance}=current.windowUse;
      // Temporary detail tabs are removed asynchronously. Wait for that
      // cleanup before inspecting the window, outside the listing request.
      void (async()=>{
        try{await current.close();}finally{release?.();}
        if(!confirmed)return;
        if(windowRelease)await windowRelease.request({profileId:vendor.profileId,port,instance,reason:'detail_verified'});
        else if(current.openedWindow)await (await bitService()).close?.(vendor.profileId);
      })().catch(()=>{});
    };
    function finishRead(browser,confirmed){
      if(!confirmed)browser.windowUse.failed=true;
      browser.windowUse.readers--;
      if(browser.windowUse.readers===0&&browser===session)closeSession(!browser.windowUse.failed);
    }
    const request=async (url,options={})=>{
      let binding,use,selected;
      for(;;){
        await waitForPermission(url,options);
        let requestVendor;
        try{requestVendor=(await withCancellation(store.read(),options.signal,()=>closed||!!isCancelled?.())).vendor||{};}
        catch(error){
          if(error?.beforeRequest)throw error;
          throw Object.assign(new Error('聚水潭登录信息无法读取，未发送'),{code:'AUTH',beforeRequest:true,cause:error});
        }
        binding=requestVendor.profileId&&requestVendor.secret?
          {profileId:requestVendor.profileId,secret:requestVendor.secret}:null;
        const known=currentLogin?.();
        use=known?.accountKey===auth.accountKey?known:null;
        try{selected=use?{...options,headers:{...options.headers,...authHeaders(use)}}:options;}
        catch(error){throw Object.assign(new Error('聚水潭登录信息无法读取，未发送'),{code:'AUTH',beforeRequest:true,cause:error});}
        if(!isWrite(url,options)||typeof waitForWrite.checkNow!=='function')break;
        try{
          if(waitForWrite.checkNow({profileId:vendor.profileId,accountKey:auth.accountKey})){
            const current=store.readCurrent(),saved=JSON.parse(store.decrypt(current.vendor.secret)),who=identity(saved.token);
            if(who.key!==auth.accountKey)throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH',beforeRequest:true});
            use={...saved,accountKey:who.key,companyKey:who.companyKey};
            binding={profileId:current.vendor.profileId,secret:current.vendor.secret};
            selected={...options,headers:{...options.headers,...authHeaders(use)}};
            break;
          }
        }
        catch(error){
          if(error?.code==='STATE_UPDATE_PENDING')continue;
          if(error?.code==='AUTH')throw error;
          throw Object.assign(new Error('聚水潭登录信息无法读取，未发送'),{code:'AUTH',beforeRequest:true,cause:error});
        }
      }
      let vendorOrigin=false;
      try{vendorOrigin=new URL(typeof url==='string'?url:url.url).origin==='https://gyl.scm121.com';}catch{}
      const notice=(status,observedAuth=use||auth,observedBinding=binding)=>{
        try{Promise.resolve(onSessionStatus?.(status,observedAuth,observedBinding)).catch(()=>{});}catch{}
      };
      const markIfCurrent=async observedAuth=>{
        if(!binding)return null;
        const deadline=Date.now()+5000;
        for(;;){
          try{
            // read() can itself wait on a stuck queued write. Bound each wait
            // and honour cancellation without dropping the observation fence.
            const slice=AbortSignal.timeout(Math.max(1,Math.min(250,deadline-Date.now())));
            const signal=options.signal?AbortSignal.any([options.signal,slice]):slice;
            await withSignal(store.read(),signal);const current=store.readCurrent();
            if(current.vendor?.profileId!==binding.profileId)return null;
            const saved=JSON.parse(store.decrypt(current.vendor?.secret||''));
            if(saved.token!==observedAuth.token)return null;
            markExpiredLogin(binding.profileId,auth.accountKey,current.vendor.secret,saved.token);
            return {profileId:current.vendor.profileId,secret:current.vendor.secret};
          }catch{
            if(Date.now()>=deadline||closed||isCancelled?.()||options.signal?.aborted){
              markLoginObservationUnknown(binding.profileId,auth.accountKey);
              return {unknown:true};
            }
            await delay(50);
          }
        }
      };
      let response;
      if(closed||isCancelled?.()||options.signal?.aborted)
        throw Object.assign(new Error('已停止'),{code:'STOPPED',beforeRequest:true});
      try{response=await fetchDirect(url,selected);}
      catch(error){if(vendorOrigin&&!closed&&!isCancelled?.()&&!options.signal?.aborted)notice('unknown');throw error;}
      let releaseObservation=vendorOrigin&&binding?.profileId&&auth.accountKey?
        reserveLoginObservation(binding.profileId,auth.accountKey):null;
      // Do not hold other stores behind a slow response body indefinitely.
      // The original request still waits for its own normal network deadline;
      // only this temporary observation reservation is time-limited.
      const observationTimer=releaseObservation?setTimeout(()=>{
        releaseObservation?.();releaseObservation=null;
      },responseCheckTimeoutMs):null;
      let releaseHere=true;
      try{
        const expired=vendorOrigin&&(recoverLogin||onSessionStatus)&&await loginExpired(response,
          {signal:options.signal});
        clearTimeout(observationTimer);
        if(expired){
          // A slow 1006 can arrive after the short reservation expired.
          // Re-establish it synchronously before inspecting the current binding.
          if(!releaseObservation&&binding?.profileId&&auth.accountKey)
            releaseObservation=reserveLoginObservation(binding.profileId,auth.accountKey);
          // Hold the synchronous gate while async response parsing/binding
          // checks run. A late response for a replaced Token cannot fence it.
          const currentBinding=await markIfCurrent(use||auth);
          if(currentBinding?.unknown){notice('unknown');return response;}
          notice('expired');
        }else if(vendorOrigin&&response.status===403)notice('unknown');
        if(expired&&recoverLogin&&!closed&&!isCancelled?.()&&!options.signal?.aborted){
          const recovery=Promise.resolve(recoverLogin(use||auth,binding));
          if(retryableRead(url,options)){
            const updated=await withSignal(recovery,options.signal);
            if(updated?.accountKey!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化'),{code:'AUTH'});
            if(options.signal?.aborted||closed||isCancelled?.())return response;
            response=await fetchDirect(url,{...options,headers:{...options.headers,...authHeaders(updated)}});
            if(await loginExpired(response,{signal:options.signal})){
              const updatedBinding=await markIfCurrent(updated);
              if(updatedBinding?.unknown){notice('unknown');return response;}
              notice('expired',updated,updatedBinding||binding);
              if(updatedBinding&&!closed&&!isCancelled?.()&&!options.signal?.aborted){
                const followup=Promise.resolve(recoverLogin(updated,updatedBinding));
                releaseHere=false;void followup.catch(()=>{}).then(()=>releaseObservation?.());
              }
            }
          }else{
            releaseHere=false;
            void recovery.catch(()=>{}).then(()=>releaseObservation?.());
          }
        }
      }finally{clearTimeout(observationTimer);if(releaseHere)releaseObservation?.();}
      const isDetail=(()=>{try{return new URL(typeof url==='string'?url:url.url).pathname===DETAIL_PATH;}catch{return false;}})();
      if(isDetail)recordDetailOutcome({event:'detail_outcome',profileId:binding?.profileId||vendor.profileId||'',
        channel:'direct',code:await detailResultCode(response)});
      if(!canVerify||options.signal?.aborted||closed||isCancelled?.()||!await needsDetailBrowser(url,options,response))return response;
      if(!await verificationAllowed()){
        onVerification?.('waiting');
        throw verificationRequired('登录验证结果待确认，当前窗口任务已暂停');
      }
      opening??=openForVerification();
      const browser=await opening;
      if(!browser||options.signal?.aborted||closed||isCancelled?.())return response;
      browser.windowUse.readers++;
      let verified;
      try{verified=await browser.fetch(url,options);}
      catch(error){
        if(!browser.sceneCaptured){
          try{await failureScenes?.capture({profileId:vendor.profileId,event:'detail_verification_failed',
            gate:'detail_verification',reasonCode:String(error?.code||''),status:String(error?.message||'').slice(0,120)});}catch{}
        }
        finishRead(browser,false);
        throw error;
      }
      const verifiedCode=await detailResultCode(verified);
      recordDetailOutcome({event:'detail_outcome',profileId:vendor.profileId||'',channel:'browser',
        code:verifiedCode});
      // The browser was opened only for this verification. Persist the
      // page's current token/gwfp back to the direct credentials, confirm
      // the same read succeeds directly, then close the browser session so
      // no resident page is left behind. Any failure keeps the verified
      // browser response rather than losing the result.
      try{
        const live=await browser.freshAuth();
        if(live.accountKey===auth.accountKey&&binding?.secret){
          await saveLiveAuth({store,profileId:binding.profileId,expectedSecret:binding.secret,auth:live});
          const recheck=await fetchDirect(url,{...options,headers:{...options.headers,...authHeaders(live)}});
          const recheckCode=await detailResultCode(recheck);
          recordDetailOutcome({event:'detail_outcome',profileId:vendor.profileId||'',
            channel:'direct_recheck',code:recheckCode});
          if(!['10209998','1020200','1006','401'].includes(recheckCode)){
            finishRead(browser,recheckCode==='ok');
            return recheck;
          }
        }
      }catch{}
      finishRead(browser,verifiedCode==='ok');
      return verified;
    };
    const paced=vendorPacer.wrap(request,{retryReads:canVerify,
      isCancelled:()=>!!isCancelled?.(),onCooldown:()=>onVerification?.('cooldown')});
    const fetcher=async(url,options={})=>{await waitForPermission(url,options);return paced(url,options);};
    fetcher.deferNetworkTimeout=paced.deferNetworkTimeout===true;
    return {fetcher,close:()=>{closed=true;closeSession();}};
  };
}
