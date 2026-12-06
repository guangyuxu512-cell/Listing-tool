import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {writeJournal} from '../src/journal-store.js';
import {unresolvedJob} from '../src/watchdog-recovery-scan.js';
import {validateListingTargets,selectListingPlan} from '../src/listing-selection.js';

const account='a'.repeat(64), executionId='12345678-1234-1234-1234-123456789abc';
const product='manual:12345678',base='https://library.example';
const group='12345678-1234-1234-1234-123456789012';
const scope={profileId:'b'.repeat(32),workerId:'c'.repeat(32),libraryBase:base,
  relayBase:'https://relay.example/listing-api/v1',source:'desktop'};
const receiptId=createHash('sha256').update([executionId,base,'101',product].join('\0')).digest('hex');
function fixture(){
  // Keep synthetic output for the Dot inventory.
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-receipt-integrity-'));
  const dir=path.join(root,'account-jobs',account);fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'publisher-job.json'),out=path.join(dir,'listing-receipts',receiptId+'-2.json');
  const job={id:executionId,accountKey:account,status:'finished',saleType:0,receiptScope:scope,
    tasks:[{status:'success',shopId:'101',productId:product,groupId:group,productVersion:'v1',
      receiptSubmittedAt:'2026-12-06T00:00:00Z',progressId:'progress-1',result:{productId:'3800000000000000001'},
      receiptSku:{skuCount:1,skuInputs:[{specIds:['v1'],librarySkuId:'sku-1',merchantCodeDigest:'d'.repeat(64)}]}}]};
  return {file,out,job};
}

test('corrupt or conflicting existing receipts never compact the actual job evidence',()=>{
  const good=fixture();writeJournal(good.file,good.job);
  const valid=JSON.parse(fs.readFileSync(good.out,'utf8'));
  const variants=[{}, {scope}, {scope,data:{}},
    {...valid,data:{...valid.data,receiptId:'f'.repeat(64)}},
    {...valid,data:{...valid.data,libraryBase:'https://other.example'}},
    {...valid,data:{...valid.data,revision:1}},
    {...valid,scope:{...scope,workerId:'d'.repeat(32)}},
    {...valid,data:{...valid.data,skuInputs:[]}}];
  for(const variant of variants){
    const f=fixture();fs.mkdirSync(path.dirname(f.out),{recursive:true});fs.writeFileSync(f.out,JSON.stringify(variant));
    writeJournal(f.file,f.job);
    const saved=JSON.parse(fs.readFileSync(f.file,'utf8'));
    assert.equal(saved.tasks[0].receipt.staged,0);
    assert.equal(saved.tasks[0].receiptSku.skuInputs[0].librarySkuId,'sku-1');
    assert.equal(unresolvedJob(saved),true);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.out,'utf8')),variant);
  }
});

test('matching receipt preserves the originally staged timestamp across replay',()=>{
  const f=fixture(),first=structuredClone(f.job);writeJournal(f.file,first);
  const original=fs.readFileSync(f.out,'utf8');writeJournal(f.file,f.job);
  assert.deepEqual(f.job.tasks[0].receipt,{staged:2});
  assert.equal(f.job.tasks[0].receiptSku,undefined);
  assert.equal(fs.readFileSync(f.out,'utf8'),original);
});

test('回执暂存后记录持续写盘失败时，保留旧任务和已暂存的回执',()=>{
  const f=fixture(),pending=structuredClone(f.job);
  pending.status='running';pending.tasks[0].status='watching';delete pending.tasks[0].result;
  writeJournal(f.file,pending);
  const original=fs.readFileSync(f.file,'utf8');let attempts=0;
  assert.throws(()=>writeJournal(f.file,f.job,{sleep:()=>{},write:()=>{
    attempts++;throw Object.assign(new Error('模拟写盘失败'),{code:'EPERM'});
  }}),{code:'EPERM'});
  assert.equal(attempts,4);assert.equal(fs.readFileSync(f.file,'utf8'),original);
  const saved=JSON.parse(original),receipt=JSON.parse(fs.readFileSync(f.out,'utf8'));
  assert.equal(saved.tasks[0].status,'watching');assert.ok(saved.tasks[0].receiptSku);
  assert.equal(unresolvedJob(saved),true);assert.equal(receipt.data.status,'vendor_success');
  assert.equal(receipt.data.skuInputs[0].librarySkuId,'sku-1');
});

test('an unrepresentable terminal receipt keeps the full task and blocks idle',()=>{
  for(const alter of [job=>{job.tasks[0].shopId='0123';},job=>{job.tasks[0].productId='manual:'+'1'.repeat(129);},
    job=>{delete job.tasks[0].progressId;}]){
    const f=fixture();alter(f.job);writeJournal(f.file,f.job);
    const saved=JSON.parse(fs.readFileSync(f.file,'utf8'));
    assert.equal(unresolvedJob(saved),true);assert.ok(saved.tasks[0].receiptSku);
  }
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success'}]}),false,'old jobs without a receipt scope remain compatible');
});

test('listing targets reject identifiers the relay cannot represent before writing',async()=>{
  assert.throws(()=>validateListingTargets([{shopId:'0123',groupId:group}]),/选择商品库分组/);
  const productId='manual:'+'1'.repeat(129);
  await assert.rejects(selectListingPlan({targets:[{shopId:'101',groupId:group,freightId:'1'}],
    candidates:{[group]:[productId]},shops:[{id:'101',name:'shop',enabled:true}],
    cloud:{groups:async()=>[{id:group}]},readFreight:async()=>({items:[{id:'1'}]}),
    completed:[],relatedPending:[]}),/商品 ID 无效/);
});
