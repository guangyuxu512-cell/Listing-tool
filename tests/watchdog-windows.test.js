import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {WatchdogWindows} from '../src/watchdog-windows.js';

const a='a'.repeat(32), b='b'.repeat(32);
function fixture() {
  const writes=[];
  const windows=new WatchdogWindows({directory:path.resolve('test-profile'), processId:123,
    processStartedAt:1700000000, executablePath:path.resolve('test-app.exe'),
    write:(file,data)=>writes.push({file, data:JSON.parse(data)})});
  return {windows,writes,last:()=>writes.at(-1).data};
}

test('window snapshots are isolated, non-sensitive and preserve the actual observation time', () => {
  const f=fixture();
  f.windows.register(a,'  41 号 · 店铺  '); f.windows.register(b,'15 号');
  const when='2026-12-06T00:00:00.000Z';
  assert.equal(f.windows.observe(a,'valid',when),true);
  f.windows.register(a,'41 号 · 新名称');
  assert.deepEqual(f.last().windows,[
    {profileId:a,name:'41 号 · 新名称',status:'valid',observedAt:when},
    {profileId:b,name:'15 号',status:'unknown',observedAt:null}
  ]);
  assert.deepEqual(Object.keys(f.last()).sort(),['executablePath','processId','processStartedAt','version','windows']);
  assert.deepEqual(Object.keys(f.last().windows[0]).sort(),['name','observedAt','profileId','status']);
  assert.equal(f.windows.observe(a,'expired','2026-12-05T23:59:00Z'),false);
  assert.equal(f.last().windows[0].status,'valid');
  assert.equal(f.windows.observe(a,'valid',null),false);
  assert.equal(f.windows.register('not-a-profile','x'),false);
  f.windows.remove(b);
  assert.equal(f.last().windows.length,1);
});

test('a new process starts from unknown rather than replaying old observations', () => {
  const f=fixture(); f.windows.register(a,'41 号');
  f.windows.observe(a,'valid','2026-12-06T00:00:00Z');
  const next=fixture(); next.windows.register(a,'41 号');
  assert.equal(next.last().windows[0].status,'unknown');
  assert.equal(next.last().windows[0].observedAt,null);
});
