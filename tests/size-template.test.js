import test from 'node:test';
import assert from 'node:assert/strict';
import {chooseSizeTemplate,applySizeTemplate} from '../src/size-template.js';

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

test('提交使用选中店铺模板，清除从旧商品带来的尺码表',()=>{
  const payload={shopShelvesParams:[{itemParam:[{sizeInfoTemplateId:'old',sizeTemplateType:'OLD',sizeTemplateData:{old:1}}]}],
    upsertDouYinData:{sizeTemplateData:{old:1},skuInfo:{goodsSku:[{label:'颜色'}]}}};
  applySizeTemplate(payload,{id:'new'});
  assert.deepEqual(payload.shopShelvesParams[0].itemParam[0],{sizeInfoTemplateId:'new',sizeTemplateType:'SHOP',
    sizeTemplateData:{detailList:[],specList:[]}});
  assert.deepEqual(payload.upsertDouYinData.sizeTemplateData,{});
  assert.equal(payload.upsertDouYinData.skuInfo.goodsSku[0].label,'颜色');
  applySizeTemplate(payload,null);
  assert.deepEqual(payload.shopShelvesParams[0].itemParam[0],{});
});
