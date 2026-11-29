import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareListing} from '../src/listing-preparation.js';
import {BatchCache} from '../src/batch-cache.js';
import {mediaCache} from '../src/product-media.js';
import {openSkuRule,mockSkuPlan} from './fixtures/sku-rule-test-helper.js';

test('跨店复用商品检查时，为目标店匹配自己的尺码模板',async()=>{
  const category=[{id:'11',name:'类目'}],carrier={spu:'123',co:'456'},calls=[];
  const detail={product:{product_id:'manual:12345678',title:'测试商品'},images:[0,1,2].map(index=>({image_type:'main',sort_order:index,
    source_url:`https://images.sursung.com/${index}.jpg`})),sourceAttributes:[],targetAttributes:[]};
  const snapshot={version:'a'.repeat(64),specGroups:[{name:'尺码',values:[{id:'v',name:'M',url:''}]}],
    skus:[{specIds:['v'],price:'10',stock:4,merchantCode:'code',enabled:true}]};
  const rule={...openSkuRule('尺码大小'),componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,supportTemplateSubType:'clothes'}};
  const api={store:async(_carrier,shopId)=>({shopId,supplierId:'456'}),
    platform:async()=>({id:'1',itemSpuId:'123',itemCoId:'456',categoryData:['11']}),
    resizeImages:async items=>items.map(item=>({oldUrl:item.url,newUrl:item.url+'?ok=1'})),
    brand:async()=>({brandId:'5',brandName:'无品牌'}),forecast:async()=>[{categoryId:'11',categoryName:'类目',isLeaf:true}],
    productRule:async shop=>{calls.push(['rule',shop]);return rule;},
    sizeTemplates:async shop=>{calls.push(['templates',shop]);return {defaultComponentTemplateId:'target-template',
      sizeTemplateList:[{templateId:'target-template',templateName:'目标店尺码',templateSubType:'clothes',
        templateFormData:{specList:[{headColumn:true,labelName:'尺码'}],detailList:[{'尺码':'M'}]}}]};}};
  const fetcher=async url=>({ok:true,json:async()=>url.includes('queryFreightTemplateList')?
    {success:true,data:{expressTemplateDetailVOS:[{id:'77',templateName:'运费'}]}}:
    {success:true,data:[{property_id:'0',property_name:'品牌'}]}});
  const engine=async input=>({coId:'456',categoryData:['11'],saleType:1,product:{},
    shopShelvesParams:[{shopId:input.store.shopId,costTemplateId:'77',itemParam:[{itemSpuId:'123'}]}],
    shopReleaseInfo:{shopId:input.store.shopId,itemSpuId:'123'},
    upsertDouYinData:{saleType:1,shopShelvesFreights:[{shopId:input.store.shopId,data:{id:'77'}}],
      skuInfo:{goodsSku:[{name:1,label:'尺码大小',value:[{value:2,label:'M',pic:null}]}],
        goodsSkuDetail:[{price:10,quantity:4,itemNo:'code',douYinSkuDetailExtra:{skuStatus:true},
          skus:[{kid:1,k:'尺码大小',vid:2,v:'M'}]}]}}});
  for(const sizeTemplate of [{id:'source-template'},null]){
    calls.length=0;
    const result=await prepareListing({cloud:{skuPlan:mockSkuPlan(()=>snapshot)},api,
      auth:{accountKey:'b'.repeat(64),token:'x',gwfp:'y'},fetcher,engine,template:{},
      metadataCache:new BatchCache(),mediaCache:mediaCache(),isStopped:()=>false,
      target:{shop:{id:'102'},freightId:'77'},report:{category,reusedCheck:true,sizeTemplate,
        sizeTemplateShopId:'101',sizeTemplateAccountMatches:true},detail,snapshot,carrier,supplierSkus:{},
      requiresSupplier:false,saleType:1,usingPool:false});
    assert.deepEqual(calls,[['rule','102'],['templates','102']]);
    assert.equal(result.payload.shopShelvesParams[0].itemParam[0].sizeInfoTemplateId,'target-template');
  }
});
