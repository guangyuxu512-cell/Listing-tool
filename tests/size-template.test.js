import test from 'node:test';
import assert from 'node:assert/strict';
import {chooseSizeTemplate,resolveSizeTemplate,applySizeTemplate} from '../src/size-template.js';
import {validatePayload} from '../src/listing-payload.js';

const rule={componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,supportTemplateSubType:'shoes'}};
const snapshot={specGroups:[{name:'颜色',values:[{name:'白色'}]},
  {name:'尺码',values:[{name:'S'},{name:'M'}]}]};
const template=(id,subtype='shoes',sizes=['S','M'])=>({templateId:id,templateName:'模板 '+id,templateSubType:subtype,
  templateFormData:{specList:[{headColumn:true,labelName:'尺码'}],detailList:sizes.map(size=>({'尺码':size}))}});

test('只使用已存在、类型和全部商品尺码相符的店铺模板',()=>{
  const response={sizeTemplateList:[template('wrong','clothing'),template('right')],defaultComponentTemplateId:'right'};
  assert.deepEqual(chooseSizeTemplate(rule,response,snapshot),{id:'right',name:'模板 right'});
  assert.equal(chooseSizeTemplate({componentTemplateRule:{sizeTemplateIsShow:false}},response,snapshot),null);
  assert.throws(()=>chooseSizeTemplate(rule,{sizeTemplateList:[]},snapshot),/店铺未设置尺码模板/);
  assert.throws(()=>chooseSizeTemplate(rule,{sizeTemplateList:[template('partial','shoes',['S'])]},snapshot),/没有与商品尺码完整对应/);
  assert.throws(()=>chooseSizeTemplate(rule,{sizeTemplateList:[template('a'),template('b')]},snapshot),/多个尺码模板/);
});

test('提交使用选中店铺模板，清除从旧商品带来的尺码表和尺码图',()=>{
  const payload={product:{sizeTemplateImage:'https://example.test/other.jpg'},sizeTemplateImage:'https://example.test/other.jpg',
    shopShelvesParams:[{itemParam:[{sizeInfoTemplateId:'old',sizeTemplateType:'OLD',sizeTemplateData:{old:1}}]}],
    upsertDouYinData:{sizeTemplateData:{old:1},sizeTemplateImage:'https://example.test/other.jpg',skuInfo:{goodsSku:[{label:'颜色'}]}}};
  applySizeTemplate(payload,{id:'new'});
  assert.deepEqual(payload.shopShelvesParams[0].itemParam[0],{sizeInfoTemplateId:'new',sizeTemplateType:'SHOP',
    sizeTemplateData:{detailList:[],specList:[]}});
  assert.deepEqual(payload.upsertDouYinData.sizeTemplateData,{});
  assert.equal(payload.upsertDouYinData.sizeTemplateImage,'');
  assert.equal(payload.product.sizeTemplateImage,'');assert.equal(payload.sizeTemplateImage,'');
  assert.equal(payload.upsertDouYinData.skuInfo.goodsSku[0].label,'颜色');
  applySizeTemplate(payload,null);
  assert.deepEqual(payload.shopShelvesParams[0].itemParam[0],{});
  applySizeTemplate(payload,{type:'ITEM',data:{},image:'javascript:alert(1)'});
  assert.equal(payload.upsertDouYinData.sizeTemplateImage,'');
});

test('商品尺码表只使用当前商品的真实尺码数据，不读取其他商品模板',async()=>{
  const chart={specList:[{headColumn:true,labelName:'尺码'},{labelName:'胸围'}],
    detailList:[{'尺码':'S','胸围':'90'},{'尺码':'M','胸围':'94'}]};
  const detail={sizeTemplateData:chart};let reads=0;
  const chosen=await resolveSizeTemplate({rule,snapshot,detail,mode:'ITEM',loadShopTemplates:async()=>{reads++;return {};}});
  assert.equal(chosen.type,'ITEM');assert.equal(reads,0);
  const payload={shopShelvesParams:[{itemParam:[{sizeInfoTemplateId:'other-product'}]}],upsertDouYinData:{}};
  applySizeTemplate(payload,chosen);
  assert.equal(payload.shopShelvesParams[0].itemParam[0].sizeInfoTemplateId,undefined);
  assert.deepEqual(payload.upsertDouYinData.sizeTemplateData,chart);
  assert.notEqual(payload.upsertDouYinData.sizeTemplateData,chart);
  await assert.rejects(resolveSizeTemplate({rule,snapshot,detail:{sizeTemplateData:{...chart,detailList:chart.detailList.slice(0,1)}},
    mode:'ITEM',loadShopTemplates:async()=>({})}),/与实际 SKU 尺码不匹配/);
});

test('商品没有尺码表时只回退到目标店完整匹配的店铺模板',async()=>{
  const chosen=await resolveSizeTemplate({rule,snapshot,detail:{},mode:'ITEM',
    loadShopTemplates:async()=>({sizeTemplateList:[template('this-shop')]})});
  assert.deepEqual(chosen,{id:'this-shop',name:'模板 this-shop',type:'SHOP',fallbackFromItem:true});
  await assert.rejects(resolveSizeTemplate({rule,snapshot,detail:{},mode:'ITEM',
    loadShopTemplates:async()=>({sizeTemplateList:[template('wrong','shoes',['S'])]})}),/没有与商品尺码完整对应/);
});

test('提交检查拒绝不同商品遗留的尺码图',()=>{
  const payload={saleType:1,product:{sizeTemplateImage:'https://example.test/other.jpg'},
    upsertDouYinData:{saleType:1,sizeTemplateImage:'https://example.test/current.jpg'}};
  assert.throws(()=>validatePayload(payload,{saleType:1,sizeTemplate:{type:'ITEM',image:'https://example.test/current.jpg'}}),
    /尺码图与本次资料不一致/);
});
