import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {createRequire,Module} from 'node:module';
import {identity} from '../src/live-fetch.js';
import {PublishingCoordinator} from '../src/coordinator.js';

const require=createRequire(import.meta.url),depsRoot=process.env.JST_DEPS_ROOT||process.cwd();
const dependencies=createRequire(path.join(depsRoot,'package.json'));
const output=dependencies('esbuild').buildSync({entryPoints:['src/workspace.js'],bundle:true,write:false,
  platform:'node',format:'cjs',target:'node20',nodePaths:[path.join(depsRoot,'node_modules')],
  external:['electron','bufferutil','utf-8-validate']}).outputFiles[0].text;
const virtual=path.join(process.cwd(),'workspace-cloud-test.cjs'),compiled=new Module(virtual);
compiled.filename=virtual;compiled.paths=Module._nodeModulePaths(depsRoot);compiled._compile(output,virtual);
const {createWorkspace}=compiled.exports;
const jobOutput=dependencies('esbuild').buildSync({entryPoints:['src/workspace-remote-jobs.js'],bundle:true,write:false,
  platform:'node',format:'cjs',target:'node20',nodePaths:[path.join(depsRoot,'node_modules')],
  external:['electron','bufferutil','utf-8-validate']}).outputFiles[0].text;
const jobModule=new Module(path.join(process.cwd(),'workspace-remote-jobs-test.cjs'));
jobModule.filename=path.join(process.cwd(),'workspace-remote-jobs-test.cjs');jobModule.paths=Module._nodeModulePaths(depsRoot);
jobModule._compile(jobOutput,jobModule.filename);const {createWorkspaceRemoteJobs}=jobModule.exports;
const profile='a'.repeat(32),worker='b'.repeat(32),token='lst_worker_'+'w'.repeat(43);
const jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
const owner=identity(jwt).key;
function fixture(options={}){
  const store={data:{bit:{port:54345,key:''},cloud:{base:'https://old.example',secret:'enc:token'},
    vendor:{profileId:profile,profileName:'窗口',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'x'})},
    remote:{base:'https://remote.example/listing-api/v1',workerId:worker,profileId:profile,accountKey:owner,
      workerToken:'enc:'+token,enabled:true},selected:{shopIds:[],shopSettings:{},freightByShop:{}}},
    encrypt:v=>'enc:'+v,decrypt:v=>String(v||'').replace(/^enc:/,''),
    async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
  const workspace=createWorkspace({store,notificationStore:store,directoryFor:()=>path.join(os.tmpdir(),'listing-empty-'+randomUUID()),
    boundProfile:{id:profile,name:'窗口'},openProfile:async()=>{},openExternal:async()=>{},claimProfile:async()=>()=>{},
    publishCoordinator:new PublishingCoordinator(),templatePath:'unused',buildPayload:()=>{},carrierPending:()=>false,
    remoteAgentOptions:options});
  return {store,workspace};
}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('连接商品库期间不能启动预检或并发切库',async()=>{
  const f=fixture(),oldFetch=globalThis.fetch;let release,entered;
  const pending=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  globalThis.fetch=async()=>{entered();await pending;return new Response(JSON.stringify({groups:[]}),{status:200});};
  try{
    const connecting=f.workspace.handlers.get('cloud-connect')({base:'https://new.example',token:'test'});
    await started;
    await assert.rejects(()=>f.workspace.handlers.get('cloud-connect')({base:'https://another.example',token:'test'}),/正在读取聚水潭登录/);
    await assert.rejects(()=>f.workspace.handlers.get('preflight')({targets:[]},{sender:{}}),/正在读取聚水潭登录/);
    assert.equal(f.store.data.cloud.base,'https://old.example');
    release();await connecting;assert.equal(f.store.data.cloud.base,'https://new.example');
  }finally{release();f.workspace.closeRemote();globalThis.fetch=oldFetch;}
});

test('远程预检以派单时的商品库为准',async()=>{
  const f=fixture();
  try{
    await assert.rejects(()=>f.workspace.handlers.get('preflight')({saleType:1,expectedLibraryBase:'https://other.example',
      targets:[{shopId:'123',groupId:'12345678-1234-1234-1234-123456789012',freightId:'77'}]},
      {remoteTask:true,sender:{isDestroyed:()=>false,send:()=>{}}}),/商品库已变更，任务未提交/);
    assert.equal(f.store.data.cloud.base,'https://old.example');
  }finally{f.workspace.closeRemote();}
});

test('追加到其他店铺的执行器前核对它的商品库',async()=>{
  let authCalls=0,released=0;
  const current={add(){throw new Error('不得执行');}},context={current,cloud:{base:'https://other.example'},
    vendor:{profileId:'b'.repeat(32)}};
  const jobs=createWorkspaceRemoteJobs({getContext:()=>context,getRunner:()=>current,
    extraJobs:new Map(),publishCoordinator:{waitForShops:async()=>()=>{released++;}},vendorAuth:async()=>{authCalls++;}});
  const task={taskId:'c'.repeat(32),payload:{saleType:1,expectedLibraryBase:'https://original-library.example',
    targets:[{shopId:'123',groupId:'12345678-1234-1234-1234-123456789012',freightId:'77'}]}};
  await assert.rejects(()=>jobs.appendRemote(task,{},new AbortController().signal),/商品库已变更，任务未提交/);
  assert.equal(authCalls,0);assert.equal(released,1);
});

for(const phase of ['heartbeat','isReady','claim'])test(`远程${phase}在途时不允许切换商品库`,async()=>{
  let release,entered;const pending=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  const hold=async()=>{entered();await pending;};
  const client={heartbeat:async()=>{if(phase==='heartbeat')await hold();return {};},
    claim:async()=>{if(phase==='claim')await hold();return {task:null};}};
  const f=fixture({clientFactory:()=>client,isReady:async()=>{if(phase==='isReady')await hold();return true;},
    catalogMs:Number.MAX_SAFE_INTEGER});
  try{
    f.workspace.startRemote({isDestroyed:()=>false,send:()=>{}});
    await Promise.race([started,wait(5000).then(()=>{throw new Error('远程阶段未启动');})]);
    await assert.rejects(()=>f.workspace.handlers.get('cloud-connect')({base:'https://new.example',token:'test'}),/远程任务连接处理中/);
    assert.equal(f.store.data.cloud.base,'https://old.example');
  }finally{release();await wait(20);f.workspace.closeRemote();}
});
