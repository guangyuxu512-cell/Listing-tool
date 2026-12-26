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
function ui(t,checkOnly=true){
  const dom=new JSDOM(read('../../ui/index.html'),{runScripts:'outside-only',pretendToBeVisual:true,url:'http://localhost/'});
  t.after(()=>dom.window.close());
  const w=dom.window,document=w.document;
  w.CSS||={};w.CSS.escape=x=>x;w.renderIcons=()=>{};
  w.eval(read('../fixtures/listing-ui-api-mock.js'));
  w.publisher.mac=true;
  w.publisher.checkOnly=checkOnly;
  for(const file of ['components','result-drawer','publishing','app'])w.eval(read('../../ui/'+file+'.js'));
  const byId=id=>document.getElementById(id),find=field=>document.querySelector('tr[data-shop="1002"] [data-field="'+field+'"]');
  return {w,document,byId,find};
}
test('Mac 使用原 Windows 表格、自动登录和商品库连接设置，按单店选择发起预检',async t=>{
  const {w,document,byId,find}=ui(t);
  await waitFor(()=>find('freightId')?.value==='2002');
  assert.equal(byId('remote-pair-fields').hidden,true);
  assert.equal(byId('btn-publish-selected').hidden,true);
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

test('Mac 上架包配对只发送当前窗口，原单店按钮仍然仅预检',async t=>{
  const {w,document,byId,find}=ui(t,false);
  await waitFor(()=>find('freightId')?.value==='2002');
  assert.equal(byId('remote-pair-fields').hidden,false);
  const requests=[];
  w.publisher.remotePair=async input=>{
    requests.push(input);
    const {data}=await w.publisher.config();
    return {ok:true,data:{...data,remote:{enabled:true,paired:true,status:'已配对'}}};
  };
  byId('remote-code').value='synthetic';
  byId('remote-pair').click();
  byId('remote-pair').click();
  await waitFor(()=>byId('remote-pair-fields').hidden);
  assert.equal(requests.length,1);
  assert.equal(requests[0].windowBinding.profileId,'a'.repeat(32));
  assert.equal(requests[0].windowBinding.cloudBase,'https://pdc.example');
  assert.equal(byId('remote-code').value,'');
  assert.equal(byId('remote-toggle').hidden,false);
  const button=document.querySelector('tr[data-shop="1002"] [data-action="start"]');
  assert.match(button.textContent,/预检/);
  button.click();
  const started=()=>w.mockUI.calls.find(([key])=>key==='storeStart')?.[1];
  await waitFor(started);
  assert.equal(started().publish,undefined);
});

test('Mac 提交选中店铺必须走独立按钮，只包含已选且空闲的店',async t=>{
  const {w,byId,find}=ui(t,false);
  await waitFor(()=>find('freightId')?.value==='2002'&&!byId('btn-publish-selected').disabled);
  assert.equal(byId('btn-publish-selected').hidden,false);
  byId('btn-publish-selected').click();
  const started=()=>w.mockUI.calls.find(([key])=>key==='storeStart')?.[1];
  await waitFor(started);
  assert.equal(started().publish,true);
  assert.deepEqual(Array.from(started().targets,x=>x.shopId),['1002']);
});
