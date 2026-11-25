import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {PublishingCoordinator} from '../src/coordinator.js';
import {StateStore} from '../src/state.js';

const require=createRequire(import.meta.url);
const dependencies=createRequire(path.join(process.env.JST_DEPS_ROOT||process.cwd(),'package.json'));

test('并发设置默认四、独立保存并在重启后恢复',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-concurrency-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const bundle=path.join(dir,'workspace.cjs');
  dependencies('esbuild').buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
    nodePaths:[path.join(process.env.JST_DEPS_ROOT||process.cwd(),'node_modules')],
    external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
  const {createWorkspace}=require(bundle);
  const makeStore=name=>new StateStore(path.join(dir,name),{});
  const create=store=>createWorkspace({store,notificationStore:store,directoryFor:()=>dir,boundProfile:null,
    openProfile:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:new PublishingCoordinator(),
    templatePath:path.join(dir,'template.json'),buildPayload:async()=>{},carrierPending:()=>false,engineDirectory:dir});
  const first=makeStore('first'),other=makeStore('other'),a=create(first),b=create(other);
  assert.equal((await a.handlers.get('config')()).vendorConcurrency,4);
  assert.equal((await a.handlers.get('vendor-concurrency')({value:7})).vendorConcurrency,7);
  assert.equal((await b.handlers.get('config')()).vendorConcurrency,4);
  for(const value of [0,21,1.5,'',null])await assert.rejects(a.handlers.get('vendor-concurrency')({value}),/1 至 20/);
  assert.equal((await a.handlers.get('config')()).vendorConcurrency,7);
  const reopened=create(makeStore('first'));
  assert.equal((await reopened.handlers.get('config')()).vendorConcurrency,7);
  a.closeRemote();b.closeRemote();reopened.closeRemote();
});
