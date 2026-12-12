import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';
import {prepareProductMedia} from '../src/product-media.js';
import {createImageCheck} from '../src/listing-image-service.js';
import {imageNetworkError,readListingImage,COPY_LIMIT,IMAGE_LIMIT} from '../src/listing-image-reader.js';
import {RemoteClient} from '../src/remote-client.js';

const hash=data=>createHash('sha256').update(data).digest('hex');
const jpg=Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(40),Buffer.from([255,217])]);
const make=(bytes,headers={},statusCode=200)=>async()=>Object.assign(Readable.from([bytes]),{statusCode,headers});
const one={entries:[{url:'https://original.example/large.jpg',label:'主图 1'}]};
const mockRead=async (url,probe)=>({type:'image/jpeg',size:url.includes('relay.')?jpg.length:IMAGE_LIMIT+1,
  ...(probe?{}:{bytes:jpg})});
const encode=async()=>({type:'image/jpeg',data:jpg});
const upload=async({data})=>({url:'https://relay.test/image-copies/'+hash(data)+'.jpg',size:data.length,sha256:hash(data)});

test('分段与整图按实际字节校验，不把局部长度当总长，HTML、空图和截断报错',async()=>{
  const get=(bytes,headers,status)=>readListingImage('https://original.example',true,undefined,make(bytes,headers,status));
  assert.equal((await get(jpg.subarray(0,32),{'content-range':'bytes 0-31/5000001'},206)).size,5000001);
  assert.equal((await get(jpg,{'content-length':'5000000'})).size,5000000);
  assert.equal((await get(jpg,{})).size,jpg.length);
  await assert.rejects(get(Buffer.from('<html>failed</html>'),{}),/可识别图片/);
  await assert.rejects(get(Buffer.alloc(0),{}),/不完整/);
  await assert.rejects(get(jpg,{'content-range':'bytes 0-47/9999999'},206),/不完整/);
  await assert.rejects(get(jpg,{},206),/分段长度/);
  await assert.rejects(get(jpg,{},404),/404/);
  await assert.rejects(get(jpg,{},504),e=>e.code==='CLOUD_NETWORK'&&e.requestSummary.httpStatus===504);
  await assert.rejects(readListingImage('x',false,undefined,make(jpg,{'content-length':'5000005'})),/不完整/);
  await assert.rejects(readListingImage('https://127.0.0.1/private',true),/公网/);
});

test('恰好 5 MB 原图不上传，超限才压；源变化、临时图不一致及无法压缩均不可继续',async()=>{
  let calls=0;
  const check=options=>createImageCheck({read:mockRead,encode,upload,...options})(one);
  const same=await check({read:async()=>({size:IMAGE_LIMIT}),upload:()=>calls++});
  assert.equal(calls,0);assert.equal(same[0],one.entries[0].url);
  assert.ok((await check({}))[0].includes('relay.'));
  await assert.rejects(check({read:async(url,probe)=>({size:probe?IMAGE_LIMIT+1:IMAGE_LIMIT})}),/内容已变化/);
  await assert.rejects(check({upload:async()=>({size:jpg.length,sha256:'wrong'})}),/回读不一致/);
  await assert.rejects(check({read:async()=>({type:'image/jpeg',size:IMAGE_LIMIT+1})}),/副本无法核实/);
  await assert.rejects(check({encode:async()=>({type:'image/jpeg',data:Buffer.alloc(COPY_LIMIT)})}),/大小或格式/);
  await assert.rejects(check({upload:async()=>{throw imageNetworkError('imageCopy',504);}}),
    e=>e.requestSummary.operation==='imageCopy'&&e.status===504);
});

test('普通、AI 主图、详情、SKU 与 3:4 转换后超限只转存一次副本，原图顺序、数据不变',async()=>{
  const mainImageUrls=['https://relay.test/assets/main.jpg','https://cdn.test/b.jpg','https://cdn.test/c.jpg'];
  const detail={images:[...mainImageUrls.map(source_url=>({source_url,image_type:'main'})),
    {source_url:'https://cdn.test/d.png',image_type:'detail'}]};
  const snapshot={specGroups:[{values:[{url:'https://cdn.test/k.webp'}]}]};
  const original=structuredClone({detail,snapshot});
  const oversize=new Set([mainImageUrls[0],detail.images[3].source_url,snapshot.specGroups[0].values[0].url]);
  const uploaded=[],resized=[],copied=[],checks=[];
  const api={checkImages:async({entries,verifyOnly,shopId})=>{
    assert.equal(shopId,'19');checks.push(entries.map(row=>row.label));
    return entries.map(({url,label})=>{
      if(!oversize.has(url)&&label!=='3:4 主图 1')return url;
      if(verifyOnly)return url;
      const copy='https://relay.test/image-copies/'+uploaded.length+'.jpg';uploaded.push(copy);return copy;
    });
  },copyImages:async urls=>urls.map(sourceImage=>{
    copied.push(sourceImage);return {sourceImage,ossImage:'https://images.sursung.com/'+copied.length+'.jpg'};
  }),resizeImages:async rows=>rows.map(({url})=>{
    resized.push(url);return {oldUrl:url,newUrl:'https://images.sursung.com/s'+resized.length+'.jpg'};
  })};
  const output=await prepareProductMedia({detail,snapshot,api,shopId:'19',requireThreeFour:true,mainImageUrls});
  assert.deepEqual({detail,snapshot},original);
  assert.deepEqual(copied,[uploaded[0],...mainImageUrls.slice(1),uploaded[1],uploaded[2],uploaded[3]]);
  assert.deepEqual(output.detail.images.map(row=>new URL(row.source_url).pathname),['/s1.jpg','/s2.jpg','/s3.jpg','/4.jpg']);
  assert.equal(output.snapshot.specGroups[0].values[0].url,'https://images.sursung.com/s4.jpg');
  assert.deepEqual(output.threeFourImages.map(url=>new URL(url).pathname),['/6.jpg','/s6.jpg','/s7.jpg']);
  assert.equal(checks.length,3);
  assert.deepEqual(checks[2],['3:4 主图 1']);
});

for(const scenario of ['详情带参数','互换副本','主图','SKU','3:4','二次转存']){
  test('不允许到期失效的临时路径进入最终商品：'+scenario,async()=>{
    const temp=(key)=>'https://relay.test/listing-api/v1/image-copies/'+hash(key)+'.jpg';
    const images=['a','b','c','d','e'].map((key,i)=>({image_type:i<3?'main':'detail',source_url:'https://cdn.test/'+key+'.jpg'}));
    const snapshot={specGroups:[{values:[{url:'https://cdn.test/k.jpg'}]}]};
    let batch=0;
    const api={
      checkImages:async({entries})=>{
        batch++;
        return entries.map(({url,label})=>{
          if(batch===1&&label.startsWith('详情')&&scenario!=='二次转存')return temp(label);
          if(batch===2&&scenario==='二次转存'&&label==='主图 1')return temp('heavy');
          return url;
        });
      },
      copyImages:async urls=>urls.map((sourceImage,i)=>{
        let ossImage='https://images.sursung.com/'+i+'.jpg';
        if(sourceImage===temp('详情图 1')){
          if(scenario==='详情带参数')ossImage=sourceImage+'?v=1';
          if(scenario==='互换副本')ossImage=temp('详情图 2');
        }
        if(scenario==='二次转存'&&batch===2)ossImage=sourceImage+'#second';
        return {sourceImage,ossImage};
      }),
      resizeImages:async rows=>rows.map(({url,styleType},i)=>{
        const echo=scenario==='3:4'?styleType.includes('h_1600'):
          scenario==='SKU'?i===3:scenario==='主图'&&i===0;
        return {oldUrl:url,newUrl:echo?temp('other')+'?style=test':url+'?style='+styleType};
      })
    };
    await assert.rejects(prepareProductMedia({detail:{images},snapshot,api,requireThreeFour:true}),/仍为临时副本/);
    assert.equal(batch,scenario==='二次转存'?2:1);
  });
}

test('平台转存后二次超限终止，绝不循环或把临时副本写进商品',async()=>{
  let copies=0;
  const detail={images:[{image_type:'detail',source_url:'https://cdn.test/a.jpg'}]};
  const api={checkImages:createImageCheck({encode,upload,read:mockRead}),
    copyImages:async urls=>{copies++;return urls.map(sourceImage=>({sourceImage,ossImage:'https://images.sursung.com/'+copies+'.jpg'}));}};
  await assert.rejects(prepareProductMedia({detail,snapshot:{},api}),/仍超过 5 MB/);
  assert.equal(copies,1); // Same copy digest was already transferred, so reuse it.
  assert.equal(detail.images[0].source_url,'https://cdn.test/a.jpg');
});

test('任务取消仅取消本次读图，不补传，不影响另一家',async()=>{
  const stop=new AbortController();
  const check=createImageCheck({read:async(url,probe,signal)=>{
    if(url.includes('stop'))await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    return {size:100};
  },upload:assert.fail});
  const pending=check({entries:[{url:'https://stop.test',label:'详情图 1'}]},stop.signal);
  await new Promise(r=>setImmediate(r));stop.abort();
  await assert.rejects(pending,{code:'STOPPED'});
  assert.deepEqual(await check(one),[one.entries[0].url]);
});

test('临时图片使用独立 worker 接口；错地址、越域返回、504 不当成已保存',async()=>{
  const base='https://relay.example/listing-api/v1';
  const image={...await encode(),libraryBase:'https://library.test',shopId:'11',profileId:'1'.repeat(32)};
  const post=(status,url)=>new RemoteClient(base,{fetcher:async(address,options)=>{
    assert.equal(address,base+'/worker/image-copies');assert.equal(options.redirect,'error');
    assert.equal(options.headers['X-Shop-Id'],'11');assert.equal(options.headers['X-Profile-Id'],image.profileId);
    assert.equal(options.headers['X-Library-Base'],image.libraryBase);assert.equal(options.body,jpg);
    return Response.json({url},{status});
  }}).uploadImageCopy('synthetic',image,new AbortController().signal);
  const target='/image-copies/'+hash(jpg)+'.jpg';
  assert.equal((await post(201,base+target)).url,base+target);
  await assert.rejects(post(201,'https://wrong.test'+target),/地址无效/);
  await assert.rejects(post(201,base+'/assets/main.jpg'),/地址无效/);
  await assert.rejects(post(504),{code:'CLOUD_NETWORK',status:504});
  await assert.rejects(post(403),/403/);
});