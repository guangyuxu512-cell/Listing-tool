import test from 'node:test';
import assert from 'node:assert/strict';
import {BatchCache} from '../src/batch-cache.js';
import {shelvesConfig,resolveAfterSale,applyAfterSale} from '../src/listing-settings.js';

const category=[{id:'100',name:'一级'},{id:'200',name:'二级'}];
const rule=()=>({afterSaleService:{supplyDayReturnRule:{support:true,options:[{value:'7-1'},{value:'other'}]},
  threeGuaranteesRule:{support:true,required:true,options:[{value:'1',optionList:[{value:'365'},{value:'730'}]}]}}});
function fixture(){
  const calls=[];
  const vendor={shelvesConfigs:async()=>{calls.push('config');return [{shopType:'TouTiaoFXG',configTemplateList:[
    {id:'abc123',templateType:'shelves',content:JSON.stringify({sizeTemplateType:'ITEM'})}]}];},
    afterSaleTemplate:async(ids,id)=>{calls.push([ids,id]);return {afterSaleService:{supply_day_return_selector:'7-1',
      three_guarantees:{service_type:'1',duration:'365'}}};}};
  return {vendor,cache:new BatchCache(),calls};
}

test('读取聚水潭类目配置并按目标店规则验证售后，缓存只复用配置',async()=>{
  const f=fixture(),first=await resolveAfterSale({...f,rule:rule(),category});
  assert.deepEqual(first.issues,[]);
  assert.deepEqual(first.value,{supply_day_return_selector:'7-1',three_guarantees:{service_type:'1',duration:'365'}});
  const other=rule();other.afterSaleService.threeGuaranteesRule.options[0].optionList=[{value:'730'}];
  const second=await resolveAfterSale({...f,rule:other,category});
  assert.ok(second.issues.some(issue=>issue.code==='after_sale_guarantee'));
  assert.equal(f.calls.length,2);assert.deepEqual(f.calls[1],[['100','200'],'abc123']);
  assert.equal((await shelvesConfig(f.vendor,f.cache)).sizeTemplateType,'ITEM');
});

test('没有三包配置或期限不匹配时报告问题，不能从平台选项猜保修期',async()=>{
  const f=fixture();f.vendor.afterSaleTemplate=async()=>({afterSaleService:null});
  let result=await resolveAfterSale({...f,rule:rule(),category});
  assert.ok(result.issues.some(issue=>issue.code==='after_sale_guarantee'));
  assert.equal(result.value.three_guarantees,undefined);
  const invalid=fixture();invalid.vendor.afterSaleTemplate=async()=>({afterSaleService:{supply_day_return_selector:'unknown',
    three_guarantees:{service_type:'1',duration:'999'}}});
  result=await resolveAfterSale({...invalid,rule:rule(),category});
  assert.deepEqual(result.issues.map(issue=>issue.code),['after_sale_option','after_sale_guarantee']);
  const wrongCategory=fixture();wrongCategory.vendor.afterSaleTemplate=async()=>({categoryData:[{categoryId:'999'}],
    afterSaleService:{supply_day_return_selector:'7-1',three_guarantees:{service_type:'1',duration:'365'}}});
  await assert.rejects(resolveAfterSale({...wrongCategory,rule:rule(),category}),/与商品类目不一致/);
});

test('售后结果只写入本次提交副本，平台不支持时清除旧资料',async()=>{
  const payload={product:{afterSaleService:{old:true}},upsertDouYinData:{afterSaleService:{old:true},skuInfo:{id:'sku'}}};
  const value={supply_day_return_selector:'7-1',three_guarantees:{service_type:'1',duration:'365'}};
  applyAfterSale(payload,value);value.three_guarantees.duration='730';
  assert.equal(payload.product.afterSaleService.three_guarantees.duration,'365');
  assert.deepEqual(payload.product.afterSaleService,payload.upsertDouYinData.afterSaleService);
  applyAfterSale(payload,{});assert.deepEqual(payload.product.afterSaleService,{});
  assert.equal(payload.upsertDouYinData.skuInfo.id,'sku');
});

test('50 店并发按各店规则检查，同类目只读取一次配置且不同账号不串',async()=>{
  const account=fixture(),other=fixture();
  other.vendor.afterSaleTemplate=async()=>({afterSaleService:{supply_day_return_selector:'7-1',
    three_guarantees:{service_type:'1',duration:'730'}}});
  const results=await Promise.all(Array.from({length:50},(_,index)=>{
    const current=rule();
    current.afterSaleService.threeGuaranteesRule.options[0].optionList=[{value:index%2?'730':'365'}];
    return resolveAfterSale({...account,rule:current,category});
  }));
  assert.equal(results.filter(item=>item.issues.length===0).length,25);
  assert.equal(results.filter(item=>item.issues.some(issue=>issue.code==='after_sale_guarantee')).length,25);
  assert.equal(account.calls.length,2);
  const independent=await resolveAfterSale({...other,rule:rule(),category});
  assert.equal(independent.value.three_guarantees.duration,'730');
  assert.equal(results[0].value.three_guarantees.duration,'365');
});

test('只继承明确适用的上级三包，期限按店验证，部分配置不拼接',async()=>{
  const parent={categoryData:[{categoryId:'100'}],isParent:'Y',afterSaleService:{
    three_guarantees:{service_type:'1',duration:'365'}}};
  const check=async(value,leaf=null,settings=rule())=>{
    const f=fixture();f.vendor.afterSaleTemplate=async ids=>ids.length>1?leaf:value;
    return resolveAfterSale({...f,rule:settings,category});
  };
  assert.deepEqual((await check(parent)).value.three_guarantees,parent.afterSaleService.three_guarantees);
  for(const value of [{...parent,isParent:'N'},{...parent,categoryData:[]},null]){
    assert.equal((await check(value)).issues[0].code,'after_sale_guarantee');
  }
  await assert.rejects(check({...parent,categoryData:['999']}),/不一致/);
  const partial={afterSaleService:{three_guarantees:{service_type:'1'}}};
  assert.equal((await check(parent,partial)).issues[0].code,'after_sale_guarantee');
  const changed=rule();changed.afterSaleService.threeGuaranteesRule.options[0].optionList=[{value:'90'}];
  assert.equal((await check(parent,null,changed)).issues[0].code,'after_sale_guarantee');
});
