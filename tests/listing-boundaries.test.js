import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {submitListing} from '../src/listing-submission.js';
import {waitForListingResult} from '../src/listing-outcome.js';

function submission(t,overrides={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-boundary-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const events=[],record={},carrier={spu:'spu',co:'co',id:'old'};
  const api={upsert:async()=>events.push('upsert'),
    platform:async()=>({id:'new',itemSpuId:'spu',itemCoId:'co',categoryData:['11']}),
    submit:async()=>{events.push('submit');return {progressId:'progress'};},
    progress:async()=>({progressInfo:[{isEnd:true,successInfo:{productId:'posted'}}]})};
  const input={api,directory,target:{shop:{id:'1'}},record,carrier,lease:{release:{beginWrite:async()=>events.push('lease')}},
    sourceBase:{id:'old',title:'original'},payload:{product:{},upsertDouYinData:{newProductFormat:{}}},
    category:[{id:'11'}],brand:{brandId:'6',brandName:'无品牌'},save:()=>events.push(record.status),
    isStopped:()=>false,now:()=>0,sleep:async()=>{},onProgress:()=>{},...overrides};
  return {input,events,record,directory};
}

test('提交边界先保存原资料，再更新、校验并提交一次',async t=>{
  const {input,events,record,directory}=submission(t);
  const result=await submitListing(input);
  assert.equal(result.productId,'posted');
  assert.deepEqual(events,['upserting','lease','upsert','submitting','submit','watching']);
  assert.equal(record.progressId,'progress');assert.equal(input.payload.product.id,'new');
  const files=fs.readdirSync(path.join(directory,'backups'));assert.equal(files.length,1);
  const backup=JSON.parse(fs.readFileSync(path.join(directory,'backups',files[0]),'utf8'));
  assert.equal(backup.source.title,'original');assert.equal(backup.carrier.spu,'spu');
});

test('资料写入后无法确认时保留待确认状态，不提交或重发',async t=>{
  const {input,events}=submission(t);
  input.api.platform=async()=>{throw new Error('读取失败');};
  await assert.rejects(submitListing(input),error=>error.uncertain===true&&/复核失败/.test(error.message));
  assert.deepEqual(events,['upserting','lease','upsert']);
});

test('已提交任务轮询失败时保留待确认，不触发任何写入',async()=>{
  let reads=0;
  await assert.rejects(waitForListingResult({api:{progress:async()=>{reads++;throw Object.assign(new Error('请求频繁'),{code:'VENDOR_PAUSE'});}},
    progressId:'progress',shopId:'1',now:()=>0,sleep:async()=>{},onProgress:()=>{}}),
    error=>error.uncertain===true&&error.code==='VENDOR_PAUSE');
  assert.equal(reads,1);
});
