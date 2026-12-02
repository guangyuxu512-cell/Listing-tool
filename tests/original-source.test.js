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

test('原商品尺码表按真实 SKU 编码转换名称，脚长保留原始值',async()=>{
  const complete=structuredClone(snapshot);complete.skus.pop();
  const before=JSON.stringify({source,snapshot:complete});let shopRead=0;
  const result=await resolveSizeTemplate({rule,snapshot:complete,detail:{},category,mode:'ITEM',loadOriginal:async()=>source,
    loadShopTemplates:async()=>{shopRead++;return {};}});
  assert.equal(result.type,'ITEM');assert.equal(result.fromOriginal,true);assert.equal(shopRead,0);
  assert.equal(result.image,'https://images.sursung.com/original-size.jpg');
  assert.deepEqual(result.data.detailList,[{'尺码':'38-39','脚长(cm)':'25.8'},{'尺码':'40-41','脚长(cm)':'26.8'}]);
  assert.equal(JSON.stringify({source,snapshot:complete}),before);
});

test('尺码或类目不能证明对应、原表缺真实尺寸时不猜测',()=>{
  assert.equal(originalSizeChart(source,snapshot,[{id:'99'}],rule).chart,null);
  assert.match(originalSizeChart(source,snapshot,category,rule).reason,/1 个 SKU 未能对应/);
  const complete=structuredClone(snapshot);complete.skus.pop();
  const missing=structuredClone(source);delete missing.original.sizeTemplateData.detailList[1]['脚长(cm)'];
  assert.match(originalSizeChart(missing,complete,category,rule).reason,/缺少必填尺寸/);
  const conflict=structuredClone(source);conflict.original.skuSpecs[1].spec='XS码建议38-39脚';
  assert.match(originalSizeChart(conflict,complete,category,rule).reason,/同一原货源尺码/);
  const absent=structuredClone(complete);absent.skus[1].merchantCode='unknown';
  assert.match(originalSizeChart(source,absent,category,rule).reason,/未能对应原货源/);
});

test('原货源三包仅适用于全部 SKU 可对应的商品，并逐店验证期限',async()=>{
  assert.deepEqual(originalAfterSale(source,snapshot,category),{service:null,unmatched:1});
  const complete=structuredClone(snapshot);complete.skus.pop();
  const vendor={shelvesConfigs:async()=>[{shopType:'TouTiaoFXG',configTemplateList:[
    {id:'cfg',templateType:'shelves',content:{sizeTemplateType:'ITEM'}}]}],afterSaleTemplate:async()=>({afterSaleService:null})};
  const loadOriginal=async()=>source,cache=new BatchCache();
  const blocked=await resolveAfterSale({vendor,cache,rule,category,snapshot,loadOriginal});
  assert.match(blocked.issues[0].message,/1 个 SKU 未能对应原货源/);
  const accepted=await resolveAfterSale({vendor,cache,rule,category,snapshot:complete,loadOriginal});
  assert.deepEqual(accepted.value.three_guarantees,{service_type:'1',duration:'90'});
  assert.deepEqual(accepted.issues,[]);
  const other=structuredClone(rule);other.afterSaleService.threeGuaranteesRule.options[0].optionList=[{value:'365'}];
  assert.match((await resolveAfterSale({vendor,cache,rule:other,category,snapshot:complete,loadOriginal})).issues[0].message,/不符合/);
});

test('50 店并发只复用本账号配置，分别校验原货源三包与商品尺码',async()=>{
  const complete=structuredClone(snapshot);complete.skus.pop();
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
      resolveAfterSale({vendor,cache,rule:current,category,snapshot:complete,loadOriginal}),
      resolveSizeTemplate({rule:current,snapshot:complete,detail:{},mode:'ITEM',category,loadOriginal,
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
  await assert.rejects(resolveSizeTemplate({rule,snapshot,detail:{},category,mode:'ITEM',loadOriginal:async()=>source,
    loadShopTemplates:async()=>{throw limited;}}),error=>error===limited);
});
