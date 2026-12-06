import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {WatchdogActivity} from '../src/watchdog-activity.js';

const identity={directory:path.resolve('test-profile'),processId:123,processStartedAt:1700000000,
  executablePath:path.resolve('test-app.exe'),appVersion:'0.3.44',executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64)};
function fixture(previous) {
  let saved=previous; let fail=false;
  const activity=new WatchdogActivity({...identity,
    read:()=>{if(saved===undefined)throw Object.assign(new Error('missing'),{code:'ENOENT'});return saved;},
    write:(file,data)=>{if(fail)throw new Error('disk unavailable');saved=data;}});
  return {activity,get:()=>JSON.parse(saved),fail:value=>{fail=value;}};
}

test('busy is durably recorded before work and persists until the last concurrent task finishes', () => {
  const f=fixture(); const first=f.activity.begin(), second=f.activity.begin();
  assert.equal(f.get().activeCount,1);
  first(); assert.equal(f.get().activeCount,1);
  second(); assert.equal(f.get().activeCount,0); assert.equal(f.get().uncertain,false);
  second(); assert.equal(f.get().activeCount,0);
});

test('interrupted work and ambiguous results remain uncertain after a new process starts', () => {
  const f=fixture(); f.activity.begin();
  const restarted=fixture(JSON.stringify(f.get()));
  assert.equal(restarted.get().uncertain,true);
  const g=fixture(); const done=g.activity.begin(); done(true);
  assert.equal(g.get().uncertain,true);
  assert.equal(fixture(JSON.stringify(g.get())).get().uncertain,true);
});

test('a write failure blocks new work and cannot replace the last busy marker with idle', () => {
  const f=fixture(); f.fail(true); assert.throws(()=>f.activity.begin(),/状态无法保存/);
  assert.equal(f.get().activeCount,0);
  f.fail(false); const done=f.activity.begin(); f.fail(true); done();
  assert.equal(f.get().activeCount,1);
  assert.equal(fixture(JSON.stringify(f.get())).get().uncertain,true);
});

test('malformed or incomplete previous process evidence is not treated as idle', () => {
  assert.equal(fixture('{bad').get().uncertain,true);
  assert.equal(fixture(JSON.stringify({version:1,activeCount:0,uncertain:false})).get().uncertain,true);
  assert.throws(()=>new WatchdogActivity({...identity,executableSha256:'bad'}),/进程身份/);
});

test('pending durable receipts keep restart blocked until confirmed; empty claims do not rescan history', () => {
  let saved, pending=false, scans=0;
  const activity=new WatchdogActivity({...identity,read:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},
    write:(_file,data)=>{saved=JSON.parse(data);},pendingWork:()=>{scans++;return pending;}});
  const initialScans=scans;
  for(let i=0;i<20;i++){const done=activity.begin({probe:true});done();}
  assert.equal(scans,initialScans);
  const done=activity.begin();pending=true;done();
  assert.equal(saved.activeCount,0);assert.equal(saved.uncertain,true);
  pending=false;activity.refresh();assert.equal(saved.uncertain,false);
});
