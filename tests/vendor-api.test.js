import test from 'node:test';
import assert from 'node:assert/strict';
import {VendorApi} from '../src/vendor-api.js';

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
