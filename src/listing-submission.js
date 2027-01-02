import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {safeId} from './identifiers.js';
import {uncertainResult,waitForListingResult} from './listing-outcome.js';

const clone=value=>JSON.parse(JSON.stringify(value));
const text=value=>String(value??'').trim();

// Owns the platform write boundary: snapshot, update, verify and submit once.
// A response that cannot be confirmed stays uncertain and is never replayed.
export async function submitListing({log,api,directory,target,record,carrier,lease,listing,sourceBase,payload,category,brand,receiptSku,
  save,isStopped,now,sleep,onProgress}){
  const backupDir=path.join(directory,'backups');fs.mkdirSync(backupDir,{recursive:true});
  fs.writeFileSync(path.join(backupDir,randomUUID()+'.json'),JSON.stringify({carrier,source:clone(sourceBase)},null,2),
    {encoding:'utf8',mode:0o600,flag:'wx'});
  const update={...clone(sourceBase),...clone(payload.upsertDouYinData),itemSpuId:carrier.spu,itemCoId:carrier.co,
    shopId:target.shop.id,shelvesType:'DISTRIBUTION',originator:'CHANNEL',brandId:String(brand.brandId),
    brandName:brand.brandName,categoryData:category.map(item=>item.id),leafCategoryId:category.at(-1).id};
  update.categoryPropStr=JSON.stringify(update.newProductFormat||{});
  if(!carrier.id)update.id=null;
  record.status='upserting';save();
  if(lease?.release?.beginWrite)await lease.release.beginWrite(listing);
  if(isStopped())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
  await api.upsert(update);
  if(isStopped())throw Object.assign(new Error('已停止，尚未提交上架'),{code:'STOPPED'});
  let refreshed;
  try{refreshed=await api.platform(carrier);}catch(error){throw uncertainResult('商品资料已提交，复核失败，请检查聚水潭',error);}
  if(!refreshed?.id || String(refreshed.itemSpuId)!==carrier.spu || String(refreshed.itemCoId)!==carrier.co ||
    JSON.stringify((refreshed.categoryData||[]).map(String))!==JSON.stringify(category.map(item=>String(item.id))))
    throw uncertainResult('商品资料已提交，但复核不一致，请检查聚水潭');
  if(isStopped())throw Object.assign(new Error('已停止，尚未提交上架'),{code:'STOPPED'});
  if(target.shopBrand){
    if((text(refreshed.brandId)&&text(refreshed.brandId)!==brand.brandId)||
       (text(refreshed.brandName)&&text(refreshed.brandName)!==brand.brandName))
      throw uncertainResult('商品资料已提交，但回读品牌不一致，未提交上架');
    // The saved template has empty top-level brand fields alongside its per-shop brand list.
    Object.assign(payload.upsertDouYinData,{brandId:update.brandId,brandName:update.brandName});
  }
  payload.product.id=safeId(refreshed.id,'商品资料 ID');payload.upsertDouYinData.id=payload.product.id;
  record.receiptSku=receiptSku;
  record.receiptSubmittedAt=new Date(now()).toISOString();
  record.status='submitting';
  try{save();}catch(error){throw uncertainResult('商品资料已更新，但上架记录保存失败，请检查聚水潭',error);}
  log?.('submit','start');
  const response=await api.submit(payload),rawProgressId=response?.progressId;
  const progressId=typeof rawProgressId==='number'&&!Number.isSafeInteger(rawProgressId)?'':text(rawProgressId);
  if(!progressId)throw uncertainResult('上架请求已提交，但未返回进度编号，请检查店铺');
  record.status='watching';record.progressId=progressId;
  try{save();}catch(error){throw uncertainResult('上架已提交，但进度记录保存失败，请检查店铺',error);}
  log?.('submit','ack');
  return waitForListingResult({api,progressId,shopId:target.shop.id,now,sleep,onProgress});
}
