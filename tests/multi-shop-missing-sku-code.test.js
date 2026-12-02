import test from 'node:test';
import assert from 'node:assert/strict';
import {BatchCache} from '../src/batch-cache.js';
import {resolveAfterSale} from '../src/listing-settings.js';
import {resolveSizeTemplate} from '../src/size-template.js';

test('50 店并发处理 69 个 SKU 时，缺编码不阻挡且商品尺码和售后不串',async()=>{
  const category=[{id:'10',name:'鞋'}],sizes=['38-39','40-41','42-43','44-45'];
  const sourceSizes=sizes.map((size,i)=>`原尺码${i}建议${size}脚`);
  const colors=Array.from({length:18},(_,i)=>({id:`c${i}`,name:`款式${i}`}));
  const snapshot={specGroups:[{name:'颜色',values:colors},
    {name:'尺码',values:sizes.map((name,i)=>({id:`s${i}`,name}))}],skus:[]};
  const skuSpecs=[];
  for(let c=0;c<17;c++)for(let s=0;s<4;s++){
    const code=`sku-${c}-${s}`;
    snapshot.skus.push({specIds:[`c${c}`,`s${s}`],merchantCode:code,price:'10',stock:99,enabled:true});
    skuSpecs.push({code,spec:sourceSizes[s]});
  }
  snapshot.skus.push({specIds:['c17','s0'],merchantCode:'',price:'10',stock:99,enabled:true});
  const product=number=>({original:{categoryIds:['10'],skuSpecs:structuredClone(skuSpecs),
    afterSaleService:{three_guarantees:{service_type:'1',duration:number?'365':'90'}},
    sizeTemplateImage:`https://example.test/product-${number}.jpg`,
    sizeTemplateData:{specList:[{headColumn:true,labelName:'尺码'},{labelName:'脚长',required:true}],
      detailList:sourceSizes.map((name,i)=>({'尺码':name,'脚长':String(25+i+number*10)}))}}});
  const products=[product(0),product(1)],before=JSON.stringify({snapshot,products});
  const vendor={shelvesConfigs:async()=>[{shopType:'TouTiaoFXG',configTemplateList:[
    {id:'cfg',templateType:'shelves',content:{sizeTemplateType:'ITEM'}}]}],
    afterSaleTemplate:async()=>({afterSaleService:null})};
  const rule={componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,
    sizeDimensions:{requiredDimension:['脚长']}},afterSaleService:{threeGuaranteesRule:{support:true,required:true,
      options:[{value:'1',optionList:[{value:'90'},{value:'365'}]}]}}};
  const cache=new BatchCache();
  const results=await Promise.all(Array.from({length:50},async(_,shop)=>{
    const number=shop%2,loadOriginal=async()=>products[number];
    const [afterSale,size]=await Promise.all([
      resolveAfterSale({vendor,cache,rule,category,snapshot,loadOriginal}),
      resolveSizeTemplate({rule,snapshot,detail:{},mode:'ITEM',category,loadOriginal,
        loadShopTemplates:async()=>{throw new Error('不应读取其他尺码表');}})]);
    return {number,afterSale,size};
  }));
  for(const {number,afterSale,size} of results){
    assert.deepEqual(afterSale.issues,[]);
    assert.equal(afterSale.value.three_guarantees.duration,number?'365':'90');
    assert.equal(size.image,`https://example.test/product-${number}.jpg`);
    assert.deepEqual(size.data.detailList.map(row=>row['脚长']),sizes.map((_,i)=>String(25+i+number*10)));
  }
  assert.equal(JSON.stringify({snapshot,products}),before);
});
