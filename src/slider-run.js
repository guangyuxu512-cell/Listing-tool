import fs from 'node:fs';
import path from 'node:path';
import {execFile,spawn} from 'node:child_process';

// An older process may survive a parent crash. Since its target is supplied
// over stdin, a later process cannot safely infer which profile it belongs to.
export function sliderExecutableName(platform=process.platform){return platform==='win32'?'jst-slider.exe':'jst-slider'}
export async function sliderWorkersIdle({platform=process.platform,run=execFile}={}) {
  if(platform==='darwin'){
    return new Promise(resolve=>{
      run('pgrep',['-x','jst-slider'],{timeout:7000,encoding:'utf8'},
        (error,stdout)=>resolve(Boolean(error&&error.code===1&&!String(stdout||'').trim())));
    });
  }
  if(platform!=='win32')return false;
  const command='$ErrorActionPreference="Stop"; [Console]::Out.Write(@(Get-CimInstance Win32_Process -Filter "Name=\'jst-slider.exe\'").Count)';
  return new Promise(resolve=>{
    run('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',command],
      {windowsHide:true,timeout:7000,encoding:'utf8'},(error,stdout)=>resolve(!error&&String(stdout).trim()==='0'));
  });
}

// Each BitBrowser profile starts its own short-lived slider process.
export function runSliderWorker(executable,{port,targetId,expectedKey='',expectedAccountKey='',bindingGuard=null}={}) {
  if(!fs.existsSync(executable))return Promise.reject(new Error('自动验证组件不存在'));
  if(!Number.isInteger(port)||port<1024||port>65535||!/^[a-f0-9]{32}$/i.test(String(targetId||'')))
    return Promise.reject(new Error('比特验证窗口无效'));
  if(expectedKey&&!/^[a-f0-9]{64}$/.test(expectedKey))return Promise.reject(new Error('验证图片标识无效'));
  if(expectedAccountKey&&!/^[a-f0-9]{64}$/.test(expectedAccountKey))return Promise.reject(new Error('验证账号标识无效'));
  if(bindingGuard&&(!/^[a-f0-9]{32}$/i.test(String(bindingGuard.profileId||''))||
    bindingGuard.accountKey!==expectedAccountKey||!path.isAbsolute(bindingGuard.vendorFile||'')||
    !path.isAbsolute(bindingGuard.credentialsFile||'')||
    !/^[a-f0-9]{64}$/.test(String(bindingGuard.vendorSecretHash||''))||
    !/^[a-f0-9]{64}$/.test(String(bindingGuard.credentialsSecretHash||''))))
    return Promise.reject(new Error('验证绑定无法确认'));
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,[],{windowsHide:true,stdio:['pipe','pipe','pipe'],
      env:{...process.env,PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8'}});
    let output='',settled=false;
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve(value)};
    const timer=setTimeout(()=>{child.kill();finish(new Error('自动验证组件超时'))},40000);
    child.on('error',()=>finish(new Error('无法启动自动验证组件')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{output+=chunk;if(output.length>65536){child.kill();finish(new Error('自动验证组件返回异常'))}});
    child.stderr.resume();
    child.on('close',()=>{
      const line=output.split(/\r?\n/).find(value=>value.startsWith('JSTSLIDER:'));
      let result;try{result=JSON.parse(line.slice(10))}catch{return finish(new Error('自动验证组件返回异常'))}
      if(typeof result?.attempted!=='boolean')return finish(new Error('自动验证组件返回异常'));
      finish(null,result);
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({port,targetId,...(expectedKey?{expectedKey}:{}),
      ...(expectedAccountKey?{expectedAccountKey}:{}),...(bindingGuard?{bindingGuard}:{})}));
  });
}
