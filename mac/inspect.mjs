import {checkProduct} from '../src/preflight.js';
import {selectMainImages,detailImagePlan} from '../src/product-images.js';
import {IMAGE_LIMIT, COPY_LIMIT, imageType, readListingImage} from '../src/listing-image-reader.js';
import {encodeListingImage} from '../src/listing-image-encode.js';
import {supplierSkuMap} from '../src/supplier-source.js';
import {inspectCategoryAttributes} from '../src/category-attributes.js';
import {platformAttributes,mergePlatformAttributes} from '../src/source-data.js';
import {platformRuleIssues} from '../src/platform-rules.js';

const text=value=>String(value??'').trim();
const link=value=>text(value?.imageUrl||value?.url||value);
const asList=value=>Array.isArray(value)?value:[];

export function normalized(detail,source) {
  const rows=asList(detail.itemSkuList);
  const images=['main','detail'].flatMap(role=>asList(role==='main'?detail.itemMainImage:detail.itemDetailImages||detail.detailImages)
    .map((image,sort_order)=>({image_type:role,source_url:link(image),sort_order})));
  const product={product_id:source.spu,title:text(detail.itemName),group_id:source.co};
  const dimensions=[{name:text(detail.realColorName)||'款式',values:rows.map(row=>text(row.colour))},
    {name:text(detail.realSpecName)||'规格',values:rows.map(row=>row.spec==='无规格'?'':text(row.spec))}]
    .filter(group=>group.values.some(Boolean));
  if(!dimensions.length&&rows.length===1)dimensions.push({name:'规格',values:['默认']});
  const specGroups=dimensions.map(({name,values},i)=>({name,values:[...new Set(values)].map((v,n)=>{
    const pictures=new Set(rows.filter((_,j)=>values[j]===v).map(row=>link(row.pic)));
    return {id:i+'-'+n,name:v,url:pictures.size===1?[...pictures][0]:''};
  })}));
  const skus=rows.map((row,i)=>({price:row.supplyPrice,stock:row.stock,enabled:row.erpSkuStatus!==0&&row.skuStatus!==false,
    specIds:dimensions.map(({values},n)=>specGroups[n].values.find(v=>v.name===values[i]).id)}));
  return {detail:{product,images},snapshot:{skus,specGroups},pictures:rows.map(row=>link(row.pic)).filter(Boolean)};
}

export function photoPipeline({nativeImage,WebContentsView}) {
  return async (bytes,signal)=>{
    const type=imageType(bytes);
    const changed=bytes.length>IMAGE_LIMIT;
    const data=changed?(await encodeListingImage(WebContentsView,{bytes,type},signal)).data:bytes;
    if(!data?.length || (changed?data.length>=COPY_LIMIT:data.length>IMAGE_LIMIT))throw new Error('处理后文件体积不符合要求');
    const image=nativeImage.createFromBuffer(data);
    if(image.isEmpty())throw new Error('图片解码失败');
    const {width,height}=image.getSize();
    return {changed,original:bytes.length,bytes:data.length,type:imageType(data),width,height};
  };
}
export async function checkImages(urls,processPhoto,signal,download=readListingImage){
  const unique=[...new Set(urls)],errors=[],photos=[];
  let cursor=0;
  async function worker(){
    while(cursor<unique.length){
      signal?.throwIfAborted();
      const i=cursor++;
      try{
        const {bytes}=await download(unique[i],false,signal);
        photos[i]=await processPhoto(bytes,signal);
      } catch(error){
        signal?.throwIfAborted();
        errors.push({index:i+1,reason:error.code==='CLOUD_NETWORK'?'网络暂时不可用':'图片无法读取、解码或压缩'});
      }
    }
  }
  await Promise.all([worker(),worker()]);
  const ok=photos.filter(Boolean);
  return {total:unique.length,verified:ok.length,changed:ok.filter(p=>p.changed).length,
    largest:Math.max(0,...ok.map(p=>p.bytes)),errors:errors.sort((a,b)=>a.index-b.index)};
}
export async function inspect({reader,shopId,item,processPhoto,download,signal}){
  const shop=reader.shops.find(s=>s.id===shopId);
  if(!shop)throw new Error('店铺授权有变化，请重新连接');
  const raw=await reader.product(item.source);
  if(item.code&&text(item.code)!==text(raw.styleCode))throw new Error('商品资料编码与列表不一致');
  const {detail,snapshot,pictures}=normalized(raw,item.source);
  const {issues,warnings,skuCount,mainCount,detailCount,title}=checkProduct(detail,snapshot,item.source.co);
  if(!title)issues.push('缺少商品标题');
  try{supplierSkuMap(raw);}catch(error){issues.push(error.message);}
  if(new Set(snapshot.skus.map(row=>JSON.stringify(row.specIds))).size!==skuCount)issues.push('存在重复规格组合');
  const req=await reader.requirements(item.source,shopId);
  if(!req.freight?.items?.length)issues.push('店铺缺少运费模板');
  if(!req.category.length)issues.push('原货源缺少抖店类目，无法确认类目要求');
  if(req.props){
    const data=mergePlatformAttributes({...detail,sourceAttributes:platformAttributes(raw)},platformAttributes(req.supplier));
    const attrs=inspectCategoryAttributes(data,req.props);
    issues.push(...attrs.issues);warnings.push(...attrs.warnings);
  }
  if(req.restrictions)issues.push(...platformRuleIssues(req.restrictions,snapshot,{mainImageCount:mainCount}).map(x=>x.message));
  else if(req.category.length)issues.push('未读取到店铺类目规则');
  const media=[...selectMainImages(detail.images),...detailImagePlan(detail.images).unique];
  const photos=await checkImages([...media.map(row=>row.source_url),...pictures],processPhoto,signal,download);
  if(photos.errors.length)issues.push(photos.errors.length+' 张图片未通过本机检查');
  return {shop:shop.name,title,skuCount,mainCount,detailCount,skuPictureCount:pictures.length,
    category:req.category.at(-1)||'',freightCount:req.freight.items.length,photos,
    issues:[...new Set(issues)],warnings:[...new Set(warnings)],submitted:false};
}
