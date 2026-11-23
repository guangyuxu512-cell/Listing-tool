import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {categoryProperties,listFreight} from './shops.js';
import {checkProduct,inspectProduct} from './preflight.js';
import {ListingInspector} from './listing-inspector.js';
import {safeId} from './vendor-api.js';
import {readProgress} from './progress.js';
import {queryTaskOutcome} from './task-outcome.js';
import {carrierKey} from './pending.js';
import {mergePlatformAttributes} from './source-data.js';
import {prepareProductImages,clearWhiteGroundImage} from './product-images.js';
import {mediaCache,prepareProductMedia} from './product-media.js';
import {applySizeTemplate} from './size-template.js';
import {validSaleType} from './sale-mode.js';
import {isVendorFatal} from './vendor-fatal.js';
import {JOB_FILENAME} from './account-journal.js';
import {BatchCache,BATCH_METADATA_TTL_MS} from './batch-cache.js';
import {adaptAttributes} from './attribute-adapter.js';

const wait=(ms,signal)=>new Promise((resolve,reject)=>{
  if(signal?.aborted){reject(Object.assign(new Error('已停止'),{code:'STOPPED'}));return;}
  const done=()=>{signal?.removeEventListener('abort',stop);resolve();};
  const timer=setTimeout(done,ms);
  const stop=()=>{clearTimeout(timer);signal.removeEventListener('abort',stop);reject(Object.assign(new Error('已停止'),{code:'STOPPED'}));};
  signal?.addEventListener('abort',stop,{once:true});
});
const clone=value=>JSON.parse(JSON.stringify(value));
const text=value=>String(value??'').trim();
function recentCarrier(evidence,code,now){
  const age=now-Number(evidence?.foundAt);
  if(!Number.isFinite(age)||age<0||age>=BATCH_METADATA_TTL_MS||text(evidence?.code)!==text(code))return null;
  try{return {spu:safeId(evidence.carrier?.spu,'货源商品 ID'),co:safeId(evidence.carrier?.co,'货源供应商 ID')};}
  catch{return null;}
}
function uncertain(message,cause){
  const paused=isVendorFatal(cause);
  const error=new Error(paused?message+'。'+cause.message:message);
  error.uncertain=true;
  if(paused)error.code=cause.code;
  return error;
}

export function supplierSkuMap(detail){
  const invalid=message=>Object.assign(new Error(message),{code:'SOURCE_SKU_INVALID'});
  if(!Array.isArray(detail?.itemSkuList)||!detail.itemSkuList.length)throw invalid('聚水潭货源没有 SKU');
  const out=Object.create(null);
  for(const sku of detail.itemSkuList){
    let code;try{code=safeId(sku.itemCode,'货源 SKU 编码');}catch{throw invalid('聚水潭货源 SKU 编码无效');}
    if(Object.hasOwn(out,code))throw invalid('聚水潭货源 SKU 编码重复');
    if(sku.supplyPrice===null||sku.supplyPrice===undefined||!Number.isFinite(Number(sku.supplyPrice))||Number(sku.supplyPrice)<=0)
      throw invalid('聚水潭货源缺少 SKU 供货价');
    out[code]={supplyPrice:String(sku.supplyPrice),dealPriceNinetyMax:sku.dealPriceNinetyMax??null};
  }
  return out;
}

function getBrandName(detail){
  const attrs=detail.targetAttributes?.length?detail.targetAttributes:(detail.sourceAttributes||[]);
  const brand=attrs.find(x=>text(x.name)==='品牌');
  const values=(brand?.values||[]).map(text).filter(Boolean);
  if(!values.length && Array.isArray(brand?.valueItems))values.push(...brand.valueItems.map(x=>text(x.name)).filter(Boolean));
  if(new Set(values).size!==1)throw new Error('商品品牌未填写或不唯一');
  return values[0];
}

export function validatePayload(payload,{shopId,freightId,carrier,category,snapshot,supplierSkus,requiresSupplier,saleType}){
  const param=payload?.shopShelvesParams?.[0],item=param?.itemParam?.[0],u=payload?.upsertDouYinData;
  if(!validSaleType(saleType)||payload?.saleType!==saleType||u?.saleType!==saleType)throw new Error('商品上架方式检查未通过');
  if(payload?.mainVideo || u?.mainVideo)throw new Error('商品包含未核实的视频素材');
  if(text(payload?.product?.whiteGroundImage)||text(u?.whiteGroundImage)||text(payload?.whiteGroundImage))
    throw new Error('白底图未清空，已停止提交');
  if(String(param?.shopId)!==shopId||String(param?.costTemplateId)!==freightId||
      String(item?.itemSpuId)!==carrier.spu||String(payload?.coId)!==carrier.co ||
      String(payload?.shopReleaseInfo?.shopId)!==shopId || String(payload?.shopReleaseInfo?.itemSpuId)!==carrier.spu ||
      String(u?.shopShelvesFreights?.[0]?.shopId)!==shopId || String(u?.shopShelvesFreights?.[0]?.data?.id)!==freightId)
    throw new Error('店铺、运费模板或货源绑定检查未通过');
  if(JSON.stringify((payload.categoryData||[]).map(String))!==JSON.stringify(category.map(x=>String(x.id))))throw new Error('商品类目检查未通过');
  const seen=[];
  const walk=value=>{
    if(!value||typeof value!=='object')return;
    if(Array.isArray(value)){for(const item of value)walk(item);return;}
    for(const [key,item] of Object.entries(value)){
      if(key==='shopId'&&item!==null&&item!==undefined&&String(item)!=='')seen.push(String(item));
      if(key==='shopIds'&&Array.isArray(item))seen.push(...item.map(String));
      walk(item);
    }
  };
  walk(payload);
  if(seen.some(value=>value!==shopId))throw new Error('发布数据中包含其他店铺');
  const rows=u?.skuInfo?.goodsSkuDetail;
  if(!Array.isArray(rows)||rows.length!==snapshot.skus.length)throw new Error('SKU 数量检查未通过');
  const groups=snapshot.specGroups||[],dimensions=u?.skuInfo?.goodsSku;
  if(!Array.isArray(dimensions)||dimensions.length!==groups.length)throw new Error('SKU 规格维度检查未通过');
  const normal=value=>text(value).replace(/\s*[|^,]+\s*/g,'/').replace(/^\/+|\/+$/g,'');
  for(const [index,group] of groups.entries()){
    const dimension=dimensions[index],values=group.values||[];
    if(text(dimension?.label)!==normal(group.name).split('（')[0] || !Array.isArray(dimension?.value) || dimension.value.length!==values.length)
      throw new Error('SKU 规格维度检查未通过');
    for(const [valueIndex,value] of values.entries()){
      const converted=dimension.value[valueIndex];
      if(text(converted?.label)!==normal(value.name) || text(converted?.pic?.url)!==text(value.url))
        throw new Error('SKU 规格名称或图片检查未通过');
    }
  }
  for(const [index,source] of snapshot.skus.entries()){
    const sku=rows[index],code=text(source.merchantCode);
    if(!Array.isArray(sku?.skus)||sku.skus.length!==groups.length)throw new Error('SKU 规格组合检查未通过');
    for(const [dimensionIndex,group] of groups.entries()){
      const valueIndex=(group.values||[]).findIndex(value=>String(value.id)===String(source.specIds?.[dimensionIndex]));
      const dimension=dimensions[dimensionIndex],value=dimension.value[valueIndex],selected=sku.skus[dimensionIndex];
      if(valueIndex<0||String(selected?.kid)!==String(dimension.name)||String(selected?.vid)!==String(value?.value)||
        text(selected?.k)!==text(dimension.label)||text(selected?.v)!==text(value?.label))
        throw new Error('SKU 规格组合检查未通过');
    }
    if(Number(sku.price)!==Number(source.price)||Number(sku.quantity)!==Number(source.stock)||
       (code && text(sku.itemNo)!==code)||Boolean(sku.douYinSkuDetailExtra?.skuStatus)!==(source.enabled!==false))
      throw new Error('SKU 售价、库存或编码检查未通过');
    if(requiresSupplier && (!supplierSkus[code] || Number(sku.supplyPrice)!==Number(supplierSkus[code].supplyPrice)))
      throw new Error('SKU 供货价检查未通过');
  }
  return true;
}

export class PublisherRunner {
  constructor({cloud,api,auth,template,engine,directory,onProgress,onCheck=()=>{},onRecover=()=>{},acquireCarrier,fetcher=fetch,sleep=wait,now=Date.now,inspect=inspectProduct}){
    Object.assign(this,{cloud,api,auth,template,engine,directory,onProgress,onCheck,onRecover,acquireCarrier,fetcher,sleep,now,inspect});
    this.stopRequested=false;this.lastAttemptAt=null;this.job=null;
    this.mediaCache=mediaCache();
    this.metadataCache=new BatchCache({now});
    this.stopSignal=new AbortController();
    fs.mkdirSync(directory,{recursive:true});
    this.journalPath=path.join(directory,JOB_FILENAME);
  }
  save(){
    const tmp=this.journalPath+'.tmp';fs.writeFileSync(tmp,JSON.stringify(this.job,null,2),{encoding:'utf8',mode:0o600});
    fs.renameSync(tmp,this.journalPath);
  }
  stop(){this.stopRequested=true;this.stopSignal.abort();}
  update(target){
    const tasks=this.job.tasks.filter(x=>x.shopId===target.shop.id),done=tasks.filter(x=>['success','failed','uncertain','deferred'].includes(x.status));
    const current=tasks.find(x=>['watching','checking','preparing'].includes(x.status));
    this.onProgress?.({phase:'publish',shopId:target.shop.id,shopName:target.shop.name,completed:done.length,total:tasks.length,
      success:done.filter(x=>x.status==='success').length,failed:done.filter(x=>x.status==='failed').length,
      uncertain:done.filter(x=>x.status==='uncertain').length,deferred:done.filter(x=>x.status==='deferred').length,
      current:current?.progressMessage||(current?.status==='checking'?'正在检查商品…':current?.status==='preparing'?'正在准备商品…':'')});
  }
  async readCloud(report){
    const options={signal:this.stopSignal.signal};
    const [detail,snapshot]=await Promise.all([this.cloud.detail(report.id,options),this.cloud.edit(report.id,options)]);
    return {detail,snapshot,loadedAt:this.now()};
  }
  async reconcileCarrier(key){
    const waiting=(this.job?.tasks||[]).filter(task=>task.status==='uncertain'&&task.progressId&&task.carrier&&carrierKey(task.carrier)===key);
    for(const task of waiting){
      const {result}=await queryTaskOutcome(this.api,task);
      if(!['success','failed'].includes(result?.state))continue;
      task.status=result.state;task.message=result.state==='failed'?String(result.message||'平台返回失败').slice(0,240):'';
      if(result.state==='success')task.result=result.result||{verifiedByLog:true};
      task.recoveredFromUnknown=true;this.save();await this.onRecover({...task});
    }
    const stillWaiting=[...(this.job?.pendingTasks||[]),...(this.job?.tasks||[])].some(task=>
      ['uncertain','watching','submitting','upserting'].includes(task.status)&&task.carrier&&carrierKey(task.carrier)===key);
    if(!stillWaiting&&waiting.length)this.pendingLocks.keys=this.pendingLocks.keys.filter(value=>value!==key);
  }
  async one(target,report,record,saleType,lease,prefetch,onWatching){
    let data=prefetch?await prefetch:null;
    // A prefetched detail is only usable briefly and after a fresh version read.
    if(data && this.now()-data.loadedAt>=0 && this.now()-data.loadedAt<BATCH_METADATA_TTL_MS){
      const current=await this.cloud.edit(report.id,{signal:this.stopSignal.signal});
      data=!data.snapshot?.version||current?.version!==data.snapshot.version?null:{...data,snapshot:current};
    } else data=await this.readCloud(report);
    if(!data)data=await this.readCloud(report);
    let {detail,snapshot}=data;
    if(!report.version || snapshot.version!==report.version){
      // Refresh the complete shop-specific check, then fence it against a
      // second edit before using any data. Never reuse the old report.
      const latest=await this.inspect({cloud:this.cloud,auth:this.auth,shopId:target.shop.id,groupId:target.groupId,
        productId:report.id,vendor:this.api,fetcher:this.fetcher});
      if(!latest?.version||!Array.isArray(latest.issues))throw new Error('商品已更改，重新检查未取得完整结果');
      record.productVersion=latest.version;record.issueDetails=latest.issueDetails||[];record.title=latest.title||record.title;
      await this.onCheck({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[latest]});
      if(latest.issues?.length)throw new Error(latest.issues.join('；'));
      data=await this.readCloud(latest);
      if(data.snapshot?.version!==latest.version)throw new Error('商品资料持续变化，请重新检查');
      const confirm=await this.cloud.edit(report.id,{signal:this.stopSignal.signal});
      if(confirm?.version!==latest.version)throw new Error('商品资料持续变化，请重新检查');
      detail=data.detail;snapshot=confirm;report=latest;
    }
    detail=prepareProductImages(mergePlatformAttributes(detail,report.supplierAttributes||[]));
    if(!report.version || snapshot.version!==report.version)throw new Error('商品已更改，请重新检查');
    const baseCheck=checkProduct(detail,snapshot,target.groupId);
    if(baseCheck.issues.length)throw new Error(baseCheck.issues.join('；'));
    let requiresSupplier=detail.product.source_platform==='jushuitan' && !!text(detail.product.source_product_id),carrier,supplierSkus={};
    if(requiresSupplier){
      carrier=recentCarrier(report.sourceEvidence,detail.product.source_product_id,this.now());
      try{if(!carrier)carrier=await this.api.findSource(detail.product.source_product_id);}
      catch(error){if(error?.code!=='SOURCE_NOT_FOUND')throw error;requiresSupplier=false;}
    }
    if(requiresSupplier){
      const supplierDetail=await this.api.detail(carrier);
      try{
        supplierSkus=supplierSkuMap(supplierDetail);
        if(snapshot.skus.some(row=>!text(row.merchantCode)||!supplierSkus[text(row.merchantCode)]))
          throw Object.assign(new Error('商品库 SKU 与原货源不一致'),{code:'SOURCE_SKU_INVALID'});
      }catch(error){if(error?.code!=='SOURCE_SKU_INVALID')throw error;requiresSupplier=false;supplierSkus={};}
    }
    if(!requiresSupplier)carrier={spu:safeId(this.template.shopShelvesParams?.[0]?.itemParam?.[0]?.itemSpuId,'原上架资料'),
      co:safeId(this.template.coId,'原上架供应商')};
    const key=carrierKey(carrier);
    if(this.pendingLocks?.keys?.includes(key))await this.reconcileCarrier(key);
    if(this.pendingLocks?.unknown || this.pendingLocks?.keys?.includes(key)){
      record.blockedCarrier={spu:carrier.spu,co:carrier.co};
      const error=new Error('这件商品使用的资料仍有上次任务待确认');error.code='CARRIER_WAITING';throw error;
    }
    delete record.blockedCarrier;
    lease.release=await this.acquireCarrier?.(key,this.stopSignal.signal);
    if (this.stopRequested) throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    return this.publishProduct({target,report,record,saleType,detail,snapshot,carrier,supplierSkus,requiresSupplier,onWatching});
  }

  async publishProduct({target,report,record,saleType,detail,snapshot,carrier,supplierSkus,requiresSupplier,onWatching}){
    record.carrier={spu:carrier.spu,co:carrier.co};this.save();
    const [store,freightData,channel]=await Promise.all([this.api.store(carrier,target.shop.id),
      this.metadataCache.get(['freight',target.shop.id],()=>listFreight(this.auth,target.shop.id,this.fetcher)),
      this.api.platform(carrier)]);
    const freight=freightData.items.find(x=>x.id===target.freightId);
    if(!freight)throw new Error('运费模板已不可用');
    let sourceBase=channel;
    if(!sourceBase && requiresSupplier){sourceBase=await this.api.supplier(carrier);if(sourceBase){sourceBase=clone(sourceBase);delete sourceBase.id;}}
    if(!sourceBase || typeof sourceBase!=='object')throw new Error('聚水潭商品资料不可用');
    carrier.id=channel?.id?safeId(channel.id,'商品资料 ID'):'';
    const category=report.category;
    if(!Array.isArray(category)||!category.length)throw new Error('商品类目未确认');
    ({detail,snapshot}=await prepareProductMedia({detail,snapshot,api:this.api,cache:this.mediaCache,signal:this.stopSignal.signal}));
    if(this.stopRequested)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    const firstImage=(detail.images||[]).filter(x=>x.image_type==='main'&&x.source_url).sort((a,b)=>a.sort_order-b.sort_order)[0]?.source_url;
    if(!firstImage)throw new Error('商品主图缺失');
    const leaf=category.at(-1).id,brandName=getBrandName(detail);
    const [properties,brand,forecast]=await Promise.all([
      this.metadataCache.get(['properties',target.shop.id,leaf],()=>categoryProperties(this.auth,target.shop.id,leaf,this.fetcher)),
      this.metadataCache.get(['brand',target.shop.id,leaf,brandName],()=>this.api.brand(target.shop.id,leaf,brandName)),
      this.api.forecast(target.shop.id,carrier,detail.product.title,firstImage,category)
    ]);
    detail=adaptAttributes(detail,properties);
    const payload=clearWhiteGroundImage(await this.engine({template:this.template,detail,snapshot,category,properties,store,freight,brand,carrier,
      forecast,supplierSkus,requiresSupplier,saleType}));
    applySizeTemplate(payload,report.sizeTemplate);
    validatePayload(payload,{shopId:target.shop.id,freightId:target.freightId,carrier,category,snapshot,supplierSkus,requiresSupplier,saleType});
    const original=clone(sourceBase);
    const backupDir=path.join(this.directory,'backups');fs.mkdirSync(backupDir,{recursive:true});
    fs.writeFileSync(path.join(backupDir,randomUUID()+'.json'),JSON.stringify({carrier,source:original},null,2),{encoding:'utf8',mode:0o600,flag:'wx'});
    const update={...clone(sourceBase),...clone(payload.upsertDouYinData),itemSpuId:carrier.spu,itemCoId:carrier.co,
      shopId:target.shop.id,shelvesType:'DISTRIBUTION',originator:'CHANNEL',brandId:String(brand.brandId),
      brandName:brand.brandName,categoryData:category.map(x=>x.id),leafCategoryId:leaf};
    update.categoryPropStr=JSON.stringify(update.newProductFormat||{});
    if(!carrier.id)update.id=null;
    record.status='upserting';this.save();
    await this.api.upsert(update);
    let refreshed;
    try {refreshed=await this.api.platform(carrier);}catch(error){throw uncertain('商品资料已提交，复核失败，请检查聚水潭',error);}
    if(!refreshed?.id || String(refreshed.itemSpuId)!==carrier.spu || String(refreshed.itemCoId)!==carrier.co ||
        JSON.stringify((refreshed.categoryData||[]).map(String))!==JSON.stringify(category.map(x=>String(x.id))))
      throw uncertain('商品资料已提交，但复核不一致，请检查聚水潭');
    payload.product.id=safeId(refreshed.id,'商品资料 ID');payload.upsertDouYinData.id=payload.product.id;
    record.status='submitting';this.save();
    const response=await this.api.submit(payload),progressId=text(response?.progressId);
    if(!progressId)throw uncertain('上架请求已提交，但未返回进度编号，请检查店铺');
    record.status='watching';record.progressId=progressId;this.save();
    onWatching?.();
    // Other products with independent source records may continue while this
    // submission finishes; the exact carrier stays reserved until confirmed.
    const deadline=this.now()+45000;
    let nextLogCheck=this.now()+6000;
    while(this.now()<deadline){
      let current;
      try{current=await this.api.progress(progressId,target.shop.id);}catch(error){throw uncertain('上架已提交，进度读取失败，请检查店铺',error);}
      const result=readProgress(current);
      if(result.state==='failed'){
        const error=new Error(result.message);
        if(/操作过于频繁|风控|安全验证|安全认证|登录失效|授权失效/.test(result.message))error.code='VENDOR_PAUSE';
        throw error;
      }
      if(result.state==='success')return result.result;
      if(typeof this.api.batchResult==='function' && (result.state==='unresolved'||this.now()>=nextLogCheck)){
        nextLogCheck=this.now()+10000;
        let log=null;
        try{log=await this.api.batchResult(progressId,target.shop.id);}
        catch(error){if(isVendorFatal(error))throw uncertain('上架已提交，结果待确认',error);}
        if(log?.state==='success')return log.result;
        if(log?.state==='failed'){
          const error=new Error(log.message);
          if(/操作过于频繁|风控|安全验证|安全认证|登录失效|授权失效/.test(log.message))error.code='VENDOR_PAUSE';
          throw error;
        }
      }
      if(result.state==='unresolved')throw uncertain('上架已结束，但未返回商品结果，请检查店铺');
      const progressMessage=result.message;
      if(progressMessage!==record.progressMessage){record.progressMessage=progressMessage;this.save();this.update(target);}
      await this.sleep(3000);
    }
    throw uncertain('上架仍在处理，请到店铺确认结果');
  }
  async run(prepared){
    const {plan,results,saleType}=prepared;
    if(!validSaleType(saleType))throw new Error('请选择上架方式');
    this.pendingLocks=prepared.pendingLocks||{unknown:false,keys:[]};
    this.job={version:1,id:randomUUID(),accountKey:this.auth.accountKey||'',saleType,status:'running',createdAt:new Date().toISOString(),
      ...(prepared.remoteTaskId?{remoteTaskId:prepared.remoteTaskId}:{}),
      pendingTasks:prepared.pendingTasks||[],completedTasks:prepared.completedTasks||[],tasks:[]};
    for(const target of plan){
      const reports=results.find(x=>x.shopId===target.shop.id)?.reports||[];
      for(const report of reports)this.job.tasks.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,productId:report.id,
        title:report.title,productVersion:report.version||'',status:'queued',message:''});
    }
    this.save();for(const target of plan)this.update(target);
    const inspector=prepared.streamChecks?new ListingInspector({cloud:this.cloud,auth:this.auth,vendor:this.api,
      fetcher:this.fetcher,cancelled:()=>this.stopRequested,inspect:this.inspect,onCheck:this.onCheck}):null;
    const max=Math.max(...plan.map(x=>x.productIds.length)),entries=[];
    for(let index=0;index<max;index++)for(const target of plan){
      const report=results.find(x=>x.shopId===target.shop.id)?.reports[index];
      if(report)entries.push({target,report});
    }
    let queuedPrefetch=null,revisited=false;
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
      const {target}=entries[index];let {report}=entries[index];
      const record=this.job.tasks.find(x=>x.shopId===target.shop.id&&x.productId===report.id);
      if(report.pendingCheck){
        record.status='checking';this.save();this.update(target);
        try{
          report=await inspector.check(target,report.id);entries[index].report=report;
          record.title=report.title||record.title;record.productVersion=report.version||'';
          record.issueDetails=report.issueDetails||[];
        }catch(error){
          record.status=error?.code==='STOPPED'?'queued':'failed';record.message=String(error?.message||'检查失败').slice(0,240);
          if(isVendorFatal(error)||error?.code==='VENDOR_PAUSE'){this.stopRequested=true;this.stopSignal.abort();}
          this.save();this.update(target);if(this.stopRequested)break;continue;
        }
      }
      if(report.issues.length){record.status='failed';record.message=report.issues.join('；');this.save();this.update(target);continue;}
      const remaining=this.lastAttemptAt===null?0:15000-(this.now()-this.lastAttemptAt);
      if(remaining>0){
        try{await this.sleep(remaining,this.stopSignal.signal);}
        catch(error){if(this.stopRequested||error?.code==='STOPPED')break;throw error;}
      }
      if(this.stopRequested)break;
      this.lastAttemptAt=this.now();
      record.status='preparing';record.attempted=true;this.save();
      const lease={};
      const prefetch=queuedPrefetch?.entry===entries[index]?queuedPrefetch.promise:null;
      queuedPrefetch=null;
      const onWatching=()=>{
        const next=entries.slice(index+1).find(entry=>!entry.report.issues.length);
        // Only start a read after the same 15-second product interval. No
        // supplier calls or writes run ahead of the preceding result.
        if(!next||this.stopRequested||this.now()-this.lastAttemptAt<15000)return;
        queuedPrefetch={entry:next,promise:this.readCloud(next.report).catch(()=>null)};
      };
      try{
        const result=await this.one(target,report,record,saleType,lease,prefetch,onWatching);record.status='success';record.result=result;
      }catch(error){
        record.status=error?.uncertain?'uncertain':error?.code==='STOPPED'?'queued':error?.code==='CARRIER_WAITING'?'deferred':'failed';record.message=String(error?.message||'上架失败').slice(0,240);
        if(error?.uncertain && record.carrier){
          const key=carrierKey(record.carrier);
          if(!this.pendingLocks.keys.includes(key))this.pendingLocks.keys.push(key);
        }
        if((error?.uncertain&&!record.carrier) || isVendorFatal(error) || error?.code==='VENDOR_PAUSE'){
          this.stopRequested=true;this.stopSignal.abort();
        }
      } finally {
        // Make the prior outcome visible before another window can use this carrier.
        try { this.save(); } finally { lease.release?.(); }
      }
      this.update(target);
    }
    this.job.status=this.stopRequested?'stopped':'finished';this.job.finishedAt=new Date().toISOString();this.save();
    return this.job;
  }
}
