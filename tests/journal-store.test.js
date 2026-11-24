import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeJournal} from '../src/journal-store.js';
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
