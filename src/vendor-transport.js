import {VendorSession} from './vendor.js';
import {DETAIL_PATH,detailIds} from './verification-wait.js';

async function needsDetailVerification(url,options,response) {
  if(options.method!=='POST'||!response.ok)return false;
  try {
    const target=new URL(typeof url==='string'?url:url.url);
    if(target.origin!=='https://gyl.scm121.com'||target.pathname!==DETAIL_PATH||!detailIds(options.body))return false;
    const result=await response.clone().json();
    return result?.success!==true&&String(result?.code)==='10209998';
  } catch {return false;}
}

// Normal requests use the saved account. A browser belongs to the verification
// path only, and must be bound to the very same account.
export function createVendorFetcher({store,bitService,vendorPacer,runSliderAttempt,notifyVerificationFailure,
  openSession=port=>VendorSession.open(port),fetchDirect=(url,options)=>fetch(url,options)}){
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
      const response=await fetchDirect(url,options);
      if(!canVerify||options.signal?.aborted||closed||isCancelled?.()||!await needsDetailVerification(url,options,response))return response;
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
