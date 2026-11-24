import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSync} from 'esbuild';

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
