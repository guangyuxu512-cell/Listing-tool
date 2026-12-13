// Prepare images in memory for one publication; the cloud product is never changed.
// Only identical detail URLs are interchangeable. Keep query strings, image
// roles and the first occurrence in the order used by the converter.
export function detailImagePlan(images){
  const rows=(Array.isArray(images)?images:[]).filter(x=>x?.image_type==='detail')
    .sort((a,b)=>(a.sort_order??0)-(b.sort_order??0));
  const seen=new Set(),unique=[];
  for(const row of rows){
    const url=String(row.source_url??'').trim();
    if(!url||seen.has(url))continue;
    seen.add(url);unique.push(row);
  }
  const count=unique.length;
  return {unique,count,issue:count>50?'详情图去重后仍有 '+count+' 张，超过 50 张，请精简详情图':''};
}

function mainImageKey(raw) {
  try {
    const url = new URL(String(raw || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    url.hash = '';
    if (url.hostname === 'ecombdimg.com' || url.hostname.endsWith('.ecombdimg.com')) {
      // Douyin often serves one image from p3 and p26 with different size suffixes.
      return 'ecombdimg:' + url.pathname.replace(/~tplv-.*$/i, '');
    }
    return url.href;
  } catch { return ''; }
}

export function selectMainImages(images) {
  const rows = (Array.isArray(images) ? images : []).map((image, index) => ({image, index}))
    .filter(row => row.image?.image_type === 'main')
    .sort((a, b) => {
      const left = Number(a.image.sort_order), right = Number(b.image.sort_order);
      return (Number.isFinite(left) ? left : a.index) - (Number.isFinite(right) ? right : b.index) || a.index - b.index;
    });
  const seen = new Set(), selected = [];
  for (const {image} of rows) {
    const key = mainImageKey(image.source_url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    selected.push({...image, source_url:String(image.source_url).trim()});
    if (selected.length === 5) break;
  }
  return selected;
}

export function prepareProductImages(detail) {
  const images = Array.isArray(detail?.images) ? detail.images : [];
  return {...detail, images:[...selectMainImages(images), ...images.filter(item => item?.image_type !== 'main')]};
}

export function validMainImageUrls(urls){
  if(!Array.isArray(urls)||urls.length<3||urls.length>5)return false;
  const keys=urls.map(url=>typeof url==='string'&&url.length<=4096&&!/[\s\x00-\x1f\x7f|\\#]/.test(url)?mainImageKey(url):'');
  return keys.every(Boolean)&&new Set(keys).size===urls.length;
}

export function mainImageError(code,message){
  return Object.assign(new Error(message),{code,issueDetails:[{kind:'product',code,tab:'images',message}]});
}

// The library has no dedicated white-background image; never inherit one from
// a source template or substitute the first main image.
export function clearWhiteGroundImage(payload) {
  if(payload?.product && typeof payload.product==='object')payload.product.whiteGroundImage='';
  if(payload?.upsertDouYinData && typeof payload.upsertDouYinData==='object')payload.upsertDouYinData.whiteGroundImage='';
  if(payload && Object.hasOwn(payload,'whiteGroundImage'))payload.whiteGroundImage='';
  return payload;
}

export function applyThreeFourImages(payload,images){
  if(!payload?.upsertDouYinData)throw new Error('3:4 主图上架数据无效');
  if(!Array.isArray(images)||(images.length>0&&(images.length<3||images.length>5)))
    throw new Error('3:4 主图数量无效');
  payload.mainImageThreeFour=[...images];
  payload.upsertDouYinData.mainImageThreeFour=[...images];
  return payload;
}
