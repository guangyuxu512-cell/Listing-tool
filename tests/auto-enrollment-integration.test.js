import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {AutoEnrollment} from '../src/auto-enrollment.js';
import {RemoteClient,normalizeRemoteBase} from '../src/remote-client.js';
import {identity} from '../src/live-fetch.js';

test('自动接入真实本地中转：多窗口令牌、任务隔离和重启',async t=>{
  const parent=path.resolve(os.tmpdir());
  const dir=fs.mkdtempSync(path.join(parent,'listing-auto-enrollment-test-'));
  const child=spawn(process.env.PYTHON||'python',['tests/fixtures/relay-test-server.py',path.join(dir,'test.sqlite3')],
    {cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe']});
  t.after(async()=>{
    if(child.exitCode===null){child.kill();await Promise.race([once(child,'exit'),new Promise(resolve=>setTimeout(resolve,2000))]);}
    const resolved=path.resolve(dir);
    if(path.dirname(resolved)!==parent||!path.basename(resolved).startsWith('listing-auto-enrollment-test-'))throw new Error('测试目录不安全');
    fs.rmSync(resolved,{recursive:true,force:true});
  });
  const port=await new Promise((resolve,reject)=>{
    let data='';const timer=setTimeout(()=>reject(new Error('本地中转启动超时')),10000);
    child.stdout.on('data',chunk=>{data+=chunk;if(data.includes('\n')){clearTimeout(timer);resolve(Number(data.trim()));}});
    child.once('error',reject);child.once('exit',code=>reject(new Error('本地中转退出 '+code)));
  });
  const origin='http://127.0.0.1:'+port,base=origin+'/listing-api/v1';
  const adminHeaders={'Content-Type':'application/json','X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),Origin:origin};
  const created=await fetch(origin+'/listing/admin/workers',{method:'POST',headers:adminHeaders,body:JSON.stringify({name:'原窗口'})});
  assert.equal(created.status,201);
  const legacy=await created.json(),client=new RemoteClient(base,{allowLoopbackHttp:true}),profile='a'.repeat(32);
  const paired=await client.pair(legacy.pairCode,profile);
  const jwt='x.'+Buffer.from(JSON.stringify({uid:'test',coId:'test'})).toString('base64url')+'.y',owner=identity(jwt).key;
  const makeStore=(id,remote)=>({data:{vendor:{profileId:id,profileName:'窗口 '+id[0],secret:'enc:'+JSON.stringify({token:jwt})},...(remote?{remote}:{})},
    encrypt:value=>'enc:'+value,decrypt:value=>String(value).replace(/^enc:/,''),async read(){return structuredClone(this.data);},
    async update(fn){fn(this.data);}});
  const root=makeStore(profile,{base,workerId:paired.workerId,profileId:profile,accountKey:owner,workerToken:'enc:'+paired.workerToken,enabled:true});
  const second=makeStore('b'.repeat(32)),third=makeStore('c'.repeat(32));
  const options={rootStore:root,anchorStores:()=>[root,second,third],
    clientFactory:value=>new RemoteClient(value,{allowLoopbackHttp:true}),
    normalizeBase:value=>normalizeRemoteBase(value,{allowLoopbackHttp:true})};
  const manager=new AutoEnrollment(options);
  const originalRemote=structuredClone(root.data.remote);
  // The already paired anchor must initialize even if no new window exists.
  assert.equal(await manager.ensureBound(root),true);
  assert.deepEqual(root.data.remote,originalRemote);
  assert.ok(root.data.remoteInstallation?.secret);
  const legacySecond=await (await fetch(origin+'/listing/admin/workers',{method:'POST',headers:adminHeaders,
    body:JSON.stringify({name:'已有绑定窗口'})})).json();
  const existingPair=await client.pair(legacySecond.pairCode,'d'.repeat(32));
  const old=makeStore('d'.repeat(32),{base,workerId:existingPair.workerId,profileId:'d'.repeat(32),
    accountKey:owner,workerToken:'enc:'+existingPair.workerToken,enabled:true});
  const prior=structuredClone(old.data.remote);
  const queued=await fetch(base+'/tasks',{method:'POST',headers:{Authorization:'Bearer '+legacySecond.aiToken,'Content-Type':'application/json'},
    body:JSON.stringify({requestId:'old-window-task-01',saleType:1,
      targets:[{shopId:'123',groupId:'12345678-1234-1234-1234-123456789012',freightId:'77',count:1}]})});
  assert.equal(queued.status,202);const oldTask=await queued.json();
  assert.equal(await manager.ensureBound(old),true);assert.deepEqual(old.data.remote,prior);
  assert.equal((await (await fetch(base+'/tasks/'+oldTask.taskId,{headers:{Authorization:'Bearer '+legacySecond.aiToken}})).json()).status,'queued');
  assert.deepEqual(await Promise.all([manager.enroll(second),manager.enroll(third)]),[true,true]);
  assert.equal(root.data.remote.workerToken,'enc:'+paired.workerToken);
  const ids=[root.data.remote.workerId,second.data.remote.workerId,third.data.remote.workerId];
  const issue=await fetch(origin+'/listing/admin/ai-tokens',{method:'POST',headers:adminHeaders,
    body:JSON.stringify({name:'测试 AI',permissions:['window.read','task.create','task.read'],windowIds:ids})});
  assert.equal(issue.status,201);const ai=await issue.json();
  const headers={Authorization:'Bearer '+ai.token,'Content-Type':'application/json'};
  const windows=await fetch(base+'/windows',{headers});assert.equal((await windows.json()).windows.length,3);
  const payload={requestId:'auto-window-test-01',saleType:1,
    targets:[{shopId:'123',groupId:'12345678-1234-1234-1234-123456789012',freightId:'77',count:1}]};
  const submitted=await fetch(base+'/windows/'+ids[1]+'/tasks',{method:'POST',headers,body:JSON.stringify(payload)});
  assert.equal(submitted.status,202);const task=await submitted.json();
  assert.equal((await client.claim(paired.workerToken,profile)).task,null);
  const claimed=await client.claim(second.decrypt(second.data.remote.workerToken),second.data.vendor.profileId);
  assert.equal(claimed.task.taskId,task.taskId);
  const wrong=await fetch(base+'/windows/'+ids[2]+'/tasks/'+task.taskId,{headers});assert.equal(wrong.status,404);
  const restarted=new AutoEnrollment(options);
  assert.equal(await restarted.enroll(second),false);
  assert.equal((await client.heartbeat(paired.workerToken,{profileId:profile})).closureVersion,undefined);
});
