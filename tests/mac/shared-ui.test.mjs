import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';

const read=file=>readFileSync(new URL('../../ui/'+file,import.meta.url),'utf8');
const ok=data=>({ok:true,data});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('原页面切换比特标签后，不把前一窗口的迟到商品放入同号店铺',async t=>{
  const dom=new JSDOM(read('index.html'),{runScripts:'outside-only',pretendToBeVisual:true});
  t.after(()=>dom.window.close());
  const w=dom.window,el=id=>w.document.getElementById(id),find=q=>w.document.querySelector(q);
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const reads=[];
  w.renderIcons=()=>{};
  w.publisher={
    preflightOnly:true,
    windows:async()=>ok([{id:'A',seq:1},{id:'B',seq:2}]),
    vendorConnect:async({profileId:id})=>ok({config:{profileId:id,profileName:id,accountVersion:id,hasVendor:true},
      shops:[{id:'88',name:'示例'+id,enabled:true}]}),
    products:async({revision})=>{
      reads.push(revision);
      if(revision==='A')await wait;
      return ok({items:[{key:revision,product:revision,title:'商品'+revision}],history:[]});
    }
  };
  for(const script of w.document.scripts){
    if(!['icons.js','publishing.js'].includes(script.src))w.eval(read(script.src));
  }
  await tick();
  async function add(id){
    find('[data-action=add-tab]').click();await tick();
    el('new-account-profile').value=id;
    el('btn-confirm-add-account').click();await tick();
  }
  await add('A');find('[data-action=read]').click();
  await add('B');find('[data-action=read]').click();await tick();release();await tick();
  assert.equal(find('[data-product-choice]').value,'B');
  assert.doesNotMatch(el('store-table-body').textContent,/商品A/);
  assert.deepEqual(reads,['A','B']);
  assert.equal(w.document.querySelectorAll('[data-tab]').length,2);
  assert.equal(el('btn-start-selected').onclick,null);
  assert.equal(el('remote-toggle').onclick,null);
  assert.equal(el('toast-container').textContent,'');
  find('[data-tab-id=B]').click();await tick();
  assert.equal(find('[data-tab]').dataset.tab,'A');
  assert.match(el('store-table-body').textContent,/示例A/);
  assert.equal(el('concurrency-indicator').textContent,'A');
});
