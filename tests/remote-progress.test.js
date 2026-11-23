import test from 'node:test';
import assert from 'node:assert/strict';
import {verificationProgress} from '../src/remote-progress.js';

test('远程任务显示验证和限频等待，同时保留原来的进度',()=>{
  const progress={phase:'check',shopId:'101',completed:12,total:128};
  assert.deepEqual(verificationProgress(progress,'cooldown'),
    {...progress,current:'聚水潭限频，等待后自动继续'});
  assert.deepEqual(verificationProgress(progress,'resolved'),
    {...progress,current:'验证完成，继续处理'});
  assert.equal(verificationProgress(progress,'unknown'),null);
});
