import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {FeedbackOutbox,checkReports,publishReports,failedCheckReport,classifyListingIssue} from '../src/listing-feedback.js';

const groupId='12345678-1234-1234-1234-123456789012',version='a'.repeat(64),at='2026-11-22T00:00:00.000Z';
const results=[{shopId:'101',shopName:'测试店',groupId,reports:[{id:'manual:12345678',version,
  issues:['缺少必填属性：材质'],issueDetails:[{kind:'product',code:'missing_attribute',
    message:'缺少必填属性：材质',tab:'attributes',fieldId:'10'}]}]}];

test('安装服务模板缺失归为店铺设置，保留真实原因',()=>{
  assert.deepEqual(classifyListingIssue('未绑定安装服务模板'),
    {kind:'shop',code:'shop_template',message:'未绑定安装服务模板'});
});

test('检查记录包括商品版本、店铺和可定位的缺项，不包含源码上下文',()=>{
  const [record]=checkReports(results,at);
  assert.equal(record.status,'blocked');assert.equal(record.groupId,groupId);assert.equal(record.version,version);
  assert.deepEqual(record.issues,[{kind:'product',code:'missing_attribute',message:'缺少必填属性：材质',tab:'attributes',fieldId:'10'}]);
  assert.equal(checkReports([{...results[0],reports:[{...results[0].reports[0],version:''}]}]).length,0);
});

test('跨店复用已有通过标记时，不伪造目标店做过一次新的预检',()=>{
  const report={id:'manual:12345678',version,issues:[],issueDetails:[],reusedCheck:true,reusedFromShopId:'100',
    category:[{id:'11',name:'家居'}]};
  assert.deepEqual(checkReports([{shopId:'101',shopName:'目标店',groupId,reports:[report]}],at,{accountKey:'b'.repeat(64)}),[]);
});

test('逐店核实的 SKU 规则随当前店铺和商品版本回传，未知规则不能标为通过',()=>{
  const skuCheck={schemaVersion:1,categoryId:'1000008509',status:'verified',dimensions:[
    {sourceName:'尺码大小',platformName:'尺码大小',platformId:'4704',required:true,allowCustom:false,
      values:[{name:'均码',status:'standard',optionId:'38314'}],cookie:'secret'}]};
  const report={id:'manual:12345678',version,issues:[],issueDetails:[],reusedCheck:true,reusedFromShopId:'100',
    skuCheckShopId:'101',skuCheck,category:[{id:'1000008509',name:'围裙'}]};
  const [entry]=checkReports([{shopId:'101',shopName:'目标店',groupId,reports:[report]}],at,{accountKey:'b'.repeat(64)});
  assert.equal(entry.shopId,'101');assert.equal(entry.status,'ready');assert.equal(entry.skuCheck.dimensions[0].allowCustom,false);
  assert.equal(entry.skuCheck.dimensions[0].values[0].optionId,'38314');assert.doesNotMatch(JSON.stringify(entry),/secret/);
  report.skuCheck={...skuCheck,status:'unknown',dimensions:[]};
  const [unknown]=checkReports([{shopId:'101',shopName:'目标店',groupId,reports:[report]}],at);
  assert.equal(unknown.status,'unknown');assert.equal(unknown.issues[0].code,'sku_rule_unknown');
  report.skuCheckShopId='102';
  assert.deepEqual(checkReports([{shopId:'101',shopName:'目标店',groupId,reports:[report]}],at),[]);
});

test('检查异常使用已经读取的正确商品版本，无法确认时提醒且不伪造反馈',async()=>{
  const id='manual:12345678',detailCache=new Map([[id,Promise.resolve({product:{product_id:id,group_id:groupId,title:'商品'}})]]);
  const editCache=new Map([[id,Promise.resolve({version})]]);
  const failure=await failedCheckReport({productId:id,groupId,message:'读取商品失败',detailCache,editCache});
  assert.equal(failure.title,'商品');assert.equal(failure.version,version);
  assert.equal(checkReports([{...results[0],reports:[failure]}])[0].issues[0].message,'读取商品失败');
  const wrongGroup=await failedCheckReport({productId:id,groupId:'87654321-1234-1234-1234-123456789012',
    message:'读取商品失败',detailCache,editCache});
  assert.equal(wrongGroup.version,'');assert.match(wrongGroup.warnings[0],/未写回商品库/);
  assert.equal(checkReports([{...results[0],reports:[wrongGroup]}]).length,0);
  const missing=await failedCheckReport({productId:id,groupId,message:'商品库连接失败',detailCache,
    editCache:new Map([[id,Promise.reject(new Error('offline'))]])});
  assert.equal(missing.version,'');assert.match(missing.warnings[0],/未写回商品库/);
});

test('仅记录真正尝试过的上架结果；未提交和结果待确认不会报成功',()=>{
  const job={tasks:[{shopId:'101',shopName:'测试店',productId:'manual:12345678',status:'failed',attempted:false,message:'预检缺项'},
    {shopId:'101',shopName:'测试店',productId:'manual:12345678',status:'uncertain',attempted:true,message:'结果待确认 Bearer secret'}]};
  const [record]=publishReports(job,{results},at);
  assert.equal(record.status,'unknown');assert.equal(record.issues[0].kind,'platform');
  assert.doesNotMatch(record.issues[0].message,/secret/);
});

test('断网保留反馈；同步期间的新结果不会被旧批次删除',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-feedback-test-'));
  try{
    const outbox=new FeedbackOutbox(path.join(dir,'feedback')),[record]=checkReports(results,at);outbox.enqueue([record]);
    await assert.rejects(outbox.flush({request:async()=>{throw new Error('offline');}}),/offline/);
    assert.equal(outbox.read().length,1);
    const next={...record,observedAt:'2026-11-22T01:00:00.000Z',status:'ready',issues:[]};let calls=0;
    const reply=await outbox.flush({request:async(_path,{reports})=>{
      calls++;if(calls===1){assert.equal(reports[0].status,'blocked');outbox.enqueue([next]);}
      else assert.equal(reports[0].status,'ready');
      return {saved:1,stale:[],unavailable:[]};
    }});
    assert.deepEqual(reply,{stale:0,unavailable:0,clockAdjusted:0,cacheUnsupported:0});assert.equal(calls,2);assert.deepEqual(outbox.read(),[]);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('旧商品库不支持缓存时仍保存状态，并提示升级',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-feedback-legacy-'));
  try{
    const outbox=new FeedbackOutbox(path.join(dir,'feedback')),account='a'.repeat(64);
    const [record]=checkReports([{...results[0],reports:[{id:'manual:12345678',version,issues:[],issueDetails:[],
      title:'测试',category:[{id:'11',name:'家居'}],skuCheckShopId:'101',
      skuCheck:{schemaVersion:1,categoryId:'11',status:'verified',dimensions:[{
        sourceName:'款式',platformName:'款式',platformId:'1',required:false,allowCustom:true,
        values:[{name:'单件',status:'custom',optionId:null}]}]}}]}],at,{accountKey:account});
    assert.ok(record.checkCache);assert.ok(record.skuCheck);outbox.enqueue([record]);let calls=0;
    const result=await outbox.flush({request:async(_path,{reports})=>{
      calls++;if(calls===1)throw Object.assign(new Error('旧版服务器'),{status:422});
      assert.equal(Object.hasOwn(reports[0],'checkCache'),false);
      assert.equal(Object.hasOwn(reports[0],'skuCheck'),false);return {saved:1,stale:[],unavailable:[]};
    }});
    assert.equal(result.cacheUnsupported,1);assert.deepEqual(outbox.read(),[]);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
