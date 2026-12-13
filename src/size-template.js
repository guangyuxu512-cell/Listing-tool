import {originalSizeChart} from './original-source.js';
import {isVendorFatal} from './vendor-fatal.js';

const text=value=>String(value??'').trim();
const clean=value=>text(value).replace(/\s+/g,'');
function realImage(value){
  try{const url=new URL(text(value));return url.protocol==='https:'&&!url.username&&!url.password?url.href:'';}
  catch{return '';}
}

function requiredSizes(snapshot){
  const groups=snapshot?.specGroups||[];
  const dimensions=groups.map((group,index)=>({group,index})).filter(({group})=>/尺码|鞋码|码数/.test(text(group.name)));
  if(dimensions.length!==1)throw new Error('无法唯一识别商品的尺码规格，请检查尺码模板');
  const {group,index}=dimensions[0],active=(snapshot?.skus||[]).filter(row=>row.enabled!==false);
  const used=new Set(active.map(row=>text(row.specIds?.[index])).filter(Boolean));
  const required=[...new Set((group.values||[]).filter(value=>!used.size||used.has(text(value.id)))
    .map(value=>clean(value.name)).filter(Boolean))];
  if(!required.length)throw new Error('商品尺码为空，无法匹配店铺尺码模板');
  return required;
}

function matchesForm(form,required){
  if(typeof form==='string'){try{form=JSON.parse(form);}catch{return false;}}
  const columns=Array.isArray(form?.specList)?form.specList:[];
  const heads=columns.filter(column=>column?.headColumn&&text(column.labelName));
  if(heads.length!==1 || !Array.isArray(form?.detailList))return false;
  const head=text(heads[0].dataLabelName||heads[0].labelName);
  const values=new Set(form.detailList.map(row=>clean(row?.[head])).filter(Boolean));
  return required.every(value=>values.has(value));
}

// Only select an existing shop template when its category type and every
// actual product size can be checked against the returned template data.
export function chooseSizeTemplate(rule,response,snapshot){
  const settings=rule?.componentTemplateRule;
  if(!settings?.sizeTemplateIsShow || !settings?.sizeTemplateRequired)return null;
  if(!Array.isArray(response?.sizeTemplateList))throw new Error('店铺尺码模板列表读取不完整，暂时无法确认');
  const templates=response.sizeTemplateList;
  if(!templates.length)throw new Error('店铺未设置尺码模板，此商品类目需要尺码模板');
  const required=requiredSizes(snapshot);
  const subtype=text(settings.supportTemplateSubType);
  const matching=templates.filter(item=>{
    if(!item || (subtype && text(item.templateSubType)!==subtype))return false;
    return matchesForm(item.templateFormData,required);
  });
  if(!matching.length)throw new Error('没有与商品尺码完整对应的店铺尺码模板');
  const defaultId=text(response?.defaultComponentTemplateId);
  const preferred=matching.find(item=>text(item.templateId)===defaultId);
  const chosen=preferred || (matching.length===1?matching[0]:null);
  if(!chosen)throw new Error('匹配到多个尺码模板，请在聚水潭设置默认模板');
  if(typeof chosen.templateId==='number'&&!Number.isSafeInteger(chosen.templateId))throw new Error('尺码模板 ID 精度无效');
  const id=text(chosen.templateId);
  if(!id || /[\r\n]/.test(id))throw new Error('店铺尺码模板 ID 无效');
  return {id,name:text(chosen.templateName)};
}

// ITEM requires the actual product's measurements, not the reused carrier's
// table. If no product table exists, retain the existing verified shop matching.
export async function resolveSizeTemplate({rule,snapshot,detail,mode='',category,loadOriginal,loadShopTemplates}){
  if(!rule?.componentTemplateRule?.sizeTemplateIsShow||!rule.componentTemplateRule.sizeTemplateRequired)return null;
  if(mode&&mode!=='ITEM'&&mode!=='SHOP')throw new Error('聚水潭尺码表类型无法识别');
  let table=detail?.sizeTemplateData??snapshot?.sizeTemplateData;
  if(typeof table==='string')try{table=JSON.parse(table);}catch{throw new Error('商品尺码表格式无效');}
  if(mode==='ITEM'&&table&&Object.keys(table).length){
    if(!matchesForm(table,requiredSizes(snapshot)))throw new Error('商品尺码表与实际 SKU 尺码不匹配');
    return {type:'ITEM',data:structuredClone(table),image:realImage(detail?.sizeTemplateImage??snapshot?.sizeTemplateImage)};
  }
  let originalReason='';
  if(mode==='ITEM'&&typeof loadOriginal==='function'){
    const source=await loadOriginal(),original=originalSizeChart(source,snapshot,category,rule);
    if(original.chart)return {type:'ITEM',data:original.chart,image:realImage(source?.original?.sizeTemplateImage),fromOriginal:true};
    originalReason=original.reason;
  }
  let shop;
  try{shop=chooseSizeTemplate(rule,await loadShopTemplates(),snapshot);}
  catch(error){
    if(isVendorFatal(error))throw error;
    if(originalReason)throw new Error(originalReason+'；'+String(error.message||'店铺尺码表不可用'));
    throw error;
  }
  return {...shop,type:'SHOP',fallbackFromItem:mode==='ITEM'};
}

export function applySizeTemplate(payload,template){
  const item=payload?.shopShelvesParams?.[0]?.itemParam?.[0];
  if(!item || !payload?.upsertDouYinData)throw new Error('尺码模板上架数据无效');
  // Avoid retaining the previous product's size table through sourceBase.
  payload.upsertDouYinData.sizeTemplateData={};
  const image=template?.type==='ITEM'?realImage(template.image):'';
  payload.upsertDouYinData.sizeTemplateImage=image;
  if(payload.product&&typeof payload.product==='object')payload.product.sizeTemplateImage=image;
  if(Object.hasOwn(payload,'sizeTemplateImage'))payload.sizeTemplateImage=image;
  delete item.sizeInfoTemplateId;
  delete item.sizeTemplateType;
  delete item.sizeTemplateData;
  if(template?.type==='ITEM'){
    if(!template.data||typeof template.data!=='object')throw new Error('商品尺码表无效');
    item.sizeTemplateType='ITEM';
    item.sizeTemplateData=structuredClone(template.data);
    payload.upsertDouYinData.sizeTemplateData=structuredClone(template.data);
  }else if(template){
    item.sizeInfoTemplateId=template.id;
    item.sizeTemplateType='SHOP';
    item.sizeTemplateData={detailList:[],specList:[]};
  }
  return payload;
}
