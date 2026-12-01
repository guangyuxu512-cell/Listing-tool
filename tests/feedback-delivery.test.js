import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {FeedbackDelivery} from '../src/feedback-delivery.js';

test('商品库断线后保留反馈，恢复时只重发反馈而不重复上架',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'listing-feedback-delivery-'));
  try{
    let attempts=0;const events=[],paths=[];
    const cloud={base:'https://library.example',request:async(route,{reports})=>{
      paths.push(route);attempts++;if(attempts===1)throw new Error('offline');
      assert.equal(reports[0].productId,'manual:12345678');return {saved:1,stale:[],unavailable:[]};
    }};
    const sender={isDestroyed:()=>false,send:(channel,value)=>events.push({channel,value})};
    const delivery=new FeedbackDelivery({directoryFor:()=>directory,cloudClient:async()=>cloud,retryMs:10});
    delivery.queue(cloud,'account',[{productId:'manual:12345678',shopId:'101',stage:'check',
      observedAt:'2026-11-24T00:00:00Z'}],sender);
    const deadline=Date.now()+5000;
    while(attempts<2&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    await delivery.tail;
    assert.equal(attempts,2);assert.deepEqual(paths,['/api/v1/listing-readiness/reports','/api/v1/listing-readiness/reports']);
    assert.ok(events.some(event=>event.value.pending===true));
    assert.ok(events.some(event=>event.value.pending===false));
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
