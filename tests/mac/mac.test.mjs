import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {LocalBook} from '../../src/preview/ledger.mjs';
import {checkImages} from '../../src/preview/inspect.mjs';
import {animatedImage} from '../../src/listing-image-encode.js';
import {conversionEngine,canPublishOnMac} from '../../src/engine-run.js';

const temp=()=>mkdtempSync(join(tmpdir(),'siyu-mac-only-'));
test('Mac 发布依赖缺件或空文件时保留预检，Windows 入口仍用原组件',()=>{
  const root=temp(),dir=join(root,'engine');
  mkdirSync(dir);
  assert.equal(conversionEngine(dir,'win32'),join(dir,'publisher-engine.exe'));
  const binary=conversionEngine(dir,'darwin');
  assert.equal(binary,join(dir,'publisher-engine'));
  for(const file of [join(root,'publisher-child.cjs'),join(dir,'shelves_target.json'),binary]){
    writeFileSync(file,'',{mode:0o700});
    assert.equal(canPublishOnMac(root),false);
    writeFileSync(file,'test');
  }
  assert.equal(canPublishOnMac(root),true);
});

test('PNG and WebP only inspect animation chunks, never marker-like pixel bytes',()=>{
  const png=Buffer.alloc(8+12+4);
  png.writeUInt32BE(4,8);png.write('IDATacTL',12);
  assert.equal(animatedImage(png,'image/png'),false);
  png.write('acTL',12);assert.equal(animatedImage(png,'image/png'),true);
  const webp=Buffer.alloc(12+8+4);webp.write('VP8 ',12);webp.writeUInt32LE(4,16);webp.write('ANIM',20);
  assert.equal(animatedImage(webp,'image/webp'),false);
  webp.write('ANIM',12);assert.equal(animatedImage(webp,'image/webp'),true);
  assert.throws(()=>animatedImage(webp.subarray(0,21),'image/webp'),/不完整/);
});
const item={type:'simulation',account:'a',binding:'b',shop:'1',product:'same',request:'first'};
const ok=t=>({...t,state:'confirmed'});
const never=()=>assert.fail('must not submit again');
function mock(){
  const server=new Map();let calls=0,queries=0;
  return {server,get calls(){return calls;},get queries(){return queries;},
    async run(t){calls++;server.set(t.id,ok(t));return server.get(t.id);},
    async lookup(t){queries++;return server.get(t.id);}};
}

test('independent shops run concurrently, a duplicate window cannot start the same operation',async()=>{
  const dir=temp(),book=new LocalBook(dir),net=mock();
  let release;const waiting=new Promise(r=>{release=r;});
  const one=book.perform(item,{run:async t=>{await waiting;return net.run(t);}});
  const again=book.perform({...item,binding:'other',request:'new'},net);
  const rest=await Promise.all(Array.from({length:15},(_,i)=>book.perform({...item,shop:String(2+i)},net)));
  assert.equal(net.calls,15);assert.ok(rest.every(x=>x.state==='confirmed'));
  release();assert.equal((await again).attempt,(await one).attempt);assert.equal(net.calls,16);
  assert.equal((await new LocalBook(dir).perform(item,{run:never})).state,'confirmed');
  assert.equal(book.history('b','1').length,1);
  assert.equal(book.history('other','1').length,0);
});
test('same item in two books, only first may write; no lock on unrelated item',async()=>{
  const dir=temp(),a=new LocalBook(dir),b=new LocalBook(dir);
  let release;const slow=a.perform(item,{run:async t=>{await new Promise(r=>{release=r;});return ok(t);}});
  assert.equal((await b.perform(item,{run:never,lookup:async()=>null})).state,'unknown');
  assert.equal((await b.perform({...item,product:'next'},{run:ok})).state,'confirmed');
  release();await slow;
  assert.equal((await b.perform(item,{run:never})).state,'confirmed');
});
test('four processes racing on a shared store issue exactly one simulated submission',async()=>{
  const dir=temp(),module=new URL('../../src/preview/ledger.mjs',import.meta.url).href;
  const source='import {LocalBook} from '+JSON.stringify(module)+';import {appendFileSync} from "node:fs";'+
    'const root='+JSON.stringify(dir)+';await new LocalBook(root).perform('+JSON.stringify(item)+
    ',{run:async t=>{appendFileSync(root+"/sent","1");return {...t,state:"confirmed"};}});';
  await Promise.all(Array.from({length:4},()=>promisify(execFile)(process.execPath,
    ['--input-type=module','-e',source],{timeout:12000})));
  assert.equal(readFileSync(join(dir,'sent'),'utf8'),'1');
});
test('missing network acknowledgement first queries its exact attempt',async()=>{
  const b=new LocalBook(temp()),net=mock();
  const verified=await b.perform(item,{run:async t=>{await net.run(t);throw Error('lost');},lookup:net.lookup});
  assert.equal(verified.state,'confirmed');assert.equal(net.calls,1);assert.equal(net.queries,1);
});
test('offline after transmission, restart queries only, no proof preserves unknown',async()=>{
  const dir=temp(),net=mock();
  await assert.rejects(new LocalBook(dir).perform(item,{run:async t=>{await net.run(t);throw Error('offline');}}),/offline/);
  const b=new LocalBook(dir),unknown=await b.perform(item,{run:never,lookup:async()=>null});
  assert.equal(unknown.state,'unknown');assert.equal(net.calls,1);
  assert.equal((await b.perform(item,net)).state,'confirmed');assert.equal(net.queries,1);assert.equal(net.calls,1);
});
test('real child exits between writing intent and receiving response, only a matching receipt resolves it',async()=>{
  const dir=temp(),file=new URL('../../src/preview/ledger.mjs',import.meta.url).href;
  const code='import {LocalBook} from '+JSON.stringify(file)+';await new LocalBook('+JSON.stringify(dir)+').perform('+JSON.stringify(item)+',{run:async()=>process.exit(45)});';
  const child=spawnSync(process.execPath,['--input-type=module','-e',code],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},timeout:12000});
  assert.equal(child.status,45,String(child.stderr));
  const b=new LocalBook(dir);
  for(const k of ['shop','product','attempt','id','binding','account','type']){
    assert.equal((await b.perform(item,{run:never,lookup:t=>({...ok(t),[k]:'wrong'})})).state,'unknown');
  }
  assert.equal((await b.perform(item,{run:never,lookup:t=>({...t,state:'rejected'})})).state,'rejected');
  assert.equal((await b.perform(item,{run:never})).state,'rejected');
});
test('lost reply, disconnected verification and removed local receipt recover via query, never resubmit',async()=>{
  const dir=temp(),b=new LocalBook(dir),net=mock();
  const done=await b.perform(item,{run:async t=>{await net.run(t);return null;},lookup:net.lookup});
  assert.equal(done.state,'confirmed');assert.equal(net.calls,1);
  const root=join(b.root,'receipts'),d=join(root,readdirSync(root)[0]),file=join(d,readdirSync(d)[0]);
  renameSync(file,file+'.old');
  await assert.rejects(b.perform(item,{run:never,lookup(){throw Error('offline');}}),/offline/);
  assert.equal((await new LocalBook(dir).perform(item,net)).attempt,done.attempt);
  assert.equal(net.calls,1);assert.equal(net.queries,2);
});
test('corrupt task and mismatched data format never create a replacement; rollback can read v1',async()=>{
  const dir=temp(),b=new LocalBook(dir);await b.perform(item,{run:ok});
  const d=join(b.root,'tasks'),file=join(d,readdirSync(d)[0]),copy=readFileSync(file);
  for(const content of ['{',JSON.stringify({...JSON.parse(copy),version:2})]){
    writeFileSync(file,content);await assert.rejects(new LocalBook(dir).perform(item,{run:never}));
  }
  writeFileSync(file,copy);
  assert.equal((await new LocalBook(dir).perform(item,{run:never})).state,'confirmed');
});
test('one timeout keeps the failed image visible, other images complete',async()=>{
  const report=await checkImages(['one','two','three'],async()=>({bytes:13}),null,async url=>{
    if(url==='two')throw Error('504');return {bytes:Buffer.alloc(13)};
  });
  assert.equal(report.verified,2);assert.equal(report.errors[0].index,2);
});
