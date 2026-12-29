import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {LoginRecovery,backgroundRedirectIsClean,markExpiredLogin,clearExpiredLogin,loginObservationEpoch,
  markLoginObservationUnknown,isInMemoryLoginPending} from '../src/login-recovery.js';
import {loginPageState,submitLoginForm} from '../src/login-page.js';
import {identity} from '../src/live-fetch.js';
import {createVendorFetcher} from '../src/vendor-transport.js';
import {createVendorAuth} from '../src/vendor-auth.js';
import {SessionObserver} from '../src/session-observer.js';
import {verifyLoginChallenge} from '../src/login-verification.js';
import {loginStartUrl} from '../src/login-window.js';
import {runLoginRound,loginWait} from '../src/login-round.js';

const profile='a'.repeat(32);
const jwt=(uid,exp)=>'x.'+Buffer.from(JSON.stringify({uid,coId:'company',exp})).toString('base64url')+'.x';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await tick();}throw new Error('模拟等待超时');}
function memory(initial){
  let value=structuredClone(initial),tail=Promise.resolve(),pending=0;
  return {file:process.execPath,read:async()=>{await tail;return structuredClone(value);},
    readCurrent:()=>{if(pending)throw new Error('pending');return structuredClone(value);},update:fn=>{
    pending++;const next=tail.then(()=>{try{const copy=structuredClone(value);fn(copy);value=copy;}finally{pending--;}});tail=next.catch(()=>{});return next;
  },encrypt:value=>Buffer.from(String(value)).toString('base64'),decrypt:value=>Buffer.from(value,'base64').toString()};
}
function fixture(profileId=profile,uid='user'){
  const oldToken=jwt(uid,100),newToken=jwt(uid,Math.floor(Date.now()/1000)+3600);
  const store=memory({vendor:{profileId,profileName:'窗口 A',secret:Buffer.from(JSON.stringify({token:oldToken,gwfp:'old'})).toString('base64')},
    selected:{shopIds:['1','2'],freightByShop:{'1':'3'}}});
  const credentialsStore=memory({});
  const gate=deferred(),entered=deferred(),events=[];
  let ready=false,submits=0,opens=0,reads=0;
  const service=new LoginRecovery({store,credentialsStore,bitService:async()=>({ports:async()=>({[profileId]:1234}),
    open:async()=>{opens++;return 1234;}}),
    openSession:async()=>{
      if(!ready)throw new Error('未找到聚水潭登录状态，请在该窗口登录');
      return {token:newToken,env:{gwfp:'new'},account:identity(newToken),close(){}};
    },fetchDirect:async()=>{reads++;return Response.json({success:true,data:[]});},
    wait:async()=>{entered.resolve();await gate.promise;await tick();},onStatus:value=>events.push(value)});
  service.pages=async()=>[{id:'tab',type:'page',url:'https://account.scm121.com/user/login'}];
  service.browserInstanceId=async()=>'/devtools/browser/test-browser';
  service.challengeScopeClear=async()=>true;
  service.isCandidateCookieCurrent=async()=>true;
  service.connectPage=async()=>({evaluate:async expression=>{
    if(expression.includes('function loginPageState'))return {kind:'form'};
    if(expression.includes('function submitLoginForm')){submits++;return 'submitted';}
    if(expression.includes('aliyunCaptcha-window-popup'))return {visible:false};
    throw new Error('unexpected expression');
  },send:async()=>{},close(){}});
  service.createPage=async()=>{opens++;return 'new-tab';};
  return {service,store,credentialsStore,oldToken,newToken,gate,entered,events,
    setReady:()=>{ready=true;},counts:()=>({submits,opens,reads})};
}

test('账号保存和停用在共享设置实际写入时仍需核对窗口与账号版本',async()=>{
  for(const disable of [true,false]){
    const f=fixture(),save=f.credentialsStore.update;
    await save(state=>{state.autoLogin={[profile]:{enabled:true,secret:'unchanged'}};});
    f.credentialsStore.update=async fn=>{
      await f.store.update(state=>{state.vendor.revision='new';});
      return save(fn);
    };
    await assert.rejects(f.service.configure({profileId:profile,accountVersion:'',disable,
      username:'synthetic',password:'synthetic',agreed:true}),/已变化/);
    assert.deepEqual(f.credentialsStore.readCurrent().autoLogin[profile],{enabled:true,secret:'unchanged'});
  }
});

async function stuckWindow(id=profile){
  const f=fixture(id);
  await f.service.configure({username:'synthetic',password:'synthetic',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[id],{
    tabId:'tab',owned:true,submitted:true,loginSubmissionVersion:1,challengeAt:Date.now(),
    challengeAttempted:true,challengeAttempts:3,challengeRounds:1,challengeOutcome:'not_attempted',
    challengeReason:'验证图片或窗口无法可靠识别',challengeKey:'unchanged'}));
  f.auth={accountKey:identity(f.oldToken).key,token:f.oldToken};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'unchanged'});
  f.service.readCandidate=async()=>null;
  f.service.activity={begin(){f.active=(f.active||0)+1;return ()=>f.active--;}};
  return f;
}

test('15 号同一进程持续等验证，120 秒退出，108 小时后没有残留等待或重放',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const f=await stuckWindow();
  t.after(()=>{f.service.close();f.gate.resolve();});
  let error;
  const result=f.service.recover(f.auth).catch(e=>{error=e;});
  await f.entered.promise;
  t.mock.timers.tick(119999);await tick();
  assert.equal(f.active,1);
  t.mock.timers.tick(1);await tick();
  assert.equal(f.active,0);
  await result;
  assert.equal(error?.code,'AUTH');
  assert.equal(error?.beforeRequest,true);
  assert.equal(f.service.pending,null);
  const saved=await f.service.settings(profile);
  assert.equal(saved.submitted,true);
  assert.equal(saved.challengeAttempts,3);
  assert.equal(saved.loginWaitV1.until,Date.now()+300000);
  t.mock.timers.tick(108*3600000);f.gate.resolve();await tick();await tick();
  assert.equal(f.counts().submits,0);
  assert.equal(f.service.pending,null);
});

test('15 号卡在启动，50 店共用一次等待，41 号正常恢复，迟到的窗口响应不打开页面',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const f=await stuckWindow(),other=fixture('c'.repeat(32),'other');
  t.after(()=>{f.service.close();other.service.close();});
  const blocked=deferred(),started=deferred();let opens=0,late=0;
  f.service.bitService=async()=>{opens++;started.resolve();return blocked.promise;};
  const pending=Array.from({length:50},()=>f.service.recover(f.auth).catch(e=>e));
  await started.promise;
  await other.service.configure({username:'other',password:'synthetic',agreed:true});
  other.setReady();other.service.wait=async()=>tick();
  const saved=await other.service.recover({accountKey:identity(other.oldToken).key,token:other.oldToken});
  assert.equal(saved.token,other.newToken);assert.equal(other.counts().submits,0);
  t.mock.timers.tick(30000);await tick();
  assert.equal(f.active,0);
  assert.equal(opens,1);
  assert.ok((await Promise.all(pending)).every(e=>e.loginTimeout==='loading'&&e.beforeRequest));
  blocked.resolve({ports:async()=>{late++;return {};}});await tick();
  assert.equal(late,0);assert.equal(f.counts().submits,0);
});

test('旧版记录升级，冷却跨重启，原窗口迟到的店铺认证成功后解除等待，不再次提交',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const f=await stuckWindow();
  assert.equal(loginWait(await f.service.settings(profile),Date.now()),null);
  const result=f.service.recover(f.auth).catch(e=>e);
  await f.entered.promise;t.mock.timers.tick(120000);await tick();
  assert.equal((await result).loginTimeout,'verification');
  f.service.close();f.gate.resolve();
  const next=fixture();
  next.service.store=f.store;next.service.credentialsStore=f.credentialsStore;
  t.after(()=>next.service.close());
  await assert.rejects(next.service.recover(f.auth),e=>e.beforeRequest&&e.code==='AUTH');
  assert.equal(next.counts().opens,0);
  next.service.readCandidate=async()=>({accountKey:f.auth.accountKey,token:f.newToken,gwfp:'new',observedAt:new Date().toISOString()});
  next.service.wait=async()=>tick();
  next.service.windowChallengesClear=async()=>true;next.service.frameScopeClear=async()=>true;
  await next.service.checkExpired();await next.service.verificationProbe;
  const after=await next.service.settings(profile);
  assert.equal(after.pendingLoginVerification,false);
  assert.equal(after.loginWaitV1,null);
  assert.equal(JSON.parse(f.store.decrypt((await f.store.read()).vendor.secret)).token,f.newToken);
  assert.equal(next.counts().submits,0);
});

test('页面反复切换仍有整轮上限，过期和异常的等待时间不阻止下一轮',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  let change;const control=new AbortController();
  const outcome=runLoginRound(control,progress=>{change=progress;return new Promise(()=>{});}).catch(e=>e);
  for(let i=0;i<30;i++){
    change(i%2?'submitted':'verification');t.mock.timers.tick(60000);
  }
  assert.equal(control.signal.aborted,true);assert.equal((await outcome).loginTimeout,'total');
  const wait=until=>loginWait({loginWaitV1:{kind:'idle',until}},Date.now());
  assert.equal(wait(Date.now()),null);assert.equal(wait(Date.now()+300001),null);
  assert.ok(wait(Date.now()+300000));
});

test('停用正在挂起的登录不会等到超时，也不会留下冷却或占用',async t=>{
  const f=await stuckWindow();t.after(()=>f.gate.resolve());
  const attempt=f.service.recover(f.auth).catch(e=>e);
  await f.entered.promise;f.service.close();await tick();
  assert.equal(f.active,0);assert.equal((await attempt).code,'STOPPED');
  assert.equal(f.service.pending,null);assert.equal((await f.service.settings(profile)).loginWaitV1??null,null);
});

async function confirmFixture(f){
  const state=await f.store.read(),saved=JSON.parse(f.store.decrypt(state.vendor.secret));
  const auth={...saved,accountKey:identity(saved.token).key};
  f.service.windowChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;
  f.service.isCandidateCookieCurrent=async()=>true;f.service.wait=async()=>tick();
  f.service.readCandidate=async()=>({...auth,observedAt:new Date().toISOString()});
  await f.service.clearConfirmedVerification({state,setting:await f.service.settings(state.vendor.profileId),
    profileId:state.vendor.profileId,auth});
}

test('登录页只填写当前聚水潭账号表单，并按授权勾选协议',()=>{
  const dom=new JSDOM('<form><input id="username"><input id="password" type="password"><input type="checkbox"><button type="submit">登录</button></form>',
    {url:'https://account.scm121.com/user/login',runScripts:'outside-only'});
  const w=dom.window,form=w.document.querySelector('form');let submits=0;
  form.addEventListener('submit',event=>{event.preventDefault();submits++;});
  assert.equal(w.eval('('+loginPageState.toString()+')()').kind,'form');
  const invoke=input=>w.eval('('+submitLoginForm.toString()+')('+JSON.stringify(input)+')');
  assert.equal(invoke({username:'u',password:'p',agreed:false}),'agreement_required');
  assert.equal(submits,0);
  assert.equal(invoke({username:'u',password:'p',agreed:true}),'submitted');
  assert.equal(submits,1);assert.equal(w.document.querySelector('#password').value,'p');
  assert.equal(w.document.querySelector('input[type=checkbox]').checked,true);
  const popup=w.document.createElement('div');popup.id='aliyunCaptcha-window-popup';
  popup.getBoundingClientRect=()=>({width:300,height:50});w.document.body.appendChild(popup);
  assert.equal(invoke({username:'u',password:'p',agreed:true}),'verification_active');
  assert.equal(submits,1);w.close();
});

test('登录页区分密码错误、锁定与加载状态',()=>{
  const dom=new JSDOM('<form><input id="username"><input id="password"><button type="submit">登录</button></form><div class="ant-alert-message"></div>',
    {url:'https://account.scm121.com/user/login',runScripts:'outside-only'});
  const w=dom.window,notice=w.document.querySelector('.ant-alert-message');
  const state=()=>w.eval('('+loginPageState.toString()+')()');
  notice.textContent='账号或密码错误';
  assert.equal(state().kind,'rejected');assert.equal(state().reason,'password');assert.equal(state().submitting,false);
  w.document.querySelector('button').disabled=true;assert.equal(state().submitting,true);
  notice.textContent='账户已锁定，密码错误';assert.equal(state().reason,'locked');
  notice.textContent='账号不存在';assert.equal(state().reason,'account');
  notice.textContent='登录失败';assert.equal(state().reason,'unknown');w.close();
});

test('多店同时失效只登录一次，等待验证后确认真实店铺响应再恢复',async()=>{
  const f=fixture();await f.service.configure({username:'login-user-long',password:'login-pass-long',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',owned:true}));
  const config=await f.credentialsStore.read();
  assert.equal(JSON.stringify(config).includes('login-user-long'),false);
  assert.equal(JSON.stringify(config).includes('login-pass-long'),false);
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  const jobs=Array.from({length:20},()=>f.service.recover(auth));
  await f.entered.promise;assert.deepEqual(f.counts(),{submits:1,opens:0,reads:0});
  assert.equal((await f.store.read()).vendor.secret,Buffer.from(JSON.stringify({token:f.oldToken,gwfp:'old'})).toString('base64'));
  f.setReady();f.gate.resolve();const answers=await Promise.all(jobs);
  assert.equal(answers.length,20);assert.ok(answers.every(x=>x.token===f.newToken));
  assert.deepEqual(f.counts(),{submits:1,opens:0,reads:1});
  const state=await f.store.read();assert.equal(JSON.parse(f.store.decrypt(state.vendor.secret)).token,f.newToken);
  assert.deepEqual(state.selected,{shopIds:['1','2'],freightByShop:{'1':'3'}});
  assert.equal(f.events.at(-1),'登录已恢复，验证待确认');
  await confirmFixture(f);assert.equal(f.events.at(-1),'登录已恢复');
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].tabId,'tab');
});

test('后台自动登录在操作浏览器前写活动记录，多店共享并在完成后释放',async()=>{
  const f=fixture(),actions=[],gate=deferred();
  await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.activity={begin(){actions.push('begin');return ()=>actions.push('end');}};
  f.service.run=async()=>{actions.push('run');await gate.promise;return {token:f.newToken};};
  const auth={accountKey:identity(f.oldToken).key};
  const jobs=Array.from({length:20},()=>f.service.recover(auth));
  await until(()=>actions.includes('run'));
  assert.deepEqual(actions,['begin','run']);
  gate.resolve();await Promise.all(jobs);
  assert.deepEqual(actions,['begin','run','end']);
});

test('定时检测到失效时，验证等待期间始终保持活动记录',async()=>{
  const f=fixture(),actions=[],gate=deferred();
  await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.activity={begin(){actions.push('begin');return ()=>actions.push('end');}};
  f.service.run=async()=>{actions.push('run');await gate.promise;return {token:f.newToken};};
  await f.service.checkExpired();await until(()=>actions.includes('run'));
  assert.deepEqual(actions,['begin','run']);
  gate.resolve();await until(()=>actions.includes('end'));
  assert.deepEqual(actions,['begin','run','end']);
});

test('活动记录无法保存时，不触发自动登录或验证',async()=>{
  const f=fixture();let ran=false;
  await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.activity={begin(){throw Object.assign(new Error('写盘失败'),{code:'WATCHDOG_UNAVAILABLE'});}};
  f.service.run=async()=>{ran=true;};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key}),error=>error.code==='WATCHDOG_UNAVAILABLE');
  assert.equal(ran,false);assert.equal(f.service.status,'看门狗状态无法保存，自动登录未启动');
});

test('自动登录失败后释放活动记录，仍保留原有错误',async()=>{
  const f=fixture(),actions=[];
  await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.activity={begin(){actions.push('begin');return ()=>actions.push('end');}};
  f.service.run=async()=>{throw new Error('模拟登录失败');};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key}),/模拟登录失败/);
  assert.deepEqual(actions,['begin','end']);
});

test('切换聚水潭账号后不会使用旧账号密码登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const other={accountKey:identity(jwt('other',100)).key};
  await assert.rejects(f.service.recover(other),/账号已变化/);
  assert.deepEqual(f.counts(),{submits:0,opens:0,reads:0});
});

test('过期观察绑定变化后不能启动登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const auth={accountKey:identity(f.oldToken).key};let ran=false;
  f.service.run=async()=>{ran=true;};
  await assert.rejects(f.service.recover(auth,{profileId:profile,secret:'old-binding'}),/账号设置已变化/);
  assert.equal(ran,false);
});

test('登录长时间无会话时仅重试原登录页一次，确认真实会话后恢复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0,ready=false,waits=0;
  f.service.now=()=>clock;
  f.service.readCandidate=async()=>ready?{token:f.newToken,accountKey:identity(f.oldToken).key}:null;
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return {kind:'form',submitting:false};
    if(expr.includes('function submitLoginForm')){submits++;ready=true;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  f.service.closeOwned=async()=>{};
  f.service.wait=async()=>{if(++waits>50)throw new Error('模拟登录等待过久');clock+=10000;await tick();};
  const value=await f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key});
  assert.equal(value.token,f.newToken);assert.equal(reloads,1);assert.equal(submits,1);
  assert.equal(f.counts().opens,0);
  assert.deepEqual((await f.store.read()).selected,{shopIds:['1','2'],freightByShop:{'1':'3'}});
});

test('旧提交留下的密码错误只在原有登录页限次重试，认证后才恢复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0,ready=false,refreshed=false,waits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>ready?{token:f.newToken,accountKey:identity(f.oldToken).key}:null;
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return refreshed?{kind:'form',submitting:false}:{kind:'rejected',reason:'password',submitting:false};
    if(expr.includes('function submitLoginForm')){submits++;ready=true;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload'){reloads++;refreshed=true;}},close(){}});
  f.service.closeOwned=async()=>{};
  f.service.wait=async()=>{if(++waits>50)throw new Error('模拟等待过久');clock+=10000;await tick();};
  const value=await f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key});
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(value.token,f.newToken);assert.equal(reloads,1);assert.equal(submits,1);
  assert.equal(saved.loginReopened,true);assert.equal(saved.loginSubmissionVersion,1);assert.equal(f.counts().opens,0);
});

test('旧密码错误重试后仍失败，重启也不重复提交',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const activity=[];f.service.activity={begin(){activity.push('begin');return ()=>activity.push('end');}};
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0,refreshed=false,waits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return refreshed&&!submits?{kind:'form',submitting:false}:{kind:'rejected',reason:'password',submitting:false};
    if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload'){reloads++;refreshed=true;}},close(){}});
  f.service.wait=async()=>{clock+=10000;if(++waits>28)f.service.close();await tick();};
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  await assert.rejects(f.service.recover(auth),error=>error.code==='AUTH'&&/账号或密码错误/.test(error.message));
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.loginReopened,true);assert.equal(saved.loginSubmissionVersion,1);assert.equal(saved.loginRejected,'password');
  assert.equal(reloads,1);assert.equal(submits,1);
  assert.deepEqual(activity,['begin','end']);
  f.service.closed=false;f.service.failedSecret='';waits=0;
  await assert.rejects(f.service.recover(auth),error=>error.code==='AUTH'&&/账号或密码错误/.test(error.message));
  assert.equal(reloads,1);assert.equal(submits,1);assert.deepEqual(activity,['begin','end']);
});

test('旧密码错误重试标记写入失败或其他页面出现验证时不提交',async()=>{
  for(const scenario of ['disk','challenge']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
    let clock=1000,reloads=0,submits=0,waits=0;
    f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
    f.service.pages=async()=>[{id:'tab',type:'page',url:'https://account.scm121.com/user/login'},
      ...(scenario==='challenge'?[{id:'other',type:'page',url:'https://gyl.scm121.com/'}]:[])];
    f.service.probeChallenge=async(cdp)=>({observed:true,visible:scenario==='challenge'&&cdp.other,key:''});
    f.service.connectPage=async(port,page)=>({other:page.id==='other',evaluate:async expr=>{
      if(expr.includes('function loginPageState'))return {kind:'rejected',reason:'password',submitting:false};
      if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
      throw new Error('unexpected expression');
    },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
    if(scenario==='disk'){
      const remember=f.service.remember.bind(f.service);
      f.service.remember=async(id,secret,change)=>{if(change.loginReopened)throw new Error('模拟写盘失败');return remember(id,secret,change);};
    }
    f.service.wait=async()=>{clock+=10000;if(++waits>20)f.service.close();await tick();};
    await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),
      error=>scenario==='disk'?/模拟写盘失败/.test(error.message):error.code==='STOPPED');
    assert.equal(reloads,0,scenario);assert.equal(submits,0,scenario);
    assert.equal((await f.credentialsStore.read()).autoLogin[profile].submitted,true);
  }
});

test('锁定、账号不存在、未知错误或新版已提交的密码错误不再自动重试',async()=>{
  for(const scenario of ['locked','account','unknown','new-password','not-owned']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    const existing={submitted:true,owned:scenario!=='not-owned',tabId:'tab'};
    if(scenario==='new-password')existing.loginSubmissionVersion=1;
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],existing));
    let clock=1000,reloads=0,submits=0,waits=0;
    f.service.now=()=>clock;f.service.readCandidate=async()=>null;
    f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});f.service.loginCookie=async()=>({state:'absent'});
    f.service.connectPage=async()=>({evaluate:async expr=>{
      if(expr.includes('function loginPageState'))return {kind:'rejected',reason:scenario.endsWith('password')||scenario==='not-owned'?'password':scenario,submitting:false};
      if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
      throw new Error('unexpected expression');
    },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
    f.service.wait=async()=>{clock+=10000;if(++waits>20)f.service.close();await tick();};
    await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),
      error=>scenario==='new-password'?error.code==='AUTH':error.code==='STOPPED');
    assert.equal(reloads,0,scenario);assert.equal(submits,0,scenario);
  }
});

test('新版首次提交后出现密码错误，进程重启也不会当旧错误再次提交',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:false,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0,waits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return submits?{kind:'rejected',reason:'password',submitting:false}:{kind:'form',submitting:false};
    if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  f.service.wait=async()=>{clock+=10000;if(++waits>20)f.service.close();await tick();};
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  await assert.rejects(f.service.recover(auth),error=>error.code==='AUTH'&&/账号或密码错误/.test(error.message));
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.submitted,true);assert.equal(saved.loginSubmissionVersion,1);assert.equal(saved.loginRejected,'password');assert.equal(submits,1);
  f.service.closed=false;f.service.failedSecret='';waits=0;
  await assert.rejects(f.service.recover(auth),error=>error.code==='AUTH'&&/账号或密码错误/.test(error.message));
  assert.equal(submits,1);assert.equal(reloads,0);
});

test('一次短暂密码错误在本轮就保存，复查不重发，改密后只允许新凭据继续',async()=>{
  const f=fixture(),alerts=[];
  await f.service.configure({username:'test',password:'fixture-old',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{owned:true,tabId:'tab'}));
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  let clicks=0,toasts=0,loops=0;
  f.service.notify=async(_,status,detail)=>alerts.push(detail.reasonCode);
  f.service.readCandidate=async()=>null;
  f.service.probeChallenge=async()=>({observed:true,visible:false});
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))
      return clicks&&!toasts++?{kind:'rejected',reason:'password',submitting:true}:{kind:'form',submitting:false};
    if(expr.includes('function submitLoginForm')){clicks++;return 'submitted';}
    throw new Error('unexpected');
  },close(){}});
  f.service.wait=async()=>{if(++loops>6)f.service.close();await tick();};
  await assert.rejects(f.service.recover(auth),/账号或密码错误/);
  assert.equal((await f.service.settings(profile)).loginRejected,'password');
  f.service.failedSecret='';
  await assert.rejects(f.service.recover(auth),/账号或密码错误/);
  assert.equal(clicks,1);assert.deepEqual(alerts,['password']);
  await f.service.configure({username:'test',password:'fixture-new',agreed:true});
  const saved=await f.service.settings(profile);
  assert.equal(saved.submitted,false);assert.ok(!saved.loginRejected);
});

test('明确错误状态只绑定旧凭据，重新保存凭据后可以恢复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'old',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{loginRejected:'password',loginSubmissionVersion:1}));
  let runs=0;f.service.run=async()=>{runs++;return {token:f.newToken};};
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  await assert.rejects(f.service.recover(auth),error=>error.code==='AUTH');assert.equal(runs,0);
  await f.service.configure({username:'a',password:'new',agreed:true});
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,undefined);
  assert.equal((await f.service.recover(auth)).token,f.newToken);assert.equal(runs,1);
});

test('未确认登录期间重存凭据保留原页面和已消费的验证次数',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'old',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:false,tabId:'tab',
    challengeAttempted:true,challengePassed:false,challengeHidden:false,challengeRounds:1,challengeAttempts:4,
    challengeOutcome:'not_attempted',challengeAt:1,challengeKey:'same',legacyRenderRetryUsed:true}));
  await f.service.configure({username:'a',password:'new',agreed:true});
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.submitted,true);assert.equal(saved.tabId,'tab');assert.equal(saved.challengeKey,'same');
  assert.equal(saved.challengeAttempts,4);assert.equal(saved.legacyRenderRetryUsed,true);
  let clock=100000,waits=0,attempts=0;
  f.service.allowLegacyRenderRetry=()=>true;f.service.consumeLegacyRenderRetry=()=>true;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',pageHidden:true,renderReady:false});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.wait=async()=>{clock+=3000;if(++waits>=4)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.equal(attempts,0);
});

test('未确认登录归属不一致或缺失时重存凭据不能转移旧记录',async()=>{
  for(const mode of ['different','missing']){
    const f=fixture();await f.service.configure({username:'a',password:'old',agreed:true});
    await f.credentialsStore.update(s=>{const row=s.autoLogin[profile];
      Object.assign(row,{submitted:true,tabId:'tab',challengeAttempted:true,legacyRenderRetryUsed:true});
      if(mode==='different')row.accountKey='another-account';else delete row.accountKey;
    });
    const before=await f.credentialsStore.read();
    await assert.rejects(f.service.configure({username:'a',password:'new',agreed:true}),/原账号的登录结果尚未确认/);
    assert.deepEqual(await f.credentialsStore.read(),before,mode);
  }
});

test('明确换号隔离旧账号的未决结果，切回时只找回原检查，不沿用旧密码',async()=>{
  const f=fixture(),a=identity(f.oldToken).key;
  const credentials={username:'fixture',password:'fixture',agreed:true,profileId:profile};
  await f.service.configure(credentials);
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],
    {submitted:true,owned:true,tabId:'tab',pendingLoginVerification:true,pendingLoginGeneration:'one',pendingLoginVerificationAt:Date.now()}));
  const change=(token,revision)=>f.store.update(s=>Object.assign(s.vendor,
    {revision,secret:f.store.encrypt(JSON.stringify({token,gwfp:'fixture'}))}));
  const second=jwt('second',Math.floor(Date.now()/1000)+600);
  await change(second,'b');
  await assert.rejects(f.service.configure({...credentials,accountVersion:'stale'}),/账号已变化/);
  await f.service.configure({...credentials,password:'new',accountVersion:'b'});
  const saved=await f.credentialsStore.read(),b=saved.autoLogin[profile];
  assert.equal(b.accountKey,identity(second).key);assert.equal(b.submitted,false);assert.ok(!b.pendingLoginVerification);
  const parked=saved.loginChecksV1[profile+'/'+a];
  assert.ok(parked.submitted);assert.ok(!Object.hasOwn(parked,'secret'));
  await change(f.newToken,'c');
  await f.service.configure({...credentials,password:'corrected',accountVersion:'c'});
  const result=await f.credentialsStore.read();
  assert.equal(result.autoLogin[profile].pendingLoginGeneration,'one');assert.equal(result.autoLogin[profile].accountKey,a);
  assert.equal(result.loginChecksV1,undefined);
  assert.equal(f.counts().submits,0);
});

test('手动登录后只读核实过期的待确认状态，不关闭用户窗口，不发登录请求',async()=>{
  for(const blocked of [true,false]){
    const f=fixture();
    await f.service.configure({username:'test',password:'fixture',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab',
      loginRejected:'password',pendingLoginVerification:true,pendingLoginGeneration:'old',pendingLoginVerificationAt:1}));
    const auth={token:f.newToken,accountKey:identity(f.newToken).key,gwfp:'fresh'};
    await f.store.update(s=>{s.vendor.secret=f.store.encrypt(JSON.stringify(auth));});
    f.service.windowChallengesClear=async()=>!blocked;
    f.service.frameScopeClear=async()=>true;
    f.service.readCandidate=async()=>auth;f.service.wait=tick;
    let closes=0;f.service.closeBitWindowAfterRecovery=async()=>{closes++;};
    await f.service.manualLogin(profile,auth);
    await tick();await f.service.verificationProbe;
    const active=await f.service.settings(profile);
    assert.equal(active.pendingLoginVerification,blocked);
    assert.equal(!!active.lastLoginVerified,!blocked);assert.equal(!!active.loginRejected,blocked);
    assert.equal(f.counts().submits,0);assert.equal(closes,0);
  }
});

test('切回原账号只点读取也可复核，验证未结束不清记录，不用另一账号的密码',async()=>{
  const f=fixture(),auth={token:f.newToken,accountKey:identity(f.newToken).key,gwfp:'fixture'};
  const key=profile+'/'+auth.accountKey;
  await f.service.configure({username:'fixture',password:'fixture',agreed:true});
  await f.store.update(s=>{s.vendor.secret=f.store.encrypt(JSON.stringify(auth));});
  await f.credentialsStore.update(s=>{
    s.autoLogin[profile].accountKey='other';
    s.loginChecksV1={[key]:{accountKey:auth.accountKey,pendingLoginVerification:true,
      pendingLoginVerificationAt:Date.now(),pendingLoginGeneration:'a',unconfirmedRetryUsed:true}};
  });
  const previous=await f.service.settings(profile);
  f.service.wait=tick;f.service.readCandidate=async()=>auth;f.service.frameScopeClear=async()=>true;
  for(const blocked of [true,false]){
    f.service.windowChallengesClear=async()=>!blocked;
    await f.service.manualLogin(profile,auth);
    await tick();await f.service.verificationProbe;
    assert.equal(!!(await f.credentialsStore.read()).loginChecksV1?.[key],blocked);
    assert.deepEqual(await f.service.settings(profile),previous);
  }
  assert.equal(f.counts().submits,0);
});

test('密码错误已终止且原登录页关闭，重存凭据后可重新打开登录页',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'old',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'closed-tab',
    loginRejected:'password',loginSubmissionVersion:1}));
  await f.service.configure({username:'a',password:'new',agreed:true});
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.submitted,false);assert.equal(saved.tabId,undefined);assert.equal(saved.loginRejected,undefined);
  let opens=0;f.service.readCandidate=async()=>null;f.service.pages=async()=>[];
  f.service.freshLoginPage=async()=>{opens++;f.service.close();return null;};f.service.wait=async()=>tick();
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.equal(opens,1);
});

test('密码错误后迟到的同账号会话可只读确认并自动恢复，多个调用共享查询',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab',loginRejected:'password',loginSubmissionVersion:1}));
  let clock=1000,reads=0,ready=false,closed=0;const entered=deferred(),gate=deferred();
  f.service.now=()=>clock;f.service.closeOwned=async()=>{closed++;};
  f.service.readCandidate=async()=>{reads++;if(!ready)return null;entered.resolve();await gate.promise;
    return {token:f.newToken,accountKey:identity(f.oldToken).key};};
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  await assert.rejects(f.service.recover(auth),error=>error.code==='AUTH');
  await assert.rejects(f.service.recover(auth),error=>error.code==='AUTH');assert.equal(reads,1);
  clock+=30001;ready=true;
  const jobs=Array.from({length:20},()=>f.service.recover(auth));await entered.promise;gate.resolve();
  const answers=await Promise.all(jobs);assert.equal(reads,2);assert.ok(answers.every(value=>value.token===f.newToken));
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,'password');
  await confirmFixture(f);
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,'');
  const state=await f.store.read();assert.equal(JSON.parse(f.store.decrypt(state.vendor.secret)).token,f.newToken);
  assert.deepEqual(state.selected,{shopIds:['1','2'],freightByShop:{'1':'3'}});assert.equal(f.counts().submits,0);assert.equal(closed,0);
});

test('迟到会话查询期间任一页面出现验证或页面变化时不清除错误',async()=>{
  for(const scenario of ['original','other','new-page']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab',loginRejected:'password'}));
    let pages=0,closed=0;f.service.closeOwned=async()=>{closed++;};
    f.service.readCandidate=async()=>({token:f.newToken,accountKey:identity(f.oldToken).key});
    f.service.pages=async()=>{pages++;return [{id:'tab',type:'page',url:'https://account.scm121.com/user/login'},
      {id:'other',type:'page',url:'https://gyl.scm121.com/'},...(scenario==='new-page'&&pages>1?[{id:'new',type:'page',url:'https://gyl.scm121.com/'}]:[])];};
    f.service.connectPage=async(port,page)=>({page:page.id,close(){}});
    f.service.probeChallenge=async cdp=>({observed:true,visible:scenario==='original'&&cdp.page==='tab'||scenario==='other'&&cdp.page==='other'});
    await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),error=>error.code==='AUTH');
    assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,'password');
    assert.equal(JSON.parse(f.store.decrypt((await f.store.read()).vendor.secret)).token,f.oldToken);
    assert.equal(closed,0);assert.equal(f.counts().submits,0);
  }
});

test('迟到会话已核实但错误标记写入失败时报告错误，不关闭登录页',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab',loginRejected:'password'}));
  let clock=1000,closed=0;f.service.now=()=>clock;f.service.closeOwned=async()=>{closed++;};
  f.service.readCandidate=async()=>({token:f.newToken,accountKey:identity(f.oldToken).key});
  const update=f.credentialsStore.update;
  f.credentialsStore.update=async()=>{throw new Error('模拟标记写盘失败');};
  await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),/模拟标记写盘失败/);
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,'password');
  assert.equal(f.events.includes('登录已恢复'),false);assert.equal(closed,0);assert.equal(f.counts().submits,0);
  // A failed pending-marker write happens before saving the new session.
  assert.equal(JSON.parse(f.store.decrypt((await f.store.read()).vendor.secret)).token,f.oldToken);
  f.credentialsStore.update=update;clock+=30001;
  await f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key});await confirmFixture(f);
  assert.equal(f.events.includes('登录已恢复'),true);
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,'');assert.equal(closed,0);
});

test('密码错误后的只读会话查询遇到账号切换或凭据变更，不清除错误或写新会话',async()=>{
  for(const scenario of ['account','binding','credentials']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab',loginRejected:'password'}));
    const entered=deferred(),gate=deferred(),auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
    f.service.readCandidate=async()=>{entered.resolve();await gate.promise;return {token:f.newToken,
      accountKey:scenario==='account'?identity(jwt('other',100)).key:auth.accountKey};};
    const work=f.service.recover(auth);await entered.promise;
    if(scenario==='binding')await f.store.update(s=>{s.vendor.profileId='b'.repeat(32);});
    if(scenario==='credentials')await f.credentialsStore.update(s=>{s.autoLogin[profile].enabled=false;});
    gate.resolve();await assert.rejects(work,error=>['AUTH','STOPPED'].includes(error.code));
    assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,'password');
    assert.equal(JSON.parse(f.store.decrypt((await f.store.read()).vendor.secret)).token,f.oldToken);
    assert.equal(f.counts().submits,0);
  }
});

test('旧错误页面的会话迟到时先确认会话，不重复登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0,reads=0,waits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>++reads>=9?{token:f.newToken,accountKey:identity(f.oldToken).key}:null;
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});f.service.loginCookie=async()=>({state:'present'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return {kind:'rejected',reason:'password',submitting:false};
    if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  f.service.closeOwned=async()=>{};f.service.wait=async()=>{clock+=10000;if(++waits>20)f.service.close();await tick();};
  assert.equal((await f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(reloads,0);assert.equal(submits,0);
});

test('错误提示尚未完成会话查询时不写入明确失败',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab',loginSubmissionVersion:1}));
  let clock=1000,waits=0;const slow=deferred();f.service.now=()=>clock;f.service.readCandidate=()=>slow.promise;
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'rejected',reason:'password',submitting:false}),send:async()=>{},close(){}});
  f.service.wait=async()=>{clock+=20000;if(++waits>8)f.service.close();await tick();};
  await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),error=>error.code==='STOPPED');
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginRejected,undefined);
  slow.resolve(null);
});

test('登录状态读取超过 200ms 时空闲表单等待仍能累计并限次恢复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0,ready=false,waits=0;
  f.service.now=()=>clock;
  f.service.readCandidate=async()=>{
    await new Promise(resolve=>setTimeout(resolve,220));
    return ready?{token:f.newToken,accountKey:identity(f.oldToken).key}:null;
  };
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return {kind:'form',submitting:false};
    if(expr.includes('function submitLoginForm')){submits++;ready=true;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  f.service.closeOwned=async()=>{};
  f.service.wait=async()=>{clock+=12000;if(++waits>20)f.service.close();await new Promise(resolve=>setTimeout(resolve,30));};
  const value=await f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key});
  assert.equal(value.token,f.newToken);assert.equal(reloads,1);assert.equal(submits,1);
  assert.equal(f.counts().opens,0);
});

test('登录状态读取尚未返回时不刷新或再次提交，即使空闲时间已到',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0,waits=0;
  f.service.now=()=>clock;
  f.service.readCandidate=async()=>{
    await new Promise(resolve=>setTimeout(resolve,460));
    return {token:f.newToken,accountKey:identity(f.oldToken).key};
  };
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return {kind:'form',submitting:false};
    if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  f.service.closeOwned=async()=>{};
  f.service.wait=async()=>{clock+=120000;if(++waits>10)f.service.close();await new Promise(resolve=>setTimeout(resolve,30));};
  const value=await f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key});
  assert.equal(value.token,f.newToken);assert.equal(reloads,0);assert.equal(submits,0);
});

test('原登录标签消失后不会接管其他标签，进程重启后仍保持原归属',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'original-tab'}));
  let clock=1000,reloads=0,submits=0,opens=0;
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  const restored=()=>{
    const service=new LoginRecovery({store:f.store,credentialsStore:f.credentialsStore,bitService:f.service.bitService,now:()=>clock});
    let waits=0;
    service.wait=async()=>{clock+=10000;if(++waits>14)service.close();await tick();};
    service.pages=async()=>[{id:'other-tab',url:'https://account.scm121.com/login'}];
    service.readCandidate=async()=>null;service.loginCookie=async()=>({state:'absent'});
    service.probeChallenge=async()=>({observed:true,visible:false,key:''});
    service.connectPage=async()=>({evaluate:async expr=>{
      if(expr.includes('function loginPageState'))return {kind:'form',submitting:false};
      if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
      throw new Error('unexpected expression');
    },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
    service.createPage=async()=>{opens++;return 'new-tab';};
    return service;
  };
  for(let i=0;i<2;i++){
    await assert.rejects(restored().recover(auth),error=>error.code==='STOPPED');
    const saved=(await f.credentialsStore.read()).autoLogin[profile];
    assert.equal(saved.tabId,'original-tab');assert.equal(saved.owned,true);assert.equal(saved.submitted,true);
  }
  assert.equal(reloads,0);assert.equal(submits,0);assert.equal(opens,0);
});

async function completedGenerationFixture(originalUrl='',windowId=profile,uid='user'){
  const f=fixture(windowId,uid);await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[windowId],{submitted:true,owned:true,tabId:'old-tab',
    challengeAttempted:true,challengeOutcome:'unconfirmed',challengeKey:'old',challengeAt:1,
    unconfirmedRetryUsed:true,unconfirmedRetryAt:2,unconfirmedSessionVerified:true,unconfirmedChallengeCleared:true}));
  const pages=originalUrl?[{id:'old-tab',type:'page',url:originalUrl}]:[];
  let creates=0,navigations=0,submits=0,authenticated=false,loseCreate=false,loseNavigate=false,keepBlank=false,failNavigate='',errorPage=false;
  const service=f.service;
  service.wait=async()=>tick();service.pages=async()=>structuredClone(pages);
  service.browserProcessId=async()=>4321;
  service.expiredSessionWithoutCookie=async()=>true;service.otherChallengesClear=async()=>true;
  service.frameScopeClear=async()=>true;service.isSliderWorkerIdle=async()=>true;
  service.retryPageReady=async()=>true;service.probeChallenge=async()=>({observed:true,visible:false});
  service.readCandidate=async()=>authenticated?{token:f.newToken,accountKey:identity(f.oldToken).key}:null;
  service.connectBrowser=async()=>({send:async(method,args)=>{
    if(method!=='Target.createTarget')throw new Error('unexpected browser method');
    creates++;const id=creates===1?'fresh-tab':'fresh-tab-'+creates;
    pages.push({id,type:'page',url:args.url});
    if(loseCreate){loseCreate=false;throw new Error('response lost');}
    return {targetId:id};
  },close(){}});
  service.connectPage=async(_port,page)=>({send:async(method)=>{
    if(method==='Page.getFrameTree')return {frameTree:{frame:{id:'frame',loaderId:errorPage?'error-loader':'loader',
      url:errorPage?'chrome-error://chromewebdata/':pages.find(item=>item.id===page.id)?.url}}};
    if(method!=='Page.navigate'||!page.id.startsWith('fresh-tab'))throw new Error('unexpected navigation');
    navigations++;
    if(failNavigate){
      const mode=failNavigate;failNavigate='';
      if(mode==='error-page'){
        pages.find(item=>item.id===page.id).url='https://account.scm121.com/user/login';errorPage=true;
        return {errorText:'net::ERR_INTERNET_DISCONNECTED',frameId:'frame',loaderId:'error-loader'};
      }
      return {errorText:'net::ERR_INTERNET_DISCONNECTED'};
    }
    errorPage=false;
    if(!keepBlank)pages.find(item=>item.id===page.id).url='https://account.scm121.com/user/login';
    if(loseNavigate){loseNavigate=false;throw new Error('response lost');}
    return {frameId:'frame',loaderId:'loader'};
  },evaluate:async expression=>{
    if(expression==='location.href')return pages.find(item=>item.id===page.id)?.url;
    if(expression.includes('function loginPageState'))return {kind:page.id.startsWith('fresh-tab')&&page.url.startsWith('https://account.scm121.com/user/login')?'form':
      page.url.startsWith('https://account.scm121.com/')?'loading':'other',submitting:false};
    if(expression.includes('function submitLoginForm')){assert.ok(page.id.startsWith('fresh-tab'));submits++;authenticated=true;return 'submitted';}
    throw new Error('unexpected evaluation');
  },close(){}});
  service.closeOwned=async()=>{};
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  const invoke=async(initial=false)=>service.freshLoginPage({port:1234,profileId:windowId,state:await f.store.read(),auth,
    setting:await service.settings(windowId),bit:await service.bitService(),signal:new AbortController().signal,initial});
  return {...f,pages,auth,invoke,countsFresh:()=>({creates,navigations,submits}),
    loseCreate:()=>{loseCreate=true;},loseNavigate:()=>{loseNavigate=true;},keepBlank:()=>{keepBlank=true;},
    failNavigate:(mode='blank')=>{failNavigate=mode;}};
}

async function originalForm(code,windowId=profile,uid='user'){
  const f=await completedGenerationFixture('',windowId,uid),service=f.service;
  const nonce='aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const stale=jwt(uid,Math.floor(Date.now()/1000)+7200);
  let current=stale,requests=0,waits=0,reads=0;
  await f.credentialsStore.update(s=>{
    const {secret,accountKey}=s.autoLogin[windowId];
    s.autoLogin[windowId]={enabled:true,secret,accountKey,submitted:false,pendingLoginVerification:true,
      freshLoginIntentKind:'initial',freshLoginNonce:nonce,freshLoginTarget:'fresh-tab',freshLoginCreateStarted:true,
      freshLoginBrowser:'/devtools/browser/test-browser',freshLoginBrowserPid:4321,
      freshLoginNavigationStarted:true,freshLoginNavigationAck:true,freshLoginFrame:'frame',freshLoginLoader:'loader'};
  });
  f.pages.push({id:'fresh-tab',type:'page',url:loginStartUrl(nonce)});
  for(const key of ['retryPageReady','expiredSessionWithoutCookie','readCandidate','isCandidateCookieCurrent'])delete service[key];
  const token=()=>f.countsFresh().submits?f.newToken:current;
  const cookies=()=>({cookies:[{domain:'gyl.scm121.com',name:'DISTRYBUTION_TOKEN',value:token()}]});
  service.openSession=async()=>({token:token(),env:{gwfp:'test'},account:identity(token()),close(){}});
  service.fetchDirect=async(url,{headers})=>{
    assert.ok(url.endsWith('/queryUserAuthShops'));
    requests++;
    if(headers.Authorization===stale&&code){
      if(code===401||code===403)return new Response('',{status:code});
      if(code==='network')throw new Error('offline');
      return Response.json({success:false,code});
    }
    return Response.json({success:true,data:[]});
  };
  const connect=service.connectPage;
  service.connectBrowser=async()=>({send:async method=>{
    assert.equal(method,'Storage.getCookies');return cookies();
  },close(){}});
  service.connectPage=async(...args)=>{
    const cdp=await connect(...args);
    return {...cdp,send:async(method,...a)=>{
      if(method!=='Network.getCookies')return cdp.send(method,...a);
      if(++reads===f.replaceAt)current=f.newToken;
      return cookies();
    }};
  };
  service.wait=async ms=>{waits+=ms;assert.ok(waits<=30000,'recovery loop');await tick();};
  return Object.assign(f,{stale,requests:()=>requests});
}

async function coldStartWindow(){
  const f=await originalForm(1006);f.pages.length=0;
  let port=0,opens=0;
  f.service.browserInstanceId=async()=>'/devtools/browser/new-browser';
  f.service.browserProcessId=async()=>5678;
  f.service.browserProcessExited=pid=>pid===4321;
  f.service.bitService=async()=>({ports:async()=>port?{[profile]:port}:{},open:async(id,url)=>{
    assert.equal(id,profile);opens++;f.pages.push({id:'fresh-tab-new',type:'page',url});return port=1234;
  }});
  return {...f,opens:()=>opens};
}

test('整机重启，原页未提交，三窗口各自恢复，同一窗口并发只使用本次比特直达页一次',async()=>{
  const cold=await coldStartWindow(),warm=await originalForm(401,'b'.repeat(32),'other'),
    valid=await originalForm(null,'c'.repeat(32),'valid');
  await Promise.all([cold,warm,valid].map(async f=>{
    const results=await Promise.all([f.service.recover(f.auth),f.service.recover(f.auth)]);
    assert.ok(results.every(x=>x.token===(f===valid?f.stale:f.newToken)));
    assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:f===valid?0:1});
    assert.equal(f.service.pending,null);
  }));
  assert.equal(cold.opens(),1);
});

test('重启遇旧进程、无归属/多登录页或窗口变化不填表，原进程退出后不重复开窗',async()=>{
  for(const mode of ['old','missing','duplicate','foreign','port','concurrent']){
    const f=await coldStartWindow(),service=f.service;
    const bit=await service.bitService(),setting=await service.settings(profile);
    const port=await service.openProfileForLogin({bit,profileId:profile,state:await f.store.read(),
      auth:f.auth,setting,signal:new AbortController().signal});
    assert.equal(port,1234);
    if(mode==='old')service.browserProcessExited=()=>false;
    if(mode==='missing')f.pages[0].url='https://account.scm121.com/user/login';
    if(mode==='duplicate')f.pages.push({...f.pages[0],id:'other'});
    if(mode==='foreign')f.pages.push({id:'other',url:loginStartUrl(setting.freshLoginNonce)});
    if(mode==='port')bit.ports=async()=>({[profile]:port,['b'.repeat(32)]:port});
    if(mode==='concurrent'){
      const connect=service.connectPage;
      service.connectPage=async(...args)=>{
        await f.credentialsStore.update(s=>{s.autoLogin[profile].submitted=true;});
        return connect(...args);
      };
    }
    const check=()=>service.freshLoginPage({port,profileId:profile,state:f.store.readCurrent(),auth:f.auth,setting,bit,
      signal:new AbortController().signal,initial:true});
    if(mode==='concurrent')await assert.rejects(check);else assert.equal(await check(),null,mode);
    assert.equal((await service.settings(profile)).freshLoginNonce,setting.freshLoginNonce);
    assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:0});
    if(mode==='old'){
      service.browserProcessExited=pid=>pid===4321;
      assert.equal((await service.recover(f.auth)).token,f.newToken);
      assert.equal(f.countsFresh().submits,1);
    }
    assert.equal(f.opens(),1);
  }
});

test('旧页有提交、拒绝或验证记录，重启有新标签也不能覆盖旧证据',async()=>{
  for(const patch of [{submitted:true},{loginSubmissionVersion:1},{challengeAttempted:true},
    {loginRejected:'password'},{tabId:'old'},{freshLoginNavigationAck:false}]){
    const f=await coldStartWindow(),bitNonce='bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{bitOpenNonce:bitNonce,bitOpenStarted:true},patch));
    f.pages.push({id:'fresh-tab-new',type:'page',url:loginStartUrl(bitNonce)});
    f.service.bitService=async()=>({ports:async()=>({[profile]:1234})});
    const before=await f.service.settings(profile);
    assert.equal(await f.invoke(true),null);
    assert.deepEqual(await f.service.settings(profile),before);
    assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:0});
  }
});

async function staleLoginWindow(){
  const f=await coldStartWindow(),nonce='bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
  await f.credentialsStore.update(s=>{
    const {secret,accountKey,freshLoginNonce,freshLoginBrowser,freshLoginBrowserPid}=s.autoLogin[profile];
    s.autoLogin[profile]={secret,accountKey,enabled:true,pendingLoginVerification:true,submitted:true,
      loginSubmissionVersion:1,tabId:'retired',owned:true,freshOwnedGeneration:true,lastLoginVerified:false,
      freshOwnedFrame:'retired',freshOwnedLoader:'old-loader',freshOwnedNonce:freshLoginNonce,
      freshOwnedBrowser:freshLoginBrowser,freshOwnedBrowserPid:freshLoginBrowserPid,
      bitOpenNonce:nonce,bitOpenStarted:true,bitOpenRejected:false};
  });
  f.pages.push({type:'page',id:'fresh-tab-new',url:loginStartUrl(nonce)});
  f.service.bitService=async()=>({ports:async()=>({[profile]:1234})});
  return f;
}

test('15 号旧进程已退出且新页是本次唯一启动页，三窗并发只恢复失效账号一次',async()=>{
  const lost=await staleLoginWindow(),valid=await originalForm(null,'b'.repeat(32),'other'),
    other=await originalForm(401,'c'.repeat(32),'third');
  await Promise.all([lost,valid,other].map(async f=>{
    const results=await Promise.all([f.service.recover(f.auth),f.service.recover(f.auth)]);
    assert.ok(results.every(x=>x.token===(f===valid?f.stale:f.newToken)));
    assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:f===valid?0:1});
    assert.equal(f.service.pending,null);
  }));
  const saved=await lost.service.settings(profile);
  assert.equal(saved.tabId,'fresh-tab-new');assert.equal(saved.bitOpenNonce,'');
  assert.equal(lost.opens(),0);
});

async function rebind(f){
  const {service}=f;
  return service.resumeLaunchedLogin({port:1234,profileId:profile,state:await f.store.read(),auth:f.auth,
    setting:await service.settings(profile),bit:await service.bitService(),pages:await service.pages(),signal:new AbortController().signal});
}

test('旧进程仍在、其他登录页、验证、迟到登录、端口冲突及结果不明均不接管',async()=>{
  for(const mode of ['running','different','second','same','port','verified','risk','busy','late','unknown','denied','challenge','page-change']){
    const f=await staleLoginWindow(),s=f.service;
    if(mode==='running')s.browserProcessExited=()=>false;
    if(mode==='different')f.pages[0].url='https://account.scm121.com/user/login';
    if(mode==='second')f.pages.push({...f.pages[0],id:'user'});
    if(mode==='same')s.browserInstanceId=async()=>'/devtools/browser/test-browser';
    if(mode==='port')s.bitService=async()=>({ports:async()=>({[profile]:1234,['c'.repeat(32)]:1234})});
    if(mode==='verified')s.expiredSessionWithoutCookie=async()=>false;
    if(mode==='risk')s.probeChallenge=async()=>({observed:true,visible:true});
    if(mode==='busy')s.isSliderWorkerIdle=async()=>false;
    if(mode==='late')f.replaceAt=1;
    if(mode==='unknown')await f.credentialsStore.update(v=>delete v.autoLogin[profile].loginSubmissionVersion);
    if(mode==='denied')await f.credentialsStore.update(v=>v.autoLogin[profile].loginRejected='password');
    if(mode==='challenge')await f.credentialsStore.update(v=>v.autoLogin[profile].challengeAttempted=true);
    if(mode==='page-change')s.retryPageReady=async()=>{f.pages[0].url='https://account.scm121.com/other';return true;};
    const before=await s.settings(profile);
    assert.equal(await rebind(f),null,mode);
    assert.deepEqual(await s.settings(profile),before);
    assert.equal(f.countsFresh().submits,0);
  }
});

test('旧标签恢复先保存再操作，掉盘、并发换账号都不能提交',async()=>{
  for(const failure of ['disk','account']){
    const f=await staleLoginWindow(),s=f.service;
    s.expiredSessionWithoutCookie=async()=>true;
    s.retryPageReady=async()=>{
      if(failure==='disk')f.credentialsStore.update=async()=>{throw new Error('disk');};
      else await f.credentialsStore.update(v=>v.autoLogin[profile].accountKey='changed');
      return true;
    };
    await assert.rejects(rebind(f));
    assert.equal((await s.settings(profile)).tabId,'retired');
    assert.equal(f.countsFresh().submits,0);
  }
});

test('旧页接回后登录回包丢失，软件和比特再启动不重复提交，迟到会话优先',async()=>{
  const f=await staleLoginWindow(),s=f.service,connect=s.connectPage;
  s.connectPage=async(...args)=>{
    const cdp=await connect(...args);
    return {...cdp,evaluate:async expr=>{
      const result=await cdp.evaluate(expr);
      if(result==='submitted')throw new Error('lost response');
      return result;
    }};
  };
  await assert.rejects(s.recover(f.auth),/lost response/);
  assert.equal(f.countsFresh().submits,1);
  const reopened=await staleLoginWindow(),next='dddddddd-1111-4111-8111-dddddddddddd';
  const saved=await s.settings(profile);
  assert.ok(saved.closedTabRetryV1&&saved.submitted);
  await reopened.credentialsStore.update(v=>v.autoLogin[profile]={...saved,bitOpenNonce:next,bitOpenStarted:true});
  reopened.pages[0]={type:'page',id:'fresh-tab-next',url:loginStartUrl(next)};
  reopened.service.browserProcessExited=()=>true;
  reopened.service.browserInstanceId=async()=>'/devtools/browser/third';
  reopened.service.browserProcessId=async()=>7890;
  assert.equal(await rebind(reopened),null);
  reopened.service.readCandidate=async()=>({token:reopened.newToken,accountKey:reopened.auth.accountKey});
  assert.equal((await reopened.service.recover(reopened.auth)).token,reopened.newToken);
  assert.equal(reopened.countsFresh().submits,0);
});

test('接回前重启时保留未提交状态，已用过补试的旧记录只查证',async()=>{
  const f=await staleLoginWindow();
  await f.credentialsStore.update(v=>{v.autoLogin[profile].submitted=false;});
  await f.service.recover(f.auth);
  assert.equal(f.countsFresh().submits,1);
  assert.equal((await f.service.settings(profile)).closedTabRetryV1,false);
  const blocked=await staleLoginWindow();
  await blocked.credentialsStore.update(v=>{v.autoLogin[profile].closedTabRetryV1=true;});
  await assert.rejects(blocked.service.recover(blocked.auth),{loginTimeout:'idle'});
  assert.equal(blocked.service.pending,null);
  assert.equal(blocked.countsFresh().submits,0);
});

test('三窗口并发，平台已拒绝的同账号浏览器会话不挡原页首次登录，其他窗口独立',async()=>{
  const windows=await Promise.all([originalForm(1006),originalForm(null,'b'.repeat(32)),originalForm(401,'c'.repeat(32),'other')]);
  await Promise.all(windows.map(async f=>{
    const [first,second]=await Promise.all([f.service.recover(f.auth),f.service.recover(f.auth)]);
    assert.equal(first.token,second.token);
    assert.equal(first.token,f===windows[1]?f.stale:f.newToken);
    assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:f===windows[1]?0:1});
    assert.equal(f.requests(),f===windows[1]?1:2);
    assert.equal(f.service.pending,null);
  }));
});

test('重启后仅有原登录页，已存会话和同账号浏览器会话都提前被拒，实际巡检能自动继续',async()=>{
  for(const same of [false,true]){
    const f=await originalForm(1006),token=same?f.stale:jwt('user',Math.floor(Date.now()/1000)+5400);
    const auth={token,accountKey:identity(token).key,gwfp:'test'};
    await f.store.update(s=>{s.vendor.secret=f.store.encrypt(JSON.stringify(auth));});
    f.service.openSession=async()=>{throw new Error('未找到聚水潭登录状态');};
    let work;
    const observer=new SessionObserver({store:f.store,vendorAuth:async()=>auth,windows:{register(){},remove(){},observe(){}},
      hasPendingVerification:()=>true,
      readShops:async()=>{throw Object.assign(new Error('expired'),{code:'1006'});},
      onExpired:(value,binding)=>{work=f.service.recover(value,binding,{platformExpired:true});return work;}});
    try{
      await observer.check();
      assert.ok(work);
      assert.equal((await work).token,f.newToken);
      assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:1});
      assert.equal(f.requests(),2);
      assert.equal(JSON.parse(f.store.decrypt(f.store.readCurrent().vendor.secret)).token,f.newToken);
    }finally{observer.close();}
  }
});

test('权限不明或断网时只复查，读回有效会话不提交',async()=>{
  for(const code of [403,'network']){
    const f=await originalForm(code),wait=f.service.wait;
    f.service.wait=async ms=>{
      if(ms===15000){
        assert.equal(f.countsFresh().submits,0);
        f.service.fetchDirect=async()=>Response.json({success:true,data:[]});
      }
      await wait(ms);
    };
    assert.equal((await f.service.recover(f.auth)).token,f.stale);
    assert.equal(f.service.pending,null);
    assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:0});
  }
});

test('原登录页变动时释放活动并按记录复查，不重建或提交',async()=>{
  for(const change of ['id','url']){
    const f=await originalForm(1006);
    f.pages[0][change]=change==='id'?'changed':'https://example.test/other';
    await assert.rejects(f.service.recover(f.auth),{loginTimeout:'page'});
    assert.equal(f.service.pending,null);
    const login=await f.service.settings(profile);
    assert.equal(loginWait(login,Date.now()).kind,'page');
    assert.equal(login.submitted,false);
    f.service.failedUntil=0;
    await assert.rejects(f.service.recover(f.auth),/稍后自动复查/);
    assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:0});
    assert.equal(f.requests(),1);
  }
});

test('预留前或提交前换成已认证同账号会话，复读该会话且不提交',async()=>{
  for(const at of [1,2,3]){
    const f=await originalForm(1006);
    f.replaceAt=at;
    assert.equal((await f.service.recover(f.auth)).token,f.newToken);
    assert.equal(f.countsFresh().submits,0);
  }
});

test('拒绝证据只属于本轮、同端口、原凭据，超时后必须重新核实',async()=>{
  const f=await originalForm(1006),{service,auth,stale}=f;
  let now=Date.now();service.now=()=>now;
  await service.readCandidate(1234,auth);
  assert.ok(service.candidateRejected(1234,auth,stale));
  assert.ok(!service.candidateRejected(1235,auth,stale));
  assert.ok(!service.candidateRejected(1234,{...auth},stale));
  assert.ok(!service.candidateRejected(1234,auth,f.newToken));
  now+=15001;
  assert.ok(!service.candidateRejected(1234,auth,stale));
});

test('上次确认完成后再次到期，自建新页并保留原页面',async()=>{
  for(const originalUrl of ['', 'https://example.test/keep','https://gyl.scm121.com/channel/my/goods',
    'https://account.scm121.com/account/profile']){
    const f=await completedGenerationFixture(originalUrl);
    const result=await f.service.recover(f.auth);
    assert.equal(result.token,f.newToken,originalUrl);
    assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:1},originalUrl);
    if(originalUrl)assert.equal(f.pages.find(page=>page.id==='old-tab')?.url,originalUrl);
    assert.deepEqual((await f.store.read()).selected,{shopIds:['1','2'],freightByShop:{'1':'3'}});
  }
});

test('首次自动登录使用自建页，创建响应丢失后只复用原标记',async()=>{
  for(const lost of [false,true]){
    const f=await completedGenerationFixture();
    await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
      s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
    if(lost){
      f.loseCreate();assert.equal(await f.invoke(true),null);
      const pending=await f.service.settings(profile);assert.equal(pending.freshLoginIntentKind,'initial');
    }
    const result=await f.service.recover(f.auth);
    assert.equal(result.token,f.newToken);assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:1});
  }
});

test('首次登录页已完成可信导航但程序重启，仍只接管已登记目标',async()=>{
  const f=await completedGenerationFixture();
  await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
    s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
  f.keepBlank();assert.equal(await f.invoke(true),null);
  assert.equal((await f.service.settings(profile)).freshLoginNavigationAck,true);
  f.pages.find(item=>item.id==='fresh-tab').url='https://account.scm121.com/user/login';
  const result=await f.service.recover(f.auth);assert.equal(result.token,f.newToken);
  assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:1});
});

test('首次登录意图或自建页尚未完成时重存同账号凭据，不丢归属',async()=>{
  for(const mode of ['response-lost','page-registered']){
    const f=await completedGenerationFixture();
    await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
      s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
    if(mode==='response-lost'){f.loseCreate();assert.equal(await f.invoke(true),null);}
    else assert.equal((await f.invoke(true)).tabId,'fresh-tab');
    const before=await f.service.settings(profile);
    await f.service.configure({username:'a',password:'new',agreed:true});
    const after=await f.service.settings(profile);
    assert.equal(after.freshLoginNonce,before.freshLoginNonce,mode);
    assert.equal(after.tabId,before.tabId,mode);assert.equal(after.freshOwnedGeneration,before.freshOwnedGeneration,mode);
    assert.equal((await f.service.recover(f.auth)).token,f.newToken);
    assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:1},mode);
  }
});

test('首次登录创建结果未知时，不能把未决意图转移给另一账号',async()=>{
  const f=await completedGenerationFixture();
  await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
    s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
  f.loseCreate();assert.equal(await f.invoke(true),null);
  const nonce=(await f.service.settings(profile)).freshLoginNonce;
  await f.store.update(s=>{s.vendor.secret=Buffer.from(JSON.stringify({token:jwt('other',100),gwfp:'old'})).toString('base64');});
  await assert.rejects(f.service.configure({username:'b',password:'p',agreed:true}),/尚未确认/);
  assert.equal((await f.service.settings(profile)).freshLoginNonce,nonce);
});

test('自建页明确密码错误后重存同账号，可在原有自建页使用新凭据',async()=>{
  const f=await completedGenerationFixture();
  await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
    s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
  assert.equal((await f.invoke(true)).tabId,'fresh-tab');
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,loginSubmissionVersion:1,loginRejected:'password'}));
  await f.service.configure({username:'a',password:'corrected',agreed:true});
  const setting=await f.service.settings(profile);
  assert.equal(setting.submitted,false);assert.equal(setting.loginRejected,'');
  assert.equal(setting.freshOwnedGeneration,true);assert.equal(setting.tabId,'fresh-tab');
  assert.equal((await f.service.recover(f.auth)).token,f.newToken);
  assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:1});
});

test('密码错误后原自建页已关闭才建新页，转为业务页则保留',async()=>{
  for(const mode of ['closed','business']){
    const f=await completedGenerationFixture();
    await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
      s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
    assert.equal((await f.invoke(true)).tabId,'fresh-tab');
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,loginSubmissionVersion:1,loginRejected:'password'}));
    if(mode==='closed')f.pages.length=0;
    else f.pages.find(item=>item.id==='fresh-tab').url='https://gyl.scm121.com/channel/my/user-business';
    await f.service.configure({username:'a',password:'corrected',agreed:true});
    if(mode==='closed'){
      assert.equal((await f.service.recover(f.auth)).token,f.newToken,mode);
      assert.deepEqual(f.countsFresh(),{creates:2,navigations:2,submits:1},mode);
    }else{
      await assert.rejects(f.service.recover(f.auth),/自建登录页已转为业务页/);
      assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:0},mode);
      assert.equal(f.pages.find(item=>item.id==='fresh-tab')?.url,'https://gyl.scm121.com/channel/my/user-business');
    }
  }
});

test('后台跳转页有焦点或用户修改时不回收',()=>{
  const url='https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index';
  const dom=new JSDOM('<input id="search" value=""><input type="checkbox" id="choice">'+
    '<select id="filter"><option>全部</option><option>其他</option></select>'+
    '<select id="list" size="3"><option>一</option><option>二</option></select>',{url,runScripts:'outside-only'});
  const d=dom.window.document;let visibility='hidden',focused=false;
  Object.defineProperty(d,'visibilityState',{get:()=>visibility});d.hasFocus=()=>focused;
  const clean=()=>dom.window.eval('('+backgroundRedirectIsClean.toString()+')('+JSON.stringify(url)+')');
  assert.equal(clean(),true);focused=true;assert.equal(clean(),false);focused=false;
  d.querySelector('#search').value='user input';assert.equal(clean(),false);d.querySelector('#search').value='';
  d.querySelector('#choice').checked=true;assert.equal(clean(),false);d.querySelector('#choice').checked=false;
  d.querySelector('#filter').selectedIndex=1;assert.equal(clean(),false);d.querySelector('#filter').selectedIndex=0;
  d.querySelector('#list').selectedIndex=1;assert.equal(clean(),false);d.querySelector('#list').selectedIndex=-1;
  visibility='visible';assert.equal(clean(),false);dom.window.close();
});

test('已使用的自建业务页占一个槽，关闭后才允许创建新页',async()=>{
  const f=await completedGenerationFixture('https://gyl.scm121.com/channel/my/user-business');
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{freshOwnedGeneration:true}));
  await assert.rejects(f.invoke(),/自建登录页已转为业务页/);
  assert.equal(f.countsFresh().creates,0);assert.equal(f.pages.length,1);
  f.pages.length=0;assert.equal((await f.invoke()).tabId,'fresh-tab');assert.equal(f.countsFresh().creates,1);
});

test('认证稳定后只回收自建且安全的预设跳转页，保留原有业务页',async()=>{
  const channel='https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index';
  const login='https://account.scm121.com/user/login?redirect='+encodeURIComponent(encodeURIComponent(channel));
  const nonce='aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb',marker='about:blank#siyu-jst-login-'+nonce;
  for(const mode of ['safe','replace','active','dirty','wrong-history','other-browser','other-profile','shared-port',
    'changed-frame','changed-during-check','new-401','challenge','wrong-cookie','legacy']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    const candidate={token:f.newToken,gwfp:'new',accountKey:identity(f.newToken).key};
    await f.store.update(s=>{s.vendor.secret=f.store.encrypt(JSON.stringify(candidate));});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'fresh',owned:true,submitted:true,
      pendingLoginVerification:false,lastLoginVerified:true,freshOwnedGeneration:true,freshOwnedFrame:'frame',
      freshOwnedLoader:'login-loader',freshOwnedBrowser:mode==='legacy'?'':'/devtools/browser/own',freshOwnedBrowserPid:321,
      freshOwnedNonce:nonce}));
    const setting=await f.service.settings(profile),encrypted=(await f.store.read()).vendor.secret;
    const pages=[{id:'fresh',type:'page',url:channel},{id:'user-business',type:'page',url:'https://gyl.scm121.com/user-business'}];
    let closed=0,scopeChecks=0,portChecks=0;const observedEpoch=loginObservationEpoch(profile,candidate.accountKey);
    f.service.pages=async()=>structuredClone(pages);
    f.service.bitService=async()=>({resetCache(){},ports:async()=>{
      portChecks++;
      if(mode==='other-profile'&&portChecks>1)return {[profile]:1235};
      if(mode==='shared-port'&&portChecks>1)return {[profile]:1234,['b'.repeat(32)]:1234};
      return {[profile]:1234};
    }});
    f.service.browserInstanceId=async()=>mode==='other-browser'?'/devtools/browser/other':'/devtools/browser/own';
    f.service.browserProcessId=async()=>321;f.service.challengeScopeClear=async()=>{
      if(++scopeChecks===2&&mode==='changed-during-check')pages[0].url='https://gyl.scm121.com/other-business';
      if(scopeChecks===2&&mode==='new-401')markExpiredLogin(profile,candidate.accountKey,encrypted,candidate.token);
      return mode!=='challenge';
    };
    f.service.isCandidateCookieCurrent=async()=>mode!=='wrong-cookie';
    f.service.connectPage=async()=>({send:async method=>{
      if(method==='Page.getFrameTree')return {frameTree:{frame:{id:mode==='changed-frame'?'another':'frame',url:pages[0].url,loaderId:'redirect'}}};
      if(method==='Page.getNavigationHistory')return {currentIndex:1,entries:[{url:mode==='wrong-history'?'https://example.test/':mode==='replace'?marker:login},{url:channel}]};
      throw Error('unexpected '+method);
    },evaluate:async()=>!['active','dirty'].includes(mode),close(){}});
    f.service.connectBrowser=async()=>({send:async(method,args)=>{
      if(method==='Target.getTargetInfo')return {targetInfo:{targetId:'fresh',url:pages[0].url}};
      if(method==='Target.closeTarget'){assert.equal(args.targetId,'fresh');closed++;return {success:true};}
      throw Error('unexpected '+method);
    },close(){}});
    const result=await f.service.reclaimConfirmedRedirect({port:1234,profileId:profile,setting,auth:candidate,candidate,
      encrypted,observationEpoch:observedEpoch});
    assert.equal(result,['safe','replace'].includes(mode),mode);assert.equal(closed,['safe','replace'].includes(mode)?1:0,mode);
    assert.equal(pages.find(item=>item.id==='user-business').url,'https://gyl.scm121.com/user-business');
    assert.equal((await f.service.settings(profile)).tabId,['safe','replace'].includes(mode)?'':'fresh',mode);
    if(mode==='new-401')clearExpiredLogin(profile,candidate.accountKey,encrypted,loginObservationEpoch(profile,candidate.accountKey),candidate.token);
  }
});

test('确认落盘期间出现新的未知登录观察，不能清除新围栏或宣布恢复',async()=>{
  const id='e'.repeat(32),f=fixture(id,'unknown-race');await f.service.configure({username:'a',password:'b',agreed:true});
  const accountKey=identity(f.oldToken).key,auth={token:f.oldToken,gwfp:'old',accountKey};
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[id],{tabId:'fresh',owned:true,submitted:true,
    pendingLoginVerification:true,pendingLoginGeneration:'original',freshOwnedGeneration:true,freshOwnedFrame:'frame',
    freshOwnedBrowser:'/devtools/browser/own',freshOwnedBrowserPid:321,freshOwnedNonce:'aaaaaaaa-1111-4111-8111-bbbbbbbbbbbb'}));
  const setting=await f.service.settings(id),state=await f.store.read(),epoch=loginObservationEpoch(id,accountKey);
  const entered=deferred(),finish=deferred(),update=f.credentialsStore.update;let writes=0,reclaimResult;
  f.credentialsStore.update=fn=>update(fn).then(async result=>{if(++writes===2){entered.resolve();await finish.promise;}return result;});
  const reclaim=f.service.reclaimConfirmedRedirect.bind(f.service);
  f.service.reclaimConfirmedRedirect=async args=>{reclaimResult=await reclaim(args);return reclaimResult;};
  const work=f.service.acceptCandidate({candidate:{token:f.newToken,gwfp:'new',accountKey},state,auth,profileId:id,
    setting,port:1234,closeLoginPage:false,preserveGeneration:true,confirmClear:async()=>true,
    expectedVerification:{tabId:'fresh',pendingLoginVerification:true,pendingLoginGeneration:'original'},observationEpoch:epoch});
  await entered.promise;markLoginObservationUnknown(id,accountKey);finish.resolve();
  assert.equal(await work,null);const current=await f.store.read();
  assert.equal(isInMemoryLoginPending(id,accountKey,current.vendor.secret,f.newToken),true);
  assert.equal(f.service.status,'登录已恢复，验证待确认');assert.equal(reclaimResult,false);
});

test('自建登录表单保留复用，用户刷新后也不关闭',async()=>{
  for(const changed of [false,true]){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'fresh',owned:true,submitted:true,
      freshOwnedGeneration:true,freshOwnedFrame:'frame',freshOwnedLoader:'original'}));
    const page={id:'fresh',url:'https://account.scm121.com/user/login'};let closes=0;
    f.service.pages=async()=>[page];
    f.service.connectBrowser=async()=>({send:async method=>method==='Target.getTargetInfo'?
      {targetInfo:{targetId:'fresh',url:page.url}}:(closes++,{success:true}),close(){}});
    f.service.connectPage=async()=>({send:async()=>({frameTree:{frame:{id:'frame',
      loaderId:changed?'user-loader':'original',url:page.url}}}),close(){}});
    const setting=await f.service.settings(profile);
    await f.service.closeOwned(1234,profile,setting.secret,setting);
    assert.equal(closes,0);assert.equal((await f.service.settings(profile)).tabId,'fresh');
  }
});

test('首次恢复遇到已有用户登录页，只观察，不填写、不关闭或新开页',async()=>{
  const f=await completedGenerationFixture();
  await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
    s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
  f.pages.push({id:'user-tab',type:'page',url:'https://account.scm121.com/user/login'});
  let waits=0;f.service.wait=async()=>{if(++waits===5)f.service.close();await tick();};
  await assert.rejects(f.service.recover(f.auth),error=>error.code==='STOPPED');
  assert.equal(f.pages[0].url,'https://account.scm121.com/user/login');
  assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:0});
});

test('比特关闭时只启动一次窗口，并使用该次启动生成的自有标记页',async()=>{
  for(const mode of ['initial','verified','lost-response']){
    const f=await completedGenerationFixture();
    if(mode!=='verified')await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
      s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
    let opened=false,opens=0;
    const bit={ports:async()=>opened?{[profile]:1234}:{},resetCache(){},open:async(id,url)=>{
      assert.equal(id,profile);
      const dest=new URL(url);
      assert.equal(dest.origin+dest.pathname,'https://account.scm121.com/user/login');
      assert.equal(decodeURIComponent(dest.searchParams.get('redirect')),'https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index');
      assert.match(dest.hash,/^#siyu-jst-login-[a-f0-9-]{36}$/);
      opens++;opened=true;f.pages.push({id:'fresh-tab',type:'page',url});
      if(mode==='lost-response')throw new Error('response lost');
      return 1234;
    }};
    f.service.bitService=async()=>bit;
    if(mode==='lost-response'){
      await assert.rejects(f.service.recover(f.auth),/比特窗口启动结果待确认/);
      f.service.failedUntil=0;
    }
    const value=await f.service.recover(f.auth);assert.equal(value.token,f.newToken,mode);
    assert.equal(opens,1,mode);assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:1},mode);
  }
});

async function expiredWindowFixture(){
  const f=await completedGenerationFixture();
  const nonce='bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb',other='b'.repeat(32),events=[];
  const ctx={port:1234,other:4321,exited:false,pid:111,instance:'previous',events};
  f.pages.push({id:'old',url:'about:blank#siyu-jst-login-'+nonce});
  await f.credentialsStore.update(s=>{
    const {secret,accountKey}=s.autoLogin[profile];
    s.autoLogin[profile]={enabled:true,secret,accountKey,submitted:false,owned:false,
      bitOpenNonce:nonce,bitOpenStarted:true,freshLoginNonce:'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
      freshLoginIntentKind:'initial',freshLoginTarget:'old-session',freshLoginBrowserPid:88,
      freshLoginCreateStarted:true,freshLoginNavigationStarted:false,freshLoginNavigationAck:false};
    s.autoLogin[other]={tabId:'untouched',submitted:true};
  });
  const bit={
    ports:async()=>({[other]:ctx.other,...(ctx.port?{[profile]:ctx.port}:{})}),
    close:async id=>{
      assert.equal(id,profile);events.push('close');
      assert.ok((await f.service.settings(profile)).bitClosingV1);
      ctx.port=0;ctx.exited=true;
    },
    open:async(id,url)=>{
      events.push('open');assert.equal(id,profile);assert.equal(ctx.port,0);assert.ok(ctx.exited);
      assert.equal(new URL(url).origin+new URL(url).pathname,'https://account.scm121.com/user/login');
      assert.ok(!url.includes(nonce));ctx.port=6565;ctx.pid=222;ctx.instance='new';
      f.pages.splice(0,f.pages.length,{id:'fresh-tab',type:'page',url});
      return ctx.port;
    }
  };
  const service=f.service;
  service.bitService=async()=>bit;service.browserInstanceId=async()=>ctx.instance;
  service.browserProcessId=async()=>ctx.pid;
  service.browserProcessExited=pid=>pid===111&&ctx.exited;
  const act=async()=>service.ensureProfilePort({bit,profileId:profile,state:await f.store.read(),auth:f.auth,
    setting:await service.settings(profile),signal:new AbortController().signal});
  return {...f,ctx,act,bit,other};
}

test('0.3.54 两代标记和空白页升级，旧进程真正退出后才直开一次，另一窗口和店铺原样保留',async()=>{
  const f=await expiredWindowFixture(),before=await f.store.read();
  const close=f.bit.close;f.bit.close=async id=>{
    await close(id);f.ctx.exited=false;
    f.service.wait=async()=>{f.ctx.events.push('wait');f.ctx.exited=true;};
    throw new Error('close response lost');
  };
  assert.equal(await f.act(),6565);
  assert.equal(await f.act(),6565);
  assert.deepEqual(f.ctx.events,['close','wait','open']);
  assert.deepEqual(await f.store.read(),before);
  assert.deepEqual(await f.service.settings(f.other),{tabId:'untouched',submitted:true});
  const after=await f.service.settings(profile);
  assert.equal(after.bitClosingV1,null);assert.equal(after.freshLoginTarget,'');
  assert.equal(after.bitOpenStarted,true);assert.equal(f.service.switchingWindow,false);
  assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:0});
});

test('真实恢复入口先登记本轮任务保护，15 号旧空白页退出后只直开一次，完成后关闭',async()=>{
  const f=await expiredWindowFixture(),before=await f.store.read(),close=f.bit.close;
  f.bit.close=async id=>{
    if(f.ctx.instance==='previous')return close(id);
    assert.equal(id,profile);f.ctx.events.push('closed-after-success');f.ctx.port=0;
  };
  const results=await Promise.all([f.service.recover(f.auth),f.service.recover(f.auth)]);
  assert.ok(results.every(r=>r.token===f.newToken));
  assert.deepEqual(f.ctx.events,['close','open']);
  await confirmFixture(f);
  assert.deepEqual(f.ctx.events,['close','open','closed-after-success']);
  assert.deepEqual(f.countsFresh(),{creates:0,navigations:0,submits:1});
  assert.deepEqual((await f.store.read()).selected,before.selected);
  assert.deepEqual(await f.service.settings(f.other),{tabId:'untouched',submitted:true});
});

test('进程未退出时不重开，重启后只继续确认退出，不二次关窗',async()=>{
  const f=await expiredWindowFixture();
  f.bit.close=async()=>{f.ctx.events.push('close');f.ctx.port=0;};
  await assert.rejects(f.act(),/尚未退出/);
  assert.equal(f.service.switchingWindow,false);
  assert.ok((await f.service.settings(profile)).bitClosingV1);
  assert.deepEqual(f.ctx.events,['close']);
  f.ctx.exited=true;assert.equal(await f.act(),6565);
  assert.deepEqual(f.ctx.events,['close','open']);
});

test('关窗意图过期前仅观察，过期后仅可重查同一进程，替换进程不受影响',async()=>{
  for(const replaced of [true,false]){
    const f=await expiredWindowFixture();let now=100000;f.service.now=()=>now;
    await f.credentialsStore.update(s=>{s.autoLogin[profile].bitClosingV1=JSON.stringify({pid:111,instance:'previous',at:now});});
    await assert.rejects(f.act(),/尚未退出/);assert.deepEqual(f.ctx.events,[]);
    now+=61000;
    if(replaced){
      f.ctx.pid=222;f.ctx.instance='different';
      await assert.rejects(f.act(),/已变化/);assert.deepEqual(f.ctx.events,[]);
    }else{
      assert.equal(await f.act(),6565);assert.deepEqual(f.ctx.events,['close','open']);
    }
  }
});

test('有任务、业务页、验证、端口冲突或设置并发变更时均不关窗，不打开第二个窗口',async()=>{
  for(const cause of ['busy','late-task','late-page','business','verification','shared-port','disabled','disk']){
    const f=await expiredWindowFixture();let reads=0;
    if(cause==='busy')f.service.windowBusy=()=>true;
    if(cause==='business')f.pages.push({id:'work',url:'https://gyl.scm121.com/channel/my/active'});
    if(cause==='shared-port')f.ctx.other=f.ctx.port;
    if(cause==='disk')f.credentialsStore.update=async()=>{throw new Error('write failed');};
    f.service.challengeScopeClear=async()=>{
      if(++reads===2){
        if(cause==='late-task')f.service.windowBusy=()=>true;
        if(cause==='late-page')f.pages.push({id:'new',url:'https://example.test/'});
        if(cause==='disabled')await f.credentialsStore.update(s=>{s.autoLogin[profile].enabled=false;});
      }
      return cause!=='verification';
    };
    await assert.rejects(f.act(),undefined,cause);
    assert.deepEqual(f.ctx.events,[],cause);assert.equal(f.service.switchingWindow,false);
  }
});

test('没有明确失效证据或仍有未决登录时只观察原窗口，保存记录不变',async()=>{
  for(const field of ['submitted','pendingLoginVerification','challengeAttempted','freshLoginNavigationStarted','unknown']){
    const f=await expiredWindowFixture();
    if(field==='unknown')f.service.expiredSessionWithoutCookie=async()=>false;
    else await f.credentialsStore.update(s=>{s.autoLogin[profile][field]=true;});
    const before=await f.service.settings(profile);
    assert.equal(await f.act(),1234);assert.deepEqual(f.ctx.events,[]);
    assert.deepEqual(await f.service.settings(profile),before);
  }
});

test('直开页面兼容 Chromium 独立返回的 URL 片段，不接受其他窗口标记',async()=>{
  const f=await expiredWindowFixture();await f.act();
  const page=f.pages[0],url=new URL(page.url);
  const frame={id:'f',loaderId:'l',url:page.url.split('#')[0],urlFragment:url.hash};
  const cdp={send:async()=>({frameTree:{frame}})};
  const expected={freshOwnedGeneration:true,freshOwnedFrame:'f',freshOwnedLoader:'l'};
  assert.equal(await f.service.freshPageMatchesNavigation(cdp,page,expected),true);
  frame.urlFragment='#another';assert.equal(await f.service.freshPageMatchesNavigation(cdp,page,expected),false);
});

test('比特明确拒绝可有限重试，启动结果未知不得重复打开',async()=>{
  for(const mode of ['rejected','unknown','three-rejections']){
    const f=await completedGenerationFixture();
    await f.credentialsStore.update(s=>{const old=s.autoLogin[profile];
      s.autoLogin[profile]={enabled:true,secret:old.secret,accountKey:old.accountKey,submitted:false};});
    let opened=false,opens=0;
    const bit={ports:async()=>opened?{[profile]:1234}:{},resetCache(){},open:async(_id,url)=>{
      opens++;
      if(mode==='unknown')throw new Error('response lost');
      if(mode==='three-rejections'||opens===1)throw Object.assign(new Error('rejected'),{code:'BIT_OPEN_REJECTED'});
      opened=true;f.pages.push({id:'fresh-tab',type:'page',url});return 1234;
    }};
    f.service.bitService=async()=>bit;
    await assert.rejects(f.service.recover(f.auth),/比特窗口/);f.service.failedUntil=0;
    if(mode==='rejected')assert.equal((await f.service.recover(f.auth)).token,f.newToken);
    else {
      await assert.rejects(f.service.recover(f.auth),/比特窗口/);f.service.failedUntil=0;
      if(mode==='three-rejections')await assert.rejects(f.service.recover(f.auth),/多次拒绝/);
    }
    assert.equal(opens,mode==='rejected'?2:mode==='unknown'?1:3,mode);
  }
});

test('上次已认证但关闭标签回包丢失，下次失效仍能安全开启新代',async()=>{
  const f=await completedGenerationFixture('https://account.scm121.com/user/login');
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{unconfirmedRetryUsed:false,
    unconfirmedSessionVerified:false,unconfirmedChallengeCleared:false}));
  f.service.closeOwned=async()=>{f.pages.length=0;throw new Error('close response lost');};
  const state=await f.store.read(),setting=await f.service.settings(profile);
  await f.service.acceptCandidate({candidate:{token:f.newToken,accountKey:f.auth.accountKey,gwfp:'new'},
    state,auth:f.auth,profileId:profile,setting,port:1234});
  const previous=await f.service.settings(profile);
  assert.equal(previous.lastLoginVerified,true);assert.equal(previous.submitted,true);assert.equal(previous.tabId,'old-tab');
  const value=await f.service.recover({token:f.newToken,accountKey:f.auth.accountKey,gwfp:'new'});
  assert.equal(value.token,f.newToken);assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:1});
});

test('新页创建响应丢失后仅复用原标记，不再次创建',async()=>{
  const f=await completedGenerationFixture();f.loseCreate();
  assert.equal(await f.invoke(),null);assert.equal(f.countsFresh().creates,1);
  const next=await f.invoke();
  assert.equal(next.tabId,'fresh-tab');assert.equal(next.owned,true);
  assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:0});
});

test('创建结果未知且标记不存在或不唯一时，不重复创建',async()=>{
  for(const mode of ['none','multiple']){
    const f=await completedGenerationFixture();f.loseCreate();assert.equal(await f.invoke(),null);
    if(mode==='none')f.pages.length=0;
    else f.pages.push({...f.pages[0],id:'another-tab'});
    for(let i=0;i<3;i++)assert.equal(await f.invoke(),null,mode);
    assert.deepEqual(f.countsFresh(),{creates:1,navigations:0,submits:0},mode);
  }
});

test('导航结果丢失时不接管已变化页面，空白页不重复导航',async()=>{
  for(const mode of ['navigated','blank']){
    const f=await completedGenerationFixture();f.loseNavigate();if(mode==='blank')f.keepBlank();
    assert.equal(await f.invoke(),null);
    const next=await f.invoke();assert.equal(next,null,mode);
    assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:0},mode);
  }
});

test('导航未派发或明确断网，恢复后重用原有标签',async()=>{
  for(const mode of ['not-sent','network','error-page']){
    const f=await completedGenerationFixture();
    if(mode==='not-sent'){
      let checks=0;f.service.isSliderWorkerIdle=async()=>++checks!==5;
    }else f.failNavigate(mode==='error-page'?'error-page':'blank');
    assert.equal(await f.invoke(),null,mode);
    assert.equal((await f.service.settings(profile)).freshLoginNavigationStarted,false,mode);
    assert.equal((await f.invoke()).tabId,'fresh-tab',mode);
    assert.deepEqual(f.countsFresh(),{creates:1,navigations:mode==='not-sent'?1:2,submits:0},mode);
  }
});

test('页面被用户导航或 loader 变化后，不再当作自建登录页',async()=>{
  for(const mode of ['business','changed-loader']){
    const f=await completedGenerationFixture();f.keepBlank();assert.equal(await f.invoke(),null);
    f.pages.find(item=>item.id==='fresh-tab').url=mode==='business'?'https://gyl.scm121.com/channel/my/user-business':
      'https://account.scm121.com/user/login';
    if(mode==='changed-loader'){
      const connect=f.service.connectPage;
      f.service.connectPage=async(...args)=>{const cdp=await connect(...args),send=cdp.send;
        cdp.send=async(method,...params)=>method==='Page.getFrameTree'?{frameTree:{frame:{id:'frame',loaderId:'user-loader',
          url:'https://account.scm121.com/user/login'}}}:send(method,...params);return cdp;};
    }
    assert.equal(await f.invoke(),null,mode);assert.equal(f.countsFresh().submits,0,mode);
    assert.equal((await f.service.settings(profile)).tabId,'old-tab',mode);
  }
});

test('旧浏览器是否退出不明时不重建；确认退出后只复用恢复的标记',async()=>{
  const f=await completedGenerationFixture();f.loseCreate();assert.equal(await f.invoke(),null);
  f.service.browserInstanceId=async()=>'/devtools/browser/new';f.service.browserProcessId=async()=>9876;
  f.service.browserProcessExited=()=>false;
  assert.equal(await f.invoke(),null);assert.equal(f.countsFresh().creates,1);
  f.service.browserProcessExited=()=>true;
  assert.equal((await f.invoke()).tabId,'fresh-tab');
  assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:0});
});

test('并发检查同一窗口只预留一个新页',async()=>{
  const f=await completedGenerationFixture();
  const results=await Promise.allSettled([f.invoke(),f.invoke()]);
  assert.ok(results.some(item=>item.status==='fulfilled'&&item.value?.tabId==='fresh-tab'));
  assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:0});
});

test('未证明失效、其他验证或绑定变化时不创建新页',async()=>{
  for(const mode of ['session','challenge','frame','worker','other-profile','changed-secret','original-login','other-login']){
    const f=await completedGenerationFixture(mode==='original-login'?'https://account.scm121.com/user/login':'');
    if(mode==='session')f.service.expiredSessionWithoutCookie=async()=>false;
    if(mode==='challenge')f.service.otherChallengesClear=async()=>false;
    if(mode==='frame')f.service.frameScopeClear=async()=>false;
    if(mode==='worker')f.service.isSliderWorkerIdle=async()=>false;
    if(mode==='other-login')f.pages.push({id:'user-login',type:'page',url:'https://account.scm121.com/user/login'});
    if(mode==='other-profile')f.service.bitService=async()=>({ports:async()=>({['b'.repeat(32)]:1234})});
    if(mode==='changed-secret')await f.store.update(s=>{s.vendor.secret='other';});
    if(mode==='changed-secret'){
      const old=await f.service.settings(profile),state=await f.store.read();state.vendor.secret='previous';
      assert.equal(await f.service.freshLoginPage({port:1234,profileId:profile,state,auth:f.auth,setting:old,
        bit:await f.service.bitService(),signal:new AbortController().signal}),null,mode);
    }else assert.equal(await f.invoke(),null,mode);
    assert.equal(f.countsFresh().creates,0,mode);
  }
});

test('创建或导航前连接期间设置发生变化，不操作浏览器页面',async()=>{
  for(const phase of ['create','navigate']){
    const f=await completedGenerationFixture();
    if(phase==='create'){
      const connect=f.service.connectBrowser;
      f.service.connectBrowser=async()=>{const browser=await connect();
        await f.credentialsStore.update(s=>{s.autoLogin[profile].enabled=false;});return browser;};
    }else{
      const connect=f.service.connectPage;
      f.service.connectPage=async(...args)=>{const page=await connect(...args);
        await f.credentialsStore.update(s=>{s.autoLogin[profile].enabled=false;});return page;};
    }
    assert.equal(await f.invoke(),null,phase);
    assert.deepEqual(f.countsFresh(),{creates:phase==='create'?0:1,navigations:0,submits:0},phase);
  }
});

test('同账号重存凭据发生在明确未派发阶段时，可继续复用同一创建意图',async()=>{
  for(const phase of ['create','navigate']){
    const f=await completedGenerationFixture();let once=true;
    if(phase==='create'){
      const connect=f.service.connectBrowser;
      f.service.connectBrowser=async()=>{const browser=await connect();if(once){once=false;
        await f.service.configure({username:'a',password:'new-password',agreed:true});}return browser;};
    }else{
      const connect=f.service.connectPage;
      f.service.connectPage=async(...args)=>{const page=await connect(...args);if(once){once=false;
        await f.service.configure({username:'a',password:'new-password',agreed:true});}return page;};
    }
    assert.equal(await f.invoke(),null,phase);
    const pending=await f.service.settings(profile);
    assert.ok(pending.freshLoginNonce,phase);
    assert.equal(phase==='create'?pending.freshLoginCreateStarted:pending.freshLoginNavigationStarted,false,phase);
    assert.equal((await f.invoke()).tabId,'fresh-tab',phase);
    assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:0},phase);
  }
});

test('创建结果丢失后重建恢复实例，仍只使用原标记',async()=>{
  const f=await completedGenerationFixture();f.loseCreate();assert.equal(await f.invoke(),null);
  const service=new LoginRecovery({store:f.store,credentialsStore:f.credentialsStore,bitService:f.service.bitService});
  for(const name of ['wait','pages','expiredSessionWithoutCookie','otherChallengesClear','frameScopeClear',
    'isSliderWorkerIdle','connectBrowser','connectPage','browserInstanceId','browserProcessId'])service[name]=f.service[name];
  const next=await service.freshLoginPage({port:1234,profileId:profile,state:await f.store.read(),auth:f.auth,
    setting:await service.settings(profile),bit:await service.bitService(),signal:new AbortController().signal});
  assert.equal(next.tabId,'fresh-tab');assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:0});
});

test('只有旧会话明确过期或拒绝且浏览器不存在其他有效账号时才新开页',async()=>{
  const future=jwt('user',Math.floor(Date.now()/1000)+3600),other=jwt('other',Math.floor(Date.now()/1000)+3600);
  for(const mode of ['empty','expired','valid','other','unknown','partitioned','read-error','saved-valid','rejected']){
    const f=await completedGenerationFixture();
    const cookie=value=>({name:'DISTRYBUTION_TOKEN',domain:'gyl.scm121.com',value});
    const values=mode==='empty'||mode==='saved-valid'?[]:mode==='expired'?[cookie(f.oldToken)]:
      mode==='valid'||mode==='rejected'?[cookie(future)]:mode==='other'?[cookie(other)]:
      mode==='partitioned'?[{...cookie(f.oldToken),partitionKey:{topLevelSite:'https://example.test'}}]:null;
    f.service.connectBrowser=async()=>({send:async()=>{if(mode==='read-error')throw new Error('offline');return {cookies:values};},close(){}});
    const auth={accountKey:identity(f.oldToken).key,token:mode==='saved-valid'||mode==='rejected'?future:f.oldToken};
    if(mode==='rejected'){
      f.service.openSession=async()=>({token:future,account:identity(future),env:{gwfp:'test'},close(){}});
      f.service.fetchDirect=async()=>Response.json({success:false,code:1006});
      await LoginRecovery.prototype.readCandidate.call(f.service,1234,auth);
    }
    assert.equal(await LoginRecovery.prototype.expiredSessionWithoutCookie.call(f.service,1234,auth),
      ['empty','expired','rejected'].includes(mode),mode);
  }
});

test('登录前检查店铺接口路径的 Cookie，无法确认时不提交',async()=>{
  const f=fixture(),auth={accountKey:identity(f.oldToken).key},expectedUrl='https://gyl.scm121.com/api/company/shop/queryUserAuthShops';
  let requested='';
  const cdp={send:async(_method,args)=>{requested=args.urls[0];return {cookies:[{name:'DISTRYBUTION_TOKEN',value:f.newToken}]};}};
  assert.equal((await f.service.loginCookie(cdp,auth)).state,'present');assert.equal(requested,expectedUrl);
  cdp.send=async()=>({cookies:[{name:'DISTRYBUTION_TOKEN',value:f.newToken,partitionKey:{topLevelSite:'https://example.test'}}]});
  assert.equal((await f.service.loginCookie(cdp,auth)).state,'unknown');
  cdp.send=async()=>{throw new Error('disconnected');};
  assert.equal((await f.service.loginCookie(cdp,auth)).state,'unknown');
});

test('平台提前返回 401 时，同绑定的实际观察可触发新一代登录',async()=>{
  for(const mode of ['401','1006','403','network','stale']){
    const f=await completedGenerationFixture(),future=jwt('user',Math.floor(Date.now()/1000)+7200);
    const saved=Buffer.from(JSON.stringify({token:future,gwfp:'old'})).toString('base64');
    await f.store.update(s=>{s.vendor.secret=saved;});
    const auth={accountKey:identity(future).key,token:future,gwfp:'old'};
    const connect=f.service.connectBrowser;
    f.service.connectBrowser=async()=>{
      const browser=await connect(),send=browser.send;
      browser.send=async(method,...args)=>method==='Storage.getCookies'?{cookies:[]}:send(method,...args);
      return browser;
    };
    f.service.expiredSessionWithoutCookie=LoginRecovery.prototype.expiredSessionWithoutCookie.bind(f.service);
    let work;const windows={register(){},remove(){},observe(){}};
    const observer=new SessionObserver({store:f.store,vendorAuth:async()=>auth,windows,
      readShops:async()=>{
        if(mode==='stale')await f.store.update(s=>{s.vendor.secret=Buffer.from(JSON.stringify({token:f.newToken,gwfp:'new'})).toString('base64');});
        throw Object.assign(new Error('simulated'),{code:mode==='network'?'ECONNRESET':mode==='stale'?'401':mode});
      },onExpired:(value,binding)=>{work=f.service.recover(value,binding,{platformExpired:true});return work;}});
    await observer.check();
    if(work){const result=await work;assert.equal(result.token,f.newToken,mode);}
    assert.equal(f.countsFresh().creates,['401','1006'].includes(mode)?1:0,mode);
    assert.equal(f.countsFresh().submits,['401','1006'].includes(mode)?1:0,mode);
    observer.close();
  }
});

test('同一 Token 重加密后保留真实失效证据，不把新 Token 当成失效',async()=>{
  const f=fixture(),future=f.newToken,auth={token:future,accountKey:identity(future).key,gwfp:'g'};
  f.service.expiredEvidence={profileId:profile,secret:'old-encryption',token:future,until:Date.now()+120000};
  f.service.connectBrowser=async()=>({send:async()=>({cookies:[]}),close(){}});
  assert.equal(await f.service.expiredSessionWithoutCookie(1234,auth,profile,'new-encryption'),true);
  const replacement=jwt('user',Math.floor(Date.now()/1000)+7200);
  assert.equal(await f.service.expiredSessionWithoutCookie(1234,{...auth,token:replacement},profile,'new-encryption'),false);
  assert.equal(await f.service.expiredSessionWithoutCookie(1234,auth,'b'.repeat(32),'new-encryption'),false);
});

test('新登录提交预约后发现验证，明确未发送时可安全复用原页面',async()=>{
  const f=await completedGenerationFixture();assert.equal((await f.invoke()).tabId,'fresh-tab');
  let checks=0;f.service.retryPageReady=async()=>++checks!==2;
  const value=await f.service.recover(f.auth);
  assert.equal(value.token,f.newToken);assert.ok(checks>=5);
  assert.deepEqual(f.countsFresh(),{creates:1,navigations:1,submits:1});
});

test('新登录页意图存在时，读到会话也要先确认其他验证结束',async()=>{
  const f=await completedGenerationFixture();
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{freshLoginNonce:'a'.repeat(8)+'-1111-4111-8111-'+'b'.repeat(12),
    freshLoginBrowser:'/devtools/browser/test-browser',freshLoginBrowserPid:4321}));
  f.service.readCandidate=async()=>({token:f.newToken,accountKey:identity(f.oldToken).key});
  f.service.pages=async()=>[{id:'another',url:'https://account.scm121.com/user/login'}];
  const value=await f.service.recover(f.auth);assert.equal(value.token,f.newToken);
  assert.equal((await f.service.settings(profile)).unconfirmedChallengeCleared,false);
  assert.equal(f.service.status,'登录已恢复，验证待确认');assert.equal(f.countsFresh().submits,0);
});

test('新登录提交前检查其他页面的验证码子框架和独立页面',async()=>{
  for(const mode of ['frame','top-level']){
    const f=fixture(),page={id:'target',url:'https://account.scm121.com/user/login'},
      other={id:'other',url:'https://gyl.scm121.com/channel/goods'},auth={accountKey:identity(f.oldToken).key};
    f.service.pages=async()=>[page,other,...(mode==='top-level'?[{id:'captcha',
      url:'https://cn-hangzhou-verify.captcha.aliyun.com/challenge'}]:[])];
    f.service.probeChallenge=async()=>({observed:true,visible:false});
    f.service.loginCookie=async()=>({state:'absent'});f.service.otherChallengesClear=async()=>true;
    f.service.connectPage=async(_port,p)=>({send:async()=>({frameTree:{frame:{url:p.url},
      childFrames:mode==='frame'&&p.id==='other'?[{frame:{url:'https://cn-hangzhou-verify.captcha.aliyun.com/challenge'}}]:[]}}),close(){}});
    assert.equal(await f.service.retryPageReady(1234,page,{},auth,{strictFrames:true}),false,mode);
  }
});

test('旧登录已提交但未记录原标签时，不推测其他标签属于该登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:false,tabId:''}));
  let waits=0,connects=0,opens=0;
  f.service.pages=async()=>[{id:'other-tab',url:'https://account.scm121.com/login'}];
  f.service.readCandidate=async()=>null;
  f.service.connectPage=async()=>{connects++;throw new Error('不应接管其他标签');};
  f.service.createPage=async()=>{opens++;return 'new-tab';};
  f.service.wait=async()=>{if(++waits>14)f.service.close();await tick();};
  await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),error=>error.code==='STOPPED');
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.tabId,'');assert.equal(saved.submitted,true);assert.equal(connects,0);assert.equal(opens,0);
});

test('原登录标签导航到其他网站后，只确认会话且不操作或关闭该标签',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let checks=0,connects=0,opens=0;
  f.service.pages=async()=>[{id:'tab',url:'https://example.org/'}];
  f.service.readCandidate=async()=>++checks>=3?{token:f.newToken,accountKey:identity(f.oldToken).key}:null;
  f.service.connectPage=async()=>{connects++;throw new Error('不应操作其他网站');};
  f.service.createPage=async()=>{opens++;return 'new-tab';};
  f.service.wait=async()=>tick();
  const value=await f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key});
  assert.equal(value.token,f.newToken);assert.equal(connects,0);assert.equal(opens,0);
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.owned,true);assert.equal(saved.tabId,'tab');assert.equal(saved.pendingLoginVerification,true);
});

test('旧版来源不明的登录页和业务页均不关闭',async()=>{
  for(const scenario of ['business','changed','login','unreadable']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
    const setting=(await f.credentialsStore.read()).autoLogin[profile];let closed=0,connected=0;
    const business='https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index';
    const login='https://account.scm121.com/user/login';
    f.service.pages=async()=>[{id:'tab',url:scenario==='business'?business:login}];
    f.service.connectBrowser=async()=>{connected++;return {send:async method=>{
      if(method==='Target.getTargetInfo'){
        if(scenario==='unreadable')throw new Error('目标无法读取');
        return {targetInfo:{targetId:'tab',url:scenario==='changed'?business:login}};
      }
      if(method==='Target.closeTarget'){closed++;return {success:true};}
      throw new Error('unexpected CDP method');
    },close(){}};};
    await f.service.closeOwned(1234,profile,setting.secret,setting);
    assert.equal(closed,0);assert.equal(connected,0);
    const saved=(await f.credentialsStore.read()).autoLogin[profile];
    assert.equal(saved.owned,false);assert.equal(saved.tabId,'');
  }
});

test('其他标签出现验证时不刷新或重复提交登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,waits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.pages=async()=>[{id:'tab',type:'page',url:'https://account.scm121.com/login'},
    {id:'other',type:'page',url:'https://account.scm121.com/login'}];
  f.service.connectPage=async(_port,page)=>({evaluate:async()=>({kind:'form'}),send:async method=>{
    if(method==='Page.reload')reloads++;},close(){},page:page.id});
  f.service.probeChallenge=async cdp=>({observed:true,visible:cdp.page==='other',key:''});
  f.service.wait=async()=>{clock+=10000;if(++waits>20)throw new Error('结束模拟');await tick();};
  await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),/等待聚水潭登录失败/);
  assert.equal(reloads,0);assert.equal(f.counts().submits,0);
});

test('准备重试时账号变化或重试标记无法持久保存，不操作登录页',async()=>{
  for(const failure of ['binding','disk']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
    let clock=1000,reloads=0,checks=0;
    f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
    f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
    f.service.wait=async()=>{clock+=10000;await tick();};
    f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
    f.service.otherChallengesClear=async()=>{
      if(failure==='binding'&&++checks===1)await f.store.update(s=>{s.vendor.secret='changed-binding';});
      return true;
    };
    if(failure==='disk'){
      const remember=f.service.remember.bind(f.service);
      f.service.remember=async(id,secret,change)=>{
        if(change.loginReopened)throw new Error('模拟存储不可用');
        return remember(id,secret,change);
      };
    }
    await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),
      failure==='binding'?/账号设置已变化/:/模拟存储不可用/);
    assert.equal(reloads,0);assert.equal(f.counts().submits,0);
    assert.equal((await f.credentialsStore.read()).autoLogin[profile].submitted,true);
  }
});

test('重试检查期间新页面出现、原页面消失或其他页面不可检查时不继续',async()=>{
  const f=fixture(),page={id:'tab',url:'https://account.scm121.com/login'},
    other={id:'other',url:'https://account.scm121.com/login'},auth={accountKey:identity(f.oldToken).key};
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.loginCookie=async()=>({state:'absent'});
  const cdp={close(){}};
  for(const [first,second] of [[[page],[page,other]],[[page],[]],
    [[page],[{...page,url:'https://gyl.scm121.com/other'}]]]){
    let calls=0;f.service.pages=async()=>++calls===1?first:second;
    assert.equal(await f.service.retryPageReady(1234,page,cdp,auth),false);
  }
  f.service.pages=async()=>[page,other];
  f.service.connectPage=async()=>{throw new Error('页面断连');};
  assert.equal(await f.service.retryPageReady(1234,page,cdp,auth),false);
});

test('预留重试后崩溃及登录响应丢失，重启不会多次提交',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,submits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.wait=async()=>{clock+=10000;await tick();};
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  const remember=f.service.remember.bind(f.service);
  f.service.remember=async(id,secret,change)=>{await remember(id,secret,change);if(change.loginReopened)throw new Error('模拟进程中断');};
  const auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  await assert.rejects(f.service.recover(auth),/模拟进程中断/);
  let setting=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(setting.loginReopened,true);assert.equal(setting.submitted,false);assert.equal(reloads,0);
  const restored=()=>{
    const service=new LoginRecovery({store:f.store,credentialsStore:f.credentialsStore,bitService:f.service.bitService,
      now:()=>clock,wait:async()=>{clock+=10000;await tick();}});
    service.pages=f.service.pages;service.readCandidate=async()=>null;service.loginCookie=async()=>({state:'absent'});
    service.probeChallenge=async()=>({observed:true,visible:false,key:''});
    service.connectPage=async()=>({evaluate:async expr=>{
      if(expr.includes('function loginPageState'))return {kind:'form'};
      if(expr.includes('function submitLoginForm')){submits++;throw new Error('模拟响应丢失');}
      throw new Error('unexpected');
    },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
    return service;
  };
  await assert.rejects(restored().recover(auth),/模拟响应丢失/);
  setting=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(setting.submitted,true);assert.equal(setting.loginReopened,true);assert.equal(submits,1);
  await assert.rejects(restored().recover(auth),/登录未完成/);
  assert.equal(submits,1);assert.equal(reloads,0);
});

test('预留重试后出现新验证，不刷新或再次提交登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,owned:true,tabId:'tab'}));
  let clock=1000,reloads=0,waits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:!!(await f.credentialsStore.read()).autoLogin[profile].loginReopened,key:'new'});
  f.service.wait=async()=>{clock+=10000;if(++waits>15)f.service.close();await tick();};
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),error=>error.code==='STOPPED');
  assert.equal(reloads,0);assert.equal(f.counts().submits,0);
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.loginReopened,true);assert.equal(saved.submitted,true);
});

test('提交前自动登录被停用时不填写或提交',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',owned:true}));
  const remember=f.service.remember.bind(f.service);
  f.service.remember=async(id,secret,change)=>{
    await remember(id,secret,change);
    if(change.submitted===true)await f.credentialsStore.update(s=>{s.autoLogin[profile].enabled=false;});
  };
  await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),error=>error.code==='STOPPED');
  assert.equal(f.counts().submits,0);
});

test('一次登录重试后仍未确认时释放活动占用并保留已提交记录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],
    {submitted:true,owned:true,tabId:'tab',loginReopened:true}));
  let clock=1000,reloads=0,submits=0;const actions=[];
  f.service.activity={begin(){actions.push('begin');return ()=>actions.push('end');}};
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function submitLoginForm'))submits++;
    return {kind:'form'};
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  f.service.wait=async()=>{clock+=10000;await tick();};
  await assert.rejects(f.service.recover({token:f.oldToken,accountKey:identity(f.oldToken).key}),/登录未完成/);
  assert.deepEqual(actions,['begin','end']);assert.equal(reloads,0);assert.equal(submits,0);
  const settings=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(settings.submitted,true);assert.equal(settings.loginReopened,true);
});

test('登录页关闭后不会新开页面或再次提交，直到实际登录生效',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',owned:true}));
  const auth={accountKey:identity(f.oldToken).key};
  const first=f.service.recover(auth);await f.entered.promise;
  f.service.pages=async()=>[];f.gate.resolve();
  await until(()=>f.events.includes('等待聚水潭登录验证'));
  assert.equal(f.counts().submits,1);assert.equal(f.counts().opens,0);
  f.setReady();assert.equal((await first).token,f.newToken);
});

test('重启后接着等待已提交的登录，不重复填写或提交',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',owned:true}));
  const auth={accountKey:identity(f.oldToken).key};
  const first=f.service.recover(auth);await f.entered.promise;
  f.service.close();f.gate.resolve();await assert.rejects(first,error=>error.code==='STOPPED');
  const restored=new LoginRecovery({store:f.store,credentialsStore:f.credentialsStore,
    bitService:f.service.bitService,openSession:f.service.openSession,fetchDirect:f.service.fetchDirect,
    wait:async()=>{f.setReady();await tick();}});
  restored.pages=f.service.pages;restored.connectPage=f.service.connectPage;restored.createPage=f.service.createPage;
  assert.equal((await restored.recover(auth)).token,f.newToken);
  assert.equal(f.counts().submits,1);assert.equal(f.counts().opens,0);
});

test('取消一间店的等待不会取消共享的登录恢复',async()=>{
  const f=fixture(),pending=deferred(),controller=new AbortController();
  const auth=createVendorAuth({store:f.store,recoverLogin:()=>pending.promise});
  const stopped=auth({requireUsable:true,signal:controller.signal});
  const other=auth({requireUsable:true});await tick();controller.abort();
  await assert.rejects(stopped,error=>error.code==='STOPPED');
  pending.resolve({accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'});
  assert.equal((await other).token,f.newToken);
});

test('平台要求安全验证时不当成登录失败，不重新填写，也不关闭页面',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  f.setReady();let reads=0,clock=1;
  f.service.now=()=>clock;
  f.service.wait=async()=>{f.entered.resolve();await f.gate.promise;clock+=5000;await tick();};
  f.service.fetchDirect=async()=>++reads===1?Response.json({success:false,code:10209998}):Response.json({success:true,data:[]});
  const task=f.service.recover({accountKey:identity(f.oldToken).key});await f.entered.promise;
  assert.equal(f.service.status,'聚水潭要求安全验证，等待确认');
  assert.equal(f.counts().submits,0);assert.equal(f.counts().opens,0);
  f.gate.resolve();assert.equal((await task).token,f.newToken);assert.equal(reads,2);
});

test('用户刚点登录且店铺接口返回风控时，立即识别当前滑块',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',submitted:true}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'login-image'});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'login-image'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:
    {waitReason:'聚水潭要求安全验证，等待确认',security:true};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,1);assert.equal(f.counts().submits,0);assert.equal(f.counts().opens,0);
});

test('0.3.56 留下的带登录标记的频道页，在确认完成且浏览器空闲时关闭',async()=>{
  const f=fixture(),nonce='12345678-1234-4567-8901-123456789abc';
  await f.service.configure({username:'a',password:'b',agreed:true});
  let closed=0,busy=true;
  f.service.windowInUse=()=>busy;
  f.service.isSliderWorkerIdle=async()=>true;
  f.service.bitService=async()=>({ports:async()=>closed?{}:{[profile]:1234},close:async id=>{assert.equal(id,profile);closed++;}});
  f.service.pages=async()=>[{id:'tab',type:'page',
    url:'https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index#siyu-jst-login-'+nonce}];
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',owned:true,submitted:true,
    freshOwnedGeneration:true,freshOwnedBrowser:'/devtools/browser/test-browser',freshOwnedNonce:nonce,
    unconfirmedSessionVerified:true,unconfirmedChallengeCleared:false,pendingLoginVerification:true,pendingLoginVerificationAt:Date.now()}));
  await confirmFixture(f);
  assert.equal(closed,0);
  assert.equal(f.service.windowRelease.ticket?.status,'in_use');
  busy=false;await f.service.windowRelease.flush();
  assert.equal(closed,1);assert.equal(f.counts().submits,0);
  assert.equal((await f.service.settings(profile)).owned,false);
});

test('登录恢复成功后关闭比特窗口，浏览器不常开',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',submitted:true}));
  let attempts=0,closes=0;const logged=[];
  f.service.bitService=async()=>({ports:async()=>closes?{}:{[profile]:1234},open:async()=>1234,
    close:async id=>{assert.equal(id,profile);closes++;}});
  f.service.loginEvents={append:event=>logged.push(event)};
  f.service.isSliderWorkerIdle=async()=>true;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:!attempts,key:'login-image'});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'login-image'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:
    {waitReason:'聚水潭要求安全验证，等待确认',security:true};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  // The shop read confirms the session while the prompt may still show;
  // the window closes once the verification is confirmed clear.
  await confirmFixture(f);
  assert.equal(closes,1,JSON.stringify(logged));
  assert.ok(logged.some(event=>event.event==='bit_window_closed'));
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.tabId,'');assert.equal(saved.owned,false);
});

test('租约重置后的停滞态（attempted 未清、outcome 已空）租约到期后重新拖动恢复',async()=>{
  // SY0002 d3471004 实测形状：第一次重置清了 outcome/attempts/rounds 但
  // 没清 challengeAttempted，派生逻辑又把空 outcome 读成 unconfirmed、
  // attempts 读成 2，滑块在登录页无人拖。
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',submitted:true,owned:true,
    freshOwnedGeneration:true,challengeAttempted:true,challengePassed:false,challengeHidden:false,
    challengeOutcome:'',challengeAttempts:0,challengeRounds:0,challengeKey:'',challengeAt:1,
    pendingLoginVerification:true}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'parked-image',renderReady:true});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'parked-image'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:
    {waitReason:'聚水潭要求安全验证，等待确认',security:true};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,1);
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.challengeRounds,1);assert.equal(saved.challengeAttempts,1);
});

test('unconfirmed 后滑块图过期（验证超时）时重分类为 blocked 并刷新重拖恢复',async()=>{
  // SY0002 d3471004 实测：拖动裁决缺失记 unconfirmed，图随后超时；
  // 补偿路径拒绝过期图、retry 只认 blocked/not_attempted，两条路都不触发。
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',submitted:true,owned:true,
    freshOwnedGeneration:true,challengeAttempted:true,challengePassed:false,challengeHidden:false,
    challengeOutcome:'unconfirmed',challengeAttempts:2,challengeRounds:1,challengeKey:'stale-image',challengeAt:1,
    pendingLoginVerification:true}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts===0?'stale-image':'fresh-image',renderReady:true,expired:attempts===0});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'fresh-image'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:
    {waitReason:'聚水潭要求安全验证，等待确认',security:true};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,1);
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.notEqual(saved.unconfirmedRetryUsed,true);
});

test('后台页未渲染的 not_attempted 不烧拖动预算，页面显示后继续拖动恢复',async()=>{
  // SY0002 d3471004 实测：比特窗口在后台，3 次尝试全是「验证页面尚未显示」，
  // 预算烧完后停滞到租约。未派发拖动的尝试应退回预算（有上限）。
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',submitted:true,owned:true,
    freshOwnedGeneration:true,challengeAttempted:true,challengePassed:false,challengeHidden:false,
    challengeOutcome:'blocked',challengeAttempts:2,challengeRounds:1,challengeKey:'img',challengeAt:1,
    pendingLoginVerification:true}));
  let attempts=0,probes=0;
  f.service.wait=async()=>tick();f.service.renderWait=async()=>tick();
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'img',renderReady:true,pageHidden:++probes<=35});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'img'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:
    {waitReason:'聚水潭要求安全验证，等待确认',security:true};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,1);
});

test('同一道已通过的滑块不反复拖动，出现新一道后继续，确认店铺可读才恢复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0,probes=0,reads=0;
  f.service.wait=async()=>tick();
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>{
    probes++;
    return {observed:true,visible:true,key:attempts===0?'first-original':attempts===1&&probes<5?'first-refreshed':attempts===1?'second':'second-refreshed'};
  };
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:attempts===1?'first-refreshed':'second-refreshed'};};
  f.service.readCandidate=async()=>{reads++;return attempts>=2?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;};
  const result=await f.service.recover({accountKey:identity(f.oldToken).key});
  assert.equal(result.token,f.newToken);assert.equal(attempts,2);assert.ok(probes>=4);assert.ok(reads>=2);
  assert.equal(f.counts().submits,0);assert.equal(f.counts().opens,0);
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].challengeRounds,2);
  assert.equal(f.service.status,'登录已恢复，验证待确认');
});

test('店铺接口已响应但登录页出现第二道新验证时，仍先处理第二道',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts===0?'first':attempts===1?'second':'second-refreshed'});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:attempts===1?'first-refreshed':'second-refreshed'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,2);assert.equal(f.service.status,'登录已恢复，验证待确认');
});

test('登录后进入聚水潭页面又要求验证时，继续处理新弹窗',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0,origins=[];
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.pages=async()=>[{id:'tab',type:'page',url:attempts?'https://gyl.scm121.com/channel/my':'https://account.scm121.com/user/login'}];
  f.service.probeChallenge=async(_cdp,{origin})=>({observed:true,visible:true,key:attempts===0?'first':attempts===1?'second':'second-refreshed'});
  f.service.verifyChallenge=async({runAttempt,origin})=>{origins.push(origin);await runAttempt();return {status:'passed',key:attempts===1?'first-refreshed':'second-refreshed'};};
  f.service.readCandidate=async()=>attempts===1?{waitReason:'聚水潭要求安全验证，等待确认',security:true}:
    attempts>=2?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.deepEqual(origins,['https://account.scm121.com','https://gyl.scm121.com']);assert.equal(attempts,2);
});

test('用户已点击登录并出现滑块时，接管当前页面，不再提交表单',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',submitted:true}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:attempts===1?'first':'second'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  // The second image appears before the next successful account check.
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts===0?'first':attempts===1?'second':'second'});
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,2);assert.equal(f.counts().submits,0);assert.equal(f.counts().opens,0);
});

test('店铺查询卡住时仍能发现滑块，不等网络超时再识别',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  const slow=deferred();let reads=0,attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'first'});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'first'};};
  f.service.readCandidate=async()=>++reads===1?slow.promise:{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'};
  const task=f.service.recover({accountKey:identity(f.oldToken).key});
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(attempts,1);
  assert.equal((await task).token,f.newToken);slow.resolve(null);
});

test('已通过的弹窗确实消失后再出现，即使图片相同也按新验证处理',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0,probes=0,hiddenOnce=false;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>{probes++;const hidden=attempts===1&&!hiddenOnce;if(hidden)hiddenOnce=true;
    return {observed:true,visible:!hidden,key:'same-image'};};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'same-image'};};
  f.service.readCandidate=async()=>attempts>=2?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,2);assert.ok(probes>=4);
});

test('未知验证结果不会重复拖动，也不会在弹窗仍存在时关闭页面',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0,visible=true,probes=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>{probes++;return {observed:true,visible,key:visible?'first':''};};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'unconfirmed',key:'first'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  const task=f.service.recover({accountKey:identity(f.oldToken).key});
  await until(()=>probes>=5);assert.equal(attempts,1);assert.equal(f.service.status,'聚水潭登录验证未确认');
  visible=false;assert.equal((await task).token,f.newToken);assert.equal(f.counts().opens,0);
});

test('旧验证组件仍运行或无法确认时，即使等待超时也不再次拖动',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],
    {submitted:true,tabId:'tab',challengeAttempted:true,challengePassed:false,challengeKey:'same',challengeRounds:1}));
  let clock=1000,attempts=0,waits=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=5000;if(++waits>=20)f.service.close();await tick();};
  f.service.isSliderWorkerIdle=async()=>false;
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same'});
  f.service.runSliderAttempt=async()=>{attempts++;return {attempted:true};};
  f.service.verifyChallenge=async({runAttempt,maxAttempts})=>{assert.equal(maxAttempts,1);await runAttempt();return {status:'passed',key:'same'};};
  f.service.readCandidate=async()=>null;
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  await assert.rejects(f.service.recover(auth),error=>error.code==='STOPPED');
  assert.equal(attempts,0);assert.ok(clock>=46000);assert.equal(f.counts().submits,0);assert.equal(f.counts().opens,0);
  assert.deepEqual((await f.store.read()).selected,{shopIds:['1','2'],freightByShop:{'1':'3'}});
});

test('验证结果未确认且回到空闲表单，不因超时刷新或重新提交',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengePassed:false,challengeOutcome:'unconfirmed',challengeAt:1,challengeAttempts:1}));
  let clock=1000,waits=0,reloads=0,submits=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.connectPage=async()=>({evaluate:async expression=>{if(expression.includes('submitLoginForm'))submits++;return {kind:'form'};},
    send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  f.service.wait=async()=>{clock+=10000;if(++waits>=20)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.equal(reloads,0);assert.equal(submits,0);assert.ok(clock>60000);
});

test('旧弹窗未消失，已认证会话仍等待验证确认',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],
    {submitted:true,tabId:'tab',challengeAttempted:true,challengePassed:false,challengeKey:'same',challengeRounds:1}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same'});
  f.service.readCandidate=async()=>({accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'});
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  assert.equal((await f.service.recover(auth)).token,f.newToken);
  assert.equal(attempts,0);assert.equal(f.service.status,'登录已恢复，验证待确认');
  assert.equal((await f.service.settings(profile)).pendingLoginVerification,true);
});

test('第一道结果丢失，但出现新会话和第二道验证时继续验证第二道',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0;
  f.service.wait=async()=>tick();
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts?'second':'first'});
  f.service.runSliderAttempt=async()=>{attempts++;return {attempted:true};};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return attempts===1?
    {status:'unconfirmed',key:'first'}:{status:'passed',key:'second'};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  assert.equal((await f.service.recover(auth)).token,f.newToken);
  assert.equal(attempts,2);assert.equal(f.service.status,'登录已恢复，验证待确认');
});

test('新会话遇到第二道风控时，不把第一道结果丢失当成永久卡住',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0;
  f.service.wait=async()=>tick();
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts?'second':'first'});
  f.service.runSliderAttempt=async()=>{attempts++;return {attempted:true};};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return attempts===1?
    {status:'unconfirmed',key:'first'}:{status:'passed',key:'second'};};
  f.service.readCandidate=async()=>attempts===1?{waitReason:'聚水潭要求安全验证，等待确认',security:true,freshSession:true}:
    attempts>=2?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  assert.equal((await f.service.recover(auth)).token,f.newToken);assert.equal(attempts,2);
});

test('第一道结果丢失后弹窗消失又出现，即使图片相同也能处理第二道',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0,afterFirst=0;
  f.service.wait=async()=>tick();
  f.service.probeChallenge=async()=>({observed:true,visible:!(attempts===1&&afterFirst++===0),key:'same'});
  f.service.runSliderAttempt=async()=>{attempts++;return {attempted:true};};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return attempts===1?
    {status:'unconfirmed',key:'same'}:{status:'passed',key:'same'};};
  f.service.readCandidate=async()=>attempts===1?{waitReason:'聚水潭要求安全验证，等待确认',security:true,freshSession:true}:
    attempts>=2?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  assert.equal((await f.service.recover(auth)).token,f.newToken);assert.equal(attempts,2);
});

test('凭据已出现但未核实，或者验证图片已变化时，不盲目重试或误认完成',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],
    {submitted:true,tabId:'tab',challengeAttempted:true,challengePassed:false,challengeKey:'first',challengeRounds:1}));
  let clock=1000,probes=0,attempts=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=10000;await tick();};
  f.service.loginCookie=async()=>({state:'present'});
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>{probes++;return {observed:true,visible:true,key:'second'};};
  f.service.readCandidate=async()=>({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'});
  const task=f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'});
  await until(()=>probes>=12);assert.equal(attempts,0);assert.notEqual(f.service.status,'登录已恢复');
  f.service.close();await assert.rejects(task,error=>error.code==='STOPPED');
});

test('无法确认的旧会话仍存在时，即使超时也不重复拖动',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],
    {submitted:true,tabId:'tab',challengeAttempted:true,challengePassed:false,challengeKey:'same',challengeRounds:1}));
  let clock=1000,checks=0,attempts=0,waits=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=10000;waits++;await tick();};
  f.service.loginCookie=async()=>{checks++;return {state:'present'};};
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same'});
  f.service.readCandidate=async()=>null;
  const task=f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'});
  await until(()=>waits>=6);assert.equal(checks,0);assert.equal(attempts,0);assert.notEqual(f.service.status,'登录已恢复');
  f.service.close();await assert.rejects(task,error=>error.code==='STOPPED');
});

test('旧验证结果未确认时只预约一次当前图片，店铺认证后才恢复',async()=>{
  for(const nextKey of ['old','current']){
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:2,challengeAt:1,
    challengeOutcome:'unconfirmed',challengeKey:'old'}));
  const gate=deferred();let clock=100000,attempts=0,authenticated=false;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=2000;if(attempts&&!authenticated)await gate.promise;await tick();};
  f.service.isSliderWorkerIdle=async()=>true;f.service.loginCookie=async()=>({state:authenticated?'present':'absent'});
  f.service.otherChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;
  f.service.probeChallenge=async()=>({observed:true,visible:!authenticated,key:authenticated?'':nextKey,renderReady:true});
  f.service.readCandidate=async()=>authenticated?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;assert.equal((await f.credentialsStore.read()).autoLogin[profile].unconfirmedRetryUsed,true);};
  f.service.verifyChallenge=async({runAttempt,refreshBeforeAttempt})=>{
    assert.equal(refreshBeforeAttempt,false);await runAttempt({key:nextKey});return {status:'passed',key:nextKey};
  };
  const task=f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken});
  await until(()=>attempts===1);
  const reserved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(reserved.unconfirmedRetryUsed,true);assert.equal(reserved.challengePassed,false);
  assert.equal(f.counts().submits,0);assert.equal(f.counts().opens,0);
  authenticated=true;gate.resolve();assert.equal((await task).token,f.newToken);assert.equal(attempts,1);
  let accepted=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(accepted.unconfirmedRetryUsed,true);assert.equal(accepted.unconfirmedSessionVerified,true);
  assert.equal(accepted.unconfirmedChallengeCleared,false);assert.equal(accepted.tabId,'tab');
  f.service.wait=async()=>tick();f.service.windowChallengesClear=async()=>true;
  const state=await f.store.read();accepted=await f.service.settings(profile);
  await f.service.clearConfirmedVerification({state,setting:accepted,profileId:profile,
    auth:{accountKey:identity(f.newToken).key,token:f.newToken}});
  accepted=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(accepted.unconfirmedRetryUsed,true);assert.equal(accepted.unconfirmedChallengeCleared,true);
  assert.equal(accepted.tabId,'tab');assert.equal(f.service.status,'登录已恢复');
  }
});

test('已认证但旧验证页面不可观察、失踪或重新出现时保留原代次，不再尝试',async()=>{
  for(const mode of ['unobservable','visible','missing','navigated']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
      challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:3,challengeAt:Date.now(),
      challengeOutcome:'unconfirmed',challengeKey:'old',unconfirmedRetryUsed:true,unconfirmedRetryAt:Date.now()}));
    f.service.probeChallenge=async()=>({observed:mode!=='unobservable',visible:mode==='visible',key:'changed'});
    if(mode==='missing')f.service.pages=async()=>[];
    if(mode==='navigated')f.service.pages=async()=>[{id:'tab',url:'https://elsewhere.example/'}];
    f.service.readCandidate=async()=>({accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'});
    f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
    let attempts=0;f.service.runSliderAttempt=async()=>{attempts++;};
    assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken})).token,f.newToken);
    let saved=await f.service.settings(profile);
    assert.equal(saved.unconfirmedRetryUsed,true);assert.equal(saved.tabId,'tab');
    assert.equal(saved.unconfirmedChallengeCleared,false);assert.equal(f.service.status,'登录已恢复，验证待确认');
    const state=await f.store.read();let scans=0;
    f.service.wait=async()=>tick();f.service.windowChallengesClear=async()=>++scans<3;f.service.frameScopeClear=async()=>true;
    await f.service.clearConfirmedVerification({state,setting:saved,profileId:profile,
      auth:{accountKey:identity(f.newToken).key,token:f.newToken}});
    saved=await f.service.settings(profile);
    assert.equal(saved.unconfirmedRetryUsed,true);
    assert.equal(saved.unconfirmedChallengeCleared,['missing','navigated'].includes(mode));
    assert.equal(attempts,0);
  }
});

test('认证落盘延迟时，验证观察时间仍是实际看见弹窗的时间',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const state=await f.store.read(),setting=await f.service.settings(profile),gate=deferred(),entered=deferred();
  const update=f.store.update;f.store.update=async fn=>{entered.resolve();await gate.promise;return update(fn);};
  let observation;f.service.onStatus=(status,value)=>{if(status==='登录已恢复，验证待确认')observation=value;};
  const actual='2026-12-07T00:00:00.000Z',auth={accountKey:identity(f.oldToken).key,token:f.oldToken};
  const task=f.service.acceptCandidate({candidate:{...auth,token:f.newToken},state,auth,profileId:profile,setting,port:1234,
    closeLoginPage:false,verificationVisible:true,challengeObservedAt:actual,preserveGeneration:true});
  await entered.promise;f.service.now=()=>Date.parse('2026-12-07T00:10:00Z');gate.resolve();await task;
  assert.equal(observation.challengeObserved,true);assert.equal(observation.observedAt,actual);
});

test('旧登录页已关闭时，以稳定页面集合和同账号真实店铺响应解除验证闸门',async()=>{
  for(const reappears of [false,true]){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'old-tab',
      challengeAttempted:true,challengeOutcome:'unconfirmed',challengeKey:'old',challengeAt:Date.now(),
      unconfirmedRetryUsed:true,unconfirmedRetryAt:Date.now(),unconfirmedSessionVerified:true,unconfirmedChallengeCleared:false}));
    let waits=0;f.service.wait=async()=>{waits++;await tick();};
    f.service.pages=async()=>[{id:'goods',url:'https://gyl.scm121.com/channel/goods'},
      ...(reappears&&waits>=2?[{id:'old-tab',url:'https://account.scm121.com/user/login'}]:[])];
    f.service.windowChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;
    f.service.readCandidate=async()=>({accountKey:identity(f.oldToken).key,token:f.newToken});
    const state=await f.store.read(),setting=await f.service.settings(profile);
    await f.service.clearConfirmedVerification({state,setting,profileId:profile,
      auth:{accountKey:identity(f.oldToken).key,token:f.oldToken}});
    const saved=await f.service.settings(profile);
    assert.equal(saved.unconfirmedRetryUsed,true);assert.equal(saved.tabId,'old-tab');
    assert.equal(saved.unconfirmedChallengeCleared,!reappears);
  }
});

test('停用自动登录后手动登录成功，仍可只读确认并解除验证闸门',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{enabled:false,submitted:true,tabId:'tab',
    challengeAttempted:true,challengeOutcome:'unconfirmed',challengeKey:'old',challengeAt:Date.now(),
    unconfirmedRetryUsed:true,unconfirmedRetryAt:Date.now(),unconfirmedSessionVerified:false,unconfirmedChallengeCleared:false}));
  let reads=0,attempts=0;f.service.wait=async()=>tick();
  f.service.windowChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;
  f.service.readCandidate=async()=>{reads++;return {accountKey:identity(f.oldToken).key,token:f.newToken};};
  f.service.runSliderAttempt=async()=>{attempts++;};
  await f.service.checkExpired();await until(()=>reads===1);await f.service.verificationProbe;
  const saved=await f.service.settings(profile);
  assert.equal(saved.enabled,false);assert.equal(saved.unconfirmedRetryUsed,true);
  assert.equal(saved.unconfirmedChallengeCleared,true);assert.equal(attempts,0);
});

test('没有聚水潭标签页时，用浏览器会话和同账号店铺只读响应确认，不创建新标签',async()=>{
  for(const mode of ['valid','other-account','multiple-cookies','shop-fails','host-only-parent','bad-path','expired-cookie','partitioned','missing-jwt-exp']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{enabled:false,submitted:true,tabId:'old-tab',
      challengeAttempted:true,challengeOutcome:'unconfirmed',challengeKey:'old',challengeAt:Date.now(),
      unconfirmedRetryUsed:true,unconfirmedRetryAt:Date.now(),unconfirmedSessionVerified:false,unconfirmedChallengeCleared:false}));
    const other=jwt('other',Math.floor(Date.now()/1000)+3600);
    const cookie=value=>({name:'DISTRYBUTION_TOKEN',value,domain:mode==='host-only-parent'?'scm121.com':'gyl.scm121.com',
      path:mode==='bad-path'?'/api/company/shop/query':'/',expires:mode==='expired-cookie'?1:-1,
      ...(mode==='partitioned'?{partitionKey:{topLevelSite:'https://example.test'}}:{})});
    let shops=0,closed=0;f.service.pages=async()=>[];f.service.wait=async()=>tick();
    f.service.isCandidateCookieCurrent=LoginRecovery.prototype.isCandidateCookieCurrent.bind(f.service);
    f.service.connectBrowser=async()=>({send:async method=>{assert.equal(method,'Storage.getCookies');
      return {cookies:mode==='multiple-cookies'?[cookie(f.newToken),cookie(other)]:
        [cookie(mode==='other-account'?other:mode==='missing-jwt-exp'?jwt('user',undefined):f.newToken)]};},
      close:()=>{closed++;}});
    f.service.fetchDirect=async()=>{shops++;return mode==='shop-fails'?new Response('',{status:401}):Response.json({success:true,data:[]});};
    const state=await f.store.read(),setting=await f.service.settings(profile);
    await f.service.clearConfirmedVerification({state,setting,profileId:profile,
      auth:{accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'}});
    const saved=await f.service.settings(profile);
    assert.equal(saved.unconfirmedChallengeCleared,mode==='valid',mode);
    assert.equal(saved.enabled,false);assert.equal(f.counts().opens,0);assert.equal(closed,mode==='valid'?3:1);
    assert.equal(shops,mode==='valid'||mode==='shop-fails'?1:0,mode);
  }
});

test('解除验证闸门前新页面出现或比特端口被其他窗口复用时保留原记录',async()=>{
  for(const mode of ['new-page','port-reused','browser-replaced']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{enabled:true,submitted:true,tabId:'old-tab',
      challengeAttempted:true,challengeOutcome:'unconfirmed',challengeKey:'old',challengeAt:Date.now(),
      unconfirmedRetryUsed:true,unconfirmedRetryAt:Date.now(),unconfirmedSessionVerified:true,unconfirmedChallengeCleared:false}));
    const state=await f.store.read(),setting=await f.service.settings(profile);let changed=false,portReads=0,browserReads=0;
    f.service.pages=async()=>[{id:'goods',url:'https://gyl.scm121.com/channel/goods'},
      ...(mode==='new-page'&&changed?[{id:'new',url:'https://account.scm121.com/user/login'}]:[])];
    f.service.bitService=async()=>({ports:async()=>{portReads++;return mode==='port-reused'&&portReads>1?
      {['b'.repeat(32)]:1234}:{[profile]:1234};}});
    f.service.browserInstanceId=async()=>mode==='browser-replaced'&&++browserReads>1?'/devtools/browser/new':'/devtools/browser/old';
    f.service.wait=async()=>tick();f.service.windowChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;
    f.service.readCandidate=async()=>({accountKey:identity(f.oldToken).key,token:f.newToken});
    const originalSettings=f.service.settings.bind(f.service);
    f.service.settings=async id=>{const result=await originalSettings(id);changed=true;return result;};
    await f.service.clearConfirmedVerification({state,setting,profileId:profile,
      auth:{accountKey:identity(f.oldToken).key,token:f.oldToken}});
    const saved=await originalSettings(profile);
    assert.equal(saved.unconfirmedChallengeCleared,false,mode);assert.equal(saved.unconfirmedRetryUsed,true,mode);
  }
});

test('店铺认证后 Cookie 换号、换 Token 或消失，不清除验证闸门',async()=>{
  for(const when of [2,3])for(const change of ['other-account','new-token','missing']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{enabled:false,submitted:true,tabId:'old-tab',
      challengeAttempted:true,challengeOutcome:'unconfirmed',challengeKey:'old',challengeAt:Date.now(),
      unconfirmedRetryUsed:true,unconfirmedRetryAt:Date.now(),unconfirmedSessionVerified:false,unconfirmedChallengeCleared:false}));
    const expiry=Math.floor(Date.now()/1000)+7200,newSame=jwt('user',expiry),other=jwt('other',expiry);
    const cookie=value=>({name:'DISTRYBUTION_TOKEN',value,domain:'gyl.scm121.com',path:'/',expires:-1});
    let cookieReads=0;f.service.pages=async()=>[];f.service.wait=async()=>tick();
    f.service.isCandidateCookieCurrent=LoginRecovery.prototype.isCandidateCookieCurrent.bind(f.service);
    f.service.connectBrowser=async()=>({send:async()=>{cookieReads++;const changed=cookieReads>=when;
      return {cookies:changed&&change==='missing'?[]:[cookie(changed?(change==='other-account'?other:newSame):f.newToken)]};},close(){}});
    f.service.fetchDirect=async()=>Response.json({success:true,data:[]});
    const state=await f.store.read(),setting=await f.service.settings(profile);
    await f.service.clearConfirmedVerification({state,setting,profileId:profile,
      auth:{accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'}});
    const saved=await f.service.settings(profile);
    assert.equal(saved.unconfirmedChallengeCleared,false,`${when}/${change}`);
    assert.equal(saved.unconfirmedRetryUsed,true,`${when}/${change}`);
  }
});

test('旧验证补偿结果不明时，失败回执或重启均不再次拖动',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:2,challengeAt:1,
    challengeOutcome:'unconfirmed',challengeKey:'old'}));
  let clock=100000,attempts=0,waits=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=2000;if(++waits>=20)f.service.close();await tick();};
  f.service.isSliderWorkerIdle=async()=>true;f.service.loginCookie=async()=>({state:'absent'});
  f.service.otherChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;f.service.readCandidate=async()=>null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'current',renderReady:true});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt({key:'current'});return {status:'blocked',key:'current'};};
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken};
  await assert.rejects(f.service.recover(auth),error=>error.code==='STOPPED');
  let saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(attempts,1);assert.equal(saved.challengeOutcome,'unconfirmed');assert.equal(saved.unconfirmedRetryUsed,true);
  f.service.closed=false;waits=0;
  await assert.rejects(f.service.recover(auth),error=>error.code==='STOPPED');
  saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(attempts,1);assert.equal(saved.unconfirmedRetryUsed,true);
});

test('50 家店等待同一登录补偿时只验证一次，另一比特窗口可独立恢复',async()=>{
  const a=fixture(),b=fixture('b'.repeat(32),'other');
  await a.service.configure({username:'a',password:'a',agreed:true});
  await b.service.configure({username:'b',password:'b',agreed:true});
  await a.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:2,challengeAt:1,
    challengeOutcome:'unconfirmed',challengeKey:'old'}));
  let clock=100000,attempts=0,authenticated=false;const gate=deferred();
  a.service.now=()=>clock;a.service.wait=async()=>{clock+=2000;if(attempts&&!authenticated)await gate.promise;await tick();};
  a.service.isSliderWorkerIdle=async()=>true;a.service.loginCookie=async()=>({state:authenticated?'present':'absent'});
  a.service.otherChallengesClear=async()=>true;a.service.frameScopeClear=async()=>true;
  a.service.probeChallenge=async()=>({observed:true,visible:!authenticated,key:authenticated?'':'old',renderReady:true});
  a.service.readCandidate=async()=>authenticated?{accountKey:identity(a.oldToken).key,token:a.newToken,gwfp:'new'}:null;
  a.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  a.service.runSliderAttempt=async()=>{attempts++;};
  a.service.verifyChallenge=async({runAttempt})=>{await runAttempt({key:'old'});return {status:'unconfirmed',key:'old'};};
  const authA={accountKey:identity(a.oldToken).key,token:a.oldToken};
  const jobs=Array.from({length:50},()=>a.service.recover(authA));
  await until(()=>attempts===1);
  b.setReady();const other=await b.service.recover({accountKey:identity(b.oldToken).key,token:b.oldToken});
  assert.equal(other.token,b.newToken);assert.equal(attempts,1);
  authenticated=true;gate.resolve();const results=await Promise.all(jobs);
  assert.equal(results.length,50);assert.ok(results.every(item=>item.token===a.newToken));
  assert.equal(attempts,1);assert.equal(a.counts().submits,0);assert.equal(b.counts().submits,0);
});

test('旧验证补偿遇到其他窗口活动、会话不明或目标变化时不触发',async()=>{
  for(const mode of ['worker-busy','other-challenge','other-iframe','cookie-present','cookie-unknown','missing-tab','expired','non-login-page']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
      challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:2,challengeAt:1,
      challengeOutcome:'unconfirmed',challengeKey:'old'}));
    let clock=100000,waits=0,attempts=0,reloads=0;
    f.service.now=()=>clock;f.service.wait=async()=>{clock+=2000;if(++waits>=15)f.service.close();await tick();};
    f.service.isSliderWorkerIdle=async()=>mode!=='worker-busy';
    f.service.loginCookie=async()=>({state:mode==='cookie-present'?'present':mode==='cookie-unknown'?'unknown':'absent'});
    f.service.otherChallengesClear=async()=>mode!=='other-challenge';f.service.frameScopeClear=async()=>mode!=='other-iframe';f.service.readCandidate=async()=>null;
    f.service.pages=async()=>mode==='missing-tab'?[]:[{id:'tab',type:'page',url:mode==='non-login-page'?
      'https://gyl.scm121.com/channel/my/goods':'https://account.scm121.com/user/login'}];
    f.service.probeChallenge=async()=>({observed:true,visible:true,key:mode==='same-image'?'old':'current',
      renderReady:true,expired:mode==='expired'});
    f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
    f.service.runSliderAttempt=async()=>{attempts++;};
    // 过期图不再走补偿，而是重分类为 blocked 后经同等严格门控刷新重拖；
    // 其余模式补偿与重分类都不应触发拖动。
    if(mode==='expired'){
      f.service.verifyChallenge=async({runAttempt})=>{await runAttempt({key:'current'});return {status:'passed',key:'current'};};
      f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
      assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken})).token,f.newToken,mode);
      assert.equal(attempts,1,mode);
    }else{
      await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED',mode);
      assert.equal(attempts,0,mode);assert.equal(reloads,0,mode);
    }
    assert.notEqual((await f.credentialsStore.read()).autoLogin[profile].unconfirmedRetryUsed,true,mode);
  }
});

test('补偿前检查相关站点和子页面，不能忽略不可观察的验证',async()=>{
  const f=fixture(),page={id:'tab',url:'https://account.scm121.com/user/login'};
  let frame={frame:{url:page.url},childFrames:[]};
  f.service.connectPage=async()=>({send:async()=>({frameTree:frame}),close(){}});
  assert.equal(await f.service.frameScopeClear(1234,[page]),true);
  frame={frame:{url:page.url},childFrames:[{frame:{url:'https://innerorder.scm121.com/verify'}}]};
  assert.equal(await f.service.frameScopeClear(1234,[page]),false);
  frame={frame:{url:page.url},childFrames:[{frame:{url:'https://other.example/ok'}}]};
  assert.equal(await f.service.frameScopeClear(1234,[page]),true);
  frame={frame:{url:page.url},childFrames:[{frame:{url:'https://cn-hangzhou-verify.captcha.aliyun.com/challenge'}}]};
  assert.equal(await f.service.frameScopeClear(1234,[page]),false);
  assert.equal(await f.service.frameScopeClear(1234,[{id:'captcha',url:'https://cn-hangzhou-verify.captcha.aliyun.com/challenge'}]),false);
  frame={frame:{url:page.url},childFrames:[{frame:{id:'frame',url:'about:blank',securityOrigin:'://'}}]};
  f.service.hiddenOpaqueBlankFrame=async()=>false;assert.equal(await f.service.frameScopeClear(1234,[page]),false);
  f.service.hiddenOpaqueBlankFrame=async()=>true;assert.equal(await f.service.frameScopeClear(1234,[page]),true);
  for(const origin of ['',undefined,null]){
    frame={frame:{url:page.url},childFrames:[{frame:{id:'frame',url:'about:blank',securityOrigin:origin}}]};
    f.service.hiddenOpaqueBlankFrame=async()=>false;assert.equal(await f.service.frameScopeClear(1234,[page]),false);
    f.service.hiddenOpaqueBlankFrame=async()=>true;assert.equal(await f.service.frameScopeClear(1234,[page]),true);
    for(const url of ['about:blank#placeholder','about:blank?query']){
      frame={frame:{url:page.url},childFrames:[{frame:{id:'frame',url,securityOrigin:origin}}]};
      f.service.hiddenOpaqueBlankFrame=async()=>false;assert.equal(await f.service.frameScopeClear(1234,[page]),false);
      f.service.hiddenOpaqueBlankFrame=async()=>true;assert.equal(await f.service.frameScopeClear(1234,[page]),true);
    }
    for(const url of ['about:srcdoc','data:text/html,hello','']){
      frame={frame:{url:page.url},childFrames:[{frame:{id:'frame',url,securityOrigin:origin}}]};
      assert.equal(await f.service.frameScopeClear(1234,[page]),false);
    }
  }
  assert.equal(await f.service.frameScopeClear(1234,[{id:'other',url:'https://gyl.ttdahuo.com/'}]),false);
  f.service.connectPage=async()=>{throw new Error('unavailable');};
  assert.equal(await f.service.frameScopeClear(1234,[page]),false);
});

test('仅能明确观察到不可见时忽略不透明空白子框架',async()=>{
  const f=fixture(),frame={id:'f',url:'about:blank',securityOrigin:'://'};
  for(const mode of ['hidden','visible','unavailable']){
    let released=0;const cdp={send:async method=>{
      if(method==='DOM.getFrameOwner')return {backendNodeId:1};
      if(method==='DOM.resolveNode')return {object:{objectId:'node'}};
      if(method==='Runtime.callFunctionOn'){
        if(mode==='unavailable')throw new Error('unavailable');return {result:{value:mode==='visible'}};
      }
      if(method==='Runtime.releaseObject')released++;
      return {};
    }};
    assert.equal(await f.service.hiddenOpaqueBlankFrame(cdp,frame),mode==='hidden',mode);
    assert.equal(released,1,mode);
  }
  assert.equal(await f.service.hiddenOpaqueBlankFrame({send:async()=>({})},{...frame,url:'https://innerorder.scm121.com/'}),false);
});

test('旧页面消失后重新出现，须重新累计稳定时间才能预约',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:2,challengeAt:1,
    challengeOutcome:'unconfirmed',challengeKey:'old'}));
  let clock=100000,attemptAt=0,waits=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=1000;if(++waits>=30)f.service.close();await tick();};
  f.service.pages=async()=>clock>=102000&&clock<112000?[]:[{id:'tab',url:'https://account.scm121.com/user/login'}];
  f.service.isSliderWorkerIdle=async()=>true;f.service.loginCookie=async()=>({state:'absent'});
  f.service.otherChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;f.service.readCandidate=async()=>null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'old',renderReady:true});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  f.service.runSliderAttempt=async()=>{attemptAt=clock;};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt({key:'old'});return {status:'unconfirmed',key:'old'};};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.ok(attemptAt>=117000,`attempted at ${attemptAt}`);
});

test('最后一次 Cookie 读取期间切换账号，不派发验证组件',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const state=await f.store.read(),setting=await f.service.settings(profile);let checks=0,attempts=0;
  f.service.pages=async()=>[{id:'tab',url:'https://account.scm121.com/user/login'}];
  f.service.otherChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;f.service.isSliderWorkerIdle=async()=>true;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',renderReady:true});
  f.service.loginCookie=async()=>{if(++checks===4)await f.store.update(s=>{s.vendor.secret='changed';});return {state:'absent'};};
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{try{await runAttempt({key:'same',beforeDispatch:async()=>{}});}catch{}
    return {status:'unconfirmed',key:'same'};};
  const result=await f.service.verifyRenderedChallenge({cdp:{send:async()=>{},close(){}},page:{id:'tab'},port:1234,
    origin:'https://account.scm121.com',snapshot:{key:'same'},state,auth:{accountKey:identity(f.oldToken).key},
    profileId:profile,setting,signal:new AbortController().signal,requireAbsent:true,strictFrameScope:true,requireIdleWorker:true});
  assert.equal(result.status,'unconfirmed');assert.equal(checks,4);assert.equal(attempts,0);
});

test('两个调用并发预约同一次未确认验证，只有一个可以获得额度',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengePassed:false,challengeAt:1,challengeOutcome:'unconfirmed',challengeKey:'old'}));
  const setting=await f.service.settings(profile),request={profileId:profile,secret:setting.secret,accountKey:setting.accountKey,
    tabId:'tab',key:'old',at:1};
  assert.deepEqual((await Promise.all([f.service.reserveUnconfirmedRetry(request),f.service.reserveUnconfirmedRetry(request)])).sort(),[false,true]);
});

test('旧验证补偿的持久预约失败时，绝不调用验证组件',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:2,challengeAt:1,
    challengeOutcome:'unconfirmed',challengeKey:'old'}));
  const original=f.credentialsStore.update;
  f.credentialsStore.update=fn=>original(s=>{fn(s);if(s.autoLogin[profile].unconfirmedRetryUsed)throw new Error('reservation failed');});
  let clock=100000,attempts=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=2000;await tick();};
  f.service.isSliderWorkerIdle=async()=>true;f.service.loginCookie=async()=>({state:'absent'});
  f.service.otherChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;f.service.readCandidate=async()=>null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'old',renderReady:true});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),/reservation failed/);
  assert.equal(attempts,0);assert.notEqual((await f.credentialsStore.read()).autoLogin[profile].unconfirmedRetryUsed,true);
});

test('预约后旧验证组件出现时不派发，重启也不重复补偿',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:2,challengeAt:1,
    challengeOutcome:'unconfirmed',challengeKey:'old'}));
  let clock=100000,attempts=0,waits=0,workerChecks=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=2000;if(++waits>=15)f.service.close();await tick();};
  f.service.isSliderWorkerIdle=async()=>++workerChecks===1;f.service.loginCookie=async()=>({state:'absent'});
  f.service.otherChallengesClear=async()=>true;f.service.frameScopeClear=async()=>true;f.service.readCandidate=async()=>null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'current',renderReady:true});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{try{await runAttempt({key:'current'});}catch{}
    return {status:'unconfirmed',key:'current'};};
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken};
  await assert.rejects(f.service.recover(auth),error=>error.code==='STOPPED');
  assert.equal(attempts,0);assert.equal((await f.credentialsStore.read()).autoLogin[profile].unconfirmedRetryUsed,true);
  f.service.closed=false;waits=0;f.service.isSliderWorkerIdle=async()=>true;
  await assert.rejects(f.service.recover(auth),error=>error.code==='STOPPED');assert.equal(attempts,0);
});

test('三次明确失败只刷新当前登录页一次，并核对登录后继续',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let clock=1000,attempts=0,reloads=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=3000;await tick();};
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:reloads===0,key:reloads?'':'one'});
  f.service.runSliderAttempt=async()=>{attempts++;return {attempted:true};};
  f.service.verifyChallenge=async({runAttempt,maxAttempts})=>{assert.equal(maxAttempts,1);await runAttempt();return {status:'blocked',key:'one'};};
  f.service.readCandidate=async()=>reloads?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  assert.equal((await f.service.recover(auth)).token,f.newToken);
  assert.equal(attempts,3);assert.equal(reloads,1);assert.equal(f.counts().opens,0);
});

test('验证超时后只重开同一登录页一次，确认新会话后恢复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],
    {submitted:true,tabId:'tab',challengeAttempted:true,challengePassed:false,challengeKey:'old',
      challengeRounds:1,challengeAttempts:3,challengeOutcome:'blocked',challengeReloaded:true}));
  let clock=1000,reloads=0,submits=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=3000;await tick();};
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>reloads?{observed:true,visible:false,key:''}:
    {observed:true,visible:true,key:'old',expired:true};
  f.service.readCandidate=async()=>submits?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return {kind:'form'};
    if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'})).token,f.newToken);
  assert.equal(reloads,1);assert.equal(submits,1);assert.equal(f.counts().opens,0);
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].loginReopened,true);
});

test('失败后回到空闲登录表单时等待后只重新登录一次',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],
    {submitted:true,tabId:'tab',challengeAttempted:true,challengePassed:false,challengeKey:'old',
      challengeRounds:1,challengeAttempts:3,challengeOutcome:'blocked',challengeReloaded:true}));
  let clock=1000,reloads=0,submits=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=3000;await tick();};
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:false,key:''});
  f.service.readCandidate=async()=>submits?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  f.service.connectPage=async()=>({evaluate:async expr=>{
    if(expr.includes('function loginPageState'))return {kind:'form'};
    if(expr.includes('function submitLoginForm')){submits++;return 'submitted';}
    throw new Error('unexpected expression');
  },send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'})).token,f.newToken);
  assert.equal(reloads,1);assert.equal(submits,1);assert.ok(clock>=11000);
});

test('验证超时但 Cookie 状态无法确认时不刷新或重提登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],
    {submitted:true,tabId:'tab',challengeAttempted:true,challengePassed:false,challengeKey:'old',
      challengeRounds:1,challengeAttempts:3,challengeOutcome:'blocked',challengeReloaded:true}));
  let clock=1000,reloads=0,waits=0;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=6000;waits++;if(waits>12)f.service.close();await tick();};
  f.service.loginCookie=async()=>({state:'unknown'});
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'old',expired:true});
  f.service.readCandidate=async()=>null;
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'}),error=>error.code==='STOPPED');
  assert.equal(reloads,0);assert.equal(f.counts().submits,0);
});

test('组件三次没有执行时说明原因，停止重复尝试，之后登录成功仍自动恢复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let clock=1000,attempts=0,reloads=0,ready=false;
  f.service.now=()=>clock;f.service.wait=async()=>{clock+=3000;await tick();};
  f.service.loginCookie=async()=>({state:'absent'});
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same'});
  f.service.runSliderAttempt=async()=>{attempts++;return {attempted:false};};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'not_attempted',key:'same',reason:'滑块轨道不可用'};};
  f.service.readCandidate=async()=>ready?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')reloads++;},close(){}});
  const task=f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'});
  await until(()=>attempts===3);for(let i=0;i<15;i++)await tick();
  assert.equal(attempts,3);assert.equal(reloads,0);assert.match(f.service.status,/未执行|未确认/);
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].challengeReason,'滑块轨道不可用');
  ready=true;assert.equal((await task).token,f.newToken);assert.equal(attempts,3);
});

test('后台验证只临时恢复该目标渲染，成功、异常和不就绪均会撤销',async()=>{
  for(const mode of ['success','worker-error','unsupported','not-ready','still-hidden']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    const state=await f.store.read(),setting=await f.service.settings(profile),calls=[];
    let focused=false,attempts=0,probes=0;
    const cdp={send:async(method,params)=>{
      calls.push({method,enabled:params.enabled});
      if(params.enabled&&mode==='unsupported')throw new Error('not supported');
      if(method==='Emulation.setFocusEmulationEnabled')focused=params.enabled;
    }};
    f.service.renderWait=async()=>tick();
    f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',pageHidden:mode==='still-hidden',
      renderReady:mode!=='not-ready'&&++probes>=2});
    f.service.runSliderAttempt=async()=>{attempts++;assert.equal(focused,true);};
    f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();if(mode==='worker-error')throw new Error('worker failed');
      return {status:'passed',key:'same'};};
    const work=f.service.verifyRenderedChallenge({cdp,page:{id:'tab'},port:1234,origin:'https://account.scm121.com',
      snapshot:{pageHidden:true,key:'same'},state,auth:{accountKey:identity(f.oldToken).key},profileId:profile,setting,
      signal:new AbortController().signal});
    if(mode==='worker-error')await assert.rejects(work,/worker failed/);
    else{const result=await work;assert.equal(result.status,mode==='success'?'passed':'not_attempted');}
    assert.deepEqual(calls.map(x=>x.method),mode==='unsupported'?
      ['Emulation.setFocusEmulationEnabled','Emulation.setFocusEmulationEnabled']:
      ['Emulation.setFocusEmulationEnabled','Page.bringToFront','Emulation.setFocusEmulationEnabled']);
    assert.equal(calls[0].enabled,true);assert.equal(calls[calls.length-1].enabled,false);assert.equal(focused,false);
    assert.equal(attempts,['success','worker-error'].includes(mode)?1:0);
  }
});

test('旧验证刷新期间会话、配置或目标变化时不派发组件',async()=>{
  for(const mode of ['new-cookie','disable','new-credentials','switch-during-scan','switch-during-final-snapshot','target-lost','key-changed','hidden-after-refresh']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    const state=await f.store.read(),setting=await f.service.settings(profile);
    let focused=false,refreshed=false,attempts=0,scans=0;
    const cdp={onEvent:()=>()=>{},send:async(method,params)=>{if(method==='Emulation.setFocusEmulationEnabled')focused=params.enabled;}};
    f.service.renderWait=async()=>tick();f.service.loginCookie=async()=>({state:refreshed&&mode==='new-cookie'?'present':'absent'});
    f.service.pages=async()=>refreshed&&mode==='target-lost'?[]:[{id:'tab',type:'page',url:'https://account.scm121.com/user/login'}];
    f.service.otherChallengesClear=async()=>{if(++scans===2&&mode==='switch-during-scan')await f.store.update(s=>{s.vendor.profileId='b'.repeat(32);});return true;};
    f.service.probeChallenge=async()=>{
      if(refreshed&&mode==='switch-during-final-snapshot')await f.store.update(s=>{s.vendor.profileId='b'.repeat(32);});
      return {observed:true,visible:true,key:refreshed?(mode==='key-changed'?'other':'refreshed'):'same',pageHidden:false,renderReady:true};};
    f.service.runSliderAttempt=async()=>{attempts++;};
    f.service.verifyChallenge=options=>verifyLoginChallenge({...options,track:()=>({observe(){},verdict:()=>({version:0})}),
      visible:async()=>true,refresh:async()=>{refreshed=true;if(mode==='disable')await f.credentialsStore.update(s=>{s.autoLogin[profile].enabled=false;});
        if(mode==='new-credentials')await f.service.configure({username:'a',password:'new',agreed:true});return true;},
      snapshot:async()=>({observed:true,visible:true,key:'refreshed',renderReady:true,pageHidden:mode==='hidden-after-refresh'}),sleep:async()=>{}});
    const result=await f.service.verifyRenderedChallenge({cdp,page:{id:'tab'},port:1234,origin:'https://account.scm121.com',
      snapshot:{pageHidden:true,key:'same'},state,auth:{accountKey:identity(f.oldToken).key,token:f.oldToken},profileId:profile,setting,
      signal:new AbortController().signal,requireAbsent:true});
    assert.equal(result.status,mode==='hidden-after-refresh'?'not_attempted':'unconfirmed',mode);
    assert.equal(attempts,0,mode);assert.equal(focused,false,mode);
  }
});

test('旧版后台验证未执行仅补偿一次，结果未知后重启不再重复',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.allowLegacyRenderRetry=id=>id===profile;
  f.service.consumeLegacyRenderRetry=id=>id===profile;
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:3,challengeAt:1,
    challengeOutcome:'not_attempted',challengeKey:'same'}));
  let clock=100000,waits=0,attempts=0,focused=false;const methods=[];
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.otherChallengesClear=async()=>true;f.service.renderWait=async()=>tick();
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',pageHidden:!focused,renderReady:focused});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async(method,params)=>{
    methods.push(method);if(method==='Emulation.setFocusEmulationEnabled'){
      if(params.enabled)assert.equal((await f.credentialsStore.read()).autoLogin[profile].legacyRenderRetryUsed,true);
      focused=params.enabled;
    }},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'unconfirmed',key:'same'};};
  f.service.wait=async()=>{clock+=3000;if(++waits>=4)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  const saved=(await f.credentialsStore.read()).autoLogin[profile];
  assert.equal(saved.legacyRenderRetryUsed,true);assert.equal(saved.challengeAttempts,4);assert.equal(attempts,1);
  assert.equal(methods.includes('Page.bringToFront'),false);assert.equal(methods.includes('Page.reload'),false);
  f.service.closed=false;waits=0;
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.equal(attempts,1);
});

test('旧版后台验证的补偿只在授权的原窗口、原图片及无新会话时启用',async()=>{
  for(const mode of ['not-authorized','blocked','unconfirmed','reason-known','already-used','too-many','missing-key','changed-key','visible','cookie-present','cookie-unknown','other-challenge']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    f.service.allowLegacyRenderRetry=id=>mode!=='not-authorized'&&id===profile;
    f.service.consumeLegacyRenderRetry=id=>mode!=='not-authorized'&&id===profile;
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
      challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:mode==='too-many'?4:3,challengeAt:1,
      challengeOutcome:mode==='blocked'?'blocked':mode==='unconfirmed'?'unconfirmed':'not_attempted',
      challengeKey:mode==='missing-key'?'':'same',challengeReason:mode==='reason-known'?'已有原因':'',
      legacyRenderRetryUsed:mode==='already-used',challengeReloaded:true}));
    let clock=100000,waits=0,attempts=0,focus=0;
    f.service.now=()=>clock;f.service.readCandidate=async()=>null;
    f.service.loginCookie=async()=>({state:mode==='cookie-present'?'present':mode==='cookie-unknown'?'unknown':'absent'});
    f.service.otherChallengesClear=async()=>mode!=='other-challenge';
    f.service.probeChallenge=async()=>({observed:true,visible:true,key:mode==='changed-key'?'other':'same',
      pageHidden:mode!=='visible',renderReady:false});
    f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Emulation.setFocusEmulationEnabled')focus++;},close(){}});
    f.service.runSliderAttempt=async()=>{attempts++;};
    f.service.wait=async()=>{clock+=3000;if(++waits>=4)f.service.close();await tick();};
    await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
    assert.equal(attempts,0,mode);assert.equal(focus,0,mode);
    if(mode!=='already-used')assert.notEqual((await f.credentialsStore.read()).autoLogin[profile].legacyRenderRetryUsed,true,mode);
  }
});

test('单窗口维护未确认原验证前，变化后的验证或会话不能刷新或拖动',async()=>{
  for(const mode of ['new-image','disappeared','fresh-session','unobservable']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    f.service.requireLegacyReservation=true;f.service.allowLegacyRenderRetry=()=>true;f.service.consumeLegacyRenderRetry=()=>true;
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
      challengeAttempted:true,challengePassed:false,challengeHidden:false,challengeRounds:1,challengeAttempts:3,challengeAt:1,
      challengeOutcome:'not_attempted',challengeKey:'old'}));
    let clock=100000,waits=0,probes=0,refreshes=0,attempts=0;
    f.service.now=()=>clock;f.service.loginCookie=async()=>({state:'absent'});f.service.otherChallengesClear=async()=>true;
    f.service.readCandidate=async()=>mode==='fresh-session'?{waitReason:'security',security:true,freshSession:true}:null;
    // Probe 1 is the recovery-start cleanup check of our recorded tab.
    f.service.probeChallenge=async()=>({observed:mode!=='unobservable',
      visible:mode!=='disappeared'||++probes>2,key:mode==='new-image'?'new':'old',pageHidden:true,renderReady:false});
    f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Page.reload')refreshes++;},close(){}});
    f.service.verifyChallenge=async()=>{refreshes++;return {status:'passed',key:'old'};};
    f.service.runSliderAttempt=async()=>{attempts++;};
    f.service.wait=async()=>{clock+=3000;if(++waits>=4)f.service.close();await tick();};
    await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
    assert.equal(refreshes,0,mode);assert.equal(attempts,0,mode);
    assert.notEqual((await f.credentialsStore.read()).autoLogin[profile].legacyRenderRetryUsed,true,mode);
  }
});

test('单窗口维护原验证通过后才可继续处理下一道验证',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.requireLegacyReservation=true;f.service.allowLegacyRenderRetry=()=>true;f.service.consumeLegacyRenderRetry=()=>true;
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeHidden:false,challengeRounds:1,challengeAttempts:3,challengeAt:1,
    challengeOutcome:'not_attempted',challengeKey:'old'}));
  let focused=false,attempts=0;f.service.now=()=>100000;f.service.renderWait=async()=>tick();f.service.wait=async()=>tick();
  f.service.loginCookie=async()=>({state:'absent'});f.service.otherChallengesClear=async()=>true;
  f.service.readCandidate=async()=>attempts>=2?{token:f.newToken,accountKey:identity(f.oldToken).key}:null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts?'new':'old',pageHidden:!focused,renderReady:focused});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async(method,params)=>{
    if(method==='Emulation.setFocusEmulationEnabled')focused=params.enabled;},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt({key:attempts?'new':'old'});return {status:'passed',key:attempts===1?'old':'new'};};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken})).token,f.newToken);
  assert.equal(attempts,2);
});

test('单窗口维护旧验证回执丢失后，同账号新会话的新验证可继续',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.requireLegacyReservation=true;f.service.allowLegacyRenderRetry=()=>true;f.service.consumeLegacyRenderRetry=()=>true;
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeHidden:false,challengeRounds:1,challengeAttempts:3,challengeAt:1,
    challengeOutcome:'not_attempted',challengeKey:'old'}));
  let focused=false,attempts=0;f.service.now=()=>100000;f.service.renderWait=async()=>tick();f.service.wait=async()=>tick();
  f.service.loginCookie=async()=>({state:'absent'});f.service.otherChallengesClear=async()=>true;
  f.service.readCandidate=async()=>attempts>=2?{token:f.newToken,accountKey:identity(f.oldToken).key}:
    attempts===1?{waitReason:'risk',security:true,freshSession:true}:null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts?'new':'old',pageHidden:!focused,renderReady:focused});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async(method,params)=>{
    if(method==='Emulation.setFocusEmulationEnabled')focused=params.enabled;},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt({key:attempts?'new':'old'});
    return {status:attempts===1?'unconfirmed':'passed',key:attempts===1?'old':'new'};};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken})).token,f.newToken);
  assert.equal(attempts,2);
});

test('旧后台验证补偿标记落盘后中断，重启不得再次触发',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.allowLegacyRenderRetry=id=>id===profile;
  f.service.consumeLegacyRenderRetry=id=>id===profile;
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:3,challengeAt:1,
    challengeOutcome:'not_attempted',challengeKey:'same'}));
  let clock=100000,waits=0,attempts=0,focus=0;
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;f.service.loginCookie=async()=>({state:'absent'});
  f.service.otherChallengesClear=async()=>true;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',pageHidden:true,renderReady:false});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async method=>{if(method==='Emulation.setFocusEmulationEnabled')focus++;},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};
  const remember=f.service.remember.bind(f.service);let interrupted=false;
  f.service.remember=async(...args)=>{await remember(...args);if(args[2]?.legacyRenderRetryUsed===true&&!interrupted){interrupted=true;throw new Error('simulated crash');}};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),/simulated crash/);
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].legacyRenderRetryUsed,true);
  f.service.failedSecret='';f.service.failedUntil=0;f.service.remember=remember;
  f.service.wait=async()=>{clock+=3000;if(++waits>=4)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.equal(attempts,0);assert.equal(focus,0);
});

test('旧弹窗消失且新会话出现后按新验证处理，不叠加旧版补偿',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeHidden:true,challengeRounds:1,challengeAttempts:3,challengeAt:1,
    challengeOutcome:'not_attempted',challengeKey:'same'}));
  let attempts=0,focused=false,authenticated=false,atAttempt;
  f.service.now=()=>100000;f.service.loginCookie=async()=>({state:'absent'});f.service.otherChallengesClear=async()=>true;
  f.service.readCandidate=async()=>authenticated?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:
    {waitReason:'聚水潭要求安全验证，等待确认',security:true,freshSession:true};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',pageHidden:!focused,renderReady:focused});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async(method,params)=>{
    if(method==='Emulation.setFocusEmulationEnabled')focused=params.enabled;},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;atAttempt=(await f.credentialsStore.read()).autoLogin[profile];};
  f.service.renderWait=async()=>tick();f.service.wait=async()=>tick();
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();authenticated=true;return {status:'passed',key:'same'};};
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken})).token,f.newToken);
  assert.equal(attempts,1);assert.equal(atAttempt.challengeRounds,2);assert.equal(atAttempt.challengeAttempts,1);
  assert.notEqual(atAttempt.legacyRenderRetryUsed,true);assert.equal(focused,false);
});

test('旧版后台验证完成后只在店铺认证成功时恢复，原页面不关闭',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  f.service.allowLegacyRenderRetry=id=>id===profile;
  f.service.consumeLegacyRenderRetry=id=>id===profile;
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',owned:false,
    challengeAttempted:true,challengePassed:false,challengeRounds:1,challengeAttempts:3,challengeAt:1,
    challengeOutcome:'not_attempted',challengeKey:'same'}));
  let attempts=0,focused=false,authenticated=false;const methods=[];
  f.service.now=()=>100000;f.service.loginCookie=async()=>({state:'absent'});f.service.otherChallengesClear=async()=>true;
  f.service.readCandidate=async()=>authenticated?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',pageHidden:!focused,renderReady:focused});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async(method,params)=>{
    methods.push(method);if(method==='Emulation.setFocusEmulationEnabled')focused=params.enabled;},close(){}});
  f.service.runSliderAttempt=async()=>{attempts++;};f.service.renderWait=async()=>tick();f.service.wait=async()=>tick();
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();authenticated=true;return {status:'passed',key:'same'};};
  const result=await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken});
  assert.equal(result.token,f.newToken);assert.equal(attempts,1);assert.equal(focused,false);
  assert.equal(methods.includes('Page.bringToFront'),false);assert.equal(methods.includes('Page.reload'),false);
  assert.equal(f.counts().opens,0);assert.equal(f.counts().submits,0);
});

test('50 家店共享同窗口一次后台恢复，另一比特窗口继续独立工作',async()=>{
  const otherId='b'.repeat(32),f=fixture(),other=fixture(otherId,'other-user');await f.service.configure({username:'a',password:'b',agreed:true});
  await other.service.configure({username:'c',password:'d',agreed:true});other.setReady();other.service.wait=async()=>tick();
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let focused=false,attempts=0,focusEnables=0,otherFocus=0,authenticated=false;const gate=deferred(),entered=deferred();
  const otherConnect=other.service.connectPage.bind(other.service);
  other.service.connectPage=async(...args)=>{const page=await otherConnect(...args),send=page.send;
    page.send=async(method,...params)=>{if(method==='Emulation.setFocusEmulationEnabled')otherFocus++;return send(method,...params);};return page;};
  f.service.readCandidate=async()=>authenticated?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same',pageHidden:!focused,renderReady:focused});
  f.service.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async(method,params)=>{
    if(method==='Emulation.setFocusEmulationEnabled'){focused=params.enabled;if(focused)focusEnables++;}},close(){}});
  f.service.renderWait=async()=>tick();f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();entered.resolve();await gate.promise;
    authenticated=true;return {status:'passed',key:'same'};};
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken};
  const work=Array.from({length:50},()=>f.service.recover(auth));await entered.promise;
  const second=await other.service.recover({accountKey:identity(other.oldToken).key,token:other.oldToken});
  assert.equal(second.token,other.newToken);assert.equal(focused,true);assert.equal(attempts,1);
  gate.resolve();const results=await Promise.all(work);
  assert.equal(results.length,50);assert.ok(results.every(item=>item.token===f.newToken));
  assert.equal(attempts,1);assert.equal(focusEnables,1);assert.equal(focused,false);assert.equal(otherFocus,0);
  assert.equal((await other.store.read()).vendor.profileId,otherId);
  assert.notEqual(identity(other.oldToken).key,identity(f.oldToken).key);
});

test('持续看到验证时定期上报，无法观察时不刷新，消失后不冒称已登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengeAttempts:3,challengeRounds:1,challengeOutcome:'not_attempted'}));
  let clock=1000,probes=0,waits=0;const observations=[];
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;
  f.service.onChallengeObservation=(status,expected)=>observations.push({status,expected,at:clock});
  // Probe 1 is the recovery-start cleanup check of our recorded tab.
  f.service.probeChallenge=async()=>{probes++;return probes===6?{observed:false,visible:false}:
    {observed:true,visible:probes<7,key:'same'};};
  f.service.wait=async()=>{clock+=30000;if(++waits>=8)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.deepEqual(observations.map(x=>x.status),['needs_verification','needs_verification','unknown']);
  assert.deepEqual(observations.map(x=>x.at),[1000,61000,121000]);
  assert.ok(observations.every(x=>x.expected.profileId===profile&&x.expected.accountKey===identity(f.oldToken).key));
});

test('真实会话观察器接收验证状态，其他窗口不受影响',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengeAttempts:3,challengeRounds:1,challengeOutcome:'not_attempted'}));
  let clock=Date.parse('2026-12-07T00:00:00Z'),waits=0,activeObservation;const other='b'.repeat(32),rows=new Map();
  const windows={register:(id,name)=>{if(!rows.has(id))rows.set(id,{name,status:'unknown'});},
    observe:(id,status,observedAt)=>rows.set(id,{...rows.get(id),status,observedAt}),remove:id=>rows.delete(id)};
  windows.register(other,'窗口 B');windows.observe(other,'valid',new Date(clock).toISOString());
  const observer=new SessionObserver({store:f.store,windows,now:()=>clock,
    vendorAuth:async()=>({accountKey:identity(f.oldToken).key})});
  f.service.now=()=>clock;f.service.readCandidate=async()=>null;
  f.service.onChallengeObservation=(status,expected)=>observer.observe(status,expected);
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same'});
  f.service.wait=async()=>{await observer.observationTail;clock+=30000;
    if(++waits>=6){activeObservation={...rows.get(profile)};f.service.close();}await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  await observer.observationTail;
  assert.equal(activeObservation.status,'needs_verification');
  assert.ok(Date.parse(activeObservation.observedAt)>=Date.parse('2026-12-07T00:02:00Z'));
  assert.equal(rows.get(profile).status,'unknown');
  assert.equal(rows.get(other).status,'valid');assert.equal(rows.get(other).observedAt,'2026-12-07T00:00:00.000Z');
});

test('无法再读取验证页时立即变为未知，连接异常也不延续旧验证状态',async()=>{
  for(const mode of ['unobservable','connect-error','list-error']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
      challengeAttempted:true,challengeAttempts:3,challengeRounds:1,challengeOutcome:'not_attempted'}));
    let pages=0,connections=0,probes=0,waits=0;const observations=[];
    f.service.readCandidate=async()=>null;
    f.service.onChallengeObservation=status=>observations.push(status);
    f.service.pages=async()=>{if(++pages>1&&mode==='list-error')throw new Error('browser unavailable');
      return [{id:'tab',type:'page',url:'https://account.scm121.com/user/login'}];};
    // Recovery-start tab cleanup probes the platform page once (expired-
    // slider check) before the main loop, so the first connect/probe pair
    // belongs to cleanup; the loop's own first read is the second one.
    f.service.connectPage=async()=>{if(++connections>2&&mode==='connect-error')throw new Error('connection failed');
      return {evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}};};
    f.service.probeChallenge=async()=>++probes<=2?{observed:true,visible:true,key:'same'}:{observed:false,visible:false};
    f.service.wait=async()=>{if(++waits>=3)f.service.close();await tick();};
    await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}));
    assert.deepEqual(observations,['needs_verification','unknown'],mode);
  }
});

test('平台明确要求验证按实际响应上报，恢复中断后降为未知',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  let clock=1000,waits=0;const observations=[];
  f.service.now=()=>clock;f.service.pages=async()=>[];
  f.service.readCandidate=async()=>({waitReason:'聚水潭要求安全验证，等待确认',security:true,
    observedAt:'2026-12-07T00:00:00.000Z'});
  f.service.onChallengeObservation=(status,_expected,observedAt)=>observations.push({status,observedAt});
  f.service.wait=async()=>{clock+=1000;if(++waits>=3)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.deepEqual(observations.map(item=>item.status),['needs_verification','unknown']);
  assert.equal(observations[0].observedAt,'2026-12-07T00:00:00.000Z');
});

test('平台风险短暂不可观察后再次出现，立即重新上报待验证',async()=>{
  for(const uncertain of [null,{waitReason:'聚水潭账号权限或登录状态无法确认'},{waitReason:'聚水潭登录状态暂时无法确认'}]){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'missing'}));
    let clock=1000,waits=0,reads=0;const observations=[];
    f.service.now=()=>clock;f.service.pages=async()=>[];
    f.service.readCandidate=async()=>++reads===2?uncertain:{waitReason:'聚水潭要求安全验证，等待确认',security:true};
    f.service.onChallengeObservation=status=>observations.push(status);
    f.service.wait=async()=>{clock+=3000;if(++waits>=9)f.service.close();await tick();};
    await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
    assert.ok(reads>=3);
    assert.deepEqual(observations,['needs_verification','unknown','needs_verification','unknown']);
  }
});

test('验证页消失后再次收到平台风控时不被旧节流状态阻挡',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengeAttempts:3,challengeRounds:1,challengeOutcome:'not_attempted'}));
  let clock=1000,waits=0,probes=0;const observations=[];
  f.service.now=()=>clock;
  f.service.readCandidate=async()=>({waitReason:'聚水潭要求安全验证，等待确认',security:true});
  f.service.probeChallenge=async()=>({observed:true,visible:++probes<=2,key:'same'});
  f.service.onChallengeObservation=status=>observations.push(status);
  f.service.wait=async()=>{clock+=1000;if(++waits>=8)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  const lost=observations.indexOf('unknown');
  assert.ok(lost>=0);assert.ok(observations.slice(lost+1).includes('needs_verification'));
});

test('恢复登录后的有效状态保留店铺认证完成的时间，不保存观察元数据',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});f.setReady();
  let clock=Date.parse('2026-12-07T00:00:00Z'),metadata,entered;
  f.service.now=()=>clock;
  f.service.onStatus=(status,observation)=>{if(status==='登录已恢复')metadata=observation;};
  const auth={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  const candidate=await f.service.readCandidate(1234,auth),state=await f.store.read(),setting=await f.service.settings(profile);
  const gate=deferred(),started=new Promise(resolve=>{entered=resolve;}),update=f.store.update.bind(f.store);
  f.store.update=async fn=>{entered();await gate.promise;return update(fn);};
  const accepted=f.service.acceptCandidate({candidate,state,auth,profileId:profile,setting,port:1234,closeLoginPage:false});
  await started;clock+=6*60_000;gate.resolve();const result=await accepted;
  assert.equal(metadata.observedAt,'2026-12-07T00:00:00.000Z');
  assert.equal(metadata.secret,(await f.store.read()).vendor.secret);
  assert.equal('observedAt' in result,false);
  assert.equal('observedAt' in JSON.parse(f.store.decrypt(metadata.secret)),false);
});

test('恢复旧记录时保留自动验证未执行原因，不额外执行验证',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengeAttempts:3,challengeRounds:1,challengeOutcome:'not_attempted',challengeReason:'滑块轨道不可用'}));
  let attempts=0,waits=0;f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.readCandidate=async()=>null;f.service.probeChallenge=async()=>({observed:true,visible:true,key:'same'});
  f.service.wait=async()=>{if(++waits>=5)f.service.close();await tick();};
  await assert.rejects(f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken}),error=>error.code==='STOPPED');
  assert.ok(f.events.includes('自动验证未执行：滑块轨道不可用'));assert.equal(attempts,0);
});

test('一个窗口等待验证时，不影响另一个窗口的独立登录恢复',async()=>{
  const first=fixture(),second=fixture();
  await first.service.configure({username:'a',password:'b',agreed:true});
  await second.service.configure({username:'c',password:'d',agreed:true});
  await first.credentialsStore.update(s=>Object.assign(s.autoLogin[profile],{tabId:'tab',submitted:true}));
  first.service.wait=async()=>tick();first.service.probeChallenge=async()=>({observed:true,visible:true,key:'first'});
  first.service.runSliderAttempt=async()=>({attempted:true});
  first.service.verifyChallenge=async()=>({status:'unconfirmed',key:'first'});
  first.service.readCandidate=async()=>null;
  const pending=first.service.recover({accountKey:identity(first.oldToken).key,token:first.oldToken,gwfp:'old'});
  await until(()=>first.service.status==='聚水潭登录验证未确认');
  second.setReady();second.gate.resolve();
  assert.equal((await second.service.recover({accountKey:identity(second.oldToken).key,token:second.oldToken,gwfp:'old'})).token,second.newToken);
  assert.notEqual(first.service.status,'登录已恢复');first.service.close();
  await assert.rejects(pending,error=>error.code==='STOPPED');
});

test('没有商品页时，新登录 Cookie 必须经店铺接口核实才能恢复',async()=>{
  const f=fixture();const expected={accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'};
  f.service.connectPage=async()=>({send:async method=>method==='Network.getCookies'?
    {cookies:[{name:'DISTRYBUTION_TOKEN',value:f.newToken}]}:{},close(){}});
  const candidate=await f.service.readCandidate(1234,expected);
  assert.equal(candidate.token,f.newToken);assert.equal(f.counts().reads,1);
  f.service.fetchDirect=async()=>Response.json({success:false,code:10209998});
  assert.equal((await f.service.readCandidate(1234,expected)).security,true);
  f.service.connectPage=async()=>({send:async()=>({cookies:[{name:'DISTRYBUTION_TOKEN',value:jwt('other',Math.floor(Date.now()/1000)+3600)}]}),close(){}});
  await assert.rejects(f.service.readCandidate(1234,expected),/账号已变化/);
});

test('连续出现多道验证达到上限后等待处理，不提前宣称登录成功',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:'challenge-'+(attempts+1)});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'challenge-'+attempts};};
  f.service.readCandidate=async()=>attempts?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  const task=f.service.recover({accountKey:identity(f.oldToken).key});
  await until(()=>f.service.status==='聚水潭出现多次登录验证，需要处理');
  assert.equal(attempts,3);assert.notEqual(f.service.status,'登录已恢复');
  f.service.close();await assert.rejects(task,error=>error.code==='STOPPED');
});

test('第三道验证刷新图片后成功，不把同一次刷新误判为第四道',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  await f.credentialsStore.update(shared=>Object.assign(shared.autoLogin[profile],{submitted:true,tabId:'tab'}));
  let attempts=0;
  f.service.wait=async()=>tick();f.service.runSliderAttempt=async()=>{attempts++;};
  f.service.probeChallenge=async()=>({observed:true,visible:true,key:attempts<3?'original-'+(attempts+1):'refreshed-3'});
  f.service.verifyChallenge=async({runAttempt})=>{await runAttempt();return {status:'passed',key:'refreshed-'+attempts};};
  f.service.readCandidate=async()=>attempts>=3?{accountKey:identity(f.oldToken).key,token:f.newToken,gwfp:'new'}:null;
  assert.equal((await f.service.recover({accountKey:identity(f.oldToken).key})).token,f.newToken);
  assert.equal(attempts,3);assert.equal(f.events.includes('聚水潭出现多次登录验证，需要处理'),false);
});

test('失效后的只读请求等待一次恢复；写入请求不自动重放',async()=>{
  const auth={accountKey:'a',token:'old',gwfp:'g'},updated={accountKey:'a',token:'new',gwfp:'g'};
  let reads=0,writes=0,recoveries=0;
  const make=createVendorFetcher({store:{read:async()=>({vendor:{}})},vendorPacer:{wrap:fn=>fn},
    bitService:async()=>{throw new Error('unexpected');},recoverLogin:async()=>{recoveries++;return updated;},
    fetchDirect:async(url,options)=>{
      if(url.includes('queryGoodsDetail')){reads++;return reads===1?Response.json({success:false,code:1006}):Response.json({success:true,data:{}});}
      writes++;return new Response('',{status:401});
    }});
  const transport=await make(auth);
  const read=await transport.fetcher('https://gyl.scm121.com/api/goods/goods/queryGoodsDetail',{method:'POST'});
  assert.equal((await read.json()).success,true);assert.equal(reads,2);
  const write=await transport.fetcher('https://gyl.scm121.com/api/goods/supplier/shelves/singleShelvesDouDian',{method:'POST'});
  assert.equal(write.status,401);assert.equal(writes,1);assert.equal(recoveries,2);
});

test('旧请求在同账号新会话保存后才返回时，不覆盖状态、不重新登录',async()=>{
  for(const mode of ['401','403','network']){
    const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
    const gate=deferred(),entered=deferred(),rows=new Map();let recoveryRuns=0;
    const windows={register:(id,name)=>{if(!rows.has(id))rows.set(id,{name,status:'unknown'});},
      observe:(id,status,observedAt)=>rows.set(id,{...rows.get(id),status,observedAt}),remove:id=>rows.delete(id)};
    const vendorAuth=createVendorAuth({store:f.store,boundProfile:{id:profile}});
    const observer=new SessionObserver({store:f.store,windows,vendorAuth,boundProfile:{id:profile}});
    f.service.run=async()=>{recoveryRuns++;throw new Error('unexpected recovery');};
    const make=createVendorFetcher({store:f.store,vendorPacer:{wrap:fn=>fn},
      recoverLogin:(auth,binding)=>f.service.recover(auth,binding),
      onSessionStatus:(status,auth,binding)=>observer.observe(status,{...binding,accountKey:auth.accountKey,token:auth.token}),
      fetchDirect:async()=>{entered.resolve();await gate.promise;if(mode==='network')throw new Error('network');
        return new Response('',{status:Number(mode)});}});
    const transport=await make({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'});
    const request=transport.fetcher('https://gyl.scm121.com/api/goods/supplier/shelves/singleShelvesDouDian',{method:'POST'});
    const done=request.then(value=>({value}),error=>({error}));await entered.promise;
    const newer=f.store.encrypt(JSON.stringify({token:f.newToken,gwfp:'new'}));
    await f.store.update(s=>{s.vendor.secret=newer;});
    await observer.observe('valid',{profileId:profile,accountKey:identity(f.oldToken).key,secret:newer,token:f.newToken});
    gate.resolve();const result=await done;
    if(mode==='network')assert.match(result.error.message,/network/);else assert.equal(result.value.status,Number(mode));
    for(let i=0;i<8;i++)await tick();await observer.observationTail;
    assert.equal(rows.get(profile).status,'valid',mode);assert.equal(recoveryRuns,0,mode);
    transport.close();
  }
});

test('旧会话触发恢复时直接沿用同账号已保存的新会话，不提交登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});let runs=0;
  f.service.run=async()=>{runs++;throw new Error('unexpected recovery');};
  const newer=f.store.encrypt(JSON.stringify({token:f.newToken,gwfp:'new'}));
  await f.store.update(s=>{s.vendor.secret=newer;});
  const result=await f.service.recover({accountKey:identity(f.oldToken).key,token:f.oldToken},
    {profileId:profile,secret:newer});
  assert.equal(result.token,f.newToken);assert.equal(runs,0);
});

test('旧只读请求遇 401 时使用同窗口已更新的会话重试，不重新登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const gate=deferred(),entered=deferred();let reads=0,runs=0,lastToken='';
  f.service.run=async()=>{runs++;throw new Error('unexpected recovery');};
  const make=createVendorFetcher({store:f.store,vendorPacer:{wrap:fn=>fn},
    recoverLogin:(auth,binding)=>f.service.recover(auth,binding),
    fetchDirect:async(_url,options)=>{reads++;lastToken=options.headers?.Authorization||'';
      if(reads===1){entered.resolve();await gate.promise;return new Response('',{status:401});}
      return Response.json({success:true,data:[]});}});
  const transport=await make({accountKey:identity(f.oldToken).key,token:f.oldToken,gwfp:'old'});
  const work=transport.fetcher('https://gyl.scm121.com/api/company/shop/queryUserAuthShops',
    {headers:{Authorization:f.oldToken,gwfp:'old'}});
  await entered.promise;
  await f.store.update(s=>{s.vendor.secret=f.store.encrypt(JSON.stringify({token:f.newToken,gwfp:'new'}));});
  gate.resolve();assert.equal((await (await work).json()).success,true);
  assert.equal(reads,2);assert.equal(lastToken,f.newToken);assert.equal(runs,0);transport.close();
});

async function macVerification(t,id){
  const f=fixture(id,'mac-user');
  t.after(()=>{f.service.close();f.gate.resolve();});
  f.service.confirmAfterRecovery=true;
  f.service.boundProfileId=id;
  await f.service.configure({username:'example',password:'synthetic',agreed:true});
  await f.credentialsStore.update(data=>Object.assign(data.autoLogin[id],{tabId:'tab',owned:true,submitted:true,loginSubmissionVersion:1}));
  f.auth={token:f.oldToken,accountKey:identity(f.oldToken).key};
  const read=f.service.readCandidate.bind(f.service);
  let visible=true;
  f.service.probeChallenge=async()=>({observed:true,visible});
  f.service.readCandidate=async(...args)=>visible?null:read(...args);
  f.service.windowChallengesClear=async()=>!f.anotherPrompt;
  f.service.frameScopeClear=async()=>true;
  f.service.closeBitWindowAfterRecovery=async()=>{f.closed=(f.closed||0)+1;};
  f.verified=()=>{visible=false;f.setReady();f.gate.resolve();};
  return f;
}

test('Mac 双窗等待本人验证，先完成的窗口自动复核店铺，不等待轮询或重交表单',async t=>{
  const a=await macVerification(t,'1'.repeat(32)),b=await macVerification(t,'2'.repeat(32));
  const left=a.service.recover(a.auth),right=b.service.recover(b.auth);
  await Promise.all([a.entered.promise,b.entered.promise]);
  assert.equal(a.service.status,'等待聚水潭登录验证');
  b.verified();await right;
  await until(()=>b.service.status==='登录已恢复');
  assert.deepEqual(b.counts(),{opens:0,submits:0,reads:2});
  assert.equal(b.closed,1);assert.equal(a.closed,undefined);
  assert.equal(a.service.status,'等待聚水潭登录验证');
  a.verified();await left;await until(()=>a.service.status==='登录已恢复');
  assert.deepEqual(a.counts(),{opens:0,submits:0,reads:2});
  assert.equal((await a.service.settings('1'.repeat(32))).pendingLoginVerification,false);
});

test('Mac 复查时另一页仍需验证，保持待确认，页面稳定后再查店，不重复登录',async t=>{
  const id='3'.repeat(32),f=await macVerification(t,id);
  let checks=0;
  f.service.windowChallengesClear=async()=>{checks++;return !f.anotherPrompt;};
  const request=f.service.recover(f.auth);
  await f.entered.promise;f.anotherPrompt=true;f.verified();await request;
  await until(()=>checks>0&&!f.service.verificationProbe);
  assert.equal(f.service.status,'登录已恢复，验证待确认');
  assert.equal(f.closed,undefined);assert.equal((await f.service.settings(id)).pendingLoginVerification,true);
  f.anotherPrompt=false;await f.service.checkExpired();await f.service.verificationProbe;
  assert.equal(f.service.status,'登录已恢复');assert.equal(f.closed,1);
  assert.deepEqual(f.counts(),{opens:0,submits:0,reads:2});
});

test('Mac 即时确认不允许启动新登录，窗口、凭据、会话变化后旧确认不生效',async t=>{
  const id='4'.repeat(32),f=await macVerification(t,id);
  let attempts=0,checks=0;
  f.service.recover=async()=>{attempts++;};
  f.service.clearConfirmedVerification=async()=>{checks++;};
  const expected={profileId:id,token:f.oldToken,secret:(await f.service.settings(id)).secret};
  await f.credentialsStore.update(data=>Object.assign(data.autoLogin[id],{pendingLoginVerification:true,pendingLoginVerificationAt:Date.now()}));
  for(const changed of [{profileId:'a'.repeat(32)},{token:'other'},{secret:'changed'}]){
    await f.service.checkExpired({confirmOnly:{...expected,...changed}});
  }
  assert.equal(checks,0);
  await f.service.checkExpired({confirmOnly:expected});await f.service.verificationProbe;
  assert.equal(checks,1);assert.equal(attempts,0);
});
