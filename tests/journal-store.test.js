import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeJournal,replaceJournal} from '../src/journal-store.js';
import {carrierPendingInAccount} from '../src/account-journal.js';

test('任务记录写入失败时保留已保存的结果',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-journal-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'job.json');
  writeJournal(file,{tasks:[{shopId:'1',productId:'2',status:'uncertain'}]});
  const invalid={};invalid.self=invalid;
  assert.throws(()=>writeJournal(file,invalid));
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{tasks:[{shopId:'1',productId:'2',status:'uncertain'}]});
  writeJournal(file,{tasks:[{shopId:'1',productId:'2',status:'success'}]});
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).tasks[0].status,'success');
});

test('待确认索引在同长度任务记录替换后立即刷新',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-pending-index-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'publisher-job.json');
  const record=spu=>({tasks:[{status:'uncertain',carrier:{spu,co:'222'}}]});
  const first=JSON.stringify(['111','222']),second=JSON.stringify(['333','222']);
  assert.equal(carrierPendingInAccount(directory,first),false);
  writeJournal(file,record('111'));
  assert.equal(carrierPendingInAccount(directory,first),true);
  assert.equal(carrierPendingInAccount(directory,second),false);
  writeJournal(file,record('333'));
  assert.equal(carrierPendingInAccount(directory,first),false);
  assert.equal(carrierPendingInAccount(directory,second),true);
  fs.writeFileSync(file,'invalid');
  assert.throws(()=>carrierPendingInAccount(directory,second),SyntaxError);
});

test('暂时占用时只重试同一本地记录的原子写入',()=>{
  let attempts=0;const waits=[],writes=[];
  const write=(file,data,options)=>{
    attempts++;writes.push({file,data,options});
    if(attempts<=3)throw Object.assign(new Error('占用'),{code:attempts===2?'EBUSY':'EPERM'});
  };
  replaceJournal('journal.json','{"status":"watching"}',{write,sleep:ms=>waits.push(ms)});
  assert.equal(attempts,4);assert.deepEqual(waits,[20,40,60]);
  assert.equal(new Set(writes.map(row=>row.data)).size,1);
  assert.ok(writes.every(row=>row.file==='journal.json'&&row.options.mode===0o600));
});

test('真实原子替换暂时被拒绝后保留并写入同一份任务',t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-journal-retry-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'publisher-job.json');
  writeJournal(file,{tasks:[{status:'submitting',progressId:'p1'}]});
  const resolved=fs.realpathSync(file),original=fs.renameSync;let attempts=0;
  fs.renameSync=(source,target)=>{
    if(target===resolved&&++attempts<=2)throw Object.assign(new Error('模拟文件占用'),{code:'EPERM'});
    return original(source,target);
  };
  try{writeJournal(file,{tasks:[{status:'watching',progressId:'p1'}]});}
  finally{fs.renameSync=original;}
  assert.equal(attempts,3);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{tasks:[{status:'watching',progressId:'p1'}]});
});

test('持续占用或其他写盘错误不会无限重试',()=>{
  for(const code of ['EPERM','ENOSPC']){
    let attempts=0;const waits=[];
    const write=()=>{attempts++;throw Object.assign(new Error('写盘失败'),{code});};
    assert.throws(()=>replaceJournal('journal.json','{}',{write,sleep:ms=>waits.push(ms)}),{code});
    assert.equal(attempts,code==='EPERM'?4:1);
    assert.deepEqual(waits,code==='EPERM'?[20,40,60]:[]);
  }
});
