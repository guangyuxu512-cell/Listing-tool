import path from 'node:path';
import {CloudClient} from './cloud.js';
import {VendorSession} from './vendor.js';
import {VendorApi} from './vendor-api.js';
import {PublisherRunner} from './publisher.js';
import {runEngine} from './engine-run.js';
import {runSliderWorker} from './slider-run.js';
import {applySaleType} from './sale-mode.js';
import {createVendorPacer} from './vendor-pacer.js';

let runner=null,session=null,stopped=false,started=false,nextRequest=0;
const pending=new Map();
const send=value=>{if(process.connected)try{process.send(value,()=>{});}catch{}};
const stoppedError=()=>Object.assign(new Error('已停止'),{code:'STOPPED'});

function parentRequest(type,data={},signal){
  if(stopped||signal?.aborted)return Promise.reject(stoppedError());
  const id=++nextRequest;
  return new Promise((resolve,reject)=>{
    const cancel=()=>{send({type:'cancel-request',id});pending.delete(id);reject(stoppedError());};
    signal?.addEventListener('abort',cancel,{once:true});
    pending.set(id,{resolve,reject,cancel,signal});
    send({type,id,...data});
  });
}

function acquireCarrier(key,signal){
  return parentRequest('acquire-carrier',{key},signal).then(id=>{
    let released=false;
    return ()=>{if(!released){released=true;send({type:'release-carrier',id});}};
  });
}

async function start(input){
  if(started)throw new Error('上架任务已经启动');
  started=true;
  const {auth,cloud:cloudConfig,live,port,template,prepared,directory,engineDirectory}=input;
  const cloud=new CloudClient(cloudConfig.base,cloudConfig.token);
  let rawFetcher=fetch;
  if(live){
    session=await VendorSession.open(port);
    if(auth.accountKey&&session.account.key!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已切换，请重新读取登录'),{code:'AUTH'});
    session.verification=prepared.verification;
    session.isCancelled=()=>stopped||!!runner?.stopRequested;
    session.onVerification=state=>send({type:'verification',state});
    session.onVerificationFailure=reason=>parentRequest('verification-failed',{reason});
    session.runSliderAttempt=page=>runSliderWorker(path.join(engineDirectory,'jst-slider.exe'),{port:session.port,targetId:page.targetId});
    rawFetcher=session.fetch.bind(session);
  }
  const pacer=createVendorPacer({lastStartedAt:input.vendorLastStartedAt,onLimited:()=>send({type:'vendor-rate-limited'})});
  const fetcher=pacer.wrap(rawFetcher,{retryReads:true,isCancelled:()=>stopped||!!runner?.stopRequested,
    onCooldown:()=>send({type:'verification',state:'cooldown'})});
  if(stopped)throw stoppedError();
  const engine=async value=>applySaleType(await runEngine(path.join(engineDirectory,'publisher-engine.exe'),value),value.saleType);
  runner=new PublisherRunner({cloud,api:new VendorApi(auth,fetcher),auth,template,engine,directory,fetcher,acquireCarrier,
    onProgress:data=>send({type:'progress',data}),onCheck:row=>send({type:'check',row}),
    onRecover:task=>send({type:'recover',task})});
  const job=await runner.run(prepared);
  send({type:'result',job});
}

process.on('message',message=>{
  if(message?.type==='stop'){
    stopped=true;runner?.stop();
    for(const item of pending.values())item.cancel();
    return;
  }
  if(message?.type==='response'){
    const item=pending.get(message.id);if(!item)return;
    pending.delete(message.id);item.signal?.removeEventListener('abort',item.cancel);
    if(message.error)item.reject(Object.assign(new Error(message.error.message||'上架任务失败'),{code:message.error.code}));
    else item.resolve(message.value);
    return;
  }
  if(message?.type==='start'){
    start(message.input).catch(error=>send({type:'failure',error:{message:String(error?.message||'上架任务失败').slice(0,180),code:error?.code||''}}))
      .finally(()=>{session?.close();if(process.connected)process.disconnect();});
  }
});
process.on('disconnect',()=>{stopped=true;runner?.stop();for(const item of pending.values())item.cancel();});
