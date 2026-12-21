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

test('自动接入等待安装授权或窗口回执时换号再换回，不沿用旧响应',async()=>{
  for(const phase of ['bootstrapInstallation','registerInstallationWindow']){
    const f=setup(),original=f.client[phase];
    f.client[phase]=async(...args)=>{
      const result=await original(...args);
      f.other.data.vendor.revision='different';
      return result;
    };
    assert.equal(await f.manager.enroll(f.other),false);
    assert.equal(f.stats().registers,phase==='bootstrapInstallation'?0:1);
    assert.equal(f.other.data.remote,undefined);
    assert.equal(await f.manager.enroll(f.other),true);
  }
});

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

for(const status of [401,403])test(`无效旧窗口返回 ${status} 时尝试其他有效窗口`,async()=>{
  const f=setup(),good='lst_worker_'+'z'.repeat(43),goodWorker='e'.repeat(32);
  f.other.data.remote={base,enabled:true,profileId:profileB,accountKey:owner,workerId:goodWorker,
    workerToken:'enc:'+good,activeTasks:{['1'.repeat(32)]:{taskId:'1'.repeat(32)}}};
  const oldAnchor=structuredClone(f.anchor.data.remote),oldOther=structuredClone(f.other.data.remote),calls=[];
  f.client.bootstrapInstallation=async(secret,body)=>{
    calls.push({secret,id:body.installationId});
    if(secret===anchorToken){const error=new Error('旧凭据失效');error.status=status;throw error;}
    assert.equal(secret,good);return {installationId:body.installationId,installationToken:deviceToken};
  };
  f.client.adoptInstallationWindow=async()=>({workerId:goodWorker,profileId:profileB});
  assert.equal(await f.manager.ensureBound(f.other),true);
  assert.deepEqual(calls.map(row=>row.secret),[anchorToken,good]);assert.equal(calls[0].id,calls[1].id);
  assert.equal(f.anchor.data.remoteInstallation.anchorWorkerId,goodWorker);
  assert.deepEqual(f.anchor.data.remote,oldAnchor);assert.deepEqual(f.other.data.remote,oldOther);
  const restarted=new AutoEnrollment({rootStore:f.anchor,anchorStores:()=>[f.anchor,f.other],clientFactory:()=>f.client});
  assert.equal(await restarted.ensureBound(f.other),true);assert.equal(calls.length,2);
});

test('网络超时保留原设备编号和锚点，不猜测切换到其他窗口',async()=>{
  const f=setup(),good='lst_worker_'+'z'.repeat(43),goodWorker='e'.repeat(32);
  f.other.data.remote={base,enabled:true,profileId:profileB,accountKey:owner,workerId:goodWorker,workerToken:'enc:'+good};
  const calls=[];f.client.bootstrapInstallation=async(secret,body)=>{
    calls.push({secret,id:body.installationId});throw new Error('网络超时');};
  await assert.rejects(()=>f.manager.installation(),/网络超时/);
  const pending=structuredClone(f.anchor.data.remoteInstallation);
  await assert.rejects(()=>f.manager.installation(),/网络超时/);
  assert.equal(calls.length,2);assert.ok(calls.every(item=>item.secret===anchorToken&&item.id===pending.id));
  assert.equal(f.anchor.data.remoteInstallation.anchorWorkerId,workerA);
});

test('先前超时已建档且旧凭据失效时保留冲突，不创建另一台设备',async()=>{
  const f=setup(),good='lst_worker_'+'z'.repeat(43),goodWorker='e'.repeat(32),server=new Map();
  f.other.data.remote={base,enabled:true,profileId:profileB,accountKey:owner,workerId:goodWorker,workerToken:'enc:'+good};
  let first=true;f.client.bootstrapInstallation=async(secret,body)=>{
    if(first){first=false;server.set(body.installationId,workerA);throw new Error('响应丢失');}
    if(secret===anchorToken){const error=new Error('旧凭据失效');error.status=401;throw error;}
    assert.equal(server.get(body.installationId),workerA);
    const error=new Error('设备绑定冲突');error.status=409;throw error;
  };
  await assert.rejects(()=>f.manager.installation(),/响应丢失/);
  const pendingId=f.anchor.data.remoteInstallation.id;
  await assert.rejects(()=>f.manager.installation(),error=>error.status===409);
  assert.equal(server.size,1);assert.equal(f.anchor.data.remoteInstallation.id,pendingId);
  assert.equal(f.anchor.data.remoteInstallation.secret,undefined);
  assert.equal(f.other.data.remote.workerToken,'enc:'+good);
});
