import test from 'node:test';
import assert from 'node:assert/strict';
import {RemoteTaskView} from '../src/remote-task-view.js';

test('迟到的旧窗口结果不能写到同店号的新窗口或覆盖已有任务',async()=>{
  const state={vendor:{profileId:'p2'},remote:{profileId:'p2',accountKey:'a2'}},events=[];
  const view=new RemoteTaskView({store:{update:async fn=>fn(state)},send:()=>events.push(1)});
  const message={taskId:'job',targets:[{shopId:'11'}],outcome:{status:'finished',tasks:[]}};
  await view.record({...message,profileId:'p1',accountKey:'a2'});
  await view.record({...message,profileId:'p2',accountKey:'a1'});
  assert.equal(state.remoteTaskViews,undefined);
  const prior={profileId:'p1',accountKey:'a1',status:'attention'};
  state.remoteTaskViews={job:prior};
  await view.record({...message,profileId:'p2',accountKey:'a2'});
  assert.equal(state.remoteTaskViews.job,prior);
  assert.equal(events.length,0);
});

test('AI 店铺任务分别显示结果，按账号和比特窗口隔离',async()=>{
  const state={vendor:{profileId:'p1'},remote:{profileId:'p1',accountKey:'a1'}},events=[];
  const store={read:async()=>structuredClone(state),update:async fn=>fn(state)};
  let current={profileId:'p1',accountKey:'a1'};
  const view=new RemoteTaskView({store,identity:async()=>current,send:(name,value)=>events.push({name,value})});
  await view.record({taskId:'job1',targets:[{shopId:'11'}]});
  view.progress('job1',{shopId:'11',completed:5,total:10});
  await view.record({taskId:'job1',targets:[{shopId:'11'}],outcome:{status:'finished',tasks:[{shopId:'11',status:'success'}]}});
  const rows=await view.list();assert.equal(rows.length,1);assert.equal(rows[0].status,'finished');
  assert.equal(rows[0].independent,true);assert.equal(rows[0].counts.success,1);
  assert.equal(events.find(event=>event.name==='publisher:store-progress').value.taskId,'job1');
  current={profileId:'p2',accountKey:'a1'};assert.deepEqual(await view.list(),[]);assert.equal(await view.item('job1'),null);
});

test('旧版 AI 多店同任务清楚标记范围，待确认只落到对应店',async()=>{
  const state={vendor:{profileId:'p1'},remote:{profileId:'p1',accountKey:'a1'}};
  const view=new RemoteTaskView({store:{read:async()=>structuredClone(state),update:async fn=>fn(state)},
    identity:async()=>({profileId:'p1',accountKey:'a1'}),send:()=>{}});
  await view.record({taskId:'job2',targets:[{shopId:'11'},{shopId:'12'}],outcome:{status:'finished',tasks:[
    {shopId:'11',status:'success'},{shopId:'12',status:'uncertain'}]}});
  const rows=await view.list();assert.equal(rows.find(row=>row.shopId==='11').status,'finished');
  assert.equal(rows.find(row=>row.shopId==='12').status,'attention');assert.ok(rows.every(row=>row.independent===false));
});
