import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeDiagnosticMarker} from '../src/watchdog-diagnostic.js';

function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-diagnostic-test-'));
  const appRoot=path.join(root,'resources','app'),data=path.join(root,'userData');
  fs.mkdirSync(path.join(appRoot,'dist'),{recursive:true});fs.mkdirSync(data);
  fs.writeFileSync(path.join(root,'publisher.exe'),'test executable');
  fs.writeFileSync(path.join(appRoot,'package.json'),JSON.stringify({name:'jushuitan-douyin-publisher',version:'0.3.47',
    main:'dist/main.cjs',siyuWatchdogDiagnostic:1}));
  fs.writeFileSync(path.join(appRoot,'dist','main.cjs'),'test application');
  const protectedFiles=['watchdog-activity.json','watchdog-windows.json','publisher-state.json','publisher-job.json'];
  for(const file of protectedFiles)fs.writeFileSync(path.join(data,file),'original-'+file);
  return {root,appRoot,data,protectedFiles,args:{directory:data,appRoot,executablePath:path.join(root,'publisher.exe'),
    appVersion:'0.3.47',processId:123,processStartedAt:12345}};
}

test('诊断身份独立写入，不改原活动、窗口和任务记录',()=>{
  const f=fixture(),before=f.protectedFiles.map(file=>fs.readFileSync(path.join(f.data,file)));
  const marker=writeDiagnosticMarker(f.args);
  assert.equal(marker.version,1);assert.equal(marker.mode,'diagnostic');assert.equal(marker.processId,123);
  assert.match(marker.executableSha256,/^[a-f0-9]{64}$/);assert.match(marker.appTreeSha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.data,'watchdog-diagnostic.json'),'utf8')),marker);
  for(const [i,file] of f.protectedFiles.entries())assert.deepEqual(fs.readFileSync(path.join(f.data,file)),before[i]);
});

test('发行身份不匹配时不产生诊断身份，不改业务记录',()=>{
  const f=fixture();
  assert.throws(()=>writeDiagnosticMarker({...f.args,appVersion:'0.3.46'}),/发行版本无效/);
  assert.equal(fs.existsSync(path.join(f.data,'watchdog-diagnostic.json')),false);
  for(const file of f.protectedFiles)assert.equal(fs.readFileSync(path.join(f.data,file),'utf8'),'original-'+file);
});

test('旧版或未声明诊断能力的程序不能建立诊断身份',()=>{
  const f=fixture(),file=path.join(f.appRoot,'package.json'),pkg=JSON.parse(fs.readFileSync(file,'utf8'));
  for(const value of [undefined,true,'1',0]){
    if(value===undefined)delete pkg.siyuWatchdogDiagnostic;else pkg.siyuWatchdogDiagnostic=value;
    fs.writeFileSync(file,JSON.stringify(pkg));
    assert.throws(()=>writeDiagnosticMarker(f.args),/发行版本无效/);
    assert.equal(fs.existsSync(path.join(f.data,'watchdog-diagnostic.json')),false);
  }
});
