import test from 'node:test';
import assert from 'node:assert/strict';
import {selectMainImages,prepareProductImages} from '../src/product-images.js';
import {checkProduct} from '../src/preflight.js';

const main=(url,order)=>({image_type:'main',source_url:url,sort_order:order});
test('超过五张主图时只对本次上架选前五张，不修改商品库资料',()=>{
  const input={images:[...Array.from({length:6},(_,i)=>main(`https://example.test/${i}.jpg`,i)),
    {image_type:'detail',source_url:'https://example.test/detail.jpg'}]};
  const original=JSON.stringify(input),prepared=prepareProductImages(input);
  assert.equal(prepared.images.filter(x=>x.image_type==='main').length,5);
  assert.equal(prepared.images.find(x=>x.image_type==='detail').source_url,'https://example.test/detail.jpg');
  assert.equal(JSON.stringify(input),original);
});

test('同一抖音原图不同 CDN 或尺寸只计一张，不用规格图补主图',()=>{
  const images=[main('https://p3-item.ecombdimg.com/img/a~tplv-small.webp',0),
    main('https://p26-item.ecombdimg.com/img/a~tplv-large.jpeg',1),
    main('https://example.test/b.jpg',2),{image_type:'sku',source_url:'https://example.test/sku.jpg'}];
  assert.equal(selectMainImages(images).length,2);
  const detail={product:{product_id:'1',group_id:'g'},images};
  const snapshot={specGroups:[{name:'颜色',values:[{id:'red',name:'红'}]}],
    skus:[{specIds:['red'],price:'10.00',stock:1}]};
  assert.ok(checkProduct(detail,snapshot,'g').issues.includes('可用主图不足 3 张'));
  assert.equal(prepareProductImages(detail).images.find(x=>x.image_type==='sku').source_url,'https://example.test/sku.jpg');
});
