import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import writeFileAtomic from 'write-file-atomic';
import {identity} from '../src/live-fetch.js';
import {RemoteClient} from '../src/remote-client.js';
import {StoreProgressReporting} from '../src/store-progress-reporting.js';

const profile='a'.repeat(32),worker='b'.repeat(32),task='c'.repeat(32);
const jwt='test.'+Buffer.from(JSON.stringify({coId:'company',uid:'user'})).toString('base64url')+'.test';
const accountKey=identity(jwt).key;
function state(){return {vendor:{profileId:profile,secret:JSON.stringify({token:jwt})},cloud:{base:'https://library.example'},
  remote:{profileId:profile,workerId:worker,accountKey,base:'https://relay.example/listing-api/v1',workerToken:'worker-token'}};}
function memoryStore(data=state()){return {data,async read(){return structuredClone(this.data);},decrypt(value){return value;}};}
async function temp(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'listing-progress-tests-'));
  t.diagnostic('临时测试目录待交 Dot: '+root);return root;
}
async function readOnlyFile(root){
  const files=(await fs.readdir(path.join(root,accountKey,'store-progress'))).filter(name=>name.endsWith('.json'));
  assert.equal(files.length,1);
  return JSON.parse(await fs.readFile(path.join(root,accountKey,'store-progress',files[0]),'utf8'));
}

test('manual and remote task progress uses one durable source and keeps its sequence after restart',async t=>{
  const root=await temp(t),store=memoryStore();let now=Date.parse('2026-12-05T00:00:00Z');
  const accepted=[];let offline=true;
  const clientFactory=()=>({async storeProgress(_token,body){
    if(offline)throw new Error('offline');accepted.push(...body.progress);
    return {items:body.progress.map(row=>({taskId:row.taskId,shopId:row.shopId,sequence:row.sequence,status:'saved'}))};
  }});
  const options={store,directoryFor:key=>path.join(root,key),clientFactory,now:()=>now};
  const first=new StoreProgressReporting(options);
  await first.local({id:task,shopId:'11',shopName:'水物语',status:'running'});
  await first.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:2,total:10});
  now+=12000;await first.tick();first.close();
  let saved=await readOnlyFile(root);
  assert.equal(saved.pending.completedCount,2);assert.equal(saved.pending.totalCount,10);
  const previous=saved.sequence;
  const restarted=new StoreProgressReporting(options);offline=false;
  await restarted.flush();
  saved=await readOnlyFile(root);assert.equal(saved.pending,null);
  now+=12000;
  await restarted.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:10,total:10});
  await restarted.local({id:task,shopId:'11',shopName:'水物语',status:'finished',counts:{success:3}});
  await restarted.flush();
  for(let i=0;i<100&&!accepted.some(row=>row.status==='completed');i++)await new Promise(resolve=>setTimeout(resolve,5));
  saved=await readOnlyFile(root);
  assert.ok(saved.sequence>previous);assert.equal(saved.last.status,'completed');
  assert.equal(saved.last.completedCount,10);assert.equal(saved.last.totalCount,10);
  assert.ok(accepted.every(row=>row.shopId==='11'&&row.shopName==='水物语'));
  assert.ok(accepted.some(row=>row.status==='completed'));
  await restarted.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:4,total:10});
  saved=await readOnlyFile(root);assert.equal(saved.last.status,'completed');assert.equal(saved.last.completedCount,10);
  restarted.close();
});

test('旧版结算后仍等待的店铺只纠正一次展示，原 46/50 与回执不变，正常恢复仍可继续',async t=>{
  const root=await temp(t),store=memoryStore(),sent=[];
  const options={store,directoryFor:key=>path.join(root,key),clientFactory:()=>({
    async storeProgress(_token,{progress}){
      sent.push(...progress);
      return {items:progress.map(item=>({...item,status:'saved'}))};
    }
  })};
  const reporter=new StoreProgressReporting(options),scope=await reporter.scope();
  const file=reporter.file(scope,task,'11');
  const view={taskId:task,accountKey,profileId:profile,status:'stopped',finishedAt:'2026-12-13T06:54:22Z',
    targets:[{shopId:'11'}],counts:{11:{success:40,failed:6,queued:4}}};
  store.data.remoteTaskViews={[task]:view};
  const baseline=structuredClone(store.data);
  const row={scope,sequence:632,pending:null,last:{shopName:'测试店',completedCount:46,totalCount:50,status:'waiting'}};
  await reporter.mutate(file,()=>row);
  await reporter.tick();await reporter.tick();
  await new StoreProgressReporting(options).tick();
  assert.deepEqual(sent.map(r=>[r.status,r.completedCount,r.totalCount,r.sequence]),[['paused',46,50,633]]);
  assert.deepEqual(store.data,baseline);
  assert.equal((await readOnlyFile(root)).pending,null);
  store.data.remote.activeTasks={[task]:{taskId:task}};
  await reporter.progress(task,{phase:'publish',shopId:'11',completed:47,total:50});
  await reporter.close();
  const next=await readOnlyFile(root);
  assert.equal(next.sequence,634);assert.equal(next.last.status,'working');assert.equal(next.last.completedCount,47);
});

test('旧版结算修正跳过在途、证据不足、身份变化、待发送和冲突记录',async t=>{
  const root=await temp(t),store=memoryStore(),sent=[];
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    clientFactory:()=>({async storeProgress(_token,{progress}){sent.push(...progress);return {items:[]};}})});
  const scope=await reporter.scope(),file=reporter.file(scope,task,'11');
  const view={taskId:task,accountKey,profileId:profile,targets:[{shopId:'11'}],status:'attention',finishedAt:new Date().toISOString()};
  const row={scope,sequence:30,pending:null,last:{shopName:'店',completedCount:46,totalCount:50,status:'waiting'}};
  for(const patch of [{finishedAt:null},{status:'starting'},{targets:[{shopId:'19'}]},{profileId:'f'.repeat(32)},
    {accountKey:'d'.repeat(64)},{taskId:'e'.repeat(32)}]){
    store.data.remoteTaskViews={[task]:{...view,...patch}};
    await reporter.mutate(file,()=>row);await reporter.tick();
    assert.deepEqual(await readOnlyFile(root),row);
  }
  store.data.remoteTaskViews={[task]:view};
  for(const patch of [{active:{taskId:task}},{activeTasks:{[task]:{taskId:task}}}]){
    store.data.remote={...state().remote,...patch};await reporter.tick();
    assert.deepEqual(await readOnlyFile(root),row);
  }
  store.data.remote=state().remote;
  for(const patch of [{scope:{...scope,workerId:'d'.repeat(32)}},{scope:{...scope,relayBase:'https://other.example'}},
    {rejected:{status:'invalid'}},{last:{...row.last,status:'paused'}},{sequence:undefined},
    {pending:{taskId:task,shopId:'11',sequence:30,status:'waiting'}}]){
    const original={...row,...patch};await reporter.mutate(file,()=>original);await reporter.tick();
    assert.deepEqual(await readOnlyFile(root),JSON.parse(JSON.stringify(original)));
  }
  assert.deepEqual(sent.map(r=>r.status),['waiting']);
});

test('旧版结算扫描期间有新进度落盘，不回退进度；临时写失败留原记录下轮修正',async t=>{
  const root=await temp(t),store=memoryStore(),sent=[];
  let blocked=false;
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    writeAtomic:async(...args)=>{if(blocked)throw new Error('写入失败');return writeFileAtomic(...args);},
    clientFactory:()=>({async storeProgress(_token,{progress}){
      sent.push(...progress);return {items:progress.map(item=>({...item,status:'saved'}))};
    }})});
  const scope=await reporter.scope(),file=reporter.file(scope,task,'11');
  store.data.remoteTaskViews={[task]:{taskId:task,accountKey,profileId:profile,
    targets:[{shopId:'11'}],status:'attention',finishedAt:new Date().toISOString()}};
  const old={scope,sequence:8,pending:null,last:{shopName:'店',completedCount:46,totalCount:50,status:'working'}};
  const newer={...old,sequence:9,last:{...old.last,completedCount:47}};
  await reporter.mutate(file,()=>newer);
  await reporter.pauseFinished(file,old,scope,store.data.remoteTaskViews);
  assert.deepEqual(await readOnlyFile(root),newer);
  blocked=true;await reporter.tick();
  assert.deepEqual(await readOnlyFile(root),newer);assert.equal(sent.length,0);
  blocked=false;await reporter.tick();await reporter.tick();
  assert.deepEqual(sent.map(r=>[r.status,r.completedCount,r.sequence]),[['paused',47,10]]);
});

test('a late acknowledgement never discards a newer store snapshot',async t=>{
  const root=await temp(t),store=memoryStore();let release,started;
  const waiting=new Promise(resolve=>{release=resolve;});
  const called=new Promise(resolve=>{started=resolve;});
  let requests=0;
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),clientFactory:()=>({
    async storeProgress(_token,body){
      requests++;if(requests===1){started();await waiting;}
      return {items:body.progress.map(row=>({taskId:row.taskId,shopId:row.shopId,sequence:row.sequence,status:'saved'}))};
    }
  })});
  await reporter.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:1,total:3});
  await called;
  await reporter.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:3,total:3});
  await reporter.local({id:task,shopId:'11',shopName:'水物语',status:'finished',counts:{success:3}});
  release();
  while(reporter.sending)await new Promise(resolve=>setTimeout(resolve,5));
  let saved=await readOnlyFile(root);
  assert.ok(saved.sequence>=2);assert.equal(saved.last.status,'completed');
  await reporter.flush();saved=await readOnlyFile(root);
  for(let i=0;i<100&&saved.pending;i++){await new Promise(resolve=>setTimeout(resolve,5));saved=await readOnlyFile(root);}
  assert.equal(saved.pending,null);reporter.close();
});

test('same task and store in two profiles use separate state files',async t=>{
  const root=await temp(t),store=memoryStore();
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}})});
  await reporter.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:1,total:2});
  store.data.vendor.profileId='d'.repeat(32);store.data.remote.profileId=store.data.vendor.profileId;
  await reporter.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:2,total:2});
  const names=await fs.readdir(path.join(root,accountKey,'store-progress'));
  assert.equal(names.length,2);assert.ok(names.some(name=>name.startsWith(profile)));
  assert.ok(names.some(name=>name.startsWith('d'.repeat(32))));reporter.close();
});

test('an old account task cannot report after the window changes accounts',async t=>{
  const root=await temp(t),store=memoryStore();
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}})});
  const old={profileId:profile,accountKey};
  await reporter.progress(task,{shopId:'11',shopName:'原店铺',phase:'publish',completed:1,total:2},old);
  const replacement='test.'+Buffer.from(JSON.stringify({coId:'new-company',uid:'user'})).toString('base64url')+'.test';
  const newKey=identity(replacement).key;
  store.data.vendor.secret=JSON.stringify({token:replacement});store.data.remote.accountKey=newKey;
  await reporter.progress(task,{shopId:'11',shopName:'原店铺',phase:'publish',completed:2,total:2},old);
  await reporter.tick();
  await assert.rejects(fs.stat(path.join(root,newKey,'store-progress')),{code:'ENOENT'});
  const saved=await readOnlyFile(root);assert.equal(saved.last.completedCount,1);
  assert.equal(saved.last.status,'paused');reporter.close();
});

test('closing drains in-flight disk writes and preserves unsent progress',async t=>{
  const root=await temp(t),store=memoryStore();
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}})});
  const updates=Array.from({length:20},(_,i)=>reporter.progress((i+1).toString(16).padStart(32,'0'),{
    shopId:String(100+i),shopName:'店'+i,phase:'publish',completed:1,total:5}));
  await reporter.close();await Promise.all(updates);
  const folder=path.join(root,accountKey,'store-progress');
  const names=(await fs.readdir(folder)).filter(name=>name.endsWith('.json'));assert.equal(names.length,20);
  for(const name of names){const saved=JSON.parse(await fs.readFile(path.join(folder,name),'utf8'));
    assert.equal(saved.pending.completedCount,1);assert.equal(saved.pending.totalCount,5);}
  await reporter.progress(task,{shopId:'999',phase:'publish',completed:1,total:2});
  assert.equal((await fs.readdir(folder)).filter(name=>name.endsWith('.json')).length,20);
});

test('a partially processed or uncertain store is never reported as completed',async t=>{
  const root=await temp(t),store=memoryStore();
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}})});
  await reporter.progress(task,{shopId:'11',shopName:'完成的店',phase:'publish',completed:2,total:2});
  await reporter.progress(task,{shopId:'12',shopName:'待确认的店',phase:'publish',completed:1,total:2,uncertain:1,deferred:0});
  await reporter.task({taskId:task,targets:[{shopId:'11'},{shopId:'12'}],outcome:{status:'stopped',tasks:[
    {shopId:'11',shopName:'完成的店',status:'success'},
    {shopId:'12',shopName:'待确认的店',status:'uncertain'}]}});
  const folder=path.join(root,accountKey,'store-progress');
  const first=JSON.parse(await fs.readFile(path.join(folder,profile+'-'+task+'-11.json'),'utf8'));
  const second=JSON.parse(await fs.readFile(path.join(folder,profile+'-'+task+'-12.json'),'utf8'));
  assert.equal(first.last.status,'completed');assert.equal(second.last.status,'paused');
  assert.equal(second.last.completedCount,1);assert.equal(second.last.totalCount,2);reporter.close();
});

test('Windows 临时占用进度文件时，重试后保存店铺终态',async t=>{
  const root=await temp(t),store=memoryStore();let remaining=2,attempts=0;
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),waitBeforeRetry:async()=>{},
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}}),
    writeAtomic:async(file,data,options)=>{
      if(JSON.parse(data).last.status==='paused'){
        attempts++;
        if(remaining-->0)throw Object.assign(new Error('文件暂时被占用'),{code:'EPERM'});
      }
      return writeFileAtomic(file,data,options);
    }});
  await reporter.progress(task,{shopId:'12',shopName:'待确认的店',phase:'publish',completed:1,total:2,uncertain:1,deferred:0});
  await reporter.task({taskId:task,targets:[{shopId:'12'}],outcome:{status:'stopped',tasks:[{shopId:'12',status:'uncertain'}]}});
  const saved=await readOnlyFile(root);
  assert.equal(attempts,3);assert.equal(saved.last.status,'paused');assert.equal(saved.pending.status,'paused');
  await reporter.close();
});

test('进度持续写入失败时保留其他店结果，并在后续巡检恢复后补写',async t=>{
  const root=await temp(t),store=memoryStore();let fail=true,now=Date.now();
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),now:()=>now,waitBeforeRetry:async()=>{},
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}}),
    writeAtomic:async(file,data,options)=>{
      if(fail&&file.endsWith('-12.json')&&JSON.parse(data).last.status==='paused')
        throw Object.assign(new Error('文件仍被占用'),{code:'EPERM'});
      return writeFileAtomic(file,data,options);
    }});
  await reporter.progress(task,{shopId:'11',phase:'publish',completed:2,total:2});
  await reporter.progress(task,{shopId:'12',phase:'publish',completed:1,total:2,uncertain:1,deferred:0});
  const outcome={status:'stopped',tasks:[{shopId:'11',status:'success'},{shopId:'12',status:'uncertain'}]};
  await assert.rejects(reporter.task({taskId:task,targets:[{shopId:'11'},{shopId:'12'}],outcome}),{code:'EPERM'});
  const folder=path.join(root,accountKey,'store-progress');
  const read=async shop=>JSON.parse(await fs.readFile(path.join(folder,profile+'-'+task+'-'+shop+'.json'),'utf8'));
  assert.equal((await read('11')).last.status,'completed');
  assert.equal((await read('12')).last.status,'working');
  fail=false;now+=12000;await reporter.tick();
  const recovered=await read('12');
  assert.equal(recovered.last.status,'paused');assert.equal(reporter.active.size,0);
  now+=12000;await reporter.tick();
  assert.equal((await read('12')).sequence,recovered.sequence);
  await reporter.close();
});

test('终态补写期间收到新的运行进度，不会误删新状态',async t=>{
  const root=await temp(t),store=memoryStore();let fail=true,block=false,now=Date.now(),release,started;
  const waiting=new Promise(resolve=>{release=resolve;});
  const called=new Promise(resolve=>{started=resolve;});
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),now:()=>now,waitBeforeRetry:async()=>{},
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}}),
    writeAtomic:async(file,data,options)=>{
      if(JSON.parse(data).last.status==='paused'){
        if(fail)throw Object.assign(new Error('文件暂时被占用'),{code:'EPERM'});
        if(block){block=false;started();await waiting;}
      }
      return writeFileAtomic(file,data,options);
    }});
  await reporter.progress(task,{shopId:'12',phase:'publish',completed:1,total:3});
  await assert.rejects(reporter.task({taskId:task,targets:[{shopId:'12'}],outcome:{status:'stopped',tasks:[{shopId:'12',status:'uncertain'}]}}),{code:'EPERM'});
  fail=false;block=true;now+=12000;
  const ticking=reporter.tick();await called;
  await reporter.progress(task,{shopId:'12',phase:'publish',completed:2,total:3});
  release();await ticking;
  assert.equal(reporter.active.size,1);
  now+=12000;await reporter.tick();
  const saved=await readOnlyFile(root);
  assert.equal(saved.last.status,'working');assert.equal(saved.last.completedCount,2);
  await reporter.close();
});

test('终态补写期间同店新终态写入失败，仍保留后续重试',async t=>{
  const root=await temp(t),store=memoryStore();let phase='fail',now=Date.now(),release,started;
  const waiting=new Promise(resolve=>{release=resolve;});
  const called=new Promise(resolve=>{started=resolve;});
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),now:()=>now,waitBeforeRetry:async()=>{},
    clientFactory:()=>({async storeProgress(){throw new Error('offline');}}),
    writeAtomic:async(file,data,options)=>{
      if(JSON.parse(data).last.status==='paused'){
        if(phase==='fail')throw Object.assign(new Error('文件暂时被占用'),{code:'EPERM'});
        if(phase==='block'){phase='fail';started();await waiting;}
      }
      return writeFileAtomic(file,data,options);
    }});
  await reporter.progress(task,{shopId:'12',phase:'publish',completed:1,total:3});
  await assert.rejects(reporter.task({taskId:task,targets:[{shopId:'12'}],outcome:{status:'stopped',tasks:[{shopId:'12',status:'uncertain'}]}}),{code:'EPERM'});
  phase='block';now+=12000;const ticking=reporter.tick();await called;
  const active=[...reporter.active.values()][0],revision=active.revision;
  const next=reporter.local({id:task,shopId:'12',shopName:'更新后的名称',status:'attention'}).then(()=>null,error=>error);
  for(let i=0;i<100&&active.revision===revision;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.ok(active.revision>revision);
  release();await ticking;
  assert.equal((await next).code,'EPERM');assert.equal(reporter.active.size,1);
  phase='ok';now+=12000;await reporter.tick();
  const saved=await readOnlyFile(root);
  assert.equal(saved.last.status,'paused');assert.equal(saved.last.shopName,'更新后的名称');assert.equal(reporter.active.size,0);
  await reporter.close();
});

test('fifty independent stores survive outages, stopping one and adding another',async t=>{
  const root=await temp(t),store=memoryStore();let now=Date.parse('2026-12-05T00:00:00Z'),online=false;
  const received=[];
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),now:()=>now,
    clientFactory:()=>({async storeProgress(_token,body){
      if(!online)throw new Error('offline');received.push(...body.progress);
      return {items:body.progress.map(row=>({taskId:row.taskId,shopId:row.shopId,sequence:row.sequence,status:'saved'}))};
    }})});
  const id=i=>i.toString(16).padStart(32,'0');
  await Promise.all(Array.from({length:50},(_,i)=>reporter.progress(id(i+1),{
    shopId:String(100+i),shopName:'店'+i,phase:'publish',completed:i%3,total:10})));
  await reporter.local({id:id(1),shopId:'100',shopName:'店0',status:'stopped'});
  await reporter.progress(id(51),{shopId:'150',shopName:'新加入的店',phase:'publish',completed:1,total:10});
  now+=12000;await reporter.tick();online=true;
  for(let i=0;i<100;i++){
    await reporter.flush();
    if(!reporter.sending&&received.length>=51)break;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  const latest=new Map(received.map(row=>[row.shopId,row]));
  assert.equal(latest.size,51);assert.equal(latest.get('100').status,'paused');
  assert.equal(latest.get('150').shopName,'新加入的店');
  for(let i=1;i<50;i++){
    const row=latest.get(String(100+i));assert.equal(row.taskId,id(i+1));
    assert.equal(row.shopName,'店'+i);assert.equal(row.status,'working');
    assert.equal(row.completedCount,i%3);assert.equal(row.totalCount,10);
  }
  reporter.close();
});

test('a backlog of denied stores cannot starve a different store',async t=>{
  const root=await temp(t),store=memoryStore();let online=false;const received=[];
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    clientFactory:()=>({async storeProgress(_token,body){
      if(!online)throw new Error('offline');received.push(...body.progress);
      return {items:body.progress.map(row=>({taskId:row.taskId,shopId:row.shopId,sequence:row.sequence,
        status:row.shopId==='9999'?'saved':'denied'}))};
    }})});
  const id=i=>i.toString(16).padStart(32,'0');
  await Promise.all(Array.from({length:101},(_,i)=>reporter.progress(id(i+1),{
    shopId:String(1000+i),shopName:'店'+i,phase:'publish',completed:0,total:1})));
  await reporter.progress(id(102),{shopId:'9999',shopName:'可用店',phase:'publish',completed:0,total:1});
  while(reporter.sending)await new Promise(resolve=>setTimeout(resolve,5));
  online=true;
  for(let i=0;i<10&&!received.some(row=>row.shopId==='9999');i++){
    await reporter.flush();while(reporter.sending)await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.ok(received.some(row=>row.shopId==='9999'));await reporter.close();
});

test('manual and AI task snapshots reach the real isolated relay contract', {timeout:15000},async t=>{
  const root=await temp(t),database=path.join(root,'relay.sqlite3');
  const child=spawn('python',['-B','tests/fixtures/receipt-relay.py',database,'11','12'],
    {windowsHide:true,stdio:['ignore','pipe','inherit']});
  t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}});
  const reader=createInterface({input:child.stdout});
  const [line]=await once(reader,'line');const fixture=JSON.parse(line);reader.close();
  const store=memoryStore();store.data.cloud.base='https://example.test';
  store.data.remote.workerId=fixture.workerId;store.data.remote.workerToken=fixture.workerToken;
  const reporter=new StoreProgressReporting({store,directoryFor:key=>path.join(root,key),
    clientFactory:()=>new RemoteClient(`http://127.0.0.1:${fixture.port}/listing-api/v1`,{allowLoopbackHttp:true})});
  t.after(()=>reporter.close());
  const aiTask='d'.repeat(32);
  await reporter.progress(task,{shopId:'11',shopName:'水物语',phase:'publish',completed:3,total:3});
  await reporter.local({id:task,shopId:'11',shopName:'水物语',status:'finished'});
  await reporter.progress(aiTask,{shopId:'12',shopName:'另一家店',phase:'publish',completed:2,total:5});
  await reporter.task({taskId:aiTask,targets:[{shopId:'12'}],outcome:{status:'stopped',tasks:[
    {shopId:'12',shopName:'另一家店',status:'uncertain'}]}});
  const query="import json,sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(json.dumps([json.loads(r[0]) for r in c.execute('select body from listing_progress_outbox')]))";
  const run=promisify(execFile);let rows=[];
  for(let i=0;i<100;i++){
    await reporter.flush();
    const result=await run('python',['-B','-c',query,database],{windowsHide:true});rows=JSON.parse(result.stdout);
    if(rows.some(row=>row.shopId==='jst:11'&&row.status==='completed')&&
      rows.some(row=>row.shopId==='jst:12'&&row.status==='paused'))break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  const manual=rows.find(row=>row.shopId==='jst:11'&&row.status==='completed');
  const ai=rows.find(row=>row.shopId==='jst:12'&&row.status==='paused');
  assert.ok(manual&&ai);assert.notEqual(manual.taskId,ai.taskId);
  assert.deepEqual([manual.detail.shopName,manual.detail.completedCount,manual.detail.totalCount],['水物语',3,3]);
  assert.deepEqual([ai.detail.shopName,ai.detail.completedCount,ai.detail.totalCount],['另一家店',2,5]);
  assert.equal(manual.action,'listing.progress');assert.equal(ai.action,'listing.progress');
});
