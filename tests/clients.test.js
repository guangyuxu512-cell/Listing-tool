import test from 'node:test';
import assert from 'node:assert/strict';
import {CloudClient} from '../src/cloud.js';
import {listShops,listFreight} from '../src/shops.js';

test('运费错误只提示平台明确的原因，不回显原文或把无权限当成过期',async()=>{
  const auth={token:'fixture',gwfp:'test'};
  for(const [message,expected] of [['店铺授权已过期',/店铺授权失效/],['缺少权限，无权限访问',/缺少授权或权限/],
    ['服务已到期',/服务到期/],['请求被拒绝',/获取运费模板失败/]]){
    await assert.rejects(listFreight(auth,'123',async()=>Response.json({success:false,code:9088,
      message:message+' private-payload'})),error=>{
      assert.match(error.message,expected);assert.match(error.message,/9088/);
      assert.doesNotMatch(error.message+JSON.stringify(error),/private-payload/);return true;
    });
  }
});

const response = (value,status=200) => ({ok:status>=200&&status<300,status,json:async()=>value});

test('只显示已授权的抖音店铺并去重',async()=>{
  let request;
  const shops=await listShops({token:'mock-token',gwfp:'mock-fingerprint'},async(url,options)=>{
    request={url,options};return response({success:true,data:[
      {shopId:'11',shopName:'甲店',shopType:'TouTiaoFXG',enabled:true},
      {shopId:'12',shopName:'乙店',shopType:'TouTiaoFXG',enabled:false},
      {shopId:'13',shopName:'淘宝店',shopType:'Taobao',enabled:true},
      {shopId:'11',shopName:'重复',shopType:'TouTiaoFXG',enabled:true}]});
  });
  assert.deepEqual(shops,[{id:'11',name:'甲店',enabled:true},{id:'12',name:'乙店',enabled:false}]);
  assert.match(request.url,/^https:\/\/gyl\.scm121\.com\//);
  assert.equal(request.options.redirect,'error');
});

test('商品库按分组分页并保留来源、价格和规格数量',async()=>{
  let address;
  const client=new CloudClient('https://example.test','token',async(url,options)=>{
    address=url;assert.equal(options.headers.Authorization,'Bearer token');
    return response({total:51,items:[{product_id:'manual:123456789',title:'示例',source_platform:'jushuitan',
      source_product_id:'中文-A01',current_price_min:'5.30',current_price_max:'10.62',sku_count:3}]});
  });
  const groupId='12345678-1234-1234-1234-123456789012';
  const page=await client.products({groupId,offset:50,query:'示例'});
  const url=new URL(address);assert.equal(url.searchParams.get('groupId'),groupId);
  assert.equal(url.searchParams.get('offset'),'50');assert.equal(url.searchParams.get('q'),'示例');
  assert.deepEqual(page.items[0],{id:'manual:123456789',title:'示例',sourcePlatform:'jushuitan',sourceId:'中文-A01',
    image:'',priceMin:'5.30',priceMax:'10.62',skuCount:3});
  assert.equal(page.total,51);
});

test('失效令牌和非法地址返回安全错误',async()=>{
  assert.throws(()=>new CloudClient('http://example.test','x'),/HTTPS/);
  const cloud=new CloudClient('https://example.test','private-token',async()=>response({},403));
  await assert.rejects(cloud.groups(),/权限不足/);
  await assert.rejects(listShops({token:'x',gwfp:'y'},async()=>response({},401)),/登录已失效/);
  await assert.rejects(listShops({token:'x',gwfp:'y'},async()=>response({success:false,code:'1006'})),/登录已失效/);
});

test('运费模板与所选店铺绑定',async()=>{
  let url;
  const result=await listFreight({token:'x',gwfp:'y'},'123',async address=>{
    url=new URL(address);return response({success:true,data:{defaultExpressId:'9',expressTemplateDetailVOS:[
      {id:'9',templateName:'默认模板',calculateType:2}]}});
  });
  assert.equal(url.searchParams.get('shopId'),'123');
  assert.deepEqual(result,{defaultId:'9',items:[{id:'9',name:'默认模板',calculateType:2}]});
});
