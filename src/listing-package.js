import {validMainImageUrls} from './product-images.js';

const hash=/^[a-f0-9]{64}$/;
const source=/^[a-z][a-z0-9_-]{0,39}$/;

export function validListingPackage(packet){
  return packet?.schemaVersion===1&&typeof packet.packageId==='string'&&hash.test(packet.packageId)&&
    typeof packet.productVersion==='string'&&hash.test(packet.productVersion)&&
    typeof packet.sourcePlatform==='string'&&source.test(packet.sourcePlatform)&&
    typeof packet.sourceProductId==='string'&&packet.sourceProductId.length<=200&&validMainImageUrls(packet.mainImageUrls);
}

export function readListingPackage(item,target,closure){
  if(!Object.hasOwn(item,'packageId')&&!Object.hasOwn(item,'listingPackage'))return null;
  const packet=item.listingPackage;
  if(!validListingPackage(packet)||packet.packageId!==item.packageId||packet.libraryBase!==closure.libraryBase||
    packet.batchId!==closure.batchId||packet.shopId!==target.shopId||packet.groupId!==target.groupId||
    packet.productId!==item.productId||packet.productVersion!==item.productVersion)
    throw new Error('资料包与本次批次、店铺、商品或版本不一致');
  return structuredClone(packet);
}

export function assertListingPackageSource(detail,packet){
  if(!packet)return;
  const product=detail?.product;
  if(product?.product_id!==packet.productId||String(product.group_id||'')!==packet.groupId||
    String(product.source_platform||'')!==packet.sourcePlatform||String(product.source_product_id??'')!==packet.sourceProductId)
    throw Object.assign(new Error('商品库中的商品或原平台来源与资料包不一致'),{code:'package_source_changed'});
}

export function applyListingPackage(detail,packet){
  if(!packet)return detail;
  assertListingPackageSource(detail,packet);
  const images=(Array.isArray(detail.images)?detail.images:[]).filter(image=>image?.image_type!=='main').map(image=>({...image}));
  const main=packet.mainImageUrls.map((url,index)=>({image_type:'main',sort_order:index,source_url:url,rel_path:''}));
  return {...detail,images:[...main,...images]};
}
