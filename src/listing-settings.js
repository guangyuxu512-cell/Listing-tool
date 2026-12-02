import {originalAfterSale} from './original-source.js';

// The template belongs to the current 聚水潭 account; callers provide an
// account-scoped cache and validate its values against each target shop rule.
const text=value=>String(value??'').trim();

export async function shelvesConfig(vendor,cache){
  if(typeof vendor?.shelvesConfigs!=='function')return null;
  const data=await cache.get(['shelves-config'],()=>vendor.shelvesConfigs());
  if(!Array.isArray(data))throw new Error('聚水潭铺货配置格式无效');
  const platforms=data.filter(item=>item?.shopType==='TouTiaoFXG');
  const templates=platforms.flatMap(item=>Array.isArray(item.configTemplateList)?item.configTemplateList:[])
    .filter(item=>item?.templateType==='shelves');
  if(!templates.length)return null;
  if(templates.length!==1)throw new Error('聚水潭抖音铺货配置不唯一');
  const item=templates[0],id=text(item.id);
  if(!id)throw new Error('聚水潭抖音铺货配置缺少标识');
  let content=item.content;
  if(typeof content==='string')try{content=JSON.parse(content);}catch{throw new Error('聚水潭铺货配置格式无效');}
  if(!content||typeof content!=='object'||Array.isArray(content))content={};
  return {id,sizeTemplateType:text(content.sizeTemplateType)};
}

function option(options,value){
  return Array.isArray(options)?options.find(item=>text(item?.value)===value):undefined;
}

// A matched category template supplies actual merchant commitments; never
// invent a warranty type or duration from the platform's available choices.
export async function resolveAfterSale({vendor,cache,rule,category,snapshot,loadOriginal}){
  const rules=rule?.afterSaleService;
  if(!rules)return {value:null,issues:[]};
  if(!rules.supplyDayReturnRule?.support&&!rules.threeGuaranteesRule?.support)
    return {value:{},issues:[]};
  const config=await shelvesConfig(vendor,cache);
  let configured=null;
  if(config&&typeof vendor?.afterSaleTemplate==='function'){
    const ids=category.map(item=>text(item.id));
    const match=await cache.get(['after-sale',config.id,...ids],()=>vendor.afterSaleTemplate(ids,config.id));
    if(Array.isArray(match?.categoryData)&&match.categoryData.length){
      const matched=match.categoryData.map(item=>text(typeof item==='object'?item?.categoryId:item));
      if(matched.length>ids.length||matched.some((id,index)=>!id||id!==ids[index]))
        throw new Error('聚水潭售后配置与商品类目不一致');
    }
    configured=match?.afterSaleService||null;
  }
  const issues=[],value={};
  const add=(code,message)=>issues.push({kind:'compatibility',code,message});
  const returns=rules.supplyDayReturnRule;
  if(returns?.support){
    const selected=text(configured?.supply_day_return_selector);
    const choices=Array.isArray(returns.options)?returns.options:[];
    const fallback=choices.length===1?text(choices[0]?.value):(option(choices,'7-1')?'7-1':'');
    const chosen=selected||fallback;
    if(!chosen||!option(choices,chosen))add('after_sale_option','聚水潭售后设置与目标店铺类目不匹配');
    else value.supply_day_return_selector=chosen;
  }
  const guarantees=rules.threeGuaranteesRule;
  if(guarantees?.support){
    let current=configured?.three_guarantees||{},unmatched=0;
    if(!text(current.service_type)&&!text(current.duration)&&typeof loadOriginal==='function'){
      const original=originalAfterSale(await loadOriginal(),snapshot,category);
      if(original.service)current=original.service.three_guarantees;
      unmatched=original.unmatched;
    }
    const kind=text(current.service_type),duration=text(current.duration);
    if(kind||duration||guarantees.required){
      const selected=option(guarantees.options,kind);
      if(!kind||!duration)add('after_sale_guarantee',unmatched?
        '原货源有三包设置，但 '+unmatched+' 个 SKU 未能对应原货源':
        '此类目需要三包服务，请在聚水潭配置服务和期限');
      else if(!selected||!option(selected.optionList,duration))
        add('after_sale_guarantee','聚水潭三包服务或期限不符合目标店铺类目');
      else value.three_guarantees={service_type:kind,duration};
    }
  }
  return {value,issues};
}

export function applyAfterSale(payload,value){
  if(!value)return payload;
  if(!payload?.product||!payload?.upsertDouYinData)throw new Error('售后上架数据无效');
  payload.product.afterSaleService=structuredClone(value);
  payload.upsertDouYinData.afterSaleService=structuredClone(value);
  return payload;
}
