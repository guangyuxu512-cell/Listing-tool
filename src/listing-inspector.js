import {inspectProduct} from './preflight.js';
import {failedCheckReport} from './listing-feedback.js';
import {readPlatformHistory,applyPlatformHistory} from './platform-history.js';
import {cachedCheck} from './check-cache.js';
import {isVendorFatal} from './vendor-fatal.js';
import {safeMessage} from './safe-message.js';
import {SharedProductChecks} from './shared-product-checks.js';

// Owns read-only inspection and its short-lived lookup caches. Publication and
// durable task state remain with the runner; persistent results stay in PDC.
export class ListingInspector {
  constructor({cloud,auth,vendor,fetcher,cancelled=()=>false,onCheck=()=>{},inspect=inspectProduct,history=readPlatformHistory,
    formatError=safeMessage,sharedChecks=new SharedProductChecks(),productSnapshot=null,signal}){
    Object.assign(this,{cloud,auth,vendor,fetcher,cancelled,onCheck,inspect,history,formatError,sharedChecks,productSnapshot,signal});
    this.categoryCache=new Map();this.propertyCache=new Map();this.ruleCache=new Map();
    this.sizeTemplateCache=new Map();this.sourceCache=new Map();this.detailCache=new Map();this.editCache=new Map();
    this.historyCache=new Map();this.forceFresh=new Set();
    const read=async(id,field)=>{
      const cached=this.forceFresh.has(id)?null:await productSnapshot?.(id);
      return cached?.[field]??cloud[field==='snapshot'?'edit':'detail'](id,{signal});
    };
    this.cachedCloud={categoryTree:(...args)=>cloud.categoryTree(...args),
      detail:id=>{if(!this.detailCache.has(id))this.detailCache.set(id,read(id,'detail'));return this.detailCache.get(id);},
      edit:id=>{if(!this.editCache.has(id))this.editCache.set(id,read(id,'snapshot'));return this.editCache.get(id);}};
  }
  async loadHistory(productIds){
    try{return {rows:await this.history(this.cloud,productIds,{cancelled:this.cancelled}),unavailable:false};}
    catch(error){if(error?.code==='STOPPED')throw error;return {rows:[],unavailable:true};}
  }
  async past(target,productId){
    const index=target.productIds.indexOf(productId);
    if(index<0)throw new Error('商品不属于当前任务');
    const page=Math.floor(index/200),key=JSON.stringify([target.shop.id,target.groupId,page]);
    if(!this.historyCache.has(key))this.historyCache.set(key,this.loadHistory(target.productIds.slice(page*200,page*200+200)));
    return this.historyCache.get(key);
  }
  async check(target,productId,{past,notify=true}={}){
    try{
      const report=await this.checkShared(target,productId,{past,notify});
      // A cached failure must not hide a product that was repaired while it
      // waited in the batch. Successful results are rechecked before use.
      if(!this.productSnapshot||!report.issues?.length||!report.version)return report;
      const current=await this.cloud.edit(productId,{signal:this.signal});
      if(current.version===report.version)return report;
      this.detailCache.delete(productId);this.editCache.delete(productId);this.forceFresh.add(productId);
      try{return await this.checkFresh(target,productId,{past:past||await this.past(target,productId),notify});}
      finally{this.forceFresh.delete(productId);}
    }
    finally{if(this.productSnapshot){this.detailCache.delete(productId);this.editCache.delete(productId);}}
  }
  async checkShared(target,productId,{past,notify=true}={}){
    if(this.cancelled())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    const key=JSON.stringify([String(target.groupId),String(productId)]);
    const shared=await this.sharedChecks.run(key,target.shop.id,async()=>{
      const previous=past||await this.past(target,productId);
      const hasReady=previous.rows.some(row=>String(row?.productId)===String(productId)&&row?.stage==='check'&&row?.status==='ready');
      const snapshot=hasReady?await this.cachedCloud.edit(productId):undefined;
      const existing=cachedCheck(previous.rows,{productId,shopId:target.shop.id,groupId:target.groupId,
        accountKey:this.auth.accountKey,snapshot});
      const report=existing||await this.checkFresh(target,productId,{past:previous,notify:false,applyHistory:false});
      // This query includes every shop's report for the product. Keep it
      // alongside the shared product result, then apply it independently.
      return {...report,_productHistory:previous.rows.filter(row=>String(row?.productId)===String(productId))};
    });
    const {_productHistory,...report}=structuredClone(shared);
    if(String(report.id||'')!==String(productId))throw new Error('商品检查结果与任务商品不一致');
    const leaf=report.category?.at(-1)?.id;
    applyPlatformHistory(report,_productHistory,{shopId:target.shop.id,groupId:target.groupId,
      properties:leaf?(this.propertyCache.get(String(target.shop.id)+'|'+String(leaf))||[]):[]});
    if(notify&&!report.reusedCheck)await this.onCheck({shopId:target.shop.id,shopName:target.shop.name,
      groupId:target.groupId,reports:[report]});
    return report;
  }
  // A fresh check is needed only when no valid product result is available.
  async checkFresh(target,productId,{past={rows:[],unavailable:false},notify=true,applyHistory=true}={}){
    if(this.cancelled())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    let report;
    try{
      report=await this.inspect({cloud:this.cachedCloud,auth:this.auth,shopId:target.shop.id,groupId:target.groupId,
        productId,categoryCache:this.categoryCache,propertyCache:this.propertyCache,ruleCache:this.ruleCache,
        sizeTemplateCache:this.sizeTemplateCache,vendor:this.vendor,sourceCache:this.sourceCache,fetcher:this.fetcher});
      if(String(report?.id||'')!==String(productId))throw new Error('商品检查结果与任务商品不一致');
    }catch(error){
      if(isVendorFatal(error)||error?.code==='STOPPED')throw error;
      report=await failedCheckReport({productId,groupId:target.groupId,message:this.formatError(error),
        detailCache:this.detailCache,editCache:this.editCache});
    }
    const leaf=report.category?.at(-1)?.id;
    if(applyHistory)applyPlatformHistory(report,past.rows,{shopId:target.shop.id,groupId:target.groupId,
      properties:leaf?(this.propertyCache.get(String(target.shop.id)+'|'+String(leaf))||[]):[]});
    if(past.unavailable){report.warnings||=[];report.warnings.push('上次平台缺项暂时无法核对');report.cacheUnavailable=true;}
    if(notify)await this.onCheck({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[report]});
    return report;
  }
}
