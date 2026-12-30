export class CloudClient {
  constructor(base, token, fetcher = fetch) {
    let url;
    try { url = new URL(String(base || '').trim()); } catch { throw new Error('商品库地址无效'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('商品库地址必须为 HTTPS');
    this.base = url.href.replace(/\/+$/, '');
    this.token = String(token || '').trim();
    if (!this.token || /[\r\n]/.test(this.token)) throw new Error('请输入商品库 Token');
    this.fetcher = fetcher;
  }
  async request(path,body,{signal}={}) {
    let response;
    const started=Date.now();
    const requestSummary=()=>({operation:path.startsWith('/api/v1/products/')?
      (path.endsWith('/edit')?'productEdit':'productDetail'):path==='/api/v1/sku-rules/plan'?'skuPlan':'productLibrary',
      httpStatus:response?.status||0,elapsedMs:Date.now()-started});
    try {
      const timeout=AbortSignal.timeout(20000);
      response = await this.fetcher(this.base + path, {method:body===undefined?'GET':'POST',
        headers:{Authorization:'Bearer ' + this.token, Accept:'application/json',...(body===undefined?{}:{'Content-Type':'application/json'})},
        body:body===undefined?undefined:JSON.stringify(body),redirect:'error', signal:signal?AbortSignal.any([signal,timeout]):timeout});
    } catch {if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
      throw Object.assign(new Error('商品库连接失败，请检查网络'),{code:'CLOUD_NETWORK',requestSummary:requestSummary()}); }
    if (response.status === 401 || response.status === 403)
      throw Object.assign(new Error('商品库 Token 无效或权限不足'),{code:'CLOUD_AUTH'});
    if (!response.ok) throw Object.assign(new Error('商品库请求失败（' + response.status + '）'),{
      status:response.status,...(response.status>=500?{code:'CLOUD_NETWORK',requestSummary:requestSummary()}:{})});
    let data;
    try { data = await response.json(); } catch { throw new Error('商品库返回格式无效'); }
    if (!data || typeof data !== 'object') throw new Error('商品库返回格式无效');
    return data;
  }
  async get(path,options) {return this.request(path,undefined,options);}
  async categoryTree(parentId,shopId) {
    return this.request('/api/v1/category-lookup/tree',{parentId,...(shopId?{shopId}:{})});
  }
  async groups() {
    const result = await this.get('/api/v1/product-groups');
    if (!Array.isArray(result.groups)) throw new Error('商品库分组格式无效');
    return result.groups.filter(x => typeof x.groupId === 'string' && typeof x.name === 'string')
      .map(x => ({id:x.groupId,name:x.name,count:Number(x.productCount) || 0}));
  }
  async products({groupId, offset = 0, query = '',limit=50}) {
    if (!/^[a-f0-9-]{36}$/i.test(String(groupId || ''))) throw new Error('请选择商品分组');
    const page = Number(offset);
    if (!Number.isInteger(page) || page < 0 || page > 2147483647) throw new Error('商品列表页码无效');
    const size=Number(limit);
    if(!Number.isInteger(size)||size<1||size>200)throw new Error('商品列表分页无效');
    const qs = new URLSearchParams({groupId,limit:String(size),offset:String(page)});
    if (query) qs.set('q', String(query).trim().slice(0, 200));
    const result = await this.get('/api/v1/products?' + qs);
    if (!Array.isArray(result.items)) throw new Error('商品库列表格式无效');
    return {items:result.items.filter(x => typeof x.product_id === 'string').map(x => ({
      id:x.product_id, title:String(x.title || ''), sourcePlatform:String(x.source_platform || ''),
      sourceId:String(x.source_product_id || ''), image:String(x.main_image_url || ''),
      priceMin:x.current_price_min, priceMax:x.current_price_max, skuCount:x.sku_count
    })), total:Number(result.total) || 0, offset:page, limit:size};
  }
  async detail(id,options) { return this.get('/api/v1/products/' + encodeURIComponent(String(id)),options); }
  async edit(id,options) { return this.get('/api/v1/products/' + encodeURIComponent(String(id)) + '/edit',options); }
  async listingQuote(id,shopId,options) {
    return this.get('/api/v1/products/'+encodeURIComponent(id)+'/listing-quote?'+new URLSearchParams({jstShopId:shopId}),options);
  }
  async skuPlan(body,options) { return this.request('/api/v1/sku-rules/plan',body,options); }
}

// A worker may lose its parent while a product-library request is in flight.
// Preserve any per-request signal and also cancel when that worker stops.
export function withRequestSignal(cloud,signal){
  const scoped=Object.create(cloud);
  scoped.request=(path,body,options={})=>cloud.request(path,body,{...options,
    signal:options.signal&&options.signal!==signal?AbortSignal.any([options.signal,signal]):signal});
  return scoped;
}
