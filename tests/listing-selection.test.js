import test from 'node:test';
import assert from 'node:assert/strict';
import {selectListingPlan,validateListingTargets} from '../src/listing-selection.js';

test('不同窗口共享的同店成功与待确认商品不会被再次选中',async()=>{
  const group='12345678-1234-1234-1234-123456789012',shop='123',ids=['manual:12345678','manual:12345679','manual:12345680'];
  const input={targets:[{shopId:shop,groupId:group,freightId:'77'}],shops:[{id:shop,name:'店一',enabled:true}],
    cloud:{groups:async()=>[{id:group}]},candidates:{[group]:ids},completed:[],relatedPending:[],deferFreight:true,
    remoteHistory:async()=>[{productId:ids[0],state:'success'},{productId:ids[1],state:'uncertain'}]};
  assert.deepEqual((await selectListingPlan(input))[0].productIds,[ids[2]]);
  assert.deepEqual((await selectListingPlan({...input,allowRepeat:true}))[0].productIds.sort(),[ids[0],ids[2]].sort());
});

const groupId='12345678-1234-1234-1234-123456789012';
const targets=[{shopId:'101',groupId,freightId:'201'},{shopId:'102',groupId,freightId:'202'}];
const shops=[{id:'101',name:'一店',enabled:true},{id:'102',name:'二店',enabled:true}];
const ids=['manual:12345678','manual:23456789','manual:34567890'];
const freight=async shopId=>({items:[{id:shopId==='101'?'201':'202'}]});

test('各店独立排除已成功和未确认商品，共用同一分组的读取结果',async()=>{
  let reads=0;
  const cloud={groups:async()=>[{id:groupId}],products:async()=>{reads++;return {items:ids.map(id=>({id})),total:ids.length};}};
  const plan=await selectListingPlan({targets,shops,cloud,readFreight:freight,
    completed:[{shopId:'101',productId:ids[0],status:'success'}],
    relatedPending:[{shopId:'102',productId:ids[1]}],allowRepeat:false});
  assert.equal(reads,1);
  assert.deepEqual(new Set(plan[0].productIds),new Set([ids[1],ids[2]]));
  assert.deepEqual(new Set(plan[1].productIds),new Set([ids[0],ids[2]]));
});

test('分组分页内容改变时停止，避免上架错品',async()=>{
  const cloud={groups:async()=>[{id:groupId}],products:async({offset})=>offset===0?
    {items:ids.slice(0,2).map(id=>({id})),total:3}:{items:[{id:ids[2]}],total:4}};
  await assert.rejects(selectListingPlan({targets:targets.slice(0,1),shops,cloud,readFreight:freight,
    completed:[],relatedPending:[]}),/分组内容发生变化/);
});

test('不能选择重复店铺或其他账号的店铺',async()=>{
  assert.throws(()=>validateListingTargets([targets[0],targets[0]],{freight:true}),/店铺重复/);
  const cloud={groups:async()=>[{id:groupId}]};
  await assert.rejects(selectListingPlan({targets:[{...targets[0],shopId:'999'}],shops,cloud,
    readFreight:freight,completed:[],relatedPending:[]}),/不在当前聚水潭账号/);
});

test('边检查边上架时不等待 50 家店的运费查询，保留每店选择供执行时核实',async()=>{
  const manyTargets=Array.from({length:50},(_,i)=>({shopId:String(i+1),groupId,freightId:String(1000+i)}));
  const manyShops=manyTargets.map(row=>({id:row.shopId,name:'店'+row.shopId,enabled:true}));
  const cloud={groups:async()=>[{id:groupId}],products:async()=>({items:ids.map(id=>({id})),total:ids.length})};
  let freightReads=0;
  const plan=await selectListingPlan({targets:manyTargets,shops:manyShops,cloud,completed:[],relatedPending:[],deferFreight:true,
    readFreight:async()=>{freightReads++;throw new Error('不应提前查询');}});
  assert.equal(plan.length,50);assert.equal(freightReads,0);
  for(const row of plan)assert.equal(row.freightId,manyTargets.find(x=>x.shopId===row.shop.id).freightId);
});

test('闭环任务按店使用明确商品和版本，并保留待核对的目标',async()=>{
  const version='a'.repeat(64),libraryBase='https://example.test';
  const products=ids.map(productId=>({productId,productVersion:version}));
  const exact=[{...targets[0],products:[products[2],products[0]]},{...targets[1],products:[products[1]]}];
  const cloud={base:libraryBase,groups:async()=>[{id:groupId}],products:async()=>{throw new Error('闭环不从分组抽样');}};
  const input={targets:exact,closure:{libraryBase},shops,cloud,completed:[],relatedPending:[],readFreight:freight,
    remoteHistory:async(shopId)=>shopId==='101'?[{productId:ids[0],state:'uncertain'}]:[]};
  const plan=await selectListingPlan(input);
  assert.deepEqual(plan.map(item=>item.productIds),[[ids[2],ids[0]],[ids[1]]]);
  assert.deepEqual(plan[0].blockedProductIds,[ids[0]]);
  assert.deepEqual(plan[0].expectedVersions,{[ids[2]]:version,[ids[0]]:version});
  await assert.rejects(selectListingPlan({...input,cloud:{...cloud,base:'https://other.test'}}),/商品库地址不一致/);
});


test('预检后收到旧回执，按店铺复查，仅挡住相应商品，保留原路线',async()=>{
  const {refreshListingHistory}=await import('../src/listing-selection.js');
  const prepared={plan:shops.map(shop=>({shop,productIds:ids,blockedProductIds:[]}))};
  const history=async shop=>shop==='101'?[{productId:ids[0],state:'success'},{productId:ids[1],state:'uncertain'}]:[];
  await refreshListingHistory(prepared,history);
  assert.deepEqual(prepared.plan.map(t=>t.sharedBlockedProductIds),[[ids[0],ids[1]],[]]);
  assert.deepEqual(prepared.plan[0].blockedProductIds,[]);
  prepared.allowRepeat=true;
  await refreshListingHistory(prepared,history);
  assert.deepEqual(prepared.plan[0].sharedBlockedProductIds,[ids[1]]);
  prepared.plan[0].expectedVersions={};
  await refreshListingHistory(prepared,history);
  assert.deepEqual(prepared.plan[0].sharedBlockedProductIds,[ids[0],ids[1]]);
  await assert.rejects(refreshListingHistory(prepared,async()=>{throw new Error('回读超时');}),/回读超时/);
});

test('共享记录按库、店和商品分段，多余、重复、未知回执均不默认为可上架',async()=>{
  const {remoteListingHistory}=await import('../src/remote-listing-history.js');
  const pool=Array.from({length:1001},(_,i)=>String(12000000+i));
  const chunks=[],libraryBase='https://library.example';
  const client={listingHistory:async(_,body)=>{
    assert.equal(body.shopId,'101');assert.equal(body.libraryBase,libraryBase);
    chunks.push(body.productIds.length);
    return {items:[{productId:body.productIds[0],state:'success'}]};
  }};
  const query=remoteListingHistory({client,libraryBase});
  assert.deepEqual((await query('101',pool)).map(i=>i.productId),[pool[0],pool[1000]]);
  assert.deepEqual(chunks,[1000,1]);
  const row={productId:pool[0],state:'uncertain'};
  for(const items of [[row,row],[{...row,productId:'00000000'}],[{...row,state:'unknown'}]]){
    client.listingHistory=async()=>({items});
    await assert.rejects(query('101',pool),/格式无效/);
  }
});

test('AI 普通单和逐件清单按真实店号取默认品牌，商品与派单参数不能覆盖',async()=>{
  const version='c'.repeat(64),base='https://library.example';
  const choice={id:'7000123456789012345',name:'甲牌'},other={id:'123',name:'乙牌'};
  const input={shops,targets:targets.map(t=>({...t,shopBrand:other})),shopSettings:{101:{shopBrand:choice}},
    candidates:{[groupId]:[ids[0]]},deferFreight:true,completed:[],relatedPending:[],
    cloud:{base,groups:async()=>[{id:groupId}]}};
  for(const closure of [false,true]){
    const plan=await selectListingPlan(closure?{...input,closure:{libraryBase:base},targets:input.targets.map(t=>({...t,
      products:[{productId:ids[0],productVersion:version}]}))}:input);
    assert.deepEqual(plan.map(row=>row.shopBrand),[choice,undefined]);
    assert.deepEqual(plan.map(row=>row.productIds),[[ids[0]],[ids[0]]]);
  }
});
