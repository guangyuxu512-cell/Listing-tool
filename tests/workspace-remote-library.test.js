import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceRemoteAgent} from '../src/workspace-remote.js';

test('AI 任务到达后若商品库已切换，不执行预检或上架',async()=>{
  let preflight=0,appended=0,vendorCalls=0;
  const store={async read(){return {remote:{accountKey:'a'.repeat(64)},vendor:{profileId:'b'.repeat(32)}};}};
  const agent=createWorkspaceRemoteAgent({store,cloudClient:async()=>({base:'https://new-library.example'}),
    vendorAuth:async()=>{vendorCalls++;return {accountKey:'a'.repeat(64)};},
    withVendorFetcher:async()=>{},directoryFor:()=>'',
    handlers:new Map([['preflight',async()=>{preflight++;}]]),getPrepared:()=>null,
    getSender:()=>null,isBusy:()=>false,appendRemote:async()=>{appended++;},
    recoverRemote:async()=>null,stopTask:()=>{},canClaim:()=>true,busyShops:()=>[],
    onLocalTask:()=>{},onLocalProgress:()=>{}});
  const task={taskId:'c'.repeat(32),payload:{saleType:1,expectedLibraryBase:'https://original-library.example',targets:[]}};
  await assert.rejects(()=>agent.execute(task,{signal:new AbortController().signal,onProgress:()=>{}}),/商品库已变更，任务未提交/);
  assert.equal(preflight,0);assert.equal(appended,0);assert.equal(vendorCalls,0);
});
