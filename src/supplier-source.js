import {safeId} from './identifiers.js';
import {BATCH_METADATA_TTL_MS} from './batch-cache.js';

const text=value=>String(value??'').trim();

export function recentCarrier(evidence,code,now){
  const age=now-Number(evidence?.foundAt);
  if(!Number.isFinite(age)||age<0||age>=BATCH_METADATA_TTL_MS||text(evidence?.code)!==text(code))return null;
  try{return {spu:safeId(evidence.carrier?.spu,'货源商品 ID'),co:safeId(evidence.carrier?.co,'货源供应商 ID')};}
  catch{return null;}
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
