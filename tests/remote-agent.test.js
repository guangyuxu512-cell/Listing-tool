import test from 'node:test';
import assert from 'node:assert/strict';
import {RemoteAgent,finalReport} from '../src/remote-agent.js';
import {normalizeRemoteBase} from '../src/remote-client.js';

const profile='a'.repeat(32),worker='b'.repeat(32),taskId='c'.repeat(32);
const aiToken='lst_worker_'+'w'.repeat(43),lease='lst_lease_'+'l'.repeat(43),pair='lst_pair_'+'p'.repeat(43);
const jwt=uid=>'x.'+Buffer.from(JSON.stringify({uid,coId:'company'})).toString('base64url')+'.y';
function fixture({failFirstUpdate=false,recover=null}={}){
  const store={data:{vendor:{profileId:profile,secret:'enc:'+JSON.stringify({token:jwt('user-1')})}},
    encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
    async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
  const seen={claim:0,execute:0,updates:[],sequence:0,status:'running',failed:false};
  const client={pair:async()=>({workerId:worker,profileId:profile,workerToken:aiToken}),
    heartbeat:async(_token,body)=>body.taskId?{task:{status:seen.status,requiresReview:seen.status==='attention'},sequence:seen.sequence}:{ok:true},
    claim:async()=>{seen.claim++;return {task:seen.claim===1?{taskId,lease,payload:{saleType:1,targets:[]}}:null};},
    update:async(_token,_id,body)=>{
      if(failFirstUpdate&&!seen.failed){seen.failed=true;throw new Error('断线');}
      seen.sequence=body.sequence;seen.status=body.status;seen.updates.push(body);return {status:body.status};
    }};
  const execute=async(_task,hooks)=>{seen.execute++;hooks.onProgress({phase:'publish',completed:1,total:1});
    return {status:'finished',tasks:[{shopId:'123',shopName:'店',productId:'manual:123456789',title:'商品',
      status:'success',message:'',result:{productId:'987654321',link:'https://example.test/?secret=hidden'}}]};};
  const agent=new RemoteAgent({store,execute,recover:recover||(()=>null),catalog:null,clientFactory:()=>client});
  agent.start=()=>{};
  return {store,seen,client,agent};
}

test('配对后自动领取并回传结果，凭证加密保存在本窗口',async()=>{
  const f=fixture();await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  assert.match(f.store.data.remote.workerToken,/^enc:/);assert.notEqual(f.store.data.remote.workerToken,aiToken);
  await f.agent.tick();await f.agent.execution;
  assert.equal(f.seen.execute,1);assert.equal(f.store.data.remote.active,null);
  assert.equal(f.seen.updates.at(-1).status,'completed');
  assert.equal(f.seen.updates.at(-1).results[0].result.productId,'987654321');
  assert.equal(f.seen.updates.at(-1).results[0].result.link,undefined);
});

test('结果同步断线后恢复发送，不重新执行任务',async()=>{
  const f=fixture({failFirstUpdate:true});await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  // Suppress the intermediate progress update so the failure hits the final report.
  f.agent.execute=async()=>{f.seen.execute++;return {status:'finished',tasks:[{shopId:'123',productId:'manual:123456789',status:'success'}]};};
  await f.agent.tick();await f.agent.execution;
  assert.equal(f.store.data.remote.active.final.status,'completed');assert.equal(f.seen.execute,1);
  await f.agent.tick();assert.equal(f.store.data.remote.active,null);assert.equal(f.seen.execute,1);
});

test('程序中断且没有完整本地结果时标记待核对，不自动重上',async()=>{
  const f=fixture();await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  f.store.data.remote.active={taskId,lease:f.store.encrypt(lease)};
  await f.agent.tick();
  assert.equal(f.seen.execute,0);assert.equal(f.seen.claim,0);
  assert.equal(f.seen.updates.at(-1).status,'attention');assert.equal(f.seen.updates.at(-1).requiresReview,true);
});

test('原窗口正在自动恢复时，AI 任务保持执行中，不提前回传终态',async()=>{
  const f=fixture();await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  f.store.data.remote.active={taskId,lease:f.store.encrypt(lease)};
  f.agent.busy=()=>true;
  await f.agent.tick();
  assert.equal(f.seen.updates.length,0);assert.equal(f.store.data.remote.active.taskId,taskId);
  f.agent.busy=()=>false;f.agent.recover=async()=>({status:'finished',tasks:[{shopId:'1',productId:'x',status:'success'}]});
  await f.agent.tick();assert.equal(f.seen.updates.at(-1).status,'completed');
});

test('同一浏览器切换聚水潭账号后不会沿用旧远程凭证',async()=>{
  const f=fixture();await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  f.store.data.vendor.secret='enc:'+JSON.stringify({token:jwt('another-user')});
  await f.agent.tick();assert.equal(f.seen.claim,0);assert.match(f.agent.status,/账号已变化/);
});

test('比特窗口未打开时保留任务排队，打开后才领取',async()=>{
  const f=fixture();let ready=false;f.agent.isReady=async()=>ready;
  await f.agent.pair('https://pdc.mysiyuai.top/listing-api/v1',pair);
  await f.agent.tick();assert.equal(f.seen.claim,0);assert.match(f.agent.status,/窗口未打开/);
  ready=true;await f.agent.tick();await f.agent.execution;
  assert.equal(f.seen.claim,1);assert.equal(f.seen.execute,1);
});

test('错误结果脱敏并限制远程地址',()=>{
  const report=finalReport({status:'finished',tasks:[{shopId:'1',productId:'manual:123456789',status:'uncertain',
    message:'Bearer secret pdc_abc\nCookie: session=secretcookie'}]});
  assert.equal(report.requiresReview,true);assert.doesNotMatch(report.results[0].message,/secret|pdc_abc|session=/);
  assert.throws(()=>normalizeRemoteBase('http://pdc.mysiyuai.top/listing-api/v1'),/地址无效/);
  assert.throws(()=>normalizeRemoteBase('https://pdc.mysiyuai.top/elsewhere'),/地址无效/);
});
