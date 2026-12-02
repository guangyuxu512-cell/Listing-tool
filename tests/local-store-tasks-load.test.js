import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalStoreTasks} from '../src/local-store-tasks.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(predicate){
  const end=Date.now()+20000;
  while(Date.now()<end){if(predicate())return;await tick();}
  throw new Error('模拟任务等待超时');
}
function memoryStore(profileId){
  return {data:{vendor:{profileId},localStoreTasks:{}},pending:Promise.resolve(),
    async read(){await this.pending;return structuredClone(this.data);},
    update(fn){const next=this.pending.then(()=>{const data=structuredClone(this.data);fn(data);this.data=data;});
      this.pending=next.catch(()=>{});return next;}};
}
function createFixture(profileId,paused){
  const store=memoryStore(profileId),events=[],attempts=new Map(),started=new Set();
  const sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})};
  let worker=false,releasePause;
  const gate=new Promise(resolve=>{releasePause=resolve;});
  async function run(task,proxy,signal,initial){
    const {shopId,groupId,freightId}=task.payload.targets[0],rows=[];
    started.add(shopId);
    for(let index=0;index<300&&!signal.aborted;index++){
      if(paused&&index===40){
        await Promise.race([gate,new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))]);
        if(signal.aborted)break;
      }
      const productId='product-'+(index%300),key=[profileId,shopId,productId].join('/');
      attempts.set(key,(attempts.get(key)||0)+1);
      const status=index%97===0?'uncertain':index%61===0?'failed':'success';
      rows.push({profileId,shopId,groupId,freightId,productId,status,price:index+100,stock:index+10});
      if(index%20===0)await tick();
    }
    const result={status:signal.aborted?'stopped':'finished',tasks:rows};
    if(initial)proxy.send('publisher:finished',result);
    return result;
  }
  const scheduler=new LocalStoreTasks({store,identity:async()=>({profileId,accountKey:'account-'+profileId}),
    isBusy:()=>worker,canAppend:()=>worker,
    bootstrap:async(task,proxy,signal,launching)=>{
      await launching();worker=true;void run(task,proxy,signal,true);return true;
    },
    append:async(task,proxy,signal,launching)=>{await launching();return run(task,proxy,signal,false);},
    recover:async()=>null,stopTask:()=>{},stopBootstrap:async()=>{},
    send:(to,name,value)=>{if(to&&!to.isDestroyed())to.send(name,value);}});
  const targets=(start,count)=>Array.from({length:count},(_,i)=>({shopId:String(start+i),shopName:'店'+(start+i),
    groupId:'group-'+(start+i),freightId:'freight-'+(start+i),count:300,saleType:1}));
  return {store,events,attempts,started,sender,scheduler,targets,releasePause};
}

test('模拟同一比特 50 店各 300 件，运行中加店、单店停止、验证等待及另一比特独立完成',
  {timeout:30000},async()=>{
    const one=createFixture('a'.repeat(32),true),two=createFixture('b'.repeat(32),false);
    const initial=await one.scheduler.start({targets:one.targets(1000,20),saleType:1},one.sender);
    await until(()=>one.started.size===20);
    const added=await one.scheduler.start({targets:one.targets(1020,30),saleType:1},one.sender);
    const other=await two.scheduler.start({targets:two.targets(2000,10),saleType:1},two.sender);
    await until(()=>one.started.size===50);
    const victim=initial.tasks[10];
    await until(()=>one.attempts.has(['a'.repeat(32),victim.shopId,'product-39'].join('/')));
    await one.scheduler.stop(victim.id,one.sender);
    await until(()=>two.scheduler.executions.size===0);
    assert.ok(one.scheduler.executions.size>0,'一个账号等待验证时，另一个账号应可完成');
    one.releasePause();await until(()=>one.scheduler.executions.size===0);
    assert.equal(initial.tasks.length+added.tasks.length,50);assert.equal(other.tasks.length,10);
    for(const fixture of [one,two]){
      const records=(await fixture.store.read()).localStoreTasks;
      for(const [key,count] of fixture.attempts)assert.equal(count,1,'不可重复提交 '+key);
      for(const row of Object.values(records)){
        const event=fixture.events.find(e=>e.name==='publisher:store-finished'&&e.value.taskId===row.id);
        assert.ok(event,'每个店应返回结果');assert.equal(event.value.shopId,row.shopId);
        assert.equal(row.status,row.id===victim.id?'stopped':'finished');
        assert.equal(event.value.tasks.length,row.id===victim.id?40:300);
        for(const product of event.value.tasks){
          assert.equal(product.profileId,fixture===one?'a'.repeat(32):'b'.repeat(32));
          assert.equal(product.shopId,row.shopId);assert.equal(product.groupId,'group-'+row.shopId);
          assert.equal(product.freightId,'freight-'+row.shopId);
          const index=Number(product.productId.slice(8));assert.equal(product.price,index+100);assert.equal(product.stock,index+10);
        }
      }
    }
    assert.equal(one.attempts.size,49*300+40);assert.equal(two.attempts.size,10*300);
  });
