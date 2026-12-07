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
