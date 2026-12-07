import fs from 'node:fs';
import {spawn} from 'node:child_process';

// Each BitBrowser profile starts its own short-lived slider process.
export function runSliderWorker(executable,{port,targetId,expectedKey=''}) {
  if(!fs.existsSync(executable))return Promise.reject(new Error('自动验证组件不存在'));
  if(!Number.isInteger(port)||port<1024||port>65535||!/^[a-f0-9]{32}$/i.test(String(targetId||'')))
    return Promise.reject(new Error('比特验证窗口无效'));
  if(expectedKey&&!/^[a-f0-9]{64}$/.test(expectedKey))return Promise.reject(new Error('验证图片标识无效'));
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
    child.stdin.end(JSON.stringify({port,targetId,...(expectedKey?{expectedKey}:{})}));
  });
}
