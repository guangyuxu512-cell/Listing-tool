import {isVendorFatal} from './vendor-fatal.js';
import {mainImageError,selectMainImages} from './product-images.js';

// These styles and response mappings match 聚水潭's own image tools. Main and
// SKU pictures retain the original content with padding; detail images keep
// their original aspect ratio. No product-library write is performed.
const SQUARE_JPEG='image/resize,m_pad,w_1200,h_1200,color_FFFFFF/format,jpg';
const THREE_FOUR_JPEG='image/resize,m_pad,w_1200,h_1600,color_FFFFFF/format,jpg';
const FORMAT_JPEG='image/format,jpg';
const BATCH=20;

function imageUrl(value, label) {
  const raw=String(value??'').trim();
  if(!raw)return '';
  try {
    const url=new URL(raw);
    if(url.protocol!=='https:' || url.username || url.password || /[\r\n|]/.test(raw))throw new Error();
    return raw;
  } catch {throw new Error(label+'地址无效或不是 HTTPS');}
}
function platformHosted(raw){
  const host=new URL(raw).hostname.toLowerCase();
  return host==='images.sursung.com'||host.endsWith('.images.sursung.com');
}
function needsJpegFormat(raw){
  try {const path=new URL(raw).pathname.toLowerCase();return path.endsWith('.webp')||path.includes('~tplv-');}
  catch{return false;}
}
function validResultUrl(value){
  try {const url=new URL(String(value||''));return url.protocol==='https:'&&!url.username&&!url.password&&
    !/[\r\n|]/.test(url.href);}
  catch{return false;}
}
function stopped(signal){if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});}
function assetError(error, operation){
  if(isVendorFatal(error)||error?.code==='STOPPED')throw error;
  throw new Error(operation+'失败：'+String(error?.message||'聚水潭未返回有效图片').slice(0,120));
}

export function mediaCache(){return {copies:new Map(),styles:new Map()};}

async function copyImages(api,urls,cache,signal,mainPositions){
  const pending=[];
  for(const url of new Set(urls)){
    if(cache.copies.has(url))continue;
    if(platformHosted(url)){cache.copies.set(url,url);continue;}
    pending.push(url);
  }
  for(let offset=0;offset<pending.length;offset+=BATCH){
    stopped(signal);
    const batch=pending.slice(offset,offset+BATCH);let rows;
    try{rows=await api.copyImages(batch,signal);}catch(error){assetError(error,'图片转存');}
    stopped(signal);
    if(!Array.isArray(rows))throw new Error('图片转存失败：聚水潭未返回图片列表');
    for(const url of batch){
      const matches=rows.filter(row=>row?.sourceImage===url && validResultUrl(row?.ossImage));
      if(matches.length!==1){
        const position=mainPositions?.get(url);
        if(position)throw mainImageError('main_image_unavailable',`聚水潭未能读取第 ${position} 张主图`);
        throw new Error('图片转存失败：聚水潭未能读取某张原图');
      }
      cache.copies.set(url,String(matches[0].ossImage));
    }
  }
}

async function styleImages(api,requests,cache,signal,mainPositions){
  const pending=[];
  for(const {url,style} of requests){
    const key=JSON.stringify([url,style]);
    if(!cache.styles.has(key)&&!pending.some(row=>row.key===key))pending.push({key,url,style});
  }
  // Group by style: the platform responds by oldUrl, so the same image can be
  // safely used once as a square SKU and once as a long detail image.
  for(const style of new Set(pending.map(row=>row.style))){
    const group=pending.filter(row=>row.style===style);
    for(let offset=0;offset<group.length;offset+=BATCH){
      stopped(signal);
      const batch=group.slice(offset,offset+BATCH);let rows;
      try{rows=await api.resizeImages(batch.map(row=>({url:row.url,styleType:style})),signal);}
      catch(error){assetError(error,'图片格式转换');}
      stopped(signal);
      if(!Array.isArray(rows))throw new Error('图片格式转换失败：聚水潭未返回图片列表');
      for(const row of batch){
        const matches=rows.filter(item=>item?.oldUrl===row.url && validResultUrl(item?.newUrl));
        if(matches.length!==1){
          const position=mainPositions?.get(row.url);
          if(position)throw mainImageError('main_image_processing_failed',`聚水潭未能转换第 ${position} 张主图`);
          throw new Error('图片格式转换失败：聚水潭未处理某张原图');
        }
        cache.styles.set(row.key,String(matches[0].newUrl));
      }
    }
  }
}

export async function prepareProductMedia({detail,snapshot,api,cache=mediaCache(),signal,requireThreeFour=false,mainImageUrls}){
  stopped(signal);
  const images=(Array.isArray(detail.images)?detail.images:[]).map(item=>({...item}));
  const specGroups=(Array.isArray(snapshot.specGroups)?snapshot.specGroups:[]).map(group=>({...group,
    values:(Array.isArray(group.values)?group.values:[]).map(value=>({...value}))}));
  const refs=[];
  for(const image of images){
    if(!['main','detail'].includes(image.image_type))continue;
    const url=imageUrl(image.source_url,image.image_type==='main'?'主图':'详情图');
    if(url)refs.push({owner:image,key:'source_url',url,role:image.image_type});
  }
  for(const group of specGroups)for(const value of group.values){
    const url=imageUrl(value.url,'SKU 图');
    if(url)refs.push({owner:value,key:'url',url,role:'sku'});
  }
  const mainRefs=requireThreeFour?selectMainImages(images).map(image=>refs.find(ref=>ref.role==='main'&&ref.url===image.source_url)):[];
  if(requireThreeFour&&(mainRefs.length<3||mainRefs.some(ref=>!ref)))throw new Error('生成 3:4 主图需要至少 3 张可用主图');
  const mainPositions=mainImageUrls&&new Map(mainImageUrls.map((url,index)=>[url,index+1]));
  await copyImages(api,refs.map(ref=>ref.url),cache,signal,mainPositions);
  const requests=[];
  for(const ref of refs){
    ref.copied=cache.copies.get(ref.url);
    ref.style=ref.role==='main'||ref.role==='sku'?SQUARE_JPEG:needsJpegFormat(ref.url)?FORMAT_JPEG:'';
    if(ref.style)requests.push({url:ref.copied,style:ref.style});
  }
  for(const ref of mainRefs)requests.push({url:ref.copied,style:THREE_FOUR_JPEG});
  const copiedPositions=mainImageUrls&&new Map(mainImageUrls.map((url,index)=>[cache.copies.get(url),index+1]));
  await styleImages(api,requests,cache,signal,copiedPositions);
  for(const ref of refs)ref.owner[ref.key]=ref.style?cache.styles.get(JSON.stringify([ref.copied,ref.style])):ref.copied;
  const threeFourImages=mainRefs.map(ref=>cache.styles.get(JSON.stringify([ref.copied,THREE_FOUR_JPEG])));
  stopped(signal);
  return {detail:{...detail,images},snapshot:{...snapshot,specGroups},threeFourImages};
}

export {SQUARE_JPEG,THREE_FOUR_JPEG,FORMAT_JPEG};
