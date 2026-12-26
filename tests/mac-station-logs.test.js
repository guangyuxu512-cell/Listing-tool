import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stationLogRoot} from '../src/mac/station-log-root.mjs';

test('Finder and manager use one matching route, with no required credentials',()=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'listing-station-')));
  function add(id,deviceId=id){
    const root=join(dir,'店群工作站','data','workstation',id);
    mkdirSync(join(root,'execution-v1'),{recursive:true});
    writeFileSync(join(root,'execution-v1','route.json'),JSON.stringify({version:1,deviceId}));
    return root;
  }
  assert.equal(stationLogRoot(dir),null);
  const stale=add(randomUUID(),randomUUID());
  assert.equal(stationLogRoot(dir),null);
  const real=add(randomUUID());
  assert.equal(stationLogRoot(dir),real);
  assert.equal(stationLogRoot(dir,real),real);
  assert.equal(stationLogRoot(dir,stale),null);
  add(randomUUID());
  assert.equal(stationLogRoot(dir),null);
  assert.equal(stationLogRoot(dir,real),null);
});
