import fs from 'node:fs';
import {spawn} from 'node:child_process';

export function runEngine(executable,input){
  return new Promise((resolve,reject)=>{
    if(!fs.existsSync(executable)){reject(new Error('上架转换组件不存在'));return;}
    const child=spawn(executable,[],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output='',settled=false;
    const fail=message=>{if(settled)return;settled=true;reject(new Error(String(message).slice(0,300)));};
    const timer=setTimeout(()=>{child.kill();fail('商品转换超时');},60000);
    child.on('error',()=>{clearTimeout(timer);fail('无法启动商品转换组件');});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{output+=chunk;if(output.length>20*1024*1024){child.kill();fail('商品数据过大');}});
    child.stderr.resume();
    child.on('close',()=>{
      clearTimeout(timer);if(settled)return;
      let result;try{result=JSON.parse(output);}catch{fail('商品转换组件返回无效数据');return;}
      if(!result.ok){fail(result.error||'商品转换失败');return;}
      settled=true;resolve(result.payload);
    });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(input));
  });
}
