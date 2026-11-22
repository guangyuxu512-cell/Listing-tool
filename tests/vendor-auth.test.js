import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {StateStore} from '../src/state.js';
import {createVendorAuth} from '../src/vendor-auth.js';
import {identity} from '../src/live-fetch.js';

const jwt=uid=>'x.'+Buffer.from(JSON.stringify({uid,coId:'company'})).toString('base64url')+'.y';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

async function fixture(uid='user-a') {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-auth-test-'));
  let nonce=0;
  // Electron encryption is randomized: encrypting the same login twice gives
  // different ciphertext, which triggered the original false account change.
  const storage={isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(++nonce+':'+v),
    decryptString:b=>b.toString().replace(/^\d+:/,'')};
  const store=new StateStore(directory,storage),token=jwt(uid);
  await store.update(s=>{s.vendor={profileId:'profile-a',profileName:'window',revision:'revision-a',
    secret:store.encrypt(JSON.stringify({token,gwfp:'g'}))};
    s.selected={shopIds:['1','2'],freightByShop:{'1':'11','2':'22'},
      shopSettings:{'1':{groupId:'g',freightId:'11'},'2':{groupId:'g',freightId:'22'}}};});
  const f={store,token,calls:0,gate:null,entered:null,error:null};
  f.openSession=async()=>{
    f.calls++;f.entered?.resolve();if(f.gate)await f.gate.promise;if(f.error)throw f.error;
    const account=identity(f.token);return {token:f.token,env:{gwfp:'g'},account,close(){}};
  };
  f.auth=createVendorAuth({store,boundProfile:null,bitService:async()=>({ports:async()=>({'profile-a':12345,'profile-b':12346})}),
    openSession:f.openSession});
  return f;
}

test('两个店铺同时读取运费时共享账号刷新，保留店铺和运费设置',async()=>{
  const f=await fixture(),before=await f.store.read();f.gate=deferred();f.entered=deferred();
  const first=f.auth({refresh:true});await f.entered.promise;
  const second=f.auth({refresh:true});await tick();f.gate.resolve();
  const [a,b]=await Promise.all([first,second]);
  assert.equal(a.accountKey,b.accountKey);assert.equal(f.calls,1);
  const after=await f.store.read();assert.deepEqual(after.selected,before.selected);
  assert.equal(after.vendor.revision,'revision-a');assert.notEqual(after.vendor.secret,before.vendor.secret);
  await f.auth({refresh:true});assert.equal(f.calls,2);
});

test('读取期间真的切换账号时不覆盖新配置，下一次可恢复',async()=>{
  const f=await fixture();f.gate=deferred();f.entered=deferred();
  const first=f.auth({refresh:true});await f.entered.promise;const second=f.auth({refresh:true});
  const newToken=jwt('user-b');
  await f.store.update(s=>{s.vendor.profileId='profile-b';s.vendor.secret=f.store.encrypt(JSON.stringify({token:newToken,gwfp:'new'}));});
  const selected=(await f.store.read()).selected;f.gate.resolve();
  await Promise.all([assert.rejects(first,/账号设置已更新/),assert.rejects(second,/账号设置已更新/)]);
  const changed=await f.store.read();assert.equal(changed.vendor.profileId,'profile-b');
  assert.equal(JSON.parse(f.store.decrypt(changed.vendor.secret)).token,newToken);assert.deepEqual(changed.selected,selected);
  f.token=newToken;f.gate=null;const recovered=await f.auth({refresh:true});assert.equal(recovered.token,newToken);
});

test('不同上架窗口的账号刷新互不等待',async()=>{
  const a=await fixture('user-a'),b=await fixture('user-b');a.gate=deferred();a.entered=deferred();
  const pending=a.auth({refresh:true});await a.entered.promise;
  const other=await Promise.race([b.auth({refresh:true}),new Promise((_,reject)=>setTimeout(()=>reject(Error('其他窗口被阻塞')),1000))]);
  assert.equal(other.token,b.token);a.gate.resolve();await pending;
});

test('登录刷新失败后下一次可以重新尝试',async()=>{
  const f=await fixture();f.error=Object.assign(Error('需要登录'),{code:'AUTH'});
  await assert.rejects(f.auth({refresh:true}),/需要登录/);f.error=null;
  assert.equal((await f.auth({refresh:true})).token,f.token);assert.equal(f.calls,2);
});
