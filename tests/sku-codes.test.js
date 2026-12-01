import test from 'node:test';
import assert from 'node:assert/strict';
import {fillMissingSkuCodes} from '../src/sku-codes.js';

function fixture(){
  return {snapshot:{skus:[{specIds:['red','one'],merchantCode:''},
    {specIds:['blue','one'],merchantCode:'中文-货号'},
    {specIds:['white','one'],merchantCode:''}]},payload:{upsertDouYinData:{code:'old',skuInfo:{goodsSkuDetail:[
      {itemNo:'RUU-001',realItemNo:'RUU-001',price:1,quantity:3},
      {itemNo:'中文-货号',realItemNo:'中文-货号',price:2,quantity:4},
      {itemNo:'RUU-003',realItemNo:'RUU-003',price:3,quantity:5}]}}}};
}

test('缺失编码按商品及规格稳定生成，原有中文编码、价格、库存不变',()=>{
  const a=fixture(),b=fixture(),other=fixture(),before=structuredClone(a.snapshot);
  fillMissingSkuCodes(a.payload,a.snapshot,'manual:11111111');
  fillMissingSkuCodes(b.payload,b.snapshot,'manual:11111111');
  fillMissingSkuCodes(other.payload,other.snapshot,'manual:22222222');
  const rows=a.payload.upsertDouYinData.skuInfo.goodsSkuDetail;
  assert.match(rows[0].itemNo,/^RUU-[a-f0-9]{24}$/);
  assert.equal(rows[0].itemNo,b.payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].itemNo);
  assert.notEqual(rows[0].itemNo,other.payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].itemNo);
  assert.notEqual(rows[0].itemNo,rows[2].itemNo);
  assert.equal(rows[0].realItemNo,rows[0].itemNo);
  assert.match(rows[0].baseSkuId,/^[A-F0-9]{32}$/);
  assert.equal(rows[0].baseSkuId,b.payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].baseSkuId);
  assert.notEqual(rows[0].baseSkuId,other.payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].baseSkuId);
  assert.notEqual(rows[0].baseSkuId,rows[2].baseSkuId);
  assert.equal(rows[1].itemNo,'中文-货号');assert.equal(rows[1].realItemNo,'中文-货号');
  assert.deepEqual(rows.map(({price,quantity})=>({price,quantity})),[
    {price:1,quantity:3},{price:2,quantity:4},{price:3,quantity:5}]);
  assert.equal(a.payload.upsertDouYinData.code,rows.map(row=>row.itemNo).join('|'));
  assert.deepEqual(a.snapshot,before);
});

test('不能确认商品或规格时不生成编码，也不允许不同规格生成同一编码',()=>{
  const a=fixture();assert.throws(()=>fillMissingSkuCodes(a.payload,a.snapshot,''),/无法生成商家编码/);
  const b=fixture();b.snapshot.skus[2].specIds=['red','one'];const before=structuredClone(b.payload);
  assert.throws(()=>fillMissingSkuCodes(b.payload,b.snapshot,'manual:11111111'),/商家编码.*冲突/);
  assert.deepEqual(b.payload,before);
  const c=fixture();c.snapshot.skus[0].specIds=[];
  assert.throws(()=>fillMissingSkuCodes(c.payload,c.snapshot,'manual:11111111'),/无法生成商家编码/);
});
