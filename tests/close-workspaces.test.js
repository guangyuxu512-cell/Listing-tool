import test from 'node:test';
import assert from 'node:assert/strict';
import {closeWorkspaces} from '../src/close-workspaces.js';

test('取消关闭时不停止任何任务',async()=>{
  const actions=[];
  const item={workspace:{busy:true,stop:async()=>actions.push('stop'),closeRemote:async()=>actions.push('close')}};
  assert.equal(await closeWorkspaces({items:()=>[item],confirm:async()=>false}),false);
  assert.deepEqual(actions,[]);
});

test('关闭时先停止所有店铺，再等待本地回传写盘',async()=>{
  const actions=[];let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const first={workspace:{busy:true,async stop(){actions.push('stop-a');this.busy=false;},
    async closeRemote(){actions.push('drain-a');await pending;actions.push('drained-a');}}};
  const second={workspace:{busy:false,async stop(){actions.push('stop-b');},async closeRemote(){actions.push('drain-b');}}};
  const run=closeWorkspaces({items:()=>[first,second],confirm:async()=>true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(actions,['stop-a','stop-b','drain-a','drain-b']);
  release();assert.equal(await run,true);assert.equal(actions.at(-1),'drained-a');
});

test('确认期间新增的工作窗口也会被停止并写盘',async()=>{
  const actions=[],items=[];
  const make=name=>({workspace:{busy:true,async stop(){actions.push('stop-'+name);this.busy=false;},
    async closeRemote(){actions.push('drain-'+name);}}});
  items.push(make('a'));
  const result=await closeWorkspaces({items:()=>items,confirm:async()=>{items.push(make('b'));return true;}});
  assert.equal(result,true);assert.deepEqual(actions,['stop-a','stop-b','drain-a','drain-b']);
});

test('未落盘反馈阻止关闭，包括停止期间新产生的反馈',async()=>{
  const actions=[],item={workspace:{busy:false,hasUnstagedFeedback:true,
    async stop(){actions.push('stop');},async closeRemote(){actions.push('close');}}};
  await assert.rejects(closeWorkspaces({items:()=>[item],confirm:async()=>true}),error=>error.code==='FEEDBACK_UNSAVED');
  assert.deepEqual(actions,[]);
  item.workspace.hasUnstagedFeedback=false;
  item.workspace.stop=async()=>{actions.push('stop');item.workspace.hasUnstagedFeedback=true;};
  await assert.rejects(closeWorkspaces({items:()=>[item],confirm:async()=>true}),error=>error.code==='FEEDBACK_UNSAVED');
  assert.deepEqual(actions,['stop']);
});
