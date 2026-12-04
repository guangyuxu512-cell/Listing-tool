import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {LoginRecovery} from '../src/login-recovery.js';
import {loginPageState,submitLoginForm} from '../src/login-page.js';
import {identity} from '../src/live-fetch.js';
import {createVendorFetcher} from '../src/vendor-transport.js';
import {createVendorAuth} from '../src/vendor-auth.js';

const profile='a'.repeat(32);
const jwt=(uid,exp)=>'x.'+Buffer.from(JSON.stringify({uid,coId:'company',exp})).toString('base64url')+'.x';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await tick();}throw new Error('模拟等待超时');}
function memory(initial){
  let value=structuredClone(initial),tail=Promise.resolve();
  return {read:async()=>{await tail;return structuredClone(value);},update:fn=>{
    const next=tail.then(()=>{const copy=structuredClone(value);fn(copy);value=copy;});tail=next.catch(()=>{});return next;
  },encrypt:value=>Buffer.from(String(value)).toString('base64'),decrypt:value=>Buffer.from(value,'base64').toString()};
}
function fixture(){
  const oldToken=jwt('user',100),newToken=jwt('user',Math.floor(Date.now()/1000)+3600);
  const store=memory({vendor:{profileId:profile,profileName:'窗口 A',secret:Buffer.from(JSON.stringify({token:oldToken,gwfp:'old'})).toString('base64')},
    selected:{shopIds:['1','2'],freightByShop:{'1':'3'}}});
  const credentialsStore=memory({});
  const gate=deferred(),entered=deferred(),events=[];
  let ready=false,submits=0,opens=0,reads=0;
  const service=new LoginRecovery({store,credentialsStore,bitService:async()=>({ports:async()=>({[profile]:1234}),
    open:async()=>{opens++;return 1234;}}),
    openSession:async()=>{
      if(!ready)throw new Error('未找到聚水潭登录状态，请在该窗口登录');
      return {token:newToken,env:{gwfp:'new'},account:identity(newToken),close(){}};
    },fetchDirect:async()=>{reads++;return Response.json({success:true,data:[]});},
    wait:async()=>{entered.resolve();await gate.promise;await tick();},onStatus:value=>events.push(value)});
  service.pages=async()=>[{id:'tab',type:'page',url:'https://account.scm121.com/user/login'}];
  service.connectPage=async()=>({evaluate:async expression=>{
    if(expression.includes('function loginPageState'))return {kind:'form'};
    if(expression.includes('function submitLoginForm')){submits++;return 'submitted';}
    if(expression.includes('aliyunCaptcha-window-popup'))return false;
    throw new Error('unexpected expression');
  },send:async()=>{},close(){}});
  service.createPage=async()=>{opens++;return 'new-tab';};
  return {service,store,credentialsStore,oldToken,newToken,gate,entered,events,
    setReady:()=>{ready=true;},counts:()=>({submits,opens,reads})};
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
  assert.equal(w.document.querySelector('input[type=checkbox]').checked,true);w.close();
});

test('多店同时失效只登录一次，等待验证后确认真实店铺响应再恢复',async()=>{
  const f=fixture();await f.service.configure({username:'login-user-long',password:'login-pass-long',agreed:true});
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
  assert.equal(f.events.at(-1),'登录已恢复');
  assert.equal((await f.credentialsStore.read()).autoLogin[profile].tabId,'');
});

test('切换聚水潭账号后不会使用旧账号密码登录',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const other={accountKey:identity(jwt('other',100)).key};
  await assert.rejects(f.service.recover(other),/账号已变化/);
  assert.deepEqual(f.counts(),{submits:0,opens:0,reads:0});
});

test('登录页关闭后不会新开页面或再次提交，直到实际登录生效',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
  const auth={accountKey:identity(f.oldToken).key};
  const first=f.service.recover(auth);await f.entered.promise;
  f.service.pages=async()=>[];f.gate.resolve();
  await until(()=>f.events.includes('等待聚水潭登录验证'));
  assert.equal(f.counts().submits,1);assert.equal(f.counts().opens,0);
  f.setReady();assert.equal((await first).token,f.newToken);
});

test('重启后接着等待已提交的登录，不重复填写或提交',async()=>{
  const f=fixture();await f.service.configure({username:'a',password:'b',agreed:true});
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
  f.setReady();let reads=0;
  f.service.fetchDirect=async()=>++reads===1?Response.json({success:false,code:10209998}):Response.json({success:true,data:[]});
  const task=f.service.recover({accountKey:identity(f.oldToken).key});await f.entered.promise;
  assert.equal(f.service.status,'聚水潭要求安全验证，等待确认');
  assert.equal(f.counts().submits,0);assert.equal(f.counts().opens,0);
  f.gate.resolve();assert.equal((await task).token,f.newToken);assert.equal(reads,2);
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
