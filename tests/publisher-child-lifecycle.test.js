import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {PublisherProcess} from '../src/publisher-process.js';

const script=fileURLToPath(new URL('../src/publisher-child.js',import.meta.url));
const accountKey='a'.repeat(64),profileId='b'.repeat(32);
function makeInput(directory,count=1){
  const productIds=Array.from({length:count},(_,i)=>'product-'+i);
  const plan=[{shop:{id:'1',name:'测试店'},groupId:'group',freightId:'7',productIds}];
  const results=[{shopId:'1',reports:productIds.map(id=>({id,title:id,issues:['测试缺项']}))}];
  return {directory,engineDirectory:directory,auth:{accountKey,token:'test',gwfp:'test'},
    cloud:{base:'https://example.com',token:'test'},template:{},useParentVendor:true,
    prepared:{accountKey,profileId,saleType:2,plan,results}};
}
function temporary(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'publisher-child-lifecycle-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}

test('真实工作进程正常结束后不把关闭 IPC 误记为手动停止', {timeout:30000},async t=>{
  const directory=temporary(t),worker=new PublisherProcess({script,directory});
  const outcome=await worker.run(makeInput(directory));
  const saved=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
  assert.equal(outcome.status,'finished');assert.equal(saved.status,'finished');
  assert.equal(saved.stopReason,undefined);assert.equal(saved.autoResume,true);
});

test('主程序意外断开时保留未执行任务的自动恢复资格', {timeout:30000},async t=>{
  const directory=temporary(t),sockets=new Set();let connected;
  const networkStarted=new Promise(resolve=>{connected=resolve;});
  const server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});
    socket.on('close',()=>sockets.delete(socket));connected();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{for(const socket of sockets)socket.destroy();server.close();});
  const child=fork(script,[],{stdio:['ignore','ignore','ignore','ipc']});
  const ended=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{let info='';try{const saved=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
      info=JSON.stringify({status:saved.status,reason:saved.stopReason?.kind,auto:saved.autoResume,
        finishedAt:saved.finishedAt,statuses:saved.tasks?.map(row=>row.status),exitCode:child.exitCode,connected:child.connected});}catch{}
      child.kill();reject(new Error('工作进程断开后未退出 '+info));},10000);
    child.on('error',reject);
    // Windows may not emit close after the parent explicitly disconnects IPC;
    // the exit event is enough here because the journal is written synchronously.
    child.on('exit',code=>{clearTimeout(timer);resolve(code);});
  });
  const input=makeInput(directory,2);
  input.cloud.base='https://127.0.0.1:'+server.address().port;
  input.prepared.streamChecks=true;
  input.prepared.results[0].reports[0]={id:'product-0',title:'test',pendingCheck:true,issues:[]};
  child.send({type:'start',input});
  await networkStarted;assert.equal(child.connected,true);child.disconnect();
  await ended;
  const saved=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
  assert.equal(saved.autoResume,true);assert.equal(saved.stopReason?.kind,'worker');
  assert.ok(saved.tasks.some(row=>row.status==='queued'));
});
