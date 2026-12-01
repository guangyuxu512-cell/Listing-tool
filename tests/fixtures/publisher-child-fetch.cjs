// Loaded only by the child-process smoke test; all hosts are intercepted.
const fs=require('node:fs');
const assert=require('node:assert/strict');
const groupId='12345678-1234-1234-1234-123456789012';
const reply=data=>({ok:true,status:200,json:async()=>data});
const success=data=>reply({success:true,data});
global.fetch=async(address,options={})=>{
  const url=new URL(address),body=options.body?JSON.parse(options.body):null;
  const token=String(options.headers?.Authorization||'');
  let uid='';try{uid=String(JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8')).uid)}catch{}
  const user=url.origin==='https://example.test'?(url.pathname.includes('10000002')?'b':'a'):
    (token.endsWith('user-b')||uid==='22'?'b':'a');
  const shop=user==='a'?'101':'202',source=user==='a'?'10000001':'10000002';
  fs.appendFileSync(process.env.JST_WORKER_MOCK_LOG,`${user} ${url.pathname}\n`);
  if(url.origin==='https://example.test'){
    if(url.pathname.endsWith('/edit'))return reply({version:'1',specGroups:[{name:'颜色',values:[{id:'red',name:'红色'}]}],
      skus:[{specIds:['red'],price:'9.90',stock:7,merchantCode:'qa-sku',enabled:true}]});
    return reply({product:{product_id:'jushuitan:'+source,source_platform:'jushuitan',source_product_id:source,group_id:groupId,title:'测试商品'},
      images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:'https://example.test/'+i+'.jpg'})),
      targetCategory:[{id:'11',name:'类目'}],sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']},{id:'10',name:'产品名称',values:['测试商品']}]});
  }
  assert.equal(url.origin,'https://gyl.scm121.com');
  switch(url.pathname.split('/').at(-1)){
    case 'queryFreightTemplateList':return success({defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]});
    case 'queryChannelPartnerSpuList':return success([{styleCode:source,itemSpuId:'carrier-'+source,itemCoId:'88',partnerCanSee:true}]);
    case 'queryGoodsDetail':return success({itemSkuList:[{itemCode:'qa-sku',supplyPrice:'3.12'}]});
    case 'queryPlatformData':return success({id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11'],brandName:'无品牌'});
    case 'getCateProperty':return success([{property_id:'10',property_name:'产品名称',type:'text',required:true,options:[]}]);
    case 'selectStoresInfo':return success([{shopId:shop,shopName:'测试店',shopType:'TouTiaoFXG',enabled:true,supplierId:'88',sessionStatus:2}]);
    case 'queryProductUpdateRule':return success({productSpecRule:{supportPropertyDiy:true,requiredSpecDetails:[
      {sellPropertyName:'颜色分类',required:false,supportDiy:true,propertyValues:[]}]}});
    case 'queryBrandList':return success({brandList:[{brandId:'66',brandName:'无品牌'}]});
    case 'categoryForecastDyWithNameAndMainImageV2':return success([{categoryForecastList:[{forecastCategory:[{categoryId:'11',categoryName:'类目',isLeaf:true}]}]}]);
    case 'upsertPlatformData':return success({});
    case 'singleShelvesDouDian':return success({progressId:'mock-'+shop});
    case 'queryShelvesProgres':return success({progressInfo:[{isEnd:true,successInfo:{productId:'mock-result-'+shop}}]});
    default:throw Error('unexpected fixture endpoint');
  }
};
