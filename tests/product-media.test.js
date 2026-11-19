import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareProductMedia,mediaCache,SQUARE_JPEG,FORMAT_JPEG} from '../src/product-media.js';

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
