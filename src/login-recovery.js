import {setTimeout as delay} from 'node:timers/promises';
import {CdpConnection} from './cdp.js';
import {VendorSession} from './vendor.js';
import {listShops} from './shops.js';
import {identity} from './live-fetch.js';
import {loginPageState,submitLoginForm} from './login-page.js';
import {loginChallengeSnapshot,shouldAttemptLoginChallenge,verifyLoginChallenge,MAX_LOGIN_CHALLENGES,
  MAX_LOGIN_ATTEMPTS} from './login-verification.js';
import {RETRY_DELAY_MS} from './verification-auto.js';

const CHANNEL_URL='https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index';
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
const IDLE_LOGIN_RETRY_MS=60000;
const IDLE_LOGIN_WAIT_MS=120000;
const CHALLENGE_OBSERVATION_MS=60000;
const REJECTED_LOGIN_MESSAGES={password:'聚水潭账号或密码错误，请更新已保存的账号密码',
  account:'聚水潭账号不存在，请检查已保存的账号',locked:'聚水潭账号已锁定，请检查账号状态'};
const pageSignature=items=>JSON.stringify(items.map(item=>[item.id,item.url]).sort((a,b)=>a[0].localeCompare(b[0])));

function stopped(){
  return Object.assign(new Error('自动登录已停止'),{code:'STOPPED',beforeRequest:true});
}

const resetChallenge=()=>({challengeAttempted:false,challengePassed:false,challengeHidden:false,
  challengeKey:'',challengeRounds:0,challengeAttempts:0,challengeAt:0,challengeOutcome:'',
  challengeReason:'',legacyRenderRetryUsed:false,challengeReloaded:false,challengeReloadedAt:0,loginReopened:false,loginRejected:''});

async function browserJson(port,path){
  const response=await fetch('http://127.0.0.1:'+port+path,{signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new Error('无法连接比特窗口');
  return response.json();
}

// One recovery is shared by all shops in a workspace. It never treats a form
// submission or a disappearing challenge as proof that the account is usable.
export class LoginRecovery {
  constructor({store,credentialsStore,bitService,onStatus=()=>{},onChallengeObservation=()=>{},notify=()=>{},activity=null,
    allowLegacyRenderRetry=()=>false,consumeLegacyRenderRetry=()=>false,boundProfileId='',requireLegacyReservation=false,
    openSession=port=>VendorSession.open(port),fetchDirect=fetch,wait=delay,renderWait=delay,now=Date.now,runSliderAttempt,
    probeChallenge=loginChallengeSnapshot,verifyChallenge=verifyLoginChallenge}){
    Object.assign(this,{store,credentialsStore,bitService,onStatus,onChallengeObservation,notify,activity,allowLegacyRenderRetry,consumeLegacyRenderRetry,boundProfileId:String(boundProfileId).toLowerCase(),requireLegacyReservation,openSession,fetchDirect,wait,renderWait,now,runSliderAttempt,probeChallenge,verifyChallenge});
    this.pending=null;this.controller=null;this.timer=null;this.closed=false;
    this.status='';this.current=null;this.failedSecret='';this.failedUntil=0;this.pendingProfile='';this.pendingAccount='';this.lastNotice='';
    this.lastInvalidToken='';this.lastInvalidUntil=0;
    this.rejectedProbe=null;
  }

  setStatus(status,observation){
    if(this.status===status)return;
    this.status=status;
    try{this.onStatus(status,observation);}catch{}
  }

  async notifyOnce(name,status){
    if(this.lastNotice===status)return;
    this.lastNotice=status;try{await this.notify(name,status);}catch{}
  }

  async settings(profileId){
    const shared=await this.credentialsStore.read();
    return shared.autoLogin?.[profileId]||null;
  }

  async configure({username,password,agreed,disable=false}){
    const state=await this.store.read(),profileId=String(state.vendor?.profileId||'');
    if(this.boundProfileId&&profileId.toLowerCase()!==this.boundProfileId)throw new Error('当前工作区的比特窗口已变化');
    if(!profilePattern.test(profileId)||!state.vendor?.secret)throw new Error('请先连接当前比特窗口的聚水潭账号');
    if(disable){
      this.controller?.abort();
      await this.credentialsStore.update(shared=>{if(shared.autoLogin?.[profileId])shared.autoLogin[profileId].enabled=false;});
      this.setStatus('已停用');return;
    }
    if(typeof username!=='string'||!username.trim()||username.length>200||
      typeof password!=='string'||!password||password.length>500)throw new Error('请输入聚水潭账号和密码');
    if(agreed!==true)throw new Error('请先确认聚水潭登录协议');
    let accountKey;
    try{accountKey=identity(JSON.parse(this.store.decrypt(state.vendor.secret)).token).key;}
    catch{throw new Error('聚水潭账号信息无法读取，请先重新读取登录');}
    const secret=this.credentialsStore.encrypt(JSON.stringify({username:username.trim(),password,agreed:true}));
    await this.credentialsStore.update(shared=>{
      shared.autoLogin ||= {};
      const previous=shared.autoLogin[profileId];
      const pending=!!previous&&(previous.submitted===true||previous.challengeAttempted===true)&&
        !REJECTED_LOGIN_MESSAGES[previous.loginRejected];
      if(pending&&previous.accountKey!==accountKey)
        throw new Error('原账号的登录结果尚未确认，暂不能切换自动登录');
      // Re-saving credentials must not erase an in-flight submission or the
      // durable one-time retry marker. An explicit rejection is terminal.
      shared.autoLogin[profileId]=pending?{...previous,secret,accountKey,enabled:true}:
        {submitted:false,secret,accountKey,enabled:true};
    });
    this.failedSecret='';this.rejectedProbe=null;this.controller?.abort();this.setStatus('已启用');
  }

  start(){
    if(this.timer)return;
    this.closed=false;
    this.timer=setInterval(()=>{void this.checkExpired();},30000);
    this.timer.unref?.();
    void this.checkExpired();
  }

  close(){
    this.closed=true;clearInterval(this.timer);this.timer=null;this.controller?.abort();
  }

  reset(auth=null){
    this.controller?.abort();this.failedSecret='';this.failedUntil=0;this.current=auth;this.lastNotice='';
    this.setStatus('');
  }

  async checkExpired(){
    try{
      const state=await this.store.read(),id=String(state.vendor?.profileId||'');
      const setting=await this.settings(id);
      if(!setting?.enabled||!setting.secret||!state.vendor?.secret||this.pending)return;
      const saved=JSON.parse(this.store.decrypt(state.vendor.secret));
      const account=identity(saved.token);
      if(REJECTED_LOGIN_MESSAGES[setting.loginRejected]||Number.isFinite(account.expires)&&account.expires<=Date.now()/1000)
        void this.recover({...saved,accountKey:account.key,companyKey:account.companyKey}).catch(()=>{});
    }catch{}
  }

  async recover(auth,expectedBinding=null){
    const state=await this.store.read(),profileId=String(state.vendor?.profileId||'');
    if(this.boundProfileId&&profileId.toLowerCase()!==this.boundProfileId)
      throw Object.assign(new Error('当前工作区的比特窗口已变化'),{code:'AUTH'});
    if(!profilePattern.test(profileId)||!auth?.accountKey)throw Object.assign(new Error('聚水潭登录不可用'),{code:'AUTH'});
    if(expectedBinding&&expectedBinding.profileId!==profileId)
      throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
    let replacement=null;
    if(auth.token&&state.vendor.secret){
      let saved,account;
      try{saved=JSON.parse(this.store.decrypt(state.vendor.secret));account=identity(saved.token);}
      catch{throw Object.assign(new Error('聚水潭登录信息无法读取'),{code:'AUTH'});}
      if(saved.token!==auth.token){
        if(account.key!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化，请核对当前窗口'),{code:'AUTH'});
        replacement={...saved,accountKey:account.key,companyKey:account.companyKey};
      }
    }
    if(expectedBinding&&expectedBinding.secret!==state.vendor.secret&&!replacement)
      throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
    if(replacement)return replacement;
    if(this.pending){
      if(this.pendingProfile!==profileId||this.pendingAccount!==auth.accountKey)
        throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
      return this.pending;
    }
    const setting=await this.settings(profileId);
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
    if(REJECTED_LOGIN_MESSAGES[setting.loginRejected])return this.recoverRejected({state,auth,profileId,setting});
    if(setting.secret===this.failedSecret&&Date.now()<this.failedUntil)
      throw Object.assign(new Error(this.status||'自动登录需要处理'),{code:'AUTH'});
    if(this.closed)throw stopped();
    // Login can also start from an idle background timer or a shop read. Keep
    // its platform submission and verification inside the same durable fence
    // as publishing, before any browser or platform interaction begins.
    let finishActivity;
    try{finishActivity=this.activity?.begin();}
    catch(error){this.setStatus('看门狗状态无法保存，自动登录未启动');throw error;}
    const controller=new AbortController();this.controller=controller;this.pendingProfile=profileId;this.pendingAccount=auth.accountKey;
    let work;
    try{
      work=this.run({state,auth,profileId,setting,signal:controller.signal});
      this.pending=work;
      return await work;
    }
    catch(error){
      if(error?.code!=='STOPPED'){
        this.failedSecret=setting.secret;
        this.failedUntil=Date.now()+30000;
        this.setStatus(error?.message||'自动登录未完成');
        await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
      }
      throw error;
    }finally{
      if(this.pending===work){this.pending=null;this.pendingProfile='';this.pendingAccount='';}
      if(this.controller===controller)this.controller=null;
      finishActivity?.();
    }
  }

  async remember(profileId,secret,change,accountKey=''){
    await this.credentialsStore.update(shared=>{
      const setting=shared.autoLogin?.[profileId];
      if(!setting||setting.secret!==secret||!setting.enabled||(accountKey&&setting.accountKey!==accountKey))throw stopped();
      Object.assign(setting,change);
    });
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
      work=(async()=>{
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
        return this.acceptCandidate({candidate,state,auth,profileId,setting,port,closeLoginPage:false});
      })();
      this.pending=work;
      return await work;
    }finally{
      if(this.pending===work){this.pending=null;this.pendingProfile='';this.pendingAccount='';}
      if(this.controller===controller)this.controller=null;
    }
  }

  async acceptCandidate({candidate,state,auth,profileId,setting,port,closeLoginPage=true}){
    if(candidate.accountKey!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化，请核对当前窗口'),{code:'AUTH'});
    const {observedAt,...savedCandidate}=candidate;
    const encrypted=this.store.encrypt(JSON.stringify(savedCandidate));
    await this.store.update(next=>{
      if(next.vendor.profileId!==profileId||next.vendor.secret!==state.vendor.secret)
        throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
      next.vendor.secret=encrypted;
    });
    if(!closeLoginPage){
      // A read-only recovery must not close or refresh a page. If the local
      // marker cannot be saved, keep the error visible for a later retry.
      await this.remember(profileId,setting.secret,{tabId:'',owned:false,submitted:false,...resetChallenge()},auth.accountKey);
    }else try{
      const latest=await this.settings(profileId);
      await this.closeOwned(port,profileId,setting.secret,latest);
      if(!latest?.owned)await this.remember(profileId,setting.secret,{tabId:'',owned:false,submitted:false,...resetChallenge()},auth.accountKey);
    }catch{}
    this.current=savedCandidate;this.failedSecret='';this.lastNotice='';this.rejectedProbe=null;
    this.setStatus('登录已恢复',{observedAt,secret:encrypted});
    return savedCandidate;
  }

  // A login page can remain open after the platform has issued a new cookie.
  // Read only this profile's cookie, and never expose or log its value.
  async loginCookie(cdp,expected){
    let response;
    try{response=await cdp.send('Network.getCookies',{urls:['https://gyl.scm121.com']});}
    catch{return {state:'unknown'};}
    if(!Array.isArray(response?.cookies))return {state:'unknown'};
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

  async readCandidate(port,expected){
    let session;
    try{session=await this.openSession(port);}
    catch(error){
      if(/请在该比特窗口打开聚水潭分销商品页|未找到聚水潭登录状态|聚水潭页面尚未准备好/.test(error?.message||'')){
        session=await this.loginPageSession(port,expected);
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
      if(auth.token===this.lastInvalidToken&&Date.now()<this.lastInvalidUntil)return null;
      try{await listShops(auth,this.fetchDirect);}
      catch(error){
        if(['1006','401'].includes(String(error?.code||''))){
          this.lastInvalidToken=auth.token;this.lastInvalidUntil=Date.now()+15000;return null;
        }
        if(['10209998','RISK'].includes(String(error?.code||'')))return {waitReason:'聚水潭要求安全验证，等待确认',
          security:true,observedAt:new Date(this.now()).toISOString(),
          freshSession:typeof expected.token==='string'&&!!expected.token&&auth.token!==expected.token};
        if(String(error?.code||'')==='403')return {waitReason:'聚水潭账号权限或登录状态无法确认',observedAt:new Date(this.now()).toISOString()};
        return {waitReason:'聚水潭登录状态暂时无法确认',observedAt:new Date(this.now()).toISOString()};
      }
      this.lastInvalidToken='';this.lastInvalidUntil=0;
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

  async windowChallengesClear(port){
    try{
      const first=await this.pages(port);
      const relevant=first.some(page=>{try{return ['https://account.scm121.com','https://gyl.scm121.com'].includes(new URL(page.url).origin);}catch{return false;}});
      return relevant&&await this.otherChallengesClear(port,first,'')&&pageSignature(first)===pageSignature(await this.pages(port));
    }catch{return false;}
  }

  async retryPageReady(port,page,cdp,auth,{expiredKey=''}={}){
    try{
      const first=await this.pages(port),current=first.find(item=>item.id===page.id);
      const origin=new URL(page.url).origin;
      if(!current||new URL(current.url).origin!==origin||
        !['https://account.scm121.com','https://gyl.scm121.com'].includes(origin))return false;
      const snapshot=await this.probeChallenge(cdp,{origin});
      const expired=snapshot.expired&&!!expiredKey&&snapshot.key===expiredKey;
      if(!snapshot.observed||(snapshot.visible&&!expired)||(await this.loginCookie(cdp,auth)).state!=='absent'||
        !await this.otherChallengesClear(port,first,page.id))return false;
      return pageSignature(first)===pageSignature(await this.pages(port));
    }catch{return false;}
  }

  // Keep the actual selected tab unchanged. Chromium may suspend animations in
  // a background login tab, so enable rendering only on this CDP connection.
  async verifyRenderedChallenge({cdp,page,port,origin,snapshot,state,auth,profileId,setting,signal,requireAbsent=false}){
    const stoppedNow=()=>signal.aborted||this.closed;
    let focusRequested=false;
    try{
      if(snapshot.pageHidden||snapshot.renderReady===false){
        focusRequested=true;
        try{await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true},3000);}
        catch{return {status:'not_attempted',key:snapshot.key,reason:'后台验证页面无法渲染'};}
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
          !await this.otherChallengesClear(port,pages,page.id)||pageSignature(pages)!==pageSignature(await this.pages(port)))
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
        await beforeDispatch?.();if(stoppedNow())throw stopped();
        return this.runSliderAttempt({port,targetId:page.id,expectedKey:key||''});
      };
      return await this.verifyChallenge({cdp,origin,runAttempt,
        isStopped:stoppedNow,maxAttempts:1});
    }finally{
      if(focusRequested)try{await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:false},3000);}catch{}
    }
  }

  async createPage(port,profileId,secret){
    const info=await browserJson(port,'/json/version');
    const browser=await CdpConnection.connect(info.webSocketDebuggerUrl,port);
    let createdId='';let registered=false;
    try{
      const created=await browser.send('Target.createTarget',{url:'about:blank',background:true});
      if(!created?.targetId)throw new Error('无法打开聚水潭登录页');
      createdId=created.targetId;
      // Save ownership before navigation so a restart can reuse the same tab.
      await this.remember(profileId,secret,{tabId:created.targetId,owned:true,submitted:false,...resetChallenge()});
      registered=true;
      for(let attempt=0;attempt<20;attempt++){
        const page=(await this.pages(port)).find(item=>item.id===created.targetId);
        if(page){
          const cdp=await this.connectPage(port,page);
          try{
            const navigation=await cdp.send('Page.navigate',{url:CHANNEL_URL},8000);
            if(navigation?.errorText)throw new Error('聚水潭登录页打开失败');
          }finally{cdp.close();}
          return created.targetId;
        }
        await this.wait(250);
      }
      throw new Error('无法连接聚水潭登录页');
    }finally{
      if(createdId&&!registered)try{await browser.send('Target.closeTarget',{targetId:createdId},3000);}catch{}
      browser.close();
    }
  }

  async closeOwned(port,profileId,secret,setting){
    if(!setting?.owned||!setting.tabId)return;
    // The user may have navigated the once-owned tab elsewhere. Never close a
    // page after it leaves the platform, even if a later session read succeeds.
    let page;
    try{page=(await this.pages(port)).find(item=>item.id===setting.tabId);}
    catch{return;}
    if(!page||!isOwnedLoginForm(page)){
      await this.remember(profileId,secret,{tabId:'',owned:false,submitted:false,...resetChallenge()});
      return;
    }
    let closed=false,changed=false;
    try{
      const browser=await this.connectBrowser(port);
      try{
        const current=await browser.send('Target.getTargetInfo',{targetId:setting.tabId},3000);
        if(current?.targetInfo?.targetId!==setting.tabId||!isOwnedLoginForm(current.targetInfo))changed=true;
        else{const result=await browser.send('Target.closeTarget',{targetId:setting.tabId},3000);closed=result?.success!==false;}
      }
      finally{browser.close();}
    }catch{}
    if(closed||changed)await this.remember(profileId,secret,{tabId:'',owned:false,submitted:false,...resetChallenge()});
  }

  async run({state,auth,profileId,setting,signal}){
    const check=()=>{if(signal.aborted||this.closed)throw stopped();};
    let credentials;
    try{credentials=JSON.parse(this.credentialsStore.decrypt(setting.secret));}
    catch{throw Object.assign(new Error('自动登录账号无法读取，请重新保存'),{code:'AUTH'});}
    if(!credentials?.username||!credentials?.password||credentials.agreed!==true)
      throw Object.assign(new Error('自动登录账号信息不完整'),{code:'AUTH'});
    this.setStatus('正在恢复聚水潭登录');
    const bit=await this.bitService();
    let port=(await bit.ports())[profileId],opened=false;
    if(!port){port=await bit.open(profileId,CHANNEL_URL);opened=true;}
    check();
    let tabId=setting.tabId||'',submitted=!!setting.submitted,challengeAttempted=!!setting.challengeAttempted,
      challengePassed=!!setting.challengePassed,challengeHidden=!!setting.challengeHidden,
      challengeKey=setting.challengeKey||'',challengeRounds=Math.max(0,Number(setting.challengeRounds)||0),
      // An older release could already have dragged up to three times within
      // one recorded round. Permit only one conservative recovery attempt.
      challengeAttempts=Math.max(0,Number(setting.challengeAttempts)||(challengeAttempted?2:0)),
      challengeAt=Number(setting.challengeAt)||0,challengeOutcome=setting.challengeOutcome||
        (challengePassed?'passed':challengeAttempted?'unconfirmed':''),challengeReloaded=!!setting.challengeReloaded,
      challengeReason=typeof setting.challengeReason==='string'?setting.challengeReason.slice(0,120):'',
      legacyRenderRetryUsed=!!setting.legacyRenderRetryUsed,
      challengeReloadedAt=Number(setting.challengeReloadedAt)||0,loginReopened=!!setting.loginReopened,
      emptyFormSince=0,idleSubmittedSince=0,rejectedSince=0,submissionVersion=setting.loginSubmissionVersion,
      notified=false,loops=0,pageWait=0,nextReadAt=0,nextCookieCheckAt=0,waitingReason=null,readSlot=null,
      challengeObserved=false,riskObserved=false,lastChallengeObservation=0,lastRiskObservation=0,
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
    // was saved before the round counter existed.
    if(challengeAttempted&&!challengeRounds)challengeRounds=1;
    // Old versions persisted only "attempted". Wait before resuming so a
    // result already in flight cannot immediately cause a second drag.
    if(challengeAttempted&&!challengePassed&&!challengeAt){
      challengeAt=this.now();
      await this.remember(profileId,setting.secret,{challengeAttempts,challengeAt,challengeOutcome});
    }
    const finish=candidate=>this.acceptCandidate({candidate,state,auth,profileId,setting,port});
    const challengeState=snapshot=>({visible:snapshot.visible,key:snapshot.key,attempted:challengeAttempted,
      passed:challengePassed,hidden:challengeHidden,lastKey:challengeKey,rounds:challengeRounds});
    const canAttempt=snapshot=>shouldAttemptLoginChallenge(challengeState(snapshot));
    const isNewChallenge=snapshot=>shouldAttemptLoginChallenge({...challengeState(snapshot),rounds:0});
    try{for(;;){
      check();
      const currentState=await this.store.read();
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
      let pages=await this.pages(port),page=pages.find(item=>item.id===tabId);
      if(page&&!isLoginPage(page))page=null;
      // Once a login has a recorded tab, another pre-existing tab is not a
      // replacement. Observe the account while the original is unavailable,
      // including after restart; never refresh or submit someone else's page.
      if(!page&&(tabId||submitted||loginReopened||challengeAttempted)){
        if(challengeObserved){challengeObserved=false;lastChallengeObservation=0;reportChallenge('unknown');}
        if(candidate)return finish(candidate);
        if(++loops>=(challengePassed?60:12)&&!notified){
          notified=true;this.setStatus(challengePassed?'验证已通过，登录状态待确认':'等待聚水潭登录验证');
          await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
        try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
        continue;
      }
      if(!page){
        page=pages.find(item=>{try{return new URL(item.url).origin==='https://account.scm121.com';}catch{return false;}});
        if(!page&&candidate)return finish(candidate);
        if(!page&&!submitted&&waitingReason?.security){
          if(++loops>=12&&!notified){notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
          try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
          continue;
        }
        if(!page&&!submitted&&readSlot){
          try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
          continue;
        }
        if(!page&&opened&&!submitted){
          page=pages.find(item=>{try{return new URL(item.url).origin==='https://gyl.scm121.com';}catch{return false;}});
          if(!page&&pageWait++<4){await this.wait(1000,undefined,{signal});continue;}
        }
        // A submitted login may navigate or open a verification tab. Observe
        // it without submitting a second time or creating additional tabs.
        if(submitted){
          if(page)tabId=page.id;
          else{
            if(++loops>=(challengePassed?60:12)&&!notified){
              notified=true;this.setStatus(challengePassed?'验证已通过，登录状态待确认':'等待聚水潭登录验证');
              await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
            try{await this.wait(1000,undefined,{signal});}catch{check();throw stopped();}
            continue;
          }
        }
        if(page){
          tabId=page.id;
          await this.remember(profileId,setting.secret,{tabId,owned:false,submitted,challengeAttempted,challengePassed,
            challengeHidden,challengeKey,challengeRounds,challengeAttempts,challengeAt,challengeOutcome,
            challengeReloaded,challengeReloadedAt,loginReopened});
        }else{
          tabId=await this.createPage(port,profileId,setting.secret);
          submitted=false;page=(await this.pages(port)).find(item=>item.id===tabId);
        }
      }
      if(page){
        const cdp=await this.connectPage(port,page);
        try{
          const view=await cdp.evaluate('('+loginPageState.toString()+')()');
          let origin='';try{origin=new URL(page.url).origin;}catch{}
          const snapshot=await this.probeChallenge(cdp,{origin});
          const challenge=snapshot.observed&&snapshot.visible;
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
          if(candidate&&!(challenge&&(isNewChallenge(snapshot)||unresolvedPrompt||advancedPrompt)))return finish(candidate);
          // An explicitly expired challenge, or a blocked challenge that has
          // returned to an idle form, cannot complete on its own. Reopen the
          // same page once only, after checking that this account has no live
          // cookie; a later successful login is always checked first above.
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
            (snapshot.expired||idleFailedForm&&this.now()-emptyFormSince>=10000);
          const reopenDue=maintenanceReady&&!loginReopened&&(failedChallenge||formStalled)&&!candidate&&!readSlot&&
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
          const settledRejection=setting.owned===true&&submissionVersion===1&&submitted&&
            snapshot.observed&&!snapshot.visible&&view?.kind==='rejected'&&!!REJECTED_LOGIN_MESSAGES[view.reason]&&
            !view.submitting&&!candidate&&!waitingReason;
          if(settledRejection){if(!rejectedSince)rejectedSince=this.now();}else rejectedSince=0;
          if(settledRejection&&!readSlot&&this.now()-rejectedSince>=IDLE_LOGIN_WAIT_MS&&
            await this.retryPageReady(port,page,cdp,auth)){
            const current=await this.store.read(),activeSetting=await this.settings(profileId);
            if(current.vendor?.profileId!==profileId||current.vendor.secret!==state.vendor.secret||
              !activeSetting?.enabled||activeSetting.secret!==setting.secret||activeSetting.accountKey!==auth.accountKey)throw stopped();
            await this.remember(profileId,setting.secret,{loginRejected:view.reason});
            throw Object.assign(new Error(REJECTED_LOGIN_MESSAGES[view.reason]),{code:'AUTH'});
          }
          if(view?.kind==='rejected'){
            this.setStatus('聚水潭登录失败，请检查账号密码');
            if(!notified){notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
          }
          if(maintenanceReady&&view?.kind==='form'&&!submitted&&snapshot.observed&&!challenge&&!waitingReason&&!readSlot){
            let canSubmit=true;
            if(loginReopened){
              // Recheck other pages and the account immediately before the
              // single bounded retry. An unknown/new session is not absence.
              if(!await this.retryPageReady(port,page,cdp,auth)){
                this.setStatus('验证结果待确认，正在检查登录');
                canSubmit=false;
              }
            }
            if(canSubmit){
            // Mark before clicking. Restarting cannot submit the same form twice.
            await this.remember(profileId,setting.secret,{submitted:true,loginSubmissionVersion:1});
            submitted=true;submissionVersion=1;
            check();
            const current=await this.store.read();
            if(current.vendor?.profileId!==profileId||current.vendor.secret!==state.vendor.secret)
              throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH'});
            const activeSetting=await this.settings(profileId);
            if(!activeSetting?.enabled||activeSetting.secret!==setting.secret||activeSetting.accountKey!==auth.accountKey)throw stopped();
            // The page list is read again after reserving submission; if a
            // new page or verification appeared, consume the retry safely.
            let ready=!loginReopened||await this.retryPageReady(port,page,cdp,auth);
            if(ready&&loginReopened){
              const finalState=await this.store.read(),finalSetting=await this.settings(profileId);
              if(finalState.vendor?.profileId!==profileId||finalState.vendor.secret!==state.vendor.secret||
                !finalSetting?.enabled||finalSetting.secret!==setting.secret||finalSetting.accountKey!==auth.accountKey)throw stopped();
              ready=await this.retryPageReady(port,page,cdp,auth);
            }
            const result=ready?await cdp.evaluate('('+submitLoginForm.toString()+')('+JSON.stringify(credentials)+')'):'verification_active';
            if(result==='page_changed'){
              submitted=false;await this.remember(profileId,setting.secret,{submitted:false});
            }else if(result!=='submitted'){
              this.setStatus('聚水潭登录页需要处理');
              if(!notified){notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);}
            }
            }
          }
          let attemptedNow=false,retry=false,cookie=null;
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
              try{await cdp.send('Page.reload',{},8000);}catch{}
              continue;
            }
            if(cookie.state!=='absent')this.setStatus('验证结果待确认，正在检查登录');
          }
          const newChallenge=maintenanceReady&&(canAttempt(snapshot)||(advancedPrompt&&challengeRounds<MAX_LOGIN_CHALLENGES));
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
          if(this.runSliderAttempt&&(newChallenge||retry||legacyRetry)){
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
            const result=await this.verifyRenderedChallenge({cdp,page,port,origin,snapshot,state,auth,profileId,setting,signal,
              requireAbsent:legacyRetry});
            check();
            challengeKey=result.key||challengeKey;challengeAt=this.now();
            challengeOutcome=result.status;
            challengeReason=result.status==='not_attempted'&&typeof result.reason==='string'?result.reason.slice(0,120):'';
            await this.remember(profileId,setting.secret,{challengeKey,challengeOutcome,challengeAt,challengeReason});
            if(result.status==='passed'){
              maintenanceReady=true;
              challengePassed=true;loops=0;nextReadAt=0;waitingReason=null;readSlot=null;
              this.lastInvalidToken='';this.lastInvalidUntil=0;
              await this.remember(profileId,setting.secret,{challengePassed:true});
              this.setStatus('验证已通过，正在确认登录');
            }
            if(result.status==='stopped')throw stopped();
            if(result.status==='not_attempted')this.setStatus('自动验证未执行：'+(result.reason||'请检查验证组件'));
            if(result.status==='blocked')this.setStatus('聚水潭登录验证未通过，正在确认');
            if(result.status==='unconfirmed')this.setStatus('聚水潭登录验证未确认');
            if(result.status!=='passed'&&challengeAttempts>=MAX_LOGIN_ATTEMPTS&&result.status!=='blocked'){
              notified=true;await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
            }
          }
          if(!attemptedNow&&challengeAttempted&&!challengePassed&&challengeAttempts>=MAX_LOGIN_ATTEMPTS&&!notified&&
            (challengeOutcome!=='blocked'||(challengeReloaded&&this.now()-challengeReloadedAt>=8000))){
            notified=true;this.setStatus(challengeOutcome==='blocked'?'聚水潭登录验证未通过，需要处理':
              challengeOutcome==='not_attempted'&&challengeReason?'自动验证未执行：'+challengeReason:'聚水潭登录验证未确认，需要处理');
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
          }
          if(!attemptedNow&&challenge&&challengeRounds>=MAX_LOGIN_CHALLENGES&&challengePassed&&
            (challengeHidden||(snapshot.key&&challengeKey&&snapshot.key!==challengeKey))&&!notified){
            notified=true;this.setStatus('聚水潭出现多次登录验证，需要处理');
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
          }
          if(!attemptedNow&&advancedPrompt&&challengeRounds>=MAX_LOGIN_CHALLENGES&&!notified){
            notified=true;this.setStatus('聚水潭出现多次登录验证，需要处理');
            await this.notifyOnce(state.vendor.profileName||'聚水潭账号',this.status);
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
      if(challengeObserved||riskObserved)reportChallenge('unknown');
      throw error;
    }
  }
}
