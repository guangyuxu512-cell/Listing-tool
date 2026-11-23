import {categoryProperties,categoryTree} from './shops.js';
import {mergePlatformAttributes,sourcePlatformData} from './source-data.js';
import {isVendorFatal} from './vendor-fatal.js';
import {selectMainImages} from './product-images.js';
import {chooseSizeTemplate} from './size-template.js';
import {adaptAttributes} from './attribute-adapter.js';

function baseIssue(message){
  const images=/主图|图片/.test(message),sku=/SKU|规格/.test(message);
  return {kind:'product',code:images?'images':sku?'sku':'product_data',message,tab:images?'images':sku?'sku':'base'};
}

export function checkProduct(detail,snapshot,groupId) {
  const product=detail?.product, issues=[],warnings=[];
  if(!product || String(product.group_id || '')!==groupId)throw new Error('商品不在选定分组中');
  const images=Array.isArray(detail.images)?detail.images:[];
  const imageCount=kind=>images.filter(x=>x.image_type===kind && /^https:\/\//i.test(String(x.source_url||''))).length;
  const mainCount=selectMainImages(images).length,detailCount=imageCount('detail');
  if(mainCount<3)issues.push('可用主图不足 3 张');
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
  const expected=target.length?target.map(x=>String(x.id||'')):[];
  if(!target.length && !/^\d+$/.test(String(detail.sourceCategoryId||'')))throw new Error('缺少抖音叶子类目 ID');
  let parentId='0',shopId='';const category=[];
  for(let i=0;i<names.length;i++){
    const key=scope+'|'+shopId+'|'+parentId;
    let branch=cache.get(key);
    if(!branch){branch=await cloud.categoryTree(parentId,shopId);cache.set(key,branch);}
    if(!branch?.shopId || !Array.isArray(branch.items) || (shopId && branch.shopId!==shopId))throw new Error('类目树数据不完整');
    shopId=branch.shopId;
    const choices=branch.items.filter(x=>x && String(x.name||'').trim()===names[i] &&
      (expected.length?String(x.id)===expected[i]:true) && x.enabled!==false);
    if(choices.length!==1)throw new Error('抖音类目名称或层级无法确认');
    const item=choices[0];
    if(typeof item.isLeaf!=='boolean' || item.isLeaf!==(i===names.length-1))throw new Error('抖音类目层级不完整');
    category.push({id:String(item.id),name:String(item.name).trim()});parentId=String(item.id);
  }
  if(!target.length && category.at(-1).id!==String(detail.sourceCategoryId))throw new Error('抖音类目 ID 与名称不一致');
  return category;
}

async function resolveCategoryIds(tree,ids,cache,scope){
  let parentId='0',treeShop='';const category=[];
  for(const [index,id] of ids.entries()){
    const key=scope+'|'+treeShop+'|'+parentId;
    let branch=cache.get(key);if(!branch){branch=await tree.categoryTree(parentId,treeShop);cache.set(key,branch);}
    if(!branch?.shopId || !Array.isArray(branch.items) || (treeShop&&branch.shopId!==treeShop))throw new Error('类目树数据不完整');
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

export async function inspectProduct({cloud,auth,shopId,groupId,productId,categoryCache=new Map(),propertyCache=new Map(),
  ruleCache=new Map(),sizeTemplateCache=new Map(),
  vendor=null,sourceCache=new Map(),fetcher=fetch}) {
  let [detail,snapshot]=await Promise.all([cloud.detail(productId),cloud.edit(productId)]);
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
  if(!brandFilled){
    const fallback={id:'0',name:'品牌',values:['无品牌']};
    additional.push(fallback);detail=mergePlatformAttributes(detail,[fallback]);
  }
  const report=checkProduct(detail,snapshot,groupId);
  if(sourceIssue){report.issues.push(sourceIssue);report.issueDetails.push({kind:'platform',code:'supplier_forbidden',message:sourceIssue});}
  if(source?.sourceEvidence)report.sourceEvidence=source.sourceEvidence;
  if(additional.length)report.supplierAttributes=additional;
  if(!brandFilled)report.warnings.push('品牌为空，本次上架使用无品牌');
  if(detail.product?.source_platform!=='jushuitan')
    report.warnings.push('非聚水潭商品沿用固定资料，提交会改写该资料；请核对实际货源');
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
    if(typeof vendor?.productRule==='function'){
      if(!ruleCache.has(key))ruleCache.set(key,vendor.productRule(shopId,leaf));
      const rule=await ruleCache.get(key);
      if(!rule || typeof rule!=='object')throw new Error('读取店铺商品发布规则失败');
      if(rule.goldPriceRule?.required===true){const message='此类目需要金价信息，当前程序尚不支持';report.issues.push(message);
        report.issueDetails.push({kind:'compatibility',code:'gold_price_unsupported',message});}
      const afterSale=rule.afterSaleService;
      if(afterSale?.supplyDayReturnRule?.support===true&&Array.isArray(afterSale.supplyDayReturnRule.options)&&
          !afterSale.supplyDayReturnRule.options.some(option=>String(option?.value)==='7-1')){
        const message='此类目的售后选项与当前上架设置不匹配';report.issues.push(message);
        report.issueDetails.push({kind:'compatibility',code:'after_sale_option',message});
      }
      if(afterSale?.threeGuaranteesRule?.support===true&&afterSale.threeGuaranteesRule.required===true){
        const message='此类目需要三包服务，上架工具尚未配置';report.issues.push(message);
        report.issueDetails.push({kind:'compatibility',code:'after_sale_guarantee',message});
      }
      if(rule.componentTemplateRule?.sizeTemplateIsShow && rule.componentTemplateRule?.sizeTemplateRequired){
        try {
          if(!sizeTemplateCache.has(shopId))sizeTemplateCache.set(shopId,vendor.sizeTemplates(shopId));
          report.sizeTemplate=chooseSizeTemplate(rule,await sizeTemplateCache.get(shopId),snapshot);
        } catch(error){if(isVendorFatal(error))throw error;const message=String(error.message||'读取尺码模板失败');
          report.issues.push(message);report.issueDetails.push({kind:'shop',code:'size_template',message});}
      }
    }
    let props=propertyCache.get(key);
    if(!props){props=await categoryProperties(auth,shopId,leaf,fetcher);propertyCache.set(key,props);}
    detail=adaptAttributes(detail,props);
    const attributes=(Array.isArray(detail.targetAttributes)&&detail.targetAttributes.length)?detail.targetAttributes:
      (Array.isArray(detail.sourceAttributes)?detail.sourceAttributes:[]);
    const missing=[],invalid=[],omitted=[];
    for(const prop of props){
      const pid=String(prop.property_id),name=String(prop.property_name||pid);
      const related=attributes.filter(attr=>String(attr.id??'')===pid || String(attr.name||'').trim()===name.trim());
      let values=related.flatMap(attr=>Array.isArray(attr.values)?attr.values:[]).map(x=>String(x||'').trim()).filter(Boolean);
      if(!values.length)values=related.flatMap(attr=>Array.isArray(attr.valueItems)?attr.valueItems:[]).map(x=>String(x.name||'').trim()).filter(Boolean);
      if(!values.length){if(prop.required){missing.push(name);report.issueDetails.push({kind:'product',code:'missing_attribute',
        message:'缺少必填属性：'+name,tab:'attributes',fieldId:pid});}continue;}
      if(pid==='0')continue;
      const kind=prop.type||'text',allowed=new Set((prop.options||[]).map(x=>String(x.name||'').trim()));
      if(kind==='multi_select')values=values.flatMap(value=>{
        const parts=value.split(/[|,，]/).map(x=>x.trim()).filter(Boolean);
        return !allowed.has(value)&&parts.length>1&&parts.every(x=>allowed.has(x))?parts:[value];
      });
      const invalidSelect=['select','multi_select'].includes(kind)&&String(prop.diy_type||0)!=='1'&&values.some(x=>!allowed.has(x));
      const invalidMeasure=['measure','multi_value_measure','multi_value'].includes(kind)&&!(/\d+(?:\.\d+)?\s*%\s*$/.test(values[0]));
      if(invalidSelect||invalidMeasure){(prop.required?invalid:omitted).push(name);
        if(prop.required)report.issueDetails.push({kind:'compatibility',code:'attribute_unmatched',
          message:'必填属性无法匹配：'+name,tab:'attributes',fieldId:pid});}
    }
    if(missing.length)report.issues.push('缺少必填属性：'+missing.join('、'));
    if(invalid.length)report.issues.push('必填属性无法匹配：'+invalid.join('、'));
    if(omitted.length)report.warnings.push('可选属性无法转换，将留空：'+omitted.join('、'));
  } catch(error) {if(isVendorFatal(error))throw error;const message=String(error.message||'类目检查失败');report.issues.push(message);
    const category=/缺少完整的抖音类目|缺少抖音叶子类目|类目名称或层级无法确认|类目 ID 与名称不一致/.test(message);
    report.issueDetails.push({kind:category?'product':'platform',code:category?'category':'check_unavailable',message,...(category?{tab:'base',fieldId:'category'}:{})});}
  return report;
}
