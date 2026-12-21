import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {makeCheckCache} from './check-cache.js';

export const feedbackFolder=base=>'feedback-'+createHash('sha256').update(base).digest('hex').slice(0,16);

const clean=value=>String(value??'').replace(/https?:\/\/\S+/gi,'[链接已隐藏]')
  .replace(/pdc_[A-Za-z0-9_-]+|Bearer\s+\S+/gi,'[凭据已隐藏]')
  .replace(/\b(?:cookie|token|authorization)\s*[:=]\s*\S+/gi,'[凭据已隐藏]').slice(0,500);

export function classifyListingIssue(value){
  const message=clean(value)||'结果待确认';
  if(/尺码模板|运费模板|安装服务模板/.test(message))return {kind:'shop',code:'shop_template',message};
  if(/售后服务|保修/.test(message))return {kind:'compatibility',code:'after_sale',message};
  if(/缺少必填属性|类目属性需完善|类目属性填写不完整\s*[，,]?\s*请补充/.test(message))
    return {kind:'product',code:'missing_attribute',message,tab:'attributes'};
  if(/必填属性无法匹配/.test(message))return {kind:'compatibility',code:'attribute_unmatched',message,tab:'attributes'};
  if(/图片审核中|图片长时间未通过审核/.test(message))
    return {kind:'platform',code:'image_review_pending',message,tab:'images'};
  if(/sku\s*图无法部分上传/i.test(message))
    return {kind:'product',code:'sku_images_partial',message,tab:'sku'};
  if(/各\s*SKU\s*售卖价[\s\S]{0,40}?最高价需在最低价的\s*\d+(?:\.\d+)?\s*倍以内/i.test(message))
    return {kind:'product',code:'sku_price_ratio',message,tab:'sku'};
  if(/主图|详情图|SKU图|规格图/.test(message))return {kind:'product',code:'images',message,tab:'images'};
  if(/缺少.*类目|类目名称或层级无法确认|类目 ID 与名称不一致/.test(message))
    return {kind:'product',code:'category',message,tab:'base',fieldId:'category'};
  if(/SKU 规格|SKU 库存|SKU 价格/.test(message))return {kind:'product',code:'sku',message,tab:'sku'};
  if(/无法转换|当前程序尚不支持|格式不支持/.test(message))return {kind:'compatibility',code:'conversion',message};
  return {kind:'platform',code:'platform_result',message};
}

const validVersion=value=>/^[a-f0-9]{64}$/.test(String(value||''));

// A failed inspection can still be reported when both product reads completed.
// Never attach a later or unrelated version to an earlier failure.
export async function failedCheckReport({productId,groupId,message,detailCache,editCache}){
  const [detailResult,editResult]=await Promise.allSettled([
    detailCache.get(productId),editCache.get(productId)
  ]);
  const product=detailResult.status==='fulfilled'?detailResult.value?.product:null;
  const snapshot=editResult.status==='fulfilled'?editResult.value:null;
  const sameProduct=String(product?.product_id||'')===String(productId);
  const sameGroup=sameProduct && String(product.group_id||'')===String(groupId);
  const version=sameGroup && validVersion(snapshot?.version)?String(snapshot.version):'';
  return {id:productId,title:sameProduct?String(product.title||''):'',version,
    issues:[message],issueDetails:[classifyListingIssue(message)],
    warnings:version?[]:['此商品的检查结果未写回商品库：无法确认商品版本或分组']};
}

function fromDetail(issue){
  const kind=['product','shop','compatibility','platform'].includes(issue?.kind)?issue.kind:'platform';
  const code=/^[a-z0-9_]{1,80}$/.test(String(issue?.code||''))?issue.code:'platform_result';
  const tab=['base','images','attributes','sku'].includes(issue?.tab)?issue.tab:undefined;
  return {kind,code,message:clean(issue?.message)||'结果待确认',...(tab?{tab}:{}),
    ...(tab&&issue?.fieldId?{fieldId:String(issue.fieldId).slice(0,100)}:{})};
}
const safeSkuText=value=>typeof value==='string' && value.trim().length>0 && value.length<=200 &&
  !/[\x00-\x1f]|https?:\/\/|pdc_[A-Za-z0-9_-]+|Bearer\s+|\b(?:cookie|token|authorization)\s*[:=]/i.test(value);
function safeSkuCheck(value){
  if(!value || value.schemaVersion!==1 || !/^[1-9]\d{0,29}$/.test(String(value.categoryId||'')) ||
    !['verified','invalid','unknown'].includes(value.status) || !Array.isArray(value.dimensions) || value.dimensions.length>3)return null;
  if(value.status==='verified'&&(!value.dimensions.length||value.dimensions.some(dimension=>!dimension.values?.length)))return null;
  for(const dimension of value.dimensions){
    if(!safeSkuText(dimension?.sourceName) || (dimension.platformName!==null&&!safeSkuText(dimension.platformName)) ||
      (dimension.platformId!==null&&!/^[1-9]\d{0,29}$/.test(String(dimension.platformId))) ||
      ![true,false,null].includes(dimension.required) || ![true,false,null].includes(dimension.allowCustom) ||
      !Array.isArray(dimension.values) || dimension.values.length>500)return null;
    for(const item of dimension.values){
      if(!safeSkuText(item?.name) || !['standard','custom','measure','invalid','unknown'].includes(item.status) ||
        (item.status==='standard' ? !/^[1-9]\d{0,29}$/.test(String(item.optionId||'')) : item.optionId!==null) ||
        (value.status==='verified'&&(['invalid','unknown'].includes(item.status)||
          (item.status==='custom'&&dimension.allowCustom!==true))))return null;
    }
  }
  return {schemaVersion:1,categoryId:String(value.categoryId),status:value.status,
    dimensions:value.dimensions.map(dimension=>({sourceName:dimension.sourceName,platformName:dimension.platformName,
      platformId:dimension.platformId===null?null:String(dimension.platformId),required:dimension.required,
      allowCustom:dimension.allowCustom,values:dimension.values.map(item=>({name:item.name,status:item.status,
        optionId:item.optionId===null?null:String(item.optionId)}))}))};
}
function base(productId,version,groupId,shopId,shopName,stage,observedAt){
  if(!/^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$/i.test(String(productId||''))||String(productId).length>128||
    !validVersion(version)||!/^[a-f0-9-]{36}$/i.test(String(groupId||''))||!/^\d{1,30}$/.test(String(shopId||'')))return null;
  return {productId:String(productId),version,groupId:String(groupId),shopId:String(shopId),
    shopName:clean(shopName).slice(0,100)||'店铺 '+shopId,stage,observedAt};
}

// The older product-library acknowledgement is a count, not an item list.
// If fewer rows were changed, only a matching or newer stored record proves
// that an individual feedback item is already covered.
function containsReport(actual,expected){
  if(expected===null||typeof expected!=='object')return actual===expected;
  if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&
    expected.every((item,index)=>containsReport(actual[index],item));
  return !!actual&&typeof actual==='object'&&!Array.isArray(actual)&&
    Object.keys(expected).every(key=>key==='observedAt'||containsReport(actual[key],expected[key]));
}

async function confirmCovered(cloud,reports){
  const productIds=[...new Set(reports.map(item=>String(item.productId)))];
  const result=await cloud.request('/api/v1/listing-readiness/query',{productIds});
  if(!Array.isArray(result?.reports))throw new Error('商品库反馈确认不完整');
  for(const sent of reports){
    const matches=result.reports.filter(row=>row?.productId===sent.productId&&row.shopId===sent.shopId&&
      row.stage===sent.stage&&row.version===sent.version&&row.groupId===sent.groupId&&row.stale!==true);
    if(matches.length!==1)throw new Error('商品库反馈确认不完整');
    const observed=Date.parse(matches[0].observedAt),original=Date.parse(sent.observedAt);
    if(!Number.isFinite(observed)||!Number.isFinite(original)||observed<original||
      (observed===original&&!containsReport(matches[0],sent)))throw new Error('商品库反馈确认不完整');
  }
}

export function checkReports(results,observedAt=new Date().toISOString(),{accountKey}={}){
  return (results||[]).flatMap(row=>(row.reports||[]).flatMap(report=>{
    // Reused results remain attached to the shop that actually checked them.
    if(report.reusedCheck && String(report.reusedFromShopId||'')!==String(row.shopId) &&
      String(report.sourceRefreshShopId||'')!==String(row.shopId) &&
      String(report.skuCheckShopId||'')!==String(row.shopId))return [];
    const entry=base(report.id,report.version,row.groupId,row.shopId,row.shopName,'check',observedAt);
    if(!entry)return [];
    const issues=Array.isArray(report.issueDetails)&&report.issueDetails.length?report.issueDetails.map(fromDetail):
      (report.issues||[]).map(classifyListingIssue);
    const skuCheck=String(report.skuCheckShopId||'')===String(row.shopId)?safeSkuCheck(report.skuCheck):null;
    if(report.skuCheckShopId && !skuCheck)issues.push({kind:'platform',code:'sku_rule_unknown',
      message:'SKU 规格规则结果无法安全记录',tab:'sku'});
    if(skuCheck?.status==='unknown'&&!issues.some(issue=>issue.code==='sku_rule_unknown'))
      issues.push({kind:'platform',code:'sku_rule_unknown',message:'SKU 规格规则尚未确认',tab:'sku'});
    if(skuCheck?.status==='invalid'&&!issues.some(issue=>issue.code==='sku_platform_rule'))
      issues.push({kind:'compatibility',code:'sku_platform_rule',message:'SKU 规格不符合平台规则',tab:'sku'});
    const checkCache=makeCheckCache({...report,issueDetails:issues},accountKey);
    const status=issues.some(issue=>issue.code!=='sku_rule_unknown')?'blocked':issues.length?'unknown':'ready';
    return [{...entry,status,issues:issues.slice(0,100),...(checkCache?{checkCache}:{}),...(skuCheck?{skuCheck}:{})}];
  }));
}

export function publishReports(job,prepared,observedAt=new Date().toISOString()){
  const rows=new Map((prepared?.results||[]).map(row=>[String(row.shopId),row]));
  return (job?.tasks||[]).flatMap(task=>{
    if(task.attempted!==true||!['success','failed','uncertain'].includes(task.status))return [];
    const row=rows.get(String(task.shopId)),report=row?.reports?.find(item=>item.id===task.productId);
    const entry=base(task.productId,task.productVersion||report?.version,row?.groupId,task.shopId,task.shopName,'publish',observedAt);
    if(!entry)return [];
    const status=task.status==='success'?'success':task.status==='uncertain'?'unknown':'failed';
    const issues=Array.isArray(task.issueDetails)&&task.issueDetails.length?task.issueDetails.map(fromDetail):[classifyListingIssue(task.message)];
    return [{...entry,status,issues:status==='success'?[]:issues.slice(0,100)}];
  });
}

export class FeedbackOutbox{
  constructor(directory){
    const created=fs.mkdirSync(directory,{recursive:true});
    const info=fs.lstatSync(directory);
    if(!info.isDirectory()||info.isSymbolicLink())throw new Error('上架反馈目录无效，请核查');
    this.file=path.join(directory,'listing-feedback-outbox.json');
    // Only a newly created directory is known to have no older reports.  An
    // existing directory with a missing file must remain visibly unresolved.
    if(created)try{fs.writeFileSync(this.file,'[]',{encoding:'utf8',mode:0o600,flag:'wx'});}
    catch(error){if(error?.code!=='EEXIST')throw error;}
  }
  read(){
    // lstat also detects a dangling link; it must not be replaced or followed.
    try{fs.lstatSync(this.file+'.tmp');throw new Error('上架反馈暂存文件待核查');}
    catch(error){if(error?.code!=='ENOENT')throw error;}
    let info;
    try{info=fs.lstatSync(this.file);}
    catch(error){if(error?.code==='ENOENT')throw new Error('上架反馈文件缺失，请核查');throw error;}
    if(!info.isFile()||info.isSymbolicLink())throw new Error('上架反馈文件无效，请核查');
    const value=JSON.parse(fs.readFileSync(this.file,'utf8'));
    if(!Array.isArray(value))throw new Error('上架反馈暂存文件无效');
    return value;
  }
  save(items){
    const temp=this.file+'.tmp',fd=fs.openSync(temp,'wx',0o600);
    try{fs.writeFileSync(fd,JSON.stringify(items),{encoding:'utf8'});fs.fsyncSync(fd);}
    finally{fs.closeSync(fd);}
    fs.renameSync(temp,this.file);
  }
  enqueue(reports){
    if(!reports.length)return;
    const byKey=new Map(this.read().map(item=>[JSON.stringify([item.productId,item.shopId,item.stage]),item]));
    for(const item of reports){const key=JSON.stringify([item.productId,item.shopId,item.stage]),old=byKey.get(key);
      if(!old||String(item.observedAt)>=String(old.observedAt))byKey.set(key,item);}
    this.save([...byKey.values()]);
  }
  async flush(cloud,{onRejected}={}){
    let items=this.read(),stale=0,unavailable=0,clockAdjusted=0,cacheUnsupported=0;
    while(items.length){
      const batch=items.slice(0,100);
      let response,sentBatch=batch;
      try{response=await cloud.request('/api/v1/listing-readiness/reports',{reports:batch});}
      catch(error){
        // Older product-library servers reject unknown fields. Keep reporting
        // statuses even when they cannot yet store reusable check details.
        if(error?.status!==422||!batch.some(item=>item.checkCache||item.skuCheck))throw error;
        sentBatch=batch.map(({checkCache,skuCheck,...item})=>item);
        response=await cloud.request('/api/v1/listing-readiness/reports',{reports:sentBatch});
        cacheUnsupported+=batch.filter(item=>item.checkCache||item.skuCheck).length;
      }
      if(!Number.isSafeInteger(response?.saved)||response.saved<0||response.saved>batch.length||
        !Array.isArray(response.stale)||!Array.isArray(response.unavailable))throw new Error('商品库反馈确认格式无效');
      const ids=new Set(batch.map(item=>String(item.productId)));
      for(const [reason,values] of [['stale',response.stale],['unavailable',response.unavailable]]){
        if(values.some(id=>typeof id!=='string'||!ids.has(id)))throw new Error('商品库反馈确认与任务不匹配');
      }
      const rejected=new Set([...response.stale,...response.unavailable]);
      const accepted=sentBatch.filter(item=>!rejected.has(String(item.productId)));
      if(response.saved>accepted.length)throw new Error('商品库反馈确认与任务不匹配');
      if(response.saved<accepted.length)await confirmCovered(cloud,accepted);
      for(const [reason,values] of [['stale',response.stale],['unavailable',response.unavailable]]){
        if(values.length){
          if(typeof onRejected!=='function')throw new Error('商品库拒收的反馈待核查');
          const rejected=new Set(values);
          await onRejected(batch.filter(item=>rejected.has(String(item.productId))),reason);
        }
      }
      stale+=response.stale.length;
      unavailable+=response.unavailable.length;
      clockAdjusted+=Array.isArray(response?.clockAdjusted)?response.clockAdjusted.length:0;
      // Newer reports may be queued while the request is in flight.
      const acknowledged=new Map(batch.map(item=>[JSON.stringify([item.productId,item.shopId,item.stage]),JSON.stringify(item)]));
      items=this.read().filter(item=>acknowledged.get(JSON.stringify([item.productId,item.shopId,item.stage]))!==JSON.stringify(item));
      this.save(items);
    }
    return {stale,unavailable,clockAdjusted,cacheUnsupported};
  }
}
