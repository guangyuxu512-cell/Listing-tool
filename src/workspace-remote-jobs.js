import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pendingTasks,sameAccount,pendingLocks,completedHistory} from './pending.js';
import {retryBackupJobs,readAccountJobs} from './account-journal.js';
import {validSaleType} from './sale-mode.js';
import {assertClosureSource,assertExpectedLibrary,streamListingResults,validateListingTargets,selectListingPlan,refreshListingHistory} from './listing-selection.js';
import {listShops,listFreight} from './shops.js';
import {VendorApi} from './vendor-api.js';
import {recoverPrevious,releaseResolvedCarrierLeases} from './recovery.js';
import {publishReports} from './listing-feedback.js';
import {restoreResumePlan} from './resume-plan.js';
import {stopReason as describeStop,manualStopReason} from './job-stop-reason.js';
import {writeJournal} from './journal-store.js';
import {assertReceiptLibrary,receiptScope} from './listing-receipts.js';

// Coordinates independently leased AI jobs using the same account worker.
export function createWorkspaceRemoteJobs({getContext,getRunner,getStarting,getPreflightRunning,getAutoResumePending,getRemoteClosed,
  directoryFor,extraJobs,publishCoordinator,vendorAuth,store,sharedListingHistory,carrierPreparation,
  carrierPreparationEnabled,queueFeedback,notifyCompletion,listAvailableShops=listShops,withVendorFetcher,resumeSavedJob,resumeRetryMs}){
  // Add a separately journalled AI task to the existing account process.
  // The same selector, platform connection and store runner are used as the UI.
  function accountHistory(context){
    const {auth,accountDirectory:directory}=context,records=readAccountJobs(directory,auth.accountKey);
    const activeDirs=new Set([context.directory,...[...extraJobs.values()].map(item=>item.directory)]
      .map(value=>path.resolve(value).toLowerCase()));
    const waiting=records.flatMap(item=>pendingTasks(item.job).filter(row=>
      row.status==='uncertain'||!activeDirs.has(path.resolve(item.directory).toLowerCase())));
    const previous=[...records.map(item=>item.job),...retryBackupJobs(directory,auth.accountKey)]
      .filter(job=>!job.receiptScope||job.receiptScope.libraryBase===context.cloud.base);
    return {records,allPending:pendingTasks({accountKey:auth.accountKey,tasks:[],pendingTasks:waiting}),
      completed:completedHistory(previous,auth.accountKey)};
  }

  function stopRemoteTask(taskId){
    const context=getContext();if(!context)return;
    if(context.initialTaskId===taskId)context.current.stopJob?.('initial');
    else if(extraJobs.has(taskId))context.current.stopJob?.(taskId);
  }

  async function appendRemote(task,sender,signal,onLaunching){
    const context=getContext(),current=context?.current;
    if(!current||typeof current.add!=='function'||current!==getRunner())return null;
    const taskId=String(task.taskId||''),input=task.payload||{};
    if(!/^[a-f0-9]{32}$/.test(taskId)||!validSaleType(input.saleType))throw new Error('远程任务格式无效');
    const targets=Array.isArray(input.targets)?input.targets:[];
    validateListingTargets(targets,{freight:true});
    if(input.allowRepeat!==undefined&&typeof input.allowRepeat!=='boolean')throw new Error('重复上架设置无效');
    const shops=targets.map(row=>String(row.shopId));
    const release=await publishCoordinator.waitForShops(shops,signal,context.vendor.profileId);
    let extra,interrupted,jobDirectory='';
    try{
      if(getContext()?.current!==current||current.stopRequested)return null;
      const {auth,cloud,vendor,transport,template,accountDirectory:directory}=context;
      const closure=input.closure;
      assertClosureSource(closure,cloud);
      assertExpectedLibrary(input.expectedLibraryBase,cloud);
      const refreshed=await vendorAuth({requireUsable:true,signal}),latest=await store.read();
      if(refreshed.accountKey!==auth.accountKey||latest.vendor.profileId!==vendor.profileId)
        throw new Error('聚水潭账号已切换，请重新读取登录');
      const {allPending,completed}=accountHistory(context);
      const locks=allPending.length?await pendingLocks({tasks:allPending,cloud,template}):{unknown:false,keys:[]};
      if(locks.unknown)throw Object.assign(new Error('存在无法确认货源的待确认商品'),{requiresReview:true});
      const availableShops=await listAvailableShops(auth,transport.fetcher,targets.map(target=>target.shopId));
      const remoteHistory=await sharedListingHistory(auth,vendor.profileId,cloud.base);
      const sameLibraryPending=allPending.filter(task=>!task.receipt?.scope||task.receipt.scope.libraryBase===cloud.base);
      const plan=await selectListingPlan({targets,shopSettings:task.local===true?null:latest.selected?.shopSettings||{},
        candidates:input.candidates||{},closure,shops:availableShops,cloud:context.selectionCloud||cloud,completed,
        relatedPending:sameLibraryPending,allowRepeat:input.allowRepeat===true,deferFreight:true,remoteHistory});
      if(!plan)throw Object.assign(new Error('上次提交结果待确认'),{requiresReview:true});
      if(plan.reduce((sum,target)=>sum+target.productIds.length,0)>10000)throw new Error('单次远程任务最多处理 10000 条商品');
      const results=streamListingResults(plan);
      const chosen={plan,results,streamChecks:true,allowRepeat:input.allowRepeat===true,saleType:input.saleType,accountKey:auth.accountKey,
        profileId:vendor.profileId,pendingTasks:allPending,completedTasks:completed,pendingLocks:locks,remoteTaskId:taskId,
        receiptScope:receiptScope({state:latest,accountKey:auth.accountKey,libraryBase:cloud.base,
          source:task.local===true?'desktop':'remote'})};
      jobDirectory=path.join(directory,'remote-jobs',taskId);
      if(fs.existsSync(path.join(jobDirectory,'publisher-job.json')))
        throw Object.assign(new Error('此任务已有上架记录，结果待确认'),{requiresReview:true});
      if(carrierPreparationEnabled){
        chosen.carrierCandidates=carrierPreparation.snapshot(auth.accountKey);
        if(!chosen.carrierCandidates.length)
          chosen.carrierCandidates=await carrierPreparation.ensureFirstPage(auth.accountKey,new VendorApi(auth,transport.fetcher));
        chosen.requirePreparedCarriers=true;
      }
      if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
      if(getContext()?.current!==current||current.stopRequested)return null;
      await onLaunching?.();
      if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
      extra={sender,chosen,release,directory:jobDirectory};extraJobs.set(taskId,extra);
      const cancel=()=>current.stopJob(taskId);signal?.addEventListener('abort',cancel,{once:true});
      let job;
      try{const run=current.add({jobKey:taskId,prepared:chosen,directory:jobDirectory});if(signal?.aborted)cancel();job=await run;}
      catch(error){if(error.beforeRequest)return null;interrupted=error;}
      finally{signal?.removeEventListener('abort',cancel);}
      if(!interrupted){
        queueFeedback(cloud,auth.accountKey,publishReports(job,chosen),sender);
        await notifyCompletion(job,vendor.profileName);
        if(job.autoResume&&(job.tasks||[]).some(row=>row.status==='queued')&&job.status==='stopped')interrupted=new Error('任务中断，等待恢复');
        else return {status:job.status,stopReason:job.stopReason||null,tasks:job.tasks||[]};
      }
    }finally{
      if(extraJobs.get(taskId)===extra)extraJobs.delete(taskId);
      release();
    }
    if(interrupted&&fs.existsSync(path.join(jobDirectory,'publisher-job.json'))&&(!current.child?.connected||!interrupted.requiresReview)){
      const recovered=await recoverRemote(taskId,sender,signal);if(recovered)return recovered;
    }
    if(interrupted){interrupted.requiresReview=true;throw interrupted;}
  }

  function savedRemoteJob(directory,taskId){
    for(const folder of [directory,path.join(directory,'remote-jobs',taskId)]){
      let job;
      try{job=JSON.parse(fs.readFileSync(path.join(folder,'publisher-job.json'),'utf8'));}
      catch(error){if(error.code==='ENOENT')continue;throw new Error('远程任务记录无法读取');}
      if(job.remoteTaskId===taskId)return {directory:folder,job};
    }
    return null;
  }

  // Resume only the original routing and the still-queued items. Sent items
  // are reconciled by recoverPrevious and remain excluded when unresolved.
  async function resumeAdded(taskId,folder,sender,signal){
    const context=getContext(),current=context?.current;
    if(!current||typeof current.add!=='function')return null;
    const {auth,cloud,vendor,transport,template,sharedCarrierLock}=context;
    let saved=JSON.parse(fs.readFileSync(path.join(folder,'publisher-job.json'),'utf8'));
    assertReceiptLibrary(saved,cloud);
    const route=restoreResumePlan(saved,vendor.profileId);
    if(!route)return {status:'error',requiresReview:true,tasks:saved.tasks||[],error:'原任务记录无法恢复'};
    const release=await publishCoordinator.waitForShops(route.plan.map(target=>target.shop.id),signal,vendor.profileId);
    let extra;
    try{
      if(getContext()?.current!==current||current.stopRequested)return null;
      const refreshed=await vendorAuth({requireUsable:true,signal});
      if(refreshed.accountKey!==auth.accountKey)throw new Error('聚水潭账号已切换，请重新读取登录');
      saved=await recoverPrevious({directory:folder,api:new VendorApi(auth,transport.fetcher),accountKey:auth.accountKey});
      await releaseResolvedCarrierLeases({directory:folder,job:saved,accountKey:auth.accountKey,lock:sharedCarrierLock});
      const chosen=restoreResumePlan(saved,vendor.profileId);
      if(!chosen)return {status:'error',requiresReview:true,tasks:saved.tasks||[],error:'原任务记录无法恢复'};
      if(!saved.tasks.some(task=>task.status==='queued'))return {status:saved.status,tasks:saved.tasks};
      const {allPending}=accountHistory(context);
      const locks=allPending.length?await pendingLocks({tasks:allPending,cloud,template}):{unknown:false,keys:[]};
      if(locks.unknown)throw Object.assign(new Error('存在无法确认货源的待确认商品'),{requiresReview:true});
      const [shops,groups]=await Promise.all([listShops(auth,transport.fetcher),cloud.groups()]);
      for(const target of chosen.plan){
        if(!shops.some(shop=>shop.enabled&&shop.id===target.shop.id))throw new Error(target.shop.name+'店铺未授权或已停用');
        if(!groups.some(group=>group.id===target.groupId))throw new Error(target.shop.name+'原商品分组不可用');
        const freight=await listFreight(auth,target.shop.id,transport.fetcher);
        if(!freight.items.some(item=>item.id===target.freightId))throw new Error(target.shop.name+'原运费模板不可用');
      }
      await refreshListingHistory(chosen,await sharedListingHistory(auth,vendor.profileId,cloud.base));
      chosen.resumeJob=saved;chosen.pendingTasks=allPending;chosen.pendingLocks=locks;chosen.remoteTaskId=taskId;
      if(carrierPreparationEnabled){
        chosen.carrierCandidates=carrierPreparation.snapshot(auth.accountKey);
        if(!chosen.carrierCandidates.length)
          chosen.carrierCandidates=await carrierPreparation.ensureFirstPage(auth.accountKey,new VendorApi(auth,transport.fetcher));
        chosen.requirePreparedCarriers=true;
      }
      if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
      if(getContext()?.current!==current||current.stopRequested)return null;
      extra={sender,chosen,release,directory:folder};extraJobs.set(taskId,extra);
      const cancel=()=>current.stopJob(taskId);signal?.addEventListener('abort',cancel,{once:true});
      let job;
      try{const run=current.add({jobKey:taskId,prepared:chosen,directory:folder});if(signal?.aborted)cancel();job=await run;}
      catch(error){if(error.beforeRequest)return null;error.requiresReview=true;throw error;}
      finally{signal?.removeEventListener('abort',cancel);}
      queueFeedback(cloud,auth.accountKey,publishReports(job,chosen),sender);
      return {status:job.status,stopReason:job.stopReason||null,tasks:job.tasks||[],autoResume:job.autoResume};
    }finally{
      if(extraJobs.get(taskId)===extra)extraJobs.delete(taskId);
      release();
    }
  }

  async function recoverRemote(taskId,sender,signal){
    if(!/^[a-f0-9]{32}$/.test(String(taskId||'')))throw new Error('远程任务格式无效');
    const auth=await vendorAuth({refresh:false}),directory=directoryFor(auth.accountKey);
    let found=savedRemoteJob(directory,taskId);
    if(!found)return null;
    let lastProgress='',reconciled=false;
    const waitForRecovery=async error=>{
      const reason=describeStop(error);
      if(error?.requiresReview||!['authorization','verification','rate_limit','platform','network','worker'].includes(reason.kind))return false;
      if(!sender.isDestroyed())sender.send('publisher:progress',{phase:'publish',current:reason.message+'，等待恢复'});
      await delay(resumeRetryMs,undefined,{ref:false});return true;
    };
    while(!getRemoteClosed()){
      found=savedRemoteJob(directory,taskId);if(!found)return null;
      const {job,directory:folder}=found;
      const progress=(job.tasks||[]).reduce((shops,row)=>{
        const item=shops[row.shopId] ||= {phase:'publish',shopId:String(row.shopId),shopName:String(row.shopName||''),
          total:0,completed:0,success:0,failed:0,uncertain:0,deferred:0};
        item.total++;if(['success','failed','uncertain','deferred'].includes(row.status))item.completed++;
        if(Object.hasOwn(item,row.status))item[row.status]++;return shops;
      },{});
      const snapshot=JSON.stringify(progress);
      if(snapshot!==lastProgress&&!sender.isDestroyed()){
        for(const value of Object.values(progress))sender.send('publisher:progress',value);lastProgress=snapshot;
      }
      const active=extraJobs.has(taskId)||(getContext()&&path.resolve(getContext().directory)===path.resolve(folder));
      if(signal?.aborted&&active)stopRemoteTask(taskId);
      const left=(job.tasks||[]).some(row=>['queued','checking','preparing'].includes(row.status));
      const needsMerge=['running','waiting'].includes(job.status)||(job.tasks||[]).some(row=>
        ['checking','preparing','upserting','submitting','watching'].includes(row.status));
      const needsCheck=!reconciled&&(job.tasks||[]).some(row=>row.status==='uncertain');
      if(!active&&!getStarting()&&!getPreflightRunning()&&(needsMerge||needsCheck)){
        try{
          const refreshed=await vendorAuth({requireUsable:true,signal});
          if(refreshed.accountKey!==auth.accountKey)throw new Error('聚水潭账号已切换，请重新读取登录');
          await withVendorFetcher(refreshed,fetcher=>recoverPrevious({directory:folder,api:new VendorApi(refreshed,fetcher),accountKey:auth.accountKey}));
        }catch(error){if(await waitForRecovery(error))continue;throw error;}
        reconciled=true;
        continue;
      }
      if(signal?.aborted&&!active){
        job.status='stopped';job.autoResume=false;job.stopReason=manualStopReason();
        writeJournal(path.join(folder,'publisher-job.json'),job);
        return {status:job.status,stopReason:job.stopReason,tasks:job.tasks||[]};
      }
      if(!active&&['finished','stopped','error'].includes(job.status)&&(!job.autoResume||!left))
        return {status:job.status,stopReason:job.stopReason||null,tasks:job.tasks||[]};
      if(!active&&job.autoResume&&left){
        if(getContext()){
          let outcome;
          try{outcome=await resumeAdded(taskId,folder,sender,signal);}
          catch(error){
            if(error?.code==='STOPPED')continue;
            if(error?.code==='WORKER_INTERRUPTED'&&!getContext()?.current?.child?.connected){await delay(1000);continue;}
            if(await waitForRecovery(error))continue;
            throw error;
          }
          if(outcome&&!outcome.autoResume)return outcome;
          if(outcome&&!(outcome.tasks||[]).some(row=>row.status==='queued'))return outcome;
          await delay(3000);continue;
        }
        if(!getRunner()&&!getStarting()&&!getPreflightRunning()&&!getAutoResumePending())await resumeSavedJob(sender,folder);
      }
      await delay(1000);
    }
    return null;
  }

  return {appendRemote,recoverRemote,stopRemoteTask};
}
