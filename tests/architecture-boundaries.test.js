import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSync} from 'esbuild';

test('两端同一桌面主程序、账号、店铺、任务和预检，Windows 不加载 Mac 适配',()=>{
  const graph=entry=>Object.keys(buildSync({entryPoints:[entry],bundle:true,platform:'node',
    write:false,metafile:true,logLevel:'silent',external:['electron','bufferutil','utf-8-validate']}).metafile.inputs)
    .map(file=>file.replaceAll('\\','/')).filter(file=>file.startsWith('src/'));
  const mac=graph('src/mac/main.mjs'),win=graph('src/main.js');
  for(const name of ['main','workspace','state','local-store-tasks','listing-inspector','login-recovery','vendor-read','vendor-queries','shops','product-images','preflight','listing-image-encode']){
    assert.ok(mac.includes('src/'+name+'.js'),name+' missing from preview');
    assert.ok(win.includes('src/'+name+'.js'),name+' missing from Windows');
  }
  assert.ok(mac.includes('src/mac/checks.mjs'));
  assert.deepEqual(win.filter(file=>/^src\/(?:mac|preview)\//.test(file)),[]);
});

test('数据转换与校验不依赖平台请求、工作区或文件系统',()=>{
  for(const entry of ['src/listing-payload.js','src/supplier-source.js']){
    const result=buildSync({entryPoints:[entry],bundle:true,platform:'node',write:false,metafile:true,logLevel:'silent'});
    const modules=Object.keys(result.metafile.inputs).map(value=>value.replaceAll('\\','/'));
    const external=Object.values(result.metafile.inputs).flatMap(value=>value.imports.filter(item=>item.external).map(item=>item.path));
    assert.ok(!modules.some(value=>/src\/(vendor-api|vendor-transport|workspace|cloud|publisher)\.js$/.test(value)),`${entry} 不应依赖请求或任务调度`);
    assert.deepEqual(external.filter(value=>/^(node:)?(fs|http|https|net|child_process)(\/|$)/.test(value)),[]);
  }
});

test('读取与准备模块不依赖商品提交或工作区入口',()=>{
  for(const entry of ['src/product-snapshot.js','src/listing-preparation.js','src/listing-outcome.js']){
    const result=buildSync({entryPoints:[entry],bundle:true,platform:'node',write:false,metafile:true,logLevel:'silent'});
    const modules=Object.keys(result.metafile.inputs).map(value=>value.replaceAll('\\','/'));
    assert.ok(!modules.some(value=>/src\/(listing-submission|workspace|workspace-remote|publisher)\.js$/.test(value)),
      `${entry} 不应依赖提交或工作区入口`);
  }
});
