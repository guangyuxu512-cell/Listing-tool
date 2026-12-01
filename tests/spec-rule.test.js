import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {planSkuRules} from './fixtures/legacy-sku-rule-planner.js';
import {applySkuRuleExtras} from '../src/spec-rule.js';
import {validatePayload} from '../src/listing-payload.js';
import {platformRuleIssues,applyPlatformSkuPictureRule} from '../src/platform-rules.js';
import {prepareListing} from '../src/listing-preparation.js';
import {BatchCache} from '../src/batch-cache.js';
import {mediaCache} from '../src/product-media.js';
import {fillMissingSkuCodes} from '../src/sku-codes.js';
import {mockSkuPlan} from './fixtures/sku-rule-test-helper.js';

const mugRule=()=>({productSpecRule:{skuStandardization:true,supportPropertyDiy:false,maxSpecNumLimit:3,
  requiredSpecDetails:[
    {sellPropertyName:'颜色分类',required:false,supportDiy:true,supportRemark:true,propertyValues:[]},
    {sellPropertyName:'总容量',required:false,supportDiy:true,measureTemplates:[{templateId:'133',valueModules:[{
      moduleId:'351',validateRule:{dataType:'float',min:1,max:10000,precision:2},
      units:[{unitId:'18',unitName:'L'},{unitId:'17',unitName:'ml'}]}]}]}
  ]}});
const mug=()=>({version:'v1',specGroups:[
  {name:'颜色',values:Array.from({length:13},(_,i)=>({id:'c'+i,name:'套装款式'+i,url:i===0?'':'https://example.test/'+i}))},
  {name:'容量',values:[{id:'capacity',name:'300ml',url:''}]}],
  skus:Array.from({length:13},(_,i)=>({specIds:['c'+i,'capacity'],price:(10+i).toFixed(2),
    stock:i,merchantCode:'code'+i,enabled:i!==2}))});
const apronRule=()=>({productSpecRule:{supportPropertyDiy:false,maxSpecNumLimit:3,requiredSpecDetails:[
  {sellPropertyName:'颜色分类',required:true,supportDiy:true,propertyValues:[]},
  {sellPropertyName:'尺码大小',required:true,supportDiy:false,needPagingQueryValue:false,propertyValues:[
    {sellPropertyValueName:'均码',sellPropertyValueId:'1'},{sellPropertyValueName:'大码',sellPropertyValueId:'2'}]}
]}});
const shelfRule=()=>({productSpecRule:{supportPropertyDiy:false,maxSpecNumLimit:3,requiredSpecDetails:[
  {sellPropertyName:'颜色分类',required:false,supportDiy:true,supportRemark:true,
    propertyValues:[{sellPropertyValueName:'红色'},{sellPropertyValueName:'白色'}]},
  {sellPropertyName:'尺寸大小',required:false,supportDiy:true,measureTemplates:[{templateId:'53',valueModules:[
    {moduleId:'48',suffix:'*'},{moduleId:'49',suffix:'*'},
    {moduleId:'50',units:[{unitId:'39',unitName:'cm'}]}]}]}
]}});
const shelf=()=>({specGroups:[{name:'规格',values:Array.from({length:6},(_,i)=>
  ({id:'c'+i,name:(i===5?'简款':(i%2?'白色':'红色')+'款式'+i),url:`https://example.test/sku${i}.jpg`}))},
  {name:'属性',values:[{id:'feature',name:'壁挂收纳方便',url:''}]}],
  skus:Array.from({length:6},(_,i)=>({specIds:['c'+i,'feature'],price:(10+i).toFixed(2),
    stock:i,merchantCode:'code'+i,enabled:true}))});

function convertFixture(snapshot){
  const template=JSON.parse(fs.readFileSync(new URL('../engine/shelves_target.json',import.meta.url),'utf8'));
  const category=[{id:'11',name:'类目'}],carrier={spu:'123',co:'456',id:'321'};
  const data={template,detail:{product:{title:'测试商品'},images:Array.from({length:3},(_,i)=>
    ({image_type:'main',source_url:`https://example.test/main${i}.jpg`,sort_order:i})),
    sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']}],targetAttributes:[]},snapshot,category,
    properties:[{property_id:'0',property_name:'品牌',required:true,options:[]}],
    store:{shopId:'99',shopName:'测试店',supplierId:'456',sessionStatus:2},freight:{id:'77',name:'运费',calculateType:2},
    brand:{brandId:'66',brandName:'无品牌'},carrier,forecast:[{categoryId:'11',categoryName:'类目',isLeaf:true}],
    supplierSkus:{},requiresSupplier:false};
  const run=spawnSync('python',['engine/worker.py'],{input:JSON.stringify(data),encoding:'utf8',maxBuffer:10*1024*1024});
  assert.equal(run.status,0,run.stderr||run.stdout);
  const result=JSON.parse(run.stdout);assert.equal(result.ok,true);
  return {payload:result.payload,category,carrier};
}

test('按当前类目转换字段和结构化容量，保留每个 SKU 的图、编码、价格和库存',()=>{
  const input=mug(),before=structuredClone(input),plan=planSkuRules(input,mugRule());
  assert.deepEqual(plan.issues,[]);assert.deepEqual(input,before);
  assert.deepEqual(plan.snapshot.specGroups.map(x=>x.name),['颜色分类','总容量']);
  assert.deepEqual(plan.snapshot.specGroups[0].values,input.specGroups[0].values);
  assert.deepEqual(plan.snapshot.skus,input.skus);
  assert.equal(plan.snapshot.specGroups[0].values[0].url,'');
  const payload={upsertDouYinData:{skuInfo:{goodsSku:[{value:input.specGroups[0].values.map(x=>({label:x.name,pic:x.url}))},
    {value:[{label:'300ml',pic:null}]}],goodsSkuDetail:structuredClone(input.skus)}}};
  applySkuRuleExtras(payload,plan);
  assert.deepEqual(payload.upsertDouYinData.skuInfo.goodsSku[1].value[0].douYinSkuValueExtra.measureInfo,
    {templateId:'133',moduleList:[{moduleId:'351',unit:{label:'ml',value:'17'},unitValue:'300'}]});
  assert.deepEqual(payload.upsertDouYinData.skuInfo.goodsSkuDetail,input.skus);
  assert.equal(payload.upsertDouYinData.skuInfo.goodsSku[0].value[0].pic,'');
});

test('多处必填规格无法确认时一次报告，不能把材质或模糊描述猜成颜色和尺码',()=>{
  const input={specGroups:[{name:'材质',values:[{id:'a',name:'红蓝款'}]},
    {name:'旗舰款加厚',values:[{id:'b',name:'加肥加大'}]}],skus:[{specIds:['a','b']}]};
  const plan=planSkuRules(input,apronRule()),issues=plan.issues.join('；');
  assert.match(issues,/材质.*无法对应/);assert.match(issues,/缺少平台必填规格“颜色分类”/);
  assert.match(issues,/缺少平台必填规格“尺码大小”/);
  assert.throws(()=>applySkuRuleExtras({},plan),/不符合聚水潭规则/);
});

test('只能选择标准值时必须精确匹配，不把加大自动猜成均码或大码',()=>{
  const input={specGroups:[{name:'颜色分类',values:[{id:'c',name:'款式A'}]},
    {name:'尺码',values:[{id:'s',name:'均码'}]}],skus:[{specIds:['c','s']}]};
  let plan=planSkuRules(input,apronRule());assert.deepEqual(plan.issues,[]);
  assert.equal(plan.snapshot.specGroups[1].name,'尺码大小');
  input.specGroups[1].values[0].name='加肥加大';plan=planSkuRules(input,apronRule());
  assert.match(plan.issues.join(''),/不在平台标准选项中/);
});

test('真实围裙类目的颜色可自定义、尺码使用真实标准 ID',()=>{
  const rule=JSON.parse(fs.readFileSync(new URL('./fixtures/douyin-apron-sku-rule-20261129.json',import.meta.url),'utf8'));
  const input={specGroups:[{name:'颜色分类',values:[{id:'c',name:'花纹款'}]},
    {name:'尺码大小',values:[{id:'s',name:'均码'}]}],skus:[{specIds:['c','s']}]};
  const before=structuredClone(input),plan=planSkuRules(input,rule);
  assert.deepEqual(input,before);assert.deepEqual(plan.issues,[]);assert.deepEqual(plan.unverified,[]);
  assert.equal(plan.dimensions[0].allowCustom,true);assert.equal(plan.dimensions[0].values[0].status,'custom');
  assert.equal(plan.dimensions[1].allowCustom,false);assert.equal(plan.dimensions[1].platformId,'4704');
  assert.deepEqual(plan.dimensions[1].values[0],{name:'均码',status:'standard',optionId:'38314'});
});

test('自定义标记缺失或选项分页不完整时不伪造平台拒绝或通过',()=>{
  const input={specGroups:[{name:'尺码大小',values:[{id:'s',name:'未匹配尺码'}]}],skus:[{specIds:['s']}]};
  const rule=apronRule();rule.productSpecRule.requiredSpecDetails.shift();
  const field=rule.productSpecRule.requiredSpecDetails[0];
  delete field.supportDiy;
  let plan=planSkuRules(input,rule);assert.deepEqual(plan.issues,[]);assert.ok(plan.unverified.length);
  assert.equal(plan.dimensions[0].allowCustom,null);assert.equal(plan.dimensions[0].values[0].status,'unknown');
  field.supportDiy=false;field.needPagingQueryValue=true;
  plan=planSkuRules(input,rule);assert.deepEqual(plan.issues,[]);assert.ok(plan.unverified.length);
  assert.throws(()=>applySkuRuleExtras({},plan),/规则未确认/);
  field.needPagingQueryValue=false;
  plan=planSkuRules(input,rule);assert.match(plan.issues.join(''),/不在平台标准选项中/);
  assert.equal(plan.dimensions[0].values[0].status,'invalid');
});

test('标准规格值带上平台真实选项 ID，同时保留本地 SKU 组合和图片对应',()=>{
  const input={specGroups:[{name:'颜色分类',values:[{id:'c1',name:'红色',url:'https://example.test/red.jpg'},
    {id:'c2',name:'蓝色',url:'https://example.test/blue.jpg'}]},
    {name:'尺码',values:[{id:'size',name:'均码',url:''}]}],
    skus:[{specIds:['c1','size'],price:'10.00',stock:4,merchantCode:'a',enabled:true},
      {specIds:['c2','size'],price:'11.00',stock:5,merchantCode:'b',enabled:true}]};
  const before=structuredClone(input),plan=planSkuRules(input,apronRule());
  assert.deepEqual(plan.issues,[]);assert.deepEqual(input,before);
  const {payload,category,carrier}=convertFixture(plan.snapshot),sku=payload.upsertDouYinData.skuInfo;
  const localSize=sku.goodsSku[1].value[0].value;
  assert.notEqual(String(localSize),'1');
  applySkuRuleExtras(payload,plan);
  assert.ok(sku.goodsSkuDetail.every(row=>row.skus[1].realVid==='1'&&row.skus[1].vid===localSize));
  assert.deepEqual(sku.goodsSkuDetail.map(row=>row.itemNo),['a','b']);
  assert.equal(validatePayload(payload,{shopId:'99',freightId:'77',carrier,category,snapshot:plan.snapshot,
    supplierSkus:{},requiresSupplier:false,saleType:0}),true);
});

test('标准值缺少 ID 或同名对应多个 ID 时报告问题，不能随意选一个',()=>{
  const input={specGroups:[{name:'颜色分类',values:[{id:'c',name:'红色'}]},
    {name:'尺码大小',values:[{id:'s',name:'均码'}]}],skus:[{specIds:['c','s']}]};
  const rule=apronRule(),sizes=rule.productSpecRule.requiredSpecDetails[1].propertyValues;
  delete sizes[0].sellPropertyValueId;
  assert.match(planSkuRules(input,rule).unverified.join(''),/缺少有效的平台选项 ID/);
  sizes[0].sellPropertyValueId='1';sizes.push({sellPropertyValueName:'均码',sellPropertyValueId:'2'});
  assert.match(planSkuRules(input,rule).unverified.join(''),/对应多个平台选项/);
  sizes.pop();sizes[0].sellPropertyValueId=9007199254740992;
  assert.match(planSkuRules(input,rule).unverified.join(''),/缺少有效的平台选项 ID/);
});

test('容量必须有真实单位、满足精度和范围，不完整多模块规则不会乱填',()=>{
  const input=mug();for(const bad of ['300','300克','0ml','10001ml','3.141ml']){
    input.specGroups[1].values[0].name=bad;
    assert.match(planSkuRules(input,mugRule()).unverified.join(''),/无法确认平台数值和单位规则/);
  }
  input.specGroups[1].values[0].name='300ml';const rule=mugRule();
  rule.productSpecRule.requiredSpecDetails[1].measureTemplates[0].valueModules.push({moduleId:'second'});
  assert.match(planSkuRules(input,rule).unverified.join(''),/无法确认平台数值和单位规则/);
});

test('按平台模板解析长宽高组合，不能从描述文字中捏造尺寸',()=>{
  const rule={productSpecRule:{supportPropertyDiy:false,requiredSpecDetails:[{sellPropertyName:'尺寸大小',
    required:false,supportDiy:true,measureTemplates:[{templateId:'53',valueModules:[
      {moduleId:'48',inputType:'input',suffix:'*',units:[],validateRule:{dataType:'float',min:1,max:10000,precision:1}},
      {moduleId:'49',inputType:'input',suffix:'*',units:[],validateRule:{dataType:'float',min:1,max:10000,precision:1}},
      {moduleId:'50',inputType:'input',suffix:'',units:[{unitId:'39',unitName:'cm'},{unitId:'90',unitName:'mm'}],
        validateRule:{dataType:'float',min:1,max:10000,precision:1}}]}]}]}};
  const input={specGroups:[{name:'尺寸大小',values:[{id:'s',name:'10 * 20 * 30 cm',url:''}]}],
    skus:[{specIds:['s'],price:'10',stock:2}]};
  const plan=planSkuRules(input,rule);
  assert.deepEqual(plan.issues,[]);assert.equal(input.specGroups[0].values[0].name,'10 * 20 * 30 cm');
  assert.equal(plan.snapshot.specGroups[0].values[0].name,'10*20*30cm');
  const modules=plan.measures[0].info.moduleList;
  assert.deepEqual(modules.map(x=>x.unitValue),['10','20','30']);
  assert.deepEqual(modules[2].unit,{label:'cm',value:'39'});
  input.specGroups[0].values[0].name='壁挂收纳、圆润边角';
  assert.match(planSkuRules(input,rule).unverified.join(''),/无法确认平台数值和单位规则/);
});

test('通用规格和固定属性能无损合并为平台字段及备注，并保持 SKU 独立',()=>{
  const input=shelf(),before=structuredClone(input),plan=planSkuRules(input,shelfRule());
  assert.deepEqual(plan.issues,[]);assert.deepEqual(input,before);
  assert.deepEqual(plan.snapshot.specGroups.map(x=>x.name),['颜色分类']);
  assert.equal(plan.snapshot.skus.length,6);assert.ok(plan.snapshot.skus.every(row=>row.specIds.length===1));
  assert.deepEqual(plan.snapshot.skus.map(({specIds,...rest})=>rest),input.skus.map(({specIds,...rest})=>rest));
  const {payload,category,carrier}=convertFixture(plan.snapshot);
  applySkuRuleExtras(payload,plan);
  const sku=payload.upsertDouYinData.skuInfo;
  assert.deepEqual(sku.goodsSku[0].value.map(x=>x.labelNote),Array(6).fill('壁挂收纳方便'));
  assert.deepEqual(sku.goodsSku[0].value.map(x=>x.pic.url),input.specGroups[0].values.map(x=>x.url));
  assert.equal(validatePayload(payload,{shopId:'99',freightId:'77',carrier,category,snapshot:plan.snapshot,
    supplierSkus:{},requiresSupplier:false,saleType:0}),true);
});

test('完整准备流程将安全转换后的规格和备注交给发布载荷，不改商品库快照',async()=>{
  const snapshot=shelf();snapshot.version='a'.repeat(64);snapshot.skus[5].merchantCode='';
  const original=structuredClone(snapshot),category=[{id:'11',name:'类目'}];
  const detail={product:{product_id:'manual:12345678',title:'测试商品'},images:[0,1,2].map(i=>({image_type:'main',sort_order:i,
    source_url:`https://images.sursung.com/main${i}.jpg`})),sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']}],targetAttributes:[]};
  const api={productRule:async()=>shelfRule(),store:async()=>({shopId:'99',shopName:'测试店',supplierId:'456',sessionStatus:2}),
    platform:async()=>({id:'321',itemSpuId:'123',itemCoId:'456'}),brand:async()=>({brandId:'66',brandName:'无品牌'}),
    forecast:async()=>[{categoryId:'11',categoryName:'类目',isLeaf:true}],
    copyImages:async urls=>urls.map(url=>({sourceImage:url,ossImage:url})),
    resizeImages:async items=>items.map(item=>({oldUrl:item.url,newUrl:item.url+'?square'}))};
  const fetcher=async url=>({ok:true,json:async()=>String(url).includes('queryFreightTemplateList')?
    {success:true,data:{expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]}}:
    {success:true,data:[{property_id:'0',property_name:'品牌'}]}});
  const result=await prepareListing({cloud:{skuPlan:mockSkuPlan(()=>snapshot)},api,
    auth:{accountKey:'b'.repeat(64),token:'x',gwfp:'y'},fetcher,
    engine:async input=>convertFixture(input.snapshot).payload,template:{},metadataCache:new BatchCache(),mediaCache:mediaCache(),
    isStopped:()=>false,target:{shop:{id:'99'},freightId:'77'},report:{category},detail,snapshot,
    carrier:{spu:'123',co:'456'},supplierSkus:{},requiresSupplier:false,saleType:0,usingPool:false});
  assert.deepEqual(snapshot,original);
  assert.equal(result.payload.upsertDouYinData.skuInfo.goodsSku[0].label,'颜色分类');
  assert.deepEqual(result.payload.upsertDouYinData.skuInfo.goodsSku[0].value.map(x=>x.labelNote),Array(6).fill('壁挂收纳方便'));
  assert.equal(result.payload.upsertDouYinData.skuInfo.goodsSkuDetail.length,6);
  assert.match(result.payload.upsertDouYinData.skuInfo.goodsSkuDetail[5].itemNo,/^RUU-[a-f0-9]{24}$/);
  assert.equal(result.payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].itemNo,'code0');
  const expected={upsertDouYinData:{skuInfo:{goodsSkuDetail:original.skus.map(row=>({itemNo:row.merchantCode}))}}};
  fillMissingSkuCodes(expected,original,detail.product.product_id);
  assert.equal(result.payload.upsertDouYinData.skuInfo.goodsSkuDetail[5].itemNo,
    expected.upsertDouYinData.skuInfo.goodsSkuDetail[5].itemNo);
});

test('准备原货源上架时不能把已复用承载资料的其他商品属性当作原商品属性',async()=>{
  const snapshot={...shelf(),version:'a'.repeat(64)},category=[{id:'11',name:'类目'}];
  const detail={product:{product_id:'manual:12345678',title:'测试商品'},images:[],sourceAttributes:[],targetAttributes:[]};
  const api={productRule:async()=>shelfRule(),store:async()=>({shopId:'99'}),
    platform:async()=>({id:'321',itemSpuId:'123',itemCoId:'456',newProductFormat:{
      42:{property_id:'42',property_name:'材质',type:'text',value:'其他商品材质'}}})};
  const fetcher=async url=>({ok:true,json:async()=>String(url).includes('queryFreightTemplateList')?
    {success:true,data:{expressTemplateDetailVOS:[{id:'77',templateName:'运费'}]}}:
    {success:true,data:[{property_id:'42',property_name:'材质',required:true,type:'text'}]}});
  await assert.rejects(prepareListing({cloud:{skuPlan:mockSkuPlan(()=>snapshot)},api,
    auth:{accountKey:'b'.repeat(64),token:'x',gwfp:'y'},fetcher,engine:async()=>{throw new Error('不得生成载荷');},
    template:{},metadataCache:new BatchCache(),mediaCache:mediaCache(),isStopped:()=>false,
    target:{shop:{id:'99'},freightId:'77'},report:{category},detail,snapshot,
    carrier:{spu:'123',co:'456'},supplierSkus:{},requiresSupplier:true,saleType:0,usingPool:false}),/缺少必填属性：材质/);
  assert.deepEqual(detail.targetAttributes,[]);
});

test('固定属性不能安全迁移时不删除，也不让不同 SKU 合并',()=>{
  for(const change of [
    x=>{x.specGroups[1].values[0].name='很长的描述'.repeat(6);},
    x=>{x.specGroups[1].values[0].url='https://example.test/attribute.jpg';},
    x=>{x.specGroups[0].values.forEach(value=>{value.name='尺码'+value.id;});},
    x=>{x.skus[1].specIds[0]=x.skus[0].specIds[0];},
    x=>{x.skus[0].specIds[1]='not-the-constant';}
  ]){
    const input=shelf();change(input);const before=structuredClone(input),plan=planSkuRules(input,shelfRule());
    assert.deepEqual(input,before);assert.match(plan.issues.join(''),/无法对应/);
    assert.equal(plan.snapshot.specGroups.length,2);
  }
  const input=shelf(),rule=shelfRule();rule.productSpecRule.requiredSpecDetails[0].supportRemark=false;
  assert.match(planSkuRules(input,rule).issues.join(''),/属性.*无法对应/);
});

test('平台不强制 SKU 图时保留真实缺图，绝不拿主图补充',()=>{
  const input=shelf();input.specGroups[0].values[0].url='';
  const plan=planSkuRules(input,shelfRule());assert.deepEqual(plan.issues,[]);
  const {payload}=convertFixture(plan.snapshot);applySkuRuleExtras(payload,plan);
  assert.equal(payload.upsertDouYinData.skuInfo.goodsSku[0].value[0].pic,null);
  assert.equal(input.specGroups[0].values[0].url,'');
});

test('平台允许自定义字段时保留原名，仍检查数量及已匹配字段的标准选项',()=>{
  const input={specGroups:[{name:'款式',values:[{id:'a',name:'兔子'}]}],skus:[{specIds:['a']}]};
  const rule={productSpecRule:{supportPropertyDiy:true,maxSpecNumLimit:3,specCombinationLimit:1,requiredSpecDetails:[]}};
  assert.deepEqual(planSkuRules(input,rule).snapshot,input);
  input.skus.push({specIds:['a']});assert.match(planSkuRules(input,rule).issues.join(''),/SKU 数量/);
  rule.productSpecRule.maxSpecNumLimit=1;input.specGroups.push({name:'尺寸',values:[]});
  assert.match(planSkuRules(input,rule).issues.join(''),/规格维度/);
});

test('平台字段缺失、多个原字段映射同一字段、转换后数据不匹配时阻止写入',()=>{
  const input=mug(),rule=mugRule();rule.productSpecRule.requiredSpecDetails=[];
  assert.match(planSkuRules(input,rule).unverified.join(''),/未返回可用/);
  input.specGroups.push({name:'颜色分类',values:[{id:'other',name:'另一款'}]});
  assert.match(planSkuRules(input,mugRule()).issues.join(''),/多个规格对应/);
  const valid=planSkuRules(mug(),mugRule());
  assert.throws(()=>applySkuRuleExtras({upsertDouYinData:{skuInfo:{goodsSku:[]}}},valid),/度量信息/);
  const unknown=mugRule();delete unknown.productSpecRule.requiredSpecDetails[0].supportDiy;
  assert.match(planSkuRules(mug(),unknown).unverified.join(''),/无法确认平台规则或完整选项/);
  const long=mug();long.specGroups[0].values[0].name='很'.repeat(51);
  assert.deepEqual(planSkuRules(long,mugRule()).issues,[]);
});

test('真实转换组件生成的 13 个 SKU 可按规则组装，逐项保持价格、库存、图片和店铺',()=>{
  const original=mug(),plan=planSkuRules(original,mugRule());
  const {payload:converted,category,carrier}=convertFixture(plan.snapshot);
  const payload=applySkuRuleExtras(converted,plan),sku=payload.upsertDouYinData.skuInfo;
  assert.equal(sku.goodsSkuDetail.length,13);
  assert.deepEqual(sku.goodsSku.map(x=>x.label),['颜色分类','总容量']);
  assert.equal(sku.goodsSku[1].value[0].douYinSkuValueExtra.measureInfo.moduleList[0].unitValue,'300');
  assert.equal(sku.goodsSku[0].value[0].pic,null);
  assert.equal(validatePayload(payload,{shopId:'99',freightId:'77',carrier,category,snapshot:plan.snapshot,
    supplierSkus:{},requiresSupplier:false,saleType:0}),true);
  assert.deepEqual(original.skus,plan.snapshot.skus);
});

test('按当前规则检查 SKU 图和店铺履约要求，不用主图冒充 SKU 图',()=>{
  const input=mug(),rule={skuRule:{skuPictureRule:{support:true,requireType:1},
    skuClassificationRule:{enable:true,required:true},giftSuitDetailRequire:true,
    giftSuitDetailConfig:{giftSuitDetailFields:[{fieldName:'name'}]}},
    shippingOriginRule:{enable:true,required:true},homeInstallServiceRule:{required:true}};
  const result=platformRuleIssues(rule,input);
  for(const code of ['sku_images_missing','sku_classification','sku_set_details','shipping_origin','installation_service'])
    assert.ok(result.some(issue=>issue.code===code),code);
  assert.equal(input.specGroups[0].values[0].url,'');
  input.skus[0].enabled=false;
  assert.equal(platformRuleIssues(rule,input).some(issue=>issue.code==='sku_images_missing'),false);
  rule.skuRule.skuPictureRule={support:true,requireType:2};
  input.skus[0].enabled=true;input.specGroups[0].values.forEach(value=>{value.url='';});
  assert.equal(platformRuleIssues(rule,input).some(issue=>issue.code==='sku_images_missing'),false);
  input.specGroups[0].values[1].url='https://example.test/sku.jpg';
  assert.equal(platformRuleIssues(rule,input).some(issue=>issue.code==='sku_images_missing'),true);
});

test('类目不支持 SKU 明细图时只清空明细字段，规格图和 SKU 数据保持不变',()=>{
  const original=mug(),plan=planSkuRules(original,mugRule());
  const {payload,category,carrier}=convertFixture(plan.snapshot);
  const sku=payload.upsertDouYinData.skuInfo;
  const dimensionPictures=structuredClone(sku.goodsSku),specPic=payload.upsertDouYinData.specPic;
  assert.ok(sku.goodsSkuDetail.some(row=>row.pic));
  const prices=sku.goodsSkuDetail.map(row=>[row.price,row.quantity,row.itemNo]);
  applyPlatformSkuPictureRule(payload,{skuRule:{skuPictureRule:{support:false}}});
  assert.ok(sku.goodsSkuDetail.every(row=>row.pic===null));
  assert.deepEqual(sku.goodsSku,dimensionPictures);
  assert.equal(payload.upsertDouYinData.specPic,specPic);
  assert.deepEqual(sku.goodsSkuDetail.map(row=>[row.price,row.quantity,row.itemNo]),prices);
  assert.equal(validatePayload(payload,{shopId:'99',freightId:'77',carrier,category,snapshot:plan.snapshot,
    supplierSkus:{},requiresSupplier:false,saleType:0}),true);
  const supported={upsertDouYinData:{skuInfo:{goodsSkuDetail:[{pic:'real-sku-image'}]}}};
  applyPlatformSkuPictureRule(supported,{skuRule:{skuPictureRule:{support:true}}});
  assert.equal(supported.upsertDouYinData.skuInfo.goodsSkuDetail[0].pic,'real-sku-image');
});
