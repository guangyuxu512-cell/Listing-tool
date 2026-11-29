import {createHash} from 'node:crypto';

// Keep supplier codes as-is. For an empty code, derive a stable, per-product
// code from the product and its actual spec IDs; indexes repeat across goods.
export function fillMissingSkuCodes(payload,snapshot,productId){
  const sources=Array.isArray(snapshot?.skus)?snapshot.skus:[];
  const rows=payload?.upsertDouYinData?.skuInfo?.goodsSkuDetail;
  if(!Array.isArray(rows)||rows.length!==sources.length)throw new Error('SKU 数量检查未通过');
  const used=new Set(sources.map(row=>String(row.merchantCode??'').trim()).filter(Boolean));
  const pending=[];
  for(const [index,source] of sources.entries()){
    if(String(source.merchantCode??'').trim())continue;
    const id=String(productId??'').trim(),specIds=source.specIds;
    if(!id||!Array.isArray(specIds)||!specIds.length||specIds.some(value=>!String(value??'').trim()))
      throw new Error('商品或 SKU 规格缺失，无法生成商家编码');
    const hash=createHash('sha256').update(JSON.stringify([id,specIds.map(String)])).digest('hex');
    const code='RUU-'+hash.slice(0,24);
    if(used.has(code))throw new Error('生成的 SKU 商家编码与其他规格冲突');
    used.add(code);pending.push({index,code,baseSkuId:hash.slice(0,32).toUpperCase()});
  }
  for(const {index,code,baseSkuId} of pending){
    rows[index].itemNo=code;rows[index].realItemNo=code;rows[index].baseSkuId=baseSkuId;
  }
  if(pending.length)payload.upsertDouYinData.code=rows.map(row=>String(row.itemNo??'')).join('|');
  return payload;
}
