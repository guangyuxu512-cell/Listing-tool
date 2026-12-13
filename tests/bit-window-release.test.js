import test from 'node:test';
import assert from 'node:assert/strict';
import {BitWindowRelease} from '../src/bit-window-release.js';
import {CHANNEL_URL} from '../src/login-window.js';
import {createVendorFetcher} from '../src/vendor-transport.js';

const nonce='12345678-1234-4567-8901-123456789abc';
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(profileId='a'.repeat(32)){
  const port=1234,instance='browser-a';
  const setting={tabId:'main',owned:true,freshOwnedBrowser:instance,freshOwnedNonce:nonce,
    freshOwnedGeneration:true,lastLoginVerified:true,accountKey:'account',secret:'setting'};
  const state={vendor:{profileId,secret:'binding'}};
  const pages=[{id:'main',url:CHANNEL_URL+'#siyu-jst-login-'+nonce}];
  const data={ports:{[profileId]:port},instance,clear:true,busy:false,closed:[],events:[],stored:0};
  const bit={ports:async()=>({...data.ports}),close:async id=>{data.closed.push(id);if(!data.keepOpen)delete data.ports[id];}};
  const owner={store:{readCurrent:()=>state},credentialsStore:{readCurrent:()=>({autoLogin:{[profileId]:setting}})},
    bitService:async()=>bit,pages:async()=>structuredClone(pages),browserInstanceId:async()=>data.instance,
    isSliderWorkerIdle:async()=>true,challengeScopeClear:async()=>data.clear,logEvent:e=>data.events.push(e),
    windowInUse:()=>data.busy};
  const release=new BitWindowRelease(owner);
  const login=()=>release.request({profileId,port,instance,reason:'login_recovered',onClosed:async()=>{data.stored++;}});
  return {data,pages,setting,state,owner,bit,release,profileId,port,instance,login};
}

test('实机回归：登录跳转到带本次所有权标记的聚水潭频道页，关窗并回读',async()=>{
  const f=fixture();
  await f.login();
  assert.deepEqual(f.data.closed,[f.profileId]);assert.equal(f.data.stored,1);
  assert.equal(f.data.events.at(-1).event,'bit_window_closed');
  assert.ok(!JSON.stringify(f.data.events).includes(nonce));
});

test('只关确认过的原窗口，异页、异账号、复用端口和新验证都不关',async()=>{
  for(const change of [
    f=>f.pages[0].id='other',f=>f.pages[0].url+='x',f=>f.pages[0].url=CHANNEL_URL+'?edit=1',
    f=>f.pages.push({id:'user',url:'https://example.org/'}),f=>f.setting.owned=false,
    f=>f.data.instance='new',f=>f.data.ports.b=f.port,f=>f.setting.pendingLoginVerification=true,
    f=>f.owner.challengeScopeClear=async()=>{f.state.vendor.profileId='other';return true;},
    f=>f.owner.challengeScopeClear=async()=>{f.setting.accountKey='other';return true;},
    f=>f.owner.challengeScopeClear=async()=>{f.pages[0].url='https://example.org/';return true;},
  ]){
    const f=fixture();change(f);await f.login();f.release.cancel();
    assert.equal(f.data.closed.length,0,String(change));assert.equal(f.data.stored,0);
  }
});

test('验证尚未消失不关，结束后空闲补关，关闭回包不等同于实际退出',async()=>{
  const f=fixture();f.data.clear=false;await f.login();assert.equal(f.data.closed.length,0);
  f.data.clear=true;f.data.keepOpen=true;await f.release.flush();
  assert.equal(f.data.stored,0);assert.equal(f.data.closed.length,1);
  delete f.data.ports[f.profileId];await f.release.flush();
  assert.equal(f.data.stored,1);assert.equal(f.data.closed.length,1);
});

test('两个窗口互不阻塞，同一窗口最后一次浏览器使用结束才补关',async()=>{
  const a=fixture(),b=fixture('b'.repeat(32));
  const done1=await a.release.acquire(),done2=await a.release.acquire();
  await Promise.all([a.login(),b.login()]);assert.equal(b.data.closed.length,1);
  done1();await tick();assert.equal(a.data.closed.length,0);
  done2();await tick();assert.deepEqual(a.data.closed,[a.profileId]);
});

test('50 个使用者释放后只关一次，关闭中的下一次浏览器使用会等退出回读',async()=>{
  const f=fixture(),users=await Promise.all(Array.from({length:50},()=>f.release.acquire()));
  let finish,entered,admitted=false;
  const wait=new Promise(r=>{finish=r;}),started=new Promise(r=>{entered=r;});
  const close=f.bit.close;
  f.bit.close=async id=>{entered();await wait;await close(id);};
  await f.login();for(const end of users.slice(0,-1)){end();end();}
  await tick();assert.equal(f.data.closed.length,0);assert.equal(f.release.users,1);
  users.at(-1)();await started;
  const next=f.release.acquire().then(end=>{admitted=true;end();});
  await tick();assert.equal(admitted,false);finish();await next;await tick();
  assert.equal(admitted,true);assert.deepEqual(f.data.closed,[f.profileId]);assert.equal(f.data.stored,1);
});

test('验证组件刚退出时，定时补关会自动执行，无需再次触发登录',{timeout:6000},async()=>{
  const f=fixture();let idle=false,finish;
  const closed=new Promise(resolve=>{finish=resolve;});
  f.owner.isSliderWorkerIdle=async()=>idle;
  const close=f.bit.close;
  f.bit.close=async id=>{await close(id);finish();};
  await f.login();assert.equal(f.data.closed.length,0);idle=true;
  f.release.timer.ref();await closed;await tick();assert.equal(f.data.stored,1);
});

test('延时关窗不跟随换绑、用户重开或软件退出，临时错误可补关',async()=>{
  for(const change of [f=>f.data.instance='different',f=>f.state.vendor.secret='new',f=>f.release.cancel()]){
    const f=fixture();f.data.busy=true;await f.login();change(f);f.data.busy=false;await f.release.flush();
    assert.equal(f.data.closed.length,0);f.release.cancel();
  }
  const f=fixture(),close=f.bit.close;
  f.bit.close=async()=>{throw new Error('offline');};await f.login();
  assert.equal(f.data.stored,0);f.bit.close=close;await f.release.flush();assert.equal(f.data.stored,1);
});

async function transport(f,read,finish=()=>{}){
  const {bit,owner,profileId,release,data,port}=f;
  bit.open=async id=>{assert.equal(id,profileId);data.ports[id]=port;return port;};
  owner.store.read=async()=>owner.store.readCurrent();
  const open=createVendorFetcher({store:owner.store,bitService:owner.bitService,windowRelease:release,
    vendorPacer:{wrap:x=>x},fetchDirect:async()=>Response.json({success:false,code:10209998}),
    openSession:async()=>({account:{key:'account'},fetch:read,close:finish})});
  const use=await open({accountKey:'account'},{onVerification:()=>{}});
  return {read:()=>use.fetcher('https://gyl.scm121.com/api/goods/goods/queryGoodsDetail',
    {method:'POST',body:JSON.stringify({itemSpuId:'item',itemCoId:'100'})}),close:use.close};
}
const success=()=>Response.json({success:true,data:{}});

test('详情已确认后等待临时标签清理完成，再关软件打开的窗口',async()=>{
  const f=fixture();f.pages[0].url=CHANNEL_URL;delete f.data.ports[f.profileId];
  let finish;const done=new Promise(r=>{finish=r;});
  const t=await transport(f,success,()=>done);
  assert.equal((await (await t.read()).json()).success,true);
  assert.equal(f.data.closed.length,0);finish();await tick();
  assert.deepEqual(f.data.closed,[f.profileId]);assert.equal(f.release.users,0);t.close();
});

test('共用同一窗口的两路详情读完各自的响应才关一次，复用自有跳转页也能关闭',{timeout:5000},async()=>{
  for(const shared of [true,false]){
    const f=fixture();let finish,entered;
    const done=new Promise(r=>{finish=r;}),started=new Promise(r=>{entered=r;});
    let reads=0;const read=async()=>{if(++reads===1){entered();await done;}return success();};
    const a=await transport(f,read),b=shared?a:await transport(f,read);
    const first=a.read();await started;await b.read();await tick();
    assert.equal(f.data.closed.length,0);
    finish();await first;await tick();
    assert.deepEqual(f.data.closed,[f.profileId]);assert.equal(f.release.users,0);
    a.close();b.close();
  }
});

test('详情结果未知、失败、已有用户页面时保留窗口，关闭连接不冒充验证成功',async()=>{
  for(const mode of ['unknown','failed','existing','other']){
    const f=fixture();if(mode!=='existing')delete f.data.ports[f.profileId];
    if(mode==='existing')f.pages[0].url=CHANNEL_URL;
    if(mode==='other')f.pages.push({id:'editor',url:'https://example.org/edit'});
    const t=await transport(f,()=>{if(mode==='failed')throw new Error('read failed');
      return mode==='unknown'?Response.json({success:false,code:10209998}):success();});
    if(mode==='failed')await assert.rejects(t.read(),/read failed/);else await t.read();
    t.close();await tick();assert.equal(f.release.users,0);
    assert.equal(f.data.closed.length,0,mode);f.release.cancel();
  }
});

test('首次详情未通过，稍后同一窗口确认成功才关闭，重开的实例不受影响',async()=>{
  for(const reopened of [true,false]){
    const f=fixture();f.pages[0].url=CHANNEL_URL;delete f.data.ports[f.profileId];
    const a=await transport(f,()=>Response.json({success:false,code:10209998}));
    await a.read();await tick();a.close();assert.equal(f.data.closed.length,0);
    if(reopened)f.data.instance='another-window';
    const b=await transport(f,success);await b.read();await tick();b.close();
    assert.equal(f.data.closed.length,reopened?0:1);
  }
});
