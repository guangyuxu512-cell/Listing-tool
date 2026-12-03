import {checkProduct} from './preflight.js';
import {mergePlatformAttributes} from './source-data.js';
import {prepareProductImages} from './product-images.js';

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
  if(expectedVersion&&snapshot.version!==expectedVersion){
    record.productVersion=snapshot.version||'';
    throw Object.assign(new Error('商品资料已改变，请按当前版本重新派发'),{code:'product_version_changed'});
  }
  if(!report.version || snapshot.version!==report.version){
    const latest=await inspect({cloud,auth,shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,
      productId:report.id,vendor:api,fetcher,expectedVersion:snapshot.version});
    if(String(latest?.id||'')!==String(report.id))throw new Error('商品检查结果与任务商品不一致');
    if(!latest?.version||!Array.isArray(latest.issues))throw new Error('商品已更改，重新检查未取得完整结果');
    record.productVersion=latest.version;record.issueDetails=latest.issueDetails||[];record.title=latest.title||record.title;
    await onCheck({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,reports:[latest]});
    if(latest.issues?.length)throw new Error(latest.issues.join('；'));
    data=await read(latest);
    if(data.snapshot?.version!==latest.version)throw new Error('商品资料持续变化，请重新检查');
    const confirm=await cloud.edit(report.id,{signal});
    if(expectedVersion&&confirm?.version!==expectedVersion){
      record.productVersion=confirm?.version||'';
      throw Object.assign(new Error('商品资料已改变，请按当前版本重新派发'),{code:'product_version_changed'});
    }
    if(confirm?.version!==latest.version)throw new Error('商品资料持续变化，请重新检查');
    detail=data.detail;snapshot=confirm;report=latest;
  }
  detail=prepareProductImages(mergePlatformAttributes(detail,report.supplierAttributes||[]));
  if(String(detail?.product?.product_id||'')!==String(report.id))throw new Error('商品资料与任务商品不一致');
  if(!report.version || snapshot.version!==report.version)throw new Error('商品已更改，请重新检查');
  const baseCheck=checkProduct(detail,snapshot,target.groupId);
  if(baseCheck.issues.length)throw new Error(baseCheck.issues.join('；'));
  // Older shared precheck records may not have a title. The confirmed
  // product snapshot supplies it for this shop's progress and AI result.
  record.title=String(detail.product.title||record.title||'');
  return {detail,snapshot,report};
}
