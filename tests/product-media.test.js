import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareProductMedia,mediaCache,SQUARE_JPEG,THREE_FOUR_JPEG,FORMAT_JPEG} from '../src/product-media.js';

function fixture(){
  const calls=[];
  const api={
    copyImages:async urls=>{calls.push(['copy',urls]);return urls.map((sourceImage,i)=>
      ({sourceImage,ossImage:`https://images.sursung.com/image-${i}.webp`}));},
    resizeImages:async items=>{calls.push(['resize',items]);return items.map(({url,styleType})=>
      ({oldUrl:url,newUrl:url+'?style='+encodeURIComponent(styleType)}));}
  };
  const detail={images:[{image_type:'main',source_url:'https://example.test/main.jpg'},
    {image_type:'detail',source_url:'https://example.test/detail.webp'}]};
  const snapshot={specGroups:[{name:'颜色',values:[{id:'red',url:'https://example.test/red.webp'},
    {id:'blue',url:''}]}],skus:[]};
  return {api,calls,detail,snapshot};
}

test('转存主图、详情和真实 SKU 图；只调整发布副本，不使用主图补缺失 SKU 图',async()=>{
  const f=fixture(),original=JSON.stringify({detail:f.detail,snapshot:f.snapshot});
  const result=await prepareProductMedia(f);
  assert.equal(JSON.stringify({detail:f.detail,snapshot:f.snapshot}),original);
  assert.match(result.detail.images[0].source_url,/images\.sursung\.com/);
  assert.match(result.snapshot.specGroups[0].values[0].url,/images\.sursung\.com/);
  assert.equal(result.snapshot.specGroups[0].values[1].url,'');
  const resize=f.calls.filter(x=>x[0]==='resize').flatMap(x=>x[1]);
  assert.equal(resize.filter(x=>x.styleType===SQUARE_JPEG).length,2);
  assert.equal(resize.filter(x=>x.styleType===FORMAT_JPEG).length,1);
});

test('同一商品多店使用缓存；已有聚水潭地址不重复转存',async()=>{
  const f=fixture(),cache=mediaCache();
  f.detail.images.push({image_type:'detail',source_url:'https://images.sursung.com/existing.jpg'});
  await prepareProductMedia({...f,cache});const count=f.calls.length;
  await prepareProductMedia({...f,cache});
  assert.equal(f.calls.length,count);
  assert.ok(!f.calls.find(x=>x[0]==='copy')[1].includes('https://images.sursung.com/existing.jpg'));
});

test('图片转存不完整时停止，不把主图冒充 SKU 图',async()=>{
  const f=fixture();f.api.copyImages=async()=>[];
  await assert.rejects(prepareProductMedia(f),/未能读取某张原图/);
  assert.equal(f.snapshot.specGroups[0].values[1].url,'');
});

test('需要 3:4 主图时仅处理商品自己的主图，保留 SKU 图和商品库原图',async()=>{
  const f=fixture();f.detail.images.push(
    {image_type:'main',source_url:'https://example.test/main2.jpg'},
    {image_type:'main',source_url:'https://example.test/main3.jpg'});
  const original=JSON.stringify({detail:f.detail,snapshot:f.snapshot}),cache=mediaCache();
  const result=await prepareProductMedia({...f,cache,requireThreeFour:true});
  assert.equal(result.threeFourImages.length,3);
  assert.ok(result.threeFourImages.every(url=>url.includes(encodeURIComponent(THREE_FOUR_JPEG))));
  assert.equal(result.snapshot.specGroups[0].values[1].url,'');
  assert.equal(JSON.stringify({detail:f.detail,snapshot:f.snapshot}),original);
  const calls=f.calls.length;await prepareProductMedia({...f,cache,requireThreeFour:true});
  assert.equal(f.calls.length,calls);
  await assert.rejects(prepareProductMedia({...fixture(),requireThreeFour:true}),/至少 3 张/);
});

test('按详情顺序去重，转存撞图再次去重，保留不同参数、主图及 SKU',async()=>{
  const f=fixture(),link='https://example.test/image.jpg?i=';
  f.detail.images=[f.detail.images[0],...[2,0,1,3].map(i=>({image_type:'detail',sort_order:i,source_url:link+[1,2,1,3][i]}))];
  f.snapshot.specGroups[0].values[0].url=link+'1';
  const input=structuredClone(f.detail);
  f.api.copyImages=async urls=>urls.map(sourceImage=>({sourceImage,
    ossImage:'https://images.sursung.com/'+(sourceImage.endsWith('3')?'1':sourceImage.at(-1))+'.jpg'}));
  const result=await prepareProductMedia(f);
  assert.deepEqual(result.detail.images.filter(x=>x.image_type==='detail').map(x=>[x.sort_order,x.source_url]),
    [[0,'https://images.sursung.com/1.jpg'],[1,'https://images.sursung.com/2.jpg']]);
  assert.equal(result.detail.images.filter(x=>x.image_type==='main').length,1);
  assert.ok(result.snapshot.specGroups[0].values[0].url);
  assert.deepEqual(f.detail,input);
  const over=fixture();for(let i=0;i<59;i++)over.detail.images.push({image_type:'detail',source_url:link+i});
  await assert.rejects(prepareProductMedia(over),/60 张.*50 张/);assert.deepEqual(over.calls,[]);
});
