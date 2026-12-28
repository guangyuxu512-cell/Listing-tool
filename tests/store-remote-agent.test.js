import test from 'node:test';
import assert from 'node:assert/strict';
import {StoreRemoteAgent} from '../src/store-remote-agent.js';
import {WatchdogActivity} from '../src/watchdog-activity.js';
import path from 'node:path';

const profile='a'.repeat(32),worker='b'.repeat(32),ids=['c'.repeat(32),'d'.repeat(32)];
const token='lst_worker_'+'w'.repeat(43),lease='lst_lease_'+'l'.repeat(43),pair='lst_pair_'+'p'.repeat(43);
const jwt='x.'+Buffer.from(JSON.stringify({uid:'user',coId:'company'})).toString('base64url')+'.y';
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  const store={data:{vendor:{profileId:profile,secret:'enc:'+JSON.stringify({token:jwt})}},
    encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
    async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
  const states=new Map(ids.map(id=>[id,{status:'queued',sequence:0}])),updates=[];
  const client={pair:async()=>({workerId:worker,profileId:profile,workerToken:token}),
    heartbeat:async(_token,body)=>body.taskId?{task:{status:states.get(body.taskId).status,requiresReview:false},
      sequence:states.get(body.taskId).sequence}:{ok:true},
    claim:async(_token,_profile,options)=>{
      assert.equal(options.parallel,true);
      const id=ids.find(value=>states.get(value).status==='queued');
      if(!id)return {task:null};states.get(id).status='running';
      return {task:{taskId:id,lease,payload:{saleType:1,targets:[]}}};
    },
    update:async(_token,id,body)=>{states.get(id).status=body.status;states.get(id).sequence=body.sequence;
      updates.push({id,...body});return {status:body.status};}};
  const releases=new Map();
  const agent=new StoreRemoteAgent({store,clientFactory:()=>client,catalog:null,busy:()=>true,canClaim:()=>true,
    execute:task=>new Promise(resolve=>releases.set(task.taskId,resolve)),recover:async()=>null});
  agent.start=()=>{};
  return {store,states,updates,releases,agent};
}

test('原账号恢复后重发心跳，不把旧授权用于新身份，网络抖动与明确拒绝分开报告',async()=>{
  const {agent,store,states}=fixture(),issues=[];
  agent.busy=()=>false;
  await agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  agent.onReportingIssue=reason=>issues.push(reason);
  const initial=store.data.vendor.secret,client=agent.clientFactory();
  let calls=0,problem;
  agent.canClaim=()=>false;
  client.heartbeat=async()=>{calls++;if(problem)throw problem;return {ok:true};};
  store.data.vendor.secret='invalid';await agent.tick();
  assert.equal(calls,0);assert.deepEqual(issues,['mismatch']);
  store.data.vendor.secret=initial;await agent.tick();
  problem=new Error('offline');await agent.tick();await agent.tick();
  problem={status:403};await agent.tick();
  problem=null;await agent.tick();
  assert.deepEqual(issues,['mismatch','','offline','unauthorized','']);
  assert.equal(calls,5);assert.ok([...states.values()].every(row=>row.status==='queued'));
  agent.close();
});

test('过期设置不能停用新的远程执行器，原开启状态保留',async()=>{
  const f=fixture();f.agent.busy=()=>false;
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await assert.rejects(f.agent.setEnabled(false,{profileId:profile,accountVersion:'old'}),/已变化/);
  assert.equal(f.store.data.remote.enabled,true);
  const update=f.store.update.bind(f.store);
  f.store.update=fn=>{f.store.data.remote.workerId='f'.repeat(32);return update(fn);};
  await assert.rejects(f.agent.setEnabled(false),/已变化/);
  assert.equal(f.store.data.remote.enabled,true);f.agent.close();
});

test('就绪探测期间切换账号或进入连接流程，不能再按旧窗口领单',async()=>{
  for(const change of ['connecting','revision','worker']){
    const f=fixture();f.agent.busy=()=>false;
    await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
    f.agent.isReady=async()=>{
      if(change==='connecting')f.agent.canClaim=()=>false;
      if(change==='revision')f.store.data.vendor.revision='next';
      if(change==='worker')f.store.data.remote.workerId='e'.repeat(32);
      return true;
    };
    await f.agent.tick();await settle();
    assert.equal(f.states.get(ids[0]).status,'queued',change);f.agent.close();
  }
});

test('领单回复到达前更换窗口、账号或执行器，保留未确认状态，绝不在新绑定执行',async()=>{
  for(const change of ['profile','revision','worker','token']){
    const f=fixture(),finished=[];f.agent.busy=()=>false;
    f.agent.activity={begin:()=>uncertain=>finished.push(uncertain)};
    await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
    const client=f.agent.clientFactory(),claim=client.claim;
    client.claim=async(...args)=>{
      const result=await claim(...args);
      if(change==='profile')f.store.data.vendor.profileId='e'.repeat(32);
      if(change==='revision')f.store.data.vendor.revision='new';
      if(change==='worker')f.store.data.remote.workerId='e'.repeat(32);
      if(change==='token')f.store.data.remote.workerToken='changed';
      return result;
    };
    await f.agent.tick();await settle();
    assert.equal(f.releases.size,0,change);assert.deepEqual(finished,[true]);
    assert.equal(f.updates.length,0);assert.equal(f.store.data.remote.activeTasks,undefined);
    assert.equal(f.agent.claiming,false);f.agent.close();
  }
});

test('只接新单时拒绝旧任务号，不覆盖旧记录，另一个新任务仍可执行',async()=>{
  const f=fixture();f.agent.busy=()=>false;f.agent.newTasksOnly=true;
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  f.store.data.remoteTaskViews={[ids[0]]:{status:'attention'}};
  await f.agent.tick();await settle();
  assert.equal(f.releases.size,0);assert.equal(f.updates.length,0);
  assert.deepEqual(f.store.data.remoteTaskViews,{[ids[0]]:{status:'attention'}});
  await f.agent.tick();await settle();
  assert.deepEqual([...f.releases.keys()],[ids[1]]);
  f.releases.get(ids[1])({status:'finished',tasks:[]});await settle();
  f.agent.close();
});

test('远程领取前先标记忙碌；结果未获确认时不能标记安全空闲',async()=>{
  const f=fixture();f.agent.busy=()=>false;let snapshot;
  f.agent.activity=new WatchdogActivity({directory:path.resolve('synthetic-watchdog'),processId:123,
    processStartedAt:1700000000,executablePath:path.resolve('test-app.exe'),appVersion:'0.3.44',
    executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64),read:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},
    write:(_file,data)=>{snapshot=JSON.parse(data);}});
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  const client=f.agent.clientFactory(),claim=client.claim;
  client.claim=async(...args)=>{assert.ok(snapshot.activeCount>0);return claim(...args);};
  f.states.get(ids[1]).status='completed';
  await f.agent.tick();await settle();
  assert.ok(snapshot.activeCount>0);
  client.update=async()=>{throw new Error('结果回传断线');};
  f.releases.get(ids[0])({status:'finished',tasks:[{shopId:'1',productId:'12345678',status:'success'}]});
  await f.agent.executions.get(ids[0]);
  assert.equal(snapshot.activeCount,0);assert.equal(snapshot.uncertain,true);
});

test('明确拒绝领取不会留下待确认，领取回包丢失则必须保留',async()=>{
  for(const [status,uncertain] of [[401,false],[undefined,true]]){
    const f=fixture();f.agent.busy=()=>false;let snapshot;
    f.agent.activity=new WatchdogActivity({directory:path.resolve('synthetic-watchdog'),processId:123,
      processStartedAt:1700000000,executablePath:path.resolve('test-app.exe'),appVersion:'0.3.44',
      executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64),read:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},
      write:(_file,data)=>{snapshot=JSON.parse(data);}});
    await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
    f.agent.clientFactory().claim=async()=>{throw Object.assign(new Error('claim failed'),{status});};
    await f.agent.tick();assert.equal(snapshot.activeCount,0);assert.equal(snapshot.uncertain,uncertain);
  }
});

test('领取任务后进度携带原窗口和账号，遥测失败不阻塞任务',async()=>{
  const f=fixture(),origins=[],tasks=[];f.agent.busy=()=>false;
  f.agent.onLocalTask=value=>{tasks.push(value);throw new Error('模拟回传异常');};
  f.agent.onLocalProgress=(_id,_value,origin)=>{origins.push(origin);throw new Error('模拟回传异常');};
  f.agent.execute=async(_task,hooks)=>{
    hooks.onProgress({shopId:'11',shopName:'测试店',phase:'publish',completed:1,total:1});
    return {status:'finished',tasks:[{shopId:'11',productId:'12345678',status:'success'}]};
  };
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await f.agent.tick();await settle();
  if(f.agent.executions.size)await Promise.all([...f.agent.executions.values()]);
  assert.equal(f.states.get(ids[0]).status,'completed');
  assert.equal(origins.length,1);assert.equal(origins[0].profileId,profile);
  assert.equal(origins[0].accountKey,f.store.data.remote.accountKey);
  assert.ok(tasks.length>=2);assert.ok(tasks.every(row=>row.profileId===profile&&row.accountKey===origins[0].accountKey));
});
test('结束批次的迟到验证消息在结算期间、结算后及同号恢复时均不重开进度',async()=>{
  const {agent}=fixture(),reported=[],heartbeat=[],callbacks=[];
  const task={taskId:ids[0],profileId:profile,targets:[{shopId:'11'}]};
  const progress={shopId:'11',phase:'publish',completed:46,total:50};
  const late=()=>callbacks[0]({...progress,current:'等待聚水潭安全验证'});
  agent.progressTask=(_id,value)=>heartbeat.push(value.completed);
  agent.onLocalProgress=(_id,value)=>reported.push(value.completed);
  agent.execute=async(_task,hooks)=>{
    callbacks.push(hooks.onProgress);
    hooks.onProgress(progress);
    return {status:'stopped',tasks:[]};
  };
  agent.onLocalTask=async({outcome})=>{if(outcome)late();};
  agent.finishTask=async()=>{late();return false;};
  agent.beginTask(task);await agent.executions.get(task.taskId);
  late();
  agent.recover=async(_id,hooks)=>{
    late();hooks.onProgress({...progress,completed:47});return {status:'stopped',tasks:[]};
  };
  agent.beginTask(task,{recover:true});await agent.executions.get(task.taskId);
  assert.deepEqual(reported,[46,47]);assert.deepEqual(heartbeat,[46,47]);
});

test('已有店铺执行时继续接收另一店铺，并分别回传结果',async()=>{
  const f=fixture();f.agent.busy=()=>false;await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  f.agent.busy=()=>true;await f.agent.tick();await settle();
  await f.agent.tick();await settle();
  assert.equal(f.agent.executions.size,2);assert.equal(Object.keys(f.store.data.remote.activeTasks).length,2);
  f.releases.get(ids[1])({status:'finished',tasks:[{shopId:'2',productId:'12345678',status:'success'}]});
  await f.agent.executions.get(ids[1]);assert.equal(f.states.get(ids[1]).status,'completed');
  assert.equal(f.states.get(ids[0]).status,'running');
  f.releases.get(ids[0])({status:'finished',tasks:[{shopId:'1',productId:'12345678',status:'failed',message:'失败'}]});
  await f.agent.executions.get(ids[0]);assert.equal(f.states.get(ids[0]).status,'attention');
  assert.equal(Object.keys(f.store.data.remote.activeTasks).length,0);
});

test('远程停止只传给对应店铺任务，另一店继续',async()=>{
  const f=fixture(),stopped=[];let now=100000;
  f.agent.now=()=>now;f.agent.stopTask=id=>stopped.push(id);f.agent.busy=()=>false;
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  f.agent.busy=()=>true;await f.agent.tick();await settle();await f.agent.tick();await settle();
  const original=f.agent.clientFactory();
  const heartbeat=original.heartbeat;
  original.heartbeat=async(token,body)=>{
    const result=await heartbeat(token,body);
    if(body.taskId===ids[0])result.task.stopRequested=true;
    return result;
  };
  now+=11000;await f.agent.tick();
  assert.deepEqual(stopped,[ids[0]]);
  assert.equal(f.agent.controllers.get(ids[0]).signal.aborted,true);
  assert.equal(f.agent.controllers.get(ids[1]).signal.aborted,false);
  f.releases.get(ids[0])({status:'stopped',tasks:[{shopId:'1',productId:'12345678',status:'uncertain'}]});
  f.releases.get(ids[1])({status:'finished',tasks:[{shopId:'2',productId:'12345678',status:'success'}]});
  await Promise.all([...f.agent.executions.values()]);
  assert.equal(f.states.get(ids[0]).status,'attention');assert.equal(f.states.get(ids[1]).status,'completed');
});

test('结果暂时回传失败时保持待同步提示，恢复后只补传结果',async()=>{
  const f=fixture();f.agent.busy=()=>false;
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  f.states.get(ids[1]).status='completed';await f.agent.tick();await settle();
  const client=f.agent.clientFactory(),send=client.update;let failing=true;
  client.update=async(...args)=>{if(failing)throw new Error('临时断线');return send(...args);};
  f.releases.get(ids[0])({status:'finished',tasks:[{shopId:'1',productId:'12345678',status:'success'}]});
  await f.agent.executions.get(ids[0]);assert.equal(f.agent.status,'结果待同步');
  await f.agent.tick();assert.equal(f.agent.status,'结果待同步');
  assert.equal(f.states.get(ids[0]).status,'running');
  failing=false;await f.agent.tick();
  assert.equal(f.states.get(ids[0]).status,'completed');assert.equal(f.agent.status,'已连接');
  assert.equal(f.updates.filter(row=>row.id===ids[0]&&row.status==='completed').length,1);
});

test('关闭工作区时停止所有远程任务并分别回传',async()=>{
  const f=fixture(),stopped=[];f.agent.busy=()=>false;f.agent.stopTask=id=>stopped.push(id);
  f.agent.execute=(task,{signal})=>new Promise(resolve=>{
    const finish=()=>resolve({status:'stopped',tasks:[{shopId:task.taskId,productId:'12345678',status:'queued'}]});
    if(signal.aborted)finish();else signal.addEventListener('abort',finish,{once:true});
  });
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await f.agent.tick();await settle();await f.agent.tick();await settle();
  assert.equal(f.agent.executions.size,2);
  f.agent.stopAllByUi();
  assert.deepEqual(stopped,ids);
  assert.ok(ids.every(id=>f.agent.controllers.get(id).signal.aborted));
  await Promise.all([...f.agent.executions.values()]);
  assert.ok(ids.every(id=>f.states.get(id).status==='attention'));
  assert.equal(Object.keys(f.store.data.remote.activeTasks).length,0);
});

test('关闭时正在领取的任务也停止并回传，不提交商品',async()=>{
  const f=fixture(),client=f.agent.clientFactory(),claim=client.claim,stopped=[];f.agent.busy=()=>false;
  let release,entered,submitted=0;
  const waiting=new Promise(resolve=>{release=resolve;}),claimed=new Promise(resolve=>{entered=resolve;});
  client.claim=async(...args)=>{entered();await waiting;return claim(...args);};
  f.agent.stopTask=id=>stopped.push(id);
  f.agent.execute=async(_task,{signal})=>{
    if(!signal.aborted)submitted++;
    return {status:'stopped',tasks:[]};
  };
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  const tick=f.agent.tick();await claimed;f.agent.stopAllByUi();release();await tick;await settle();
  if(f.agent.executions.size)await Promise.all([...f.agent.executions.values()]);
  assert.equal(submitted,0);assert.deepEqual(stopped,[ids[0]]);
  assert.equal(f.states.get(ids[0]).status,'attention');assert.equal(f.states.get(ids[1]).status,'queued');
  await f.agent.tick();assert.equal(f.states.get(ids[1]).status,'queued');
});

test('上架中刷新 AI 店铺目录不会阻塞新店任务领取',async()=>{
  const f=fixture();let release,entered;const reports=[];
  f.agent.busy=()=>false;
  const waiting=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  f.agent.catalog=async()=>{entered();return waiting;};
  const client=f.agent.clientFactory(),heartbeat=client.heartbeat;
  client.heartbeat=async(token,body)=>{if(body.catalog)reports.push(body.catalog);return heartbeat(token,body);};
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await f.agent.tick();await started;await settle();
  assert.equal(f.agent.executions.size,1);assert.ok(f.agent.catalogInFlight);
  await f.agent.tick();await settle();assert.equal(f.agent.executions.size,2);
  release({shops:[{id:'new'}]});await f.agent.catalogInFlight;
  assert.equal(reports[0].shops[0].id,'new');
  for(const [id,done] of f.releases)done({status:'finished',tasks:[{shopId:id,productId:'12345678',status:'success'}]});
  await Promise.all([...f.agent.executions.values()]);
});

test('仅在中转声明支持时同步商品库地址，兼容旧中转',async()=>{
  const f=fixture(),client=f.agent.clientFactory(),reported=[];let supported=false;
  f.agent.busy=()=>false;f.agent.now=()=>100000;
  f.agent.catalog=async()=>({shops:[],libraryBase:'https://library.example'});
  client.claim=async()=>({task:null});
  client.heartbeat=async(_token,body)=>{if(body.catalog)reported.push(body.catalog);return supported?{scopedCatalogVersion:1}:{ok:true};};
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await f.agent.tick();await f.agent.catalogInFlight;
  assert.equal(Object.hasOwn(reported[0],'libraryBase'),false);
  supported=true;f.agent.lastCatalog=0;
  await f.agent.tick();await f.agent.catalogInFlight;
  assert.equal(reported[1].libraryBase,'https://library.example');
});

test('已有绑定在后台初始化设备，不阻塞已有店铺任务',async()=>{
  const f=fixture(),client=f.agent.clientFactory();let entered,release,calls=0;
  const started=new Promise(resolve=>{entered=resolve;}),waiting=new Promise(resolve=>{release=resolve;});
  const original=client.heartbeat;
  client.heartbeat=async(...args)=>({...await original(...args),installationAdoptionVersion:1});
  f.agent.ensureInstallation=async()=>{calls++;entered();await waiting;return true;};
  f.agent.busy=()=>false;await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await f.agent.tick();await started;await settle();
  assert.equal(f.agent.executions.size,1);assert.ok(f.agent.installationInFlight);
  release();await f.agent.installationInFlight;assert.equal(calls,1);
  f.releases.get(ids[0])({status:'finished',tasks:[{shopId:'1',productId:'12345678',status:'success'}]});
  await f.agent.executions.get(ids[0]);assert.equal(f.states.get(ids[0]).status,'completed');
});

test('设备绑定冲突明确显示，恢复后清除提示',async()=>{
  const f=fixture(),client=f.agent.clientFactory(),messages=[];let now=100000,conflict=true;
  f.agent.now=()=>now;f.agent.busy=()=>false;f.agent.onInstallationStatus=status=>messages.push(status);
  const heartbeat=client.heartbeat;
  client.heartbeat=async(...args)=>({...await heartbeat(...args),installationAdoptionVersion:1});
  client.claim=async()=>({task:null});
  f.agent.ensureInstallation=async()=>{if(conflict){const error=new Error('冲突');error.status=409;throw error;}return true;};
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await f.agent.tick();await f.agent.installationInFlight;
  assert.equal(f.agent.installationStatus,'设备接入冲突，请核对原绑定');
  conflict=false;now+=60001;await f.agent.tick();await f.agent.installationInFlight;
  assert.equal(f.agent.installationStatus,'');assert.equal(messages[0],'设备接入冲突，请核对原绑定');
  assert.equal(messages.at(-1),'已连接');
});
