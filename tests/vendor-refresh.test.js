import test from 'node:test';
import assert from 'node:assert/strict';
import {refreshVendorSession} from '../src/vendor-refresh.js';
import {createVendorAuth} from '../src/vendor-auth.js';

test('保存的登录可脱离浏览器使用，过期时仍可识别原账号但不能领取任务',async()=>{
  let expires=Math.floor(Date.now()/1000)+3600;
  const vendorAuth=createVendorAuth({
    store:{read:async()=>({vendor:{secret:JSON.stringify({gwfp:'fixture',
      token:'x.'+Buffer.from(JSON.stringify({coId:'100',uid:'22',exp:expires})).toString('base64url')+'.y'})}}),
      decrypt:value=>value},bitService:async()=>{throw new Error('unexpected browser connection');}
  });
  const first=await vendorAuth({requireUsable:true});
  assert.ok(first.accountKey);
  expires=1;
  await assert.rejects(vendorAuth({requireUsable:true}),error=>error.code==='AUTH');
  assert.equal((await vendorAuth()).accountKey,first.accountKey);
});

test('打开的比特窗口切换账号后使用当前登录并标记账号变化',async()=>{
  let closed=false;
  const result=await refreshVendorSession({saved:{accountKey:'old'},profileId:'window',readPorts:async()=>({window:12345}),
    openSession:async()=>({token:'new-token',env:{gwfp:'g'},account:{key:'new'},close:()=>{closed=true;}})});
  assert.equal(result.changed,true);assert.equal(result.auth.accountKey,'new');assert.equal(result.auth.token,'new-token');assert.equal(closed,true);
});

test('比特窗口未打开时继续使用已经保存的登录',async()=>{
  const saved={accountKey:'old',token:'saved'};
  const result=await refreshVendorSession({saved,profileId:'window',readPorts:async()=>({}),openSession:async()=>{throw new Error('unexpected');}});
  assert.equal(result.auth,saved);assert.equal(result.changed,false);assert.equal(result.live,false);
});

test('窗口内已经退出登录时不悄悄回退到旧账号',async()=>{
  const problem=Object.assign(new Error('需要登录'),{code:'AUTH'});
  await assert.rejects(refreshVendorSession({saved:{accountKey:'old'},profileId:'window',readPorts:async()=>({window:12345}),
    openSession:async()=>{throw problem;}}),/需要登录/);
});
