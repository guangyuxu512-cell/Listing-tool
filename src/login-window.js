// The redirect is the channel page reached from the merchant login form.
// The fragment is a tab ownership tag, never part of the server request.
export const CHANNEL_URL='https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index';
export const ACCOUNT_LOGIN_URL='https://account.scm121.com/user/login?redirect='+encodeURIComponent(encodeURIComponent(CHANNEL_URL));
export const loginStartUrl=nonce=>ACCOUNT_LOGIN_URL+'#siyu-jst-login-'+nonce;
// Only this pre-submit phase can be rebound after the browser exits.
export const interruptedInitialPage=x=>x.pendingLoginVerification===true&&x.submitted===false&&
  !x.loginSubmissionVersion&&!x.loginRejected&&!x.challengeAttempted&&!x.challengeKey&&!x.challengeOutcome&&
  !x.loginReopened&&!x.unconfirmedRetryUsed&&!x.tabId&&!x.owned&&!x.bitClosingV1&&
  x.freshLoginIntentKind==='initial'&&x.freshLoginCreateStarted===true&&
  x.freshLoginNavigationStarted===true&&x.freshLoginNavigationAck===true&&
  !x.freshLoginErrorFrame&&!x.freshLoginErrorLoader;
export const matchesLaunch=(url,nonce)=>!!nonce&&(url===loginStartUrl(nonce)||url==='about:blank#siyu-jst-login-'+nonce);
// Chromium reports the fragment separately in Page.Frame.
export const frameUrl=frame=>frame?.url+(frame?.urlFragment||'');
export const pageSignature=items=>JSON.stringify(items.map(item=>[item.id,item.url]).sort((a,b)=>a[0].localeCompare(b[0])));

const pending=message=>Object.assign(new Error(message),{code:'AUTH'});
const changed=()=>pending('比特窗口或登录设置已变化，等待重新确认');
const waiting=()=>pending('比特窗口尚未退出，等待确认');
export function uniquePort(ports,profileId,port){
  return Number(ports[profileId])===Number(port)&&!Object.entries(ports).some(([id,p])=>id!==profileId&&Number(p)===Number(port));
}

// An unconfirmed submission belongs to the original tab, even after restart.
function completed(s){
  return s.lastLoginVerified===true||s.unconfirmedSessionVerified===true&&s.unconfirmedChallengeCleared===true;
}
function hasPendingLogin(s){
  // recover() installs its write fence before any browser work. The fence
  // alone does not mean that a login form was submitted.
  return (s.pendingLoginVerification&&!s.pendingLoginGeneration)||!completed(s)&&(s.submitted||s.challengeAttempted||s.loginReopened||s.loginRejected||
    s.freshOwnedGeneration||s.freshLoginNavigationStarted);
}

export function canClosePage(page,s){
  if(page.url==='about:blank'||page.url==='chrome://newtab/'||page.url===CHANNEL_URL)return true;
  if([s.bitOpenNonce,s.freshLoginNonce].some(n=>n&&page.url==='about:blank#siyu-jst-login-'+n))return true;
  try{
    const url=new URL(page.url);
    return url.origin==='https://account.scm121.com'&&/^\/(?:user\/)?login\/?$/.test(url.pathname);
  }catch{return false;}
}

// The checkpoint is written before close. A lost reply may only resume the
// wait for the old process, never close a replacement window by its port.
export async function retireExpiredWindow(owner,ctx,port){
  const {bit,profileId,state,auth,setting,signal}=ctx;
  const current=()=>{
    if(signal.aborted||owner.closed)throw changed();
    const vendor=owner.store.readCurrent().vendor,s=owner.credentialsStore.readCurrent().autoLogin?.[profileId];
    if(vendor?.profileId!==profileId||vendor.secret!==state.vendor.secret||!s?.enabled||
      s.secret!==setting.secret||s.accountKey!==auth.accountKey||s.bitOpenNonce!==setting.bitOpenNonce||
      s.freshLoginNonce!==setting.freshLoginNonce||s.tabId!==setting.tabId||
      s.pendingLoginGeneration!==setting.pendingLoginGeneration||hasPendingLogin(s))throw changed();
    if(owner.windowBusy())throw pending('该窗口有任务正在执行，暂不重开比特');
    return s;
  };
  const ports=async()=>{bit.resetCache?.();return bit.ports();};
  let closing;
  try{closing=setting.bitClosingV1?JSON.parse(setting.bitClosingV1):null;}catch{throw changed();}
  if(setting.bitClosingV1&&!closing)throw changed();
  if(closing){
    if(!Number.isInteger(closing.pid)||closing.pid<=0||!closing.instance||!Number.isFinite(closing.at))throw changed();
    // Recover a crash between recording intent and asking Bit to close.
    // Only the same live instance may be reconsidered after the wait.
    if(port&&owner.now()-closing.at>=60000&&await owner.browserInstanceId(port)===closing.instance&&
      await owner.browserProcessId(port)===closing.pid&&current().bitClosingV1===setting.bitClosingV1){
      closing=null;
    }
  }
  if(!closing){
    if(!port||hasPendingLogin(setting))return false;
    const pages=await owner.pages(port);
    if(setting.bitOpenStarted&&setting.bitOpenNonce&&!pages.some(p=>p.url==='about:blank#siyu-jst-login-'+setting.bitOpenNonce))return false;
    if(!await owner.expiredSessionWithoutCookie(port,auth,profileId,state.vendor.secret))return false;
    current();
    if(!pages.every(p=>canClosePage(p,setting)))throw pending('比特窗口有其他页面，保留现场');
    const pid=await owner.browserProcessId(port),instance=await owner.browserInstanceId(port);
    if(!pid||!instance||!uniquePort(await ports(),profileId,port))throw changed();
    if(!await owner.challengeScopeClear(port,pages)||!await owner.isSliderWorkerIdle())
      throw pending('窗口有验证待处理，暂不重开比特');
    const checkpoint={pid,instance,at:owner.now()};
    const intent=JSON.stringify(checkpoint);
    await owner.remember(profileId,setting.secret,{bitClosingV1:intent},auth.accountKey,
      {expected:{bitClosingV1:setting.bitClosingV1,tabId:setting.tabId,submitted:setting.submitted}});
    let issued=false;
    try{
      if(!await owner.expiredSessionWithoutCookie(port,auth,profileId,state.vendor.secret)||
        !await owner.challengeScopeClear(port,pages)||!await owner.isSliderWorkerIdle()||
        pageSignature(pages)!==pageSignature(await owner.pages(port))||
        !uniquePort(await ports(),profileId,port)||await owner.browserInstanceId(port)!==instance||
        await owner.browserProcessId(port)!==pid||current().bitClosingV1!==intent)throw changed();
      issued=true;
      try{await bit.close(profileId);}catch{/* The exit observation determines the result. */}
      closing=checkpoint;
    }finally{
      if(!issued)await owner.remember(profileId,setting.secret,{bitClosingV1:null},auth.accountKey,{allowDisabled:true,expected:{bitClosingV1:intent}});
    }
  }
  for(let i=0;i<41;i++){
    const map=await ports(),entry=map[profileId];
    if(current().bitClosingV1!==JSON.stringify(closing))throw changed();
    if(!entry&&owner.browserProcessExited(closing.pid)){
      owner.logEvent({event:'login_window_exited',profileId,gate:'window',status:'expired'});
      return JSON.stringify(closing);
    }
    if(entry&&(!uniquePort(map,profileId,entry)||await owner.browserInstanceId(entry)!==closing.instance))throw changed();
    if(i<40)await owner.wait(250,undefined,{signal});
  }
  throw waiting();
}
