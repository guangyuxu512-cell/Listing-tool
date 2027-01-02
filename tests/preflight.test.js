import test from 'node:test';
import assert from 'node:assert/strict';
import {checkProduct,resolveCategory,inspectProduct} from '../src/preflight.js';
import {openSkuRule,mockSkuPlan} from './fixtures/sku-rule-test-helper.js';

const groupId='12345678-1234-1234-1234-123456789012';
const sample=()=>({product:{product_id:'manual:123456789',group_id:groupId,title:'测试商品',category_path:'箱包 → 功能箱包 → 功能包'},
  sourceCategoryId:'1003',targetCategory:[],sourceAttributes:[{id:'1479',name:'产品名称',values:['收纳包']}],
  images:Array.from({length:3},(_,i)=>({image_type:'main',source_url:`https://example.test/${i}.jpg`}))});
const snapshot=()=>({version:'a'.repeat(64),specGroups:[{index:0,name:'颜色',values:[{id:'red',name:'红色'}]}],
  skus:[{specIds:['red'],price:'10.62',stock:0,enabled:true}]});
const branches={
  '0':[{id:'1001',name:'箱包',isLeaf:false,enabled:true}],
  '1001':[{id:'1002',name:'功能箱包',isLeaf:false,enabled:true}],
  '1002':[{id:'1003',name:'功能包',isLeaf:true,enabled:true}]
};
const cloud={detail:async()=>sample(),edit:async()=>snapshot(),skuPlan:mockSkuPlan(snapshot),
  categoryTree:async id=>({shopId:'connected-shop',items:branches[id]})};

test('原样检查商品的 SKU 和库存，未把零库存当成缺失',()=>{
  assert.deepEqual(checkProduct(sample(),snapshot(),groupId).issues,[]);
  const bad=snapshot();bad.skus[0].stock=null;bad.skus[0].specIds=['different'];
  assert.deepEqual(checkProduct(sample(),bad,groupId).issues,['SKU 规格组合不完整','存在无效的 SKU 库存']);
});

test('供应商已禁止分销时预检明确阻止，而不是吞掉错误后继续',async()=>{
  const detail=sample();detail.product.source_platform='jushuitan';detail.product.source_product_id='资料一';
  const vendor={findSource:async()=>{throw Object.assign(new Error('供应商已禁止分销该商品'),{code:'SOURCE_FORBIDDEN'});}};
  const fetcher=async url=>{const p=new URL(url);if(p.pathname.endsWith('/getCategory')){const parent=p.searchParams.get('cid');
    return {ok:true,json:async()=>({success:true,data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:true}))})};}
    return {ok:true,json:async()=>({success:true,data:[]})};};
  const report=await inspectProduct({cloud:{...cloud,detail:async()=>detail},vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},
    shopId:'123',groupId,productId:'manual:123456789',fetcher});
  assert.ok(report.issues.includes('供应商已禁止分销该商品'));
  assert.ok(report.issueDetails.some(issue=>issue.code==='supplier_forbidden'));
});

test('规格分隔符按旧工具转换并提示，转换后重复则拦截',()=>{
  const data=snapshot();data.specGroups[0].values[0].name='保暖|亲肤';
  let report=checkProduct(sample(),data,groupId);
  assert.deepEqual(report.issues,[]);assert.match(report.warnings[0],/转成/);
  data.specGroups[0].values.push({id:'v2',name:'保暖/亲肤'});
  report=checkProduct(sample(),data,groupId);assert.match(report.issues.join(''),/重复/);
});

test('类目名称、父子关系和叶子 ID 必须一致',async()=>{
  assert.deepEqual(await resolveCategory(cloud,sample()),[
    {id:'1001',name:'箱包'},{id:'1002',name:'功能箱包'},{id:'1003',name:'功能包'}]);
  const bad=sample();bad.sourceCategoryId='9000';
  await assert.rejects(resolveCategory(cloud,bad),/ID 与名称不一致/);
});

test('使用选中店铺的真实类目属性报告缺失项',async()=>{
  let selectedShop='';
  const report=await inspectProduct({cloud,vendor:{productRule:async()=>openSkuRule('颜色分类')},auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,productId:'manual:123456789',
    fetcher:async url=>{const parsed=new URL(url);selectedShop=parsed.searchParams.get('shopId');
      if(parsed.pathname.endsWith('/getCategory')){const parent=parsed.searchParams.get('cid');return {ok:true,json:async()=>({success:true,
        data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:x.enabled}))})};}
      return {ok:true,json:async()=>({success:true,data:[{property_id:0,property_name:'品牌',required:true},
        {property_id:1479,property_name:'产品名称',required:true},{property_id:1493,property_name:'型号',required:true}]})};}});
  assert.equal(selectedShop,'123');assert.deepEqual(report.issues,['缺少必填属性：型号']);
  assert.deepEqual(report.issueDetails,[{kind:'product',code:'missing_attribute',message:'缺少必填属性：型号',tab:'attributes',fieldId:'1493'}]);
  assert.match(report.warnings.join(''),/本次上架使用无品牌/);
});

test('可选属性无法转换时提示留空，不阻止商品上架',async()=>{
  const detail=sample();detail.sourceAttributes.push({id:'20',name:'商品尺寸',values:['长25cm×宽19cm']});
  const localCloud={...cloud,detail:async()=>detail};
  const report=await inspectProduct({cloud:localCloud,vendor:{productRule:async()=>openSkuRule('颜色分类')},auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,productId:'manual:123456789',
    fetcher:async url=>{const p=new URL(url);if(p.pathname.endsWith('/getCategory')){const parent=p.searchParams.get('cid');
      return {ok:true,json:async()=>({success:true,data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:true}))})};}
      return {ok:true,json:async()=>({success:true,data:[{property_id:'20',property_name:'商品尺寸',required:false,type:'measure'}]})};}});
  assert.deepEqual(report.issues,[]);assert.match(report.warnings.join(''),/可选属性.*商品尺寸/);
});

test('商品库未保存类目属性时，使用聚水潭原商品的真实资料',async()=>{
  const detail=sample();detail.product.source_platform='jushuitan';detail.product.source_product_id='资料一';
  detail.product.category_path='';detail.sourceCategoryId='';detail.sourceAttributes=[];
  const localCloud={...cloud,detail:async()=>detail};
  const vendor={productRule:async()=>openSkuRule('颜色分类'),findSource:async()=>({spu:'s',co:'c'}),supplier:async()=>({categoryData:['1001','1002','1003'],brandName:'无品牌',
    newProductFormat:{1479:{property_id:'1479',property_name:'产品名称',type:'text',value:'收纳包'}}}),platform:async()=>null};
  const report=await inspectProduct({cloud:localCloud,vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,productId:'manual:123456789',
    fetcher:async url=>{const parsed=new URL(url);if(parsed.pathname.endsWith('/getCategory')){const parent=parsed.searchParams.get('cid');
      return {ok:true,json:async()=>({success:true,data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:true}))})};}
      return {ok:true,json:async()=>({success:true,data:[{property_id:'0',property_name:'品牌',required:true},
        {property_id:'1479',property_name:'产品名称',required:true,type:'text'}]})};}});
  assert.deepEqual(report.issues,[]);assert.deepEqual(report.category.map(x=>x.id),['1001','1002','1003']);
  assert.ok(report.supplierAttributes.some(attr=>attr.name==='品牌'&&attr.values[0]==='无品牌'));
});

test('原商品尺码与售后可用于预检，缺 SKU 编码不会拦截',async()=>{
  const detail=sample();detail.product.source_platform='jushuitan';detail.product.source_product_id='货源编码';
  const sizes={version:'a'.repeat(64),specGroups:[{name:'尺码',values:[{id:'s',name:'38-39'},{id:'m',name:'40-41'}]}],
    skus:[{specIds:['s'],price:'10',stock:10,merchantCode:'code-s',enabled:true},
      {specIds:['m'],price:'10',stock:10,merchantCode:'code-m',enabled:true}]};
  const rule={...openSkuRule('尺码'),componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,
    sizeDimensions:{requiredDimension:['脚长(cm)']}},afterSaleService:{threeGuaranteesRule:{support:true,required:true,
      options:[{value:'1',optionList:[{value:'90'}]}]}}};
  const vendor={productRule:async()=>rule,findSource:async()=>({spu:'s',co:'c'}),
    detail:async()=>({itemSkuList:[{itemCode:'code-s',spec:'XS码建议38-39脚'},{itemCode:'code-m',spec:'S码建议40-41脚'}]}),
    supplier:async()=>({categoryData:['1001','1002','1003'],afterSaleService:{three_guarantees:{service_type:'1',duration:'90'}},
      sizeTemplateData:{specList:[{headColumn:true,labelName:'尺码',required:true},{labelName:'脚长(cm)',required:true}],
        detailList:[{'尺码':'XS码建议38-39脚','脚长(cm)':'25.8'},{'尺码':'S码建议40-41脚','脚长(cm)':'26.8'}]}}),
    shelvesConfigs:async()=>[{shopType:'TouTiaoFXG',configTemplateList:[{id:'cfg',templateType:'shelves',
      content:{sizeTemplateType:'ITEM'}}]}],afterSaleTemplate:async()=>({afterSaleService:null}),
    sizeTemplates:async()=>({sizeTemplateList:[]})};
  const fetcher=async url=>{const parsed=new URL(url);if(parsed.pathname.endsWith('/getCategory')){
    const parent=parsed.searchParams.get('cid');return {ok:true,json:async()=>({success:true,
      data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:x.enabled}))})};}
    return {ok:true,json:async()=>({success:true,data:[]})};};
  const localCloud={...cloud,detail:async()=>detail,edit:async()=>sizes,skuPlan:mockSkuPlan(()=>sizes)};
  const args={cloud:localCloud,vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,
    productId:'manual:123456789',fetcher};
  const good=await inspectProduct(args);
  assert.deepEqual(good.issues,[]);assert.equal(good.sizeTemplate.type,'ITEM');
  assert.deepEqual(good.sizeTemplate.data.detailList,[{'尺码':'38-39','脚长(cm)':'25.8'},
    {'尺码':'40-41','脚长(cm)':'26.8'}]);
  sizes.skus[0].merchantCode='';
  const noCode=await inspectProduct(args);
  assert.deepEqual(noCode.issues,[]);assert.equal(noCode.sizeTemplate.type,'ITEM');
  sizes.specGroups[0].values[0].name='42-43';
  const missingSize=await inspectProduct(args);
  assert.ok(missingSize.issues.some(message=>message.includes('尺码无法唯一对应原尺码表')));
});

test('店铺类目树缺失原类目时，预测只能说明名称，不能代替类目权限',async()=>{
  const detail=sample();detail.product.source_platform='jushuitan';detail.product.source_product_id='资料一';
  detail.product.category_path='';detail.sourceCategoryId='';detail.sourceAttributes=[];
  const localCloud={...cloud,detail:async()=>detail};
  const vendor={findSource:async()=>({spu:'s',co:'c'}),supplier:async()=>({categoryData:['1001','1002','1003']}),
    platform:async()=>null,detail:async()=>({brandName:'无品牌'}),
    forecastOptions:async()=>[{forecastCategory:[{categoryId:'1001',categoryName:'箱包',isLeaf:false},
      {categoryId:'1002',categoryName:'功能箱包',isLeaf:false},{categoryId:'1003',categoryName:'功能包',isLeaf:true}]}]};
  const fetcher=async url=>{const p=new URL(url);if(p.pathname.endsWith('/getCategory')){const parent=p.searchParams.get('cid');
    return {ok:true,json:async()=>({success:true,data:(parent==='1002'?[]:branches[parent]).map(x=>({id:x.id,name:x.name,
      parent_id:parent,is_leaf:x.isLeaf,enable:true}))})};}
    return {ok:true,json:async()=>({success:true,data:[{property_id:'0',property_name:'品牌',required:true}]})};};
  const input={cloud:localCloud,vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,productId:'manual:123456789',fetcher};
  let report=await inspectProduct(input);
  assert.match(report.issues.join(''),/店铺类目列表不包含“功能包”/);assert.equal(report.category,undefined);
  vendor.forecastOptions=async()=>[{forecastCategory:[{categoryId:'99',categoryName:'其他类目',isLeaf:true}]}];
  report=await inspectProduct(input);
  assert.match(report.issues.join(''),/原商品类目在店铺中不可用/);
});

test('品牌缺失只对本次上架补无品牌，不改商品库读取结果',async()=>{
  const detail=sample(),original=JSON.stringify(detail);
  const localCloud={...cloud,detail:async()=>detail};
  const fetcher=async url=>{const p=new URL(url);if(p.pathname.endsWith('/getCategory')){const parent=p.searchParams.get('cid');
    return {ok:true,json:async()=>({success:true,data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:true}))})};}
    return {ok:true,json:async()=>({success:true,data:[{property_id:'0',property_name:'品牌',required:true}]})};};
  const report=await inspectProduct({cloud:localCloud,vendor:{productRule:async()=>openSkuRule('颜色分类')},auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,productId:'manual:123456789',fetcher});
  assert.deepEqual(report.issues,[]);assert.equal(JSON.stringify(detail),original);
  assert.ok(report.supplierAttributes.some(x=>x.name==='品牌'&&x.values[0]==='无品牌'));
  const vendor={productRule:async()=>openSkuRule('颜色分类'),authorizedBrands:async(shop,path)=>{
    assert.equal(shop,'123');assert.deepEqual(path,['1001','1002','1003']);
    return [{brandId:'2',brandName:'乙牌'},{brandId:'3',brandName:'丙牌'}];
  }};
  const args={cloud:localCloud,vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,productId:'manual:123456789',fetcher};
  const choice={id:'1',name:'甲牌',byCategory:{1004:{id:'2',name:'乙牌'}}};
  const blocked=await inspectProduct({...args,shopBrand:choice});
  assert.equal(blocked.issueDetails[0].kind,'shop');
  assert.match(blocked.issues.join(''),/功能包.*多个授权品牌/);
  choice.byCategory['1003']={id:'3',name:'丙牌'};
  const allowed=await inspectProduct({...args,shopBrand:choice});
  assert.deepEqual(allowed.issues,[]);assert.equal(allowed.shopBrand,true);
  assert.match(allowed.warnings.join(''),/丙牌/);assert.doesNotMatch(allowed.warnings.join(''),/无品牌/);
  assert.equal(JSON.stringify(detail),original);
});

test('店铺缺少尺码模板时保留其他必填属性结果，不写回商品库',async()=>{
  const detail=sample(),before=JSON.stringify(detail);
  const vendor={productRule:async()=>({componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,
    supportTemplateSubType:'shoes'}}),sizeTemplates:async()=>({sizeTemplateList:[]})};
  const fetcher=async url=>{const p=new URL(url);if(p.pathname.endsWith('/getCategory')){const parent=p.searchParams.get('cid');
    return {ok:true,json:async()=>({success:true,data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:true}))})};}
    return {ok:true,json:async()=>({success:true,data:[{property_id:'20',property_name:'材质',required:true,type:'text'}]})};};
  const report=await inspectProduct({cloud:{...cloud,detail:async()=>detail},vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},
    shopId:'123',groupId,productId:'manual:123456789',fetcher});
  assert.match(report.issues.join('；'),/店铺未设置尺码模板/);
  assert.match(report.issues.join('；'),/缺少必填属性：材质/);
  assert.ok(report.issueDetails.some(issue=>issue.kind==='shop' && issue.code==='size_template'));
  assert.ok(report.issueDetails.some(issue=>issue.kind==='product' && issue.fieldId==='20'));
  assert.equal(JSON.stringify(detail),before);
});

test('平台售后只有一个可用选项时使用该选项，三包缺少配置时提示',async()=>{
  const vendor={productRule:async()=>({afterSaleService:{supplyDayReturnRule:{support:true,options:[{value:'no-return'}]},
    threeGuaranteesRule:{support:true,required:true}}})};
  const fetcher=async url=>{const p=new URL(url);if(p.pathname.endsWith('/getCategory')){const parent=p.searchParams.get('cid');
    return {ok:true,json:async()=>({success:true,data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,is_leaf:x.isLeaf,enable:true}))})};}
    return {ok:true,json:async()=>({success:true,data:[{property_id:'0',property_name:'品牌',required:true}]})};};
  const report=await inspectProduct({cloud,vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,
    productId:'manual:123456789',fetcher});
  assert.equal(report.issueDetails.some(issue=>issue.code==='after_sale_option'),false);
  assert.ok(report.issueDetails.some(issue=>issue.kind==='compatibility'&&issue.code==='after_sale_guarantee'));
});

test('新版平台 SKU 规则不匹配时报告，三张主图可用于生成 3:4 图片',async()=>{
  const vendor={productRule:async()=>({mainImageThreeFourRule:{required:true},productSpecRule:{supportPropertyDiy:false,
    requiredSpecDetails:[{sellPropertyName:'颜色分类',required:true,supportDiy:true},
      {sellPropertyName:'尺码大小',required:true,supportDiy:false,propertyValues:[{sellPropertyValueName:'均码'}]}]}})};
  const fetcher=async url=>{const p=new URL(url);if(p.pathname.endsWith('/getCategory')){const parent=p.searchParams.get('cid');
    return {ok:true,json:async()=>({success:true,data:branches[parent].map(x=>({id:x.id,name:x.name,parent_id:parent,
      is_leaf:x.isLeaf,enable:true}))})};}return {ok:true,json:async()=>({success:true,data:[]})};};
  const report=await inspectProduct({cloud,vendor,auth:{accountKey:'a'.repeat(64),token:'x',gwfp:'y'},shopId:'123',groupId,
    productId:'manual:123456789',fetcher});
  assert.ok(report.issueDetails.some(issue=>issue.code==='sku_platform_rule'&&/尺码大小/.test(issue.message)));
  assert.equal(report.issueDetails.some(issue=>issue.code==='main_image_three_four'),false);
});

test('同一条父子路径按 ID 跟随改名，禁用、歧义和换店不能套用原店结果',async()=>{
  const targetCategory=[{id:'1001',name:'旧箱包'},{id:'1002',name:'功能箱包'},{id:'1003',name:'旧功能包'}];
  const cache=new Map(),product={targetCategory};
  const tree=(shopId,items)=>({categoryTree:async parent=>({shopId,items:parent==='1002'?items:branches[parent]})});
  const leaf=branches['1002'][0];
  const found=await resolveCategory(tree('1',[leaf,{...leaf,id:'9'}]),product,cache,'1');
  assert.equal(found.at(-1).name,leaf.name);assert.equal(found[0].name,'箱包');
  assert.equal(targetCategory[0].name,'旧箱包');
  await assert.rejects(resolveCategory(tree('2',[{...leaf,enabled:false}]),product,cache,'2'),/未开放/);
  await assert.rejects(resolveCategory(tree('3',[leaf,leaf]),product,cache,'3'),/无法确认/);
  await assert.rejects(resolveCategory(tree('4',[{...leaf,id:'999'}]),product,cache,'4'),/无法确认/);
  await assert.rejects(resolveCategory(tree('5',[{...leaf,isLeaf:false}]),product,cache,'5'),/层级不完整/);
});

test('预检按去重后的详情图数判断上限，不修改原图',()=>{
  const detail=sample(),add=i=>detail.images.push({image_type:'detail',source_url:'https://example.test/'+i+'.jpg'});
  for(let i=0;i<52;i++)add(Math.min(24,i));
  const first=checkProduct(detail,snapshot(),groupId);
  assert.equal(first.detailCount,25);assert.deepEqual(first.issues,[]);
  for(let i=25;i<60;i++)add(i);
  const next=checkProduct(detail,snapshot(),groupId);
  assert.equal(next.detailCount,60);assert.match(next.issues[0],/60 张.*50 张/);
  assert.equal(next.issueDetails[0].code,'images');
  assert.equal(detail.images.length,90);
});
