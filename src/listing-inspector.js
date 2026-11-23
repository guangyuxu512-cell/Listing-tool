import {inspectProduct} from './preflight.js';
import {failedCheckReport} from './listing-feedback.js';
import {readPlatformHistory,applyPlatformHistory} from './platform-history.js';
import {cachedCheck} from './check-cache.js';
import {isVendorFatal} from './vendor-fatal.js';
import {safeMessage} from './safe-message.js';

// Owns read-only inspection and its short-lived lookup caches. Publication and
// durable task state remain with the runner; persistent results stay in PDC.
export class ListingInspector {
  constructor({cloud,auth,vendor,fetcher,cancelled=()=>false,onCheck=()=>{},inspect=inspectProduct,history=readPlatformHistory,
    formatError=safeMessage}){
    Object.assign(this,{cloud,auth,vendor,fetcher,cancelled,onCheck,inspect,history,formatError});
    this.categoryCache=new Map();this.propertyCache=new Map();this.ruleCache=new Map();
    this.sizeTemplateCache=new Map();this.sourceCache=new Map();this.detailCache=new Map();this.editCache=new Map();
    this.historyCache=new Map();
    this.cachedCloud={categoryTree:(...args)=>cloud.categoryTree(...args),
      detail:id=>{if(!this.detailCache.has(id))this.detailCache.set(id,cloud.detail(id));return this.detailCache.get(id);},
      edit:id=>{if(!this.editCache.has(id))this.editCache.set(id,cloud.edit(id));return this.editCache.get(id);}};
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
  async check(target,productId){
    if(this.cancelled())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    const past=await this.past(target,productId);
    const existing=cachedCheck(past.rows,{productId,shopId:target.shop.id,groupId:target.groupId,accountKey:this.auth.accountKey});
    if(existing)return {...existing,reusedCheck:true};
    return this.checkFresh(target,productId,{past});
  }
  // Explicit group checks always inspect again; streaming tasks may first use
  // the versioned cache. Both paths share the same read-only inspection.
  async checkFresh(target,productId,{past={rows:[],unavailable:false},notify=true}={}){
    if(this.cancelled())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    let report;
    try{
      report=await this.inspect({cloud:this.cachedCloud,auth:this.auth,shopId:target.shop.id,groupId:target.groupId,
        productId,categoryCache:this.categoryCache,propertyCache:this.propertyCache,ruleCache:this.ruleCache,
        sizeTemplateCache:this.sizeTemplateCache,vendor:this.vendor,sourceCache:this.sourceCache,fetcher:this.fetcher});
    }catch(error){
      if(isVendorFatal(error)||error?.code==='STOPPED')throw error;
      report=await failedCheckReport({productId,groupId:target.groupId,message:this.formatError(error),
        detailCache:this.detailCache,editCache:this.editCache});
    }
    const leaf=report.category?.at(-1)?.id;
    applyPlatformHistory(report,past.rows,{shopId:target.shop.id,groupId:target.groupId,
      properties:leaf?(this.propertyCache.get(String(target.shop.id)+'|'+String(leaf))||[]):[]});
    if(past.unavailable){report.warnings||=[];report.warnings.push('上次平台缺项暂时无法核对');report.cacheUnavailable=true;}
    if(notify)await this.onCheck({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[report]});
    return report;
  }
}
