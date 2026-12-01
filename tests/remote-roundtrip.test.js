import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {RemoteAgent} from '../src/remote-agent.js';
import {RemoteClient,normalizeRemoteBase} from '../src/remote-client.js';
import {RemoteCarrierLock} from '../src/remote-carrier-lock.js';

async function server(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-relay-test-'));
  const child=spawn('python',['tests/fixtures/relay-test-server.py',path.join(dir,'test.sqlite3')],
    {cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe']});
  const port=await new Promise((resolve,reject)=>{
    let data='';const timer=setTimeout(()=>reject(new Error('本地服务启动超时')),10000);
    child.stdout.on('data',chunk=>{data+=chunk;if(data.includes('\n')){clearTimeout(timer);resolve(Number(data.trim()));}});
    child.once('error',reject);child.once('exit',code=>reject(new Error('本地服务提前退出 '+code)));
  });
  return {child,origin:'http://127.0.0.1:'+port};
}

test('本地 AI 提交、对应窗口领取并返回逐商品结果',async()=>{
  const {child,origin}=await server();
  try{
    const admin=await fetch(origin+'/listing/admin/workers',{method:'POST',
      headers:{'Content-Type':'application/json','X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),'Origin':origin},
      body:JSON.stringify({name:'测试窗口'})});
    assert.equal(admin.status,201);const credentials=await admin.json();
    const profile='a'.repeat(32),payload=Buffer.from(JSON.stringify({uid:'test',coId:'test'})).toString('base64url');
    const store={data:{vendor:{profileId:profile,secret:'enc:'+JSON.stringify({token:'x.'+payload+'.y'})}},
      encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    let executed=0;
    const agent=new RemoteAgent({store,clientFactory:base=>new RemoteClient(base,{allowLoopbackHttp:true}),
      normalizeBase:base=>normalizeRemoteBase(base,{allowLoopbackHttp:true}),catalog:null,recover:async()=>null,
      execute:async(task,hooks)=>{executed++;assert.equal(task.payload.saleType,1);hooks.onProgress({phase:'publish',completed:1,total:1});
        return {status:'finished',tasks:[{shopId:'123',shopName:'测试店',productId:'manual:123456789',title:'商品',status:'success',
          result:{productId:'987654321'}}]};}});
    agent.start=()=>{};
    const base=origin+'/listing-api/v1';await agent.pair(base,credentials.pairCode);
    const input={requestId:'request-local-001',saleType:1,targets:[{shopId:'123',
      groupId:'12345678-1234-1234-1234-123456789012',freightId:'77',count:1}]};
    const submitted=await fetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',
      Authorization:'Bearer '+credentials.aiToken},body:JSON.stringify(input)});
    assert.equal(submitted.status,202);const task=await submitted.json();
    await agent.tick();await agent.execution;
    const response=await fetch(base+'/tasks/'+task.taskId,{headers:{Authorization:'Bearer '+credentials.aiToken}});
    const result=await response.json();
    assert.equal(result.status,'completed');assert.equal(result.results[0].result.productId,'987654321');assert.equal(executed,1);
    const repeat=await fetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',
      Authorization:'Bearer '+credentials.aiToken},body:JSON.stringify(input)});
    assert.equal(repeat.status,200);assert.equal((await repeat.json()).taskId,task.taskId);
  }finally{child.kill();}
});

test('两个已配对窗口跨进程协调资料，断线待确认后只恢复原占用',async()=>{
  const {child,origin}=await server();
  try{
    const base=origin+'/listing-api/v1',client=new RemoteClient(base,{allowLoopbackHttp:true});
    async function pair(name,profileId){
      const response=await fetch(origin+'/listing/admin/workers',{method:'POST',
        headers:{'Content-Type':'application/json','X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),'Origin':origin},
        body:JSON.stringify({name})});
      const created=await response.json(),paired=await client.pair(created.pairCode,profileId);
      return new RemoteCarrierLock({client,token:paired.workerToken,profileId,accountKey:'c'.repeat(64)});
    }
    const a=await pair('窗口一','a'.repeat(32)),b=await pair('窗口二','b'.repeat(32));
    const first=await a.acquire('same-carrier');await first.beginWrite();
    assert.equal(await b.acquire('same-carrier',{tryOnly:true}),null);
    await first({hold:true});
    assert.equal(await b.acquire('same-carrier',{tryOnly:true}),null);
    await a.releaseConfirmed(first.remoteLeaseId);
    const second=await b.acquire('same-carrier',{tryOnly:true});assert.ok(second);
    await a.releaseConfirmed(first.remoteLeaseId);
    assert.equal(await a.acquire('same-carrier',{tryOnly:true}),null);
    await second();
  }finally{child.kill();}
});
