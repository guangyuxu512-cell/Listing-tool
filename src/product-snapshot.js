import {applyQuote,readShopPricing} from './shop-pricing.js';
import {checkProduct} from './preflight.js';
import {mergePlatformAttributes} from './source-data.js';
import {prepareProductImages} from './product-images.js';
import {applyListingPackage,assertListingPackageSource} from './listing-package.js';

// Reads and checks a single version of one product for one target store.
// No platform submission or product-library mutation belongs in this module.
export async function readCloudProduct({cloud,report,signal,now=Date.now}) {
  const options={signal};
  // Capture the version before reading detail. The version is read again just
  // before publication, so a change during either read invalidates the cache.
  const snapshot=await cloud.edit(report.id,options);
  const detail=await cloud.detail(report.id,options);
  return {detail,snapshot,loadedAt:now()};
}

function assertProductVersion(expected,actual,record){
  if(!expected||actual===expected)return;
  record.productVersion=actual||'';
  record.issueDetails=[];
  throw Object.assign(new Error('商品资料已改变，请按当前版本重新派发'),{code:'product_version_changed'});
}

// Media and shop preparation can outlive the checked snapshot. For an exact
// dispatch, confirm the current version and group again before the first write.
export async function confirmListingSource({cloud,target,record,signal}){
  const id=record.productId,expected=target.expectedVersions?.[id]||record.shopPricing?.productVersion;
  if(!expected)return;
  let snapshot,detail;
  try{
    [snapshot,detail]=await Promise.all([cloud.edit(id,{signal}),cloud.detail(id,{signal})]);
  }catch(error){
    if(error?.status!==404)throw error;
    record.productVersion='';
    throw Object.assign(new Error('商品已找不到，请核对商品库'),{code:'product_not_found'});
  }
  assertProductVersion(expected,snapshot?.version,record);
  if(detail?.product?.product_id!==id)throw Object.assign(new Error('商品资料与任务商品不一致'),{code:'product_not_found'});
  if(detail.product.group_id!==target.groupId)
    throw Object.assign(new Error('商品已离开派单时的分组'),{code:'product_group_changed'});
  assertListingPackageSource(detail,target.listingPackages?.[id]);
  if(record.shopPricing){
    const current=await readShopPricing({cloud,detail,snapshot,shopId:target.shop.id,signal});
    if(JSON.stringify(current)!==JSON.stringify(record.shopPricing))
      throw Object.assign(new Error('本店报价已变化，请按新价格重新核对'),{code:'SHOP_PRICING'});
  }
}

export async function loadCheckedProduct({cloud,auth,api,fetcher,inspect,now=Date.now,signal,onCheck,
  target,report,record,prefetch}) {
  const read=current=>readCloudProduct({cloud,report:current,signal,now});
  let data=prefetch?await prefetch:null;
  if(data){
    const current=await cloud.edit(report.id,{signal});
    data=!data.snapshot?.version||current?.version!==data.snapshot.version?null:{...data,snapshot:current};
  } else data=await read(report);
  if(!data)data=await read(report);
  let {detail,snapshot}=data;
  const expectedVersion=target.expectedVersions?.[report.id];
  const listingPackage=target.listingPackages?.[report.id];
  assertProductVersion(expectedVersion,snapshot.version,record);
  if(!report.version || snapshot.version!==report.version){
    const latest=await inspect({cloud,auth,shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,
      productId:report.id,vendor:api,shopBrand:target.shopBrand,fetcher,expectedVersion:snapshot.version,...(listingPackage?{listingPackage}:{})});
    if(String(latest?.id||'')!==String(report.id))throw new Error('商品检查结果与任务商品不一致');
    if(!latest?.version||!Array.isArray(latest.issues))throw new Error('商品已更改，重新检查未取得完整结果');
    record.productVersion=latest.version;record.issueDetails=latest.issueDetails||[];record.title=latest.title||record.title;
    if(!listingPackage)await onCheck({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[latest]});
    if(latest.issues?.length)throw new Error(latest.issues.join('；'));
    data=await read(latest);
    assertProductVersion(expectedVersion,data.snapshot?.version,record);
    if(data.snapshot?.version!==latest.version)throw new Error('商品资料持续变化，请重新检查');
    const confirm=await cloud.edit(report.id,{signal});
    assertProductVersion(expectedVersion,confirm?.version,record);
    if(confirm?.version!==latest.version)throw new Error('商品资料持续变化，请重新检查');
    detail=data.detail;snapshot=confirm;report=latest;
  }
  detail=applyListingPackage(detail,listingPackage);
  detail=prepareProductImages(mergePlatformAttributes(detail,report.supplierAttributes||[]));
  if(String(detail?.product?.product_id||'')!==String(report.id))throw new Error('商品资料与任务商品不一致');
  if(!report.version || snapshot.version!==report.version)throw new Error('商品已更改，请重新检查');
  const quote=await readShopPricing({cloud,detail,snapshot,shopId:target.shop.id,signal});
  if(quote){
    snapshot=applyQuote(snapshot,quote);
    record.shopPricing=quote;
  }
  const baseCheck=checkProduct(detail,snapshot,target.groupId);
  if(baseCheck.issues.length)throw new Error(baseCheck.issues.join('；'));
  // Older shared precheck records may not have a title. The confirmed
  // product snapshot supplies it for this shop's progress and AI result.
  record.title=String(detail.product.title||record.title||'');
  return {detail,snapshot,report};
}
