import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {EventEmitter} from 'node:events';
import {PublisherProcess} from '../src/publisher-process.js';
import {JOB_FILENAME} from '../src/account-journal.js';
import {pendingLocks} from '../src/pending.js';

const script=fileURLToPath(new URL('./fixtures/publisher-fake-child.cjs',import.meta.url));
const largeScript=fileURLToPath(new URL('./fixtures/publisher-large-result-child.mjs',import.meta.url));
const directory=()=>fs.mkdtempSync(path.join(os.tmpdir(),'publisher-worker-test-'));

test('进程退出后仍等待最后的 IPC 结果，避免误报待确认',async()=>{
  const child=new EventEmitter();child.connected=true;child.pid=42;
  child.send=message=>{
    if(message.type!=='start')return;
    queueMicrotask(()=>{
      child.emit('exit',0);
      child.emit('message',{type:'result',job:{status:'finished',tasks:[{status:'success'}]}});
      child.connected=false;child.emit('close',0);
    });
  };
  const worker=new PublisherProcess({script,directory:directory(),forkChild:()=>child});
  assert.equal((await worker.run({})).tasks[0].status,'success');
});

test('进程退出且 IPC 已断开时，即使没有 close 事件也能收尾',async()=>{
  const child=new EventEmitter();child.connected=true;child.pid=42;
  child.send=message=>{
    if(message.type!=='start')return;
    queueMicrotask(()=>{
      child.emit('exit',0);
      child.emit('message',{type:'result',job:{status:'finished',tasks:[{status:'success'}]}});
      child.connected=false;child.emit('disconnect');
    });
  };
  const worker=new PublisherProcess({script,directory:directory(),forkChild:()=>child});
  assert.equal((await worker.run({})).tasks[0].status,'success');
});

test('店铺工作进程等反馈持久保存确认，保存失败返回明确错误',async()=>{
  for(const failed of [false,true]){
    const child=new EventEmitter();child.connected=true;child.pid=42;
    let ack=null,release;const pending=new Promise(resolve=>{release=resolve});
    child.send=message=>{
      if(message.type==='start')queueMicrotask(()=>child.emit('message',{type:'check',id:17,jobKey:'x',row:{}}));
      if(message.type==='response'&&message.id===17){
        ack=message;
        queueMicrotask(()=>{child.emit('message',{type:'result',job:{status:'finished',tasks:[]}});child.connected=false;child.emit('close',0);});
      }
    };
    const worker=new PublisherProcess({script,directory:directory(),forkChild:()=>child,onCheck:async()=>{
      await pending;if(failed)throw Object.assign(new Error('上架反馈无法保存'),{code:'FEEDBACK_UNSAVED'});
    }});
    const result=worker.run({});await new Promise(resolve=>setImmediate(resolve));assert.equal(ack,null);
    release();await result;
    if(failed){assert.equal(ack.error.code,'FEEDBACK_UNSAVED');assert.equal(ack.error.beforeRequest,true);}
    else assert.equal(ack.value,true);
  }
});

test('连续多次传送大型最终结果后正常关闭工作进程',async t=>{
  const dir=directory();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(let index=0;index<12;index++){
    const worker=new PublisherProcess({script:largeScript,directory:dir});
    const job=await worker.run({});
    assert.equal(job.status,'finished');assert.equal(job.tasks.length,1000);
    assert.equal(job.tasks.at(-1).productId,'999');assert.equal(job.tasks[0].detail.length,900);
  }
});

test('店铺记录损坏时保留未知结果，不把资料误当成旧固定资料',async t=>{
  const dir=directory();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const child=new EventEmitter();child.connected=true;child.pid=42;
  child.send=message=>{
    if(message.type!=='start')return;
    const id='11111111-1111-4111-8111-111111111111',accountKey='a'.repeat(64);
    const storeDir=path.join(dir,'store-workers',id,'1');fs.mkdirSync(storeDir,{recursive:true});
    fs.writeFileSync(path.join(dir,JOB_FILENAME),JSON.stringify({id,accountKey,status:'running',workerShops:['1'],
      tasks:[{shopId:'1',productId:'douyin:12345678',status:'queued'}]}));
    fs.writeFileSync(path.join(storeDir,JOB_FILENAME),'{broken');
    queueMicrotask(()=>{child.connected=false;child.emit('close',1);});
  };
  const worker=new PublisherProcess({script,directory:dir,forkChild:()=>child});
  await assert.rejects(worker.run({}),/记录恢复失败/);
  const saved=JSON.parse(fs.readFileSync(path.join(dir,JOB_FILENAME),'utf8'));
  assert.equal(saved.tasks[0].status,'uncertain');assert.equal(saved.tasks[0].carrierUnknown,true);
  const locks=await pendingLocks({tasks:saved.tasks,cloud:{detail:async()=>{throw new Error('不应猜测');}},
    template:{coId:'1',shopShelvesParams:[{itemParam:[{itemSpuId:'old-fixed'}]}]}});
  assert.equal(locks.unknown,true);assert.deepEqual([...locks.keys],[]);
});

test('不同窗口使用不同进程，可独立同时运行',async()=>{
  const dirs=[directory(),directory()],pids=[],releases=[];
  let ready;const both=new Promise(resolve=>{ready=resolve});
  const make=index=>new PublisherProcess({script,directory:dirs[index],
    acquireCarrier:async key=>()=>releases.push(key),onProgress:data=>{pids.push(data.pid);if(pids.length===2)ready()}});
  const a=make(0),b=make(1),one=a.run({key:'a',wait:true}),two=b.run({key:'b',wait:true});
  await both;assert.equal(new Set(pids).size,2);assert.ok(pids.every(pid=>pid!==process.pid));
  a.child.send({type:'go'});b.child.send({type:'go'});
  assert.equal((await one).status,'finished');assert.equal((await two).status,'finished');
  assert.deepEqual(releases.sort(),['a','b']);
});

test('工作进程退出后释放货源，并保留待确认记录',async()=>{
  const dir=directory();let released=0;
  const worker=new PublisherProcess({script,directory:dir,acquireCarrier:async()=>()=>released++});
  await assert.rejects(worker.run({key:'shared',crash:true,directory:dir}),/意外退出/);
  assert.equal(released,1);
  assert.equal(worker.job?.tasks?.[0]?.status,'submitting');
  assert.ok(fs.existsSync(path.join(dir,JOB_FILENAME)));
});

test('工作进程遇到限频时通知对应窗口',async()=>{
  let notified=0;
  const worker=new PublisherProcess({script,directory:directory(),acquireCarrier:async()=>()=>{},onRateLimited:()=>{notified++;}});
  assert.equal((await worker.run({key:'a',limited:true})).status,'finished');
  assert.equal(notified,1);
});

test('工作进程尝试占用繁忙资料时立即得到空闲结果',async()=>{
  const worker=new PublisherProcess({script,directory:directory(),
    acquireCarrier:async()=>{throw new Error('不应等待');},tryAcquireCarrier:async()=>null});
  const job=await worker.run({key:'busy',tryOnly:true});
  assert.equal(job.status,'no-carrier');
});

test('工作进程先标记远程资料写入，确认后再释放',async()=>{
  const calls=[],release=async options=>calls.push(['release',options]);
  release.remoteLeaseId='c'.repeat(32);release.beginWrite=async()=>calls.push(['writing']);
  const worker=new PublisherProcess({script,directory:directory(),acquireCarrier:async()=>release});
  assert.equal((await worker.run({key:'a',mark:true})).status,'finished');
  assert.deepEqual(calls,[['writing'],['release',{hold:false}]]);
});

test('进程在远程资料写入后崩溃时保留占用',async()=>{
  const dir=directory(),calls=[],release=async options=>calls.push(['release',options]);
  release.beginWrite=async()=>calls.push(['writing']);
  const worker=new PublisherProcess({script,directory:dir,acquireCarrier:async()=>release});
  await assert.rejects(worker.run({key:'a',mark:true,crashAfterMark:true,directory:dir}),/意外退出/);
  assert.deepEqual(calls,[['writing'],['release',{hold:true}]]);
});

test('独立工作进程复用主进程的平台连接和请求间隔',async()=>{
  let called=0,result;
  const worker=new PublisherProcess({script,directory:directory(),acquireCarrier:async()=>()=>{},
    vendorFetch:async(url,options)=>{called++;assert.equal(url,'https://gyl.scm121.com/test');assert.equal(options.method,'GET');
      assert.ok(options.signal);return {ok:true,status:200,json:async()=>({success:true,data:{value:5}})};},
    onProgress:value=>{result=value.response;}});
  assert.equal((await worker.run({key:'a',fetch:true})).status,'finished');
  assert.equal(called,1);assert.deepEqual(result,{status:200,invalid:false,body:{success:true,data:{value:5}}});
});
