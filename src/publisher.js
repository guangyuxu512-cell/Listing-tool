import {listingLog,logSavedItem} from './listing-log.js';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {inspectProduct} from './preflight.js';
import {ListingInspector} from './listing-inspector.js';
import {safeId} from './identifiers.js';
import {queryTaskOutcome} from './task-outcome.js';
import {carrierKey} from './pending.js';
import {mediaCache} from './product-media.js';
import {validSaleType} from './sale-mode.js';
import {isVendorFatal} from './vendor-fatal.js';
import {JOB_FILENAME} from './account-journal.js';
import {BatchCache} from './batch-cache.js';
import {resolveSupplierSource} from './listing-source.js';
import {reservePreparedCarrier} from './carrier-selection.js';
import {prepareListing} from './listing-preparation.js';
import {submitListing} from './listing-submission.js';
import {confirmListingSource,loadCheckedProduct} from './product-snapshot.js';
import {ProductBatchCache} from './product-batch-cache.js';
import {writeJournal} from './journal-store.js';
import {stopReason as describeStop,manualStopReason,isShopDailyQuota} from './job-stop-reason.js';
import {safeMessage} from './safe-message.js';
import {deferUnreleased,scheduleItemRetry,scheduleBusyRetry} from './item-retry.js';
import {confirmBusyRejection} from './listing-outcome.js';
export {validatePayload} from './listing-payload.js';
export {supplierSkuMap} from './supplier-source.js';

const wait=(ms,signal)=>new Promise((resolve,reject)=>{
  if(signal?.aborted){reject(Object.assign(new Error('已停止'),{code:'STOPPED'}));return;}
  const done=()=>{signal?.removeEventListener('abort',stop);resolve();};
  const timer=setTimeout(done,ms);
  const stop=()=>{clearTimeout(timer);signal.removeEventListener('abort',stop);reject(Object.assign(new Error('已停止'),{code:'STOPPED'}));};
  signal?.addEventListener('abort',stop,{once:true});
});


export class PublisherRunner {
  constructor({cloud,api,auth,template,engine,directory,onProgress,onCheck=()=>{},onRecover=()=>{},onJournal=()=>{},onAccountFatal=()=>{},acquireCarrier,tryAcquireCarrier,fetcher=fetch,sleep=wait,now=Date.now,inspect=inspectProduct,sharedChecks,productCache,lastAttemptByShop=new Map(),shopMedia}){
    Object.assign(this,{cloud,api,auth,template,engine,directory,onProgress,onCheck,onRecover,onJournal,onAccountFatal,acquireCarrier,tryAcquireCarrier,fetcher,sleep,now,inspect,sharedChecks,productCache});
    this.stopRequested=false;this.lastAttemptAt=null;this.lastAttemptByShop=lastAttemptByShop;this.job=null;
    this.mediaCache=shopMedia||mediaCache();
    this.metadataCache=new BatchCache({now});
    this.stopSignal=new AbortController();
    fs.mkdirSync(directory,{recursive:true});
    this.journalPath=path.join(directory,JOB_FILENAME);
  }
  save(){
    writeJournal(this.journalPath,this.job);
    this.onJournal();
  }
  stop(reason){
    this.stopRequested=true;
    if(this.job){
      this.job.stopReason=reason?.kind?reason:(reason?describeStop(reason):manualStopReason());
      this.save();
    }
    this.stopSignal.abort();
  }
  update(target){
    const tasks=this.job.tasks.filter(x=>x.shopId===target.shop.id),done=tasks.filter(x=>['success','failed','uncertain','deferred'].includes(x.status));
    const current=tasks.find(x=>['watching','checking','preparing'].includes(x.status));
    this.onProgress?.({phase:'publish',shopId:target.shop.id,shopName:target.shop.name,completed:done.length,total:tasks.length,
      success:done.filter(x=>x.status==='success').length,failed:done.filter(x=>x.status==='failed').length,
      uncertain:done.filter(x=>x.status==='uncertain').length,deferred:done.filter(x=>x.status==='deferred').length,
      current:current?.progressMessage||(current?.status==='checking'?'正在检查商品…':current?.status==='preparing'?'正在准备商品…':'')});
  }
  async reconcileCarrier(key){
    const waiting=(this.job?.tasks||[]).filter(task=>task.status==='uncertain'&&task.progressId&&task.carrier&&carrierKey(task.carrier)===key);
    for(const task of waiting){
      const {result}=await queryTaskOutcome(this.api,task);
      if(!['success','failed'].includes(result?.state))continue;
      task.status=result.state;task.message=result.state==='failed'?String(result.message||'平台返回失败').slice(0,240):'';
      if(result.state==='success')task.result=result.result||{verifiedByLog:true};
      task.recoveredFromUnknown=true;this.save();
      logSavedItem(listingLog(this.job,task),task);
      if(await this.onRecover({...task})===true){delete task.carrierLeaseId;delete task.carrierReleasePending;this.save();}
    }
    const stillWaiting=[...(this.job?.pendingTasks||[]),...(this.job?.tasks||[])].some(task=>
      ['uncertain','watching','submitting','upserting'].includes(task.status)&&task.carrier&&carrierKey(task.carrier)===key);
    if(!stillWaiting&&waiting.length)this.pendingLocks.keys=this.pendingLocks.keys.filter(value=>value!==key);
  }
  async inspectChangedProduct(args){
    if(!this.sharedChecks||args.listingPackage||args.shopBrand)return this.inspect(args);
    const key=JSON.stringify(['version',String(args.groupId),String(args.productId),String(args.expectedVersion||'')]);
    return this.sharedChecks.run(key,args.shopId,()=>this.inspect(args));
  }
  async one(target,report,record,saleType,lease,prefetch){
    const checked=await loadCheckedProduct({cloud:this.cloud,auth:this.auth,api:this.api,fetcher:this.fetcher,
      inspect:args=>this.inspectChangedProduct(args),now:()=>this.now(),signal:this.stopSignal.signal,onCheck:this.onCheck,
      target,report,record,prefetch});
    let {detail,snapshot}=checked;report=checked.report;
    const source=await resolveSupplierSource({detail,snapshot,evidence:report.sourceEvidence,api:this.api,now:()=>this.now()});
    let {requiresSupplier,carrier,supplierSkus}=source;
    if(!requiresSupplier && this.requirePreparedCarriers && !this.carrierCandidates?.length)
      throw Object.assign(new Error('当前账号没有可用的上架资料，请等待资料准备'),{code:'CARRIER_WAITING'});
    let usingPool=!requiresSupplier && this.carrierCandidates?.length && this.acquireCarrier;
    const invalid=new Set();
    for(;;){
      if(usingPool){
        if(this.pendingLocks?.unknown)throw Object.assign(new Error('上次上架资料仍有结果待确认'),{code:'CARRIER_WAITING'});
        const reserved=await reservePreparedCarrier({candidates:this.carrierCandidates,
          blocked:[...(this.pendingLocks?.keys||[]),...invalid],tryAcquire:this.tryAcquireCarrier,
          acquire:this.acquireCarrier,signal:this.stopSignal.signal});
        carrier=reserved.carrier;lease.release=reserved.release;
      }else if(!requiresSupplier)carrier={spu:safeId(this.template.shopShelvesParams?.[0]?.itemParam?.[0]?.itemSpuId,'原上架资料'),
        co:safeId(this.template.coId,'原上架供应商')};
      const key=carrierKey(carrier);
      if(this.pendingLocks?.keys?.includes(key))await this.reconcileCarrier(key);
      if(this.pendingLocks?.unknown || this.pendingLocks?.keys?.includes(key)){
        record.blockedCarrier={spu:carrier.spu,co:carrier.co};
        const error=new Error('这件商品使用的资料仍有上次任务待确认');error.code='CARRIER_WAITING';throw error;
      }
      delete record.blockedCarrier;
      if(!lease.release)lease.release=await this.acquireCarrier?.(key,this.stopSignal.signal);
      if (this.stopRequested) throw Object.assign(new Error('已停止'),{code:'STOPPED'});
      try{return await this.publishProduct({target,report,record,saleType,detail,snapshot,carrier,supplierSkus,requiresSupplier,lease,usingPool});}
      catch(error){
        if(requiresSupplier && error?.code==='SOURCE_BASE_UNAVAILABLE'){
          if(!this.carrierCandidates?.length || !this.acquireCarrier)
            throw Object.assign(new Error('原货源资料不可用，正在等待可用上架资料'),{code:'CARRIER_WAITING'});
          // prepareListing has only read data here. Never change carriers after
          // an upsert or an outcome that might already have been submitted.
          invalid.add(key);
          const release=lease.release;lease.release=null;
          try{await release?.({hold:false});}catch{record.carrierReleasePending=true;this.save();throw error;}
          delete record.carrier;delete record.carrierLeaseId;delete record.carrierReleasePending;
          record.carrierFallback=true;this.save();
          requiresSupplier=false;supplierSkus={};usingPool=true;
          continue;
        }
        // Only switch candidates before any platform write. Account, product,
        // rate-limit and ambiguous-write errors keep their original handling.
        if(!usingPool||error?.code!=='CARRIER_INVALID'||invalid.size>=4)throw error;
        invalid.add(key);
        const release=lease.release;lease.release=null;
        try{await release?.({hold:false});}catch{record.carrierReleasePending=true;this.save();throw error;}
        delete record.carrier;delete record.carrierLeaseId;delete record.carrierReleasePending;this.save();
      }
    }
  }

  async publishProduct({target,report,record,saleType,detail,snapshot,carrier,supplierSkus,requiresSupplier,lease,usingPool}){
    record.carrier={spu:carrier.spu,co:carrier.co};
    if(lease?.release?.remoteLeaseId)record.carrierLeaseId=lease.release.remoteLeaseId;
    this.save();
    const log=listingLog(this.job,record);
    const prepared=await prepareListing({log,cloud:this.cloud,api:this.api,auth:this.auth,fetcher:this.fetcher,engine:this.engine,
      template:this.template,metadataCache:this.metadataCache,mediaCache:this.mediaCache,signal:this.stopSignal.signal,
      isStopped:()=>this.stopRequested,target,report,detail,snapshot,shopPricing:record.shopPricing,carrier,supplierSkus,requiresSupplier,saleType,usingPool});
    await confirmListingSource({cloud:this.cloud,target,record,signal:this.stopSignal.signal});
    return submitListing({log,api:this.api,directory:this.directory,target,record,carrier,lease,...prepared,
      listing:{libraryBase:this.cloud.base,shopId:String(target.shop.id),productId:String(report.id),
        allowRepeat:this.allowRepeat&&!target.expectedVersions},
      save:()=>this.save(),isStopped:()=>this.stopRequested,now:()=>this.now(),sleep:ms=>this.sleep(ms),
      onProgress:message=>{if(message!==record.progressMessage){record.progressMessage=message;this.save();this.update(target);}}});
  }
  async run(prepared){
    if(!validSaleType(prepared.saleType))throw new Error('请选择上架方式');
    const productIds=prepared.plan.flatMap(target=>(prepared.results.find(row=>row.shopId===target.shop.id)?.reports||[]).map(report=>report.id));
    const cache=this.productCache||new ProductBatchCache({cloud:this.cloud,now:()=>this.now()});
    const batch=cache.reserve(productIds,this.stopSignal.signal);
    try{return await this.runBatch(prepared,batch);}finally{batch.close();}
  }
  async runBatch(prepared,batch){
    this.allowRepeat=prepared.allowRepeat===true;
    const {plan,results,saleType}=prepared;
    this.pendingLocks=prepared.pendingLocks||{unknown:false,keys:[]};
    this.carrierCandidates=Array.isArray(prepared.carrierCandidates)?prepared.carrierCandidates:[];
    this.requirePreparedCarriers=prepared.requirePreparedCarriers===true;
    this.job={version:1,id:randomUUID(),accountKey:this.auth.accountKey||'',saleType,status:'running',createdAt:new Date().toISOString(),
      ...(prepared.remoteTaskId?{remoteTaskId:prepared.remoteTaskId}:{}),
      ...(prepared.parentJobId?{parentJobId:prepared.parentJobId}:{}),
      ...(prepared.receiptScope?{receiptScope:prepared.receiptScope}:{}),
      pendingTasks:prepared.pendingTasks||[],completedTasks:prepared.completedTasks||[],tasks:[]};
    for(const target of plan){
      const reports=results.find(x=>x.shopId===target.shop.id)?.reports||[];
      for(const report of reports)this.job.tasks.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,productId:report.id,
        title:report.title,productVersion:report.version||'',status:'queued',message:'',
        ...(report.itemRetry?{itemRetry:report.itemRetry}:{})});
    }
    this.save();for(const target of plan)this.update(target);
    const inspector=prepared.streamChecks?new ListingInspector({cloud:this.cloud,auth:this.auth,vendor:this.api,
      fetcher:this.fetcher,cancelled:()=>this.stopRequested,inspect:this.inspect,onCheck:this.onCheck,
      productSnapshot:id=>batch.get(id),signal:this.stopSignal.signal,brandCache:this.metadataCache,
      ...(this.sharedChecks?{sharedChecks:this.sharedChecks}:{})}):null;
    const max=Math.max(...plan.map(x=>x.productIds.length)),entries=[];
    for(let index=0;index<max;index++)for(const target of plan){
      const report=results.find(x=>x.shopId===target.shop.id)?.reports[index];
      if(report)entries.push({target,report});
    }
    let revisited=false;
    const checkResults=new Set();
    for(let index=0;index<entries.length||!revisited;index++){
      if(this.stopRequested)break;
      if(index===entries.length){
        revisited=true;
        const deferred=entries.filter(entry=>this.job.tasks.some(task=>task.shopId===entry.target.shop.id&&
          task.productId===entry.report.id&&task.status==='deferred'&&task.blockedCarrier));
        const keys=[...new Set(deferred.map(entry=>{
          const task=this.job.tasks.find(x=>x.shopId===entry.target.shop.id&&x.productId===entry.report.id);
          return carrierKey(task.blockedCarrier);
        }))];
        const canRecover=keys.some(key=>this.job.tasks.some(task=>task.status==='uncertain'&&task.progressId&&
          task.carrier&&carrierKey(task.carrier)===key));
        if(!canRecover)break;
        try{await this.sleep(30000,this.stopSignal.signal);}catch(error){if(this.stopRequested||error?.code==='STOPPED')break;throw error;}
        for(const key of keys)await this.reconcileCarrier(key);
        const ready=deferred.filter(entry=>{
          const task=this.job.tasks.find(x=>x.shopId===entry.target.shop.id&&x.productId===entry.report.id);
          return !this.pendingLocks.keys.includes(carrierKey(task.blockedCarrier));
        });
        if(!ready.length)break;
        entries.push(...ready);
      }
      let {target,report}=entries[index];
      const record=this.job.tasks.find(x=>x.shopId===target.shop.id&&x.productId===report.id);
      const log=listingLog(this.job,record);
      const rejected=record.itemRetry?.rejected;
      const originalVersion=target.expectedVersions?.[report.id];
      if(rejected){
        target={...target,expectedVersions:{...target.expectedVersions,[report.id]:rejected.productVersion}};
      }
      if(target.blockedProductIds?.includes(report.id)||target.sharedBlockedProductIds?.includes(report.id)){
        record.status='deferred';record.message='已有上架记录，结果待核对';
        record.receiptProblemCode='existing_listing_pending';
        this.save();logSavedItem(log,record);this.update(target);batch.release(report.id);continue;
      }
      if(report.pendingCheck){
        record.status='checking';this.save();this.update(target);
        try{
          report=await inspector.check(target,report.id);entries[index].report=report;
          record.title=report.title||record.title;record.productVersion=report.version||'';
          record.issueDetails=report.issueDetails||[];
        }catch(error){
          if(!this.stopRequested&&scheduleItemRetry(record,error,this.now())){
            this.save();logSavedItem(log,record);this.update(target);batch.release(report.id);continue;
          }
          record.status=isVendorFatal(error)?'queued':'failed';
          if(error?.code)record.receiptProblemCode=error.code;
          record.message=safeMessage(error||new Error('检查失败'));
          if(isVendorFatal(error)||error?.code==='VENDOR_PAUSE'){
            if(!this.stopRequested)this.stop(error);
            if(error?.code!=='STOPPED')try{this.onAccountFatal(error);}catch{}}
          this.save();logSavedItem(log,record);this.update(target);batch.release(report.id);if(this.stopRequested)break;continue;
        }
      }
      const expectedVersion=target.expectedVersions?.[report.id];
      if((rejected&&originalVersion&&originalVersion!==rejected.productVersion)||
          (expectedVersion&&report.version&&report.version!==expectedVersion)){
        record.status='failed';record.message='商品资料已改变，请按当前版本重新派发';
        record.receiptProblemCode='product_version_changed';record.issueDetails=[];
        this.save();logSavedItem(log,record);this.update(target);batch.release(report.id);continue;
      }
      if(report.issues.length){
        record.status='failed';record.message=report.issues.join('；');record.issueDetails=report.issueDetails||[];
        this.save();logSavedItem(log,record);this.update(target);batch.release(report.id);continue;
      }
      const shopAttempt=this.lastAttemptByShop.get(String(target.shop.id));
      const lastAttempt=Math.max(this.lastAttemptAt??-Infinity,shopAttempt??-Infinity);
      const remaining=lastAttempt===-Infinity?0:15000-(this.now()-lastAttempt);
      if(remaining>0){
        try{await this.sleep(remaining,this.stopSignal.signal);}
        catch(error){if(this.stopRequested||error?.code==='STOPPED')break;throw error;}
      }
      if(this.stopRequested)break;
      this.lastAttemptAt=this.now();this.lastAttemptByShop.set(String(target.shop.id),this.lastAttemptAt);
      record.status='preparing';record.attempted=true;this.save();
      log('listing','start');
      const lease={};
      try{
        if(rejected){
          // Re-read after the delay, before reserving or modifying a carrier.
          // If the old result changed, it remains the only submission.
          let evidence;
          try{evidence=await confirmBusyRejection(this.api,rejected.progressId,record.shopId);}
          finally{if(evidence?.state!=='rejected')Object.assign(record,rejected);}
          if(evidence.state==='success'){
            record.status='success';record.result=evidence.result;record.recoveredFromUnknown=true;continue;
          }
          if(evidence.state!=='rejected')throw Object.assign(new Error('繁忙后原提交结果待确认'),{uncertain:true});
        }
        const result=await this.one(target,report,record,saleType,lease,batch.get(report.id));record.status='success';record.result=result;
      }catch(error){
        if(Array.isArray(error?.issueDetails))record.issueDetails=error.issueDetails;
        if(!this.stopRequested&&scheduleBusyRetry(record,error,this.now()))continue;
        if(!this.stopRequested&&scheduleItemRetry(record,error,this.now()))continue;
        if(error?.requestSummary)record.failedRequest=error.requestSummary;
        if(error?.code)record.receiptProblemCode=error.code;
        // A pre-send refusal can only undo the intent marker for this exact call.
        if(error?.beforeRequest&&!error.uncertain&&record.status==='submitting'&&!record.progressId)
          delete record.receiptSubmittedAt;
        const safeToRetry=isVendorFatal(error) && !error?.uncertain &&
          (error?.beforeRequest===true || ['preparing','checking'].includes(record.status));
        record.status=error?.uncertain?'uncertain':(error?.code==='STOPPED'||this.stopRequested||safeToRetry)?'queued':
          ['CARRIER_WAITING','existing_listing_pending'].includes(error?.code)?'deferred':'failed';record.message=safeMessage(error||new Error('上架失败'));
        if(error?.uncertain && record.carrier){
          const key=carrierKey(record.carrier);
          if(!this.pendingLocks.keys.includes(key))this.pendingLocks.keys.push(key);
        }
        const quota=!error?.uncertain && !this.stopRequested && isShopDailyQuota(error);
        if(error?.uncertain&&record.carrier&&describeStop(error).kind==='network'){
          // A lost result is never a new write. Finish the ready items first.
          if(record.progressId)checkResults.add(carrierKey(record.carrier));
        }else if(quota){
          // An explicit final quota rejection is a failure for this item. The
          // remaining queued products wait for this shop's next platform day.
          this.stop(error);
        }else if((error?.uncertain&&!record.carrier) || isVendorFatal(error) || error?.code==='VENDOR_PAUSE'){
          if(!this.stopRequested)this.stop(error);
          if(error?.code!=='STOPPED')try{this.onAccountFatal(error);}catch{}
        }
      } finally {
        // Make the prior outcome visible before another window can use this carrier.
        this.save();
        if(lease.release){
          try {
            await lease.release({hold:record.status==='uncertain',...(record.status==='success'?{succeeded:true}:{})});
            if(record.status!=='uncertain'){delete record.carrierLeaseId;delete record.carrierReleasePending;}
          } catch {record.carrierReleasePending=true;deferUnreleased(record);}
          this.save();
        }
        logSavedItem(log,record);
        this.update(target);batch.release(report.id);
      }
    }
    for(const key of checkResults){
      if(this.stopRequested)break;
      try{await this.reconcileCarrier(key);}
      catch(error){
        if(describeStop(error).kind==='network')continue;
        if(isVendorFatal(error)){
          this.stop(error);
          if(error.code!=='STOPPED')this.onAccountFatal(error);
          break;
        }
        throw error;
      }
    }
    // The packaged client hands queued items back to its parent scheduler.
    if(!prepared.parentJobId&&!this.stopRequested){
      const retry=this.job.tasks.find(task=>task.status==='queued'&&task.itemRetry);
      if(retry)this.stop(retry.itemRetry.reason);
    }
    for(const task of this.job.tasks)if(task.status!=='queued'&&task.itemRetry){
      task.lastRetry=task.itemRetry;delete task.itemRetry;
    }
    this.job.status=this.stopRequested?'stopped':'finished';this.job.finishedAt=new Date().toISOString();this.save();
    return this.job;
  }
}
