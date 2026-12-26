import test from 'node:test';
import assert from 'node:assert/strict';
import {WatchdogWindows} from '../src/watchdog-windows.js';
import {WorkspaceTabs,savedTabProfiles} from '../src/workspace-tabs.js';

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

test('关闭标签只隐藏界面，运行任务和账号仍可恢复',()=>{
  const tabs=new WorkspaceTabs(),a={view:{webContents:{id:1}},profileId:'a'.repeat(32),workspace:{busy:true},title:'15 号'},
    b={view:{webContents:{id:2}},profileId:'b'.repeat(32),workspace:{busy:true},title:'41 号'};
  tabs.add('primary',a);tabs.add('second',b);tabs.hide('primary');
  assert.equal(tabs.snapshot().activeId,'second');
  assert.deepEqual(tabs.snapshot().tabs.map(row=>row.id),['second']);
  assert.equal(tabs.forSender(1).workspace,a.workspace);assert.equal(tabs.forProfile(a.profileId).workspace.busy,true);
  tabs.update('primary',{runningCount:3});tabs.select('primary');
  assert.equal(tabs.snapshot().tabs.find(row=>row.id==='primary').runningCount,3);
  assert.equal(tabs.forSender(2).workspace.busy,true);
});

test('关闭所有标签后可重新打开，重启时恢复可见标签',()=>{
  const tabs=new WorkspaceTabs(),a={view:{webContents:{id:1}},workspace:{busy:true},title:'15 号'},
    b={view:{webContents:{id:2}},workspace:{busy:false},title:'41 号'};
  tabs.add('primary',a);tabs.add('second',b);tabs.hide('primary');tabs.hide('second');
  assert.deepEqual(tabs.snapshot(),{activeId:'',tabs:[]});
  const empty=tabs.snapshot();tabs.select('second');assert.equal(tabs.snapshot().activeId,'second');
  tabs.restore(empty);assert.deepEqual(tabs.snapshot(),empty);
  tabs.restore({activeId:'second',tabs:[{id:'second'}]});
  assert.equal(tabs.snapshot().activeId,'second');assert.deepEqual(tabs.snapshot().tabs.map(row=>row.id),['second']);
  assert.equal(tabs.forSender(1).workspace.busy,true);
});

test('重启时只按保存的可见标签恢复比特窗口',()=>{
  const id='a'.repeat(32);
  assert.deepEqual(savedTabProfiles({tabs:[{id:'primary'},{id:id.toUpperCase(),title:'41 号'},
    {id,title:'重复'},{id:'invalid',title:'无效'}]}),[{id,name:'41 号'}]);
  assert.deepEqual(savedTabProfiles({tabs:[]}),[]);
});

test('Mac 多窗口标签只采用当前进程匹配的会话观察，迟到或换绑不串窗',()=>{
  const a='a'.repeat(32),b='b'.repeat(32),changes=[];
  const windows=new WatchdogWindows({directory:process.cwd(),processStartedAt:1,write:()=>{},onStatusChange:()=>tabs.notify()});
  const tabs=new WorkspaceTabs(state=>changes.push(state),id=>windows.status(id));
  for(const [id,number] of [[a,'15'],[b,'69']]){
    tabs.add(number,{profileId:id,title:number});windows.register(id,number);
  }
  const current=()=>changes.at(-1).tabs.map(row=>row.sessionStatus);
  windows.observe(a,'valid','2026-12-26T02:03:04Z');
  windows.observe(b,'needs_verification','2026-12-26T02:03:05Z');
  assert.deepEqual(current(),['valid','needs_verification']);
  assert.equal(windows.observe(b,'valid','2026-12-26T02:03:02Z'),false);
  assert.deepEqual(current(),['valid','needs_verification']);
  windows.observe(b,'valid','2026-12-26T02:03:12Z');assert.deepEqual(current(),['valid','valid']);
  tabs.bind('69','c'.repeat(32));assert.deepEqual(current(),['valid',undefined]);
  assert.equal(changes.at(-1).activeId,'15');
});
