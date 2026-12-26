import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {LocalBook} from '../../src/preview/ledger.mjs';
import {PreviewWorkspace} from '../../src/preview/workspace.mjs';
import {profileRef,bindingRef,readRoute,openLogin} from '../../src/preview/reader.mjs';
import {inspect,checkImages} from '../../src/preview/inspect.mjs';
import {animatedImage} from '../../src/listing-image-encode.js';

const temp=()=>mkdtempSync(join(tmpdir(),'siyu-mac-only-'));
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
test('read routes reject writes, redirect targets, method confusion and remote jobs',()=>{
  for(const path of ['/api/goods/supplier/shelves/singleShelvesDouDian','/api/goods/goChannelGoodsDouyin/upsertPlatformData','/api/goods/oss/imageToOss','/api/worker/claim','https://example.org/api/company/shop/queryUserAuthShops','//evil.test/api/goods/goods/queryGoodsDetail'])
    for(const method of ['POST','GET'])assert.throws(()=>readRoute(path,method));
  assert.throws(()=>readRoute('/api/goods/goods/queryGoodsDetail','GET'));
  assert.equal(readRoute('/api/goods/goods/queryGoodsDetail','POST'),'/api/goods/goods/queryGoodsDetail');
});
test('Bit port shared by two profiles must never select the wrong window',async()=>{
  await assert.rejects(openLogin({ports:()=>({p:54346,q:54346}),resetCache(){}},'p'),/窗口/);
});
function fixture(){
  const urls=[1,2,3,4].map(i=>'https://example.test/'+i);
  const source={spu:'s',co:'c'};
  const product={itemName:'测试收纳盒',itemSpuId:'s',styleCode:'SKU-A',itemMainImage:urls.slice(0,3),
    itemSkuList:[{itemCode:'sku',colour:'A',spec:'默认',stock:3,supplyPrice:15,pic:urls[0]}],
    itemDetailImages:[{imageUrl:urls[3]},{imageUrl:urls[3]}]};
  const row={source,title:product.itemName,code:product.styleCode};
  const reader={shops:[{id:'11',name:'隔离测试店'}],products:async()=>[row],product:async()=>product,
    requirements:async()=>({category:['15'],freight:{items:[{}]},props:[],restrictions:{},supplier:{}})};
  return {reader,shopId:'11',product,item:row,download:async()=>({bytes:Buffer.from('test')}),processPhoto:async bytes=>({bytes:bytes.length,changed:false})};
}
test('source images checked once per URL and assigned original roles, never published',async()=>{
  const f=fixture();const before=JSON.stringify(f.product);
  const result=await inspect(f);
  assert.equal(result.photos.verified,4);assert.equal(result.detailCount,1);assert.equal(result.skuPictureCount,1);
  assert.equal(result.submitted,false);assert.deepEqual(result.issues,[]);assert.equal(before,JSON.stringify(f.product));
  f.product.itemSkuList[0].stock=-1;
  assert.ok((await inspect(f)).issues.some(x=>x.includes('库存')));
});
test('one timeout keeps the failed image visible, other images complete',async()=>{
  const report=await checkImages(['one','two','three'],async()=>({bytes:13}),null,async url=>{
    if(url==='two')throw Error('504');return {bytes:Buffer.alloc(13)};
  });
  assert.equal(report.verified,2);assert.equal(report.errors[0].index,2);
});
test('profile and shop selection are versioned; earlier async responses cannot replace newer bindings',async()=>{
  const f=fixture(),dir=temp();
  let release;const waiting=new Promise(r=>{release=r;});
  const work=new PreviewWorkspace(dir,f.processPhoto,{bit:{ports:async()=>({}),listWindows:async()=>[{id:'A',seq:1},{id:'B',seq:2}]},
    reader:async(_,id,bound,cb)=>{
      if(id==='A')await waiting;
      const profile=profileRef(id);
      return cb({...f.reader,profile,account:id,binding:bindingRef(profile,id)});
    },download:f.download});
  const rows=await work.profiles(),first=work.connect(rows[0].key),second=await work.connect(rows[1].key);
  release();await assert.rejects(first,/切换/);
  const input={revision:second.revision,shop:'11',page:1};
  const {items}=await work.products(input);
  const req={...input,item:items[0].key};
  const [a,b]=await Promise.all([work.check(req),work.check(req)]);
  assert.deepEqual(a,b);assert.equal((await work.products(input)).history.length,1);
  await work.connect(rows[0].key);
  await assert.rejects(work.check(req),/选择店铺/);
  assert.equal(work.book.lastShop(profileRef('B'),bindingRef(profileRef('B'),'other')),null);
  assert.equal(work.book.history(bindingRef(profileRef('A'),'A'),'11').length,0);
});

test('same window keeps each shop page and report independent even with reordered reads',async()=>{
  const f=fixture(),profile=profileRef('one'),binding=bindingRef(profile,'account');
  Object.freeze(f.item); // A catalog may return the same immutable row to two shops.
  const shops=[{id:'11',name:'小店甲',enabled:true},{id:'22',name:'小店乙',enabled:true}];
  let release;
  const slow=new Promise(r=>{release=r;});
  const work=new PreviewWorkspace(temp(),f.processPhoto,{
    bit:{ports:async()=>({}),listWindows:async()=>[{id:'one',seq:1}]},
    reader:async(_bit,_id,_binding,fn)=>fn({...f.reader,profile,binding,account:'account',shops,
      async products(page){if(page===2)await slow;return [f.item];}}),download:f.download});
  const [w]=await work.profiles(),{revision}=await work.connect(w.key);
  const a={revision,shop:'11',page:1},b={revision,shop:'22',page:1};
  const stale=work.products({...a,page:2});
  const [listA,listB]=await Promise.all([work.products(a),work.products(b)]);
  release();
  await assert.rejects(stale,/切换/);
  await assert.rejects(work.check({...a,item:listB.items[0].key}),/当前店铺/);
  const [x,y]=await Promise.all([
    work.check({...a,item:listA.items[0].key}),work.check({...b,item:listB.items[0].key})]);
  assert.equal(x.report.shop,'小店甲');assert.equal(y.report.shop,'小店乙');
  assert.equal(x.product,listA.items[0].product);
  assert.deepEqual((await work.products(b)).history,[y]);
  assert.deepEqual((await work.products(a)).history,[x]);
});
