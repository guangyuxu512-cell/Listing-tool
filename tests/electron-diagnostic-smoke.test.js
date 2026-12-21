import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {appTreeHash,executableHash} from '../src/watchdog-activity.js';

const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtime=process.env.JST_ELECTRON_HOME;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('真实 Electron 诊断模式只写独立身份，不启动任务或修改原记录',
  {skip:!runtime&&'设置 JST_ELECTRON_HOME 后执行隔离包测试',timeout:60000},async t=>{
    const source=fs.realpathSync(runtime),root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-diagnostic-electron-'));
    const userData=path.join(root,'user-data'),appRoot=path.join(root,'resources','app');
    t.diagnostic('隔离运行时保留给 LinLin徐 核对 '+root);
    function linkTree(from,to){
      fs.mkdirSync(to,{recursive:true});
      for(const item of fs.readdirSync(from,{withFileTypes:true})){
        if(item.isSymbolicLink())throw new Error('测试运行时包含链接');
        const src=path.join(from,item.name),dst=path.join(to,item.name);
        if(src===path.join(source,'resources','app'))continue;
        if(item.isDirectory())linkTree(src,dst);
        else if(item.isFile())fs.linkSync(src,dst);
      }
    }
    linkTree(source,root);
    fs.mkdirSync(appRoot,{recursive:true});
    fs.copyFileSync(path.join(project,'package.json'),path.join(appRoot,'package.json'));
    fs.cpSync(process.env.LISTING_DIST_ROOT||path.join(project,'dist'),path.join(appRoot,'dist'),{recursive:true});
    fs.mkdirSync(userData);let requests=0;
    const server=http.createServer((_req,res)=>{requests++;res.writeHead(500);res.end();});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const port=server.address().port;
    const old={version:1,bit:{port,key:''},cloud:{base:'https://example.invalid',secret:''},
      vendor:{profileId:'a'.repeat(32),profileName:'模拟窗口',secret:''},selected:{shopIds:[],groupId:'',shopSettings:{}},
      remote:{activeTasks:{old:{status:'running'}}}};
    const originals=new Map([
      ['publisher-state.json',JSON.stringify(old)],
      ['publisher-job.json',JSON.stringify({status:'running',tasks:[{status:'submitting'}]})],
      ['watchdog-activity.json',JSON.stringify({version:1,activeCount:1,uncertain:true})],
      ['watchdog-windows.json',JSON.stringify({version:1,windows:[]})]
    ]);
    for(const [name,content] of originals)fs.writeFileSync(path.join(userData,name),content);
    const exe=path.join(root,'聚水潭抖音上架.exe');
    const env={...process.env,JST_PUBLISHER_TEST:'1',JST_TEST_USER_DATA:userData};
    const child=spawn(exe,['--watchdog-diagnostic'],{windowsHide:true,env,stdio:['ignore','ignore','pipe']});
    let stderr='',normal=null;child.stderr.on('data',part=>{stderr=(stderr+part.toString()).slice(-2000);});
    try{
      const markerFile=path.join(userData,'watchdog-diagnostic.json'),deadline=Date.now()+30000;
      while(!fs.existsSync(markerFile)&&Date.now()<deadline){
        if(child.exitCode!==null)throw new Error('诊断进程提前退出 '+stderr);
        await pause(100);
      }
      assert.ok(fs.existsSync(markerFile),'诊断身份未生成 '+stderr);
      const marker=JSON.parse(fs.readFileSync(markerFile,'utf8'));
      const version=JSON.parse(fs.readFileSync(path.join(project,'package.json'),'utf8')).version;
      const tree=appTreeHash(appRoot),exeHash=executableHash(exe);
      function checkInstallation(value){
        assert.equal(value.appVersion,version);
        assert.equal(value.executablePath,exe);
        assert.equal(value.executableSha256,exeHash);
        assert.equal(value.appTreeSha256,tree);
      }
      assert.equal(marker.mode,'diagnostic');assert.equal(marker.processId,child.pid);
      checkInstallation(marker);
      const second=spawn(exe,[],{windowsHide:true,env,stdio:'ignore'});
      const exited=await Promise.race([once(second,'exit'),pause(10000).then(()=>null)]);
      if(!exited){second.kill();throw new Error('普通实例未让出单实例锁');}
      assert.equal(exited[0],0);
      await pause(2000);
      assert.equal(requests,0,'诊断模式不能领取或访问平台');
      for(const [name,content] of originals)assert.equal(fs.readFileSync(path.join(userData,name),'utf8'),content,name);
      const firstExit=once(child,'exit');child.kill();await firstExit;
      normal=spawn(exe,[],{windowsHide:true,env,stdio:'ignore'});
      const normalDeadline=Date.now()+30000,activity=path.join(userData,'watchdog-activity.json');
      let active;
      while(Date.now()<normalDeadline){
        if(normal.exitCode!==null)throw new Error('模拟普通进程提前退出');
        try{active=JSON.parse(fs.readFileSync(activity,'utf8'));if(active.processId===normal.pid)break;}catch{}
        await pause(100);
      }
      assert.equal(active?.processId,normal.pid,'普通进程未就绪');
      checkInstallation(active);
      assert.equal(active.uncertain,true,'旧的未确认写入仍需核查');
      const before=fs.readFileSync(markerFile,'utf8');
      const third=spawn(exe,['--watchdog-diagnostic'],{windowsHide:true,env,stdio:'ignore'});
      const thirdExit=await Promise.race([once(third,'exit'),pause(10000).then(()=>null)]);
      if(!thirdExit){third.kill();throw new Error('诊断实例未让出单实例锁');}
      assert.equal(thirdExit[0],0);
      assert.equal(fs.readFileSync(markerFile,'utf8'),before,'诊断实例不能替换正在运行的普通实例');
      assert.equal(normal.exitCode,null,'现有普通进程继续运行');
    }finally{
      if(child.exitCode===null)child.kill();
      if(normal&&normal.exitCode===null)normal.kill();
      await new Promise(resolve=>server.close(resolve));
    }
  });
