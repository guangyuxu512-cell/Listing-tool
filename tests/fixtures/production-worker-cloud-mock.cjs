// Test-only preload: keep all product-library traffic inside this process.
global.fetch=async(address)=>{
  const url=new URL(address);
  if(url.origin!=='https://example.test')throw new Error('unexpected external request');
  const pieces=url.pathname.split('/'),id=decodeURIComponent(pieces[pieces.indexOf('products')+1]||'');
  const shop=id.slice('manual:'.length),reply=data=>({ok:true,status:200,json:async()=>data});
  if(url.pathname.endsWith('/edit'))return reply({version:'v1',specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
    skus:[{specIds:['v'],price:'10.00',stock:4,merchantCode:'货号',enabled:true}]});
  return reply({product:{product_id:id,source_platform:'douyin',source_product_id:id,group_id:'group',title:'商品-'+shop},
    images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:'https://images.sursung.com/'+shop+'-'+i+'.jpg'})),
    sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']}],targetAttributes:[]});
};
