import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {listingLog,logSavedItem} from '../src/listing-log.js';
import {WatchdogWindows} from '../src/watchdog-windows.js';
import {ReceiptDelivery} from '../src/receipt-delivery.js';

test('logging preserves submitted uncertainty, shop identity, worker parent and receipt isolation',async t=>{
  const root=mkdtempSync(join(tmpdir(),'listing-logs-'));
  const previous=process.env.SIYU_GUARD_DATA_ROOT;
  process.env.SIYU_GUARD_DATA_ROOT=root;
  t.after(()=>{
    if(previous===undefined)delete process.env.SIYU_GUARD_DATA_ROOT;
    else process.env.SIYU_GUARD_DATA_ROOT=previous;
    rmSync(root,{recursive:true,force:true});
  });
  const deviceId=randomUUID(),dir=join(root,'execution-v1'),profileId='b'.repeat(32);
  mkdirSync(dir);
  const record={shopId:'122',productId:'123456789',status:'uncertain',message:'private-marker'};
  const job={id:randomUUID(),parentJobId:randomUUID(),receiptScope:{profileId}};
  const log=listingLog(job,record);
  assert.equal(log('listing','start'),false);
  writeFileSync(join(dir,'route.json'),JSON.stringify({version:1,deviceId}));
  log('image','failed','network');
  logSavedItem(log,{status:'queued',itemRetry:{attempts:1}});
  log('submit','ack');
  logSavedItem(log,record);
  logSavedItem(listingLog(job,{...record,shopId:'234'}),{status:'success'});
  const windows=new WatchdogWindows({directory:root,processStartedAt:10,write:()=>{}});
  windows.register(profileId,'private-marker');
  windows.observe(profileId,'needs_verification','2026-12-01T12:00:00Z');
  windows.observe(profileId,'needs_verification','2026-12-01T12:01:00Z');
  const data={executionId:job.parentJobId,productId:record.productId,jstShopId:record.shopId,
    receiptId:'a'.repeat(64),revision:1};
  const file=join(root,'out.json');
  writeFileSync(file,'{}');
  const delivery=new ReceiptDelivery({});
  const entries=[{data,file,key:data.receiptId+'-1'}];
  await assert.rejects(delivery.deliver({listingReceipts:async()=>{throw Error('lost');}},'private-marker',profileId,entries));
  await delivery.deliver({listingReceipts:async()=>({items:[{...data,status:'duplicate'}]})},'private-marker',profileId,entries);
  const db=new DatabaseSync(join(dir,deviceId,'listing-tool-logs-v1.sqlite3'));
  try{
    const rows=db.prepare('SELECT payload FROM pending ORDER BY rowid').all();
    assert.ok(!JSON.stringify(rows).includes('private-marker'));
    const logs=rows.map(row=>JSON.parse(row.payload));
    assert.deepEqual(logs.map(item=>item.eventType),
      ['execution.failed','execution.retry','execution.ack','execution.pending','execution.ok',
        'execution.verify','execution.pending','execution.ack']);
    assert.equal(logs[3].shopId,'122');
    assert.equal(logs[4].shopId,'234');
    assert.ok(logs.every(row=>row.windowId===profileId));
    assert.ok(logs.filter(item=>item.step!=='session').every(row=>row.taskId===job.parentJobId));
    assert.equal(record.status,'uncertain');
  }finally{db.close();}
});
