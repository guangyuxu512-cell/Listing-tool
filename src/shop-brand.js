import {safeId} from './identifiers.js';
import {mergePlatformAttributes} from './source-data.js';

function brandRef(value){
  const name=typeof value?.name==='string'?value.name.trim():'';
  if(!name||/[\r\n]/.test(name)||!['string','number'].includes(typeof value.id))throw new Error('请重新选择店铺品牌');
  return {id:safeId(value.id,'品牌 ID'),name};
}

export function brandFields(value){
  if(value==null)return {};
  const shopBrand=brandRef(value);
  if(value.byCategory){
    shopBrand.byCategory={};
    for(const [leaf,brand] of Object.entries(value.byCategory)){
      if(!/^\d+$/.test(leaf))throw new Error('品牌类目无效');
      shopBrand.byCategory[leaf]=brandRef(brand);
    }
  }
  return {shopBrand};
}

const brandAttr=name=>({id:'0',name:'品牌',values:[name]});
export const defaultBrand=brandAttr('无品牌');

// Apply only to this shop's in-memory conversion. Never modify shared product data.
export function listingBrandDetail(detail,choice){
  if(!choice)return mergePlatformAttributes(detail,[defaultBrand]);
  const attrs=detail.targetAttributes?.length?detail.targetAttributes:(detail.sourceAttributes||[]);
  return {...detail,targetAttributes:[...attrs.filter(a=>String(a.id??'')!=='0'&&String(a.name||'').trim()!=='品牌'),
    brandAttr(choice.brandName)]};
}

export async function resolveShopBrand(api,cache,shopId,category,choice){
  if(!choice)return null;
  const ids=category.map(item=>String(item.id)),leaf=category.at(-1);
  const brands=await cache.get(['authorized-brands',shopId,...ids],()=>api.authorizedBrands(shopId,ids));
  const find=ref=>brands.find(row=>row.brandId===ref?.id);
  const selected=find(choice)||(brands.length===1?brands[0]:find(choice.byCategory?.[leaf.id]));
  if(selected)return selected;
  const reason=brands.length?'有多个授权品牌，请在“选择品牌”中记住本类目品牌':'没有已授权品牌，请核对聚水潭授权';
  const message='类目“'+(leaf.name||leaf.id)+'”'+reason;
  throw Object.assign(new Error(message),{issueDetails:[{kind:'shop',code:'shop_template',message}]});
}
