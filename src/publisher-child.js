import path from 'node:path';
import {CloudClient,withRequestSignal} from './cloud.js';
import {VendorSession} from './vendor.js';
import {VendorApi} from './vendor-api.js';
import {PublisherRunner} from './publisher.js';
import {runEngine,conversionEngine} from './engine-run.js';
import {runSliderWorker} from './slider-run.js';
import {applySaleType} from './sale-mode.js';
import {createVendorPacer,retryableRead} from './vendor-pacer.js';
import {ParallelStoreRunner} from './parallel-store-runner.js';
import {ConversionQueue} from './conversion-queue.js';
import {ProductBatchCache} from './product-batch-cache.js';
import {SharedProductChecks} from './shared-product-checks.js';
import {reconcileUncertain} from './task-outcome.js';
import {sameAccount} from './pending.js';
import {AccountSupervisor,StoreSlots} from './account-supervisor.js';
import {isSharedAccountStop} from './job-stop-reason.js';
import {sendFinalMessage} from './ipc-final-message.js';

let runner=null,session=null,stopped=false,started=false,completed=false,nextRequest=0,baseInput=null;
const pending=new Map();
const pendingJobStops=new Set();
const lifetime=new AbortController();
const send=value=>{if(process.connected)try{process.send(value,()=>{});}catch{}};
const stoppedError=()=>Object.assign(new Error('已停止'),{code:'STOPPED'});

function parentRequest(type,data={},signal,allowStopped=false){
  if((stopped&&!allowStopped)||signal?.aborted||!process.connected)return Promise.reject(stoppedError());
  const id=++nextRequest;
  return new Promise((resolve,reject)=>{
    const cancel=()=>{send({type:'cancel-request',id});pending.delete(id);reject(stoppedError());};
    signal?.addEventListener('abort',cancel,{once:true});
    pending.set(id,{resolve,reject,cancel,signal});
    send({type,id,...data});
  });
}

function acquireCarrierWith(type,key,signal){
  return parentRequest(type,{key},signal).then(value=>{
    if(value==null)return null;
    const id=typeof value==='object'?value.id:value;
    let released=false;
    const release=async({hold=false,succeeded=false}={})=>{
      if(released)return;released=true;
      await parentRequest('release-carrier',{leaseId:id,hold,succeeded},undefined,true);
    };
    release.remoteLeaseId=typeof value==='object'?String(value.remoteLeaseId||''):'';
    release.beginWrite=listing=>parentRequest('mark-carrier',{leaseId:id,listing},signal);
    return release;
  });
}
const acquireCarrier=(key,signal)=>acquireCarrierWith('acquire-carrier',key,signal);
const tryAcquireCarrier=(key,signal)=>acquireCarrierWith('try-acquire-carrier',key,signal);

function parentResponse(value){
  return {status:value.status,ok:value.status>=200&&value.status<300,
    json:async()=>{if(value.invalid)throw new Error('平台返回格式无效');return value.body;},
    clone:()=>parentResponse(value)};
}
async function parentFetch(url,options={}){
  const {signal,...serializable}=options;
  const result=await parentRequest('vendor-fetch',{url:String(url),options:serializable},signal);
  return parentResponse(result);
}
parentFetch.deferNetworkTimeout=true;

async function start(input){
  if(started)throw new Error('上架任务已经启动');
  started=true;
  const {auth,cloud:cloudConfig,live,port,template,prepared,directory,engineDirectory,useParentVendor}=input;
  const cloud=withRequestSignal(new CloudClient(cloudConfig.base,cloudConfig.token),lifetime.signal);
  let rawFetcher=fetch;
  if(live&&!useParentVendor){
    session=await VendorSession.open(port);
    if(auth.accountKey&&session.account.key!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已切换，请重新读取登录'),{code:'AUTH'});
    session.verification=prepared.verification;
    session.isCancelled=()=>stopped||!!runner?.stopRequested;
    session.onVerification=state=>send({type:'verification',state});
    session.onVerificationFailure=reason=>parentRequest('verification-failed',{reason});
    session.canAutomateVerification=()=>parentRequest('verification-permission').then(value=>value===true,()=>false);
    session.runSliderAttempt=page=>runSliderWorker(path.join(engineDirectory,'jst-slider.exe'),{port:session.port,targetId:page.targetId});
    const direct=session.fetch.bind(session);
    rawFetcher=async(url,options={})=>{
      let vendor=false;try{vendor=new URL(typeof url==='string'?url:url.url).origin==='https://gyl.scm121.com';}catch{}
      // All platform writes pass through the parent workspace's account gate,
      // including the legacy direct-browser worker path.
      return vendor&&!retryableRead(url,options)?parentFetch(url,options):direct(url,options);
    };
  }
  const pacer=createVendorPacer({lastStartedAt:input.vendorLastStartedAt,onLimited:()=>send({type:'vendor-rate-limited'})});
  const fetcher=useParentVendor?parentFetch:pacer.wrap(rawFetcher,{retryReads:true,isCancelled:()=>stopped||!!runner?.stopRequested,
    onCooldown:()=>send({type:'verification',state:'cooldown'})});
  if(stopped)throw stoppedError();
  const conversionQueue=new ConversionQueue(4),storeSlots=new StoreSlots(50);
  const sharedChecks=new SharedProductChecks(),lastAttemptByShop=new Map();
  const productCache=new ProductBatchCache({cloud});
  const makeManager=(jobKey,jobInput)=>{
    let manager;
    const workerFactory=options=>{
    let storeRunner,adapter;
    const scopedFetcher=(url,request={})=>{
      const stop=storeRunner.stopSignal.signal,signal=request.signal?AbortSignal.any([request.signal,stop]):stop;
      return fetcher(url,{...request,signal});
    };
    scopedFetcher.deferNetworkTimeout=fetcher.deferNetworkTimeout===true;
    const engine=value=>conversionQueue.run(async()=>
      applySaleType(await runEngine(conversionEngine(engineDirectory),value),value.saleType),
      storeRunner.stopSignal.signal);
    const checkImages=input.checkImages?(request,signal)=>parentRequest('check-images',{...request,jobKey},signal):undefined;
    storeRunner=new PublisherRunner({cloud,api:new VendorApi(auth,scopedFetcher,checkImages,{readOnly:false}),auth,template,engine,directory:options.directory,
      fetcher:scopedFetcher,acquireCarrier,tryAcquireCarrier,onProgress:options.onProgress,onCheck:options.onCheck,
      onRecover:options.onRecover,onJournal:options.onJournal,onAccountFatal:error=>{
        if(isSharedAccountStop(error))manager.stopOthers(adapter,error);
      },sharedChecks,lastAttemptByShop,productCache,shopMedia:options.mediaCache});
    adapter={run:value=>storeRunner.run(value.prepared),stop:reason=>storeRunner.stop(reason)};
    return adapter;
    };
    manager=new ParallelStoreRunner({directory:jobInput.directory,workerFactory,
    acquireWorker:signal=>storeSlots.acquire(signal),
    onProgress:data=>send({type:'progress',jobKey,data}),onCheck:row=>parentRequest('check',{jobKey,row}),
    onRecover:task=>parentRequest('recover',{jobKey,task},undefined,true),
    reconcilePending:(job,save)=>reconcileUncertain({tasks:[...(job.pendingTasks||[]),...(job.tasks||[])].filter(task=>sameAccount(task,auth.accountKey)),
      api:new VendorApi(auth,fetcher),save,onRecover:task=>parentRequest('recover',{jobKey,task},undefined,true)})});
    return manager;
  };
  baseInput={auth,template,engineDirectory};
  const supervisor=new AccountSupervisor({makeManager,onResult:(jobKey,job,error)=>send({type:'job-result',jobKey,
    ...(job?{job}:{error:{message:String(error?.message||'上架任务失败').slice(0,180),code:error?.code||''}})})});
  runner=supervisor;
  let job,failure;
  try{
    const initial=supervisor.start('initial',{...baseInput,prepared,directory});
    if(pendingJobStops.delete('initial'))supervisor.stopJob('initial');
    job=await initial;
  }
  catch(error){failure=error;}
  await supervisor.waitForIdle();
  supervisor.closing=true;
  if(failure)throw failure;
  completed=true;await sendFinalMessage(process,{type:'result',job});
}

process.on('message',message=>{
  if(message?.type==='stop-job'){
    const key=String(message.jobKey||'');
    if(runner)runner.stopJob(key);else pendingJobStops.add(key);
    return;
  }
  if(message?.type==='stop'){
    stopped=true;lifetime.abort();runner?.stop();
    for(const item of pending.values())item.cancel();
    return;
  }
  if(message?.type==='response'){
    const item=pending.get(message.id);if(!item)return;
    pending.delete(message.id);item.signal?.removeEventListener('abort',item.cancel);
    if(message.error)item.reject(Object.assign(new Error(message.error.message||'上架任务失败'),{code:message.error.code,
      ...(message.error.requestSummary?{requestSummary:message.error.requestSummary,status:message.error.status}:{}),
      uncertain:!!message.error.uncertain,beforeRequest:!!message.error.beforeRequest,rateLimited:!!message.error.rateLimited}));
    else item.resolve(message.value);
    return;
  }
  if(message?.type==='append-job'){
    try{
      if(!runner||stopped||!baseInput||!message.prepared||!message.directory ||
        message.prepared.accountKey!==baseInput.auth.accountKey)
        throw new Error('账号工作进程不可接收此任务');
      runner.start(String(message.jobKey),{...baseInput,prepared:message.prepared,directory:message.directory}).catch(()=>{});
    }catch(error){send({type:'job-result',jobKey:String(message.jobKey),
      error:{message:String(error?.message||'任务未启动').slice(0,180),code:'WORKER_CLOSED',beforeRequest:true}});}
    return;
  }
  if(message?.type==='start'){
    start(message.input).catch(async error=>{
      try{await sendFinalMessage(process,{type:'failure',error:{message:String(error?.message||'上架任务失败').slice(0,180),code:error?.code||''}});}catch{}
    })
      .finally(()=>{
        session?.close();
        if(process.connected)process.disconnect();
        // Once the interrupted manager has journalled and settled, do not
        // leave an orphan alive solely because an aborted socket remains open.
        else if(stopped)process.exit(completed?0:1);
      });
  }
});
process.on('disconnect',()=>{
  const wasStopped=stopped;stopped=true;
  lifetime.abort();
  // Closing IPC after reporting a finished result is normal. A lost parent
  // during work is an interruption, not a user stop, and may be recovered.
  if(!completed&&!wasStopped)runner?.stop(Object.assign(new Error('主程序连接中断，等待自动恢复'),{code:'WORKER_INTERRUPTED'}));
  for(const item of pending.values())item.cancel();
});
