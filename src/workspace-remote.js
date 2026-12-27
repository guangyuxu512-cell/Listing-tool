import fs from 'node:fs';
import path from 'node:path';
import {listShops,listFreight} from './shops.js';
import {isVendorFatal} from './vendor-fatal.js';
import {StoreRemoteAgent} from './store-remote-agent.js';
import {verificationProgress} from './remote-progress.js';
import {setTimeout as delay} from 'node:timers/promises';
import {BatchCache} from './batch-cache.js';
import {assertExpectedLibrary} from './listing-selection.js';

// Remote tasks enter through the same preflight/start handlers as the UI.
// This module translates remote messages and recovery records only.
export function createWorkspaceRemoteAgent({store,vendorAuth,cloudClient,withVendorFetcher,requireLibrary=false,listAvailableShops=listShops,onFreightIssue,
  directoryFor,handlers,getPrepared,getSender,isBusy,isConnecting=()=>false,appendRemote,recoverRemote,stopTask,canClaim,busyShops,
  onLocalTask,onLocalProgress,options={}}) {
  let executing=0;
  const freightCache=new BatchCache({ttl:600000});
  const freightIssues=new Map();
  async function catalog(){
    const state=await store.read(),auth=await vendorAuth({requireUsable:true});
    if(!state.remote?.accountKey||auth.accountKey!==state.remote.accountKey)throw new Error('浏览器账号已变化');
    const cloud=await cloudClient();
    const [groups,data]=await Promise.all([cloud.groups(),withVendorFetcher(auth,async fetcher=>{
      const shops=await listAvailableShops(auth,fetcher),freights={};
      for(const shop of shops.filter(item=>item.enabled)){
        try{const value=await freightCache.get([auth.accountKey,shop.id],()=>listFreight(auth,shop.id,fetcher));
          freights[shop.id]=value.items.map(({id,name})=>({id,name}));}
        catch(error){
          const issue=error.freightIssue;
          if(issue&&freightIssues.get(shop.id)!==JSON.stringify(issue)){
            freightIssues.set(shop.id,JSON.stringify(issue));
            onFreightIssue?.({profileId:state.vendor.profileId,shopId:shop.id,...issue});
          }
          if(isVendorFatal(error))throw error;
        }
        if(freights[shop.id])freightIssues.delete(shop.id);
      }
      return {shops,freights};
    })]);
    const latest=await store.read();
    if(latest.remote?.accountKey!==auth.accountKey || latest.vendor?.profileId!==state.remote.profileId)
      throw new Error('浏览器账号已变化');
    if(new URL(String(latest.cloud?.base||'')).href.replace(/\/+$/,'')!==cloud.base)
      throw new Error('商品库已变化');
    const selected=(latest.selected.shopIds||[]).map(shopId=>({shopId,...(latest.selected.shopSettings?.[shopId]||{})}))
      .filter(row=>row.groupId&&row.freightId).map(({shopId,groupId,freightId})=>({shopId,groupId,freightId}));
    return {...data,groups,selected,libraryBase:cloud.base};
  }

  async function execute(task,hooks){
    const closure=!!task.payload?.closure;
    let state,maySubmit=false;
    try{
      state=await store.read();
      const expectedLibrary=task.payload?.expectedLibraryBase;
      if(expectedLibrary)assertExpectedLibrary(expectedLibrary,await cloudClient());
      const auth=await vendorAuth({requireUsable:true,signal:hooks.signal});
      if(!state.remote?.accountKey||auth.accountKey!==state.remote.accountKey)throw new Error('浏览器账号已变化，请重新配对');
    }catch(error){
      if(closure)error.notSubmitted=true;
      throw error;
    }
    let finish,started=false,ended=false,lastProgress={};
    const initialSender=getSender();
    executing++;
    if(initialSender&&!initialSender.isDestroyed())initialSender.send('publisher:remote-state',{busy:true});
    const finished=new Promise(resolve=>{finish=resolve;});
    const sender={isDestroyed:()=>ended||!getSender()||getSender().isDestroyed(),send:(channel,value)=>{
      if(ended)return;
      if(channel==='publisher:finished')ended=true;
      const current=getSender();
      if(current&&!current.isDestroyed())current.send(channel,value);
      if(channel==='publisher:progress'){lastProgress=value;hooks.onProgress(value);}
      if(channel==='publisher:verification'){
        const progress=verificationProgress(lastProgress,value?.state);
        if(progress)hooks.onProgress(progress);
      }
      if(channel==='publisher:finished'){
        finish(value);
        if(executing>1&&current&&!current.isDestroyed())current.send('publisher:remote-state',{busy:true});
      }
    }};
    try{
      let checked;
      for(;;){
        if(hooks.signal?.aborted)return {status:'stopped',message:'已停止',tasks:[],notSubmitted:closure&&!maySubmit};
        if(isConnecting()){await delay(200);continue;}
        if(task.payload?.expectedLibraryBase)assertExpectedLibrary(task.payload.expectedLibraryBase,await cloudClient());
        if(isConnecting()){await delay(200);continue;}
        const additional=await appendRemote?.(task,sender,hooks.signal,()=>{maySubmit=true;});
        if(additional)return {...additional,requiresReview:additional.status==='error'};
        if(isBusy()){await delay(200);continue;}
        try{checked=await handlers.get('preflight')({...task.payload,stream:true},{sender,remoteTask:true});break;}
        catch(error){
          if(error?.code==='BATCH_BUSY'||/任务进行中|正在读取聚水潭登录/.test(String(error?.message||''))){await delay(200);continue;}
          throw error;
        }
      }
      if(hooks.signal?.aborted)return {status:'stopped',message:'已停止',tasks:[],notSubmitted:closure&&!maySubmit};
      if(checked.blocked)return {status:'error',error:'上次提交结果待确认',requiresReview:true};
      const rows=(checked.results||[]).flatMap(result=>result.reports.map(report=>({
        shopId:result.shopId,shopName:result.shopName,productId:report.id,title:report.title||'',
        status:'failed',message:(report.issues||[]).join('；')})));
      if(!checked.results?.some(result=>result.reports.some(report=>!report.issues.length)))
        return {status:'finished',tasks:rows};
      const prepared=getPrepared();
      if(!prepared||prepared.accountKey!==state.remote.accountKey)throw new Error('浏览器账号已变化，请重新配对');
      prepared.remoteTaskId=task.taskId;
      const currentIds=new Set(rows.map(row=>JSON.stringify([row.shopId,row.productId])));
      maySubmit=true;
      const result=await handlers.get('start')({planId:checked.planId},{sender});
      if(!result?.started)return {status:'error',error:'任务未启动',notSubmitted:closure};
      started=true;
      if(hooks.signal?.aborted)stopTask?.(task.taskId);
      const outcome=await finished;
      return {...outcome,requiresReview:outcome.status==='error',
        tasks:(outcome.tasks||[]).filter(row=>currentIds.has(JSON.stringify([row.shopId,row.productId])))};
    } catch(error) {
      if(error?.code==='STOPPED'&&!started)return {status:'stopped',message:'已停止',tasks:[],notSubmitted:closure&&!maySubmit};
      if(started)error.requiresReview=true;
      if(closure&&!maySubmit&&!error.requiresReview)error.notSubmitted=true;
      throw error;
    } finally {
      ended=true;
      executing--;
      const current=getSender();
      if(!executing&&current&&!current.isDestroyed())current.send('publisher:remote-state',{busy:false});
    }
  }

  async function recover(taskId,hooks={}){
    const state=await store.read(),auth=await vendorAuth({refresh:false});
    if(!state.remote?.accountKey||auth.accountKey!==state.remote.accountKey)return null;
    if(typeof recoverRemote==='function'){
      const sender={isDestroyed:()=>!getSender()||getSender().isDestroyed(),send:(channel,value)=>{
        const current=getSender();if(current&&!current.isDestroyed())current.send(channel,value);
        if(channel==='publisher:progress')hooks.onProgress?.(value);
        if(channel==='publisher:resume-state'&&value?.message)
          hooks.onProgress?.({phase:'publish',current:value.message});
      }};
      return recoverRemote(taskId,sender,hooks.signal);
    }
    const file=path.join(directoryFor(auth.accountKey),'publisher-job.json');
    let job;try{job=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
    if(job.remoteTaskId!==taskId || !Array.isArray(job.tasks) || !['finished','stopped'].includes(job.status))return null;
    return {status:job.status,stopReason:job.stopReason||null,tasks:job.tasks};
  }

  return new StoreRemoteAgent({store,execute,recover,catalog,busy:isBusy,canClaim,busyShops,stopTask,onLocalTask,onLocalProgress,
    isReady:async()=>{
      if(requireLibrary&&!(await store.read()).cloud?.secret)return false;
      try{await vendorAuth({requireUsable:true,background:true});return true;}
      catch{return false;}
    },...options});
}
