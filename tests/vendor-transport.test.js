import test from 'node:test';
import assert from 'node:assert/strict';
import {createVendorFetcher} from '../src/vendor-transport.js';

const store={read:async()=>({vendor:{profileId:'profile-a',profileName:'窗口 A'}})};
const pacer={wrap:(fetcher,options)=>{fetcher.testOptions=options;return fetcher;}};

test('账号变化时关闭会话并阻止复用其他账号的登录',async()=>{
  let closed=0;
  const create=createVendorFetcher({store,bitService:async()=>({ports:async()=>({'profile-a':1234})}),vendorPacer:pacer,
    openSession:async()=>({account:{key:'other-account'},close:()=>closed++})});
  await assert.rejects(create({accountKey:'expected-account'}),error=>error.code==='AUTH');
  assert.equal(closed,1);
});

test('验证过的浏览器断开时暂停，不悄悄退回旧登录上下文',async()=>{
  const create=createVendorFetcher({store,bitService:async()=>({ports:async()=>({})}),vendorPacer:pacer});
  await assert.rejects(create({accountKey:'account'},{verification:{used:true}}),error=>error.code==='10209998');
  assert.equal((await create({accountKey:'account'},{verification:{used:false}})).live,false);
});

test('真实会话的限频、验证通知与窗口参数交给现有组件',async()=>{
  let closed=0,attempt=null,notice=null;
  const session={account:{key:'account'},port:1234,fetch:async()=>{},close:()=>closed++};
  const create=createVendorFetcher({store,bitService:async()=>({ports:async()=>({'profile-a':1234})}),vendorPacer:pacer,
    openSession:async()=>session,runSliderAttempt:async input=>{attempt=input;},
    notifyVerificationFailure:async(name,reason)=>{notice={name,reason};}});
  const states=[],transport=await create({accountKey:'account'},{onVerification:state=>states.push(state),verification:{}});
  assert.equal(transport.live,true);assert.equal(transport.fetcher.testOptions.retryReads,true);
  transport.fetcher.testOptions.onCooldown();assert.deepEqual(states,['cooldown']);
  await session.runSliderAttempt({targetId:'page-id'});assert.deepEqual(attempt,{port:1234,targetId:'page-id'});
  await session.onVerificationFailure('unconfirmed');assert.deepEqual(notice,{name:'窗口 A',reason:'unconfirmed'});
  transport.close();assert.equal(closed,1);
});
