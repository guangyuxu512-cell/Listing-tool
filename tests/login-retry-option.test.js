import test from 'node:test';
import assert from 'node:assert/strict';
import {legacyRenderRetryProfile,loginMaintenanceRequested} from '../src/login-retry-option.js';

test('旧登录补偿只能指定一个完整比特窗口标识',()=>{
  const a='a'.repeat(32),b='b'.repeat(32),arg=id=>'--recover-background-login='+id;
  assert.equal(legacyRenderRetryProfile(['app',arg(a)]),a);
  assert.equal(legacyRenderRetryProfile(['app',arg(a.toUpperCase())]),a);
  assert.equal(legacyRenderRetryProfile(['app']), '');
  assert.equal(legacyRenderRetryProfile(['app',arg('')]), '');
  assert.equal(legacyRenderRetryProfile(['app',arg(a.slice(1))]), '');
  assert.equal(legacyRenderRetryProfile(['app',arg(a),arg(b)]), '');
  assert.equal(legacyRenderRetryProfile(['app',arg(a),arg(a)]), '');
  assert.equal(legacyRenderRetryProfile(['app',arg(a),'--recover-background-login']), '');
  assert.equal(loginMaintenanceRequested(['app']),false);
  for(const value of ['--recover-background-login','--recover-background-login=','--recover-background-login-other',arg(a)])
    assert.equal(loginMaintenanceRequested(['app',value]),true);
});
