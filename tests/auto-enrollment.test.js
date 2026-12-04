import test from 'node:test';
import assert from 'node:assert/strict';
import {AutoEnrollment} from '../src/auto-enrollment.js';
import {identity} from '../src/live-fetch.js';

const profileA='a'.repeat(32),profileB='b'.repeat(32),profileC='c'.repeat(32),workerA='d'.repeat(32);
const anchorToken='lst_worker_'+'a'.repeat(43),deviceToken='lst_installation_'+'b'.repeat(43);
const jwt='x.'+Buffer.from(JSON.stringify({uid:'user',coId:'company'})).toString('base64url')+'.y';
const owner=identity(jwt).key,base='https://pdc.mysiyuai.top/listing-api/v1';
function store(profile,remote){return {data:{vendor:{profileId:profile,profileName:'比特窗口',secret:'enc:'+JSON.stringify({token:jwt})},...(remote?{remote}:{}),selected:{shopIds:[]}},
  encrypt:value=>'enc:'+value,decrypt:value=>String(value).replace(/^enc:/,''),
  async read(){return structuredClone(this.data);},async update(fn){return fn(this.data);}};}
function setup(){
  const anchor=store(profileA,{base,enabled:true,profileId:profileA,accountKey:owner,workerId:workerA,workerToken:'enc:'+anchorToken,
    activeTasks:{['f'.repeat(32)]:{taskId:'f'.repeat(32)}}});
  const other=store(profileB),third=store(profileC),windows=new Map();let bootstraps=0,registers=0;
  const client={async bootstrapInstallation(secret,body){bootstraps++;assert.equal(secret,anchorToken);
    return {installationId:body.installationId,installationToken:deviceToken};},
    async registerInstallationWindow(secret,body){registers++;assert.equal(secret,deviceToken);
      if(!windows.has(body.profileId))windows.set(body.profileId,{profileId:body.profileId,
        workerId:body.profileId==='b'.repeat(32)?'1'.repeat(32):'2'.repeat(32),workerToken:'lst_worker_'+body.profileId[0].repeat(43)});
      return windows.get(body.profileId);}};
  const manager=new AutoEnrollment({rootStore:anchor,anchorStores:()=>[anchor,other,third],clientFactory:()=>client});
  return {anchor,other,third,manager,client,windows,stats:()=>({bootstraps,registers})};
}

test('已有可信窗口自动接入多个新窗口，不修改原凭据或在途任务',async()=>{
  const f=setup(),original=structuredClone(f.anchor.data.remote);
  assert.deepEqual(await Promise.all([f.manager.enroll(f.other),f.manager.enroll(f.third)]),[true,true]);
  assert.equal(f.stats().bootstraps,1);
  assert.equal(f.other.data.remote.profileId,profileB);
  assert.equal(f.third.data.remote.profileId,profileC);
  assert.deepEqual(f.anchor.data.remote,original);
  assert.equal(f.anchor.data.remoteInstallation.secret,'enc:'+deviceToken);
  assert.equal(await f.manager.enroll(f.anchor),false);
  assert.equal(await f.manager.enroll(f.other),false);
});

test('原窗口停用或没有可信设备时，不覆盖设置也不自行授权',async()=>{
  const f=setup();f.anchor.data.remote.enabled=false;
  assert.equal(await f.manager.enroll(f.other),false);
  assert.equal(f.other.data.remote,undefined);
  f.other.data.remote={enabled:false};f.anchor.data.remote.enabled=true;
  assert.equal(await f.manager.enroll(f.other),false);
  assert.deepEqual(f.other.data.remote,{enabled:false});
});

test('注册期间账号变化，不把新窗口接入结果写入错误账号',async()=>{
  const f=setup(),original=f.client.registerInstallationWindow;
  f.client.registerInstallationWindow=async(...args)=>{const result=await original(...args);f.other.data.vendor.profileId=profileC;return result;};
  assert.equal(await f.manager.enroll(f.other),false);
  assert.equal(f.other.data.remote,undefined);
});

test('注册请求中断后使用同一设备标识重试',async()=>{
  const f=setup(),original=f.client.bootstrapInstallation;let fail=true,seen=[];
  f.client.bootstrapInstallation=async(secret,body)=>{seen.push(body.installationId);const result=await original(secret,body);
    if(fail){fail=false;throw new Error('模拟断线');}return result;};
  await assert.rejects(()=>f.manager.enroll(f.other),/模拟断线/);
  const pending=f.anchor.data.remoteInstallation.id;
  assert.equal(await f.manager.enroll(f.other),true);
  assert.deepEqual(seen,[pending,pending]);
});

test('相同窗口的新账号不能沿用先前账号的自动接入结果',async()=>{
  const f=setup(),original=f.client.registerInstallationWindow;
  let firstOwner='';
  f.client.registerInstallationWindow=async(secret,body)=>{
    if(!firstOwner)firstOwner=body.accountKey;
    else if(firstOwner!==body.accountKey){const error=new Error('账号已变化');error.status=409;throw error;}
    const result=await original(secret,body);
    f.other.data.vendor.secret='enc:'+JSON.stringify({token:'x.'+Buffer.from(JSON.stringify({uid:'another',coId:'company'})).toString('base64url')+'.y'});
    return result;
  };
  assert.equal(await f.manager.enroll(f.other),false);
  await assert.rejects(()=>f.manager.enroll(f.other),error=>error.status===409);
  assert.equal(f.other.data.remote,undefined);
});

test('已绑定窗口自动接入设备，不更改原令牌和未完成任务',async()=>{
  const f=setup(),oldToken='lst_worker_'+'x'.repeat(43),oldWorker='e'.repeat(32),
    remote={base,enabled:true,profileId:profileB,accountKey:owner,workerId:oldWorker,workerToken:'enc:'+oldToken,
      activeTasks:{['1'.repeat(32)]:{taskId:'1'.repeat(32)}}};
  f.other.data.remote=structuredClone(remote);
  const seen=[];f.client.adoptInstallationWindow=async(secret,body)=>{
    seen.push({secret,body});return {workerId:oldWorker,profileId:profileB};};
  assert.equal(await f.manager.ensureBound(f.other),true);
  assert.equal(await f.manager.ensureBound(f.other),true);
  assert.deepEqual(f.other.data.remote,remote);assert.equal(seen.length,2);
  assert.equal(seen[0].secret,oldToken);assert.equal(seen[0].body.installationToken,deviceToken);
  f.other.data.remote.accountKey='changed';assert.equal(await f.manager.ensureBound(f.other),false);
  assert.equal(seen.length,2);
});
