import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {JSDOM} from 'jsdom';

const read=file=>readFileSync(new URL(file,import.meta.url),'utf8');
async function waitFor(condition){
  for(let n=0;n<100;n++){if(condition())return;await delay(15);}
  assert.fail('界面超时');
}
test('Mac 使用原 Windows 表格、自动登录和商品库连接设置，按单店选择发起预检',async t=>{
  const dom=new JSDOM(read('../../ui/index.html'),{runScripts:'outside-only',pretendToBeVisual:true,url:'http://localhost/'});
  t.after(()=>dom.window.close());
  const w=dom.window,document=w.document;
  w.CSS||={};w.CSS.escape=x=>x;w.renderIcons=()=>{};
  w.eval(read('../fixtures/listing-ui-api-mock.js'));
  w.publisher.checkOnly=true;
  for(const file of ['components','result-drawer','publishing','app'])w.eval(read('../../ui/'+file+'.js'));
  const byId=id=>document.getElementById(id),find=field=>document.querySelector('tr[data-shop="1002"] [data-field="'+field+'"]');
  await waitFor(()=>find('freightId')?.value==='2002');
  for(const id of ['auto-login-user','auto-login-password','bit-port','bit-group','cloud-token','cloud-base','new-account-group'])
    assert.ok(byId(id),id);
  assert.match(document.querySelector('thead').textContent,/商品库分组/);
  assert.doesNotMatch(document.body.textContent,/分销商品/);
  assert.equal(find('groupId').value,'g2');
  const button=document.querySelector('tr[data-shop="1002"] [data-action="start"]');
  assert.match(button.textContent,/预检/);
  button.click();
  const targets=()=>w.mockUI.calls.find(([name])=>name==='storeStart')?.[1].targets;
  await waitFor(()=>targets());
  assert.equal(targets().length,1);
  assert.equal(targets()[0].shopId,'1002');
  assert.equal(targets()[0].freightId,'2002');
  assert.equal(targets()[0].groupId,'g2');
});
