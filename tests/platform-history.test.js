import test from 'node:test';
import assert from 'node:assert/strict';
import {applyPlatformHistory,readPlatformHistory} from '../src/platform-history.js';
import {checkReports,classifyListingIssue} from '../src/listing-feedback.js';

const version='a'.repeat(64),productId='manual:12345678',shopId='101',groupId='12345678-1234-1234-1234-123456789012';
const previous={productId,shopId,groupId,version,stage:'publish',status:'failed',stale:false,
  issues:[{kind:'platform',message:'上架失败：商品创建失败: 类目属性填写不完整，请补充：生产企业名称 FAQ: [链接已隐藏]'}]};
const base=()=>({id:productId,version,issues:[],issueDetails:[],warnings:[]});

test('同店同版本的真实平台缺项进入预检并定位对应属性',()=>{
  const report=applyPlatformHistory(base(),[previous],{shopId,groupId,
    properties:[{property_id:'2685',property_name:'生产企业名称',required:false}]});
  assert.match(report.issues.join(''),/生产企业名称/);
  assert.deepEqual(report.issueDetails,[{kind:'product',code:'missing_attribute',message:'平台上次要求补充：生产企业名称',
    tab:'attributes',fieldId:'2685'}]);
  const [feedback]=checkReports([{shopId,shopName:'测试店',groupId,reports:[report]}]);
  assert.equal(feedback.status,'blocked');assert.equal(feedback.issues[0].fieldId,'2685');
  assert.equal(classifyListingIssue(previous.issues[0].message).kind,'product');
});

test('商品已更改、其他店铺、旧结果或临时故障不沿用历史缺项',()=>{
  for(const old of [{...previous,version:'b'.repeat(64)},{...previous,stale:true},{...previous,shopId:'102'},
    {...previous,groupId:'87654321-1234-1234-1234-123456789012'},{...previous,status:'success'},
    {...previous,issues:[{message:'素材下载失败，请重新上传'}]}]){
    const report=applyPlatformHistory(base(),[old],{shopId,groupId});assert.deepEqual(report.issues,[]);
  }
});

test('重复的已有缺项不增加，查询按接口上限分批',async()=>{
  const existing=base();existing.issues.push('缺少必填属性：生产企业名称');
  applyPlatformHistory(existing,[previous],{shopId,groupId});assert.equal(existing.issues.length,1);
  const sizes=[],cloud={request:async(_path,body)=>{sizes.push(body.productIds.length);return {reports:[]};}};
  assert.deepEqual(await readPlatformHistory(cloud,Array.from({length:401},(_,i)=>String(10000000+i))),[]);
  assert.deepEqual(sizes,[200,200,1]);
  await assert.rejects(readPlatformHistory({request:async()=>({})},[productId]),/格式无效/);
  let stopped=false,calls=0;
  await assert.rejects(readPlatformHistory({request:async()=>{calls++;stopped=true;return {reports:[]};}},
    Array.from({length:401},(_,i)=>String(10000000+i)),{cancelled:()=>stopped}),/已停止/);
  assert.equal(calls,1);
});

test('同店同版本的真实价格比例和部分 SKU 图失败可提前反馈，绝不修改商品',()=>{
  const price={...previous,issues:[{message:'商品创建失败: 该商品各SKU售卖价，最高价需在最低价的2.5倍以内，请修改后再提交。'}]};
  const image={...previous,issues:[{message:'聚水潭未成功（5000）：由于平台接口限制，sku图无法部分上传，请补全sku图或清空sku图后上架'}]};
  const original=JSON.stringify([price,image]);
  const report=applyPlatformHistory(base(),[price,image],{shopId,groupId});
  assert.equal(report.issueDetails.find(issue=>issue.code==='sku_price_ratio').tab,'sku');
  assert.match(report.issues.join(''),/2\.5 倍/);
  assert.equal(report.issueDetails.find(issue=>issue.code==='sku_images_partial').tab,'sku');
  assert.equal(JSON.stringify([price,image]),original);
  assert.equal(classifyListingIssue(price.issues[0].message).code,'sku_price_ratio');
  assert.equal(classifyListingIssue(image.issues[0].message).code,'sku_images_partial');
  assert.equal(classifyListingIssue('上架失败：图片审核中，平台审核较慢').code,'image_review_pending');
  for(const row of [{...price,version:'b'.repeat(64)},{...image,shopId:'102'},{...price,status:'unknown'}])
    assert.deepEqual(applyPlatformHistory(base(),[row],{shopId,groupId}).issues,[]);
});
