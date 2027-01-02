import {listingBrandDetail} from './shop-brand.js';
import {inspectProduct,resolveCategory} from './preflight.js';
import {failedCheckReport} from './listing-feedback.js';
import {readPlatformHistory,applyPlatformHistory} from './platform-history.js';
import {cachedCheck} from './check-cache.js';
import {isVendorFatal} from './vendor-fatal.js';
import {safeMessage} from './safe-message.js';
import {SharedProductChecks} from './shared-product-checks.js';
import {BatchCache} from './batch-cache.js';
import {skuRuleIssues} from './spec-rule.js';
import {productSkuPlan} from './sku-rule-client.js';
import {platformRuleIssues} from './platform-rules.js';
import {resolveSizeTemplate} from './size-template.js';
import {shelvesConfig,resolveAfterSale} from './listing-settings.js';
import {selectMainImages} from './product-images.js';
import {categoryProperties,categoryTree} from './shops.js';
import {mergePlatformAttributes,sourcePlatformData} from './source-data.js';
import {inspectCategoryAttributes} from './category-attributes.js';

// Owns read-only inspection and its short-lived lookup caches. Publication and
// durable task state remain with the runner; persistent results stay in PDC.
export class ListingInspector {
  constructor({cloud,auth,vendor,fetcher,cancelled=()=>false,onCheck=()=>{},inspect=inspectProduct,history=readPlatformHistory,
    formatError=safeMessage,sharedChecks=new SharedProductChecks(),productSnapshot=null,signal,ruleCache,brandCache}){
    Object.assign(this,{cloud,auth,vendor,fetcher,cancelled,onCheck,inspect,history,formatError,sharedChecks,productSnapshot,signal});
    this.currentRuleCache=ruleCache||new BatchCache();
    this.brandCache=brandCache||this.currentRuleCache;
    this.categoryCache=new Map();this.propertyCache=new Map();this.ruleCache=this.currentRuleCache;
    this.sizeTemplateCache=this.currentRuleCache;
    this.sourceCache={get:(parts,load)=>this.sharedChecks.originalSourceCache.get([String(this.auth.accountKey||''),...parts],load)};
    this.detailCache=new Map();this.editCache=new Map();
    this.historyCache=new Map();this.forceFresh=new Set();
    const read=async(id,field)=>{
      const cached=this.forceFresh.has(id)?null:await productSnapshot?.(id);
      return cached?.[field]??cloud[field==='snapshot'?'edit':'detail'](id,{signal});
    };
    this.cachedCloud={listingQuote:(id,shop)=>cloud.listingQuote(id,shop,{signal}),categoryTree:(...args)=>cloud.categoryTree(...args),skuPlan:(...args)=>cloud.skuPlan(...args),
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
      const packet=target.listingPackages?.[productId];
      if(packet||target.shopBrand)
        return await this.checkFresh(target,productId,{past:past||await this.past(target,productId),notify:!packet&&notify});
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
      const existing=!snapshot?.costVersion && cachedCheck(previous.rows,{productId,shopId:target.shop.id,groupId:target.groupId,
        accountKey:this.auth.accountKey,snapshot});
      const report=existing||await this.checkFresh(target,productId,{past:previous,notify:false,applyHistory:false});
      // Reuse the product's pass, but refresh old/untrusted supplier fields once
      // for all shops; older carrier-derived attributes may belong to another product.
      if(existing && report.sourceAttributesUnknown){
        const detail=await this.cachedCloud.detail(productId);
        if(detail?.product?.source_platform==='jushuitan' && detail.product.source_product_id){
          try{
            const source=await sourcePlatformData(this.vendor,detail.product.source_product_id,this.sourceCache);
            if(source){report.supplierAttributes=source.attributes;report.sourceEvidence=source.sourceEvidence;
              report.sourceRefreshShopId=String(target.shop.id);}
          }catch(error){
            if(error?.code!=='SOURCE_FORBIDDEN')throw error;
            const message=String(error.message||'供应商已禁止分销该商品');
            report.issues.push(message);report.issueDetails.push({kind:'platform',code:'supplier_forbidden',message});
            report.reusedCheck=false;
          }
        }
        report.sourceAttributesUnknown=false;
      }
      // This query includes every shop's report for the product. Keep it
      // alongside the shared product result, then apply it independently.
      return {...report,_productHistory:previous.rows.filter(row=>String(row?.productId)===String(productId))};
    });
    const {_productHistory,...report}=structuredClone(shared);
    if(String(report.id||'')!==String(productId))throw new Error('商品检查结果与任务商品不一致');
    const leaf=report.category?.at(-1)?.id;
    applyPlatformHistory(report,_productHistory,{shopId:target.shop.id,groupId:target.groupId,
      properties:leaf?(this.propertyCache.get(String(target.shop.id)+'|'+String(leaf))||[]):[]});
    // A reusable product preflight is not a reusable shop/category rule.
    // Refresh only the small rule/template metadata, never the full preflight.
    if(report.reusedCheck && leaf && typeof this.vendor?.productRule==='function'){
      const issues=[];
      report.warnings=(report.warnings||[]).filter(item=>item!=='商品尺码表缺失，本次使用匹配的店铺尺码表');
      try{
        const shop=String(target.shop.id);
        report.category=await resolveCategory(
          {categoryTree:parent=>categoryTree(this.auth,shop,parent,this.fetcher)},
          {targetCategory:report.category},this.categoryCache,shop);
        const [snapshot,detail,properties]=await Promise.all([
          this.cachedCloud.edit(productId),this.cachedCloud.detail(productId),
          this.currentRuleCache.get(['properties',target.shop.id,leaf],()=>categoryProperties(this.auth,target.shop.id,leaf,this.fetcher))]);
        this.propertyCache.set(String(target.shop.id)+'|'+String(leaf),properties);
        const checked=await productSkuPlan({cloud:this.cloud,cache:this.currentRuleCache,auth:this.auth,
          shopId:target.shop.id,shopName:target.shop.name,categoryId:leaf,productId,snapshot,
          getRule:()=>this.vendor.productRule(target.shop.id,leaf)});
        const rule=checked.rule;
        const loadOriginal=()=>detail?.product?.source_platform==='jushuitan'&&detail.product.source_product_id?
          sourcePlatformData(this.vendor,detail.product.source_product_id,this.sourceCache):Promise.resolve(null);
        const skuPlan=checked.plan;
        report.skuCheck=checked.skuCheck||{schemaVersion:1,categoryId:String(leaf),status:'unknown',dimensions:[]};
        report.skuCheckShopId=String(target.shop.id);
        if(checked.status==='checked'&&!checked.cached)report.warnings=[...new Set([...(report.warnings||[]),'当前 Token 没有共享规格规则缓存权限'])];
        issues.push(...platformRuleIssues(rule,snapshot,{mainImageCount:selectMainImages(detail.images).length}));
        try{
          issues.push(...(await resolveAfterSale({vendor:this.vendor,cache:this.currentRuleCache,rule,category:report.category,
            snapshot,loadOriginal})).issues);
        }catch(error){if(isVendorFatal(error))throw error;issues.push({kind:'compatibility',code:'after_sale_config',
          message:String(error.message||'读取聚水潭售后配置失败')});}
        issues.unshift(...(skuPlan?skuRuleIssues(skuPlan):[{kind:'platform',code:'sku_rule_unknown',tab:'sku',message:'平台未返回销售规格规则'}]));
        const data=listingBrandDetail(mergePlatformAttributes(detail,report.supplierAttributes||[]));
        const attrs=inspectCategoryAttributes(data,properties);
        issues.push(...attrs.issueDetails);
        report.warnings=[...new Set([...(report.warnings||[]),...attrs.warnings])];
        if(rule.componentTemplateRule?.sizeTemplateIsShow && rule.componentTemplateRule.sizeTemplateRequired){
          try{
            const config=await shelvesConfig(this.vendor,this.currentRuleCache);
            report.sizeTemplate=await resolveSizeTemplate({rule,snapshot,detail,mode:config?.sizeTemplateType,
              category:report.category,loadOriginal,
              loadShopTemplates:()=>this.currentRuleCache.get(['size-templates',target.shop.id],()=>this.vendor.sizeTemplates(target.shop.id))});
            if(report.sizeTemplate?.fallbackFromItem)report.warnings=[...new Set([...(report.warnings||[]),'商品尺码表缺失，本次使用匹配的店铺尺码表'])];
            report.sizeTemplateShopId=String(target.shop.id);report.sizeTemplateAccountMatches=true;
          }catch(error){if(isVendorFatal(error))throw error;issues.push({kind:'shop',code:'size_template',
            message:String(error.message||'读取尺码模板失败')});}
        }else report.sizeTemplate=null;
      }catch(error){
        if(isVendorFatal(error)||error?.code==='STOPPED')throw error;
        issues.push({kind:'platform',code:'check_unavailable',message:String(error.message||'类目规则检查失败')});
      }
      if(issues.length){
        report.issues||=[];report.issueDetails||=[];
        report.issues.push(...issues.map(issue=>issue.message));report.issueDetails.push(...issues);
        // This is a new target-shop rejection, not the old shared pass. Write
        // it back so the product library shows the current outcome.
        report.reusedCheck=false;
      }
    }else if(report.reusedCheck){
      report.skuCheck=leaf?{schemaVersion:1,categoryId:String(leaf),status:'unknown',dimensions:[]}:null;
      report.skuCheckShopId=String(target.shop.id);
      const issues=[{kind:'platform',code:'sku_rule_unknown',tab:'sku',message:'平台未返回销售规格规则'}];
      report.issues.push(...issues.map(issue=>issue.message));report.issueDetails.push(...issues);
      report.reusedCheck=false;
    }
    if(notify&&(!report.reusedCheck||report.sourceRefreshShopId===String(target.shop.id)||
      report.skuCheckShopId===String(target.shop.id)))await this.onCheck({shopId:target.shop.id,shopName:target.shop.name,
      groupId:target.groupId,reports:[report]});
    return report;
  }
  // A fresh check is needed only when no valid product result is available.
  async checkFresh(target,productId,{past={rows:[],unavailable:false},notify=true,applyHistory=true}={}){
    if(this.cancelled())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    let report;
    try{
      const listingPackage=target.listingPackages?.[productId];
      report=await this.inspect({cloud:this.cachedCloud,auth:this.auth,shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,
        productId,categoryCache:this.categoryCache,propertyCache:this.propertyCache,ruleCache:this.ruleCache,
        sizeTemplateCache:this.sizeTemplateCache,vendor:this.vendor,sourceCache:this.sourceCache,fetcher:this.fetcher,
        shopBrand:target.shopBrand,brandCache:this.brandCache,...(listingPackage?{listingPackage}:{})});
      if(String(report?.id||'')!==String(productId))throw new Error('商品检查结果与任务商品不一致');
    }catch(error){
      if(isVendorFatal(error)||error?.code==='STOPPED')throw error;
      report=await failedCheckReport({productId,groupId:target.groupId,message:this.formatError(error),
        detailCache:this.detailCache,editCache:this.editCache});
      if(error?.code==='SHOP_PRICING'){
        report.shopPriced=true;
        report.issueDetails=[{kind:'shop',code:'shop_pricing',tab:'sku',message:error.message}];
      }
      if(error?.code==='package_source_changed')report.issueDetails[0].code=error.code;
    }
    const leaf=report.category?.at(-1)?.id;
    if(applyHistory)applyPlatformHistory(report,past.rows,{shopId:target.shop.id,groupId:target.groupId,
      properties:leaf?(this.propertyCache.get(String(target.shop.id)+'|'+String(leaf))||[]):[]});
    if(past.unavailable){report.warnings||=[];report.warnings.push('上次平台缺项暂时无法核对');report.cacheUnavailable=true;}
    if(notify)await this.onCheck({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[report]});
    return report;
  }
}
