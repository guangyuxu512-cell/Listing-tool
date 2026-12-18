import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {relayGreeting} from './fixtures/local-relay.js';

test('中转未能报告端口时关闭本次模拟子进程，不拖住其他测试', {timeout:5000},async t=>{
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:['ignore','pipe','ignore']});
  t.after(()=>{if(!child.killed&&child.exitCode===null)child.kill();});
  const closed=once(child,'close');
  await assert.rejects(relayGreeting(child,50),/启动超时/);
  await closed;
  assert.ok(child.killed);
});
