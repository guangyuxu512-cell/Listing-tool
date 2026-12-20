import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WatchdogActivity} from '../src/watchdog-activity.js';
import {requestUpdateExit,waitForUpdateCommit} from '../src/watchdog-update.js';

function fixture(){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-update-'));
  console.log('隔离更新测试',directory);
  let closes=0,pending=false;
  const executablePath=path.join(directory,'publisher.exe');
  const activity=new WatchdogActivity({directory,processStartedAt:1000,executablePath,appVersion:'0.3.63',
    executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64),pendingWork:()=>pending});
  const req={version:1,nonce:'1'.repeat(32),processId:process.pid,processStartedAt:1000,executablePath,
    from:'0.3.63',expires:30000};
  const put=(name,body)=>fs.writeFileSync(path.join(directory,'watchdog-update-'+name+'.json'),JSON.stringify(body));
  const close=(patch={},workspace={})=>{
    put('request',{...req,...patch});
    return requestUpdateExit({directory,activity,workspaces:()=>[workspace],close:()=>++closes,now:()=>1000});
  };
  return {directory,activity,close,put,req,setPending:value=>pending=value,count:()=>closes};
}

test('same process and fresh idle proof required, new work is fenced before close',()=>{
  const f=fixture();
  for(const patch of [{nonce:['1'.repeat(32)]},{processId:-1},{processStartedAt:1001},{from:'0.3.60'},{expires:999},{nonce:'no'},{executablePath:'wrong'}])
    assert.equal(f.close(patch),false);
  const release=f.activity.begin();
  assert.equal(f.close(),false);
  release();
  for(const workspace of [{busy:true},{hasUnstagedFeedback:true}])assert.equal(f.close({},workspace),false);
  f.setPending(true);assert.equal(f.close(),false);
  f.setPending(false);assert.equal(f.close(),true);
  assert.throws(()=>f.activity.begin(),{code:'WATCHDOG_UPDATING'});
  assert.equal(f.close(),false);assert.equal(f.count(),1);
});
test('unconfirmed results or failed checkpoint never allow close',()=>{
  const f=fixture();f.activity.begin()(true);
  assert.equal(f.close(),false);
  const g=fixture();g.activity.write=()=>{throw Error('write');};
  assert.equal(g.close(),false);assert.equal(g.count(),0);
});
test('new launch never touches business state before its exact commit',async()=>{
  const f=fixture(),appRoot=path.join(f.directory,'resources','app');
  fs.mkdirSync(appRoot,{recursive:true});
  fs.writeFileSync(path.join(appRoot,'package.json'),JSON.stringify({name:'jushuitan-douyin-publisher',
    version:'0.3.63',siyuWatchdogUpdate:1,main:'dist/main.cjs'}));
  let t=0;const start=()=>waitForUpdateCommit({directory:f.directory,appRoot,executablePath:f.req.executablePath,
    id:f.req.nonce,appVersion:'0.3.63',now:()=>t,sleep:async()=>{t+=10000;}});
  const activity=fs.readFileSync(f.activity.file);
  assert.equal(await start(),false);
  const ready=JSON.parse(fs.readFileSync(path.join(f.directory,'watchdog-update-ready.json')));
  for(const patch of [{nonce:'a'.repeat(32)},{processId:0},{appVersion:'0.3.62'}]){
    f.put('commit',{...ready,...patch});assert.equal(await start(),false);
  }
  f.put('commit',ready);assert.equal(await start(),true);
  assert.deepEqual(fs.readFileSync(f.activity.file),activity);
});
