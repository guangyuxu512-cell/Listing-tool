import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {StoreRemoteAgent} from '../src/store-remote-agent.js';
import {RemoteClient,normalizeRemoteBase} from '../src/remote-client.js';
import {remoteListingHistory} from '../src/remote-listing-history.js';

const group='12345678-1234-1234-1234-123456789012';
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('两个比特窗口独立接收 AI 任务，一个窗口验证或停店不影响另一个窗口', {timeout:120000},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-two-bit-'));
  const server=spawn('python',['tests/fixtures/relay-test-server.py',path.join(dir,'relay.sqlite3')],
    {cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe']});
  t.after(()=>server.kill());
  const port=await new Promise((resolve,reject)=>{let buffer='';const timer=setTimeout(()=>reject(new Error('relay timeout')),10000);
    server.stdout.on('data',chunk=>{buffer+=chunk;if(buffer.includes('\n')){clearTimeout(timer);resolve(Number(buffer.trim()));}});
    server.once('error',reject);});
  const origin='http://127.0.0.1:'+port,base=origin+'/listing-api/v1';
  let clock=100000;const gates=new Map(),byTask=new Map(),executed=new Map();
  const window=async(label,profile)=>{
    const response=await fetch(origin+'/listing/admin/workers',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),Origin:origin},body:JSON.stringify({name:label})});
    const credentials=await response.json(),client=new RemoteClient(base,{allowLoopbackHttp:true});
    const jwt='x.'+Buffer.from(JSON.stringify({uid:label,coId:label})).toString('base64url')+'.y';
    const store={data:{vendor:{profileId:profile,secret:'enc:'+JSON.stringify({token:jwt})}},
      encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const agent=new StoreRemoteAgent({store,now:()=>clock,clientFactory:()=>client,
      normalizeBase:value=>normalizeRemoteBase(value,{allowLoopbackHttp:true}),catalog:null,canClaim:()=>true,busyShops:()=>[],
      execute:async(task,hooks)=>{
        const shop=task.payload.targets[0].shopId;byTask.set(task.taskId,shop);
        const history=remoteListingHistory({client,token:store.decrypt(store.data.remote.workerToken),profileId:profile});
        if((await history(shop,['manual:'+shop])).length)return {status:'finished',tasks:[{shopId:shop,
          productId:'manual:'+shop,status:'deferred',message:'该店商品已有共享上架记录'}]};
        executed.set(label+shop,(executed.get(label+shop)||0)+1);
        hooks.onProgress({phase:'publish',shopId:shop,total:1,completed:0});
        const result=status=>({status:'finished',tasks:[{shopId:shop,productId:'manual:'+shop,status,
          result:status==='success'?{productId:label+shop}:null}]});
        if(label==='B')return Promise.resolve(result('success'));
        return new Promise(resolve=>gates.set(task.taskId,status=>resolve(result(status))));
      },stopTask:taskId=>gates.get(taskId)?.('uncertain'),recover:async()=>null});
    agent.start=()=>{};await agent.pair(base,credentials.pairCode);
    return {agent,credentials};
  };
  const a=await window('A','a'.repeat(32)),b=await window('B','b'.repeat(32));
  t.after(()=>{for(const release of gates.values())release('failed');a.agent.close();b.agent.close();});
  const submit=async(w,shop,n)=>{
    const response=await fetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+w.credentials.aiToken},
      body:JSON.stringify({requestId:'multi-bit-'+shop+'-'+n,saleType:1,targets:[{shopId:shop,groupId:group,freightId:'77',count:1}]})});
    assert.equal(response.status,202);return response.json();
  };
  const get=async(w,id)=>fetch(base+'/tasks/'+id,{headers:{Authorization:'Bearer '+w.credentials.aiToken}});
  const at=[],bt=[];
  for(let i=0;i<20;i++){
    at.push(await submit(a,String(11000000+i),i));bt.push(await submit(b,String(22000000+i),i));
    await Promise.all([a.agent.tick(),b.agent.tick()]);await settle();
  }
  await Promise.allSettled([...b.agent.executions.values()]);
  assert.equal(a.agent.executions.size,20);
  for(const task of bt)assert.equal((await (await get(b,task.taskId)).json()).status,'completed');
  assert.equal((await get(a,bt[0].taskId)).status,404);
  const extra=await submit(b,'22999999',20);await b.agent.tick();await settle();
  await Promise.allSettled([...b.agent.executions.values()]);
  assert.equal((await (await get(b,extra.taskId)).json()).results[0].shopId,'22999999');
  const duplicate=await submit(b,'11000001',21);await b.agent.tick();
  assert.equal((await (await get(b,duplicate.taskId)).json()).status,'queued');
  const stop=await fetch(base+'/tasks/'+at[0].taskId+'/stop',{method:'POST',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+a.credentials.aiToken},body:'{}'});
  assert.equal(stop.status,200);clock+=11000;await a.agent.tick();await settle();
  await a.agent.executions.get(at[0].taskId);
  const stopped=await (await get(a,at[0].taskId)).json();
  assert.equal(stopped.results[0].status,'uncertain');assert.equal(stopped.requiresReview,false);
  const pending=await submit(b,'11000000',22);
  await b.agent.tick();await settle();await Promise.allSettled([...b.agent.executions.values()]);
  assert.equal((await (await get(b,pending.taskId)).json()).results[0].status,'deferred');
  assert.equal(executed.has('B11000000'),false);
  for(const task of at.slice(1))gates.get(task.taskId)('success');
  await Promise.allSettled([...a.agent.executions.values()]);
  for(let attempt=0;attempt<5&&Object.keys(a.agent.store.data.remote.activeTasks||{}).length;attempt++){
    await a.agent.tick();await settle();
  }
  await b.agent.tick();await settle();await Promise.allSettled([...b.agent.executions.values()]);
  const duplicateResult=await (await get(b,duplicate.taskId)).json();
  assert.equal(duplicateResult.status,'attention');assert.equal(duplicateResult.results[0].status,'deferred');
  assert.equal(executed.has('B11000001'),false);
  for(const [w,tasks] of [[a,at.slice(1)],[b,bt]])for(const task of tasks){
    const result=await (await get(w,task.taskId)).json(),shop=byTask.get(task.taskId);
    assert.equal(result.status,'completed');assert.equal(result.results[0].shopId,shop);
    assert.equal(executed.get((w===a?'A':'B')+shop),1);
  }
});
