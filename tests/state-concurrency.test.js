import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {StateStore} from '../src/state.js';

test('设置更新已排队时不能按旧配置派发，完成或失败后恢复可读',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-state-queue-'));
  const store=new StateStore(root,{isEncryptionAvailable:()=>false});
  let release;store.pending=new Promise(resolve=>{release=resolve;});
  const update=store.update(state=>{state.vendor.profileId='new-profile';});
  assert.throws(()=>store.readCurrent(),error=>error.code==='STATE_UPDATE_PENDING'&&/正在更新/.test(error.message));
  release();await update;assert.equal(store.readCurrent().vendor.profileId,'new-profile');
  store.file=path.join(root,'missing','publisher-state.json');
  await assert.rejects(store.update(state=>{state.vendor.profileId='not-saved';}));
  assert.equal(store.readCurrent().vendor.profileId,'new-profile');
});
