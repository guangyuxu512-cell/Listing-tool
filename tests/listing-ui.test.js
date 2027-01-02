import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {JSDOM} from 'jsdom';

const read=path=>fs.readFileSync(new URL(path,import.meta.url),'utf8');
const delay=()=>new Promise(resolve=>setTimeout(resolve,10));
async function until(predicate){for(let n=0;n<100;n++){if(predicate())return;await delay();}throw new Error('界面模拟等待超时');}
function fixture(t,setup){
  const dom=new JSDOM(read('../ui/index.html'),{runScripts:'outside-only',pretendToBeVisual:true,url:'http://localhost/'});
  t.after(()=>dom.window.close());const {window}=dom;
  const interval=window.setInterval.bind(window);
  window.setInterval=(fn,ms,...args)=>{if(ms===60000){window.mockRefreshShops=fn;return 0;}return interval(fn,ms,...args);};
  window.CSS ||= {};window.CSS.escape=value=>String(value).replace(/[^0-9A-Za-z_-]/g,'\\$&');
  window.renderIcons=()=>{};window.eval(read('./fixtures/listing-ui-api-mock.js'));
  setup?.(window.publisher);
  for(const name of ['components','result-drawer','publishing','app'])window.eval(read('../ui/'+name+'.js'));
  return window;
}

test('账号重复与密码错误在主界面和连接设置同时显示，恢复后清除',async t=>{
  const w=fixture(t,api=>{
    const original=api.config;
    api.config=async()=>{const v=await original();return {ok:true,data:{...v.data,
      accountWarning:'与 41 号重复登录。当前账号与原接单账号不一致，未向中转上报。',remote:{mismatch:true}}};};
    api.vendorConnect=async()=>({ok:true,data:{config:(await original()).data,shops:[]}});
  });
  const el=id=>w.document.getElementById(id);
  await until(()=>el('connection-label').textContent.includes('账号重复'));
  assert.match(el('login-warning').textContent,/41 号.*未向中转上报/);
  assert.equal(el('settings-ping').classList.contains('hidden'),true);
  el('btn-open-settings').click();await delay();el('vendor-connect').click();
  await until(()=>el('login-warning').hidden);
  w.mockUI.emit('onLoginState',{status:'聚水潭账号或密码错误，请更新已保存的账号密码'});
  assert.match(el('connection-label').textContent,/密码错误/);assert.equal(el('login-warning').hidden,false);
  w.mockUI.emit('onLoginState',{status:'登录已恢复'});
  assert.equal(el('connection-label').textContent,'连接设置');assert.equal(el('login-warning').hidden,true);
});

test('Mac 连接设置可以单独打开已选比特，不串窗、不发起读取登录',async t=>{
  const id='a'.repeat(32),other='b'.repeat(32),seen=[];
  let done;
  const w=fixture(t,api=>{
    api.mac=true;
    api.windows=async()=>({ok:true,data:[{id,seq:15},{id:other,seq:41}]});
    api.openBit=async value=>{seen.push(value.profileId);return new Promise(resolve=>{done=resolve;});};
    api.vendorConnect=async()=>{seen.push('read');return {ok:false};};
  });
  const el=id=>w.document.getElementById(id);
  await until(()=>w.document.querySelector('[data-action=add-tab]'));
  el('btn-open-settings').click();
  await until(()=>[...el('bit-profile').options].some(o=>o.value===other));
  el('bit-profile').value=other;
  const button=el('open-bit');assert.equal(button.hidden,false);
  button.click();button.click();assert.deepEqual(seen,[other]);
  el('bit-profile').value=id;
  done({ok:true,data:{alreadyOpen:false}});
  await until(()=>!button.disabled);
  assert.doesNotMatch(w.document.body.textContent,/比特窗口已打开，登录后/);
});

test('两个比特分组选择器独立，重名、无组、切换与窗口移组不误选，不触发登录',async t=>{
  const a='a'.repeat(32),b='b'.repeat(32);
  let list=[{id:a,groupId:'g1',groupName:'运营',seq:15},{id:b,groupId:'g2',groupName:'运营',seq:41},
    {id:'c',seq:69},{id:'d',groupId:'g2',groupName:'运营',seq:70,name:'<b>示例</b>'}];
  let connects=0;
  const w=fixture(t,api=>{
    api.windows=async()=>({ok:true,data:list});
    api.vendorConnect=api.openProfile=async()=>{connects++;return {ok:false};};
  });
  const el=id=>w.document.getElementById(id);
  const set=(id,value)=>{el(id).value=value;el(id).dispatchEvent(new w.Event('change'));};
  await until(()=>w.document.querySelector('[data-action=add-tab]'));
  el('btn-open-settings').click();
  await until(()=>el('bit-group').options.length===4);
  assert.equal(el('bit-profile').value,a);
  set('bit-group','id:g1');assert.equal(el('bit-profile').value,a);
  w.document.querySelector('[data-action=add-tab]').click();
  await until(()=>el('new-account-group').options.length===4);
  const add=el('new-account-profile');
  assert.match(el('new-account-group').textContent,/全部分组（4）/);
  set('new-account-group','id:g2');
  assert.deepEqual(Array.from(add.options,x=>x.value),['',b,'d']);
  assert.equal(add.querySelector('b'),null);
  add.value=b;
  el('refresh-add-profiles').click();await delay();assert.equal(add.value,b);
  set('new-account-group','none');assert.equal(add.value,'');
  assert.equal(add.options[1].value,'c');
  set('new-account-group','id:g2');add.value=b;
  list=list.map(row=>row.id===b?{...row,groupId:'g1'}:row);
  el('refresh-add-profiles').click();await until(()=>add.options.length===2);
  assert.equal(add.value,'');assert.equal(el('bit-profile').value,a);
  add.value='d';list=list.filter(row=>row.id!=='d');
  el('refresh-add-profiles').click();await until(()=>el('new-account-group').value==='');
  assert.equal(add.value,'');assert.equal(connects,0);
});

test('远程接单未开启时，照常加载分组、店铺、任务和定时刷新，启用接单不重复加载',async t=>{
  const profileId='c'.repeat(32),calls=[];
  const cfg={boundProfileId:profileId,profileId,profileName:'41 号',accountVersion:'r1',hasVendor:true,hasCloudToken:true,
    awaitingRemote:true,remote:{enabled:true,paired:true}};
  const w=fixture(t,api=>{
    api.config=async()=>({ok:true,data:cfg});
    for(const method of ['vendorConnect','shops','groups','storeTasks','remoteEnable'])api[method]=async()=>{
      calls.push(method);return {ok:true,data:method==='shops'?[{id:'1002',name:'本机店铺',enabled:true}]:[]};
    };
    api.enableNew=async input=>{calls.push([input.profileId,input.accountVersion]);cfg.awaitingRemote=false;return {ok:true,data:cfg};};
  });
  const button=w.document.getElementById('remote-toggle');
  await until(()=>calls.includes('storeTasks')&&w.document.querySelector('[data-shop="1002"]'));
  assert.equal(button.closest('details').open,false);
  assert.equal(button.textContent,'启用 AI 接单');
  await w.mockRefreshShops();assert.deepEqual(calls,['groups','shops','storeTasks','shops']);
  button.click();await until(()=>button.textContent==='停用');
  assert.deepEqual(calls.slice(4),[[profileId,'r1']]);
});

function switchingTab(t,setup){
  const first='a'.repeat(32),next='b'.repeat(32);
  const w=fixture(t,api=>{
    api.vendorConnect=async()=>({ok:true,data:{config:{profileId:next,profileName:'41 号',hasVendor:true,
      hasCloudToken:true,accountVersion:'v2'},shops:[{id:'1002',name:'新账号店铺',enabled:true}]}});
    setup(api);
  });
  const el=id=>w.document.getElementById(id);
  async function select(){
    await until(()=>w.document.querySelector('[data-shop="1002"]'));
    el('btn-open-settings').click();await until(()=>el('bit-profile').options.length>1);
    el('bit-profile').value=next;
    el('bit-profile').dispatchEvent(new w.Event('change'));
  }
  const connect=async()=>{el('vendor-connect').click();await until(()=>el('store-table-body').textContent.includes('新账号店铺'));};
  return {w,el,first,next,select,connect};
}

test('窗口列表慢回复不得覆盖手选的窗口，刷新后仍选同一窗口',async t=>{
  let finish,round=0;
  const {el,select,next}=switchingTab(t,api=>{
    const list=api.windows;
    api.windows=()=>++round===2?new Promise(resolve=>{finish=()=>resolve(list());}):list();
  });
  await select();el('refresh-profiles').click();await until(()=>!!finish);
  finish();await delay();assert.equal(el('bit-profile').value,next);
});

test('刷新窗口列表乱序时只用最后一份，旧设置回包不能恢复旧的窗口绑定',async t=>{
  let complete,slow;
  const {w,el,next,select,connect}=switchingTab(t,api=>{
    const config=api.config;
    api.vendorConcurrency=()=>new Promise(resolve=>{complete=()=>resolve(config());});
  });
  await select();
  w.publisher.windows=()=>new Promise(resolve=>{slow=()=>resolve({ok:true,data:[]});});
  el('refresh-profiles').click();await until(()=>!!slow);
  w.publisher.windows=async()=>({ok:true,data:[{id:next,seq:41}]});
  el('refresh-profiles').click();await delay();slow();await delay();
  assert.equal(el('bit-profile').value,next);
  el('save-concurrency').click();await until(()=>!!complete);await connect();complete();await delay();
  el('auto-login-user').value='test';el('auto-login-password').value='test';el('auto-login-agreed').checked=true;
  el('save-auto-login').click();
  await until(()=>w.mockUI.calls.some(([name])=>name==='autoLogin'));
  const args=w.mockUI.calls.find(([name])=>name==='autoLogin')[1];
  assert.equal(args.profileId,next);assert.equal(args.accountVersion,'v2');
});

test('切换窗口后旧账号迟到的店铺列表不得覆盖当前店铺',async t=>{
  let finish;
  const {w,el,select,connect}=switchingTab(t,api=>{
    const original=api.shops;
    api.shops=input=>input.force?new Promise(resolve=>{finish=()=>resolve(original(input));}):original(input);
  });
  await select();w.mockRefreshShops();await until(()=>!!finish);await connect();
  finish();await delay();
  assert.match(el('store-table-body').textContent,/新账号店铺/);
  assert.doesNotMatch(el('store-table-body').textContent,/海洋智选/);
});

test('旧窗口等待运费时切换到同店号的新账号，不得保存旧设置或发起上架',async t=>{
  let finish;
  const {w,select,connect}=switchingTab(t,api=>{
    const original=api.freight;
    api.freight=input=>input.shopId==='1002'?new Promise(resolve=>{finish=()=>resolve(original(input));}):original(input);
  });
  await select();
  w.document.querySelector('[data-shop="1002"] [data-action="start"]').click();
  await delay();await connect();finish();await delay();
  assert.equal(w.mockUI.calls.some(([name])=>['shopSettings','storeStart'].includes(name)),false);
});

function newTab(t,connect){
  const id='c'.repeat(32),reads=[],saved=[],config={boundProfileId:id,profileId:'',profileName:'69 号',hasVendor:false};
  const w=fixture(t,api=>{
    api.config=async()=>({ok:true,data:config});
    api.vendorConnect=async input=>{
      reads.push(input.profileId);
      if(!await connect(reads.length))return {ok:false,error:'请先打开所选比特窗口，并登录聚水潭'};
      return {ok:true,data:{config:{...config,hasVendor:true,profileId:id,accountVersion:'v1'},shops:[]}};
    };
    api.autoLogin=async input=>{
      saved.push(input);
      return {ok:true,data:{...config,hasVendor:true,profileId:id,accountVersion:'v1',autoLogin:{enabled:true,configured:true}}};
    };
  });
  const el=key=>w.document.getElementById(key);
  return {id,w,reads,saved,el,fill(){
    el('auto-login-user').value='synthetic';el('auto-login-password').value='test-only';
    el('auto-login-agreed').checked=true;
  }};
}

test('新增 69 号首次读取失败，设置一直显示该窗口，添加窗口列表仍可独立选择',async t=>{
  const {id,w,reads,el}=newTab(t,n=>n>1);
  await until(()=>el('toast-container').textContent.includes('请先打开'));
  el('btn-open-settings').click();await delay();
  assert.equal(el('bit-profile').value,id);assert.equal(el('bit-profile').disabled,true);
  assert.match(el('bit-profile').selectedOptions[0].textContent,/69 号/);
  el('vendor-connect').click();await until(()=>reads.length===2);
  assert.deepEqual(reads,[id,id]);
  el('btn-close-settings').click();w.document.querySelector('[data-action="add-tab"]').click();
  await until(()=>el('new-account-profile').options.length>1);
  assert.equal(el('new-account-profile').disabled,false);
  assert.equal(el('new-account-profile').options[1].value,'b'.repeat(32));
});

test('保存新窗口账号先重读同窗登录，未连接时保留输入且不保存，成功后只存一次',async t=>{
  const {id,reads,saved,el,fill}=newTab(t,n=>n>=3);
  await until(()=>el('toast-container').textContent.includes('请先打开'));
  el('btn-open-settings').click();fill();el('save-auto-login').click();
  await delay();
  assert.equal(saved.length,0);assert.deepEqual(reads,[id,id]);
  assert.equal(el('auto-login-user').value,'synthetic');
  el('save-auto-login').click();await until(()=>saved.length===1);
  assert.deepEqual(reads,[id,id,id]);assert.equal(saved[0].profileId,id);assert.equal(saved[0].accountVersion,'v1');
  assert.equal(saved[0].username,'synthetic');assert.equal(saved[0].password,'test-only');
  await until(()=>el('auto-login-password').value==='');
});

test('首次读登录未返回时，手动读取和保存共用一次读取，重复点击不重存',async t=>{
  let resolve;
  const wait=new Promise(done=>{resolve=done;});
  const {id,reads,saved,el,fill}=newTab(t,()=>wait);
  await until(()=>reads.length===1);el('btn-open-settings').click();fill();
  el('vendor-connect').click();el('save-auto-login').click();el('save-auto-login').click();
  await delay();assert.deepEqual(reads,[id]);assert.equal(saved.length,0);
  resolve(true);await until(()=>saved.length===1);
  assert.equal(saved[0].agreed,true);assert.equal(saved[0].profileId,id);
  assert.equal(el('save-auto-login').disabled,false);
});

test('主标签选择另一个窗口但未读取登录，不能将新凭据存进旧窗口',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  const el=id=>w.document.getElementById(id);
  el('btn-open-settings').click();await until(()=>el('bit-profile').options.length>1);
  assert.equal(el('bit-profile').disabled,false);el('bit-profile').value='b'.repeat(32);
  el('auto-login-user').value='test';el('auto-login-password').value='test';el('auto-login-agreed').checked=true;
  el('save-auto-login').click();await delay();
  assert.equal(w.mockUI.calls.some(([key])=>key==='autoLogin'),false);
});

test('已保存账号遇到超时显示待确认，验证后保留原窗口名',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  const label=()=>w.document.querySelector('#vendor-status').textContent;
  const name=label();
  w.mockUI.emit('onLoginState',{status:'登录验证未完成，稍后自动复查'});
  assert.equal(label(),name+' · 登录待确认');
  w.mockUI.emit('onLoginState',{status:'登录已恢复，验证待确认'});
  assert.equal(label(),name+' · 登录待确认');
  w.mockUI.emit('onLoginState',{status:'登录已恢复'});
  assert.equal(label(),name);
});

test('真实设置和店铺数据显示在原稿布局，账号令牌只显示已保存',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  assert.equal(w.document.querySelector('#cloud-base').value,'https://pdc.example');
  assert.equal(w.document.querySelector('#cloud-token').value,'');
  assert.equal(w.document.querySelector('#cloud-token').placeholder,'已保存');
  assert.equal(w.document.querySelectorAll('#account-tabs-list [data-tab]').length,2);
  assert.match(w.document.querySelector('tr[data-shop="1001"]').textContent,/62\/100/);
  assert.ok(!w.document.documentElement.textContent.includes('抖店开放平台 Access Token'));
});

test('中途绑定新店后自动显示，保留进行中店铺和正在填写的设置',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  w.document.querySelector('#auto-login-user').value='正在输入';
  w.mockUI.addShop({id:'1005',name:'新绑定店铺',enabled:true});
  w.mockRefreshShops();await until(()=>w.document.querySelector('tr[data-shop="1005"]'));
  assert.match(w.document.querySelector('tr[data-shop="1001"]').textContent,/62\/100/);
  assert.equal(w.document.querySelector('#auto-login-user').value,'正在输入');
});

test('自动登录设置保存后不回显账号密码',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  w.document.querySelector('#auto-login-user').value='login-user';
  w.document.querySelector('#auto-login-password').value='login-password';
  w.document.querySelector('#auto-login-agreed').checked=true;
  w.document.querySelector('#save-auto-login').click();
  await until(()=>w.mockUI.calls.some(call=>call[0]==='autoLogin'));
  await until(()=>w.document.querySelector('#auto-login-status').textContent==='已启用');
  assert.equal(w.document.querySelector('#auto-login-user').value,'');
  assert.equal(w.document.querySelector('#auto-login-password').value,'');
  assert.equal(w.document.querySelector('#auto-login-password').placeholder,'密码已保存');
});

test('单店开始与停止发给正确店铺，运行中的另一店进度和结果保留',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  const row=id=>w.document.querySelector(`tr[data-shop="${id}"]`);
  row('1002').querySelector('[data-action="start"]').click();
  await until(()=>w.mockUI.calls.some(call=>call[0]==='storeStart'));
  const sent=w.mockUI.calls.find(call=>call[0]==='storeStart')[1];
  assert.equal(sent.targets.length,1);assert.equal(sent.targets[0].shopId,'1002');
  assert.equal(sent.targets[0].saleType,'1');assert.equal(sent.targets[0].count,'300');
  await until(()=>row('1002').querySelector('[data-action="stop"]'));
  w.mockUI.emit('onStoreProgress',{shopId:'1002',taskId:'new0',total:300,completed:27,success:25,failed:2});
  assert.match(row('1002').textContent,/27\/300/);assert.match(row('1001').textContent,/62\/100/);
  row('1001').querySelector('[data-action="stop"]').click();
  await until(()=>w.mockUI.calls.some(call=>call[0]==='storeStop'));
  assert.equal(w.mockUI.calls.find(call=>call[0]==='storeStop')[1].taskId,'t1');
  assert.ok(row('1002').querySelector('[data-action="stop"]'));
  row('1001').querySelector('[data-action="result"]').click();
  await until(()=>w.document.querySelector('#drawer-progress-text').textContent.includes('62 / 100'));
  assert.equal(w.document.querySelector('#drawer-store-name').textContent,'水物语');
  assert.equal(w.document.querySelector('#drawer-stat-success').textContent,'60');
  w.document.querySelector('#drawer-log-list [data-product]').click();
  await until(()=>w.mockUI.calls.some(call=>call[0]==='openProduct'));
  assert.equal(w.mockUI.calls.find(call=>call[0]==='openProduct')[1].productId,'p0');
});

test('仅在结果中置顶待确认和暂缓商品，保留原进度和商品入口',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelector('tr[data-shop="1001"]'));
  const tasks=['success','deferred','failed','uncertain','queued'].map((status,i)=>({shopId:'1001',productId:'p'+i,status}));
  w.publisher.storeResult=async()=>({ok:true,data:{tasks}});
  w.document.querySelector('tr[data-shop="1001"] [data-action="result"]').click();
  const log=w.document.querySelector('#drawer-log-list');
  await until(()=>log.querySelectorAll('[data-product]').length===5);
  assert.deepEqual([...log.querySelectorAll('[data-product]')].map(el=>el.dataset.product),['p1','p3','p0','p2','p4']);
  assert.equal(log.querySelectorAll('.text-amber-700').length,2);
  assert.match(w.document.querySelector('#drawer-progress-text').textContent,/4 \/ 5/);
  assert.equal(tasks[0].status,'success');
});

test('晚到的其他任务事件不能覆盖当前店铺任务，店名按文本处理',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  w.mockUI.emit('onStoreTask',{id:'old',shopId:'1001',status:'finished'});
  assert.match(w.document.querySelector('tr[data-shop="1001"]').textContent,/运行中/);
  const html=w.ListingComponents.storeRow({id:'8',name:'<img src=x onerror=alert(1)>',enabled:true,
    checked:false,settings:{}},[],0);
  assert.ok(!html.includes('<img src=x'));assert.ok(html.includes('&lt;img'));
});

test('AI 单店任务在对应行显示进度并可单独停止',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  w.mockUI.emit('onStoreTask',{id:'remote1',shopId:'1003',status:'starting',source:'remote',independent:true});
  w.mockUI.emit('onStoreProgress',{taskId:'remote1',shopId:'1003',total:30,completed:8});
  const row=w.document.querySelector('tr[data-shop="1003"]');assert.match(row.textContent,/8\/30/);
  row.querySelector('[data-action="stop"]').click();await until(()=>w.mockUI.calls.some(call=>call[0]==='storeStop'));
  assert.equal(w.mockUI.calls.find(call=>call[0]==='storeStop')[1].taskId,'remote1');
  assert.match(w.document.querySelector('tr[data-shop="1001"]').textContent,/62\/100/);
});

test('旧版 AI 多店任务不把停止整个批次伪装成单店停止',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  w.mockUI.emit('onStoreTask',{id:'legacy',shopId:'1003',status:'starting',source:'remote',independent:false});
  const row=w.document.querySelector('tr[data-shop="1003"]');
  assert.match(row.textContent,/远程批次/);assert.equal(row.querySelector('[data-action="stop"]'),null);
});

test('关闭比特标签不发送停止任务，并且最后一个标签可再次添加',async t=>{
  const w=fixture(t);await until(()=>w.document.querySelectorAll('#account-tabs-list [data-tab]').length===2);
  w.document.querySelector('[data-action="hide-tab"][data-tab-id="primary"]').click();
  await until(()=>w.mockUI.calls.some(call=>call[0]==='tabHide'));
  assert.equal(w.mockUI.calls.find(call=>call[0]==='tabHide')[1].id,'primary');
  assert.ok(!w.mockUI.calls.some(call=>call[0]==='storeStop'||call[0]==='tabSwitch'));
  w.mockUI.emit('onTabs',{activeId:'',tabs:[]});
  assert.ok(w.document.querySelector('#workspace-main').classList.contains('hidden'));
  assert.ok(!w.document.querySelector('#empty-account-workspace').classList.contains('hidden'));
  w.document.querySelector('[data-action="add-tab"]').click();
  await until(()=>!w.document.querySelector('#add-account-modal').classList.contains('hidden'));
});

test('空闲店铺只显示未开始，运行中保留进度，店名和模板名只能作为文字',async t=>{
  const w=fixture(t,api=>{
    const shops=api.shops;
    api.shops=async()=>{const list=await shops();list.data[1].name='两字" <img src=1>';return list;};
    const freight=api.freight;
    api.freight=async data=>{const resp=await freight(data);resp.data.items[0].name='模板 </option><script>1</script>';return resp;};
  });
  const doc=w.document;
  await until(()=>doc.querySelector('[data-shop="1002"] [data-field="freightId"]')?.value==='2002');
  const idle=doc.querySelector('[data-shop="1002"]'),running=doc.querySelector('[data-shop="1001"]');
  assert.equal(idle.querySelector('span[title]').title,'两字" <img src=1>');
  assert.equal(idle.querySelectorAll('img,script').length,0);
  assert.equal(idle.querySelector('[data-field=freightId]').selectedOptions[0].textContent,'模板 </option><script>1</script>');
  assert.equal(idle.cells[0].textContent.match(/未开始/g)?.length,1);
  assert.doesNotMatch(doc.getElementById('store-table-body').textContent,/等待启动/);
  assert.ok(!idle.querySelector('[data-progress-bar]'));
  assert.equal(running.querySelector('[data-progress-text]').textContent,'62/100');
  assert.ok(running.querySelector('[data-action="refresh-freight"]').disabled);
});

test('刷新只请求当前店，保留已选 ID，更新名称和批量列表，未保存的其他店输入不被打断',async t=>{
  const ids=[],w=fixture(t,api=>{
    const fetch=api.freight;
    api.freight=async input=>{
      ids.push(input.shopId);
      if(ids.length===1)return fetch(input);
      return {ok:true,data:{defaultId:'3',items:[{id:'3',name:'新增模板'},{id:'2002',name:'已改名'}]}};
    };
    api.vendorConnect=()=>assert.fail('刷新不应重新连接账号');
  });
  const doc=w.document,find=sel=>doc.querySelector('[data-shop="1002"] '+sel);
  await until(()=>find('[data-field=freightId]')?.value==='2002');
  const other=doc.querySelector('[data-shop="1003"] [data-field=count]');
  other.value='89';
  find('[data-action=refresh-freight]').click();
  await until(()=>find('[data-field=freightId]').options.length===3);
  assert.equal(find('[data-field=freightId]').selectedOptions[0].textContent,'已改名');
  assert.equal(find('[data-field=freightId]').value,'2002');
  assert.equal(other.isConnected,true);
  assert.equal(other.value,'89');
  assert.deepEqual(ids,['1002','1002']);
  doc.getElementById('btn-batch-fill').click();
  await until(()=>doc.getElementById('batch-template').textContent.includes('新增模板'));
  assert.equal(ids.length,2);
  const select=find('[data-field=freightId]');
  select.value='3';select.dispatchEvent(new w.Event('change',{bubbles:true}));
  await until(()=>w.mockUI.calls.some(([method,data])=>method==='shopSettings'&&data.shopId==='1002'&&data.freightId==='3'));
  assert.ok(!w.mockUI.calls.some(([method])=>method==='storeStart'));
});

test('刷新失败保留原选项，重试删除模板时即使存在新默认模板也不擅自替换',async t=>{
  let times=0;
  const w=fixture(t,api=>{
    const first=api.freight;
    api.freight=async input=>++times===1?first(input):times===2?{ok:false,error:'网络异常'}:
      {ok:true,data:{defaultId:'4',items:[{id:'4',name:'新默认模板'}]}};
  });
  const doc=w.document,select=()=>doc.querySelector('[data-shop="1002"] [data-field=freightId]');
  await until(()=>select()?.value==='2002');
  const button=doc.querySelector('[data-shop="1002"] [data-action=refresh-freight]');
  button.click();
  await until(()=>doc.getElementById('toast-container').textContent.includes('网络异常'));
  assert.equal(select().value,'2002');assert.equal(button.disabled,false);
  assert.ok(!w.mockUI.calls.some(([name])=>name==='shopSettings'));
  button.click();
  await until(()=>select().value===''&&!button.disabled);
  assert.match(select().textContent,/新默认模板/);
  assert.ok(w.mockUI.calls.some(([name,p])=>name==='shopSettings'&&p.shopId==='1002'&&p.freightId===''&&p.groupId==='g2'&&p.count==='300'));
  assert.match(doc.getElementById('toast-container').textContent,/重新选择/);
  assert.equal(times,3);
});

test('刷新的双击合并，同店启动等最新响应，不影响其他店，空列表不使用旧模板',async t=>{
  let finish,count=0;
  const w=fixture(t,api=>{
    const first=api.freight;
    api.freight=input=>input.shopId==='1002'&&++count>1?
      new Promise(resolve=>{finish=()=>resolve({ok:true,data:{items:[],defaultId:''}});}):first(input);
  });
  const cell=(id,sel)=>w.document.querySelector('[data-shop="'+id+'"] '+sel);
  await until(()=>cell('1002','[data-field=freightId]')?.value==='2002');
  const refresh=cell('1002','[data-action=refresh-freight]');
  refresh.click();refresh.click();assert.equal(refresh.getAttribute('aria-busy'),'true');
  cell('1002','[data-action=start]').click();
  cell('1003','[data-action=refresh-freight]').click();
  await until(()=>cell('1003','[data-field=freightId]').value==='2003');
  assert.equal(count,2);
  assert.ok(!w.mockUI.calls.some(([name])=>name==='storeStart'));
  await w.mockRefreshShops();
  finish();
  await until(()=>cell('1002','[data-field=freightId]').value===''&&!cell('1002','[data-action=refresh-freight]').disabled);
  await delay();
  assert.equal(cell('1002','[data-field=freightId]').options.length,1);
  assert.ok(!w.mockUI.calls.some(([name])=>name==='storeStart'));
});

test('切换账号后旧店运费刷新迟到，不能覆盖同店号的新账号模板',async t=>{
  let finish,n=0;
  const {w,select,connect}=switchingTab(t,api=>{
    const orig=api.freight;
    api.freight=input=>{
      if(input.shopId!=='1002'||++n===1)return orig(input);
      if(n===2)return new Promise(resolve=>{finish=()=>resolve({ok:true,data:{defaultId:'8',items:[{id:'8',name:'旧账号模板'}]}});});
      return Promise.resolve({ok:true,data:{defaultId:'9',items:[{id:'9',name:'新账号模板'}]}});
    };
  });
  const template=()=>w.document.querySelector('[data-shop="1002"] [data-field=freightId]');
  const refresh=()=>w.document.querySelector('[data-shop="1002"] [data-action=refresh-freight]').click();
  await until(()=>template()?.value==='2002');
  refresh();await until(()=>!!finish);
  await select();await connect();refresh();await until(()=>template().value==='9');
  finish();await delay();
  assert.equal(template().value,'9');assert.doesNotMatch(template().textContent,/旧账号/);
  assert.ok(!w.mockUI.calls.some(([name])=>['shopSettings','storeStart'].includes(name)));
});

test('Mac 首次读店遇到验证，同窗确认后自动补齐店铺、任务与已选模板，不能开任务',async t=>{
  let reads=0,tasks=0,templates=0;
  const w=fixture(t,api=>{
    api.checkOnly=true;
    const shops=api.shops,storeTasks=api.storeTasks,freight=api.freight;
    api.shops=async input=>++reads===1?{ok:false,error:'登录验证未完成'}:shops(input);
    api.storeTasks=async()=>{tasks++;return storeTasks();};
    api.freight=async args=>{templates++;return freight(args);};
  });
  const emit=status=>w.mockUI.emit('onLoginState',{status});
  await until(()=>w.document.querySelector('#toast-container').textContent.includes('验证未完成'));
  emit('等待聚水潭登录验证');emit('登录已恢复，验证待确认');await delay();
  assert.equal(reads,1);
  emit('登录已恢复');emit('登录已恢复');
  await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4&&tasks===1&&templates===1);
  assert.equal(reads,2);
  assert.equal(w.mockUI.calls.some(([name])=>['vendorConnect','autoLogin','storeStart','remoteEnable'].includes(name)),false);
});

test('Mac 登录恢复中迟到的首次店铺响应不覆盖新登录状态',async t=>{
  let done;
  const w=fixture(t,api=>{
    api.checkOnly=true;
    const shops=api.shops;api.shops=()=>new Promise(resolve=>{done=()=>resolve(shops());});
  });
  await until(()=>done);
  w.mockUI.emit('onLoginState',{status:'等待聚水潭登录验证'});done();
  await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  assert.equal(w.document.getElementById('auto-login-status').textContent,'等待聚水潭登录验证');
});

test('Mac 标签只在对应窗口显示验证，去掉提示不能触发登录或切换窗口',async t=>{
  const w=fixture(t,api=>{api.checkOnly=true;});
  await until(()=>w.document.querySelectorAll('tr[data-shop]').length===4);
  const status=sessionStatus=>w.mockUI.emit('onTabs',{activeId:'a',tabs:[
    {id:'a',title:'15 号'},{id:'b',title:'69 号',sessionStatus}]});
  const tab=id=>w.document.querySelector('[data-tab="'+id+'"]');
  status('needs_verification');
  assert.match(tab('b').textContent,/待验证/);
  assert.doesNotMatch(tab('a').textContent,/待验证/);
  status('expired');assert.match(tab('b').textContent,/登录失效/);
  for(const value of ['unknown','valid']){
    status(value);assert.doesNotMatch(tab('b').textContent,/待验证|登录失效/);
  }
  assert.equal(w.mockUI.calls.some(([name])=>['vendorConnect','tabSwitch','autoLogin'].includes(name)),false);
});

test('Mac 验证期间空列表不误导重连，切换账号和旧请求返回不把原店铺写入新窗',async t=>{
  let finish,reads=0;
  const original='a'.repeat(32);
  const w=fixture(t,api=>{
    api.checkOnly=true;
    const cfg=api.config,shops=api.shops;
    api.shops=async input=>{
      if(++reads===1)return {ok:false,error:'验证等待'};
      return new Promise(resolve=>{finish=()=>resolve(shops(input));});
    };
    api.vendorConnect=async()=>({ok:true,data:{
      config:{...(await cfg()).data,profileId:'b'.repeat(32),profileName:'新窗口',accountVersion:'new'},
      shops:[{id:'999',name:'新店铺',enabled:true}]}
    });
  });
  await until(()=>w.document.querySelector('#toast-container').textContent.includes('验证等待'));
  const empty=w.document.getElementById('empty-state');
  const set=(id,status)=>w.mockUI.emit('onTabs',{activeId:id,tabs:[
    {id:original,title:'69 号',sessionStatus:status},{id:'other',title:'其他',sessionStatus:'valid'}]});
  set(original,'needs_verification');
  assert.match(empty.textContent,/完成平台验证/);
  assert.ok(w.document.getElementById('btn-reset-filters').hidden);
  set('other','valid');assert.doesNotMatch(empty.textContent,/完成平台验证/);
  set(original,'expired');assert.match(empty.textContent,/登录已失效/);
  set(original,'valid');w.mockUI.emit('onLoginState',{status:'登录已恢复'});
  await until(()=>finish);
  w.document.getElementById('btn-open-settings').click();
  const select=w.document.getElementById('bit-profile');
  await until(()=>select.querySelector('option[value="'+'b'.repeat(32)+'"]'));
  select.value='b'.repeat(32);
  w.document.getElementById('vendor-connect').click();
  await until(()=>w.document.querySelector('tr[data-shop="999"]'));
  finish();await delay();
  assert.equal(w.document.querySelectorAll('tr[data-shop]').length,1);
  assert.ok(w.document.querySelector('tr[data-shop="999"]'));
});

test('品牌选择按店和类目保存，重新打开能读回，取消和恢复跟随不影响其他店',async t=>{
  const w=fixture(t,api=>{
    api.mac=true;
    api.brandOptions=async({shopId,categoryData,leaf})=>{
      assert.equal(shopId,'1002');
      return {ok:true,data:!leaf?[{id:'11',name:'箱包',isLeaf:true},{id:'22',name:'饰品',isLeaf:true}]:
        categoryData[0]==='11'?[{id:'101',name:'甲牌'}]:[{id:'102',name:'乙牌'},{id:'103',name:'丙牌'}]};
    };
  });
  const el=id=>w.document.getElementById(id),btn=id=>w.document.querySelector('[data-shop="'+id+'"] [data-action=brand]');
  const change=(el,value)=>{el.value=value;el.dispatchEvent(new w.Event('change',{bubbles:true}));};
  const saved=()=>w.mockUI.calls.filter(([key])=>key==='shopSettings').map(([,x])=>x);
  async function open(leaf){
    btn('1002').click();
    await until(()=>el('brand-categories').firstChild);
    change(el('brand-categories').firstChild,leaf);
    await until(()=>el('brand-select').querySelector('option[value="'+(leaf==='11'?'101':'103')+'"]'));
  }
  await until(()=>btn('1002'));
  await open('11');
  assert.ok(el('brand-scope').hidden);
  change(el('brand-select'),'101');el('brand-save').click();
  await until(()=>btn('1002').textContent.includes('甲牌'));
  assert.equal(saved().at(-1).freightId,'2002');
  await open('22');
  assert.ok(!el('brand-scope').hidden&&el('brand-per-category').checked);
  change(el('brand-select'),'103');el('brand-save').click();
  await until(()=>el('brand-modal').classList.contains('hidden'));
  assert.deepEqual(JSON.parse(JSON.stringify(saved().at(-1).shopBrand)),
    {id:'101',name:'甲牌',byCategory:{22:{id:'103',name:'丙牌'}}});
  await open('22');assert.equal(el('brand-select').value,'103');
  el('brand-per-category').click();assert.equal(el('brand-select').value,'101');
  el('brand-cancel').click();assert.equal(saved().length,2);
  btn('1002').click();await until(()=>el('brand-categories').firstChild);
  change(el('brand-select'),'');el('brand-save').click();
  await until(()=>btn('1002').textContent.includes('选择品牌'));
  assert.equal(saved().at(-1).shopBrand,null);
  assert.ok(saved().every(row=>row.shopId==='1002'));
  assert.match(btn('1003').textContent,/选择品牌/);
});

test('快速切类目时丢弃旧响应，品牌读取失败不会覆盖原设置',async t=>{
  let slow;
  const w=fixture(t,api=>{
    api.brandOptions=async({categoryData:[id]})=>!id?{ok:true,data:['11','22','33'].map(id=>({id,name:id,isLeaf:true}))}:
      id==='11'?new Promise(resolve=>{slow=resolve;}):id==='22'?{ok:true,data:[{id:'2',name:'乙牌'}]}:{ok:false,error:'品牌读取失败'};
  });
  const find=selector=>w.document.querySelector(selector),open='[data-shop="1002"] [data-action=brand]';
  await until(()=>find(open));find(open).click();
  await until(()=>find('#brand-categories select'));
  const category=find('#brand-categories select');
  function change(id){category.value=id;category.dispatchEvent(new w.Event('change'));}
  change('11');change('22');
  await until(()=>find('#brand-select').textContent.includes('乙牌'));
  slow({ok:true,data:[{id:'1',name:'甲牌'}]});await delay();
  assert.doesNotMatch(find('#brand-select').textContent,/甲牌/);
  change('33');await until(()=>find('#brand-note').textContent==='品牌读取失败');
  assert.ok(find('#brand-save').disabled);
  assert.ok(!w.mockUI.calls.some(([action])=>action==='shopSettings'));
});
