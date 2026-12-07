import {VendorSession} from './vendor.js';
import {DETAIL_PATH,detailIds} from './verification-wait.js';
import {authHeaders} from './shops.js';
import {retryableRead,withSignal} from './vendor-pacer.js';

async function loginExpired(response){
  if(response.status===401)return true;
  if(!response.ok)return false;
  try{return String((await response.clone().json())?.code)==='1006';}
  catch{return false;}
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

// Normal requests use the saved account. Specific detail failures fall back to
// the same account's browser, which can read the current product context.
export function createVendorFetcher({store,bitService,vendorPacer,runSliderAttempt,notifyVerificationFailure,
  openSession=port=>VendorSession.open(port),fetchDirect=(url,options)=>fetch(url,options),recoverLogin,currentLogin,onSessionStatus}){
  return async (auth,{onVerification,isCancelled,verification}={})=>{
    const canVerify=typeof onVerification==='function';
    const vendor=canVerify?(await store.read()).vendor:null;
    let session,opening,closed=false;
    async function openForVerification(){
      let candidate;
      try {
        const port=(await (await bitService()).ports())[vendor.profileId];
        if(!port||closed||isCancelled?.())return null;
        candidate=await openSession(port);
      }catch(error){
        if(error?.code==='AUTH')throw error;
        return null;
      }
      if(candidate.account.key!==auth.accountKey){
        candidate.close();
        throw Object.assign(new Error('聚水潭账号已切换，请重新读取登录'),{code:'AUTH'});
      }
      if(closed||isCancelled?.()){candidate.close();return null;}
      session=candidate;
      session.onVerification=onVerification;
      session.isCancelled=()=>closed||!!isCancelled?.();
      session.verification=verification;
      if(typeof runSliderAttempt==='function')session.runSliderAttempt=page=>runSliderAttempt({port:session.port,targetId:page.targetId});
      session.onVerificationFailure=reason=>notifyVerificationFailure?.(vendor.profileName,reason);
      return session;
    }
    const request=async (url,options={})=>{
      const requestVendor=(await store.read()).vendor||{};
      const binding=requestVendor.profileId&&requestVendor.secret?
        {profileId:requestVendor.profileId,secret:requestVendor.secret}:null;
      const known=currentLogin?.();
      const use=known?.accountKey===auth.accountKey?known:null;
      const selected=use?{...options,headers:{...options.headers,...authHeaders(use)}}:options;
      let vendorOrigin=false;
      try{vendorOrigin=new URL(typeof url==='string'?url:url.url).origin==='https://gyl.scm121.com';}catch{}
      const notice=status=>{try{Promise.resolve(onSessionStatus?.(status,use||auth,binding)).catch(()=>{});}catch{}};
      let response;
      try{response=await fetchDirect(url,selected);}
      catch(error){if(vendorOrigin&&!closed&&!isCancelled?.()&&!options.signal?.aborted)notice('unknown');throw error;}
      const expired=vendorOrigin&&(recoverLogin||onSessionStatus)&&await loginExpired(response);
      if(expired)notice('expired');
      else if(vendorOrigin&&response.status===403)notice('unknown');
      if(expired&&recoverLogin&&!closed&&!isCancelled?.()&&!options.signal?.aborted){
        const recovery=recoverLogin(use||auth,binding);
        if(retryableRead(url,options)){
          const updated=await withSignal(recovery,options.signal);
          if(updated?.accountKey!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化'),{code:'AUTH'});
          if(options.signal?.aborted||closed||isCancelled?.())return response;
          response=await fetchDirect(url,{...options,headers:{...options.headers,...authHeaders(updated)}});
        }else void recovery.catch(()=>{});
      }
      if(!canVerify||options.signal?.aborted||closed||isCancelled?.()||!await needsDetailBrowser(url,options,response))return response;
      opening??=openForVerification();
      const browser=await opening;
      if(!browser||options.signal?.aborted||closed||isCancelled?.())return response;
      return browser.fetch(url,options);
    };
    const fetcher=vendorPacer.wrap(request,{retryReads:canVerify,
      isCancelled:()=>!!isCancelled?.(),onCooldown:()=>onVerification?.('cooldown')});
    return {fetcher,close:()=>{closed=true;session?.close();}};
  };
}
