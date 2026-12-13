import {checkVendorResult,isVendorFatal,vendorRateLimitError} from './vendor-fatal.js';
import {requestTiming} from './network-timeout.js';
import {CHANNEL_URL} from './login-window.js';
const SHOP_API = 'https://gyl.scm121.com/api/company/shop/queryUserAuthShops';
const checkStatus=response=>{
  if(response.status===429)throw vendorRateLimitError();
  if(response.status===401 || response.status===403)
    throw Object.assign(new Error('聚水潭登录已失效，请重新读取登录'),{code:String(response.status)});
  if(response.status>=500)throw Object.assign(new Error('聚水潭暂时不可用（'+response.status+'）'),{code:'VENDOR_NETWORK'});
};
const propagate=error=>{if(error?.beforeRequest || isVendorFatal(error))throw error;};

export function authHeaders(auth) {
  if (!auth || typeof auth.token !== 'string' || !auth.token || typeof auth.gwfp !== 'string' || !auth.gwfp ||
      /[\r\n]/.test(auth.token + auth.gwfp)) throw new Error('聚水潭登录信息无效，请重新获取');
  return {Authorization:auth.token, gwfp:auth.gwfp, appCode:'gyl.scm121.com', Source:'CHANNEL',
    'App-Version':auth.version || 'CHANNEL_20261113203251', Accept:'application/json, text/plain, */*',
    Referer:CHANNEL_URL};
}

export async function listShops(auth, fetcher = fetch) {
  let response;
  try { response = await fetcher(SHOP_API, {headers:authHeaders(auth),redirect:'error',...requestTiming(fetcher,18000)}); }
  catch (error) {propagate(error);throw Object.assign(new Error('聚水潭连接失败，请检查网络'),{code:'VENDOR_NETWORK'}); }
  checkStatus(response);
  if (!response.ok) throw new Error('聚水潭查询店铺失败（' + response.status + '）');
  let result;
  try { result = await response.json(); } catch { throw new Error('聚水潭店铺数据格式无效'); }
  checkVendorResult(result);
  if (result?.success !== true) {
    if (String(result?.code || '') === '1006') throw new Error('聚水潭登录已失效，请重新获取');
    throw new Error('聚水潭查询店铺失败，请检查登录状态');
  }
  if (!Array.isArray(result.data)) throw new Error('聚水潭查询店铺失败，请检查登录状态');
  const seen = new Set();
  return result.data.filter(row => row && row.shopType === 'TouTiaoFXG' && /^\d+$/.test(String(row.shopId)) &&
    typeof row.shopName === 'string' && !seen.has(String(row.shopId)) && seen.add(String(row.shopId)))
    .map(row => ({id:String(row.shopId),name:row.shopName,enabled:row.enabled !== false && row.enabled !== 0}));
}

async function readShopMetadata(fetcher,url,auth,fallback){
  const started=Date.now();
  let response;
  try{
    response=await fetcher(url,{headers:authHeaders(auth),redirect:'error',...requestTiming(fetcher,18000)});
    checkStatus(response);
    return response;
  }catch(error){
    const requestSummary={operation:new URL(url).pathname.split('/').at(-1),
      httpStatus:response?.status||0,elapsedMs:Date.now()-started};
    if(error?.code==='VENDOR_NETWORK')error.requestSummary=requestSummary;
    propagate(error);
    throw Object.assign(new Error(fallback),{code:'VENDOR_NETWORK',requestSummary});
  }
}

export async function listFreight(auth,shopId,fetcher = fetch) {
  if (!/^\d+$/.test(String(shopId || ''))) throw new Error('请选择抖音店铺');
  const url='https://gyl.scm121.com/api/goods/goods/goGoodsDouyin/queryFreightTemplateList?'+
    new URLSearchParams({shopId:String(shopId)});
  const response=await readShopMetadata(fetcher,url,auth,'获取运费模板失败，请检查网络');
  if (!response.ok) throw new Error('获取运费模板失败（'+response.status+'）');
  let result;try{result=await response.json();}catch{throw new Error('运费模板格式无效');}
  checkVendorResult(result);
  const data=result?.data;
  if(result?.success!==true || !Array.isArray(data?.expressTemplateDetailVOS)){
    const error=new Error('获取运费模板失败');
    if(!result?.code||String(result.code)==='5000'||result.success===true)
      Object.assign(error,{code:'VENDOR_NETWORK',requestSummary:{operation:'queryFreightTemplateList'}});
    throw error;
  }
  return {defaultId:String(data.defaultExpressId ?? ''),items:data.expressTemplateDetailVOS
    .filter(x=>x && /^\d+$/.test(String(x.id)) && typeof x.templateName==='string')
    .map(x=>({id:String(x.id),name:x.templateName,calculateType:Number(x.calculateType)}))};
}

export async function categoryProperties(auth,shopId,leafId,fetcher = fetch) {
  if (!/^\d+$/.test(String(shopId || '')) || !/^\d+$/.test(String(leafId || ''))) throw new Error('店铺或类目无效');
  const qs=new URLSearchParams({shopId:String(shopId),categoryLeafId:String(leafId)});
  const response=await readShopMetadata(fetcher,'https://gyl.scm121.com/api/goods/shelves/douDianShelves/getCateProperty?'+qs,auth,'读取店铺类目属性失败');
  if(!response.ok)throw new Error('读取店铺类目属性失败（'+response.status+'）');
  let result;try{result=await response.json();}catch{throw new Error('店铺类目属性格式无效');}
  checkVendorResult(result);
  if(result?.success!==true || !Array.isArray(result.data))throw new Error('读取店铺类目属性失败');
  return result.data;
}

export async function categoryTree(auth,shopId,parentId,fetcher = fetch) {
  if(!/^\d+$/.test(String(shopId||'')) || !/^\d+$/.test(String(parentId??'')))throw new Error('店铺或类目无效');
  const query=new URLSearchParams({shopId:String(shopId),cid:String(parentId)});
  const response=await readShopMetadata(fetcher,'https://gyl.scm121.com/api/goods/shelves/douDianShelves/getCategory?'+query,auth,'读取店铺类目失败');
  if(!response.ok)throw new Error('读取店铺类目失败（'+response.status+'）');
  let result;try{result=await response.json();}catch{throw new Error('店铺类目格式无效');}
  checkVendorResult(result);
  if(result?.success!==true || !Array.isArray(result.data))throw new Error('读取店铺类目失败');
  return {shopId:String(shopId),items:result.data.map(item=>{
    if(typeof item.id==='number'&&!Number.isSafeInteger(item.id))throw new Error('店铺类目 ID 精度无效');
    if(String(item.parent_id)!==String(parentId) || typeof item.is_leaf!=='boolean')throw new Error('店铺类目层级无效');
    return {id:String(item.id),name:String(item.name||''),isLeaf:item.is_leaf,enabled:item.enable!==false&&item.enable!==0};
  })};
}
