import {queryPaths,sourceQueries} from './vendor-queries.js';
import {authHeaders} from './shops.js';
import {isVendorFatal,isVendorRateLimited,vendorRateLimitError} from './vendor-fatal.js';
import {safeId} from './identifiers.js';
import {requestTiming} from './network-timeout.js';
export {safeId} from './identifiers.js';

const READ_PATHS=new Set([queryPaths.sources,queryPaths.detail,queryPaths.brands,
  '/api/goods/goChannelGoodsDouyin/queryPlatformData',queryPaths.supplier,
  '/api/goods/shelves/mxStoresInformation/selectStoresInfo','/api/goods/goods/goGoodsDouyin/queryBrandList',
  queryPaths.rule,'/api/goods/goods/goGoodsDouyin/queryComponentTemplateList',
  '/api/goods/goods/goItemShelvesTemplate/queryConfigTemplateListV2',
  '/api/goods/shelvesTemplate/matchShelvesCateTemplateByCategory',
  '/api/goods/goods/goGoodsDouyin/categoryForecastDyWithNameAndMainImageV2',
  '/api/goods/shelves/itemSpuShelves/queryShelvesProgres',
  '/api/goods/goods/goShelvesBatch/listV2','/api/goods/goods/goShelvesBatch/asyncLoadGoodsAndShopInfo']);
const WRITE_PATHS=new Set(['/api/goods/goChannelGoodsDouyin/upsertPlatformData',
  '/api/goods/supplier/shelves/singleShelvesDouDian']);
const IMAGE_PATHS=new Set(['/api/goods/oss/imageToOss','/api/goods/oss/imageResize']);

export class VendorApi {
  constructor(auth,fetcher=fetch,checkImages,{readOnly=process.platform==='darwin'}={}){
    this.headers=authHeaders(auth);this.fetcher=fetcher;this.checkImages=checkImages;this.readOnly=readOnly;
  }
  async request(path,{method='GET',query,body,write=false,image=false,signal}={}){
    if(this.readOnly&&(write||image))
      throw Object.assign(new Error('当前任务只做提交前检查'),{beforeRequest:true});
    if(!(write?WRITE_PATHS:image?IMAGE_PATHS:READ_PATHS).has(path) || ((write||image) && method!=='POST'))throw new Error('不支持的聚水潭请求');
    const suffix=query?'?'+new URLSearchParams(Object.entries(query).filter(([,v])=>v!==undefined&&v!==null).map(([k,v])=>[k,String(v)])):'';
    let response;
    // 'path' is a fixed allowlisted operation. Never persist query parameters or bodies.
    const started=Date.now();
    const failure=error=>Object.assign(error,{requestSummary:{operation:path.split('/').at(-1),
      httpStatus:response?.status||0,elapsedMs:Date.now()-started}});
    const timing=requestTiming(this.fetcher,write||image?90000:25000,signal);
    try {response=await this.fetcher('https://gyl.scm121.com'+path+suffix,{method,redirect:'error',...timing,
      headers:{...this.headers,...(body===undefined?{}:{'Content-Type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body)});}
    catch (cause) {
      // A cancellation can race a request already sent to 聚水潭. Only an
      // explicit transport guarantee that it was not sent permits replay.
      if(cause?.beforeRequest)throw cause;
      if(!write&&isVendorFatal(cause))throw failure(cause);
      if(cause?.code==='VENDOR_PAUSE'){if(write)cause.uncertain=true;throw cause;}
      if(write){
        const error=new Error('请求结果待确认，请勿重复提交');error.uncertain=true;
        if(signal?.aborted||cause?.code==='STOPPED')error.code='STOPPED';
        throw failure(error);
      }
      if(signal?.aborted||cause?.code==='STOPPED')throw Object.assign(new Error('已停止'),{code:'STOPPED'});
      throw failure(Object.assign(new Error('聚水潭连接失败'),{code:'VENDOR_NETWORK'}));
    }
    if(response.status===429){const error=vendorRateLimitError();error.uncertain=write;throw error;}
    if(!response.ok){const error=new Error('聚水潭请求失败（'+response.status+'）');
      error.code=!write&&response.status>=500?'VENDOR_NETWORK':String(response.status);
      error.uncertain=write&&(response.status>=500||response.status===401);throw failure(error);}
    let result;try{result=await response.json();}catch{const error=new Error('聚水潭返回格式无效');error.uncertain=write;throw error;}
    if(result?.success!==true){
      if(isVendorRateLimited(result)){
        const error=vendorRateLimitError();if(write)error.uncertain=true;throw error;
      }
      const code=String(result?.code??'');
      if(code==='1020200' && path===queryPaths.detail)
        throw Object.assign(new Error('聚水潭商品详情读取失败（1020200），任务已暂停，请稍后重试'),{code:'VENDOR_PAUSE',vendorCode:code});
      const message=String(result?.message||result?.msg||'').replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' ')
        .replace(/pdc_[A-Za-z0-9_-]+/g,'[已隐藏]').slice(0,180);
      if(!write&&code==='5000'&&/^(系统异常[,，]\s*请重试|平台接口服务繁忙.*请稍后重试)[。！!]?$/u.test(message.trim()))
        throw failure(Object.assign(new Error(message),{code:'VENDOR_NETWORK',vendorCode:code}));
      const error=new Error(code==='10209998'?'聚水潭要求安全验证，请在聚水潭页面完成验证后重试':
        ('聚水潭未成功'+(code?'（'+code+'）':'')+(message?'：'+message:'')));
      error.code=code;
      if(write&&(code==='1006'||code==='5000'&&/系统异常|服务繁忙/.test(message)))error.uncertain=true;
      throw error;
    }
    return result.data;
  }
  async findSource(code){
    code=safeId(code,'资料编码');if(/[,，]/.test(code))throw new Error('资料编码包含分隔符，无法定位货源');
    const rows=await this.request(queryPaths.sources,{method:'POST',
      body:{pageNum:1,pageSize:100,styleCodeVague:'1',styleCodes:code}});
    if(!Array.isArray(rows))throw new Error('聚水潭货源列表无效');
    const matched=rows.filter(row=>String(row.styleCode||'')===code);
    if(matched.length!==1){
      const error=new Error(matched.length?'聚水潭货源编码重复':'找不到聚水潭分销货源');
      if(!matched.length)error.code='SOURCE_NOT_FOUND';
      throw error;
    }
    if(matched[0].partnerCanSee===false)throw Object.assign(new Error('供应商已禁止分销该商品'),{code:'SOURCE_FORBIDDEN'});
    return {spu:safeId(matched[0].itemSpuId||matched[0].spuId,'货源商品 ID'),
      co:safeId(matched[0].itemCoId||matched[0].supplierCoId,'货源供应商 ID')};
  }
  async listSources(pageNum,{signal}={}){return this.request(...sourceQueries.list(pageNum,signal));}
  async detail(carrier){return this.request(...sourceQueries.detail(carrier));}
  async platform(carrier,{signal}={}){return this.request('/api/goods/goChannelGoodsDouyin/queryPlatformData',{method:'POST',signal,
    body:{itemSpuId:carrier.spu,itemCoId:carrier.co,shelvesType:'DISTRIBUTION',originator:'CHANNEL'}});}
  async copyImages(urls,signal){return this.request('/api/goods/oss/imageToOss',
    {method:'POST',body:{imageList:urls},image:true,signal});}
  async resizeImages(items,signal){return this.request('/api/goods/oss/imageResize',
    {method:'POST',body:items,image:true,signal});}
  async productRule(shopId,leafCategoryId){return this.request(...sourceQueries.rule(shopId,leafCategoryId));}
  async sizeTemplates(shopId){
    const data=await this.request('/api/goods/goods/goGoodsDouyin/queryComponentTemplateList',
      {query:{shopId,pageSize:1000,pageNum:0,templateType:'size_info'}});
    if(!Array.isArray(data?.sizeTemplateList))
      throw Object.assign(new Error('店铺尺码模板列表读取不完整，暂时无法确认'),{code:'VENDOR_NETWORK',
        requestSummary:{operation:'queryComponentTemplateList'}});
    return data;
  }
  async shelvesConfigs(){
    return this.request('/api/goods/goods/goItemShelvesTemplate/queryConfigTemplateListV2');
  }
  async afterSaleTemplate(category,templateId){
    if(!Array.isArray(category)||!category.length||category.some(id=>!/^\d{1,30}$/.test(String(id))))
      throw new Error('商品类目无效，无法匹配售后配置');
    return this.request('/api/goods/shelvesTemplate/matchShelvesCateTemplateByCategory',{
      method:'POST',body:{categoryData:category.map(String),contentType:'AFTER_SALE',
        shelvesTemplateId:safeId(templateId,'铺货配置 ID')}});
  }
  async supplier(carrier,{signal}={}){return this.request(...sourceQueries.supplier(carrier,signal));}
  async store(carrier,shopId){
    const rows=await this.request('/api/goods/shelves/mxStoresInformation/selectStoresInfo',{query:{shopTypeKey:'头条放心购',
      spuId:carrier.spu,itemCoId:carrier.co,isUpdate:'false'}});
    if(!Array.isArray(rows))throw new Error('聚水潭店铺资料无效');
    const matches=rows.filter(row=>String(row.shopId)===shopId);
    if(matches.length!==1 || matches[0].enabled===false || matches[0].hasPermission===false || Number(matches[0].sessionStatus)!==2)
      throw new Error('店铺未授权、已停用或无上架权限');
    if(matches[0].riskVerifyUrl)throw new Error('店铺需要先完成平台验证');
    safeId(matches[0].supplierId,'账号 ID');return matches[0];
  }
  // The platform's brand picker queries the category path, not just a brand name.
  async authorizedBrands(shopId,categoryData){
    if(!Array.isArray(categoryData)||!categoryData.length||categoryData.some(id=>!/^\d+$/.test(id)))
      throw new Error('请先选择店铺类目');
    const brands=new Map(),pageSize=100;
    for(let pageNum=1;;pageNum++){
      const result=await this.request(queryPaths.brands,{method:'POST',body:{shopId,categoryData,
        leafCategoryId:categoryData.at(-1),vagueSearch:'',pageNum,pageSize,sort:'UPDATE_TIMESTAMP DESC'}});
      const rows=result?.brandList;
      if(!Array.isArray(rows))throw new Error('聚水潭品牌列表读取失败');
      const before=brands.size;
      for(const row of rows){
        const id=safeId(row?.brandId,'品牌 ID'),name=String(row.brandName||'').trim();
        if(!name)throw new Error('聚水潭品牌名称为空');
        brands.set(id,{...row,brandId:id,brandName:name,label:name,value:id});
      }
      if(rows.length<pageSize)return [...brands.values()].filter(row=>row.haveAuthorized===true);
      if(brands.size===before)throw new Error('聚水潭品牌列表分页重复，请稍后重试');
    }
  }
  async brand(shopId,leafId,brandName){
    const result=await this.request('/api/goods/goods/goGoodsDouyin/queryBrandList',{query:{shopId,leafCategoryId:leafId}});
    const brands=Array.isArray(result?.brandList)?result.brandList:[];
    const matches=brands.filter(x=>String(x.brandName||'').trim()===brandName);
    if(matches.length!==1)throw new Error('商品品牌在目标店铺的类目中无法确认');
    const value=matches[0];return {...value,brandId:safeId(value.brandId,'品牌 ID'),brandName, label:brandName,value:String(value.brandId)};
  }
  async forecastOptions(shopId,carrier,title,image){
    const rows=await this.request('/api/goods/goods/goGoodsDouyin/categoryForecastDyWithNameAndMainImageV2',{method:'POST',
      body:{shopId,spuList:[{firstMainImage:image,itemName:title,itemSpuId:carrier.spu}]}});
    return Array.isArray(rows?.[0]?.categoryForecastList)?rows[0].categoryForecastList:[];
  }
  async forecast(shopId,carrier,title,image,category){
    const options=await this.forecastOptions(shopId,carrier,title,image);
    const wanted=category.map(x=>String(x.id));
    const match=options.map(x=>x.forecastCategory).find(chain=>Array.isArray(chain)&&chain.length===wanted.length&&
      chain.every((x,i)=>String(x.categoryId)===wanted[i]));
    if(match)return match.map(x=>({...x,categoryId:String(x.categoryId)}));
    // 与原有上架工具一致：预测列表未命中时沿用商品库已核验的类目，
    // 仅使用平台返回的推荐编号，不改成预测的其他类目。
    const recommended=options[0]?.forecastCategory;
    if(!Array.isArray(recommended)||!recommended.length)
      throw Object.assign(new Error('目标店铺未返回类目预测'),{code:'VENDOR_NETWORK',
        requestSummary:{operation:'categoryForecastDyWithNameAndMainImageV2'}});
    const recommendationId=recommended[0]?.categoryRecommendId;
    return category.map((x,index)=>({categoryId:String(x.id),categoryName:String(x.name||''),
      isLeaf:index===category.length-1,categoryRecommendId:recommendationId}));
  }
  async upsert(body){return this.request('/api/goods/goChannelGoodsDouyin/upsertPlatformData',{method:'POST',body,write:true});}
  async submit(body){return this.request('/api/goods/supplier/shelves/singleShelvesDouDian',{method:'POST',body,write:true});}
  async progress(progressId,shopId){return this.request('/api/goods/shelves/itemSpuShelves/queryShelvesProgres',
    {query:{progresId:progressId,shopId}});}
  async batchResult(progressId,shopId){
    const id=safeId(progressId,'上架任务 ID'),shop=safeId(shopId,'店铺 ID');
    const date=value=>[value.getFullYear(),String(value.getMonth()+1).padStart(2,'0'),String(value.getDate()).padStart(2,'0')].join('-');
    const end=new Date(),start=new Date(end.getTime());start.setDate(start.getDate()-6);
    const body={startTime:date(start)+' 00:00:00',endTime:date(end)+' 23:59:59',styleCodeVague:'1',pageNum:1,pageSize:100};
    const [items,initial]=await Promise.all([
      this.request('/api/goods/goods/goShelvesBatch/asyncLoadGoodsAndShopInfo',{method:'POST',body:{shelvesBatchIdList:[id]}}),
      this.request('/api/goods/goods/goShelvesBatch/listV2',{method:'POST',body})
    ]);
    const matches=(Array.isArray(items)?items:[]).filter(x=>String(x?.shelvesBatchId||'')===id);
    if(matches.length!==1)return {state:'unresolved'};
    const item=matches[0],shops=Array.isArray(item.shopList)?item.shopList:[];
    if(item.shelvesMode!=='SINGLE'||Number(item.shelvesQty)!==1||shops.length!==1||String(shops[0]?.shopId||'')!==shop)
      return {state:'unresolved'};
    let page=Array.isArray(initial)?initial:[],row=null;
    for(let n=1;n<=5;n++){
      const found=page.filter(x=>String(x?.id||'')===id);
      if(found.length>1)return {state:'unresolved'};
      if(found.length===1){row=found[0];break;}
      if(page.length<body.pageSize||n===5)break;
      page=await this.request('/api/goods/goods/goShelvesBatch/listV2',{method:'POST',body:{...body,pageNum:n+1}});
      if(!Array.isArray(page))return {state:'unresolved'};
    }
    if(!row || row.deleted===true || Number(row.shelvesGoodsQty)!==1 || Number(row.shelvesShopQty)!==1 || Number(row.shelvesQty)!==1)
      return {state:'unresolved'};
    if(row.shelvesStatus==='fail' && Number(row.failQty)===1 && Number(row.successQty)===0){
      const reason=(Array.isArray(item.failMsgList)?item.failMsgList:[]).map(x=>String(x||'').replace(/<[^>]*>/g,'').trim()).find(Boolean);
      if(reason)return {state:'failed',message:'上架失败：'+reason.slice(0,180)};
    }
    if(row.shelvesStatus==='success' && Number(row.failQty)===0 && Number(row.successQty)===1)
      return {state:'success',result:{verifiedByLog:true}};
    return {state:'unresolved'};
  }
}
