import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {RemoteClient} from '../src/remote-client.js';

test('回执队列短暂排队时仍可回传，普通心跳保留较短超时',async()=>{
  const original=AbortSignal.timeout;
  // Scale elapsed time while keeping the actual request/abort behavior.
  AbortSignal.timeout=ms=>original.call(AbortSignal,Math.max(1,Math.floor(ms/100)));
  try{
    const client=new RemoteClient('https://example.test/listing-api/v1',{
      fetcher:async(_url,{signal})=>{await delay(250,undefined,{signal});return Response.json({items:[]});}
    });
    assert.deepEqual(await client.listingReceipts('test',{profileId:'x',receipts:[]}),{items:[]});
    await assert.rejects(client.heartbeat('test',{}),/远程接口连接失败/);
  }finally{AbortSignal.timeout=original;}
});
