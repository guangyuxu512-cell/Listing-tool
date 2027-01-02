import {defaultBrand,listingBrandDetail,resolveShopBrand} from './shop-brand.js';
import {applyQuote,readShopPricing} from './shop-pricing.js';
import {categoryProperties,categoryTree} from './shops.js';
import {mergePlatformAttributes,sourcePlatformData} from './source-data.js';
import {isVendorFatal} from './vendor-fatal.js';
import {selectMainImages,detailImagePlan} from './product-images.js';
import {applyListingPackage} from './listing-package.js';
import {resolveSizeTemplate} from './size-template.js';
import {shelvesConfig,resolveAfterSale} from './listing-settings.js';
import {skuRuleIssues} from './spec-rule.js';
import {productSkuPlan} from './sku-rule-client.js';
import {platformRuleIssues} from './platform-rules.js';
import {inspectCategoryAttributes} from './category-attributes.js';
import {BatchCache} from './batch-cache.js';

function baseIssue(message){
  const images=/主图|图片|详情图/.test(message),sku=/SKU|规格/.test(message);
  return {kind:'product',code:images?'images':sku?'sku':'product_data',message,tab:images?'images':sku?'sku':'base'};
}

export function checkProduct(detail,snapshot,groupId) {
  const product=detail?.product, issues=[],warnings=[];
  if(!product || String(product.group_id || '')!==groupId)throw new Error('商品不在选定分组中');
  const images=Array.isArray(detail.images)?detail.images:[];
  const mainCount=selectMainImages(images).length,plan=detailImagePlan(images);
  const detailCount=plan.unique.filter(x=>/^https:\/\//i.test(String(x.source_url||''))).length;
  if(mainCount<3)issues.push('可用主图不足 3 张');
  if(plan.issue)issues.push(plan.issue);
  const groups=Array.isArray(snapshot?.specGroups)?snapshot.specGroups:[];
  const rows=Array.isArray(snapshot?.skus)?snapshot.skus:[];
  if(!groups.length || !rows.length)issues.push('缺少 SKU 规格');
  const normalize=value=>String(value||'').replace(/\s*[|^,]+\s*/g,'/').replace(/^\/+|\/+$/g,'');
  if(groups.some(group=>/[|^,]/.test(String(group.name||'')) || (group.values||[]).some(v=>/[|^,]/.test(String(v.name||'')))))
    warnings.push('规格名中的 |、^、逗号会转成 /');
  if(groups.some(group=>{const names=(group.values||[]).map(v=>normalize(v.name));return names.some(name=>!name)||new Set(names).size!==names.length;}))
    issues.push('规格名转换后为空或重复');
  if(rows.length && !rows.some(row=>row.enabled!==false))issues.push('没有启用的 SKU');
  const valueSets=groups.map(g=>new Set((g.values||[]).filter(v=>v.name && v.id).map(v=>String(v.id))));
  if(rows.some(row=>!Array.isArray(row.specIds)||row.specIds.length!==groups.length||
      row.specIds.some((id,i)=>!valueSets[i]?.has(String(id)))))issues.push('SKU 规格组合不完整');
  if(rows.some(row=>!Number.isFinite(Number(row.price))||Number(row.price)<=0))issues.push('存在无效的 SKU 价格');
  if(rows.some(row=>row.stock===null||row.stock===undefined||String(row.stock).trim()===''||
      !Number.isInteger(Number(row.stock))||Number(row.stock)<0))issues.push('存在无效的 SKU 库存');
  return {id:product.product_id,title:product.title || '',skuCount:rows.length,mainCount,detailCount,
    version:String(snapshot?.version||''),issues,issueDetails:issues.map(baseIssue),warnings};
}

export async function resolveCategory(cloud,detail,cache=new Map(),scope='') {
  const target=Array.isArray(detail.targetCategory)?detail.targetCategory:[];
  const names=target.length?target.map(x=>String(x.name||'').trim()):String(detail.product?.category_path||'')
    .split(/\s*(?:→|>>|>)\s*/).map(x=>x.trim()).filter(Boolean);
  if(!names.length || names.length>4 || names.some(name=>!name))throw new Error('缺少完整的抖音类目');
  const expected=target.map(x=>String(x.id||''));
  if(expected.some(id=>!/^\d+$/.test(id)))throw new Error('缺少完整的抖音类目 ID');
  if(!target.length && !/^\d+$/.test(String(detail.sourceCategoryId||'')))throw new Error('缺少抖音叶子类目 ID');
  let parentId='0',shopId='';const category=[];
  for(let i=0;i<names.length;i++){
    const key=scope+'|'+shopId+'|'+parentId;
    let branch=cache.get(key);
    if(!branch){branch=await cloud.categoryTree(parentId,shopId);cache.set(key,branch);}
    if(!branch?.shopId || !Array.isArray(branch.items) || (shopId && branch.shopId!==shopId)||
       (scope&&String(branch.shopId)!==String(scope)))throw new Error('类目树数据不完整');
    shopId=branch.shopId;
    const id=target.length?expected[i]:(i===names.length-1?String(detail.sourceCategoryId):'');
    // Reconcile renamed categories by ID inside the current parent only.
    // Never use another shop's name, or silently choose a look-alike ID.
    const choices=branch.items.filter(x=>x&&(id?String(x.id)===id:String(x.name||'').trim()===names[i]));
    if(!choices.length&&id&&branch.items.some(x=>x&&String(x.name||'').trim()===names[i]))
      throw new Error('抖音类目 ID 与名称不一致');
    if(choices.length!==1||!String(choices[0].name||'').trim())
      throw new Error('抖音类目名称或层级无法确认（'+names[i]+'）');
    const item=choices[0];
    if(item.enabled===false)throw new Error('目标店铺未开放类目“'+item.name+'”');
    if(typeof item.isLeaf!=='boolean' || item.isLeaf!==(i===names.length-1))throw new Error('抖音类目层级不完整');
    category.push({id:String(item.id),name:String(item.name).trim()});parentId=String(item.id);
  }
  return category;
}

async function resolveCategoryIds(tree,ids,cache,scope){
  let parentId='0',treeShop='';const category=[];
  for(const [index,id] of ids.entries()){
    const key=scope+'|'+treeShop+'|'+parentId;
    let branch=cache.get(key);if(!branch){branch=await tree.categoryTree(parentId,treeShop);cache.set(key,branch);}
    if(!branch?.shopId || !Array.isArray(branch.items) || (treeShop&&branch.shopId!==treeShop)||
       (scope&&String(branch.shopId)!==String(scope)))throw new Error('类目树数据不完整');
    treeShop=branch.shopId;
    const matches=branch.items.filter(item=>String(item.id)===id && item.enabled!==false);
    if(matches.length!==1 || matches[0].isLeaf!==(index===ids.length-1))throw new Error('聚水潭原商品类目在店铺中不可用');
    category.push({id,name:String(matches[0].name||'').trim()});parentId=id;
  }
  return category;
}

async function forecastSourceCategory(vendor,shopId,source,detail){
  const image=(detail.images||[]).filter(x=>x.image_type==='main'&&/^https:\/\//i.test(String(x.source_url||'')))
    .sort((a,b)=>(a.sort_order||0)-(b.sort_order||0))[0]?.source_url;
  if(!vendor?.forecastOptions || !source?.carrier || !image)return null;
  const options=await vendor.forecastOptions(shopId,source.carrier,detail.product.title,image);
  const matches=(Array.isArray(options)?options:[]).map(x=>x?.forecastCategory).filter(chain=>
    Array.isArray(chain)&&chain.length===source.categoryIds.length &&
    chain.every((x,i)=>String(x?.categoryId||'')===source.categoryIds[i] && String(x?.categoryName||'').trim() &&
      x.isLeaf===(i===chain.length-1)));
  if(matches.length!==1)return null;
  return matches[0].map(x=>({id:String(x.categoryId),name:String(x.categoryName).trim()}));
}

export async function inspectProduct({cloud,auth,shopId,shopName,groupId,productId,categoryCache=new Map(),propertyCache=new Map(),
  ruleCache=new BatchCache(),sizeTemplateCache=new BatchCache(),
  vendor=null,sourceCache=new Map(),fetcher=fetch,listingPackage,shopBrand,brandCache=ruleCache}) {
  let [detail,snapshot]=await Promise.all([cloud.detail(productId),cloud.edit(productId)]);
  const quote=await readShopPricing({cloud,detail,snapshot,shopId});
  snapshot=applyQuote(snapshot,quote);
  detail=applyListingPackage(detail,listingPackage);
  let source=null,sourceIssue=null;
  if(detail?.product?.source_platform==='jushuitan'){
    try{source=await sourcePlatformData(vendor,detail.product.source_product_id,sourceCache);}
    catch(error){if(error?.code!=='SOURCE_FORBIDDEN')throw error;sourceIssue=String(error.message||'供应商已禁止分销该商品');}
  }
  const additional=[...(source?.attributes||[])];
  detail=mergePlatformAttributes(detail,additional);
  const attrs=detail.targetAttributes?.length?detail.targetAttributes:(detail.sourceAttributes||[]);
  const brandFilled=attrs.filter(attr=>String(attr?.id??'')==='0'||String(attr?.name||'').trim()==='品牌')
    .some(attr=>(attr.values||[]).some(value=>String(value??'').trim()) ||
      (attr.valueItems||[]).some(value=>String(value?.name||'').trim()));
  if(!brandFilled&&!shopBrand)additional.push(defaultBrand);
  if(!shopBrand&&!brandFilled)detail=listingBrandDetail(detail);
  const report=checkProduct(detail,snapshot,groupId);
  if(quote)report.shopPriced=true;
  if(sourceIssue){report.issues.push(sourceIssue);report.issueDetails.push({kind:'platform',code:'supplier_forbidden',message:sourceIssue});}
  if(source?.sourceEvidence)report.sourceEvidence=source.sourceEvidence;
  if(additional.length)report.supplierAttributes=additional;
  if(shopBrand)report.shopBrand=true;
  else if(!brandFilled)report.warnings.push('品牌为空，本次上架使用无品牌');
  if(detail.product?.source_platform!=='jushuitan')
    report.warnings.push('非聚水潭商品会更新聚水潭承载资料，请核对实际货源');
  try {
    const tree={categoryTree:parentId=>categoryTree(auth,shopId,parentId,fetcher)};
    const hasCloudCategory=(Array.isArray(detail.targetCategory)&&detail.targetCategory.length)||String(detail.product?.category_path||'').trim();
    let category;
    if(!hasCloudCategory&&source?.categoryIds?.length){
      try{category=await resolveCategoryIds(tree,source.categoryIds,categoryCache,shopId);}
      catch(error){
        if(error?.message!=='聚水潭原商品类目在店铺中不可用')throw error;
        // 预测结果只能用于说明原类目名称，不能代替店铺的类目权限。
        const matched=await forecastSourceCategory(vendor,shopId,source,detail).catch(error=>{if(isVendorFatal(error))throw error;return null;});
        if(matched)throw new Error('店铺类目列表不包含“'+matched.at(-1).name+'”，请检查该类目权限');
        throw error;
      }
    }else category=await resolveCategory(tree,detail,categoryCache,shopId);
    report.category=category;
    const leaf=category.at(-1).id,key=shopId+'|'+leaf;
    if(shopBrand){
      const selected=await resolveShopBrand(vendor,brandCache,shopId,category,shopBrand);
      detail=listingBrandDetail(detail,selected);
      report.warnings.push('店铺品牌 · '+selected.brandName);
    }
    if(typeof vendor?.productRule==='function'){
      const checked=await productSkuPlan({cloud,cache:ruleCache,auth,shopId,shopName,categoryId:leaf,productId,snapshot,
        getRule:()=>vendor.productRule(shopId,leaf)});
      const rule=checked.rule;
      if(checked.status!=='rule_unavailable'){
        const skuPlan=checked.plan;
        report.skuCheck=checked.skuCheck;
        report.skuCheckShopId=String(shopId);
        if(!checked.cached)report.warnings.push('当前 Token 没有共享规格规则缓存权限');
        for(const issue of skuRuleIssues(skuPlan)){report.issues.push(issue.message);report.issueDetails.push(issue);}
      }else{
        const message='平台未返回销售规格规则';
        report.skuCheck={schemaVersion:1,categoryId:String(leaf),status:'unknown',dimensions:[]};
        report.skuCheckShopId=String(shopId);
        report.issues.push(message);report.issueDetails.push({kind:'platform',code:'sku_rule_unknown',tab:'sku',message});
      }
      for(const issue of platformRuleIssues(rule,snapshot,{mainImageCount:selectMainImages(detail.images).length})){
        report.issues.push(issue.message);report.issueDetails.push(issue);
      }
      try{
        const afterSale=await resolveAfterSale({vendor,cache:ruleCache,rule,category,snapshot,loadOriginal:async()=>source});
        for(const issue of afterSale.issues){report.issues.push(issue.message);report.issueDetails.push(issue);}
      }catch(error){
        if(isVendorFatal(error))throw error;
        const message=String(error.message||'读取聚水潭售后配置失败');
        report.issues.push(message);report.issueDetails.push({kind:'compatibility',code:'after_sale_config',message});
      }
      if(rule.componentTemplateRule?.sizeTemplateIsShow && rule.componentTemplateRule?.sizeTemplateRequired){
        try {
          const config=await shelvesConfig(vendor,ruleCache);
          report.sizeTemplate=await resolveSizeTemplate({rule,snapshot,detail,mode:config?.sizeTemplateType,category,
            loadOriginal:async()=>source,
            loadShopTemplates:()=>sizeTemplateCache.get(['size-templates',shopId],()=>vendor.sizeTemplates(shopId))});
          if(report.sizeTemplate?.fallbackFromItem)report.warnings.push('商品尺码表缺失，本次使用匹配的店铺尺码表');
        } catch(error){if(isVendorFatal(error))throw error;const message=String(error.message||'读取尺码模板失败');
          report.issues.push(message);report.issueDetails.push({kind:'shop',code:'size_template',message});}
      }
    }else{
      const message='平台未返回销售规格规则';
      report.skuCheck={schemaVersion:1,categoryId:String(leaf),status:'unknown',dimensions:[]};
      report.skuCheckShopId=String(shopId);
      report.issues.push(message);report.issueDetails.push({kind:'platform',code:'sku_rule_unknown',tab:'sku',message});
    }
    const props=await ruleCache.get(['properties',shopId,leaf],()=>categoryProperties(auth,shopId,leaf,fetcher));
    propertyCache.set(key,props);
    const checked=inspectCategoryAttributes(detail,props);
    report.issues.push(...checked.issues);report.issueDetails.push(...checked.issueDetails);report.warnings.push(...checked.warnings);
  } catch(error) {if(isVendorFatal(error))throw error;const message=String(error.message||'类目检查失败');report.issues.push(message);
    if(error.issueDetails?.length){report.issueDetails.push(...error.issueDetails);return report;}
    const category=/缺少完整的抖音类目|缺少抖音叶子类目|类目名称或层级无法确认|类目 ID 与名称不一致/.test(message);
    report.issueDetails.push({kind:category?'product':'platform',code:category?'category':'check_unavailable',message,...(category?{tab:'base',fieldId:'category'}:{})});}
  return report;
}
