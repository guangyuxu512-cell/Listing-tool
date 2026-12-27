import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspaceRemoteAgent} from '../src/workspace-remote.js';

test('单店运费授权过期不影响同窗其他店，相同原因不刷屏，授权恢复后能重新读取',async()=>{
  const accountKey='a'.repeat(64),profileId='b'.repeat(32),base='https://library.example',errors=[];
  const state={remote:{accountKey,profileId},vendor:{profileId},cloud:{base},selected:{shopIds:[]}};
  let renewed=false;
  const agent=createWorkspaceRemoteAgent({
    store:{async read(){return state;}},vendorAuth:async()=>({accountKey,token:'test',gwfp:'test'}),
    cloudClient:async()=>({base,groups:async()=>[]}),listAvailableShops:async()=>['11','22'].map(id=>({id,enabled:true})),
    onFreightIssue:issue=>errors.push(issue),withVendorFetcher:async(_auth,callback)=>callback(async url=>
      Response.json(!renewed&&new URL(url).searchParams.get('shopId')==='11'
        ?{success:false,code:9088,msg:'店铺授权已过期 secret-text'}
        :{success:true,data:{expressTemplateDetailVOS:[{id:'100',templateName:'普通'}]}}))});
  for(let i=0;i<2;i++)assert.deepEqual(Object.keys((await agent.catalog()).freights),['22']);
  assert.equal(errors.length,1);assert.equal(errors[0].shopId,'11');
  assert.doesNotMatch(JSON.stringify(errors),/secret-text/);
  renewed=true;
  assert.deepEqual(Object.keys((await agent.catalog()).freights),['11','22']);
});

test('追加任务仍在运行时，结束的首店不会因迟到的验证消息重报等待',async()=>{
  const accountKey='a'.repeat(64),events=[],progress=[];
  const ui={isDestroyed:()=>false,send:name=>events.push(name)};
  let first;
  const agent=createWorkspaceRemoteAgent({
    store:{async read(){return {remote:{accountKey}};}},vendorAuth:async()=>({accountKey}),
    getSender:()=>ui,isBusy:()=>false,getPrepared:()=>({accountKey}),
    handlers:new Map([
      ['preflight',async()=>({results:[{shopId:'11',reports:[{id:'10000000',issues:[]}]}]})],
      ['start',async(_input,{sender})=>{
        first=sender;
        sender.send('publisher:progress',{phase:'publish',shopId:'11',completed:46,total:50});
        sender.send('publisher:finished',{status:'stopped',tasks:[]});
        sender.send('publisher:verification',{state:'waiting'});
        return {started:true};
      }]
    ])
  });
  const result=await agent.execute({taskId:'c'.repeat(32),payload:{targets:[{shopId:'11'}]}},
    {onProgress:value=>progress.push(value)});
  first.send('publisher:verification',{state:'resolved'});
  assert.equal(result.status,'stopped');
  assert.deepEqual(progress.map(r=>r.completed),[46]);
  assert.ok(!events.includes('publisher:verification'));
});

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

test('读取店铺期间商品库切换，不上报过期的窗口资料',async()=>{
  let release;const wait=new Promise(resolve=>{release=resolve;});
  const state={remote:{accountKey:'a'.repeat(64),profileId:'b'.repeat(32)},vendor:{profileId:'b'.repeat(32)},
    cloud:{base:'https://original-library.example'},selected:{shopIds:[]}};
  const store={async read(){return structuredClone(state);}};
  const agent=createWorkspaceRemoteAgent({store,cloudClient:async()=>({base:'https://original-library.example',groups:async()=>{await wait;return [];}}),
    vendorAuth:async()=>({accountKey:'a'.repeat(64)}),withVendorFetcher:async(_auth,callback)=>callback(()=>{}),
    listAvailableShops:async()=>[],directoryFor:()=>'',handlers:new Map(),getPrepared:()=>null,getSender:()=>null,
    isBusy:()=>false,appendRemote:async()=>{},recoverRemote:async()=>null,stopTask:()=>{},canClaim:()=>true,
    busyShops:()=>[],onLocalTask:()=>{},onLocalProgress:()=>{}});
  const request=agent.catalog();
  await new Promise(resolve=>setImmediate(resolve));
  state.cloud.base='https://new-library.example';release();
  await assert.rejects(request,/商品库已变化/);
});

test('等待账号认证时商品库切换，不追加或预检任务',async()=>{
  let release,entered;const waiting=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  let base='https://original-library.example',appended=0,preflight=0;
  const store={async read(){return {remote:{accountKey:'a'.repeat(64)},vendor:{profileId:'b'.repeat(32)}};}};
  const agent=createWorkspaceRemoteAgent({store,cloudClient:async()=>({base}),
    vendorAuth:async()=>{entered();await waiting;return {accountKey:'a'.repeat(64)};},
    withVendorFetcher:async()=>{},directoryFor:()=>'',handlers:new Map([['preflight',async()=>{preflight++;}]]),
    getPrepared:()=>null,getSender:()=>null,isBusy:()=>false,appendRemote:async()=>{appended++;},
    recoverRemote:async()=>null,stopTask:()=>{},canClaim:()=>true,busyShops:()=>[],onLocalTask:()=>{},onLocalProgress:()=>{}});
  const task={taskId:'c'.repeat(32),payload:{expectedLibraryBase:base,targets:[]}};
  const request=agent.execute(task,{signal:new AbortController().signal,onProgress:()=>{}});
  await started;base='https://new-library.example';release();
  await assert.rejects(request,/商品库已变更，任务未提交/);
  assert.equal(appended,0);assert.equal(preflight,0);
});

test('切换商品库期间领取的任务等待切换结束并核对原库',async()=>{
  let base='https://original-library.example',connecting=true,appended=0;
  const store={async read(){return {remote:{accountKey:'a'.repeat(64)},vendor:{profileId:'b'.repeat(32)}};}};
  const agent=createWorkspaceRemoteAgent({store,cloudClient:async()=>({base}),
    vendorAuth:async()=>({accountKey:'a'.repeat(64)}),withVendorFetcher:async()=>{},directoryFor:()=>'',
    handlers:new Map(),getPrepared:()=>null,getSender:()=>null,isBusy:()=>connecting,isConnecting:()=>connecting,
    appendRemote:async()=>{appended++;},recoverRemote:async()=>null,stopTask:()=>{},canClaim:()=>true,
    busyShops:()=>[],onLocalTask:()=>{},onLocalProgress:()=>{}});
  const task={taskId:'c'.repeat(32),payload:{expectedLibraryBase:base,targets:[]}};
  const request=agent.execute(task,{signal:new AbortController().signal,onProgress:()=>{}});
  await new Promise(resolve=>setTimeout(resolve,30));assert.equal(appended,0);
  base='https://new-library.example';connecting=false;
  await assert.rejects(request,/商品库已变更，任务未提交/);assert.equal(appended,0);
});
