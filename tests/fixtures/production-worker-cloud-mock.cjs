// Test-only preload: keep all product-library traffic inside this process.
global.fetch=async(address,options={})=>{
  const url=new URL(address);
  if(url.origin!=='https://example.test')throw new Error('unexpected external request');
  const pieces=url.pathname.split('/'),id=decodeURIComponent(pieces[pieces.indexOf('products')+1]||'');
  const shop=id.slice('manual:'.length),reply=data=>({ok:true,status:200,json:async()=>data});
  const shared=process.env.JST_TEST_SHARED_CHECK==='1';
  if(url.pathname==='/api/v1/sku-rules/plan'){
    const body=JSON.parse(options.body||'{}');
    if(body.refresh)return reply({status:'rule_missing',generation:0});
    const snapshot={version:body.expectedVersion,specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
      skus:[{specIds:['v'],price:'10.00',stock:4,merchantCode:'货号',enabled:true}]};
    const dimensions=[{sourceName:'规格',platformName:'规格',platformId:null,required:false,allowCustom:true,
      values:[{name:'一件',status:'custom',optionId:null}]}];
    return reply({status:'checked',productId:body.productId,shopId:body.shopId,categoryId:body.categoryId,
      version:body.expectedVersion,cached:true,plan:{snapshot,issues:[],unverified:[],measures:[],notes:[],standards:[],dimensions},
      skuCheck:{schemaVersion:1,categoryId:body.categoryId,status:'verified',dimensions}});
  }
  if(shared&&url.pathname==='/api/v1/listing-readiness/query'){
    if(process.connected)process.send({type:'progress',data:{historyRead:1}});
    return reply({reports:[{productId:'manual:12345678',shopId:'1',groupId:process.env.JST_TEST_GROUP||'group',version:'a'.repeat(64),
      stage:'check',status:'ready',stale:false,observedAt:new Date().toISOString(),issues:[]}]});
  }
  if(url.pathname==='/api/v1/listing-readiness/query')return reply({reports:[]});
  if(url.pathname.endsWith('/edit'))return reply({version:shared?'a'.repeat(64):(process.env.JST_TEST_VERSION||'v1'),
    ...(shared?{category:[{id:'11',name:'类目'}]}:{}),specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
    skus:[{specIds:['v'],price:'10.00',stock:4,merchantCode:'货号',enabled:true}]});
  return reply({product:{product_id:id,source_platform:'douyin',source_product_id:id,group_id:process.env.JST_TEST_GROUP||'group',title:'商品-'+shop},
    images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:'https://images.sursung.com/'+shop+'-'+i+'.jpg'})),
    sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']}],targetAttributes:[],
    ...(process.env.JST_TEST_GROUP?{targetCategory:[{id:'11',name:'类目'}]}:{})});
};
