import {VendorSession} from './vendor.js';
import {verificationRequired} from './verification-wait.js';

// Owns the lifetime of one account's browser connection and its paced fetcher.
// Business operations and verification decisions stay in their own modules.
export function createVendorFetcher({store,bitService,vendorPacer,runSliderAttempt,notifyVerificationFailure,
  openSession=port=>VendorSession.open(port)}){
  return async (auth,{onVerification,isCancelled,verification}={})=>{
    const state=await store.read(),id=state.vendor.profileId;
    const wrap=fetcher=>vendorPacer.wrap(fetcher,{retryReads:typeof onVerification==='function',
      isCancelled:()=>!!isCancelled?.(),onCooldown:()=>onVerification?.('cooldown')});
    const offline=()=>{
      if(verification?.used)throw verificationRequired('比特窗口已断开，请打开完成验证的窗口后重试');
      return {fetcher:wrap(fetch),close:()=>{},live:false};
    };
    if(!id)return offline();
    let ports;
    try{ports=await (await bitService()).ports();}catch{return offline();}
    if(!ports[id])return offline();
    const session=await openSession(ports[id]);
    if(auth.accountKey && session.account.key!==auth.accountKey){
      session.close();throw Object.assign(new Error('聚水潭账号已切换，请重新读取登录'),{code:'AUTH'});
    }
    session.onVerification=onVerification;
    session.isCancelled=isCancelled;
    session.verification=verification;
    if(typeof runSliderAttempt==='function')session.runSliderAttempt=page=>runSliderAttempt({port:session.port,targetId:page.targetId});
    session.onVerificationFailure=reason=>notifyVerificationFailure(state.vendor.profileName,reason);
    return {fetcher:wrap(session.fetch.bind(session)),close:()=>session.close(),live:true,port:session.port};
  };
}
