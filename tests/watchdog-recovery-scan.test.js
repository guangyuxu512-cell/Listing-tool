import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {unresolvedJob,unresolvedState,hasUnresolvedWork} from '../src/watchdog-recovery-scan.js';

test('only live and unconfirmed local or remotely leased work blocks idle', () => {
  const state={version:1,vendor:{},localStoreTasks:{a:{status:'finished'}}};
  assert.equal(unresolvedState(state),false);
  assert.equal(unresolvedState({...state,remote:{activeTasks:{x:{final:{}}}}}),true);
  assert.equal(unresolvedState({...state,localStoreTasks:{a:{status:'queued'}}}),true);
  assert.equal(unresolvedState({...state,localStoreTasks:{a:{status:'stopped',counts:{uncertain:1}}}}),true);
  assert.equal(unresolvedState({...state,localStoreTasks:{a:{status:'finished',counts:{uncertain:'bad'}}}}),true);
  assert.equal(unresolvedState({version:1}),true);
});

test('unresolved platform writes and unfinished receipts remain protected', () => {
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success'}]}),false);
  assert.equal(unresolvedJob({status:'running',tasks:[]}),true);
  assert.equal(unresolvedJob({status:'stopped',autoResume:true,tasks:[{status:'queued'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'uncertain'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'unrecognized'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',receipt:{scope:{},data:{}}}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',receipt:{scope:{},data:{},staged:1}}]}),false);
  assert.equal(unresolvedJob({status:'finished'}),true);
});

test('recovery scan ignores old backups but never ignores another account or an unacknowledged receipt', () => {
  const root=path.resolve('synthetic-profile'), owner='a'.repeat(64), other='b'.repeat(64);
  const profile='c'.repeat(32), sub='d'.repeat(32);
  const files=new Map(), dirs=new Map();
  const dir=(name,type='directory')=>({name,isDirectory:()=>type==='directory',isFile:()=>type==='file'});
  const at=(...items)=>path.join(root,...items);
  const missing=()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});};
  const io={readFileSync:file=>files.has(file)?JSON.stringify(files.get(file)):missing(),
    readdirSync:folder=>dirs.has(folder)?dirs.get(folder):missing()};
  files.set(at('publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('browser-profiles'),[dir(profile)]);
  files.set(at('browser-profiles',profile,'publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('account-jobs'),[dir(owner),dir(other)]);
  files.set(at('account-jobs',owner,'publisher-job.json'),{status:'finished',tasks:[{status:'success'}]});
  files.set(at('publisher-job.json'),{accountKey:owner,status:'running',tasks:[{status:'submitting'}]});
  dirs.set(at('account-jobs',owner,'remote-jobs'),[dir(sub)]);
  files.set(at('account-jobs',owner,'remote-jobs',sub,'publisher-job.json'),{status:'finished',tasks:[{status:'success'}]});
  assert.equal(hasUnresolvedWork(root,io),false,'已迁移账号的旧根记录不会误报');
  dirs.set(at('account-jobs',other,'listing-receipts'),[dir('e'.repeat(64)+'-1.json','file')]);
  assert.equal(hasUnresolvedWork(root,io),true);
  dirs.set(at('account-jobs',other,'listing-receipts'),[]);
  files.get(at('publisher-job.json')).pendingTasks=[{accountKey:other,status:'uncertain'}];
  assert.equal(hasUnresolvedWork(root,io),true,'其他账号的旧待确认不能被迁移记录掩盖');
});

test('an unreadable live record is never treated as idle', () => {
  const io={readFileSync:()=>{throw new Error('access denied');},readdirSync:()=>[]};
  assert.equal(hasUnresolvedWork(path.resolve('synthetic-profile'),io),true);
});
