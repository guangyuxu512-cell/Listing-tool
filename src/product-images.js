// Prepare images in memory for one publication; the cloud product is never changed.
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
