import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('第二次启动不能让更新检查、诊断或登录维护进程开启普通任务窗口',()=>{
  const source=fs.readFileSync(new URL('../src/main.js',import.meta.url),'utf8');
  const handler=source.match(/app\.on\('second-instance',\([^)]*\)=>\{[\s\S]*?\n\}\);/);
  assert.ok(handler,'second-instance handler missing');
  for(const [diagnosticOnly,loginMaintenance,expected,update,argv=[]] of [
    [true,false,0],[false,true,0],[false,false,1],[false,false,0,{check:true}],
    [false,false,0,null,['--watchdog-check-update='+'1'.repeat(32)]],
    [false,false,0,null,['--watchdog-update='+'2'.repeat(32),'--watchdog-review']]
  ]){
    let callback,created=0;
    const app={on:(name,fn)=>{assert.equal(name,'second-instance');callback=fn;}};
    const register=new Function('app','process','diagnosticOnly','loginMaintenance','rootWindow','rootStore','showWindow','createWindow',
      'update',handler[0]);
    register(app,{env:{}},diagnosticOnly,loginMaintenance,null,{},()=>{},()=>{created++;},update);callback({},argv);
    assert.equal(created,expected);
  }
});
