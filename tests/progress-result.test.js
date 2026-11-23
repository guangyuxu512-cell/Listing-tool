import test from 'node:test';
import assert from 'node:assert/strict';
import {readProgress} from '../src/progress.js';

test('平台自动修复后返回商品 ID 时，旧错误文字不能覆盖成功结果',()=>{
  const value=readProgress({progressInfo:[{isEnd:true,exceptionStatus:false,
    errorMsg:'主图不能重复；已自动处理并重新上架成功',successInfo:{productId:'123456789',link:'https://example.test/p'}}]});
  assert.equal(value.state,'success');assert.equal(value.result.productId,'123456789');
});
test('失败标记和成功信息冲突时必须继续查日志，不能猜测结果',()=>{
  const value=readProgress({progressInfo:[{isEnd:true,exceptionStatus:true,errorMsg:'失败',successInfo:{productId:'123456789'}}]});
  assert.equal(value.state,'unresolved');
});
