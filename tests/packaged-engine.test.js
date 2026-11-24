import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

test('实际随程序打包的转换组件与已发布版本的数据包一致',
  {timeout:120000,skip:process.platform!=='win32'},()=>{
    const executable=path.resolve('runtime','publisher-engine.exe');
    const result=spawnSync('python',['-m','unittest','discover','-s','engine','-p','test_worker.py',
      '-k','test_payload_matches_previous_released_converter','-v'],{
      env:{...process.env,PUBLISHER_ENGINE_EXE:executable,PYTHONUTF8:'1'},
      encoding:'utf8',timeout:110000,windowsHide:true});
    assert.equal(result.error,undefined,result.error?.message);
    assert.equal(result.status,0,result.stderr||result.stdout);
    assert.match(result.stderr,/Ran 1 test/);
  });
