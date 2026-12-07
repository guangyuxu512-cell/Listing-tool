import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {fileURLToPath} from 'node:url';
import {PublisherProcess} from '../src/publisher-process.js';

const script=fileURLToPath(new URL('./fixtures/publisher-fake-child.cjs',import.meta.url));
test('店铺子进程取得该窗口的验证许可，异常时保守拒绝',async()=>{
  for(const mode of ['allow','deny','error','missing']){
    const child=new EventEmitter();child.connected=true;let reply;
    child.send=message=>{
      if(message.type==='start')queueMicrotask(()=>child.emit('message',{type:'verification-permission',id:17}));
      if(message.type==='response'&&message.id===17){reply=message;
        queueMicrotask(()=>{child.emit('message',{type:'result',job:{status:'finished',tasks:[]}});child.connected=false;child.emit('close',0);});}
    };
    const permission=mode==='missing'?undefined:async()=>{if(mode==='error')throw new Error('unavailable');return mode==='allow';};
    const worker=new PublisherProcess({script,directory:process.cwd(),forkChild:()=>child,mayAutoVerify:permission});
    await worker.run({});assert.equal(reply.value,mode==='allow',mode);
  }
});
