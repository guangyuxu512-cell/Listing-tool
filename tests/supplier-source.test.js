import test from 'node:test';
import assert from 'node:assert/strict';
import {recentCarrier,supplierSkuMap} from '../src/supplier-source.js';
import {BATCH_METADATA_TTL_MS} from '../src/batch-cache.js';

test('保留中文 SKU 编码，并使用供货价而不是零售价或最高成交价',()=>{
  const rows=supplierSkuMap({itemSkuList:[{itemCode:'浴室扳手-A款',supplyPrice:'1.55',
    retailPrice:'19.90',dealPriceNinetyMax:'26.01'}]});
  assert.equal(rows['浴室扳手-A款'].supplyPrice,'1.55');
  assert.equal(rows['浴室扳手-A款'].dealPriceNinetyMax,'26.01');
});

test('缺失供货价或重复 SKU 编码时停止，不猜测价格',()=>{
  for(const itemSkuList of [[{itemCode:'A',retailPrice:'10'}],
    [{itemCode:'A',supplyPrice:'1'},{itemCode:'A',supplyPrice:'2'}]]){
    assert.throws(()=>supplierSkuMap({itemSkuList}),error=>error.code==='SOURCE_SKU_INVALID');
  }
});

test('只复用同一货源且仍在有效期内的识别结果',()=>{
  const now=1000000,evidence={code:'中文资料',foundAt:now-100,carrier:{spu:'sku-1',co:'22'}};
  assert.deepEqual(recentCarrier(evidence,'中文资料',now),{spu:'sku-1',co:'22'});
  assert.equal(recentCarrier(evidence,'其他资料',now),null);
  assert.equal(recentCarrier({...evidence,foundAt:now-BATCH_METADATA_TTL_MS},'中文资料',now),null);
  assert.equal(recentCarrier({...evidence,foundAt:now+1},'中文资料',now),null);
});
