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
  for(const [sizeTemplate,missingCode] of [[{id:'source-template'},false],[null,true]]){
    calls.length=0;
    const current=structuredClone(snapshot);if(missingCode)current.skus[0].merchantCode='';
    const before=JSON.stringify(current);
    const result=await prepareListing({cloud:{skuPlan:mockSkuPlan(()=>current)},api,
      auth:{accountKey:'b'.repeat(64),token:'x',gwfp:'y'},fetcher,engine,template:{},
      metadataCache:new BatchCache(),mediaCache:mediaCache(),isStopped:()=>false,
      target:{shop:{id:'102'},freightId:'77'},report:{category,reusedCheck:true,sizeTemplate,
        sizeTemplateShopId:'101',sizeTemplateAccountMatches:true},detail,snapshot:current,carrier,supplierSkus:{},
      requiresSupplier:false,saleType:1,usingPool:false});
    assert.deepEqual(calls,[['rule','102'],['templates','102']]);
    assert.equal(result.payload.shopShelvesParams[0].itemParam[0].sizeInfoTemplateId,'target-template');
    if(missingCode)assert.match(result.payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].itemNo,/^RUU-[a-f0-9]{24}$/);
    assert.equal(JSON.stringify(current),before);
  }
});

test('同账号两店分别核对三包，3:4 图来自本商品且不带旧白底图',async()=>{
  const category=[{id:'11',name:'类目'}],carrier={spu:'123',co:'456'};
  const detail={product:{product_id:'manual:12345678',title:'测试商品'},images:[0,1,2].map(index=>({image_type:'main',sort_order:index,
    source_url:`https://images.sursung.com/${index}.jpg`})),sourceAttributes:[],targetAttributes:[]};
  const snapshot={version:'a'.repeat(64),specGroups:[{name:'尺码',values:[{id:'v',name:'M',url:''}]}],
    skus:[{specIds:['v'],price:'10',stock:4,merchantCode:'code',enabled:true}]};
  const api={store:async(_carrier,shopId)=>({shopId,supplierId:'456'}),
    platform:async()=>({id:'1',itemSpuId:'123',itemCoId:'456',categoryData:['11']}),
    resizeImages:async items=>items.map(item=>({oldUrl:item.url,newUrl:item.url+'?style='+encodeURIComponent(item.styleType)})),
    brand:async()=>({brandId:'5',brandName:'无品牌'}),forecast:async()=>[{categoryId:'11',categoryName:'类目',isLeaf:true}],
    shelvesConfigs:async()=>[{shopType:'TouTiaoFXG',configTemplateList:[{id:'cfg',templateType:'shelves',content:{sizeTemplateType:'ITEM'}}]}],
    afterSaleTemplate:async()=>({afterSaleService:{supply_day_return_selector:'7-1',three_guarantees:{service_type:'1',duration:'365'}}}),
    sizeTemplates:async shop=>({sizeTemplateList:[{templateId:'size-'+shop,templateName:'目标店',templateSubType:'clothes',
      templateFormData:{specList:[{headColumn:true,labelName:'尺码'}],detailList:[{'尺码':'M'}]}}]}),
    productRule:async shop=>({...openSkuRule('尺码大小'),mainImageThreeFourRule:{required:true},
      componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,supportTemplateSubType:'clothes'},
      afterSaleService:{supplyDayReturnRule:{support:true,options:[{value:'7-1'}]},threeGuaranteesRule:{support:true,required:true,
        options:[{value:'1',optionList:[{value:shop==='101'?'365':'730'}]}]}}})};
  const fetcher=async url=>({ok:true,json:async()=>url.includes('queryFreightTemplateList')?
    {success:true,data:{expressTemplateDetailVOS:[{id:'77',templateName:'运费'}]}}:
    {success:true,data:[{property_id:'0',property_name:'品牌'}]}});
  const engine=async input=>({coId:'456',categoryData:['11'],saleType:1,product:{whiteGroundImage:'old',afterSaleService:{old:true}},
    shopShelvesParams:[{shopId:input.store.shopId,costTemplateId:'77',itemParam:[{itemSpuId:'123'}]}],
    shopReleaseInfo:{shopId:input.store.shopId,itemSpuId:'123'},upsertDouYinData:{saleType:1,whiteGroundImage:'old',
      afterSaleService:{old:true},shopShelvesFreights:[{shopId:input.store.shopId,data:{id:'77'}}],
      skuInfo:{goodsSku:[{name:1,label:'尺码大小',value:[{value:2,label:'M',pic:null}]}],
        goodsSkuDetail:[{price:10,quantity:4,itemNo:'code',douYinSkuDetailExtra:{skuStatus:true},skus:[{kid:1,k:'尺码大小',vid:2,v:'M'}]}]}}});
  const metadataCache=new BatchCache(),original=JSON.stringify({detail,snapshot});
  const common={cloud:{skuPlan:mockSkuPlan(()=>snapshot)},api,auth:{accountKey:'b'.repeat(64),token:'x',gwfp:'y'},fetcher,engine,template:{},
    metadataCache,mediaCache:mediaCache(),isStopped:()=>false,report:{category},detail,snapshot,carrier,supplierSkus:{},requiresSupplier:false,saleType:1,usingPool:false};
  const first=await prepareListing({...common,target:{shop:{id:'101'},freightId:'77'}});
  assert.equal(first.payload.mainImageThreeFour.length,3);
  assert.deepEqual(first.payload.mainImageThreeFour,first.payload.upsertDouYinData.mainImageThreeFour);
  assert.ok(first.payload.mainImageThreeFour.every(url=>url.includes('w_1200%2Ch_1600')));
  assert.equal(first.payload.product.whiteGroundImage,'');
  assert.equal(first.payload.product.afterSaleService.three_guarantees.duration,'365');
  assert.equal(first.payload.shopShelvesParams[0].itemParam[0].sizeInfoTemplateId,'size-101');
  await assert.rejects(prepareListing({...common,target:{shop:{id:'102'},freightId:'77'}}),/三包服务或期限不符合/);
  assert.equal(JSON.stringify({detail,snapshot}),original);
});

test('最终提交使用原货源尺码和售后，不使用承载商品的数据',async()=>{
  const category=[{id:'11',name:'类目'}],carrier={spu:'123',co:'456'};
  const detail={product:{product_id:'manual:12345678',title:'测试商品',source_platform:'jushuitan',source_product_id:'original'},
    images:[0,1,2].map(index=>({image_type:'main',sort_order:index,source_url:`https://images.sursung.com/${index}.jpg`})),
    sourceAttributes:[],targetAttributes:[]};
  const snapshot={version:'a'.repeat(64),specGroups:[{name:'尺码',values:[{id:'v',name:'38-39',url:''}]}],
    skus:[{specIds:['v'],price:'10',stock:4,merchantCode:'',enabled:true}]};
  const api={store:async()=>({shopId:'101',supplierId:'456'}),
    platform:async()=>({id:'1',itemSpuId:'123',itemCoId:'456',sizeTemplateData:{wrongCarrier:true},sizeTemplateImage:'https://example.test/other.jpg',
      afterSaleService:{three_guarantees:{service_type:'1',duration:'999'}}}),
    findSource:async()=>({spu:'555',co:'888'}),
    detail:async source=>{assert.equal(source.spu,'555');return {itemSkuList:[{itemCode:'original-sku',spec:'XS码建议38-39脚'}]};},
    supplier:async source=>{assert.equal(source.spu,'555');return {categoryData:['11'],sizeTemplateImage:'https://images.sursung.com/original-size.jpg',
      afterSaleService:{three_guarantees:{service_type:'1',duration:'90'}},
      sizeTemplateData:{specList:[{headColumn:true,labelName:'尺码',required:true},{labelName:'脚长(cm)',required:true}],
        detailList:[{'尺码':'XS码建议38-39脚','脚长(cm)':'25.8'}]}};},
    resizeImages:async items=>items.map(item=>({oldUrl:item.url,newUrl:item.url+'?ok=1'})),
    brand:async()=>({brandId:'5',brandName:'无品牌'}),forecast:async()=>[{categoryId:'11',categoryName:'类目',isLeaf:true}],
    shelvesConfigs:async()=>[{shopType:'TouTiaoFXG',configTemplateList:[{id:'cfg',templateType:'shelves',content:{sizeTemplateType:'ITEM'}}]}],
    afterSaleTemplate:async()=>({afterSaleService:null}),sizeTemplates:async()=>{throw new Error('不应读取店铺尺码表');},
    productRule:async()=>({...openSkuRule('尺码大小'),componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,
      sizeDimensions:{requiredDimension:['脚长(cm)']}},afterSaleService:{threeGuaranteesRule:{support:true,required:true,
        options:[{value:'1',optionList:[{value:'90'}]}]}}})};
  const fetcher=async url=>({ok:true,json:async()=>url.includes('queryFreightTemplateList')?
    {success:true,data:{expressTemplateDetailVOS:[{id:'77',templateName:'运费'}]}}:
    {success:true,data:[{property_id:'0',property_name:'品牌'}]}});
  const engine=async()=>({coId:'456',categoryData:['11'],saleType:1,product:{},
    shopShelvesParams:[{shopId:'101',costTemplateId:'77',itemParam:[{itemSpuId:'123'}]}],
    shopReleaseInfo:{shopId:'101',itemSpuId:'123'},upsertDouYinData:{saleType:1,
      shopShelvesFreights:[{shopId:'101',data:{id:'77'}}],skuInfo:{goodsSku:[{name:1,label:'尺码大小',
        value:[{value:2,label:'38-39',pic:null}]}],goodsSkuDetail:[{price:10,quantity:4,itemNo:'original-sku',
          douYinSkuDetailExtra:{skuStatus:true},skus:[{kid:1,k:'尺码大小',vid:2,v:'38-39'}]}]}}});
  const before=JSON.stringify({detail,snapshot});
  const result=await prepareListing({cloud:{skuPlan:mockSkuPlan(()=>snapshot)},api,
    auth:{accountKey:'b'.repeat(64),token:'x',gwfp:'y'},fetcher,engine,template:{},metadataCache:new BatchCache(),
    mediaCache:mediaCache(),isStopped:()=>false,target:{shop:{id:'101'},freightId:'77'},report:{category},detail,snapshot,
    carrier,supplierSkus:{},requiresSupplier:false,saleType:1,usingPool:true});
  assert.equal(result.payload.product.afterSaleService.three_guarantees.duration,'90');
  assert.deepEqual(result.payload.upsertDouYinData.sizeTemplateData.detailList,[{'尺码':'38-39','脚长(cm)':'25.8'}]);
  assert.equal(result.payload.upsertDouYinData.sizeTemplateImage,'https://images.sursung.com/original-size.jpg');
  assert.match(result.payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].itemNo,/^RUU-[a-f0-9]{24}$/);
  assert.equal(result.payload.product.sizeTemplateImage,'https://images.sursung.com/original-size.jpg');
  assert.equal(result.payload.product.whiteGroundImage,'');
  assert.equal(JSON.stringify({detail,snapshot}),before);
});
