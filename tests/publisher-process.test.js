import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PublisherProcess} from '../src/publisher-process.js';
import {JOB_FILENAME} from '../src/account-journal.js';

const script=fileURLToPath(new URL('./fixtures/publisher-fake-child.cjs',import.meta.url));
const directory=()=>fs.mkdtempSync(path.join(os.tmpdir(),'publisher-worker-test-'));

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
