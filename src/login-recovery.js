import {setTimeout as delay} from 'node:timers/promises';
import {createHash,randomUUID} from 'node:crypto';
import {CdpConnection} from './cdp.js';
import {VendorSession} from './vendor.js';
import {listShops} from './shops.js';
import {identity} from './live-fetch.js';
import {assertWindow,windowBinding,vendorAccountKey,loginCheckFor} from './window-binding.js';
import {loginPageState,submitLoginForm} from './login-page.js';
import {loginChallengeSnapshot,shouldAttemptLoginChallenge,verifyLoginChallenge,MAX_LOGIN_CHALLENGES,
  MAX_LOGIN_ATTEMPTS} from './login-verification.js';
import {RETRY_DELAY_MS} from './verification-auto.js';
import {sliderWorkersIdle} from './slider-run.js';

import {BitWindowRelease} from './bit-window-release.js';
import {LOGIN_RECHECK_MS,loginWait,runLoginRound,waitMessage} from './login-round.js';
import {CHANNEL_URL,ACCOUNT_LOGIN_URL,loginStartUrl,matchesLaunch,frameUrl,pageSignature,
  interruptedInitialPage,retireExpiredWindow,uniquePort} from './login-window.js';
const profilePattern=/^[a-f0-9]{32}$/i;
const isLoginPage=page=>{
  try{return ['https://account.scm121.com','https://gyl.scm121.com'].includes(new URL(page.url).origin);}
  catch{return false;}
};
const isOwnedLoginForm=page=>{
  try{const url=new URL(page.url);return url.origin==='https://account.scm121.com'&&
    /^\/(?:user\/)?login\/?$/.test(url.pathname);}
  catch{return false;}
};
const isFreshLoginDestination=page=>{
  if(isOwnedLoginForm(page))return true;
  try{const url=new URL(page.url);return url.origin==='https://gyl.scm121.com'&&
    url.pathname===new URL(CHANNEL_URL).pathname;}catch{return false;}
};
// Evaluated only in a login target created by this process. The result is a
// boolean; no page contents or user input are read back into the application.
export function backgroundRedirectIsClean(expectedUrl){
  if(location.href!==expectedUrl||document.visibilityState!=='hidden'||document.hasFocus()||
    typeof window.onbeforeunload==='function'||document.querySelector('[contenteditable]:not([contenteditable="false"])'))return false;
  for(const input of document.querySelectorAll('input,textarea,select')){
    if(input.disabled||input.type==='hidden'||input.type==='submit'||input.type==='button')continue;
    if(input.type==='checkbox'||input.type==='radio'){if(input.checked!==input.defaultChecked)return false;}
    else if(input.tagName==='SELECT'){
      const options=[...input.options];
      if(input.multiple){if(options.some(option=>option.selected!==option.defaultSelected))return false;}
      else{
        const marked=options.filter(option=>option.defaultSelected);
        const initial=marked.length?marked[marked.length-1]:input.size>1?null:options.find(option=>!option.matches(':disabled'));
        if(input.selectedIndex!==(initial?options.indexOf(initial):-1))return false;
      }
    }else if(input.value!==input.defaultValue)return false;
  }
  return true;
}
const originalPageClearlyNotLogin=(page,view)=>{
  if(view?.kind==='other')return true;
  try{const url=new URL(page.url);return url.origin==='https://account.scm121.com'&&url.pathname!=='/'&&
    !/(?:login|signin|auth|passport|verify|captcha)/i.test(url.pathname)&&view?.kind==='loading';}catch{return false;}
};
const IDLE_LOGIN_RETRY_MS=60000;
const IDLE_LOGIN_WAIT_MS=120000;
const CHALLENGE_OBSERVATION_MS=60000;
const UNCONFIRMED_CHALLENGE_WAIT_MS=60000;
const UNCONFIRMED_CHALLENGE_STABLE_MS=5000;
const REJECTED_LOGIN_MESSAGES={password:'聚水潭账号或密码错误，请更新已保存的账号密码',
  account:'聚水潭账号不存在，请检查已保存的账号',locked:'聚水潭账号已锁定，请检查账号状态'};
// Gate leases: every recovery gate that can park a window carries a
// timestamp and expires, so a stuck state (e.g. SY0002 d3471004:
// unconfirmed outcome, budget spent, fence raised) heals itself instead of
// deadlocking. State persisted by older releases has no timestamp and is
// read as already expired. The password-rejection terminal state is not a
// lease and never expires.
export const EXPIRED_EVIDENCE_MS=300000;
export const BIT_OPEN_LEASE_MS=10*60_000;
export const CHALLENGE_BUDGET_LEASE_MS=30*60_000;
export const FENCE_LEASE_MS=10*60_000;
const leaseExpired=(at,leaseMs,now)=>{const value=Number(at)||0;return value<=0||now-value>=leaseMs;};
export const bitOpenLeaseExpired=(setting,now=Date.now())=>
  setting?.bitOpenStarted===true&&leaseExpired(setting?.bitOpenStartedAt,BIT_OPEN_LEASE_MS,now);
export function challengeBudgetLeaseExpired(setting,now=Date.now()){
  if(!setting?.challengeAttempted||setting.challengePassed||setting.loginRejected)return false;
  // A generation whose challenge was already confirmed cleared is healthy:
  // the fresh-generation path owns it, not the budget lease.
  if(setting.unconfirmedSessionVerified&&setting.unconfirmedChallengeCleared)return false;
  const outcome=setting.challengeOutcome||'unconfirmed';
  const attempts=Math.max(0,Number(setting.challengeAttempts)||0);
  const rounds=Math.max(0,Number(setting.challengeRounds)||0);
  const exhausted=(attempts>=MAX_LOGIN_ATTEMPTS||rounds>=MAX_LOGIN_CHALLENGES)&&
    ['blocked','unconfirmed','not_attempted','pending'].includes(outcome);
  const unconfirmedSpent=['unconfirmed','pending'].includes(outcome)&&!!setting.unconfirmedRetryUsed;
  // Parked state left by a reset that cleared the outcome but not the
  // attempted marker: no path can fire (canAttempt needs passed, retry needs
  // a spent outcome), so treat it as spent once the lease has passed.
  const parked=!setting.challengeOutcome&&attempts===0&&rounds===0;
  if(!exhausted&&!unconfirmedSpent&&!parked)return false;
  const at=Number(setting.challengeAt)||0;
  return at>0&&now-at>=CHALLENGE_BUDGET_LEASE_MS;
}
export const hasPendingLoginVerification=(setting,now=Date.now())=>{
  if(!setting)return false;
  // The unconfirmed-compensation fence holds until clearConfirmedVerification
  // confirms the challenge is gone, or a recovery run's budget lease resets
  // unconfirmedRetryUsed; it does not lapse on its own.
  if(setting.unconfirmedRetryUsed&&!setting.unconfirmedChallengeCleared)return true;
  if(!setting.pendingLoginVerification)return false;
  return !leaseExpired(setting.pendingLoginVerificationAt,FENCE_LEASE_MS,now);
};

// Pure tab-cleanup selection for the start of a recovery run. Only tabs
// this program can attribute to itself (its marker pages, leftover blank
// verification pages, stale verification detail pages, or its own recorded
// tab after the challenge lease expired) are closed; a page the user may
// be using is never selected.
export function selectStaleTabs(pages,setting,{sliderVisibleIds=new Set(),expiredSliderIds=new Set(),leaseExpired=false}={}){
  const close=[];
  const markers=new Set([setting?.freshLoginNonce,setting?.bitOpenNonce].filter(Boolean)
    .map(nonce=>'about:blank#siyu-jst-login-'+nonce));
  for(const page of pages||[]){
    const url=String(page?.url||'');
    if([setting?.bitOpenNonce,setting?.freshLoginNonce].some(n=>n&&url===loginStartUrl(n)))continue;
    if(url.startsWith('about:blank#siyu-jst-login-')&&!markers.has(url)){
      close.push({id:page.id,reason:'stale_marker'});continue;
    }
    if(url==='about:blank'&&page.id!==setting?.tabId){
      close.push({id:page.id,reason:'leftover_blank'});continue;
    }
    let parsed;try{parsed=new URL(url);}catch{continue;}
    if(page.id===setting?.tabId){
      // A login page left open carries its slider image until it expires;
      // reusing that page means dragging a dead image. Close our own login
      // tab when its slider is expired, or once the budget lease expired
      // with a slider still up, and let recovery open a fresh login page.
      if(expiredSliderIds.has(page.id))
        close.push({id:page.id,reason:'owned_expired_challenge'});
      else if(leaseExpired&&sliderVisibleIds.has(page.id))
        close.push({id:page.id,reason:'owned_stale_challenge'});
      else if(setting?.owned&&setting?.freshOwnedGeneration===true&&!isOwnedLoginForm(page)&&leaseExpired)
        close.push({id:page.id,reason:'owned_converted'});
      continue;
    }
    if(parsed.origin==='https://gyl.scm121.com'&&parsed.pathname.startsWith('/channel/goodsDetailNew/')&&
      sliderVisibleIds.has(page.id)){
      close.push({id:page.id,reason:'stale_verification_detail'});continue;
    }
    // When our own login tab is being closed for a fresh login, close
    // leftover platform login pages in this profile too (e.g. a business
    // page the platform redirected to login after the session expired):
    // a stray login page blocks fresh-page creation, and recovery is
    // starting over from a clean slate anyway.
    const ownTabClosed=(!!setting?.tabId&&(expiredSliderIds.has(setting.tabId)||
      leaseExpired&&sliderVisibleIds.has(setting.tabId)))||
      // Fresh-page creation already pending with no recorded tab: the
      // own tab was closed on an earlier recovery start, and a stray
      // login page still blocks creation on every retry.
      (!!setting?.freshLoginNonce&&!setting?.tabId);
    if(ownTabClosed&&isOwnedLoginForm(page)){
      close.push({id:page.id,reason:'stale_login_page'});continue;
    }
    if(['https://account.scm121.com','https://gyl.scm121.com'].includes(parsed.origin)&&
      expiredSliderIds.has(page.id))
      close.push({id:page.id,reason:'stale_expired_challenge'});
    else if(['https://account.scm121.com','https://gyl.scm121.com'].includes(parsed.origin)&&
      sliderVisibleIds.has(page.id)&&leaseExpired)
      close.push({id:page.id,reason:'stale_challenge'});
  }
  return close;
}
const loginReservations=new Map(),loginPersistenceFailures=new Set(),expiredLogins=new Map(),loginEpochs=new Map();
const pendingKey=(profileId,accountKey)=>String(profileId)+'\0'+String(accountKey);
export function reserveLoginObservation(profileId,accountKey){
  const key=pendingKey(profileId,accountKey),ticket=Symbol('login-observation');
  if(!loginReservations.has(key))loginReservations.set(key,new Set());
  loginReservations.get(key).add(ticket);
  return ()=>{const items=loginReservations.get(key);items?.delete(ticket);if(!items?.size)loginReservations.delete(key);};
}
// A received 401 whose binding could not be read must survive cancellation.
// checkExpired persists and rechecks it when the window settings are readable.
export function markLoginObservationUnknown(profileId,accountKey){
  const key=pendingKey(profileId,accountKey);
  loginEpochs.set(key,(loginEpochs.get(key)||0)+1);
  loginPersistenceFailures.add(key);
}
const tokenDigest=token=>typeof token==='string'&&token?createHash('sha256').update(token).digest('hex'):'';
export function markExpiredLogin(profileId,accountKey,secret,token){
  const key=pendingKey(profileId,accountKey),epoch=(loginEpochs.get(key)||0)+1;
  loginEpochs.set(key,epoch);expiredLogins.set(key,{secret,tokenDigest:tokenDigest(token),epoch});return epoch;
}
export const loginObservationEpoch=(profileId,accountKey)=>loginEpochs.get(pendingKey(profileId,accountKey))||0;
const clearPersistenceFailure=(profileId,accountKey,epoch)=>{
  if(loginObservationEpoch(profileId,accountKey)===epoch)loginPersistenceFailures.delete(pendingKey(profileId,accountKey));
};
export function clearExpiredLogin(profileId,accountKey,secret,epoch,token){
  const key=pendingKey(profileId,accountKey),item=expiredLogins.get(key);
  if(item?.epoch===epoch&&(item.secret===secret||item.tokenDigest&&item.tokenDigest===tokenDigest(token)))expiredLogins.delete(key);
}
export function isInMemoryLoginPending(profileId,accountKey,secret,token){
  const key=pendingKey(profileId,accountKey),expired=expiredLogins.get(key);
  return loginPersistenceFailures.has(key)||!!loginReservations.get(key)?.size||
    !!expired&&(!!secret&&expired.secret===secret||!!expired.tokenDigest&&expired.tokenDigest===tokenDigest(token));
}
const relatedVendorHost=host=>['account.scm121.com','gyl.scm121.com','innerorder.scm121.com',
  'gyl.ttdahuo.com','pinpai-jteyamg1.scm121.com'].includes(String(host||'').toLowerCase());
const verificationHost=host=>String(host||'').toLowerCase().includes('-verify.')&&/captcha/i.test(host);
const opaqueBlankFrame=frame=>{
  try{const url=new URL(frame?.url);return url.protocol==='about:'&&url.pathname==='blank'&&
    ['://','null','',undefined,null].includes(frame.securityOrigin);}catch{return false;}
};

function stopped(){
  return Object.assign(new Error('自动登录已停止'),{code:'STOPPED',beforeRequest:true});
}

const resetChallenge=()=>({challengeAttempted:false,challengePassed:false,challengeHidden:false,
  challengeKey:'',challengeRounds:0,challengeAttempts:0,challengeAt:0,challengeOutcome:'',
  challengeReason:'',legacyRenderRetryUsed:false,unconfirmedRetryUsed:false,unconfirmedRetryAt:0,
  unconfirmedSessionVerified:false,unconfirmedChallengeCleared:false,loginWaitV1:null,
  challengeReloaded:false,challengeReloadedAt:0,loginReopened:false,loginRejected:'',freshOwnedGeneration:false,
  freshOwnedFrame:'',freshOwnedLoader:'',freshOwnedBrowser:'',freshOwnedBrowserPid:0,freshOwnedNonce:'',closedTabRetryV1:false});

async function browserJson(port,path){
  const response=await fetch('http://127.0.0.1:'+port+path,{signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new Error('无法连接比特窗口');
  return response.json();
}

// One recovery is shared by all shops in a workspace. It never treats a form
// submission or a disappearing challenge as proof that the account is usable.
export class LoginRecovery {
  constructor({store,credentialsStore,bitService,onStatus=()=>{},onChallengeObservation=()=>{},notify=()=>{},activity=null,
    allowLegacyRenderRetry=()=>false,consumeLegacyRenderRetry=()=>false,boundProfileId='',requireLegacyReservation=false,confirmAfterRecovery=false,
    openSession=port=>VendorSession.open(port,{existingOnly:true}),windowBusy=()=>false,fetchDirect=fetch,wait=delay,renderWait=delay,now=Date.now,runSliderAttempt,
    isSliderWorkerIdle=sliderWorkersIdle,loginEvents=null,failureScenes=null,windowInUse,
    probeChallenge=loginChallengeSnapshot,verifyChallenge=verifyLoginChallenge}){
    Object.assign(this,{store,credentialsStore,bitService,onStatus,onChallengeObservation,notify,activity,allowLegacyRenderRetry,consumeLegacyRenderRetry,boundProfileId:String(boundProfileId).toLowerCase(),requireLegacyReservation,openSession,fetchDirect,wait,renderWait,now,runSliderAttempt,isSliderWorkerIdle,probeChallenge,verifyChallenge,loginEvents,failureScenes});
    this.pending=null;this.controller=null;this.timer=null;this.closed=false;
    this.status='';this.current=null;this.failedSecret='';this.failedUntil=0;this.pendingProfile='';this.pendingAccount='';this.lastNotice='';
    this.rejectedCandidate=null;
    this.expiredEvidence=null;
    this.windowBusy=windowBusy;this.switchingWindow=false;
    this.windowInUse=windowInUse||(()=>this.windowBusy());
    this.windowRelease=new BitWindowRelease(this);
    this.rejectedProbe=null;
    this.verificationProbe=null;this.confirmAfterRecovery=confirmAfterRecovery;
  }

  setStatus(status,observation){
    if(this.status===status)return;
    this.status=status;
    try{this.onStatus(status,observation);}catch{}
  }

  async notifyOnce(name,status,detail=null){
    if(!detail?.reasonCode&&/验证/.test(status))detail={...detail,reasonCode:'verification'};
    const issue=detail?.reasonCode||status;
    if(this.lastNotice===issue)return;
    this.lastNotice=issue;
    try{
      if(await this.notify(name,status,detail)===false&&this.lastNotice===issue)this.lastNotice='';
    }catch{
      if(this.lastNotice===issue)this.lastNotice='';
      this.logEvent({event:'login_notice_failed',profileId:this.pendingProfile||this.boundProfileId});
    }
  }

  logEvent(event){
    try{this.loginEvents?.append(event);}catch{}
  }

  // Keep diagnostic evidence local. Capture must never block recovery.
  async captureScene({profileId,event,gate,reasonCode='',status='',page=null,pages=null,setting,verdict=null}){
    try{
      const scene=await this.failureScenes?.capture({profileId,event,gate,reasonCode,
        status:status||this.status,page,pages,setting,verdict});
      return scene?{sceneId:scene.sceneId,scenePath:scene.dir,reasonCode:String(reasonCode||'')}:null;
    }catch{return null;}
  }

  async settings(profileId){
    const shared=await this.credentialsStore.read();
    return shared.autoLogin?.[profileId]||null;
  }

  async configure({username,password,agreed,disable=false,profileId:expectedProfile,accountVersion}){
    const state=await this.store.read(),profileId=String(state.vendor?.profileId||'');
    if(!profilePattern.test(profileId)||!state.vendor?.secret)throw new Error('请先连接当前比特窗口的聚水潭账号');
    if((this.boundProfileId&&profileId.toLowerCase()!==this.boundProfileId)||
      (expectedProfile!==undefined&&expectedProfile!==profileId))throw new Error('当前工作区的比特窗口已变化');
    if(accountVersion!==undefined&&accountVersion!==(state.vendor.revision||''))throw new Error('聚水潭账号已变化，请重新读取登录');
    const accountKey=vendorAccountKey(this.store,state);
    const save=change=>this.credentialsStore.update(shared=>{
      const current=this.store===this.credentialsStore?shared:this.store.readCurrent();
      assertWindow(current,windowBinding(state));
      if(vendorAccountKey(this.store,current)!==accountKey)throw new Error('聚水潭账号已变化，请重新读取登录');
      change(shared);
    });
    if(disable){
      await save(shared=>{if(shared.autoLogin?.[profileId])shared.autoLogin[profileId].enabled=false;});
      this.controller?.abort();
      this.setStatus('已停用');return;
    }
    if(typeof username!=='string'||!username.trim()||username.length>200||
      typeof password!=='string'||!password||password.length>500)throw new Error('请输入聚水潭账号和密码');
    if(agreed!==true)throw new Error('请先确认聚水潭登录协议');
    if(!accountKey)throw new Error('聚水潭账号信息无法读取，请先重新读取登录');
    const secret=this.credentialsStore.encrypt(JSON.stringify({username:username.trim(),password,agreed:true}));
    await save(shared=>{
      shared.autoLogin ||= {};
      let previous=shared.autoLogin[profileId];
      if(previous&&previous.accountKey!==accountKey){
        // Changing a saved login is explicit and scoped to the authenticated
        // workspace revision. Keep outstanding checks, never the old password.
        const bound=expectedProfile===profileId&&!!accountVersion&&accountVersion===state.vendor.revision;
        if(!bound||!previous.accountKey){
          if(previous.submitted||previous.challengeAttempted||previous.freshOwnedGeneration||
             previous.freshLoginNonce||previous.bitOpenNonce||hasPendingLoginVerification(previous,this.now()))
            throw new Error('原账号的登录结果尚未确认，请在当前窗口读取登录后再保存');
        }else{
          const checks=shared.loginChecksV1 ||= {};
          const key=id=>profileId+'/'+id;
          if(hasPendingLoginVerification(previous,this.now())||previous.pendingLoginVerification||previous.freshLoginNonce||previous.bitOpenNonce||
            !previous.lastLoginVerified&&(previous.submitted||previous.challengeAttempted||previous.freshOwnedGeneration)){
            const {secret:discard,enabled,...check}=previous;
            checks[key(previous.accountKey)]=check;
          }
          previous=checks[key(accountKey)];
          delete checks[key(accountKey)];
          if(!Object.keys(checks).length)delete shared.loginChecksV1;
        }
      }
      const rejected=!!REJECTED_LOGIN_MESSAGES[previous?.loginRejected];
      const correcting=rejected&&previous?.accountKey===accountKey&&!previous.freshLoginNonce&&!previous.bitOpenNonce;
      const pending=!correcting&&!!previous&&(!!previous.freshLoginNonce||!!previous.bitOpenNonce||hasPendingLoginVerification(previous,this.now())||
        (previous.freshOwnedGeneration===true||previous.submitted===true||previous.challengeAttempted===true)&&!rejected);
      // Re-saving credentials must not erase an in-flight submission or the
      // durable one-time retry marker. An explicit rejection is terminal.
      const sameOwnedRejected=correcting&&previous?.freshOwnedGeneration===true;
      shared.autoLogin[profileId]=pending?{...previous,secret,accountKey,enabled:true,loginWaitV1:null}:sameOwnedRejected?
        {...previous,secret,accountKey,enabled:true,submitted:false,...resetChallenge(),freshOwnedGeneration:true,
          freshOwnedFrame:previous.freshOwnedFrame,freshOwnedLoader:previous.freshOwnedLoader,
          freshOwnedBrowser:previous.freshOwnedBrowser,freshOwnedBrowserPid:previous.freshOwnedBrowserPid,
          freshOwnedNonce:previous.freshOwnedNonce,
          lastLoginVerified:false,loginCredentialUpdatedAfterReject:true}:
        {submitted:false,secret,accountKey,enabled:true,...(correcting&&hasPendingLoginVerification(previous,this.now())?
          {pendingLoginVerification:true,pendingLoginVerificationAt:this.now(),pendingLoginGeneration:previous.pendingLoginGeneration}: {})};
    });
    this.failedSecret='';this.rejectedProbe=null;this.controller?.abort();this.lastNotice='';this.setStatus('已启用');
  }

  start(){
    if(this.timer)return;
    this.closed=false;
    this.timer=setInterval(()=>{void this.checkExpired();},30000);
    this.timer.unref?.();
    void this.checkExpired();
  }

  close(){
    this.windowRelease.reset();
    this.closed=true;clearInterval(this.timer);this.timer=null;this.controller?.abort();
  }

  reset(auth=null){
    this.rejectedCandidate=null;
    this.windowRelease.reset();
    this.controller?.abort();this.failedSecret='';this.failedUntil=0;this.current=auth;this.lastNotice='';
    this.setStatus('');
  }

  async manualLogin(profileId,auth){
    this.reset(auth);
    const setting=await this.settings(profileId);
    if(!setting?.secret)return;
    if(setting.accountKey!==auth.accountKey){
      void Promise.allSettled([this.pending,this.verificationProbe]).then(()=>this.checkExpired());
      return;
    }
    if(!setting.pendingLoginVerification&&!setting.loginRejected&&
       (!setting.submitted||setting.lastLoginVerified))return;
    // Even after the old wait expired, confirm the original account, session
    // and absence of a challenge. Never resubmit or close the user's browser.
    await this.remember(profileId,setting.secret,{pendingLoginVerification:true,
      pendingLoginGeneration:randomUUID(),pendingLoginVerificationAt:this.now(),loginWaitV1:null},auth.accountKey,
      {allowDisabled:true,expected:{pendingLoginGeneration:setting.pendingLoginGeneration}});
    const confirm=()=>this.checkExpired({confirmOnly:{profileId,token:auth.token,secret:setting.secret,manual:true}});
    void Promise.allSettled([this.pending,this.verificationProbe]).then(confirm);
  }

  async checkExpired({confirmOnly}={}){
    try{
      const state=await this.store.read(),id=String(state.vendor?.profileId||'');
      let setting=await this.settings(id);
      if(!setting||!state.vendor?.secret||this.pending)return;
      const saved=JSON.parse(this.store.decrypt(state.vendor.secret));
      const account=identity(saved.token);
      if(confirmOnly&&(this.closed||id!==confirmOnly.profileId||saved.token!==confirmOnly.token||
        account.key!==setting.accountKey||(!setting.enabled&&!confirmOnly.manual)||setting.secret!==confirmOnly.secret))return;
      if(setting.accountKey&&setting.accountKey!==account.key){
        // A user can switch back and read the original login without saving
        // a new password. Only verify its own pending check, never submit.
        const archived=(await this.credentialsStore.read()).loginChecksV1?.[id+'/'+account.key];
        if(!this.closed&&!this.verificationProbe&&hasPendingLoginVerification(archived,this.now()))
          this.verifyLogin({state,setting:archived,profileId:id,archived:true,manual:true,
            auth:{...saved,accountKey:account.key,companyKey:account.companyKey}});
        return;
      }
      if(loginPersistenceFailures.has(pendingKey(id,account.key))&&!hasPendingLoginVerification(setting,this.now())){
        const epoch=loginObservationEpoch(id,account.key);
        await this.remember(id,setting.secret,{pendingLoginVerification:true,pendingLoginVerificationAt:this.now(),pendingLoginGeneration:randomUUID()},account.key,
          {allowDisabled:true});
        clearPersistenceFailure(id,account.key,epoch);setting=await this.settings(id);
      }
      if(hasPendingLoginVerification(setting,this.now())&&!this.verificationProbe){
        this.verifyLogin({state,setting,profileId:id,manual:confirmOnly?.manual,
          auth:{...saved,accountKey:account.key,companyKey:account.companyKey}});
      }
      if(confirmOnly||!setting.enabled||!setting.secret)return;
      const waiting=loginWait(setting,this.now());
      if(waiting){this.setStatus(waitMessage(waiting.kind));return;}
      const evidence=this.expiredEvidence,observedExpired=!!evidence&&evidence.profileId===id&&
        evidence.token===saved.token&&Date.now()<evidence.until;
      if(hasPendingLoginVerification(setting,this.now())&&Number.isFinite(account.expires)&&account.expires>Date.now()/1000&&!observedExpired)return;
      if(REJECTED_LOGIN_MESSAGES[setting.loginRejected]||observedExpired||Number.isFinite(account.expires)&&account.expires<=Date.now()/1000)
        void this.recover({...saved,accountKey:account.key,companyKey:account.companyKey},
          observedExpired?{profileId:id,secret:state.vendor.secret}:null,{platformExpired:observedExpired}).catch(()=>{});
    }catch{}
  }

  async recover(auth,expectedBinding=null,{platformExpired=false}={}){
    if(this.windowRelease.closing)await this.windowRelease.closing.catch(()=>{});
    const state=await this.store.read(),profileId=String(state.vendor?.profileId||'');
    if(this.boundProfileId&&profileId.toLowerCase()!==this.boundProfileId)
      throw Object.assign(new Error('当前工作区的比特窗口已变化'),{code:'AUTH'});
    if(!profilePattern.test(profileId)||!auth?.accountKey)throw Object.assign(new Error('聚水潭登录不可用'),{code:'AUTH'});
    if(expectedBinding&&expectedBinding.profileId!==profileId)
      throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
    let replacement=null,sameToken=false;
    if(auth.token&&state.vendor.secret){
      let saved,account;
      try{saved=JSON.parse(this.store.decrypt(state.vendor.secret));account=identity(saved.token);}
      catch{throw Object.assign(new Error('聚水潭登录信息无法读取'),{code:'AUTH'});}
      sameToken=saved.token===auth.token&&account.key===auth.accountKey;
      if(saved.token!==auth.token){
        if(account.key!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化，请核对当前窗口'),{code:'AUTH'});
        replacement={...saved,accountKey:account.key,companyKey:account.companyKey};
      }
    }
    if(expectedBinding&&expectedBinding.secret!==state.vendor.secret&&!replacement&&!sameToken)
      throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
    if(replacement)return replacement;
    if(platformExpired===true&&sameToken&&expectedBinding?.profileId===profileId){
      this.expiredEvidence={profileId,secret:state.vendor.secret,token:auth.token,until:Date.now()+EXPIRED_EVIDENCE_MS};
    }
    if(this.pending){
      if(this.pendingProfile!==profileId||this.pendingAccount!==auth.accountKey)
        throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
      return this.pending;
    }
    let setting=await this.settings(profileId);
    const latest=await this.store.read();
    if(latest.vendor?.profileId!==profileId||latest.vendor?.secret!==state.vendor.secret)
      throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
    if(this.pending){
      if(this.pendingProfile!==profileId||this.pendingAccount!==auth.accountKey)
        throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
      return this.pending;
    }
    if(!setting?.enabled||!setting.secret)throw Object.assign(new Error('聚水潭登录已失效，请重新读取登录'),{code:'AUTH'});
    if(setting.accountKey!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化，请重新设置自动登录'),{code:'AUTH'});
    const waiting=loginWait(setting,this.now());
    if(waiting||setting.secret===this.failedSecret&&this.now()<this.failedUntil)
      throw Object.assign(new Error(waiting?waitMessage(waiting.kind):this.status||'自动登录需要处理'),{code:'AUTH',beforeRequest:true});
    if(this.closed)throw stopped();
    const releaseReservation=reserveLoginObservation(profileId,auth.accountKey);
    const persistenceEpoch=loginObservationEpoch(profileId,auth.accountKey);
    try{
      await this.remember(profileId,setting.secret,{pendingLoginVerification:true,pendingLoginVerificationAt:this.now(),pendingLoginGeneration:randomUUID(),
        ...(setting.loginWaitV1?{loginWaitV1:null}:{})},auth.accountKey);
      setting=await this.settings(profileId);
      if(!setting?.pendingLoginVerification)throw new Error('登录验证状态无法保存');
      clearPersistenceFailure(profileId,auth.accountKey,persistenceEpoch);
    }catch(error){markLoginObservationUnknown(profileId,auth.accountKey);this.setStatus('登录验证状态无法保存，任务等待');throw error;}
    finally{releaseReservation();}
    if(this.pending){
      if(this.pendingProfile!==profileId||this.pendingAccount!==auth.accountKey)
        throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
      return this.pending;
    }
    if(REJECTED_LOGIN_MESSAGES[setting.loginRejected])return this.recoverRejected({state,auth,profileId,setting});
    // Login can also start from an idle background timer or a shop read. Keep
    // its platform submission and verification inside the same durable fence
    // as publishing, before any browser or platform interaction begins.
    let finishActivity;
    try{finishActivity=this.activity?.begin();}
    catch(error){this.setStatus('看门狗状态无法保存，自动登录未启动');throw error;}
    this.windowRelease.cancel();
    const controller=new AbortController();this.controller=controller;this.pendingProfile=profileId;this.pendingAccount=auth.accountKey;
    let work,recovered;
    try{
      work=runLoginRound(controller,progress=>this.run({state,auth,profileId,setting,signal:controller.signal,progress}));
      this.pending=work;
      recovered=await work;
      return recovered;
    }
    catch(error){
      if(error?.loginTimeout){
        const until=this.now()+LOGIN_RECHECK_MS;
        this.failedSecret=setting.secret;this.failedUntil=until;
        this.setStatus(error.message,{timedOut:true,profileId});
        this.logEvent({event:'login_timed_out',profileId,gate:'recovery',code:error.loginTimeout,status:error.message});
        // Do not make release of this window depend on a notification or disk I/O.
        void this.remember(profileId,setting.secret,{loginWaitV1:{until,kind:error.loginTimeout}},auth.accountKey,
          {expected:{pendingLoginGeneration:setting.pendingLoginGeneration}}).catch(()=>{
            this.logEvent({event:'login_wait_not_saved',profileId,gate:'recovery',status:'unknown'});
          });
        void this.notifyOnce(state.vendor.profileName||'聚水潭账号',error.message,{reasonCode:'verification'});
      }else if(error?.code!=='STOPPED'){
        this.failedSecret=setting.secret;
        this.failedUntil=this.now()+30000;
        this.setStatus(error?.message||'自动登录未完成');
        this.logEvent({event:'login_recovery_failed',profileId,gate:'recovery',
          code:String(error?.code||''),status:this.status});
        const status=this.status;
        const reasonCode=error?.loginRejected||(/验证/.test(status)?'verification':String(error?.code||''));
        void this.notifyOnce(state.vendor.profileName||'聚水潭账号',status,{reasonCode});
        void this.captureScene({profileId,event:'login_recovery_failed',gate:'recovery',reasonCode,setting}).catch(()=>{});
      }
      throw error;
    }finally{
      if(this.pending===work){this.pending=null;this.pendingProfile='';this.pendingAccount='';}
      if(this.controller===controller){this.controller=null;this.switchingWindow=false;this.rejectedCandidate=null;}
      finishActivity?.();
      // Start the existing read-only confirmation as soon as the recovery releases
      // this profile. It must never start a new login or take another profile's turn.
      if(this.confirmAfterRecovery&&recovered?.token&&!this.closed)
        void this.checkExpired({confirmOnly:{profileId,token:recovered.token,secret:setting.secret}});
    }
  }

  async remember(profileId,secret,change,accountKey='',{allowDisabled=false,expected=null,requireIdle=false,observationEpoch=null}={}){
    await this.credentialsStore.update(shared=>{
      const setting=shared.autoLogin?.[profileId];
      if(!setting||setting.secret!==secret||(!setting.enabled&&!allowDisabled)||(accountKey&&setting.accountKey!==accountKey))throw stopped();
      if(requireIdle&&this.pending)throw stopped();
      if(observationEpoch!==null&&loginObservationEpoch(profileId,accountKey)!==observationEpoch)throw stopped();
      if(expected&&Object.entries(expected).some(([key,value])=>setting[key]!==value))throw stopped();
      Object.assign(setting,change);
    });
  }

  // Reserve exactly once for the existing login generation. The shared store
  // serializes updates across workspaces and persists before any browser input.
  async reserveUnconfirmedRetry({profileId,secret,accountKey,tabId,key,at}){
    let reserved=false;
    await this.credentialsStore.update(shared=>{
      const value=shared.autoLogin?.[profileId];
      const outcome=value?.challengeOutcome||(value?.challengePassed?'passed':value?.challengeAttempted?'unconfirmed':'');
      if(!value?.enabled||value.secret!==secret||value.accountKey!==accountKey||value.tabId!==tabId||
        value.challengeKey!==key||Number(value.challengeAt)!==at||value.unconfirmedRetryUsed||
        !value.challengeAttempted||value.challengePassed||!['pending','unconfirmed'].includes(outcome))return false;
      value.unconfirmedRetryUsed=true;value.unconfirmedRetryAt=this.now();reserved=true;
    });
    return reserved;
  }

  // After authentication, a stale popup can remain visible. Keep the original
  // retry marker until both the pages are clear and the account is rechecked.
  verifyLogin(input){
    const controller=new AbortController();
    const probe=runLoginRound(controller,()=>this.clearConfirmedVerification({...input,signal:controller.signal}));
    this.verificationProbe=probe;
    void probe.catch(()=>{}).finally(()=>{if(this.verificationProbe===probe)this.verificationProbe=null;});
  }

  async clearConfirmedVerification({state,setting,profileId,auth,signal,manual=false,archived=false}){
    if(this.closed||this.pending)return;
    const observedEpoch=loginObservationEpoch(profileId,auth.accountKey);
    const expectedVerification=Object.fromEntries(['tabId','unconfirmedRetryAt','unconfirmedRetryUsed',
      'pendingLoginVerification','pendingLoginGeneration','freshLoginNonce','freshLoginTarget','freshLoginCreateStarted',
      'freshLoginNavigationStarted','freshLoginNavigationAck','bitOpenNonce','bitOpenStarted'].map(key=>[key,setting[key]]));
    const sameGeneration=value=>Object.entries(expectedVerification).every(([key,expected])=>value?.[key]===expected);
    const intentSettled=pages=>{
      if(setting.bitOpenNonce&&setting.bitOpenStarted===true&&
        pages.filter(page=>matchesLaunch(page.url,setting.bitOpenNonce)).length!==1)return false;
      if(setting.freshLoginNonce&&setting.freshLoginCreateStarted===true&&!setting.freshLoginTarget&&
        pages.filter(page=>page.url==='about:blank#siyu-jst-login-'+setting.freshLoginNonce).length!==1)return false;
      return !(setting.freshLoginNonce&&setting.freshLoginNavigationStarted===true&&setting.freshLoginNavigationAck!==true);
    };
    const bit=await this.bitService(),port=(await bit.ports())[profileId];
    if(!port)return;
    const browserId=await this.browserInstanceId(port);
    if(!browserId)return;
    const sameBrowser=async()=>{
      bit.resetCache?.();
      const ports=await bit.ports();
      return Number(ports?.[profileId])===Number(port)&&
        !Object.entries(ports||{}).some(([id,value])=>id.toLowerCase()!==profileId.toLowerCase()&&Number(value)===Number(port))&&
        await this.browserInstanceId(port)===browserId;
    };
    const first=await this.pages(port),originalPages=pageSignature(first);
    const noVisibleChallenge=async pages=>{
      const supported=pages.some(page=>{try{return ['https://account.scm121.com','https://gyl.scm121.com']
        .includes(new URL(page.url).origin);}catch{return false;}});
      return (!supported||await this.windowChallengesClear(port))&&await this.frameScopeClear(port,pages);
    };
    for(let i=0;i<6;i++){
      const pages=await this.pages(port);
      if(signal?.aborted||this.closed||this.pending||!intentSettled(pages)||!await noVisibleChallenge(pages)||
        pageSignature(await this.pages(port))!==originalPages)return;
      if(i<5)await this.wait(1000);
    }
    const candidate=await this.readCandidate(port,auth);
    if(!candidate?.token||candidate.waitReason||candidate.accountKey!==auth.accountKey||
      !await this.isCandidateCookieCurrent(port,auth,candidate)||!intentSettled(await this.pages(port))||!await noVisibleChallenge(await this.pages(port))||
      pageSignature(await this.pages(port))!==originalPages)return;
    const latest=await this.store.read();
    const active=archived?loginCheckFor(await this.credentialsStore.read(),profileId,auth.accountKey):await this.settings(profileId);
    if(this.closed||this.pending||latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
      !active||active.secret!==setting.secret||active.accountKey!==auth.accountKey||
      !hasPendingLoginVerification(active,this.now())||!sameGeneration(active))return;
    if(!await sameBrowser()||!await noVisibleChallenge(await this.pages(port))||
      pageSignature(await this.pages(port))!==originalPages||!await sameBrowser())return;
    if(archived){
      if(candidate.token!==auth.token)return;
      await this.credentialsStore.update(shared=>{
        const key=profileId+'/'+auth.accountKey,check=shared.loginChecksV1?.[key];
        const current=this.store===this.credentialsStore?shared:this.store.readCurrent();
        if(this.closed||signal?.aborted||this.pending||!check||!sameGeneration(check)||
          shared.autoLogin?.[profileId]?.accountKey===auth.accountKey||current.vendor?.profileId!==profileId||
          current.vendor.secret!==state.vendor.secret||loginObservationEpoch(profileId,auth.accountKey)!==observedEpoch)throw stopped();
        delete shared.loginChecksV1[key];
        if(!Object.keys(shared.loginChecksV1).length)delete shared.loginChecksV1;
      });
      this.logEvent({event:'login_recovered',profileId,gate:'recovery',status:'valid'});
      return;
    }
    const confirmClear=async encrypted=>{
      if(loginObservationEpoch(profileId,auth.accountKey)!==observedEpoch||
        !await sameBrowser()||!await this.isCandidateCookieCurrent(port,auth,candidate)||
        !intentSettled(await this.pages(port))||!await noVisibleChallenge(await this.pages(port))||
        pageSignature(await this.pages(port))!==originalPages||!await sameBrowser())return false;
      const current=this.store.readCurrent(),shared=this.credentialsStore.readCurrent(),login=shared.autoLogin?.[profileId];
      return !signal?.aborted&&!this.closed&&!this.pending&&current.vendor?.profileId===profileId&&current.vendor.secret===encrypted&&
        !!login&&login.secret===setting.secret&&login.accountKey===auth.accountKey&&hasPendingLoginVerification(login,this.now())&&
        sameGeneration(login);
    };
    const result=await this.acceptCandidate({candidate,state,auth,profileId,setting,port,signal,
      closeLoginPage:false,preserveGeneration:true,allowDisabled:!active.enabled,confirmClear,
      expectedVerification,observationEpoch:observedEpoch,manual});
    if(result)clearExpiredLogin(profileId,auth.accountKey,state.vendor.secret,observedEpoch);
    return result;
  }

  // A rejected password forbids another submission, but the same window may
  // acquire a valid session later. Probe it at a bounded rate without opening
  // pages or sending login requests; only an authenticated shop read can clear it.
  async recoverRejected({state,auth,profileId,setting}){
    const message=REJECTED_LOGIN_MESSAGES[setting.loginRejected];
    if(this.closed)throw stopped();
    if(this.rejectedProbe?.secret===setting.secret&&this.now()<this.rejectedProbe.nextAt){
      this.setStatus(message);throw Object.assign(new Error(message),{code:'AUTH'});
    }
    this.rejectedProbe={secret:setting.secret,nextAt:this.now()+30000};
    const controller=new AbortController();this.controller=controller;
    this.pendingProfile=profileId;this.pendingAccount=auth.accountKey;
    let work;
    try{
      work=runLoginRound(controller,async()=>{
        let port,candidate,timer;
        try{
          const bit=await this.bitService();port=(await bit.ports())[profileId];
          if(port)candidate=await Promise.race([this.readCandidate(port,auth),
            new Promise(resolve=>{timer=setTimeout(()=>resolve(null),25000);})]);
        }catch(error){
          if(error?.code==='AUTH'&&/账号已变化/.test(error.message))throw error;
        }finally{clearTimeout(timer);}
        if(controller.signal.aborted||this.closed)throw stopped();
        if(!candidate?.token||candidate.waitReason){
          void this.notifyOnce(state.vendor.profileName,message,{reasonCode:setting.loginRejected});
          this.setStatus(message);throw Object.assign(new Error(message),{code:'AUTH'});
        }
        if(candidate.accountKey!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化，请核对当前窗口'),{code:'AUTH'});
        if(!await this.windowChallengesClear(port)){
          this.setStatus(message);throw Object.assign(new Error(message),{code:'AUTH'});
        }
        const latest=await this.store.read(),active=await this.settings(profileId);
        if(latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
          !active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey||
          controller.signal.aborted||this.closed)throw stopped();
        return this.acceptCandidate({candidate,state,auth,profileId,setting,port,signal:controller.signal,closeLoginPage:false,
          ...(hasPendingLoginVerification(setting,this.now())?{verificationVisible:true,preserveGeneration:true}:{})});
      });
      this.pending=work;
      return await work;
    }finally{
      if(this.pending===work){this.pending=null;this.pendingProfile='';this.pendingAccount='';}
      if(this.controller===controller)this.controller=null;
    }
  }

  // Browser is temporary: once the new session is saved and verified,
  // close the Bit window so it does not sit open expiring sliders and
  // sessions. Guarded: only our profile's port, no challenge visible,
  // slider worker idle. A close failure never fails the recovery.
  async closeBitWindowAfterRecovery({port,profileId,setting,auth}){
    const instance=setting.freshOwnedBrowser||await this.browserInstanceId(port);
    await this.windowRelease.request({port,profileId,instance,reason:'login_recovered',
      onClosed:()=>this.remember(profileId,setting.secret,{tabId:'',owned:false,submitted:false,...resetChallenge()},
        auth.accountKey,{expected:{tabId:setting.tabId,freshOwnedNonce:setting.freshOwnedNonce}})});
  }

  async acceptCandidate({candidate,state,auth,profileId,setting,port,signal,closeLoginPage=true,verificationVisible=false,
    challengeObservedAt=null,preserveGeneration=false,allowDisabled=false,confirmClear=null,expectedVerification=null,observationEpoch=null,manual=false}){
    const check=()=>{if(signal?.aborted||this.closed)throw stopped();};
    check();
    if(candidate.accountKey!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化，请核对当前窗口'),{code:'AUTH'});
    if(verificationVisible){
      const releaseReservation=reserveLoginObservation(profileId,auth.accountKey);
      const persistenceEpoch=loginObservationEpoch(profileId,auth.accountKey);
      try{
        await this.credentialsStore.update(shared=>{
          check();
          const current=shared.autoLogin?.[profileId];
          if(!current||current.secret!==setting.secret||current.accountKey!==auth.accountKey||
            (!current.enabled&&!allowDisabled))throw stopped();
          if(!current.pendingLoginVerification)current.pendingLoginGeneration=randomUUID();
          current.pendingLoginVerification=true;current.pendingLoginVerificationAt=this.now();
        });
        clearPersistenceFailure(profileId,auth.accountKey,persistenceEpoch);
      }catch(error){markLoginObservationUnknown(profileId,auth.accountKey);this.setStatus('登录验证状态无法保存，任务等待');throw error;}
      finally{releaseReservation();}
    }
    if(!verificationVisible&&!confirmClear)
      await this.remember(profileId,setting.secret,{lastLoginVerified:true},auth.accountKey,
        {allowDisabled,expected:{tabId:setting.tabId}});
    const {observedAt,...savedCandidate}=candidate;
    const encrypted=this.store.encrypt(JSON.stringify(savedCandidate));
    await this.store.update(next=>{
      check();
      if(next.vendor.profileId!==profileId||next.vendor.secret!==state.vendor.secret)
        throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
      next.vendor.secret=encrypted;
    });
    check();
    if(confirmClear&&!await confirmClear(encrypted))return null;
    check();
    if(!verificationVisible&&confirmClear)
      await this.remember(profileId,setting.secret,{lastLoginVerified:true},auth.accountKey,
        {allowDisabled,expected:expectedVerification,requireIdle:true,observationEpoch});
    if(preserveGeneration){
      // Do not forget which prompt consumed the bounded retry. It may still be
      // a live challenge even though this account's shop read succeeded.
      await this.remember(profileId,setting.secret,{unconfirmedSessionVerified:true,
        unconfirmedChallengeCleared:!verificationVisible,pendingLoginVerification:verificationVisible,
        pendingLoginVerificationAt:verificationVisible?this.now():0,
        ...(confirmClear?{loginRejected:'',loginWaitV1:null}:{})},auth.accountKey,
        {allowDisabled,expected:expectedVerification,requireIdle:!!confirmClear,observationEpoch});
      if(!verificationVisible&&confirmClear)clearPersistenceFailure(profileId,auth.accountKey,observationEpoch);
    }else if(!closeLoginPage){
      // A read-only recovery must not close or refresh a page. If the local
      // marker cannot be saved, keep the error visible for a later retry.
      if(setting.freshOwnedGeneration===true&&setting.owned&&setting.tabId)
        await this.remember(profileId,setting.secret,{lastLoginVerified:true},auth.accountKey,{expected:{tabId:setting.tabId}});
      else await this.remember(profileId,setting.secret,{tabId:'',owned:false,submitted:false,...resetChallenge()},auth.accountKey);
    }else try{
      const latest=await this.settings(profileId);
      await this.closeOwned(port,profileId,setting.secret,latest);
      if(!latest?.owned)await this.remember(profileId,setting.secret,{tabId:'',owned:false,submitted:false,...resetChallenge()},auth.accountKey);
      await this.closeBitWindowAfterRecovery({port,profileId,setting,auth});
    }catch{}
    if(confirmClear&&!verificationVisible){
      clearExpiredLogin(profileId,auth.accountKey,state.vendor.secret,observationEpoch,auth.token);
      // The page belongs to this program only when its original target and
      // browser identity were persisted at creation. Cleanup is best effort;
      // uncertain or user-active pages remain untouched and occupy one slot.
      if(!manual){
        try{await this.reclaimConfirmedRedirect({port,profileId,setting,auth,candidate:savedCandidate,encrypted,observationEpoch});}catch{}
        await this.closeBitWindowAfterRecovery({port,profileId,setting,auth});
      }
    }
    check();
    this.logEvent({event:'login_recovered',profileId,gate:'recovery',status:verificationVisible?'verification_visible':'valid'});
    this.current=savedCandidate;this.failedSecret='';this.lastNotice='';this.rejectedProbe=null;
    const waitingAgain=!!confirmClear&&(loginObservationEpoch(profileId,auth.accountKey)!==observationEpoch||
      loginPersistenceFailures.has(pendingKey(profileId,auth.accountKey)));
    const stillWaiting=verificationVisible||waitingAgain;
    const challengeObserved=stillWaiting&&typeof challengeObservedAt==='string'&&Number.isFinite(Date.parse(challengeObservedAt));
    this.setStatus(stillWaiting?'登录已恢复，验证待确认':'登录已恢复',
      {observedAt:stillWaiting?(challengeObserved?challengeObservedAt:null):observedAt,
        profileId,accountKey:auth.accountKey,secret:encrypted,verificationVisible:stillWaiting,challengeObserved});
    return waitingAgain?null:savedCandidate;
  }

  // A login page can remain open after the platform has issued a new cookie.
  // Read only this profile's cookie, and never expose or log its value.
  async loginCookie(cdp,expected){
    let response;
    try{response=await cdp.send('Network.getCookies',{urls:['https://gyl.scm121.com/api/company/shop/queryUserAuthShops']});}
    catch{return {state:'unknown'};}
    if(!Array.isArray(response?.cookies))return {state:'unknown'};
    if(response.cookies.some(item=>item.name==='DISTRYBUTION_TOKEN'&&(item.partitionKey||item.partitionKeyOpaque)))return {state:'unknown'};
    const tokens=[...new Set(response.cookies.filter(item=>item.name==='DISTRYBUTION_TOKEN')
      .map(item=>item.value).filter(Boolean))];
    if(!tokens.length)return {state:'absent'};
    if(tokens.length!==1)return {state:'unknown'};
    let account;try{account=identity(tokens[0]);}catch{return {state:'unknown'};}
    if(account.key!==expected.accountKey)
      throw Object.assign(new Error('聚水潭账号已变化，请核对当前窗口'),{code:'AUTH'});
    if(Number.isFinite(account.expires)&&account.expires<=this.now()/1000)return {state:'absent'};
    return {state:'present',token:tokens[0],account};
  }

  async loginPageSession(port,expected){
    if(typeof expected.gwfp!=='string'||!expected.gwfp)return null;
    const pages=await this.pages(port);
    const page=pages.find(item=>{try{return new URL(item.url).origin==='https://account.scm121.com';}catch{return false;}});
    if(!page)return null;
    let cdp;
    try{cdp=await this.connectPage(port,page);}
    catch{return null;}
    try{
      const cookie=await this.loginCookie(cdp,expected);
      if(cookie.state!=='present')return null;
      return {token:cookie.token,account:cookie.account,env:{gwfp:expected.gwfp,version:expected.version||''},close(){}};
    }finally{cdp.close();}
  }

  // When every platform tab is closed, read the existing browser cookie at the
  // browser target and still require the same-account shop API to succeed.
  // No page is created and cookie values never leave this process.
  async browserCookieSession(port,expected){
    if(typeof expected.gwfp!=='string'||!expected.gwfp)return null;
    let cdp;
    try{
      cdp=await this.connectBrowser(port);
      const result=await cdp.send('Storage.getCookies',{},5000);
      if(!Array.isArray(result?.cookies))return null;
      const tokens=[...new Set(result.cookies.filter(item=>{
        const domain=String(item?.domain||'').toLowerCase(),cookiePath=String(item?.path||''),
          requestPath='/api/company/shop/queryUserAuthShops',expires=item?.expires;
        const domainMatches=domain==='gyl.scm121.com'||domain==='.gyl.scm121.com'||domain==='.scm121.com';
        const pathMatches=cookiePath.startsWith('/')&&(requestPath===cookiePath||
          requestPath.startsWith(cookiePath)&&(cookiePath.endsWith('/')||requestPath[cookiePath.length]==='/'));
        const current=typeof expires==='number'&&Number.isFinite(expires)&&(expires===-1||expires>this.now()/1000);
        return item?.name==='DISTRYBUTION_TOKEN'&&typeof item.value==='string'&&item.value&&
          domainMatches&&pathMatches&&current&&!item.partitionKey&&!item.partitionKeyOpaque;
      }).map(item=>item.value))];
      if(tokens.length!==1)return null;
      const account=identity(tokens[0]);
      if(account.key!==expected.accountKey||!Number.isFinite(account.expires)||account.expires<=this.now()/1000)return null;
      return {token:tokens[0],account,env:{gwfp:expected.gwfp,version:expected.version||''},close(){}};
    }catch{return null;}finally{cdp?.close();}
  }

  async isCandidateCookieCurrent(port,expected,candidate){
    const current=await this.browserCookieSession(port,{...expected,gwfp:candidate.gwfp||expected.gwfp});
    try{return !!current&&current.account.key===expected.accountKey&&current.token===candidate.token;}
    finally{current?.close();}
  }

  // A future expiry cannot overrule a fresh shop API rejection. Scope this
  // observation to the exact recovery, browser port, and ticket that was read.
  candidateRejected(port,expected,token){
    const r=this.rejectedCandidate;
    return !!r&&r.expected===expected&&r.port===port&&r.token===token&&this.now()<r.until;
  }

  async readCandidate(port,expected){
    let session;
    try{session=await this.openSession(port);}
    catch(error){
      if(/请在该比特窗口打开聚水潭分销商品页|未找到聚水潭登录状态|聚水潭页面尚未准备好/.test(error?.message||'')){
        session=await this.loginPageSession(port,expected)||await this.browserCookieSession(port,expected);
        if(!session)return null;
      }else{
        throw error;
      }
    }
    try{
      if(session.account.key!==expected.accountKey)
        throw Object.assign(new Error('聚水潭账号已变化，请核对当前窗口'),{code:'AUTH'});
      if(Number.isFinite(session.account.expires)&&session.account.expires<=Date.now()/1000)return null;
      const auth={token:session.token,gwfp:session.env.gwfp,version:session.env.version||'',
        accountKey:session.account.key,companyKey:session.account.companyKey};
      if(this.candidateRejected(port,expected,auth.token))return null;
      this.rejectedCandidate=null;
      try{await listShops(auth,this.fetchDirect);}
      catch(error){
        if(['1006','401'].includes(String(error?.code||''))){
          this.rejectedCandidate={expected,port,token:auth.token,until:this.now()+15000};return null;
        }
        if(['10209998','RISK'].includes(String(error?.code||'')))return {waitReason:'聚水潭要求安全验证，等待确认',
          security:true,observedAt:new Date(this.now()).toISOString(),
          freshSession:typeof expected.token==='string'&&!!expected.token&&auth.token!==expected.token};
        if(String(error?.code||'')==='403')return {waitReason:'聚水潭账号权限或登录状态无法确认',observedAt:new Date(this.now()).toISOString()};
        return {waitReason:'聚水潭登录状态暂时无法确认',observedAt:new Date(this.now()).toISOString()};
      }
      this.rejectedCandidate=null;
      this.expiredEvidence=null;
      return {...auth,observedAt:new Date(this.now()).toISOString()};
    }finally{session.close();}
  }

  async pages(port){
    const pages=await browserJson(port,'/json/list');
    if(!Array.isArray(pages))throw new Error('无法读取比特窗口');
    return pages.filter(page=>page.type==='page'&&typeof page.id==='string');
  }

  async connectPage(port,page){
    return CdpConnection.connect(page.webSocketDebuggerUrl,port);
  }

  async connectBrowser(port){
    const info=await browserJson(port,'/json/version');
    return CdpConnection.connect(info.webSocketDebuggerUrl,port);
  }

  async browserInstanceId(port){
    try{
      const info=await browserJson(port,'/json/version'),url=new URL(info.webSocketDebuggerUrl);
      if(url.protocol!=='ws:'||!['127.0.0.1','localhost'].includes(url.hostname)||Number(url.port)!==Number(port)||
        !/^\/devtools\/browser\/[a-z0-9-]{1,100}$/i.test(url.pathname)||url.search||url.hash)return '';
      return url.pathname;
    }catch{return '';}
  }

  async browserProcessId(port){
    let browser;
    try{
      browser=await this.connectBrowser(port);
      const result=await browser.send('SystemInfo.getProcessInfo',{},5000);
      const ids=(result?.processInfo||[]).filter(item=>item.type==='browser'&&Number.isInteger(item.id)&&item.id>0);
      return ids.length===1?ids[0].id:0;
    }catch{return 0;}finally{browser?.close();}
  }

  browserProcessExited(pid){
    if(!Number.isInteger(pid)||pid<=0)return false;
    try{process.kill(pid,0);return false;}catch(error){return error?.code==='ESRCH';}
  }

  async freshPageMatchesNavigation(cdp,page,setting){
    if(!setting?.freshOwnedGeneration||!isFreshLoginDestination(page)||
      !setting.freshOwnedFrame||!setting.freshOwnedLoader)return false;
    try{
      const result=await cdp.send('Page.getFrameTree',{},3000),frame=result?.frameTree?.frame;
      return frame?.id===setting.freshOwnedFrame&&frame?.loaderId===setting.freshOwnedLoader&&frameUrl(frame)===page.url;
    }catch{return false;}
  }

  async freshErrorPage(cdp,setting){
    if(!setting?.freshLoginErrorFrame||!setting.freshLoginErrorLoader)return false;
    try{
      const result=await cdp.send('Page.getFrameTree',{},3000),frame=result?.frameTree?.frame;
      return frame?.id===setting.freshLoginErrorFrame&&frame?.loaderId===setting.freshLoginErrorLoader&&
        frame?.url==='chrome-error://chromewebdata/';
    }catch{return false;}
  }

  // A missing page or a failed network request alone does not prove that the
  // account is logged out. Require both an expired/rejected saved token and a
  // readable browser cookie set with no different or usable account token.
  async expiredSessionWithoutCookie(port,auth,profileId='',secret=''){
    let old;
    try{old=identity(auth.token);}catch{return false;}
    const knownExpired=Number.isFinite(old.expires)&&old.expires<=this.now()/1000;
    const evidence=this.expiredEvidence;
    const knownRejected=this.candidateRejected(port,auth,auth.token)||
      !!evidence&&evidence.profileId===profileId&&evidence.token===auth.token&&Date.now()<evidence.until;
    if(!knownExpired&&!knownRejected)return false;
    let browser;
    try{
      browser=await this.connectBrowser(port);
      const result=await browser.send('Storage.getCookies',{},5000);
      if(!Array.isArray(result?.cookies))return false;
      const cookies=result.cookies.filter(item=>item?.name==='DISTRYBUTION_TOKEN'&&
        ['gyl.scm121.com','.gyl.scm121.com','.scm121.com'].includes(String(item.domain||'').toLowerCase()));
      for(const cookie of cookies){
        if(cookie.partitionKey||cookie.partitionKeyOpaque||typeof cookie.value!=='string'||!cookie.value)return false;
        const account=identity(cookie.value);
        if(account.key!==auth.accountKey||!Number.isFinite(account.expires))return false;
        if(account.expires>this.now()/1000&&!(knownRejected&&cookie.value===auth.token)&&
          !this.candidateRejected(port,auth,cookie.value))return false;
      }
      return true;
    }catch{return false;}finally{browser?.close();}
  }

  // Starting Bit itself can also lose its response. Persist a unique marker
  // before the request and never issue another open while its result is unknown.
  async ensureProfilePort(context){
    this.switchingWindow=true;
    try{return await this.openProfileForLogin(context);}
    finally{if(!context.signal.aborted)this.switchingWindow=false;}
  }

  async openProfileForLogin({bit,profileId,state,auth,setting,signal}){
    bit.resetCache?.();const ports=await bit.ports();let port=ports[profileId];
    if(port&&!uniquePort(ports,profileId,port))throw Object.assign(new Error('比特窗口归属待确认'),{code:'AUTH'});
    if((port||setting.bitClosingV1)&&typeof bit.close==='function'){
      const retired=await retireExpiredWindow(this,{bit,profileId,state,auth,setting,signal},port);
      if(retired){
        await this.remember(profileId,setting.secret,{
          bitClosingV1:null,bitOpenNonce:'',bitOpenStarted:false,bitOpenRejected:false,bitOpenAttempts:0,bitOpenStartedAt:0,
          freshLoginNonce:'',freshLoginIntentKind:'',freshLoginBrowser:'',freshLoginBrowserPid:0,freshLoginTarget:'',
          freshLoginCreateStarted:false,freshLoginNavigationStarted:false,freshLoginNavigationAck:false,
          freshLoginFrame:'',freshLoginLoader:'',freshLoginErrorFrame:'',freshLoginErrorLoader:'',
          tabId:'',owned:false,submitted:false,...resetChallenge(),lastLoginVerified:false
        },auth.accountKey,{expected:{bitClosingV1:retired,tabId:setting.tabId,submitted:setting.submitted,bitOpenNonce:setting.bitOpenNonce,
          freshLoginNonce:setting.freshLoginNonce,pendingLoginGeneration:setting.pendingLoginGeneration}});
        bit.resetCache?.();
        if((await bit.ports())[profileId])throw new Error('比特窗口已重新打开，等待核对');
        port=0;
      }
    }
    if(port)return port;
    let active=await this.settings(profileId),nonce=active?.bitOpenNonce;
    if(!active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey)return 0;
    if(nonce&&!/^[0-9a-f-]{36}$/.test(nonce))return 0;
    if(!nonce){
      nonce=randomUUID();
      await this.remember(profileId,setting.secret,{bitOpenNonce:nonce,bitOpenStarted:false,bitOpenRejected:false,bitOpenAttempts:0},auth.accountKey,
        {expected:{bitOpenNonce:active.bitOpenNonce}});
      active=await this.settings(profileId);
    }
    if(active.bitOpenStarted===true&&active.bitOpenRejected!==true&&bitOpenLeaseExpired(active,this.now())){
      // The open request's outcome stayed unknown past the lease and the
      // port lookup above still shows the profile closed. Retire the old
      // marker and start a fresh open attempt instead of waiting forever.
      this.logEvent({event:'bit_open_lease_reset',profileId,gate:'bit_open',status:'unknown_outcome_expired'});
      await this.remember(profileId,setting.secret,{bitOpenNonce:randomUUID(),bitOpenStarted:false,
        bitOpenRejected:false,bitOpenAttempts:0,bitOpenStartedAt:0},auth.accountKey,
        {expected:{bitOpenNonce:nonce,bitOpenStarted:true}});
      active=await this.settings(profileId);nonce=active?.bitOpenNonce;
    }
    if(active.bitOpenStarted===true){
      if(active.bitOpenRejected!==true)return 0;
      // The preceding request was explicitly rejected. The successful port
      // lookup above confirms the profile is still closed at this instant.
      await this.remember(profileId,setting.secret,{bitOpenStarted:false,bitOpenRejected:false},auth.accountKey,
        {expected:{bitOpenNonce:nonce,bitOpenStarted:true,bitOpenRejected:true}});
      active=await this.settings(profileId);
    }
    if(active.bitOpenStarted!==false)return 0;
    let attempts=Number(active.bitOpenAttempts)||0;
    if(attempts>=3&&bitOpenLeaseExpired(active,this.now())){
      attempts=0;
      this.logEvent({event:'bit_open_lease_reset',profileId,gate:'bit_open',status:'attempts_expired'});
    }
    if(!Number.isInteger(attempts)||attempts<0||attempts>=3)
      throw Object.assign(new Error('比特窗口多次拒绝启动，请检查比特状态'),{code:'AUTH'});
    await this.remember(profileId,setting.secret,{bitOpenStarted:true,bitOpenRejected:false,bitOpenAttempts:attempts+1,bitOpenStartedAt:this.now()},auth.accountKey,
      {expected:{bitOpenNonce:nonce,bitOpenStarted:false,bitOpenAttempts:active.bitOpenAttempts}});
    const abandonUnsent=async()=>{try{await this.credentialsStore.update(shared=>{
      const current=shared.autoLogin?.[profileId];
      if(current?.accountKey===auth.accountKey&&current.bitOpenNonce===nonce&&current.bitOpenStarted===true){
        current.bitOpenNonce='';current.bitOpenStarted=false;current.bitOpenRejected=false;current.bitOpenAttempts=0;current.bitOpenStartedAt=0;
      }
    });}catch{}};
    let sent=false;
    try{
      bit.resetCache?.();port=(await bit.ports())[profileId];
      if(port){await abandonUnsent();return 0;}
      const current=this.store.readCurrent(),login=this.credentialsStore.readCurrent().autoLogin?.[profileId];
      if(signal.aborted||this.closed||current.vendor?.profileId!==profileId||current.vendor.secret!==state.vendor.secret||
        !login?.enabled||login.secret!==setting.secret||login.accountKey!==auth.accountKey||
        login.bitOpenNonce!==nonce||login.bitOpenStarted!==true){await abandonUnsent();return 0;}
      sent=true;port=await bit.open(profileId,loginStartUrl(nonce));
      bit.resetCache?.();
      return Number.isInteger(Number(port))&&uniquePort(await bit.ports(),profileId,port)?Number(port):0;
    }catch(error){
      if(!sent)await abandonUnsent();
      else if(error?.code==='BIT_OPEN_REJECTED'){
        try{
          await this.credentialsStore.update(shared=>{
            const current=shared.autoLogin?.[profileId];
            if(current?.accountKey===auth.accountKey&&current.bitOpenNonce===nonce&&current.bitOpenStarted===true&&
              current.bitOpenAttempts===attempts+1)current.bitOpenRejected=true;
          });
          bit.resetCache?.();port=(await bit.ports())[profileId];
          if(port)return port;
          await this.credentialsStore.update(shared=>{
            const current=shared.autoLogin?.[profileId];
            if(current?.accountKey===auth.accountKey&&current.bitOpenNonce===nonce&&current.bitOpenStarted===true&&
              current.bitOpenAttempts===attempts+1&&current.bitOpenRejected===true){
              current.bitOpenStarted=false;current.bitOpenRejected=false;
            }
          });
        }catch{}
        if(attempts+1>=3)throw Object.assign(new Error('比特窗口多次拒绝启动，请检查比特状态'),{code:'AUTH'});
      }
      return 0;
    }
  }

  // Bit opened our exact login URL, but the stored tab belongs to a dead
  // browser. Do not create another tab or infer ownership from the host.
  async resumeLaunchedLogin({port,profileId,state,auth,setting:s,bit,pages,signal}){
    const nonce=s.bitOpenNonce;
    if(!s.owned||!s.freshOwnedGeneration||!s.tabId||!s.freshOwnedBrowser||!s.freshOwnedNonce||
      !s.bitOpenStarted||s.bitOpenRejected||!/^[a-f0-9-]{36}$/.test(nonce)||nonce===s.freshOwnedNonce||
      s.freshLoginNonce||s.loginRejected||s.loginReopened||s.lastLoginVerified||s.unconfirmedRetryUsed||
      s.challengeAttempted||s.challengeKey||s.challengeOutcome||s.challengeRounds||s.challengeAttempts||
      (s.submitted&&(s.loginSubmissionVersion!==1||s.closedTabRetryV1))||
      pages.some(p=>p.id===s.tabId)||!this.browserProcessExited(s.freshOwnedBrowserPid))return null;
    const matches=pages.filter(p=>isOwnedLoginForm(p)||matchesLaunch(p.url,nonce));
    if(matches.length!==1||matches[0].url!==loginStartUrl(nonce))return null;
    const page=matches[0],instance=await this.browserInstanceId(port),pid=await this.browserProcessId(port);
    if(!instance||instance===s.freshOwnedBrowser||!pid||pid===s.freshOwnedBrowserPid||
      !await this.expiredSessionWithoutCookie(port,auth,profileId,state.vendor.secret)||!await this.isSliderWorkerIdle())return null;
    const cdp=await this.connectPage(port,page);
    try{
      const view=await cdp.evaluate('('+loginPageState.toString()+')()');
      if(view?.kind!=='form'||view.submitting||!await this.retryPageReady(port,page,cdp,auth,{strictFrames:true,beforeLogin:true}))return null;
      const frame=(await cdp.send('Page.getFrameTree',{},3000))?.frameTree?.frame;
      bit.resetCache?.();
      if(!frame?.id||!frame.loaderId||frameUrl(frame)!==page.url||!uniquePort(await bit.ports(),profileId,port)||
        await this.browserInstanceId(port)!==instance||await this.browserProcessId(port)!==pid||
        pageSignature(pages)!==pageSignature(await this.pages(port))||!this.browserProcessExited(s.freshOwnedBrowserPid))return null;
      const current=this.store.readCurrent().vendor;
      if(this.closed||signal.aborted||current.profileId!==profileId||current.secret!==state.vendor.secret)throw stopped();
      // Consume the one retry before input. A lost response or a second browser
      // restart must not authorize another submission for this attempt.
      const keys=['tabId','submitted','loginSubmissionVersion','pendingLoginGeneration','freshOwnedBrowser','freshOwnedBrowserPid',
        'freshOwnedNonce','freshLoginNonce','bitOpenNonce','bitOpenStarted','loginRejected','challengeAttempted','closedTabRetryV1',
        'owned','freshOwnedGeneration','unconfirmedRetryUsed','lastLoginVerified','loginReopened','challengeOutcome'];
      await this.remember(profileId,s.secret,{tabId:page.id,submitted:false,closedTabRetryV1:!!(s.submitted||s.closedTabRetryV1),
        freshOwnedFrame:frame.id,freshOwnedLoader:frame.loaderId,freshOwnedBrowser:instance,freshOwnedBrowserPid:pid,
        freshOwnedNonce:nonce,bitOpenNonce:'',bitOpenStarted:false,bitOpenRejected:false,bitOpenAttempts:0},auth.accountKey,
        {expected:Object.fromEntries(keys.map(k=>[k,s[k]]))});
      this.logEvent({event:'login_page_rebound',profileId,gate:'recovery',status:'previous_browser_exited'});
      return this.settings(profileId);
    }finally{cdp.close();}
  }

  // Only an already authenticated and cleared generation may open a new
  // owned tab. The nonce and the one creation request are persisted first;
  // an unanswered request is recovered by finding that exact tab, not by
  // issuing a second request or adopting someone else's page.
  async freshLoginPage({port,profileId,state,auth,setting,bit,signal,initial=false}){
    const stoppedNow=()=>signal.aborted||this.closed;
    const sameBrowser=async id=>{
      bit.resetCache?.();const ports=await bit.ports();
      return Number(ports?.[profileId])===Number(port)&&
        !Object.entries(ports||{}).some(([key,value])=>key.toLowerCase()!==profileId.toLowerCase()&&Number(value)===Number(port))&&
        await this.browserInstanceId(port)===id;
    };
    const browserId=await this.browserInstanceId(port);
    const browserPid=await this.browserProcessId(port);
    if(!browserId||!browserPid||stoppedNow()||!await sameBrowser(browserId))return null;
    let active=await this.settings(profileId),nonce=active?.freshLoginNonce;
    if(!active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey)return null;
    if(nonce&&!/^[0-9a-f-]{36}$/.test(nonce))return null;
    const kind=initial?'initial':'verified';
    if(nonce&&active.freshLoginIntentKind!==kind)return null;
    const browserChanged=nonce&&(active.freshLoginBrowser!==browserId||active.freshLoginBrowserPid!==browserPid);
    // A cold start opens Bit with a new ownership tag. Link that exact launch
    // in one write below, without clearing the old evidence in between.
    const rebind=browserChanged&&active.bitOpenNonce;
    if(rebind){
      if(!initial||!interruptedInitialPage(active)||active.bitOpenStarted!==true||active.bitOpenRejected||
        active.bitOpenNonce===nonce||active.freshLoginBrowser===browserId||
        !this.browserProcessExited(active.freshLoginBrowserPid))return null;
      nonce='';
    }else if(browserChanged){
      // A different endpoint alone is not evidence that the prior browser has
      // stopped. Never issue another request while that process may still run.
      if(!this.browserProcessExited(active.freshLoginBrowserPid))return null;
      const pages=await this.pages(port),marker='about:blank#siyu-jst-login-'+nonce;
      const matches=pages.filter(page=>page.url===marker);
      if(matches.length>1||active.freshLoginNavigationStarted&&matches.length!==1||
        !await sameBrowser(browserId)||!this.browserProcessExited(active.freshLoginBrowserPid)||
        pageSignature(pages)!==pageSignature(await this.pages(port)))return null;
      const change=matches.length===1?{freshLoginBrowser:browserId,freshLoginBrowserPid:browserPid,
        freshLoginTarget:matches[0].id,freshLoginCreateStarted:true,freshLoginNavigationStarted:false,freshLoginNavigationAck:false,
        freshLoginFrame:'',freshLoginLoader:'',freshLoginErrorFrame:'',freshLoginErrorLoader:''}:{freshLoginNonce:'',freshLoginBrowser:'',freshLoginBrowserPid:0,
        freshLoginTarget:'',freshLoginCreateStarted:false,freshLoginNavigationStarted:false,freshLoginNavigationAck:false,
        freshLoginFrame:'',freshLoginLoader:'',freshLoginErrorFrame:'',freshLoginErrorLoader:''};
      await this.remember(profileId,setting.secret,change,auth.accountKey,{expected:{freshLoginNonce:nonce,
        freshLoginBrowser:active.freshLoginBrowser,freshLoginBrowserPid:active.freshLoginBrowserPid,
        freshLoginTarget:active.freshLoginTarget,freshLoginNavigationStarted:active.freshLoginNavigationStarted}});
      active=await this.settings(profileId);nonce=active.freshLoginNonce;
    }
    const initialReady=initial&&!active.tabId&&!active.submitted&&!active.challengeAttempted&&!active.loginReopened;
    const previousReady=!initial&&active.tabId===setting.tabId&&
      ((active.lastLoginVerified===true||active.unconfirmedRetryUsed&&active.unconfirmedSessionVerified&&
        active.unconfirmedChallengeCleared)&&active.submitted||active.loginCredentialUpdatedAfterReject===true&&!active.submitted);
    if(!nonce&&!initialReady&&!previousReady)return null;
    if(!nonce&&active.bitOpenNonce){
      const bitNonce=active.bitOpenNonce;
      if(!/^[0-9a-f-]{36}$/.test(bitNonce))return null;
      if(active.bitOpenStarted===false){
        await this.remember(profileId,setting.secret,{bitOpenNonce:'',bitOpenStarted:false,bitOpenRejected:false,bitOpenAttempts:0},auth.accountKey,
          {expected:{bitOpenNonce:bitNonce,bitOpenStarted:false}});
        active=await this.settings(profileId);
      }else if(active.bitOpenStarted===true){
        const marker='about:blank#siyu-jst-login-'+bitNonce,pages=await this.pages(port);
        const matches=pages.filter(page=>matchesLaunch(page.url,bitNonce));
        if(matches.length!==1||!await sameBrowser(browserId)||
          pageSignature(pages)!==pageSignature(await this.pages(port)))return null;
        const direct=matches[0].url!==marker;
        let frame;
        if(direct){
          const cdp=await this.connectPage(port,matches[0]);
          try{frame=(await cdp.send('Page.getFrameTree',{},3000))?.frameTree?.frame;}
          finally{cdp.close();}
          if(!frame?.id||!frame.loaderId||frameUrl(frame)!==matches[0].url||!await sameBrowser(browserId))return null;
        }
        if(rebind&&(!direct||stoppedNow()||pages.some(p=>p.id!==matches[0].id&&
          (isOwnedLoginForm(p)||matchesLaunch(p.url,active.freshLoginNonce)))||
          pageSignature(pages)!==pageSignature(await this.pages(port))||
          !this.browserProcessExited(active.freshLoginBrowserPid)))return null;
        await this.remember(profileId,setting.secret,{bitOpenNonce:'',bitOpenStarted:false,bitOpenRejected:false,bitOpenAttempts:0,
          freshLoginNonce:bitNonce,freshLoginIntentKind:kind,freshLoginBrowser:browserId,freshLoginBrowserPid:browserPid,
          freshLoginTarget:matches[0].id,freshLoginCreateStarted:true,freshLoginNavigationStarted:direct,
          freshLoginNavigationAck:direct,freshLoginFrame:frame?.id||'',freshLoginLoader:frame?.loaderId||'',freshLoginErrorFrame:'',freshLoginErrorLoader:''},
          auth.accountKey,{expected:{...(rebind?{freshLoginBrowser:active.freshLoginBrowser,
            freshLoginBrowserPid:active.freshLoginBrowserPid,freshLoginTarget:active.freshLoginTarget,
            pendingLoginGeneration:active.pendingLoginGeneration,challengeAttempted:active.challengeAttempted,
            loginSubmissionVersion:active.loginSubmissionVersion}:{}),
            bitOpenNonce:bitNonce,bitOpenStarted:true,freshLoginNonce:active.freshLoginNonce,
            tabId:active.tabId,submitted:active.submitted}});
        active=await this.settings(profileId);nonce=active.freshLoginNonce;
      }else return null;
    }
    const ready=async()=>{
      const pages=await this.pages(port),latest=await this.store.read(),current=await this.settings(profileId);
      const original=pages.find(item=>item.id===setting.tabId);
      // Keep at most one program-owned target. If it became a business page
      // and could not be safely reclaimed, never accumulate replacements.
      if(!nonce&&original&&!isOwnedLoginForm(original)&&current?.owned&&current.freshOwnedGeneration&&current.tabId===original.id)
        throw Object.assign(new Error('软件自建登录页已转为业务页，等待该页关闭后再登录'),{code:'AUTH'});
      const originalIsLogin=!!original&&isOwnedLoginForm(original);
      const otherLogin=pages.some(item=>item.id!==current?.freshLoginTarget&&isOwnedLoginForm(item));
      const owned=pages.find(item=>item.id===current?.freshLoginTarget);
      let inspectPages=pages,ownError=false;
      if(owned&&nonce&&owned.url==='about:blank#siyu-jst-login-'+nonce)inspectPages=pages.filter(item=>item.id!==owned.id);
      else if(owned&&current?.freshLoginErrorFrame&&current?.freshLoginErrorLoader){
        let cdp;
        try{cdp=await this.connectPage(port,owned);ownError=await this.freshErrorPage(cdp,current);}
        finally{cdp?.close();}
        if(ownError)inspectPages=pages.filter(item=>item.id!==owned.id);
      }
      if(stoppedNow()||latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
        !current?.enabled||current.secret!==setting.secret||current.accountKey!==auth.accountKey||
        originalIsLogin||otherLogin||(nonce&&(current.freshLoginNonce!==nonce||current.freshLoginIntentKind!==kind||current.freshLoginBrowser!==browserId||
          current.freshLoginBrowserPid!==browserPid))||
        !await sameBrowser(browserId)||!await this.expiredSessionWithoutCookie(port,auth,profileId,state.vendor.secret)||
        !await this.otherChallengesClear(port,inspectPages,'')||!await this.frameScopeClear(port,inspectPages)||
        pageSignature(pages)!==pageSignature(await this.pages(port))||!await this.isSliderWorkerIdle())return false;
      return sameBrowser(browserId);
    };
    const bindingCurrent=()=>{
      try{
        const current=this.store.readCurrent(),login=this.credentialsStore.readCurrent().autoLogin?.[profileId];
        return !stoppedNow()&&current.vendor?.profileId===profileId&&current.vendor.secret===state.vendor.secret&&
          !!login?.enabled&&login.secret===setting.secret&&login.accountKey===auth.accountKey&&
          login.freshLoginNonce===nonce&&login.freshLoginIntentKind===kind&&login.freshLoginBrowser===browserId&&login.freshLoginBrowserPid===browserPid;
      }catch{return false;}
    };
    if(!await ready())return null;
    if(!nonce){
      nonce=randomUUID();
      const expected=initial?{tabId:active.tabId,submitted:active.submitted,challengeAttempted:active.challengeAttempted,
        loginReopened:active.loginReopened,freshLoginNonce:active.freshLoginNonce}:
        {tabId:setting.tabId,unconfirmedRetryUsed:active.unconfirmedRetryUsed,
          unconfirmedSessionVerified:active.unconfirmedSessionVerified,unconfirmedChallengeCleared:active.unconfirmedChallengeCleared,
          lastLoginVerified:active.lastLoginVerified,submitted:active.submitted,
          loginCredentialUpdatedAfterReject:active.loginCredentialUpdatedAfterReject,freshLoginNonce:active.freshLoginNonce};
      await this.remember(profileId,setting.secret,{freshLoginNonce:nonce,freshLoginIntentKind:kind,freshLoginBrowser:browserId,freshLoginBrowserPid:browserPid,
        freshLoginTarget:'',freshLoginCreateStarted:false,freshLoginNavigationStarted:false,freshLoginNavigationAck:false,
        freshLoginFrame:'',freshLoginLoader:'',freshLoginErrorFrame:'',freshLoginErrorLoader:''},auth.accountKey,{expected});
      active=await this.settings(profileId);
    }
    const marker='about:blank#siyu-jst-login-'+nonce;
    let targetId=active.freshLoginTarget||'';
    if(!targetId){
      if(active.freshLoginCreateStarted===false){
        if(!await ready())return null;
        await this.remember(profileId,setting.secret,{freshLoginCreateStarted:true},auth.accountKey,
          {expected:{freshLoginNonce:nonce,freshLoginBrowser:browserId,freshLoginBrowserPid:browserPid,
            freshLoginTarget:'',freshLoginCreateStarted:false}});
        const abandonUnsent=async()=>{try{await this.credentialsStore.update(shared=>{
          const current=shared.autoLogin?.[profileId];
          if(current?.accountKey===auth.accountKey&&current.freshLoginNonce===nonce&&current.freshLoginBrowser===browserId&&
            current.freshLoginBrowserPid===browserPid&&current.freshLoginTarget===''&&current.freshLoginCreateStarted===true)
            current.freshLoginCreateStarted=false;
        });}catch{}};
        let browser,sent=false;
        try{browser=await this.connectBrowser(port);
          if(!await ready()||!bindingCurrent()){await abandonUnsent();return null;}
          sent=true;
          targetId=(await browser.send('Target.createTarget',
          {url:marker,background:true},8000))?.targetId||'';}
        catch{if(!sent)await abandonUnsent();return null;}finally{browser?.close();}
      }else{
        const matches=(await this.pages(port)).filter(page=>page.url===marker);
        if(matches.length!==1)return null;
        targetId=matches[0].id;
      }
      if(!targetId)return null;
      await this.remember(profileId,setting.secret,{freshLoginTarget:targetId},auth.accountKey,
        {expected:{freshLoginNonce:nonce,freshLoginBrowser:browserId,freshLoginBrowserPid:browserPid,freshLoginTarget:'',
          freshLoginCreateStarted:true}});
      active=await this.settings(profileId);
    }
    let page;
    for(let i=0;i<20;i++){
      page=(await this.pages(port)).find(item=>item.id===targetId);
      if(page)break;
      if(stoppedNow())throw stopped();
      await this.wait(250);
    }
    if(!page)return null;
    let ownedError=false;
    if(active.freshLoginErrorFrame&&active.freshLoginErrorLoader){
      let cdp;try{cdp=await this.connectPage(port,page);ownedError=await this.freshErrorPage(cdp,active);}
      finally{cdp?.close();}
    }
    if((page.url===marker||ownedError)&&!active.freshLoginNavigationStarted){
      if(!await ready())return null;
      await this.remember(profileId,setting.secret,{freshLoginNavigationStarted:true},auth.accountKey,
        {expected:{freshLoginNonce:nonce,freshLoginBrowser:browserId,freshLoginBrowserPid:browserPid,freshLoginTarget:targetId,
          freshLoginNavigationStarted:false}});
      const abandonUnsent=async(errorFrame='',errorLoader='')=>{try{await this.credentialsStore.update(shared=>{
        const current=shared.autoLogin?.[profileId];
        if(current?.accountKey===auth.accountKey&&current.freshLoginNonce===nonce&&current.freshLoginBrowser===browserId&&
          current.freshLoginBrowserPid===browserPid&&current.freshLoginTarget===targetId&&
          current.freshLoginNavigationStarted===true&&current.freshLoginNavigationAck===false){
          current.freshLoginNavigationStarted=false;
          if(errorFrame&&errorLoader){current.freshLoginErrorFrame=errorFrame;current.freshLoginErrorLoader=errorLoader;}
        }
      });}catch{}};
      if(!await ready()){await abandonUnsent();return null;}
      let cdp,sent=false;
      try{
        const current=(await this.pages(port)).find(item=>item.id===targetId);
        if(!current){await abandonUnsent();return null;}
        cdp=await this.connectPage(port,current);
        const sourceOk=current.url===marker?await cdp.evaluate('location.href')===marker:
          ownedError&&await this.freshErrorPage(cdp,active);
        if(!sourceOk||!await ready()||!bindingCurrent()){
          await abandonUnsent();return null;
        }
        sent=true;
        const result=await cdp.send('Page.navigate',{url:ACCOUNT_LOGIN_URL},8000);
        if(result?.errorText){
          const current=(await this.pages(port)).find(item=>item.id===targetId);
          if(current?.url===marker)await abandonUnsent();
          else if(result.frameId&&result.loaderId){
            for(let i=0;i<8;i++){
              if(await this.freshErrorPage(cdp,{freshLoginErrorFrame:result.frameId,freshLoginErrorLoader:result.loaderId})){
                await abandonUnsent(result.frameId,result.loaderId);break;
              }
              await this.wait(250);
            }
          }
          return null;
        }
        if(typeof result?.frameId!=='string'||!result.frameId||typeof result?.loaderId!=='string'||!result.loaderId)return null;
        await this.remember(profileId,setting.secret,{freshLoginNavigationAck:true,freshLoginFrame:result.frameId,
          freshLoginLoader:result.loaderId,freshLoginErrorFrame:'',freshLoginErrorLoader:''},auth.accountKey,{expected:{freshLoginNonce:nonce,freshLoginBrowser:browserId,
          freshLoginBrowserPid:browserPid,freshLoginTarget:targetId,freshLoginNavigationStarted:true,
          freshLoginNavigationAck:false}});
      }catch{if(!sent)await abandonUnsent();return null;}finally{cdp?.close();}
    }
    for(let i=0;i<20;i++){
      page=(await this.pages(port)).find(item=>item.id===targetId);
      active=await this.settings(profileId);
      if(page&&isFreshLoginDestination(page)&&active?.freshLoginNavigationAck===true){
        const latest=await this.store.read(),current=await this.settings(profileId);
        if(stoppedNow()||latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
          !current?.enabled||current.secret!==setting.secret||current.accountKey!==auth.accountKey||
          !await sameBrowser(browserId))return null;
        let cdp;
        try{
          cdp=await this.connectPage(port,page);
          if(!await this.freshPageMatchesNavigation(cdp,page,{freshOwnedGeneration:true,
            freshOwnedFrame:active.freshLoginFrame,freshOwnedLoader:active.freshLoginLoader}))return null;
        }finally{cdp?.close();}
        await this.remember(profileId,setting.secret,{tabId:targetId,owned:true,submitted:false,...resetChallenge(),
          freshLoginNonce:'',freshLoginIntentKind:'',freshLoginBrowser:'',freshLoginBrowserPid:0,freshLoginTarget:'',freshLoginCreateStarted:false,freshLoginNavigationStarted:false,
          freshLoginNavigationAck:false,freshLoginFrame:'',freshLoginLoader:'',freshLoginErrorFrame:'',freshLoginErrorLoader:'',
          freshOwnedGeneration:true,lastLoginVerified:false,loginCredentialUpdatedAfterReject:false,
          freshOwnedFrame:active.freshLoginFrame,freshOwnedLoader:active.freshLoginLoader,
          freshOwnedBrowser:browserId,freshOwnedBrowserPid:browserPid,freshOwnedNonce:nonce},auth.accountKey,
          {expected:{freshLoginNonce:nonce,freshLoginBrowser:browserId,freshLoginBrowserPid:browserPid,
            freshLoginTarget:targetId,freshLoginNavigationStarted:true,freshLoginNavigationAck:true,
            freshLoginFrame:active.freshLoginFrame,freshLoginLoader:active.freshLoginLoader}});
        return this.settings(profileId);
      }
      if(stoppedNow())throw stopped();
      await this.wait(250);
    }
    return null;
  }

  // A different tab may contain a verification already in progress. Do not
  // reload or resubmit while any relevant tab cannot be inspected safely.
  async otherChallengesClear(port,pages,currentId){
    for(const page of pages){
      if(page.id===currentId)continue;
      let origin;try{origin=new URL(page.url).origin;}catch{continue;}
      if(!['https://account.scm121.com','https://gyl.scm121.com'].includes(origin))continue;
      let cdp;
      try{
        cdp=await this.connectPage(port,page);
        const snapshot=await this.probeChallenge(cdp,{origin});
        if(!snapshot.observed||snapshot.visible)return false;
      }catch{return false;}
      finally{cdp?.close();}
    }
    return true;
  }

  // The normal login probe observes top-level pages. The exceptional retry is
  // stricter: unsupported vendor pages or relevant child frames are unknown.
  async hiddenOpaqueBlankFrame(cdp,frame){
    if(!opaqueBlankFrame(frame))return false;
    let objectId='';
    try{
      await cdp.send('DOM.enable',{},3000);
      const owner=await cdp.send('DOM.getFrameOwner',{frameId:frame.id},3000);
      const node=await cdp.send('DOM.resolveNode',{backendNodeId:owner.backendNodeId},3000);
      objectId=node?.object?.objectId;if(!objectId)return false;
      const result=await cdp.send('Runtime.callFunctionOn',{objectId,returnByValue:true,
        functionDeclaration:`function(){const r=this.getBoundingClientRect();
          for(let node=this;node;node=node.parentElement){const s=getComputedStyle(node);
            if(s.display==='none'||s.visibility==='hidden'||Number(s.opacity)===0)return false;}
          return r.width>1&&r.height>1;}`},3000);
      return !result?.exceptionDetails&&result?.result?.value===false;
    }catch{return false;}finally{if(objectId)try{await cdp.send('Runtime.releaseObject',{objectId},3000);}catch{}}
  }

  async frameScopeClear(port,pages){
    for(const page of pages){
      let url;try{url=new URL(page.url);}catch{continue;}
      if(verificationHost(url.hostname))return false;
      if(!relatedVendorHost(url.hostname))continue;
      if(!['https://account.scm121.com','https://gyl.scm121.com'].includes(url.origin))return false;
      let cdp;
      try{
        cdp=await this.connectPage(port,page);
        const result=await cdp.send('Page.getFrameTree',{},3000),root=result?.frameTree;
        if(!root?.frame||!Array.isArray(root.childFrames||[]))return false;
        const pending=[...(root.childFrames||[])];
        while(pending.length){
          const item=pending.pop();if(!item?.frame||!Array.isArray(item.childFrames||[]))return false;
          if(opaqueBlankFrame(item.frame)){
            if(!await this.hiddenOpaqueBlankFrame(cdp,item.frame))return false;
            pending.push(...(item.childFrames||[]));continue;
          }
          // A blank/srcdoc/data frame with no origin cannot be attributed to
          // another site, so its contents must not be assumed irrelevant.
          if(!item.frame.securityOrigin&&/^(?:about:|data:|blob:|javascript:|$)/i.test(String(item.frame.url||'')))return false;
          for(const value of [item.frame.url,item.frame.securityOrigin]){
            if(!value)continue;
            try{const host=new URL(value).hostname;if(relatedVendorHost(host)||verificationHost(host))return false;}catch{return false;}
          }
          pending.push(...(item.childFrames||[]));
        }
      }catch{return false;}finally{cdp?.close();}
    }
    return true;
  }

  async windowChallengesClear(port){
    try{
      const first=await this.pages(port);
      const relevant=first.some(page=>{try{return ['https://account.scm121.com','https://gyl.scm121.com'].includes(new URL(page.url).origin);}catch{return false;}});
      return relevant&&await this.otherChallengesClear(port,first,'')&&pageSignature(first)===pageSignature(await this.pages(port));
    }catch{return false;}
  }

  async challengeScopeClear(port,pages){
    try{
      const supported=pages.some(page=>{try{return ['https://account.scm121.com','https://gyl.scm121.com']
        .includes(new URL(page.url).origin);}catch{return false;}});
      return (!supported||await this.otherChallengesClear(port,pages,''))&&await this.frameScopeClear(port,pages)&&
        pageSignature(pages)===pageSignature(await this.pages(port));
    }catch{return false;}
  }

  async retryPageReady(port,page,cdp,auth,{expiredKey='',strictFrames=false,beforeLogin=false}={}){
    try{
      const first=await this.pages(port),current=first.find(item=>item.id===page.id);
      const origin=new URL(page.url).origin;
      if(!current||new URL(current.url).origin!==origin||
        !['https://account.scm121.com','https://gyl.scm121.com'].includes(origin)||
        strictFrames&&first.some(item=>item.id!==page.id&&isOwnedLoginForm(item)))return false;
      const snapshot=await this.probeChallenge(cdp,{origin});
      const expired=snapshot.expired&&!!expiredKey&&snapshot.key===expiredKey;
      if(!snapshot.observed||(snapshot.visible&&!expired))return false;
      const cookie=await this.loginCookie(cdp,auth);
      if(cookie.state!=='absent'&&!(beforeLogin&&cookie.state==='present'&&
        this.candidateRejected(port,auth,cookie.token)))return false;
      if(!await this.otherChallengesClear(port,first,page.id))return false;
      const last=await this.pages(port);
      if(pageSignature(first)!==pageSignature(last)||strictFrames&&!await this.frameScopeClear(port,last))return false;
      return pageSignature(first)===pageSignature(await this.pages(port));
    }catch{return false;}
  }

  // Keep the actual selected tab unchanged. Chromium may suspend animations in
  // a background login tab, so enable rendering only on this CDP connection.
  async verifyRenderedChallenge({cdp,page,port,origin,snapshot,state,auth,profileId,setting,signal,requireAbsent=false,
    refreshBeforeAttempt=true,requireIdleWorker=false,strictFrameScope=false,bringToFront=true}){
    const stoppedNow=()=>signal.aborted||this.closed;
    let focusRequested=false;
    try{
      if(snapshot.pageHidden||snapshot.renderReady===false){
        focusRequested=true;
        try{await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true},3000);}
        catch{return {status:'not_attempted',key:snapshot.key,reason:'后台验证页面无法渲染'};}
        // Focus emulation alone does not unhide an occluded/minimized Bit
        // window (SY0002 d3471004 stayed visibilityState=hidden and every
        // attempt burned budget as not_attempted). Bring the page to front
        // so it actually renders before the probe loop below. The legacy
        // background compensation keeps its no-foreground invariant and
        // opts out via bringToFront=false.
        if(bringToFront)try{await cdp.send('Page.bringToFront',{},3000);}catch{}
      }
      let current;
      for(let elapsed=0;elapsed<=3000;elapsed+=100){
        if(stoppedNow())throw stopped();
        current=await this.probeChallenge(cdp,{origin});
        if(!current.observed||!current.visible||
          (snapshot.key&&current.key&&current.key!==snapshot.key))return {status:'unconfirmed',key:snapshot.key};
        if(current.renderReady!==false&&current.pageHidden!==true)break;
        if(elapsed<3000)try{await this.renderWait(100,undefined,{signal});}catch{throw stopped();}
      }
      if(current.renderReady===false||current.pageHidden===true)return {status:'not_attempted',key:snapshot.key,reason:'验证页面尚未显示'};
      const latest=await this.store.read(),active=await this.settings(profileId);
      if(latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
        !active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey||stoppedNow())throw stopped();
      if(requireAbsent){
        const pages=await this.pages(port),same=pages.find(item=>item.id===page.id);
        let sameOrigin=false;try{sameOrigin=new URL(same?.url).origin===origin;}catch{}
        if(!sameOrigin||(await this.loginCookie(cdp,auth)).state!=='absent'||
          !await this.otherChallengesClear(port,pages,page.id)||(strictFrameScope&&!await this.frameScopeClear(port,pages))||
          pageSignature(pages)!==pageSignature(await this.pages(port)))
          return {status:'unconfirmed',key:snapshot.key};
        const final=await this.probeChallenge(cdp,{origin});
        if(!final.observed||!final.visible||!final.key||final.key!==snapshot.key||final.renderReady===false||final.pageHidden===true)
          return {status:'unconfirmed',key:snapshot.key};
      }
      const runAttempt=async({key,beforeDispatch}={})=>{
        if(requireAbsent){
          const expectedKey=key||snapshot.key,pages=await this.pages(port),same=pages.find(item=>item.id===page.id);
          let sameOrigin=false;try{sameOrigin=new URL(same?.url).origin===origin;}catch{}
          if(!sameOrigin||!await this.otherChallengesClear(port,pages,page.id)||
            (strictFrameScope&&!await this.frameScopeClear(port,pages))||
            pageSignature(pages)!==pageSignature(await this.pages(port)))throw new Error('验证状态待确认');
          const latest=await this.store.read(),active=await this.settings(profileId);
          if(latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
            !active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey||stoppedNow())throw stopped();
          if((await this.loginCookie(cdp,auth)).state!=='absent')throw new Error('验证状态待确认');
          const final=await this.probeChallenge(cdp,{origin});
          if(!final.observed||!final.visible||!final.key||final.key!==expectedKey||
            final.renderReady===false||final.pageHidden===true||stoppedNow())throw new Error('验证状态待确认');
          if((await this.loginCookie(cdp,auth)).state!=='absent')throw new Error('验证状态待确认');
          const last=await this.store.read(),lastSetting=await this.settings(profileId);
          if(last.vendor?.profileId!==profileId||last.vendor.secret!==state.vendor.secret||
            !lastSetting?.enabled||lastSetting.secret!==setting.secret||lastSetting.accountKey!==auth.accountKey||stoppedNow())throw stopped();
        }
        if(requireIdleWorker&&!await this.isSliderWorkerIdle())throw new Error('验证组件仍在运行');
        await beforeDispatch?.();if(stoppedNow())throw stopped();
        if(requireAbsent){
          // The barrier and worker check are asynchronous. Repeat the binding
          // and cookie checks after both, immediately before dispatch.
          const latest=await this.store.read(),active=await this.settings(profileId);
          if(latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
            !active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey||stoppedNow())throw stopped();
          if((await this.loginCookie(cdp,auth)).state!=='absent'||stoppedNow())throw new Error('验证状态待确认');
          if(typeof this.store.readCurrent!=='function'||typeof this.credentialsStore.readCurrent!=='function')
            throw new Error('验证绑定无法确认');
          const finalState=this.store.readCurrent(),finalSetting=this.credentialsStore.readCurrent().autoLogin?.[profileId];
          if(finalState.vendor?.profileId!==profileId||finalState.vendor.secret!==state.vendor.secret||
            !finalSetting?.enabled||finalSetting.secret!==setting.secret||finalSetting.accountKey!==auth.accountKey||stoppedNow())throw stopped();
        }
        return this.runSliderAttempt({port,targetId:page.id,expectedKey:key||'',
          ...(requireAbsent?{expectedAccountKey:auth.accountKey}:{}),
          ...(strictFrameScope?{bindingGuard:{profileId,accountKey:auth.accountKey,
            vendorFile:this.store.file,credentialsFile:this.credentialsStore.file,
            vendorSecretHash:createHash('sha256').update(state.vendor.secret).digest('hex'),
            credentialsSecretHash:createHash('sha256').update(setting.secret).digest('hex')}}:{})});
      };
      return await this.verifyChallenge({cdp,origin,runAttempt,
        isStopped:stoppedNow,maxAttempts:1,refreshBeforeAttempt});
    }finally{
      if(focusRequested)try{await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:false},3000);}catch{}
    }
  }

  async closeOwned(port,profileId,secret,setting){
    if(!setting?.owned||!setting.tabId)return;
    // Old versions did not persist sufficient creation identity. Treat their
    // remaining page as user-owned, and leave new owned login forms in place
    // for reuse. The separately verified redirect is the only cleanup case.
    let page;
    try{page=(await this.pages(port)).find(item=>item.id===setting.tabId);}
    catch{return;}
    if(!page||setting.freshOwnedGeneration!==true)
      await this.remember(profileId,secret,{tabId:'',owned:false,submitted:false,...resetChallenge()});
  }

  async reclaimConfirmedRedirect({port,profileId,setting,auth,candidate,encrypted,observationEpoch}){
    const active=await this.settings(profileId),id=active?.tabId;
    if(!id||!active.enabled||!active.owned||active.freshOwnedGeneration!==true||!active.lastLoginVerified||
      hasPendingLoginVerification(active,this.now())||!active.freshOwnedFrame||!active.freshOwnedBrowser||
      !Number.isSafeInteger(active.freshOwnedBrowserPid)||active.freshOwnedBrowserPid<=0||
      !/^[0-9a-f-]{36}$/.test(active.freshOwnedNonce||'')||
      active.secret!==setting.secret||active.accountKey!==auth.accountKey||this.closed||this.pending)return false;
    if(loginObservationEpoch(profileId,auth.accountKey)!==observationEpoch||
      isInMemoryLoginPending(profileId,auth.accountKey,encrypted,candidate.token))return false;
    const sameProfile=async()=>{
      const bit=await this.bitService();bit.resetCache?.();const ports=await bit.ports();
      return Number(ports?.[profileId])===Number(port)&&!Object.entries(ports||{}).some(([key,value])=>
        key.toLowerCase()!==profileId.toLowerCase()&&Number(value)===Number(port));
    };
    const pages=await this.pages(port),page=pages.find(item=>item.id===id);
    if(!page||page.url!==CHANNEL_URL||!await sameProfile()||await this.browserInstanceId(port)!==active.freshOwnedBrowser||
      await this.browserProcessId(port)!==active.freshOwnedBrowserPid||!await this.challengeScopeClear(port,pages))return false;
    let cdp,browser;
    try{
      cdp=await this.connectPage(port,page);browser=await this.connectBrowser(port);
      const tree=await cdp.send('Page.getFrameTree',{},3000),frame=tree?.frameTree?.frame;
      const history=await cdp.send('Page.getNavigationHistory',{},3000),entries=history?.entries,index=history?.currentIndex;
      if(frame?.id!==active.freshOwnedFrame||frame.url!==CHANNEL_URL||typeof frame.loaderId!=='string'||!frame.loaderId||
        !Array.isArray(entries)||!Number.isInteger(index)||index<1||index!==entries.length-1||
        entries[index]?.url!==CHANNEL_URL||![ACCOUNT_LOGIN_URL,loginStartUrl(active.freshOwnedNonce),'about:blank#siyu-jst-login-'+active.freshOwnedNonce]
          .includes(entries[index-1]?.url))return false;
      const clean=()=>cdp.evaluate('('+backgroundRedirectIsClean.toString()+')('+JSON.stringify(CHANNEL_URL)+')',3000);
      if(await clean()!==true||!await this.isCandidateCookieCurrent(port,auth,candidate))return false;
      const finalPages=await this.pages(port);
      if(pageSignature(finalPages)!==pageSignature(pages)||!await this.challengeScopeClear(port,finalPages)||
        await this.browserInstanceId(port)!==active.freshOwnedBrowser||
        await this.browserProcessId(port)!==active.freshOwnedBrowserPid||!await sameProfile()||
        !await this.isCandidateCookieCurrent(port,auth,candidate)||this.closed||this.pending)return false;
      // These target/document checks are intentionally after the slower
      // cross-window, cookie and Bit checks, immediately before closing.
      const info=await browser.send('Target.getTargetInfo',{targetId:id},3000);
      const lastTree=await cdp.send('Page.getFrameTree',{},3000),lastFrame=lastTree?.frameTree?.frame;
      if(info?.targetInfo?.targetId!==id||info.targetInfo.url!==CHANNEL_URL||lastFrame?.id!==frame.id||
        lastFrame.loaderId!==frame.loaderId||lastFrame.url!==CHANNEL_URL||await clean()!==true)return false;
      const finalInfo=await browser.send('Target.getTargetInfo',{targetId:id},3000);
      const finalTree=await cdp.send('Page.getFrameTree',{},3000),finalFrame=finalTree?.frameTree?.frame;
      if(finalInfo?.targetInfo?.targetId!==id||finalInfo.targetInfo.url!==CHANNEL_URL||
        finalFrame?.id!==frame.id||finalFrame.loaderId!==frame.loaderId||finalFrame.url!==CHANNEL_URL)return false;
      const state=this.store.readCurrent(),login=this.credentialsStore.readCurrent().autoLogin?.[profileId];
      if(state.vendor?.profileId!==profileId||state.vendor.secret!==encrypted||!login?.enabled||login.tabId!==id||
        login.secret!==setting.secret||login.accountKey!==auth.accountKey||!login.lastLoginVerified||
        login.freshOwnedBrowser!==active.freshOwnedBrowser||login.freshOwnedBrowserPid!==active.freshOwnedBrowserPid||
        login.freshOwnedNonce!==active.freshOwnedNonce||
        loginObservationEpoch(profileId,auth.accountKey)!==observationEpoch||
        isInMemoryLoginPending(profileId,auth.accountKey,encrypted,candidate.token)||
        hasPendingLoginVerification(login,this.now()))return false;
      const closed=await browser.send('Target.closeTarget',{targetId:id},3000);
      if(closed?.success===false)return false;
      await this.remember(profileId,setting.secret,{tabId:'',owned:false,submitted:false,...resetChallenge(),lastLoginVerified:true},
        auth.accountKey,{allowDisabled:true,requireIdle:true,expected:{tabId:id,freshOwnedGeneration:true,
          freshOwnedBrowser:active.freshOwnedBrowser,freshOwnedBrowserPid:active.freshOwnedBrowserPid,
          freshOwnedNonce:active.freshOwnedNonce,
          pendingLoginVerification:false,lastLoginVerified:true}});
      return true;
    }finally{cdp?.close();browser?.close();}
  }

  // A recovery run starts from a clean window: close this program's stale
  // tabs (leftover marker/blank pages, stale verification pages, its own
  // converted login page after the lease) before logging in from scratch.
  // Best-effort: a cleanup failure never blocks the recovery itself.
  async cleanupStaleTabs({port,profileId,setting,signal}){
    const closed=[];let remainingPages=null;
    try{
      const active=await this.settings(profileId);
      if(!active?.enabled||active.secret!==setting.secret||active.accountKey!==setting.accountKey)
        return {setting,pages:null};
      const pages=await this.pages(port);
      remainingPages=pages;
      const leaseExpired=challengeBudgetLeaseExpired(active,this.now());
      const sliderVisibleIds=new Set(),expiredSliderIds=new Set();
      for(const page of pages){
        // Probe only pages cleanup could actually select: our recorded
        // tab always (an expired slider image on our own login page must
        // be caught before the budget lease, not after), other platform
        // pages only once the budget lease expired. A tab we do not own
        // is never connected to before the lease.
        let parsed;try{parsed=new URL(page.url);}catch{continue;}
        if(!['https://account.scm121.com','https://gyl.scm121.com'].includes(parsed.origin))continue;
        if(page.id!==active.tabId&&!leaseExpired&&
          !(parsed.origin==='https://gyl.scm121.com'&&parsed.pathname.startsWith('/channel/goodsDetailNew/')))continue;
        let cdp;
        try{
          cdp=await this.connectPage(port,page);
          const snapshot=await this.probeChallenge(cdp,{origin:parsed.origin});
          if(snapshot.visible)sliderVisibleIds.add(page.id);
          if(snapshot.expired)expiredSliderIds.add(page.id);
        }catch{}finally{cdp?.close();}
      }
      const selections=selectStaleTabs(pages,active,{sliderVisibleIds,expiredSliderIds,leaseExpired});
      if(!selections.length)return {setting,pages:remainingPages};
      const browser=await this.connectBrowser(port);
      try{
        for(const selection of selections){
          if(signal?.aborted||this.closed)break;
          if(selection.reason==='owned_converted'){
            // Only reclaim our own converted page when it is provably clean
            // (no user input), mirroring reclaimConfirmedRedirect's guard.
            const page=pages.find(item=>item.id===selection.id);
            let clean=false,cdp;
            try{
              cdp=await this.connectPage(port,page);
              clean=page.url===CHANNEL_URL&&await cdp.evaluate(
                '('+backgroundRedirectIsClean.toString()+')('+JSON.stringify(CHANNEL_URL)+')',3000)===true;
            }catch{}finally{cdp?.close();}
            if(!clean)continue;
          }
          if(signal?.aborted||this.closed)break;
          const result=await browser.send('Target.closeTarget',{targetId:selection.id},3000).catch(()=>null);
          if(signal?.aborted||this.closed)break;
          if(result?.success===false)continue;
          closed.push(selection);
          this.logEvent({event:'stale_tab_closed',profileId,gate:'tab_cleanup',status:selection.reason});
          if(selection.id===active.tabId){
            await this.remember(profileId,setting.secret,{tabId:'',owned:false,submitted:false,...resetChallenge(),
              lastLoginVerified:active.lastLoginVerified===true},setting.accountKey);
          }
        }
      }finally{browser.close();}
    }catch{}
    if(closed.length){
      const closedIds=new Set(closed.map(item=>item.id));
      remainingPages=(remainingPages||[]).filter(page=>!closedIds.has(page.id));
      const next=await this.settings(profileId);
      if(next?.enabled&&next.secret===setting.secret&&next.accountKey===setting.accountKey)
        return {setting:next,pages:remainingPages};
    }
    return {setting,pages:remainingPages};
  }

  async run({state,auth,profileId,setting,signal,progress=()=>{}}){
    const defer=kind=>Object.assign(new Error(waitMessage(kind)),{code:'AUTH',loginTimeout:kind});
    const check=()=>{if(signal.aborted||this.closed)throw stopped();};
    check();
    let credentials;
    try{credentials=JSON.parse(this.credentialsStore.decrypt(setting.secret));}
    catch{throw Object.assign(new Error('自动登录账号无法读取，请重新保存'),{code:'AUTH'});}
    if(!credentials?.username||!credentials?.password||credentials.agreed!==true)
      throw Object.assign(new Error('自动登录账号信息不完整'),{code:'AUTH'});
    this.setStatus('正在恢复聚水潭登录');
    const bit=await this.bitService();
    check();
    const port=await this.ensureProfilePort({bit,profileId,state,auth,setting,signal});
    if(!port)throw Object.assign(new Error('比特窗口启动结果待确认，正在检查'),{code:'AUTH'});
    check();
    const currentLogin=await this.settings(profileId);
    if(!currentLogin?.enabled||currentLogin.secret!==setting.secret||currentLogin.accountKey!==auth.accountKey)throw stopped();
    setting=currentLogin;
    this.logEvent({event:'login_recovery_start',profileId,gate:'recovery'});
    const cleaned=await this.cleanupStaleTabs({port,profileId,setting,signal});
    setting=cleaned.setting;let seededPages=cleaned.pages;
    check();
    let tabId=setting.tabId||'',submitted=!!setting.submitted,challengeAttempted=!!setting.challengeAttempted,
      challengePassed=!!setting.challengePassed,challengeHidden=!!setting.challengeHidden,
      challengeKey=setting.challengeKey||'',challengeRounds=Math.max(0,Number(setting.challengeRounds)||0),
      // An older release could already have dragged up to three times within
      // one recorded round. Permit only one conservative recovery attempt.
      // Persisted zeros are real values (a budget-lease reset writes them);
      // only a missing counter falls back to the conservative legacy guess,
      // otherwise the reset's parked state re-derives into unconfirmed/2/1
      // and no lease or retry path can ever fire again.
      challengeAttempts=Number.isFinite(Number(setting.challengeAttempts))?
        Math.max(0,Number(setting.challengeAttempts)):(challengeAttempted?2:0),
      challengeAt=Number(setting.challengeAt)||0,challengeOutcome=typeof setting.challengeOutcome==='string'?
        setting.challengeOutcome:(challengePassed?'passed':challengeAttempted?'unconfirmed':''),
      challengeReloaded=!!setting.challengeReloaded,
      challengeReason=typeof setting.challengeReason==='string'?setting.challengeReason.slice(0,120):'',
      legacyRenderRetryUsed=!!setting.legacyRenderRetryUsed,unconfirmedRetryUsed=!!setting.unconfirmedRetryUsed,
      challengeReloadedAt=Number(setting.challengeReloadedAt)||0,loginReopened=!!setting.loginReopened,
      emptyFormSince=0,idleSubmittedSince=0,rejection=null,notAttemptedRefunds=0,submissionVersion=setting.loginSubmissionVersion,
      notified=false,loops=0,nextReadAt=0,nextCookieCheckAt=0,waitingReason=null,readSlot=null,
      challengeObserved=false,riskObserved=false,lastChallengeObservation=0,lastRiskObservation=0,
      unconfirmedKey='',unconfirmedSince=0,
      maintenanceReady=!this.requireLegacyReservation,maintenanceReservationMade=false;
    const reportChallenge=(status,observedAt)=>{
      if(status==='unknown'){riskObserved=false;lastRiskObservation=0;}
      const expected={profileId,accountKey:auth.accountKey,secret:state.vendor.secret};
      try{Promise.resolve(this.onChallengeObservation(status,expected,observedAt)).catch(()=>{});}catch{}
    };
    // Older releases did not identify their own submissions. Give an already
    // submitted, owned legacy login one bounded recovery if its page carries
    // a password-error notice; new submissions are marked before clicking.
    const legacySubmitted=setting.submitted===true&&setting.owned===true&&!!setting.tabId&&
      setting.loginSubmissionVersion===undefined;
    // A legacy in-progress login has already used one challenge, even if it
    // was saved before the round counter existed. A persisted 0 is a real
    // post-reset value, not a missing counter.
    if(challengeAttempted&&!challengeRounds&&setting.challengeRounds===undefined)challengeRounds=1;
    // Old versions persisted only "attempted". Wait before resuming so a
    // result already in flight cannot immediately cause a second drag.
    if(challengeAttempted&&!challengePassed&&!challengeAt){
      challengeAt=this.now();
      await this.remember(profileId,setting.secret,{challengeAttempts,challengeAt,challengeOutcome});
    }
    // Budget lease: an exhausted round (blocked/unconfirmed/not_attempted)
    // older than the lease starts over instead of waiting forever. This is
    // the exit for the SY0002 d3471004 state (unconfirmed, attempts=3).
    // submitted is kept: the form-stalled reload or a fresh attempt in
    // canAttempt moves the login forward from here.
    if(challengeBudgetLeaseExpired({challengeAttempted,challengePassed,challengeOutcome,challengeAttempts,
      challengeRounds,challengeAt,unconfirmedRetryUsed,loginRejected:setting.loginRejected,
      unconfirmedSessionVerified:setting.unconfirmedSessionVerified,unconfirmedChallengeCleared:setting.unconfirmedChallengeCleared},this.now())){
      // Clear the attempted/passed/hidden markers too: leaving attempted=true
      // with an empty outcome parks the loop (canAttempt needs passed, retry
      // needs a spent outcome), which is how d3471004 stayed stuck after the
      // first lease reset on SY0002.
      challengeRounds=0;challengeAttempts=0;challengeOutcome='';challengeKey='';
      challengeAttempted=false;challengePassed=false;challengeHidden=false;
      challengeReloaded=false;challengeReloadedAt=0;loginReopened=false;unconfirmedRetryUsed=false;
      this.logEvent({event:'challenge_budget_lease_reset',profileId,gate:'challenge_budget',status:'lease_expired'});
      await this.remember(profileId,setting.secret,{challengeRounds,challengeAttempts,challengeOutcome,
        challengeKey,challengeAttempted,challengePassed,challengeHidden,
        challengeReloaded,challengeReloadedAt,loginReopened,unconfirmedRetryUsed:false});
    }
    const finish=async candidate=>{
      const active=await this.settings(profileId);
      check();
      if(active?.secret!==setting.secret||active.accountKey!==auth.accountKey)throw stopped();
      if(hasPendingLoginVerification(active,this.now()))return this.acceptCandidate({candidate,state,auth,profileId,setting:active,port,signal,
        closeLoginPage:false,verificationVisible:true,preserveGeneration:true});
      let clear=false;
      try{clear=await this.challengeScopeClear(port,await this.pages(port));}catch{}
      check();
      return this.acceptCandidate({candidate,state,auth,profileId,setting,port,signal,...(!clear?
        {closeLoginPage:false,verificationVisible:true,preserveGeneration:true}:{})});
    };
    const challengeState=snapshot=>({visible:snapshot.visible,key:snapshot.key,attempted:challengeAttempted,
      passed:challengePassed,hidden:challengeHidden,lastKey:challengeKey,rounds:challengeRounds});
    const canAttempt=snapshot=>shouldAttemptLoginChallenge(challengeState(snapshot));
    const isNewChallenge=snapshot=>shouldAttemptLoginChallenge({...challengeState(snapshot),rounds:0});
    const freshGeneration=async()=>{
      if(!maintenanceReady||!((setting.lastLoginVerified===true||setting.unconfirmedRetryUsed&&
        setting.unconfirmedSessionVerified&&setting.unconfirmedChallengeCleared)&&submitted||
        setting.loginCredentialUpdatedAfterReject===true&&!submitted))return null;
      const next=await this.freshLoginPage({port,profileId,state,auth,setting,bit,signal});
      if(next)return next;
      const pending=await this.settings(profileId);
      if(pending?.freshLoginNonce||pending?.bitOpenNonce&&pending.bitOpenStarted){
        throw defer('page');
      }
      return null;
    };
    const interrupt=()=>{if(challengeObserved||riskObserved)reportChallenge('unknown');};
    signal.addEventListener('abort',interrupt,{once:true});
    try{for(;;){
      check();
      const currentState=await this.store.read();
      check();
      if(currentState.vendor?.profileId!==profileId||currentState.vendor.secret!==state.vendor.secret)
        throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
      let candidate=null;
      if(!readSlot&&this.now()>=nextReadAt){
        const slot={done:false};
        slot.promise=this.readCandidate(port,auth).then(value=>{slot.value=value;slot.done=true;},error=>{slot.error=error;slot.done=true;});
        readSlot=slot;
      }
      if(readSlot&&!readSlot.done){
        // Do not let a slow shop request hide a newly displayed CAPTCHA.
        let timer;
        try{await Promise.race([readSlot.promise,new Promise(resolve=>{timer=setTimeout(resolve,200);})]);}
        finally{clearTimeout(timer);}
        check();
      }
      if(readSlot?.done){
        if(readSlot.error)throw readSlot.error;
        candidate=readSlot.value;readSlot=null;
        if(candidate?.waitReason){
          if(candidate.security&&(!riskObserved||!lastRiskObservation||this.now()-lastRiskObservation>=CHALLENGE_OBSERVATION_MS)){
            riskObserved=true;lastRiskObservation=this.now();reportChallenge('needs_verification',candidate.observedAt);
          }
          if(!candidate.security&&riskObserved&&!challengeObserved){riskObserved=false;reportChallenge('unknown',candidate.observedAt);}
          waitingReason=candidate;candidate=null;
          // Keep inspecting the page during a risk prompt, but don't call the
          // shop API every second while the provider is rejecting requests.
          nextReadAt=this.now()+5000;
        }else{
          if(!candidate&&riskObserved&&!challengeObserved){riskObserved=false;reportChallenge('unknown');}
          waitingReason=null;nextReadAt=0;
        }
      }
      check();
      if(waitingReason&&!submitted&&!waitingReason.security){
        this.setStatus(waitingReason.waitReason);
        await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
        try{await this.wait(15000,undefined,{signal});}catch{check();throw stopped();}
        nextReadAt=0;
        continue;
      }
      if(waitingReason?.security&&!submitted)this.setStatus(waitingReason.waitReason);
      let pages=seededPages||await this.pages(port);seededPages=null;
      check();
      let page=pages.find(item=>item.id===tabId);
      if(page&&!isLoginPage(page))page=null;
      // Once a login has a recorded tab, another pre-existing tab is not a
      // replacement. Observe the account while the original is unavailable,
      // including after restart; never refresh or submit someone else's page.
      if(!page&&(tabId||submitted||loginReopened||challengeAttempted)){
        rejection=null;
        // A missing or navigated page breaks the uninterrupted observation.
        unconfirmedKey='';unconfirmedSince=0;
        if(challengeObserved){challengeObserved=false;lastChallengeObservation=0;reportChallenge('unknown');}
        if(candidate){
          if(setting.freshLoginNonce||setting.bitOpenNonce||unconfirmedRetryUsed&&['pending','unconfirmed'].includes(challengeOutcome))
            return this.acceptCandidate({candidate,state,auth,profileId,setting,port,signal,closeLoginPage:false,
              verificationVisible:true,preserveGeneration:true});
          return finish(candidate);
        }
        if(!readSlot&&!waitingReason){
          const next=await freshGeneration()||(maintenanceReady&&await this.resumeLaunchedLogin({port,profileId,state,auth,setting,bit,pages,signal}));
          if(next)return this.run({state,auth,profileId,setting:next,signal,progress});
          if(setting.bitOpenNonce&&setting.freshOwnedGeneration&&submitted)throw defer('idle');
        }
        if(++loops>=(challengePassed?60:12)&&!notified){
          notified=true;this.setStatus(challengePassed?'验证已通过，登录状态待确认':'等待聚水潭登录验证');
          await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
        try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
        continue;
      }
      if(!page){
        if(candidate){
          if(setting.freshLoginNonce||setting.bitOpenNonce)
            return this.acceptCandidate({candidate,state,auth,profileId,setting,port,signal,closeLoginPage:false,
              verificationVisible:true,preserveGeneration:true});
          return finish(candidate);
        }
        if(!submitted&&waitingReason?.security){
          if(++loops>=12&&!notified){notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
          try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
          continue;
        }
        if(!submitted&&readSlot){
          try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
          continue;
        }
        if(setting.freshLoginNonce&&setting.freshLoginIntentKind==='initial'){
          const next=await this.freshLoginPage({port,profileId,state,auth,setting,bit,signal,initial:true});
          if(next)return this.run({state,auth,profileId,setting:next,signal,progress});
          throw defer('page');
        }
        // An existing account page belongs to the user unless the exact tab
        // was recorded by this recovery. Observe it; never fill or close it.
        if(pages.some(item=>isOwnedLoginForm(item)&&!(setting.bitOpenStarted&&setting.bitOpenNonce&&item.url===loginStartUrl(setting.bitOpenNonce)))){
          this.setStatus('检测到已有登录页，等待登录结果');
          try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
          continue;
        }
        const next=await this.freshLoginPage({port,profileId,state,auth,setting,bit,signal,initial:true});
        if(next)return this.run({state,auth,profileId,setting:next,signal,progress});
        const pendingPage=await this.settings(profileId);
        if(pendingPage?.freshLoginNonce||pendingPage?.bitOpenNonce&&pendingPage.bitOpenStarted)
          throw defer('page');
        this.setStatus('登录状态暂时无法确认');
        try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
        continue;
      }
      if(page){
        const cdp=await this.connectPage(port,page);
        try{
          const view=await cdp.evaluate('('+loginPageState.toString()+')()');
          let origin='';try{origin=new URL(page.url).origin;}catch{}
          const snapshot=await this.probeChallenge(cdp,{origin});
          check();
          const challenge=snapshot.observed&&snapshot.visible;
          progress(challenge?'verification':view?.kind==='loading'&&!submitted?'loading':submitted?'submitted':'form');
          if(originalPageClearlyNotLogin(page,view)&&snapshot.observed&&!challenge&&!candidate&&!waitingReason&&!readSlot){
            const next=await freshGeneration();
            if(next)return this.run({state,auth,profileId,setting:next,signal,progress});
          }
          const challengeObservedAt=challenge?new Date(this.now()).toISOString():null;
          if(snapshot.observed&&challenge&&(!challengeObserved||this.now()-lastChallengeObservation>=CHALLENGE_OBSERVATION_MS)){
            challengeObserved=true;lastChallengeObservation=this.now();reportChallenge('needs_verification');
          }else if(!challenge&&challengeObserved){
            challengeObserved=false;lastChallengeObservation=0;reportChallenge('unknown');
          }
          // The user may already have clicked the login button before the
          // recovery starts. A visible login challenge is an in-flight login.
          if(challenge&&!submitted){
            submitted=true;await this.remember(profileId,setting.secret,{submitted:true,loginSubmissionVersion:1});
            submissionVersion=1;
          }
          if(snapshot.observed&&!snapshot.visible&&challengeAttempted&&!challengeHidden){
            challengeHidden=true;nextReadAt=0;
            await this.remember(profileId,setting.secret,{challengeHidden:true});
          }
          // A newly issued token from this same account, verified by the shop
          // API, proves that the unchanged old login prompt is stale. A new
          // prompt is still handled as another challenge.
          const unchangedPrompt=!challengeHidden&&!!snapshot.key&&!!challengeKey&&snapshot.key===challengeKey;
          const freshAccount=typeof auth.token==='string'&&!!auth.token&&typeof candidate?.token==='string'&&
            candidate.token!==auth.token&&candidate.accountKey===auth.accountKey;
          const differentPrompt=challengeHidden||!!snapshot.key&&!!challengeKey&&snapshot.key!==challengeKey;
          // A new account cookie plus an authenticated shop response (including
          // a new security prompt) and a different image is a later challenge,
          // even if the previous provider verdict was lost. It is not yet a
          // successful login: the new challenge still has to be completed.
          const advancedPrompt=challenge&&challengeAttempted&&!challengePassed&&differentPrompt&&
            (freshAccount||waitingReason?.security&&waitingReason.freshSession);
          // A new risk challenge on an authenticated newer session can be
          // the provider's next step even when the previous verdict was lost.
          // Do not allow that transition before this maintenance run has
          // reserved the original attempt or without a different image.
          if(!maintenanceReady&&maintenanceReservationMade&&advancedPrompt&&waitingReason?.security&&
            waitingReason.freshSession&&snapshot.key&&challengeKey&&snapshot.key!==challengeKey)maintenanceReady=true;
          const unresolvedPrompt=challengeAttempted&&!challengePassed&&!(freshAccount&&unchangedPrompt);
          // This bounded compensation can overlap a late old CAPTCHA result.
          // A same-account shop read is authoritative for login even when a
          // prompt remains visible; preserve that page for further observation.
          if(candidate&&unconfirmedRetryUsed&&['pending','unconfirmed'].includes(challengeOutcome))
            return this.acceptCandidate({candidate,state,auth,profileId,setting,port,signal,closeLoginPage:false,
              verificationVisible:true,challengeObservedAt,preserveGeneration:true});
          if(candidate&&!(challenge&&(isNewChallenge(snapshot)||unresolvedPrompt||advancedPrompt)))return finish(candidate);
          // An explicitly expired challenge, or a blocked challenge that has
          // returned to an idle form, cannot complete on its own. Reopen the
          // same page once only, after checking that this account has no live
          // cookie; a later successful login is always checked first above.
          // A platform refusal can be a one-frame toast. The idle timer is for
          // unknown outcomes only. A concurrent successful read always wins.
          if(challenge||candidate||waitingReason||!submitted||rejection?.page!==page.id)rejection=null;
          if(setting.owned===true&&submissionVersion===1&&submitted&&snapshot.observed&&!challenge&&
            view?.kind==='rejected'&&Object.hasOwn(REJECTED_LOGIN_MESSAGES,view.reason)&&!candidate&&!waitingReason)
            rejection={page:page.id,reason:view.reason};
          if(rejection&&!readSlot&&!view?.submitting&&snapshot.observed&&
            await this.retryPageReady(port,page,cdp,auth,{beforeLogin:true})){
            const current=await this.store.read(),activeSetting=await this.settings(profileId);
            check();
            if(current.vendor?.profileId!==profileId||current.vendor.secret!==state.vendor.secret||
              !activeSetting?.enabled||activeSetting.secret!==setting.secret||activeSetting.accountKey!==auth.accountKey)throw stopped();
            const {reason}=rejection,message=REJECTED_LOGIN_MESSAGES[reason];
            await this.remember(profileId,setting.secret,{loginRejected:reason},auth.accountKey,
              {expected:{tabId:page.id,submitted:true,loginSubmissionVersion:1,pendingLoginGeneration:setting.pendingLoginGeneration}});
            this.logEvent({event:'login_rejected',profileId,gate:'rejection',code:reason,status:message});
            throw Object.assign(new Error(message),{code:'AUTH',loginRejected:reason});
          }
          const idleFailedForm=snapshot.observed&&!snapshot.visible&&view?.kind==='form'&&challengeAttempted&&
            !challengePassed&&['blocked','not_attempted'].includes(challengeOutcome);
          if(idleFailedForm){if(!emptyFormSince)emptyFormSince=this.now();}else emptyFormSince=0;
          // A read may take longer than the 200 ms observation window. Keep
          // measuring the same idle form during that read; otherwise every
          // slow probe resets the timer before a completed probe can recover.
          // Starting a retry still requires the read to have finished below.
          const retryableView=view?.kind==='form'||(legacySubmitted&&view?.kind==='rejected'&&view.reason==='password');
          const idleSubmitted=snapshot.observed&&!snapshot.visible&&retryableView&&!view.submitting&&
            submitted&&!candidate&&!waitingReason;
          if(idleSubmitted){if(!idleSubmittedSince)idleSubmittedSince=this.now();}else idleSubmittedSince=0;
          const formStalled=idleSubmitted&&(!challengeAttempted||['blocked','not_attempted'].includes(challengeOutcome))&&
            this.now()-idleSubmittedSince>=IDLE_LOGIN_RETRY_MS;
          const failedChallenge=challengeAttempted&&!challengePassed&&challengeRounds<MAX_LOGIN_CHALLENGES&&
            ['blocked','not_attempted'].includes(challengeOutcome)&&
            (snapshot.expired||idleFailedForm&&this.now()-emptyFormSince>=10000);
          const reopenDue=!rejection&&maintenanceReady&&!loginReopened&&!(setting.freshOwnedGeneration===true&&submissionVersion===1)&&
            (failedChallenge||formStalled)&&!candidate&&!readSlot&&
            this.now()>=nextCookieCheckAt;
          if(reopenDue){
            nextCookieCheckAt=this.now()+5000;
            const currentCookie=await this.loginCookie(cdp,auth);
            if(currentCookie.state==='absent'&&await this.otherChallengesClear(port,pages,page.id)){
              check();
              const current=await this.store.read();
              if(current.vendor?.profileId!==profileId||current.vendor.secret!==state.vendor.secret)
                throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
              loginReopened=true;submitted=false;challengeAttempted=false;challengePassed=false;challengeHidden=false;
              challengeKey='';challengeAttempts=0;challengeAt=0;challengeOutcome='';challengeReason='';challengeReloaded=false;challengeReloadedAt=0;
              await this.remember(profileId,setting.secret,{loginReopened,submitted,challengeAttempted,challengePassed,
                challengeHidden,challengeKey,challengeRounds,challengeAttempts,challengeAt,challengeOutcome,challengeReason,
                challengeReloaded,challengeReloadedAt});
              check();
              const afterReserve=await this.store.read();
              if(afterReserve.vendor?.profileId!==profileId||afterReserve.vendor.secret!==state.vendor.secret)
                throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
              const activeSetting=await this.settings(profileId);
              if(!activeSetting?.enabled||activeSetting.secret!==setting.secret||activeSetting.accountKey!==auth.accountKey)throw stopped();
              if(!await this.retryPageReady(port,page,cdp,auth,
                {expiredKey:failedChallenge&&snapshot.expired?snapshot.key:''})){
                submitted=true;await this.remember(profileId,setting.secret,{submitted:true});
                this.setStatus('验证结果待确认，正在检查登录');
                continue;
              }
              this.setStatus('正在恢复聚水潭登录');
              this.logEvent({event:'login_page_reopened',profileId,gate:'recovery',status:'form_stalled_reload'});
              check();
              try{await cdp.send('Page.reload',{},8000);}catch{
                this.setStatus('登录页面刷新失败，需要处理');
                await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
              }
              continue;
            }
            this.setStatus('验证结果待确认，正在检查登录');
          }
          // No further login submission follows the one persisted retry.
          // Keep its marker so later checks can observe completion safely.
          if(loginReopened&&idleSubmitted&&view?.kind==='form'&&!readSlot&&this.now()-idleSubmittedSince>=IDLE_LOGIN_WAIT_MS){
            const currentCookie=await this.loginCookie(cdp,auth);
            if(currentCookie.state==='absent'&&await this.otherChallengesClear(port,pages,page.id))
              throw Object.assign(new Error('聚水潭登录未完成，需要处理'),{code:'AUTH'});
          }
          if(setting.freshOwnedGeneration===true&&submissionVersion===1&&idleSubmitted&&!readSlot&&
            this.now()-idleSubmittedSince>=IDLE_LOGIN_WAIT_MS)
            throw defer('idle');
          if(view?.kind==='rejected'&&!rejection){
            this.setStatus('聚水潭登录失败，请检查账号密码');
            if(!notified){notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
          }
          // A verified previous generation retains its retry evidence. Start a
          // new generation only at a confirmed idle form after it expired.
          if(maintenanceReady&&setting.owned===true&&
            (setting.lastLoginVerified===true||unconfirmedRetryUsed&&setting.unconfirmedSessionVerified&&setting.unconfirmedChallengeCleared)&&
            submitted&&snapshot.observed&&!challenge&&view?.kind==='form'&&!view.submitting&&!candidate&&!waitingReason&&!readSlot&&
            await this.expiredSessionWithoutCookie(port,auth,profileId,state.vendor.secret)&&
            await this.retryPageReady(port,page,cdp,auth,{strictFrames:true})&&await this.isSliderWorkerIdle()&&
            (setting.freshOwnedGeneration!==true||await this.freshPageMatchesNavigation(cdp,page,setting))){
            const ownership={freshOwnedGeneration:setting.freshOwnedGeneration===true,
              freshOwnedFrame:setting.freshOwnedFrame||'',freshOwnedLoader:setting.freshOwnedLoader||'',
              freshOwnedBrowser:setting.freshOwnedBrowser||'',freshOwnedBrowserPid:setting.freshOwnedBrowserPid||0,
              freshOwnedNonce:setting.freshOwnedNonce||''};
            await this.remember(profileId,setting.secret,{submitted:false,...resetChallenge(),...ownership,lastLoginVerified:false},auth.accountKey);
            submitted=false;challengeAttempted=false;challengePassed=false;challengeHidden=false;challengeKey='';
            challengeRounds=0;challengeAttempts=0;challengeAt=0;challengeOutcome='';challengeReason='';
            challengeReloaded=false;challengeReloadedAt=0;loginReopened=false;unconfirmedRetryUsed=false;
            setting.lastLoginVerified=false;setting.unconfirmedSessionVerified=false;setting.unconfirmedChallengeCleared=false;
          }
          if(maintenanceReady&&view?.kind==='form'&&!view.submitting&&!submitted&&snapshot.observed&&!challenge&&!waitingReason&&!readSlot){
            const formCheck={strictFrames:setting.freshOwnedGeneration===true,
              beforeLogin:setting.freshOwnedGeneration===true&&!loginReopened&&!challengeAttempted};
            let canSubmit=true;
            if(loginReopened||setting.freshOwnedGeneration===true){
              // Recheck other pages and the account immediately before the
              // single bounded retry. An unknown/new session is not absence.
              if(!await this.retryPageReady(port,page,cdp,auth,formCheck)){
                this.setStatus('验证结果待确认，正在检查登录');
                canSubmit=false;
              }
            }
            if(canSubmit&&setting.freshOwnedGeneration===true&&!await this.freshPageMatchesNavigation(cdp,page,setting))
              throw defer('page');
            if(canSubmit){
            // Mark before clicking. Restarting cannot submit the same form twice.
            await this.remember(profileId,setting.secret,{submitted:true,loginSubmissionVersion:1,loginCredentialUpdatedAfterReject:false});
            submitted=true;submissionVersion=1;
            check();
            const current=await this.store.read();
            if(current.vendor?.profileId!==profileId||current.vendor.secret!==state.vendor.secret)
              throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
            const activeSetting=await this.settings(profileId);
            if(!activeSetting?.enabled||activeSetting.secret!==setting.secret||activeSetting.accountKey!==auth.accountKey)throw stopped();
            // The page list is read again after reserving submission; if a
            // new page or verification appeared, consume the retry safely.
            let ready=!(loginReopened||setting.freshOwnedGeneration===true)||await this.retryPageReady(port,page,cdp,auth,formCheck);
            if(ready&&(loginReopened||setting.freshOwnedGeneration===true)){
              const finalState=await this.store.read(),finalSetting=await this.settings(profileId);
              if(finalState.vendor?.profileId!==profileId||finalState.vendor.secret!==state.vendor.secret||
                !finalSetting?.enabled||finalSetting.secret!==setting.secret||finalSetting.accountKey!==auth.accountKey)throw stopped();
              ready=await this.retryPageReady(port,page,cdp,auth,formCheck);
            }
            if(ready&&setting.freshOwnedGeneration===true)ready=await this.freshPageMatchesNavigation(cdp,page,setting);
            if(!ready&&setting.freshOwnedGeneration===true){
              // The page function was not called; the persisted submission
              // reservation can safely be returned to the same generation.
              await this.remember(profileId,setting.secret,{submitted:false},auth.accountKey,
                {allowDisabled:true,expected:{tabId:page.id,submitted:true,loginSubmissionVersion:1,
                  freshOwnedGeneration:true,freshOwnedFrame:setting.freshOwnedFrame,freshOwnedLoader:setting.freshOwnedLoader}});
              submitted=false;this.setStatus('验证结果待确认，正在检查登录');continue;
            }
            check();
            const result=ready?await cdp.evaluate('('+submitLoginForm.toString()+')('+JSON.stringify(credentials)+')'):'verification_active';
            check();
            if(result==='page_changed'||result==='verification_active'&&setting.freshOwnedGeneration===true){
              submitted=false;await this.remember(profileId,setting.secret,{submitted:false},auth.accountKey,
                {allowDisabled:true,expected:setting.freshOwnedGeneration===true?
                  {tabId:page.id,submitted:true,loginSubmissionVersion:1,freshOwnedGeneration:true,
                    freshOwnedFrame:setting.freshOwnedFrame,freshOwnedLoader:setting.freshOwnedLoader}:null});
            }else if(result!=='submitted'){
              this.setStatus('聚水潭登录页需要处理');
              if(!notified){notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
            }
            }
          }
          let attemptedNow=false,retry=false,unconfirmedRetry=false,cookie=null,expiredReclassified=false;
          // An explicitly expired slider ("验证超时，请关闭后重试") can never
          // complete, and the unconfirmed compensation below refuses expired
          // images, so unconfirmed+expired parked forever (SY0002 d3471004:
          // drag verdict missing, image timed out, no path fired). The
          // platform itself declares the attempt dead; reclassify it as
          // blocked so the existing cookie-absent-gated retry refreshes the
          // image and drags the fresh one. Compensation already spent
          // (unconfirmedRetryUsed) keeps its stricter rules.
          if(maintenanceReady&&challenge&&snapshot.expired&&challengeAttempted&&!challengePassed&&
            ['pending','unconfirmed'].includes(challengeOutcome)&&!unconfirmedRetryUsed&&
            challengeRounds<MAX_LOGIN_CHALLENGES){
            challengeOutcome='blocked';expiredReclassified=true;
            this.logEvent({event:'challenge_expired_reclassified',profileId,gate:'challenge',
              code:'blocked',status:'expired_unconfirmed'});
            await this.remember(profileId,setting.secret,{challengeOutcome});
          }
          const unconfirmedVisible=maintenanceReady&&challenge&&challengeAttempted&&!challengePassed&&
            ['pending','unconfirmed'].includes(challengeOutcome)&&!unconfirmedRetryUsed&&
            challengeRounds<MAX_LOGIN_CHALLENGES&&challengeAttempts<MAX_LOGIN_ATTEMPTS&&isOwnedLoginForm(page)&&
            !!challengeKey&&!!snapshot.key&&
            !snapshot.expired&&Number.isFinite(challengeAt)&&challengeAt>0;
          if(unconfirmedVisible){
            if(unconfirmedKey!==snapshot.key){unconfirmedKey=snapshot.key;unconfirmedSince=this.now();}
          }else{unconfirmedKey='';unconfirmedSince=0;}
          if(this.runSliderAttempt&&unconfirmedVisible&&this.now()-challengeAt>=UNCONFIRMED_CHALLENGE_WAIT_MS&&
            this.now()-unconfirmedSince>=UNCONFIRMED_CHALLENGE_STABLE_MS&&!candidate&&!readSlot&&!waitingReason?.freshSession&&
            this.now()>=nextCookieCheckAt){
            nextCookieCheckAt=this.now()+5000;
            const pagesNow=await this.pages(port),same=pagesNow.find(item=>item.id===page.id);
            let sameOrigin=false;try{sameOrigin=new URL(same?.url).origin===origin;}catch{}
            if(sameOrigin&&(await this.loginCookie(cdp,auth)).state==='absent'&&
              await this.otherChallengesClear(port,pagesNow,page.id)&&
              await this.frameScopeClear(port,pagesNow)&&
              pageSignature(pagesNow)===pageSignature(await this.pages(port))&&await this.isSliderWorkerIdle()){
              const current=await this.store.read(),active=await this.settings(profileId);
              if(current.vendor?.profileId!==profileId||current.vendor.secret!==state.vendor.secret||
                !active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey)throw stopped();
              unconfirmedRetry=await this.reserveUnconfirmedRetry({profileId,secret:setting.secret,accountKey:auth.accountKey,
                tabId:page.id,key:challengeKey,at:challengeAt});
              if(unconfirmedRetry)unconfirmedRetryUsed=true;
            }
          }
          const retryDue=maintenanceReady&&challenge&&challengeAttempted&&!challengePassed&&challengeAttempts<MAX_LOGIN_ATTEMPTS&&
            ['blocked','not_attempted'].includes(challengeOutcome)&&this.now()-challengeAt>=RETRY_DELAY_MS&&
            !candidate&&!readSlot&&this.now()>=nextCookieCheckAt;
          const reloadDue=maintenanceReady&&challenge&&challengeAttempted&&!challengePassed&&challengeAttempts>=MAX_LOGIN_ATTEMPTS&&
            challengeOutcome==='blocked'&&!challengeReloaded&&this.now()-challengeAt>=RETRY_DELAY_MS&&
            !candidate&&!readSlot&&this.now()>=nextCookieCheckAt;
          if(retryDue||reloadDue){
            nextCookieCheckAt=this.now()+5000;
            cookie=await this.loginCookie(cdp,auth);
            // An unavailable or still-valid cookie is not evidence of failure.
            // Never drag again until the actual session is known to be absent.
            retry=retryDue&&cookie.state==='absent';
            if(reloadDue&&cookie.state==='absent'){
              challengeReloaded=true;challengeReloadedAt=this.now();submitted=false;
              await this.remember(profileId,setting.secret,{challengeReloaded,challengeReloadedAt,submitted});
              this.setStatus('验证未通过，正在刷新页面确认');
              this.logEvent({event:'login_page_reopened',profileId,gate:'challenge',code:'blocked',status:'reload'});
              check();
              try{await cdp.send('Page.reload',{},8000);}catch{}
              continue;
            }
            if(cookie.state!=='absent')this.setStatus('验证结果待确认，正在检查登录');
          }
          const newChallenge=maintenanceReady&&!(unconfirmedRetryUsed&&['pending','unconfirmed'].includes(challengeOutcome))&&
            (canAttempt(snapshot)||(advancedPrompt&&challengeRounds<MAX_LOGIN_CHALLENGES));
          let legacyRetry=false;
          // Older builds did not retain why the last attempt was not executed.
          // Permit one additional attempt only for this same hidden challenge;
          // persist the reservation before changing the page's render state.
          if(this.runSliderAttempt&&this.allowLegacyRenderRetry(profileId)&&challenge&&snapshot.pageHidden&&challengeAttempted&&!challengePassed&&
            challengeAttempts===MAX_LOGIN_ATTEMPTS&&challengeOutcome==='not_attempted'&&!challengeReason&&!challengeHidden&&
            !newChallenge&&!waitingReason?.freshSession&&
            !legacyRenderRetryUsed&&!!challengeKey&&snapshot.key===challengeKey&&!candidate&&!readSlot){
            const pages=await this.pages(port),same=pages.find(item=>item.id===page.id);
            let sameOrigin=false;try{sameOrigin=new URL(same?.url).origin===origin;}catch{}
            if(sameOrigin&&(await this.loginCookie(cdp,auth)).state==='absent'&&
              await this.otherChallengesClear(port,pages,page.id)&&pageSignature(pages)===pageSignature(await this.pages(port))){
              const latest=await this.store.read(),active=await this.settings(profileId);
              if(latest.vendor?.profileId!==profileId||latest.vendor.secret!==state.vendor.secret||
                !active?.enabled||active.secret!==setting.secret||active.accountKey!==auth.accountKey)throw stopped();
              await this.remember(profileId,setting.secret,{legacyRenderRetryUsed:true},auth.accountKey);
              legacyRenderRetryUsed=true;legacyRetry=this.consumeLegacyRenderRetry(profileId)===true;
              maintenanceReservationMade=legacyRetry;
            }
          }
          if(this.runSliderAttempt&&(newChallenge||retry||legacyRetry||unconfirmedRetry)){
            attemptedNow=true;
            if(newChallenge){challengeRounds++;challengeAttempts=0;challengeReloaded=false;challengeReloadedAt=0;}
            challengeAttempted=true;challengePassed=false;challengeHidden=false;
            challengeKey=snapshot.key||challengeKey;challengeAttempts++;challengeAt=this.now();
            challengeOutcome='pending';challengeReason='';notified=false;nextCookieCheckAt=0;
            // Reserve the attempt before touching the page. A restart cannot
            // lose the count and repeat a drag that may already have happened.
            await this.remember(profileId,setting.secret,{challengeAttempted,challengePassed,challengeHidden,challengeKey,
              challengeRounds,challengeAttempts,challengeAt,challengeOutcome,challengeReason,legacyRenderRetryUsed,challengeReloaded,challengeReloadedAt});
            this.setStatus('正在验证聚水潭登录');
            // A retry that exists only because an expired unconfirmed image
            // was reclassified keeps the compensation-grade gates (cookie
            // absent, other challenges clear, strict frame scope, idle
            // worker) while still refreshing the dead image first.
            const strictRetry=retry&&expiredReclassified;
            const result=await this.verifyRenderedChallenge({cdp,page,port,origin,snapshot,state,auth,profileId,setting,signal,
              requireAbsent:legacyRetry||unconfirmedRetry||strictRetry,refreshBeforeAttempt:!unconfirmedRetry,
              requireIdleWorker:unconfirmedRetry||strictRetry,strictFrameScope:unconfirmedRetry||strictRetry,
              bringToFront:!legacyRetry});
            check();
            challengeKey=result.key||challengeKey;challengeAt=this.now();
            // A late result from the old request can overlap this compensation.
            // Only the subsequent same-account shop read confirms the session.
            challengeOutcome=unconfirmedRetry?'unconfirmed':result.status;
            challengeReason=result.status==='not_attempted'&&typeof result.reason==='string'?result.reason.slice(0,120):'';
            // A page that never rendered dispatched no drag, so it must not
            // burn the attempt budget (SY0002: hidden Bit window consumed
            // all 3 attempts as not_attempted and parked until the lease).
            // Refund bounded times per run; a restart loses the counter in
            // the conservative direction.
            if(result.status==='not_attempted'&&['验证页面尚未显示','后台验证页面无法渲染'].includes(result.reason)&&
              notAttemptedRefunds<5&&challengeAttempts>0){
              notAttemptedRefunds++;challengeAttempts--;
            }else if(result.status!=='not_attempted')notAttemptedRefunds=0;
            await this.remember(profileId,setting.secret,{challengeKey,challengeOutcome,challengeAt,challengeReason,challengeAttempts});
            this.logEvent({event:'challenge_attempt',profileId,gate:'challenge',code:challengeOutcome,
              status:result.status,reason:challengeReason});
            if(result.status==='passed'&&!unconfirmedRetry){
              maintenanceReady=true;
              challengePassed=true;loops=0;nextReadAt=0;waitingReason=null;readSlot=null;
              this.rejectedCandidate=null;
              await this.remember(profileId,setting.secret,{challengePassed:true});
              this.setStatus('验证已通过，正在确认登录');
            }
            if(result.status==='stopped')throw stopped();
            if(unconfirmedRetry)this.setStatus(result.status==='not_attempted'?'自动验证未执行：'+(result.reason||'请检查验证组件'):
              '验证结果待确认，正在检查登录');
            else if(result.status==='not_attempted')this.setStatus('自动验证未执行：'+(result.reason||'请检查验证组件'));
            if(!unconfirmedRetry&&result.status==='blocked')this.setStatus('聚水潭登录验证未通过，正在确认');
            if(!unconfirmedRetry&&result.status==='unconfirmed')this.setStatus('聚水潭登录验证未确认');
            if(result.status!=='passed'&&challengeAttempts>=MAX_LOGIN_ATTEMPTS&&result.status!=='blocked'){
              notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
            }
          }
          if(!attemptedNow&&challengeAttempted&&!challengePassed&&challengeAttempts>=MAX_LOGIN_ATTEMPTS&&!notified&&
            (challengeOutcome!=='blocked'||(challengeReloaded&&this.now()-challengeReloadedAt>=8000))){
            notified=true;this.setStatus(challengeOutcome==='blocked'?'聚水潭登录验证未通过，需要处理':
              challengeOutcome==='not_attempted'&&challengeReason?'自动验证未执行：'+challengeReason:'聚水潭登录验证未确认，需要处理');
            const detail=await this.captureScene({profileId,
              event:challengeOutcome==='blocked'?'challenge_blocked':'challenge_unconfirmed',
              gate:'challenge_budget',reasonCode:challengeOutcome,page:{cdp,url:page.url}});
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status,detail);
          }
          if(!attemptedNow&&challenge&&challengeRounds>=MAX_LOGIN_CHALLENGES&&challengePassed&&
            (challengeHidden||(snapshot.key&&challengeKey&&snapshot.key!==challengeKey))&&!notified){
            notified=true;this.setStatus('聚水潭出现多次登录验证，需要处理');
            const detail=await this.captureScene({profileId,event:'challenge_rounds_exhausted',
              gate:'challenge_budget',reasonCode:challengeOutcome,page:{cdp,url:page.url}});
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status,detail);
          }
          if(!attemptedNow&&advancedPrompt&&challengeRounds>=MAX_LOGIN_CHALLENGES&&!notified){
            notified=true;this.setStatus('聚水潭出现多次登录验证，需要处理');
            const detail=await this.captureScene({profileId,event:'challenge_rounds_exhausted',
              gate:'challenge_budget',reasonCode:challengeOutcome,page:{cdp,url:page.url}});
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status,detail);
          }
          if(challenge&&!this.runSliderAttempt&&!notified){
            notified=true;this.setStatus('等待聚水潭登录验证');
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
          }
          if(waitingReason?.security&&!submitted&&++loops>=12&&!notified){
            notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
          }
          if(submitted&&++loops>=(challengePassed?60:12)&&!notified){
            notified=true;this.setStatus(challengePassed?'验证已通过，登录状态待确认':'等待聚水潭登录验证');
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
          }
        }finally{cdp.close();}
      }
      try{await this.wait(1000,undefined,{signal});}
      catch{check();throw new Error('等待聚水潭登录失败');}
    }}catch(error){
      if(!signal.aborted)interrupt();
      throw error;
    }finally{signal.removeEventListener('abort',interrupt);}
  }
}
