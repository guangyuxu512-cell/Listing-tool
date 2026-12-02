import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceTabs} from '../src/workspace-tabs.js';

test('一个窗口的多个比特标签独立，切换不停止或替换工作区',()=>{
  const changes=[],tabs=new WorkspaceTabs(value=>changes.push(value));
  const a={view:{webContents:{id:1}},profileId:'a'.repeat(32),workspace:{busy:true},title:'15 号'};
  const b={view:{webContents:{id:2}},profileId:'b'.repeat(32),workspace:{busy:true},title:'41 号'};
  tabs.add('primary',a);tabs.add('second',b);tabs.update('primary',{shopCount:20,runningCount:10});
  assert.equal(tabs.select('second').workspace,b.workspace);
  assert.equal(tabs.forSender(1).workspace,a.workspace);assert.equal(a.workspace.busy,true);
  assert.equal(tabs.select('primary').workspace,a.workspace);assert.equal(b.workspace.busy,true);
  assert.equal(tabs.snapshot().tabs.find(row=>row.id==='primary').runningCount,10);
  assert.throws(()=>tabs.add('third',b),/已添加/);
  assert.throws(()=>tabs.bind('second',a.profileId),/已添加/);
  assert.ok(changes.length>=4);
});
