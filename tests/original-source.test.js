import test from 'node:test';
import assert from 'node:assert/strict';
import {originalSizeChart,originalAfterSale} from '../src/original-source.js';
import {resolveSizeTemplate} from '../src/size-template.js';
import {resolveAfterSale} from '../src/listing-settings.js';
import {BatchCache} from '../src/batch-cache.js';

const category=[{id:'10',name:'鞋靴'},{id:'20',name:'男鞋'}];
const snapshot={specGroups:[{name:'颜色',values:[{id:'c',name:'黑色'},{id:'extra',name:'薄款'}]},
  {name:'鞋码大小',values:[{id:'a',name:'38-39'},{id:'b',name:'40-41'}]}],skus:[
    {specIds:['c','a'],merchantCode:'sku-a',enabled:true},
    {specIds:['c','b'],merchantCode:'sku-b',enabled:true},
    {specIds:['extra','a'],merchantCode:'',enabled:true}]};
const source={original:{categoryIds:['10','20'],skuSpecs:[{code:'sku-a',spec:'XS码建议38-39脚'},
  {code:'sku-b',spec:'S码建议40-41脚'}],afterSaleService:{three_guarantees:{service_type:'1',duration:'90'}},
  sizeTemplateImage:'https://images.sursung.com/original-size.jpg',
  sizeTemplateData:{specList:[{labelName:'尺码',dataLabelName:'尺码',headColumn:true,required:true},
    {labelName:'脚长(cm)',dataLabelName:'脚长(cm)',checked:true,required:true}],detailList:[
      {'尺码':'XS码建议38-39脚','脚长(cm)':'25.8'},{'尺码':'S码建议40-41脚','脚长(cm)':'26.8'}]}}};
const rule={componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,supportTemplateSubType:'shoes',
  sizeDimensions:{requiredDimension:['脚长(cm)']}},afterSaleService:{threeGuaranteesRule:{support:true,required:true,
    options:[{value:'1',optionList:[{value:'90'}]}]}}};

test('同一尺码下部分 SKU 无编码时仍使用原商品的真实尺寸',async()=>{
  const before=JSON.stringify({source,snapshot});let shopRead=0;
  const result=await resolveSizeTemplate({rule,snapshot,detail:{},category,mode:'ITEM',loadOriginal:async()=>source,
    loadShopTemplates:async()=>{shopRead++;return {};}});
  assert.equal(result.type,'ITEM');assert.equal(result.fromOriginal,true);assert.equal(shopRead,0);
  assert.equal(result.image,'https://images.sursung.com/original-size.jpg');
  assert.deepEqual(result.data.detailList,[{'尺码':'38-39','脚长(cm)':'25.8'},{'尺码':'40-41','脚长(cm)':'26.8'}]);
  assert.equal(JSON.stringify({source,snapshot}),before);
});

test('没有 SKU 编码时按原商品尺码表中的明确尺码匹配',()=>{
  const noCodes=structuredClone(snapshot);
  for(const sku of noCodes.skus)sku.merchantCode='';
  assert.deepEqual(originalSizeChart(source,noCodes,category,rule).chart.detailList,
    [{'尺码':'38-39','脚长(cm)':'25.8'},{'尺码':'40-41','脚长(cm)':'26.8'}]);
  const exact=structuredClone(source);
  exact.original.skuSpecs=[];
  exact.original.sizeTemplateData.detailList=[{'尺码':'38-39','脚长(cm)':'25.8'},
    {'尺码':'40-41','脚长(cm)':'26.8'}];
  assert.deepEqual(originalSizeChart(exact,noCodes,category,rule).chart.detailList,
    [{'尺码':'38-39','脚长(cm)':'25.8'},{'尺码':'40-41','脚长(cm)':'26.8'}]);
});

test('尺码或类目不能证明对应、原表缺真实尺寸时不猜测',()=>{
  assert.equal(originalSizeChart(source,snapshot,[{id:'99'}],rule).chart,null);
  const complete=structuredClone(snapshot);complete.skus.pop();
  const missing=structuredClone(source);delete missing.original.sizeTemplateData.detailList[1]['脚长(cm)'];
  assert.match(originalSizeChart(missing,complete,category,rule).reason,/缺少必填尺寸/);
  const conflict=structuredClone(source);conflict.original.skuSpecs[1].spec='XS码建议38-39脚';
  assert.match(originalSizeChart(conflict,complete,category,rule).reason,/同一原货源尺码/);
  const missingSize=structuredClone(complete);missingSize.specGroups[1].values[1].name='42-43';
  missingSize.skus[1].merchantCode='';
  assert.match(originalSizeChart(source,missingSize,category,rule).reason,/尺码无法唯一对应/);
  const ambiguous=structuredClone(source);ambiguous.original.skuSpecs=[];
  ambiguous.original.sizeTemplateData.detailList.push({'尺码':'另一种38-39脚','脚长(cm)':'26'});
  const noCodes=structuredClone(snapshot);for(const sku of noCodes.skus)sku.merchantCode='';
  assert.match(originalSizeChart(ambiguous,noCodes,category,rule).reason,/尺码无法唯一对应/);
  ambiguous.original.sizeTemplateData.detailList[0]['尺码']='建议138-39脚';
  ambiguous.original.sizeTemplateData.detailList[2]['尺码']='建议38-390脚';
  assert.match(originalSizeChart(ambiguous,noCodes,category,rule).reason,/尺码无法唯一对应/);
});

test('同一原商品的三包按商品读取，不要求每个 SKU 有编码，并逐店验证期限',async()=>{
  assert.deepEqual(originalAfterSale(source,category),source.original.afterSaleService);
  assert.equal(originalAfterSale(source,[{id:'99'}]),null);
  const vendor={shelvesConfigs:async()=>[{shopType:'TouTiaoFXG',configTemplateList:[
    {id:'cfg',templateType:'shelves',content:{sizeTemplateType:'ITEM'}}]}],afterSaleTemplate:async()=>({afterSaleService:null})};
  const loadOriginal=async()=>source,cache=new BatchCache();
  const accepted=await resolveAfterSale({vendor,cache,rule,category,snapshot,loadOriginal});
  assert.deepEqual(accepted.value.three_guarantees,{service_type:'1',duration:'90'});
  assert.deepEqual(accepted.issues,[]);
  const other=structuredClone(rule);other.afterSaleService.threeGuaranteesRule.options[0].optionList=[{value:'365'}];
  assert.match((await resolveAfterSale({vendor,cache,rule:other,category,snapshot,loadOriginal})).issues[0].message,/不符合/);
});

test('50 店并发只复用本账号配置，分别校验原货源三包与商品尺码',async()=>{
  let configReads=0,matchReads=0;
  const vendor={shelvesConfigs:async()=>{configReads++;return [{shopType:'TouTiaoFXG',configTemplateList:[
    {id:'cfg',templateType:'shelves',content:{sizeTemplateType:'ITEM'}}]}];},
    afterSaleTemplate:async()=>{matchReads++;return {afterSaleService:null};}};
  const cache=new BatchCache();
  const results=await Promise.all(Array.from({length:50},async(_,i)=>{
    const current=structuredClone(rule);
    current.afterSaleService.threeGuaranteesRule.options[0].optionList=[{value:i%2?'365':'90'}];
    const loadOriginal=async()=>source;
    const [afterSale,size]=await Promise.all([
      resolveAfterSale({vendor,cache,rule:current,category,snapshot,loadOriginal}),
      resolveSizeTemplate({rule:current,snapshot,detail:{},mode:'ITEM',category,loadOriginal,
        loadShopTemplates:async()=>{throw new Error('不应读取店铺尺码表');}})]);
    return {afterSale,size};
  }));
  assert.equal(results.filter(x=>x.afterSale.issues.length===0).length,25);
  assert.equal(results.filter(x=>x.afterSale.issues.length===1).length,25);
  assert.ok(results.every(x=>x.size.data.detailList[0]['脚长(cm)']==='25.8'));
  assert.equal(configReads,1);assert.equal(matchReads,1);
});

test('原表不能用时不吞掉店铺尺码接口的限频或登录异常',async()=>{
  const limited=Object.assign(new Error('限频'),{code:'VENDOR_PAUSE'});
  const mismatch=structuredClone(snapshot);mismatch.specGroups[1].values[1].name='42-43';
  mismatch.skus[1].merchantCode='';
  await assert.rejects(resolveSizeTemplate({rule,snapshot:mismatch,detail:{},category,mode:'ITEM',loadOriginal:async()=>source,
    loadShopTemplates:async()=>{throw limited;}}),error=>error===limited);
});
