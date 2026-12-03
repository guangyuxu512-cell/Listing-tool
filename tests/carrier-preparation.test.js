import test from 'node:test';
import assert from 'node:assert/strict';
import {CarrierPreparation} from '../src/carrier-preparation.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('准备在后台运行，取消时等待只读请求结束并关闭连接',async()=>{
  let started,ended,closed=0;
  const entered=new Promise(resolve=>{started=resolve;});
  const left=new Promise(resolve=>{ended=resolve;});
  const states=[];
  const worker=new CarrierPreparation({getAuth:async()=>({accountKey:'account'}),directoryFor:()=>'.',
    openTransport:async()=>({live:true,api:{},close:()=>closed++}),onChange:value=>states.push(value),
    makeCatalog:()=>({snapshot:()=>[{spu:'cached',co:'1'}],refresh:async(_api,{signal})=>{
      started();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));ended();return [];
    }})});
  worker.start();await entered;assert.equal(worker.status().preparing,true);assert.equal(worker.status().ready,1);
  await worker.stop();await left;assert.equal(closed,1);assert.equal(worker.status().preparing,false);
  assert.equal(worker.status().ready,1);assert.ok(states.some(state=>state.preparing));
});

test('浏览器关闭时仍可通过直连准备货源，关闭准备器后停止运行',async()=>{
  let scans=0,closed=0;
  const worker=new CarrierPreparation({getAuth:async()=>({accountKey:'account'}),directoryFor:()=>'.',
    openTransport:async()=>({live:false,api:{},close:()=>closed++}),
    makeCatalog:()=>({snapshot:()=>[],refresh:async()=>{scans++;return [];}})});
  worker.start();await worker.active.promise;
  assert.equal(scans,1);assert.equal(closed,1);
  await worker.close();worker.start();assert.equal(worker.active,null);
});

test('首次上架只等待第一页候选资料，不等待完整资料扫描',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'first-carrier-page-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const worker=new CarrierPreparation({getAuth:async()=>null,openTransport:async()=>null,directoryFor:()=>directory});
  let pages=0,checks=0;
  const api={listSources:async()=>{pages++;return Array.from({length:20},(_,i)=>({itemSpuId:String(i+1),itemCoId:'11'}));},
    platform:async()=>{checks++;return {};},supplier:async()=>null};
  const rows=await worker.ensureFirstPage('a'.repeat(64),api);
  assert.equal(rows.length,20);assert.equal(pages,1);assert.equal(checks,0);
});
