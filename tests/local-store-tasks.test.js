import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalStoreTasks} from '../src/local-store-tasks.js';
import {withSignal} from '../src/vendor-pacer.js';
import {WatchdogActivity} from '../src/watchdog-activity.js';
import path from 'node:path';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate){
  const end=Date.now()+10000;
  while(Date.now()<end){if(predicate())return;await delay(10);}
  throw new Error('店铺任务模拟超时');
}
test('同一比特换账号，排队提交必须按点击时和入队时的绑定核对',async()=>{
  const profileId='a'.repeat(32),store=memoryStore(profileId);
  store.data.vendor.revision='current';
  const tasks=new LocalStoreTasks({store,identity:async()=>({accountKey:'account',profileId,accountVersion:'current'})});
  let launched=0;
  tasks.launch=()=>{launched++;};
  const start=accountVersion=>tasks.start({windowBinding:{profileId,accountVersion},targets:[{shopId:'1002'}]});
  await assert.rejects(start('previous'),/已变化/);
  const pending=start('current');assert.equal(tasks.busy,true);store.data.vendor.revision='next';
  await assert.rejects(pending,/已变化/);
  assert.equal(tasks.busy,false);
  assert.equal(launched,0);assert.deepEqual(store.data.localStoreTasks,{});
});

function memoryStore(profileId){
  return {data:{vendor:{profileId},localStoreTasks:{}},pending:Promise.resolve(),
    async read(){await this.pending;return structuredClone(this.data);},
    update(fn){const next=this.pending.then(()=>{const data=structuredClone(this.data);fn(data);this.data=data;});
      this.pending=next.catch(()=>{});return next;}};
}
function harness(profileId='a'.repeat(32)){
  const store=memoryStore(profileId),events=[],pending=new Map(),stopped=[];
  let worker=false,bootstrapCount=0;
  const sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})};
  const register=(task,proxy,initial)=>{
    const target=task.payload.targets[0];let resolve;
    const promise=new Promise(done=>{resolve=done;});
    pending.set(task.taskId,{target,resolve,proxy,initial});
    proxy.send('publisher:progress',{shopId:target.shopId,total:1,completed:0,success:0,failed:0});
    return promise;
  };
  const finish=(id,status='success')=>{
    const entry=pending.get(id);assert.ok(entry,'任务必须存在');pending.delete(id);
    const result={status:status==='uncertain'?'stopped':'finished',tasks:[{shopId:entry.target.shopId,
      shopName:'店'+entry.target.shopId,productId:'manual:'+entry.target.shopId,status,
      ...(status==='uncertain'?{message:'提交结果待确认'}:{result:{productId:'posted-'+entry.target.shopId}})}]};
    if(entry.initial)entry.proxy.send('publisher:finished',result);else entry.resolve(result);
  };
  const scheduler=new LocalStoreTasks({store,
    identity:async()=>({accountKey:'acct-'+profileId,profileId}),
    isBusy:()=>worker,canAppend:()=>worker,
    bootstrap:async(task,proxy,_signal,launching)=>{await launching();worker=true;bootstrapCount++;register(task,proxy,true);return true;},
    append:async(task,proxy,_signal,launching)=>{if(!worker)return null;await launching();return register(task,proxy,false);},
    recover:async()=>null,stopTask:id=>{stopped.push(id);if(pending.has(id))finish(id,'uncertain');},
    stopBootstrap:async()=>{},send:(to,name,value)=>{if(to&&!to.isDestroyed())to.send(name,value);}});
  const targets=(from,count)=>Array.from({length:count},(_,i)=>({shopId:String(from+i),shopName:'店'+(from+i),
    groupId:'group-'+(from+i),freightId:String(5000+from+i),count:'2',saleType:'1'}));
  return {store,events,pending,stopped,sender,scheduler,targets,finish,get bootstrapCount(){return bootstrapCount;}};
}

test('看门狗标记先于任务落盘，并且一个店铺待确认不会被另一个店铺完成清空',async()=>{
  const h=harness();let snapshot;
  h.scheduler.activity=new WatchdogActivity({directory:path.resolve('synthetic-watchdog'),processId:123,
    processStartedAt:1700000000,executablePath:path.resolve('test-app.exe'),appVersion:'0.3.44',
    executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64),read:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},
    write:(_file,data)=>{snapshot=JSON.parse(data);}});
  const update=h.store.update.bind(h.store);
  h.store.update=fn=>{assert.ok(snapshot.activeCount>0,'新任务必须先持久标记忙碌');return update(fn);};
  const started=await h.scheduler.start({targets:h.targets(1000,2),saleType:1},h.sender);
  await until(()=>h.pending.size===2);
  h.finish(started.tasks[0].id,'uncertain');
  await until(()=>!h.pending.has(started.tasks[0].id));
  assert.ok(snapshot.activeCount>0);
  h.finish(started.tasks[1].id);await until(()=>h.scheduler.executions.size===0);
  assert.equal(snapshot.activeCount,0);assert.equal(snapshot.uncertain,true);
});

test('无法记录看门狗状态时，不创建本地队列或启动任务',async()=>{
  const h=harness();h.scheduler.activity={begin(){throw new Error('状态无法保存');}};
  await assert.rejects(h.scheduler.start({targets:h.targets(1000,1),saleType:1},h.sender),/状态无法保存/);
  assert.equal(Object.keys((await h.store.read()).localStoreTasks).length,0);
  assert.equal(h.pending.size,0);
});

test('首店结束后不再转发旧进度，追加店继续独立上报',async()=>{
  const h=harness(),reports=[];
  h.scheduler.onProgress=(id,value)=>reports.push([id,value.completed]);
  await h.scheduler.start({targets:h.targets(1000,2),saleType:1},h.sender);
  await until(()=>h.pending.size===2);
  const [[first,a],[second,b]]=[...h.pending];
  h.finish(first);reports.length=0;
  a.proxy.send('publisher:progress',{shopId:a.target.shopId,total:50,completed:46});
  b.proxy.send('publisher:progress',{shopId:b.target.shopId,total:50,completed:27});
  h.finish(second);
  await until(()=>h.events.filter(e=>e.name==='publisher:store-finished').length===2);
  b.proxy.send('publisher:progress',{shopId:b.target.shopId,total:50,completed:28});
  assert.deepEqual(reports,[[second,27]]);
});

test('同一比特批量 20 店后加入 30 店，独立停止并回传各店结果', {timeout:30000},async()=>{
  const h=harness();
  const first=await h.scheduler.start({targets:h.targets(1000,20),saleType:1},h.sender);
  assert.equal(first.tasks.length,20);
  await until(()=>h.pending.size===20);
  const second=await h.scheduler.start({targets:h.targets(2000,30),saleType:1},h.sender);
  assert.equal(second.tasks.length,30);await until(()=>h.pending.size===50);
  assert.equal(h.bootstrapCount,1);assert.equal(new Set([...h.pending.keys()]).size,50);
  const selected=[...first.tasks,...second.tasks],victim=selected[7];
  await h.scheduler.stop(victim.id,h.sender);
  await until(()=>!h.pending.has(victim.id));
  assert.deepEqual(h.stopped,[victim.id]);assert.equal(h.pending.size,49);
  for(const row of selected.filter(row=>row.id!==victim.id))h.finish(row.id);
  await until(()=>h.scheduler.executions.size===0);
  const records=(await h.store.read()).localStoreTasks;
  assert.equal(records[victim.id].status,'stopped');assert.equal(records[victim.id].counts.uncertain,1);
  for(const row of selected.filter(row=>row.id!==victim.id)){
    assert.equal(records[row.id].status,'finished');assert.equal(records[row.id].shopId,row.shopId);
    const event=h.events.find(e=>e.name==='publisher:store-finished'&&e.value.taskId===row.id);
    assert.equal(event.value.tasks[0].shopId,row.shopId);
  }
  const pendingEvent=h.events.find(e=>e.name==='publisher:store-finished'&&e.value.taskId===victim.id);
  assert.equal(pendingEvent.value.tasks[0].status,'uncertain');
});

test('恢复登录期间再加入店铺并停止其中一家，其余店继续', {timeout:30000},async()=>{
  const h=harness(),original=h.scheduler.bootstrap;let release;
  const login=new Promise(resolve=>{release=resolve;});
  h.scheduler.bootstrap=async(task,proxy,signal,launching)=>{
    await withSignal(login,signal);return original(task,proxy,signal,launching);
  };
  const first=await h.scheduler.start({targets:h.targets(1000,20),saleType:1},h.sender);
  await until(()=>h.scheduler.bootstrapId===first.tasks[0].id);
  const next=await h.scheduler.start({targets:h.targets(2000,30),saleType:1},h.sender);
  await h.scheduler.stop(first.tasks[0].id,h.sender);
  await until(()=>h.events.some(event=>event.name==='publisher:store-finished'&&event.value.taskId===first.tasks[0].id));
  assert.equal((await h.store.read()).localStoreTasks[first.tasks[0].id].status,'stopped');
  release();await until(()=>h.pending.size===49);
  for(const item of [...first.tasks.slice(1),...next.tasks])h.finish(item.id);
  await until(()=>h.scheduler.executions.size===0);
  const records=(await h.store.read()).localStoreTasks;
  assert.equal(records[first.tasks[0].id].status,'stopped');
  for(const item of [...first.tasks.slice(1),...next.tasks])assert.equal(records[item.id].status,'finished');
});

test('重复启动同一家店会拒绝，不影响其他店',async()=>{
  const h=harness(),target=h.targets(1000,1)[0];
  const first=await h.scheduler.start({targets:[target],saleType:1},h.sender);await until(()=>h.pending.size===1);
  const next=await h.scheduler.start({targets:[target,...h.targets(1001,1)],saleType:1},h.sender);
  assert.equal(next.rejected[0].shopId,target.shopId);assert.equal(next.tasks.length,1);
  await until(()=>h.pending.size===2);h.finish(first.tasks[0].id);h.finish(next.tasks[0].id);
  await until(()=>h.scheduler.executions.size===0);
});

test('两个比特窗口分别运行，停止一个窗口的店铺不影响另一个窗口',async()=>{
  const one=harness('a'.repeat(32)),two=harness('b'.repeat(32));
  const a=await one.scheduler.start({targets:one.targets(1000,1),saleType:1},one.sender);
  const b=await two.scheduler.start({targets:two.targets(2000,1),saleType:1},two.sender);
  await until(()=>one.pending.size===1&&two.pending.size===1);
  await one.scheduler.stop(a.tasks[0].id,one.sender);
  assert.equal(two.pending.size,1);assert.deepEqual(two.stopped,[]);
  two.finish(b.tasks[0].id);await until(()=>two.scheduler.executions.size===0);
  assert.equal((await two.store.read()).localStoreTasks[b.tasks[0].id].status,'finished');
});

test('重启后恢复已开始的任务，不重新创建提交',async()=>{
  const h=harness(),id='c'.repeat(32),profileId='a'.repeat(32);
  h.store.data.localStoreTasks[id]={id,shopId:'1000',shopName:'店1000',accountKey:'acct-'+profileId,profileId,
    target:h.targets(1000,1)[0],saleType:1,status:'running',createdAt:new Date().toISOString()};
  let recovered=0;h.scheduler.recover=async()=>{recovered++;return {status:'stopped',tasks:[{shopId:'1000',status:'uncertain'}]};};
  await h.scheduler.resume(h.sender);await until(()=>h.scheduler.executions.size===0);
  assert.equal(recovered,1);assert.equal(h.bootstrapCount,0);assert.equal(h.pending.size,0);
  assert.equal((await h.store.read()).localStoreTasks[id].counts.uncertain,1);
});

test('停止过程中重启只核对原任务，不会继续提交或串店',async()=>{
  const h=harness(),id='d'.repeat(32),profileId='a'.repeat(32);
  h.store.data.localStoreTasks[id]={id,shopId:'1000',shopName:'店1000',accountKey:'acct-'+profileId,profileId,
    target:h.targets(1000,1)[0],saleType:1,status:'stopping',createdAt:new Date().toISOString()};
  let recovered=0;
  h.scheduler.recover=async(taskId,_sender,signal)=>{
    recovered++;assert.equal(taskId,id);assert.equal(signal.aborted,true);
    return {status:'stopped',tasks:[{shopId:'1000',status:'uncertain'}]};
  };
  await h.scheduler.resume(h.sender);await until(()=>h.scheduler.executions.size===0);
  const record=(await h.store.read()).localStoreTasks[id];
  assert.equal(recovered,1);assert.equal(h.bootstrapCount,0);assert.equal(h.pending.size,0);
  assert.equal(record.status,'stopped');assert.equal(record.counts.uncertain,1);
});

test('停止中重启但任务记录缺失时标记待确认，不重新提交',async()=>{
  const h=harness(),id='e'.repeat(32),profileId='a'.repeat(32);
  h.store.data.localStoreTasks[id]={id,shopId:'1000',accountKey:'acct-'+profileId,profileId,
    target:h.targets(1000,1)[0],saleType:1,status:'stopping'};
  await h.scheduler.resume(h.sender);await until(()=>h.scheduler.executions.size===0);
  assert.equal((await h.store.read()).localStoreTasks[id].status,'attention');
  assert.equal(h.bootstrapCount,0);assert.equal(h.pending.size,0);
});

test('发请求前的临时网络故障只重试当前店，其他店不停止',async()=>{
  const h=harness(),first=await h.scheduler.start({targets:h.targets(1000,1),saleType:1},h.sender);
  await until(()=>h.pending.size===1);const original=h.scheduler.append;let attempts=0;
  h.scheduler.wait=async()=>{};
  h.scheduler.append=async(...args)=>{
    attempts++;if(attempts<3)throw Object.assign(new Error('临时网络故障'),{code:'VENDOR_NETWORK',beforeRequest:true});
    return original(...args);
  };
  const second=await h.scheduler.start({targets:h.targets(1001,1),saleType:1},h.sender);
  await until(()=>h.pending.size===2);assert.equal(attempts,3);assert.deepEqual(h.stopped,[]);
  h.finish(first.tasks[0].id);h.finish(second.tasks[0].id);await until(()=>h.scheduler.executions.size===0);
  assert.equal((await h.store.read()).localStoreTasks[second.tasks[0].id].status,'finished');
});

test('可能已发送请求的异常不自动重试，保留待确认',async()=>{
  const h=harness();await h.scheduler.start({targets:h.targets(1000,1),saleType:1},h.sender);
  await until(()=>h.pending.size===1);let attempts=0;
  h.scheduler.append=async()=>{attempts++;throw Object.assign(new Error('提交结果未知'),{code:'VENDOR_NETWORK',requiresReview:true});};
  const second=await h.scheduler.start({targets:h.targets(1001,1),saleType:1},h.sender);
  await until(()=>!h.scheduler.executions.has(second.tasks[0].id));
  assert.equal(attempts,1);assert.equal((await h.store.read()).localStoreTasks[second.tasks[0].id].status,'attention');
  for(const id of [...h.pending.keys()])h.finish(id);
});

test('手动预检和发布在入队时保存本店品牌，修改设置不影响原任务',async()=>{
  const profileId='a'.repeat(32),store=memoryStore(profileId);
  store.data.selected={shopSettings:{1002:{shopBrand:{id:'88',name:'本店牌'}}}};
  const tasks=new LocalStoreTasks({store,identity:async()=>({accountKey:'a',profileId}),checkOnly:()=>{}});
  tasks.launch=()=>{};
  for(const publish of [false,true]){
    store.data.localStoreTasks={};
    const {tasks:[{id}]}=await tasks.start({publish,saleType:2,targets:[{shopId:'1002',groupId:'g',freightId:'9'}]});
    const item=store.data.localStoreTasks[id];
    assert.equal(!!item.checkOnly,!publish);
    store.data.selected.shopSettings['1002'].shopBrand.name='新名称';
    assert.deepEqual(item.target.shopBrand,{id:'88',name:'本店牌'});
    store.data.selected.shopSettings['1002'].shopBrand.name='本店牌';
  }
});
