import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {sendFinalMessage} from '../src/ipc-final-message.js';

test('最终结果必须等 IPC 发送回调完成，才能关闭连接',async()=>{
  const channel=new EventEmitter();channel.connected=true;
  let callback,completed=false;
  channel.send=(_message,done)=>{callback=done;};
  const sending=sendFinalMessage(channel,{type:'result',job:{}}).then(()=>{completed=true;});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(completed,false);
  callback();await sending;assert.equal(completed,true);
  assert.equal(channel.listenerCount('disconnect'),0);
});

test('发送失败或连接中断不能误认最终结果已送达',async()=>{
  const channel=new EventEmitter();channel.connected=true;channel.send=()=>{};
  const sending=sendFinalMessage(channel,{type:'result'});
  channel.connected=false;channel.emit('disconnect');
  await assert.rejects(sending,/连接已断开/);
  assert.equal(channel.listenerCount('disconnect'),0);
  await assert.rejects(sendFinalMessage(channel,{type:'result'}),/连接已断开/);
});
