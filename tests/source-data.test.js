import test from 'node:test';
import assert from 'node:assert/strict';
import {platformAttributes,platformCategoryIds,mergePlatformAttributes,sourcePlatformData} from '../src/source-data.js';

test('读取聚水潭实际保存的品牌和类目属性',()=>{
  const source={brandName:'无品牌',categoryData:['1','2'],newProductFormat:{
    10:{property_id:'10',property_name:'功能',type:'multi_select',value:['2'],options:[{value:'2',name:'保暖'}]},
    11:{property_id:'11',property_name:'材质',type:'multi_value_measure',value:[{material:'棉',unitValue:'100',unit:{label:'%'}}]},
    12:{property_id:'12',property_name:'产品名称',type:'text',value:'收纳盒'},
    13:{property_id:'13',property_name:'风格',type:'select',value:{value:'3',label:'简约'}}}};
  assert.deepEqual(platformCategoryIds(source),['1','2']);
  assert.deepEqual(platformAttributes(source).map(x=>[x.name,x.values]),[
    ['功能',['保暖']],['材质',['棉100%']],['产品名称',['收纳盒']],['风格',['简约']],['品牌',['无品牌']]]);
});

test('商品库已有属性优先，缺失的才从原商品补充',()=>{
  const merged=mergePlatformAttributes({sourceAttributes:[{id:'1',name:'颜色',values:['蓝色']},{id:'0',name:'品牌',values:[]}]},[
    {id:'1',name:'颜色',values:['红色']},{id:'0',name:'品牌',values:['无品牌']},{id:'2',name:'材质',values:['棉']}]);
  assert.deepEqual(merged.targetAttributes.map(x=>x.values),[['蓝色'],['无品牌'],['棉']]);
});

test('目标属性不完整时补充商品库已有来源属性，目标值仍优先且不写回原数据',()=>{
  const detail={targetAttributes:[{id:'1',name:'颜色',values:['蓝色']},{id:'2',name:'材质',values:[]}],
    sourceAttributes:[{id:'1',name:'颜色',values:['红色']},{id:'2',name:'材质',valueItems:[{name:'棉'}]},
      {id:'3',name:'成分含量',values:['棉100%']}]};
  const before=JSON.stringify(detail),merged=mergePlatformAttributes(detail,[]);
  assert.equal(merged.targetAttributes.find(x=>x.id==='1').values[0],'蓝色');
  assert.equal(merged.targetAttributes.find(x=>x.id==='2').valueItems[0].name,'棉');
  assert.equal(merged.targetAttributes.find(x=>x.id==='3').values[0],'棉100%');
  assert.equal(JSON.stringify(detail),before);
});

test('只从当前账号找到的原商品读取，并在多店时复用结果',async()=>{
  let calls=0;const vendor={findSource:async()=>{calls++;return {spu:'s',co:'c'};},
    supplier:async()=>({brandName:'无品牌',categoryData:['1']}),platform:async()=>null};
  const cache=new Map(),a=await sourcePlatformData(vendor,'资料编码',cache),b=await sourcePlatformData(vendor,'资料编码',cache);
  assert.equal(calls,1);assert.deepEqual(a.categoryIds,['1']);assert.equal(a.attributes[0].values[0],'无品牌');assert.deepEqual(a,b);
});

test('同一承载资料已被改写时，只读取原货源而不混入另一件商品的属性和类目',async()=>{
  let platformCalls=0;
  const vendor={findSource:async()=>({spu:'s',co:'c'}),
    supplier:async()=>({categoryData:['11'],newProductFormat:{1:{property_id:'1',property_name:'材质',type:'text',value:'原商品材质'}}}),
    detail:async()=>({brandName:'原商品品牌'}),
    platform:async()=>{platformCalls++;return {categoryData:['99'],brandName:'其他商品品牌',
      newProductFormat:{1:{property_id:'1',property_name:'材质',type:'text',value:'其他商品材质'}}};}};
  const result=await sourcePlatformData(vendor,'原资料编码');
  assert.equal(platformCalls,0);assert.deepEqual(result.categoryIds,['11']);
  assert.deepEqual(result.attributes,[{id:'1',name:'材质',values:['原商品材质']},
    {id:'0',name:'品牌',values:['原商品品牌']}]);
});

test('尺码与售后只取原货源，SKU 编码对应原商品详情',async()=>{
  let platformCalls=0;
  const chart={specList:[{labelName:'尺码',headColumn:true}],detailList:[{'尺码':'S'}]};
  const vendor={findSource:async()=>({spu:'s',co:'c'}),
    supplier:async()=>({categoryData:['11'],sizeTemplateData:chart,sizeTemplateImage:'https://images.sursung.com/original.jpg',
      afterSaleService:{three_guarantees:{service_type:'1',duration:'90'}}}),
    detail:async()=>({itemSkuList:[{itemCode:'source-code',spec:'S'}]}),
    platform:async()=>{platformCalls++;return {sizeTemplateData:{otherProduct:true}};}};
  const result=await sourcePlatformData(vendor,'原资料编码');
  assert.equal(platformCalls,0);assert.deepEqual(result.original.categoryIds,['11']);
  assert.deepEqual(result.original.sizeTemplateData,chart);
  assert.equal(result.original.sizeTemplateImage,'https://images.sursung.com/original.jpg');
  assert.deepEqual(result.original.skuSpecs,[{code:'source-code',spec:'S'}]);
  assert.equal(result.original.afterSaleService.three_guarantees.duration,'90');
});

test('原商品详情有品牌但平台资料缺失时，使用详情中的真实品牌',async()=>{
  const vendor={findSource:async()=>({spu:'s',co:'c'}),supplier:async()=>({categoryData:['1']}),
    platform:async()=>null,detail:async()=>({brandName:'无品牌',categoryId:'另一个平台的类目'})};
  const source=await sourcePlatformData(vendor,'资料编码');
  assert.deepEqual(source.categoryIds,['1']);
  assert.deepEqual(source.attributes,[{id:'0',name:'品牌',values:['无品牌']}]);
  vendor.detail=async()=>({brandName:null});
  assert.deepEqual((await sourcePlatformData(vendor,'资料编码')).attributes,[]);
});

test('商品详情要求安全验证时停止预检，不忽略错误继续请求',async()=>{
  const risk=Object.assign(new Error('需要安全验证'),{code:'10209998'});
  let otherRequests=0;
  const vendor={findSource:async()=>({spu:'s',co:'c'}),supplier:async()=>{otherRequests++;return {};},
    platform:async()=>{otherRequests++;return null;},detail:async()=>{throw risk;}};
  await assert.rejects(sourcePlatformData(vendor,'资料编码'),error=>error===risk);
  assert.equal(otherRequests,0);
});

test('原货源读取遇到限频时停止预检，不吞掉错误',async()=>{
  const limited=Object.assign(new Error('操作过于频繁'),{code:'VENDOR_PAUSE'});
  let otherRequests=0;
  const vendor={findSource:async()=>({spu:'s',co:'c'}),detail:async()=>{throw limited;},
    supplier:async()=>{otherRequests++;return {};},platform:async()=>{otherRequests++;return {};}};
  await assert.rejects(sourcePlatformData(vendor,'资料编码'),error=>error===limited);
  assert.equal(otherRequests,0);
});
