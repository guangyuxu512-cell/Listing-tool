import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {StoreRemoteAgent} from '../src/store-remote-agent.js';
import {RemoteClient,normalizeRemoteBase} from '../src/remote-client.js';

const group='12345678-1234-1234-1234-123456789012',profile='a'.repeat(32);
const jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('AI 分两轮派发 20 店和 50 店，单品待确认不挡同店下一批或其他店', {timeout:120000},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-relay-load-'));
  const server=spawn('python',['tests/fixtures/relay-test-server.py',path.join(directory,'relay.sqlite3')],
    {cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe']});
  t.after(()=>server.kill());
  const port=await new Promise((resolve,reject)=>{let buffer='';const timer=setTimeout(()=>reject(new Error('relay timeout')),10000);
    server.stdout.on('data',chunk=>{buffer+=chunk;if(buffer.includes('\n')){clearTimeout(timer);resolve(Number(buffer.trim()));}});
    server.once('error',reject);});
  const origin='http://127.0.0.1:'+port,base=origin+'/listing-api/v1';
  const admin=await fetch(origin+'/listing/admin/workers',{method:'POST',headers:{'Content-Type':'application/json',
    'X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),Origin:origin},body:JSON.stringify({name:'窗口 A'})});
  const credentials=await admin.json(),client=new RemoteClient(base,{allowLoopbackHttp:true});
  const store={data:{vendor:{profileId:profile,secret:'enc:'+JSON.stringify({token:jwt})}},
    encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
  const releases=new Map(),executed=new Map();let failSyncId='',syncFailures=0;
  const sendUpdate=client.update.bind(client);
  client.update=async(token,id,body)=>{
    if(id===failSyncId&&body.status==='completed'&&syncFailures<3){syncFailures++;throw new Error('模拟回传断线');}
    return sendUpdate(token,id,body);
  };
  const agent=new StoreRemoteAgent({store,clientFactory:()=>client,
    normalizeBase:value=>normalizeRemoteBase(value,{allowLoopbackHttp:true}),catalog:null,canClaim:()=>true,busyShops:()=>[],
    execute:(task,hooks)=>new Promise(resolve=>{
      const shop=task.payload.targets[0].shopId;
      executed.set(shop,(executed.get(shop)||0)+1);
      hooks.onProgress({phase:'publish',shopId:shop,total:1,completed:0});
      const productId=String(Number(shop)+100000000*executed.get(shop));
      const finish=status=>resolve({status:'finished',tasks:[{shopId:shop,shopName:'店'+shop,
        productId,title:'商品'+shop,status,message:status==='success'?'':'模拟错误',
        result:status==='success'?{productId:String(Number(shop)+200000000)}:null}]});
      if(executed.get(shop)>1)finish('success');
      else releases.set(shop,finish);
    }),recover:async()=>null});
  t.after(()=>{for(const release of releases.values())release('failed');agent.close();});
  agent.start=()=>{};await agent.pair(base,credentials.pairCode);
  const submit=async(shop,n)=>{
    const response=await fetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+credentials.aiToken},
      body:JSON.stringify({requestId:'load-task-'+String(n).padStart(4,'0'),saleType:1,
        targets:[{shopId:shop,groupId:group,freightId:'77',count:1}]})});
    assert.equal(response.status,202);return response.json();
  };
  const get=async id=>await (await fetch(base+'/tasks/'+id,{headers:{Authorization:'Bearer '+credentials.aiToken}})).json();
  const tasks=[];
  for(const [start,end] of [[0,20],[20,50]]){
    for(let i=start;i<end;i++)tasks.push(await submit(String(10000000+i),i));
    for(let i=start;i<end;i++){await agent.tick();await settle();}
    assert.equal(agent.executions.size,end);
  }
  const extra=await submit('10000050',50),same=await submit('10000004',51);
  await agent.tick();assert.equal((await get(extra.taskId)).status,'queued');
  failSyncId=tasks[1].taskId;
  for(let i=0;i<10;i++)releases.get(String(10000000+i))(i===3?'failed':i===4?'uncertain':'success');
  await Promise.allSettled(tasks.slice(0,10).map(row=>agent.executions.get(row.taskId)).filter(Boolean));
  assert.equal(syncFailures,1);assert.equal(store.data.remote.activeTasks[failSyncId].final.status,'completed');
  assert.equal(executed.get('10000001'),1);
  await agent.tick();await settle();
  assert.equal((await get(tasks[1].taskId)).status,'running');
  assert.equal((await get(extra.taskId)).status,'running');
  assert.equal((await get(same.taskId)).status,'queued');
  for(let i=10;i<50;i++)releases.get(String(10000000+i))('success');
  releases.get('10000050')('success');
  await Promise.allSettled([...agent.executions.values()]);
  // The real agent retries on a timer. Give transient connection failures a
  // bounded opportunity to recover instead of assuming immediate delivery.
  for(let attempt=0;attempt<40&&Object.keys(store.data.remote.activeTasks||{}).length;attempt++){
    await agent.tick();await settle();
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(syncFailures,3);
  await agent.tick();await settle();await Promise.allSettled([...agent.executions.values()]);
  for(let i=0;i<50;i++){
    const result=await get(tasks[i].taskId),shop=String(10000000+i);
    assert.equal(result.status,i===3||i===4?'attention':'completed',`店铺 ${shop}`);
    assert.equal(result.results[0].shopId,shop);assert.equal(executed.get(shop),i===4?2:1);
    if(i===4){assert.equal(result.requiresReview,false);assert.equal(result.results[0].status,'uncertain');}
  }
  const last=await get(extra.taskId);assert.equal(last.status,'completed');assert.equal(last.results[0].shopId,'10000050');
  const next=await get(same.taskId);
  assert.equal(next.status,'completed');assert.equal(next.results[0].productId,'210000004');
});
