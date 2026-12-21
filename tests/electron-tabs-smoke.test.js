import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import WebSocket from 'ws';

const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtime=process.env.JST_ELECTRON_HOME;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,timeout=20000){const deadline=Date.now()+timeout;let last;
  while(Date.now()<deadline){try{last=await fn();if(last)return last;}catch{}await pause(100);}
  throw new Error('Electron 模拟等待超时');}
async function unusedPort(){const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');
  const port=s.address().port;await new Promise(resolve=>s.close(resolve));return port;}
async function socket(url){
  const ws=new WebSocket(url);await once(ws,'open');let seq=0;const pending=new Map();
  ws.on('message',raw=>{const value=JSON.parse(raw);if(!value.id)return;const request=pending.get(value.id);
    if(!request)return;pending.delete(value.id);value.error?request.reject(new Error(value.error.message)):request.resolve(value.result);});
  return {call(method,params={}){const id=++seq;return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});},close:()=>ws.close()};
}
async function evaluate(cdp,expression){const result=await cdp.call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(result.exceptionDetails)throw new Error(result.exceptionDetails.text);return result.result.value;}

test('Electron 单窗口承载多个独立比特标签，切换不替换原工作区',
  {skip:!runtime&&'设置 JST_ELECTRON_HOME 后运行独立运行时模拟',timeout:60000},async t=>{
    const source=fs.realpathSync(runtime),root=fs.mkdtempSync(path.join(os.tmpdir(),'.jst-electron-test-'));
    const resolved=fs.realpathSync(root),parent=fs.realpathSync(os.tmpdir());
    if(path.dirname(resolved)!==parent||!path.basename(resolved).startsWith('.jst-electron-test-'))throw new Error('测试目录不在工作区');
    let child,server;const connections=[];
    t.after(async()=>{
      for(const connection of connections)connection.close();
      if(child&&child.exitCode===null&&child.signalCode===null){child.kill();await Promise.race([once(child,'exit').catch(()=>{}),pause(5000)]);}
      if(server)await new Promise(resolve=>server.close(resolve));
      if(fs.existsSync(resolved)){
        const checked=fs.realpathSync(resolved);
        if(checked!==resolved||path.dirname(checked)!==parent)throw new Error('测试目录路径变化，保留现场');
        fs.rmSync(checked,{recursive:true,force:true});
      }
    });
    const sourceExe=path.join(source,'聚水潭抖音上架.exe');
    if(!fs.statSync(sourceExe).isFile())throw new Error('缺少已安装的 Electron 运行时');
    for(const entry of fs.readdirSync(source,{withFileTypes:true}))if(entry.isFile())
      fs.linkSync(path.join(source,entry.name),path.join(root,entry.name));
    fs.mkdirSync(path.join(root,'resources'));fs.linkSync(path.join(source,'resources','default_app.asar'),path.join(root,'resources','default_app.asar'));
    const appRoot=path.join(root,'resources','app');
    fs.mkdirSync(appRoot);
    fs.copyFileSync(path.join(project,'package.json'),path.join(appRoot,'package.json'));
    fs.cpSync(process.env.LISTING_DIST_ROOT||path.join(project,'dist'),path.join(appRoot,'dist'),{recursive:true});
    fs.mkdirSync(path.join(root,'locales'));
    for(const entry of fs.readdirSync(path.join(source,'locales'),{withFileTypes:true}))if(entry.isFile())
      fs.linkSync(path.join(source,'locales',entry.name),path.join(root,'locales',entry.name));
    const profileA='b'.repeat(32),profileB='c'.repeat(32);
    server=http.createServer((req,res)=>{
      res.setHeader('content-type','application/json');
      if(req.url==='/browser/list')res.end(JSON.stringify({success:true,data:{list:[{id:profileA,name:'模拟一',seq:15},{id:profileB,name:'模拟二',seq:41}]}}));
      else if(req.url==='/browser/ports')res.end(JSON.stringify({success:true,data:{}}));
      else{res.statusCode=404;res.end('{}');}
    });server.listen(0,'127.0.0.1');await once(server,'listening');const bitPort=server.address().port;
    const userData=path.join(root,'user-data');fs.mkdirSync(userData);
    fs.writeFileSync(path.join(userData,'publisher-state.json'),JSON.stringify({version:1,bit:{port:bitPort,key:''},
      cloud:{base:'https://pdc.example',secret:''},vendor:{profileId:'',profileName:'',secret:''},selected:{shopIds:[],groupId:'',shopSettings:{}}}));
    const debugPort=await unusedPort();let stderr='';
    child=spawn(path.join(root,'聚水潭抖音上架.exe'),[`--remote-debugging-port=${debugPort}`,`--user-data-dir=${userData}`],
      {env:{...process.env,JST_PUBLISHER_TEST:'1',JST_TEST_USER_DATA:userData},windowsHide:true,stdio:['ignore','ignore','pipe']});
    child.stderr.on('data',value=>{stderr=(stderr+value.toString()).slice(-4000);});
    const pages=async()=>{if(child.exitCode!==null)throw new Error('Electron 提前退出：'+stderr);
      const response=await fetch(`http://127.0.0.1:${debugPort}/json/list`);return response.json();};
    const first=await until(async()=>{const list=await pages();return list.find(item=>item.url.includes('/ui/index.html'));});
    const cdp=await socket(first.webSocketDebuggerUrl);connections.push(cdp);
    await until(async()=>evaluate(cdp,'typeof window.publisher?.openProfile === "function"'));
    const addA=await evaluate(cdp,`Promise.all([1,2].map(()=>window.publisher.openProfile({profileId:'${profileA}'})))`);
    for(const response of addA)assert.equal(response.ok,true,response.error);
    const addB=await evaluate(cdp,`window.publisher.openProfile({profileId:'${profileB}'})`);assert.equal(addB.ok,true,addB.error);
    const three=await until(async()=>{const list=(await pages()).filter(item=>item.url.includes('/ui/index.html'));return list.length===3&&list;});
    const ids=[];
    for(const page of three){
      const connection=page.id===first.id?cdp:await socket(page.webSocketDebuggerUrl);
      if(connection!==cdp)connections.push(connection);
      const config=await until(async()=>{const value=await evaluate(connection,'window.publisher?.config()');return value?.ok&&value.data;});
      ids.push(config.boundProfileId||'primary');
      const tabState=await evaluate(connection,'window.publisher.tabList()');assert.equal(tabState.data.windowCount,1);
      if(config.boundProfileId){
        await until(()=>evaluate(connection,`document.getElementById('toast-container').textContent.includes('请先打开')`));
        const selected=await evaluate(connection,`(() => {
          document.getElementById('btn-open-settings').click();
          const select=document.getElementById('bit-profile');
          return [select.value,select.disabled,select.selectedOptions[0]?.textContent];
        })()`);
        assert.deepEqual(selected,[config.boundProfileId,true,config.profileName]);
        const result=await evaluate(connection,'window.publisher.vendorConnect({})');
        assert.equal(result.ok,false);assert.match(result.error,/请先打开/);
        const save=await evaluate(connection,'window.publisher.autoLogin({disable:true})');
        assert.equal(save.ok,false);assert.match(save.error,/请先连接/);
      }
    }
    assert.deepEqual(new Set(ids),new Set(['primary',profileA,profileB]));
    assert.equal((await evaluate(cdp,`window.publisher.tabHide({id:'${profileB}'})`)).ok,true);
    assert.equal((await evaluate(cdp,`window.publisher.openProfile({profileId:'${profileB}'})`)).ok,true);
    const reopened=await evaluate(cdp,'window.publisher.tabList()');
    assert.equal(reopened.data.tabs.filter(tab=>tab.id===profileB).length,1);
    assert.equal(reopened.data.activeId,profileB);
    assert.deepEqual(new Set((await pages()).filter(p=>p.url.includes('/ui/index.html')).map(p=>p.id)),new Set(three.map(p=>p.id)));
    const switched=await evaluate(cdp,`window.publisher.tabSwitch({id:'${profileA}'})`);assert.equal(switched.ok,true);
    const restored=await evaluate(cdp,'window.publisher.tabList()');assert.equal(restored.data.activeId,profileA);
    const stillOriginal=await evaluate(cdp,'window.publisher.config()');assert.equal(stillOriginal.data.boundProfileId,'');
    const exited=once(child,'exit');await evaluate(cdp,'window.publisher.windowControl({action:"close"})').catch(()=>{});
    await Promise.race([exited,pause(5000)]);
  });
