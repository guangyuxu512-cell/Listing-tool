import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appTreeHash} from '../src/watchdog-activity.js';

test('发行目录哈希与中控看门狗中文及空文件固定向量一致，并拒绝目录链接',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-watchdog-tree-'));
  t.diagnostic('临时测试目录待交 Dot: '+root);
  fs.writeFileSync(path.join(root,'empty.txt'),Buffer.alloc(0));
  fs.writeFileSync(path.join(root,'中文.txt'),'hello','utf8');
  assert.equal(appTreeHash(root),'b7eb359bf64889e61c70f7b043fa7f07979ecbb6735d0194c98b225e5e1195c9');
  const target=path.join(root,'normal');fs.mkdirSync(target);
  fs.symlinkSync(target,path.join(root,'linked-directory'),process.platform==='win32'?'junction':'dir');
  assert.throws(()=>appTreeHash(root),/链接/);
});
