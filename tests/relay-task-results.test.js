import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';

test('中转结果突出待核对商品，与失败分开，明细置顶且无需点已核对',async t=>{
  const read=file=>readFileSync(new URL('../remote-control/web/'+file,import.meta.url),'utf8');
  const dom=new JSDOM(read('index.html'),{runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const {window}=dom,{document}=window;
  const responses={
    config:{base:'https://example.test/'},workers:{workers:[]},
    tasks:{tasks:[{taskId:'a',status:'attention',message:'任务中断',requiresReview:false,summary:{success:1,failed:1,uncertain:1}}]},
    'tasks/a':{results:[{title:'甲',status:'success'},{title:'乙',status:'failed'},{title:'丙',status:'uncertain'}]}
  };
  window.fetch=async(path,{method})=>{
    assert.equal(method,'GET');
    return {ok:true,json:async()=>responses[path.slice('/listing/admin/'.length)]};
  };
  window.eval(read('app.js'));
  await new Promise(resolve=>setImmediate(resolve));
  const list=document.querySelector('#tasks');
  assert.match(list.querySelector('strong.bad').textContent,/待核对 1/);
  assert.match(list.textContent,/成功 1 · 失败 1/);
  assert.match(list.textContent,/已结束/);
  assert.doesNotMatch(list.textContent,/已核对/);
  list.querySelector('button').click();
  await new Promise(resolve=>setImmediate(resolve));
  const first=document.querySelector('#resultList .result');
  assert.equal(first.querySelector('strong.bad').textContent,'丙');
  assert.match(first.textContent,/待核对/);
});
