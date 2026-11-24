import {recentCarrier,supplierSkuMap} from './supplier-source.js';

const text=value=>String(value??'').trim();

// Resolve an original distribution source only when it is still available
// and every SKU can be mapped; otherwise the caller selects prepared data.
export async function resolveSupplierSource({detail,snapshot,evidence,api,now=Date.now}){
  let requiresSupplier=detail.product.source_platform==='jushuitan' && !!text(detail.product.source_product_id);
  let carrier,supplierSkus={};
  if(requiresSupplier){
    carrier=recentCarrier(evidence,detail.product.source_product_id,now());
    try{if(!carrier)carrier=await api.findSource(detail.product.source_product_id);}
    catch(error){if(error?.code!=='SOURCE_NOT_FOUND')throw error;requiresSupplier=false;}
  }
  if(requiresSupplier){
    const supplierDetail=await api.detail(carrier);
    try{
      supplierSkus=supplierSkuMap(supplierDetail);
      if(snapshot.skus.some(row=>!text(row.merchantCode)||!supplierSkus[text(row.merchantCode)]))
        throw Object.assign(new Error('商品库 SKU 与原货源不一致'),{code:'SOURCE_SKU_INVALID'});
    }catch(error){if(error?.code!=='SOURCE_SKU_INVALID')throw error;requiresSupplier=false;supplierSkus={};}
  }
  return {requiresSupplier,carrier,supplierSkus};
}
