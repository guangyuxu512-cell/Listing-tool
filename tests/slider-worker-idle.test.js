import test from 'node:test';
import assert from 'node:assert/strict';
import {sliderWorkersIdle} from '../src/slider-run.js';

test('仅在本机能确认没有遗留验证组件时允许补偿',async()=>{
  for(const [output,error,expected] of [['0',null,true],['1',null,false],['',null,false],['0',new Error('unavailable'),false]]){
    const run=(program,args,options,callback)=>{
      assert.equal(program,'powershell.exe');assert.equal(options.windowsHide,true);
      assert.ok(args.includes('-NonInteractive'));callback(error,output);
    };
    assert.equal(await sliderWorkersIdle({platform:'win32',run}),expected);
  }
  assert.equal(await sliderWorkersIdle({platform:'linux'}),false);
});
test('macOS 用 pgrep 确认无遗留验证组件',async()=>{
  const run=(program,args,options,callback)=>{assert.equal(program,'pgrep');callback(Object.assign(new Error('none'),{code:1}),'');};
  assert.equal(await sliderWorkersIdle({platform:'darwin',run}),true);
  const busy=(p,a,o,cb)=>cb(null,'123\n');
  assert.equal(await sliderWorkersIdle({platform:'darwin',run:busy}),false);
});
