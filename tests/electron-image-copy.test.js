import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const runtime=process.env.JST_ELECTRON_HOME;
test('真实发行运行时压缩超限 JPEG、透明 PNG 和 WebP，不使用真实窗口',
  {skip:!runtime&&'设置 JST_ELECTRON_HOME 后执行隔离包测试',timeout:120000},async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-image-electron-'));
    t.diagnostic('模拟运行时 '+root);
    const app=path.join(root,'resources/app'),user=path.join(root,'isolated');
    function linkTree(from,to){
      fs.mkdirSync(to,{recursive:true});
      for(const item of fs.readdirSync(from,{withFileTypes:true})){
        const src=path.join(from,item.name),dst=path.join(to,item.name);
        if(dst===app)continue;
        if(item.isDirectory())linkTree(src,dst);
        else if(item.isFile())fs.linkSync(src,dst);
      }
    }
    linkTree(runtime,root);
    fs.mkdirSync(app,{recursive:true});fs.mkdirSync(user);
    createRequire(import.meta.url)('esbuild').buildSync({entryPoints:['tests/fixtures/image-copy-smoke.cjs'],
      bundle:true,platform:'node',format:'cjs',external:['electron'],outfile:path.join(app,'index.js')});
    fs.writeFileSync(path.join(app,'package.json'),JSON.stringify({name:'listing-image-smoke',main:'index.js',version:'1.0.0'}));
    await promisify(execFile)(path.join(root,'聚水潭抖音上架.exe'),[],{
      env:{...process.env,JST_IMAGE_TEST_ROOT:user},windowsHide:true,timeout:110000});
    const output=fs.readFileSync(path.join(user,'result.json'),'utf8');
    assert.equal(JSON.parse(output).length,3);t.diagnostic(output);
  });
