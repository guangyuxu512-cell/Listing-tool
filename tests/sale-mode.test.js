import test from 'node:test';
import assert from 'node:assert/strict';
import {applySaleType} from '../src/sale-mode.js';

test('将用户选择的上架方式应用于上架请求和平台资料',()=>{
  for(const mode of [0,1,2]){
    const payload={saleType:0,upsertDouYinData:{saleType:0,unchanged:'value'},product:{id:'item'}};
    const result=applySaleType(payload,mode);
    assert.equal(result.saleType,mode);assert.equal(result.upsertDouYinData.saleType,mode);
    assert.equal(result.upsertDouYinData.unchanged,'value');assert.equal(result.product.id,'item');
  }
});

test('禁止未选择或无效的上架方式',()=>{
  for(const value of [undefined,null,'0',3,-1])
    assert.throws(()=>applySaleType({upsertDouYinData:{}},value),/请选择上架方式/);
});
