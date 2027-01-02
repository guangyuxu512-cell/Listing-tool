import test from 'node:test';
import assert from 'node:assert/strict';
import {VendorApi} from '../src/vendor-api.js';

test('仅预检时禁止转存和写入，提交任务按原路径执行',async()=>{
  const requests=[];
  for(const readOnly of [true,false]){
    const api=new VendorApi({token:'synthetic',gwfp:'test'},async url=>{
      requests.push(new URL(url).pathname.split('/').at(-1));
      return Response.json({success:true,data:{}});
    },undefined,{readOnly});
    for(const operation of ['copyImages','resizeImages','upsert','submit']){
      const result=api[operation]([]);
      if(readOnly)await assert.rejects(result,{beforeRequest:true});
      else await result;
    }
    assert.deepEqual(requests,readOnly?[]:['imageToOss','imageResize','upsertPlatformData','singleShelvesDouDian']);
  }
});

test('资料池可读取至第 250 页，拒绝越界页码',async()=>{
  let body;
  const api=new VendorApi({token:'test',gwfp:'test'},async(_url,options)=>{
    body=JSON.parse(options.body);return {ok:true,json:async()=>({success:true,data:[]})};
  });
  assert.deepEqual(await api.listSources(250),[]);
  assert.equal(body.pageNum,250);assert.equal(body.pageSize,20);
  await assert.rejects(api.listSources(251),/页码无效/);
});

test('读取抖音铺货模板和按类目匹配售后配置，不提交商品',async()=>{
  const requests=[];const api=new VendorApi({token:'test',gwfp:'test'},async(url,options)=>{
    requests.push({path:new URL(url).pathname,method:options.method,body:options.body&&JSON.parse(options.body)});
    return {ok:true,json:async()=>({success:true,data:[]})};
  });
  await api.shelvesConfigs();await api.afterSaleTemplate(['100','200'],'config-id');
  assert.deepEqual(requests.map(x=>x.method),['GET','POST']);
  assert.deepEqual(requests[1].body,{categoryData:['100','200'],contentType:'AFTER_SALE',shelvesTemplateId:'config-id'});
  await assert.rejects(api.afterSaleTemplate(['bad'],'config-id'),/类目无效/);
});

test('预测未命中时沿用商品库的类目，不强制改成别的类目',async()=>{
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>({ok:true,json:async()=>({success:true,data:[
    {categoryForecastList:[{forecastCategory:[{categoryId:'99',categoryRecommendId:'rec'}]}]}]})}));
  const result=await api.forecast('1',{spu:'spu'},'商品','https://example.test/1.jpg',
    [{id:'11',name:'一级'},{id:'22',name:'二级'}]);
  assert.deepEqual(result.map(x=>x.categoryId),['11','22']);
  assert.equal(result[0].categoryRecommendId,'rec');assert.equal(result[1].isLeaf,true);
});

test('平台返回包含链接的失败原因时显示清晰文本',async()=>{
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>({ok:true,json:async()=>({success:false,code:'1',
    message:'店铺没有该类目权限，请到<a href="https://example.test">抖店资质中心</a>确认'})}));
  await assert.rejects(api.store({spu:'s',co:'c'},'1'),error=>{
    assert.match(error.message,/抖店资质中心/);assert.doesNotMatch(error.message,/<|href/);return true;
  });
});

test('平台明确提示频繁时暂停，不继续把商品逐件记为失败',async()=>{
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>({ok:true,status:200,json:async()=>({
    success:false,code:'test',message:'检测到您的操作过于频繁，请降低操作频率,稍后重试'})}));
  await assert.rejects(api.findSource('A-1'),error=>error.code==='VENDOR_PAUSE'&&/频繁/.test(error.message));
});

test('后台详情页仍失败时保留异常编号并暂停，不把编号当成原因',async()=>{
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>({ok:true,status:200,json:async()=>({
    success:false,code:'1020200',message:'6d1518cd7636ee76a865d4ccb30458b9'})}));
  await assert.rejects(api.detail({spu:'a',co:'1'}),error=>error.code==='VENDOR_PAUSE'&&
    error.vendorCode==='1020200'&&/详情读取失败/.test(error.message)&&!/6d1518/.test(error.message));
});

test('写入时收到 HTTP 429 暂停并保留结果待确认',async()=>{
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>({ok:false,status:429}));
  await assert.rejects(api.submit({}),error=>error.code==='VENDOR_PAUSE'&&error.uncertain===true);
});

test('写入过程中取消时保留待确认，只有确定尚未发送才能重试',async()=>{
  const controller=new AbortController();
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>{
    controller.abort();throw Object.assign(new Error('已取消'),{code:'STOPPED'});
  });
  await assert.rejects(api.request('/api/goods/supplier/shelves/singleShelvesDouDian',
    {method:'POST',body:{},write:true,signal:controller.signal}),
    error=>error.code==='STOPPED'&&error.uncertain===true);
  const before=new VendorApi({token:'test',gwfp:'test'},async()=>{
    throw Object.assign(new Error('等待发送时已停止'),{code:'STOPPED',beforeRequest:true});
  });
  await assert.rejects(before.submit({}),error=>error.beforeRequest===true&&!error.uncertain);
});

test('平台没有错误文字时也记录错误编号',async()=>{
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>({ok:true,status:200,
    json:async()=>({success:false,code:'110102163'})}));
  await assert.rejects(api.detail({spu:'a',co:'1'}),error=>/110102163/.test(error.message));
});

test('只读网络故障可恢复，写入故障仍标记待确认',async()=>{
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>{throw new Error('socket failed');});
  await assert.rejects(api.detail({spu:'a',co:'1'}),error=>error.code==='VENDOR_NETWORK'&&!error.uncertain);
  await assert.rejects(api.submit({}),error=>error.uncertain===true&&!error.beforeRequest);
});

test('进度卡住时用同任务、同店铺且单商品的铺货日志确认结果',async()=>{
  let row={id:'task',shelvesGoodsQty:1,shelvesShopQty:1,shelvesQty:1,shelvesStatus:'fail',failQty:1,successQty:0};
  let item={shelvesBatchId:'task',shelvesMode:'SINGLE',shelvesQty:1,shopList:[{shopId:'123'}],
    failMsgList:['请选择店铺尺码模板']};
  const api=new VendorApi({token:'test',gwfp:'test'},async url=>({ok:true,json:async()=>({success:true,
    data:url.includes('asyncLoadGoodsAndShopInfo')?[item]:[row]})}));
  assert.deepEqual(await api.batchResult('task','123'),{state:'failed',message:'上架失败：请选择店铺尺码模板'});
  row={...row,shelvesStatus:'success',failQty:0,successQty:1};item={...item,failMsgList:[]};
  assert.deepEqual(await api.batchResult('task','123'),{state:'success',result:{verifiedByLog:true}});
  assert.deepEqual(await api.batchResult('task','999'),{state:'unresolved'});
  row={...row,shelvesGoodsQty:2};
  assert.deepEqual(await api.batchResult('task','123'),{state:'unresolved'});
});

test('按店铺和完整类目分页查聚水潭品牌，保留长编号，只返回已授权项',async()=>{
  const list=Array.from({length:100},(_,i)=>({brandId:String(i+1),brandName:'同名',haveAuthorized:i===1}));
  const last={brandId:'962005581234567890',brandName:'同名',haveAuthorized:true};
  let page=0;
  const api=new VendorApi({token:'test',gwfp:'test'},async (path,options)=>{
    assert.equal(options.method,'POST');
    assert.equal(new URL(path).pathname,'/api/goods/goods/goGoodsDouyin/queryBrandListV2');
    assert.deepEqual(JSON.parse(options.body),{shopId:'11',categoryData:['1','22'],leafCategoryId:'22',
      vagueSearch:'',pageNum:++page,pageSize:100,sort:'UPDATE_TIMESTAMP DESC'});
    return Response.json({success:true,data:{authRequired:true,brandList:page===1?list:[last,list[1]]}});
  },undefined,{readOnly:true});
  const brands=await api.authorizedBrands('11',['1','22']);
  assert.deepEqual(brands.map(b=>b.brandId),['2',last.brandId]);
  assert.deepEqual(brands[1],{...last,label:last.brandName,value:last.brandId});
  assert.equal(page,2);
  await assert.rejects(api.authorizedBrands('11',[]),/选择店铺类目/);
});
test('品牌接口未返回列表或重复返回同一整页时，不能当成授权有效',async()=>{
  let data={};
  const api=new VendorApi({token:'test',gwfp:'test'},async()=>Response.json({success:true,data}),undefined,{readOnly:true});
  await assert.rejects(api.authorizedBrands('11',['22']),/读取失败/);
  data={brandList:Array(100).fill({brandId:'1',brandName:'同名',haveAuthorized:true})};
  await assert.rejects(api.authorizedBrands('11',['22']),/分页重复/);
});
