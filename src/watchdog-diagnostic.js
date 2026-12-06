import fs from 'node:fs';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import {appTreeHash,executableHash} from './watchdog-activity.js';

// This mode never opens a workspace or touches any task, session or old
// watchdog checkpoint. The sentinel can identify this separate process.
export function writeDiagnosticMarker({directory,appRoot,executablePath,appVersion,processId,processStartedAt}) {
  const expectedRoot=path.join(path.dirname(executablePath),'resources','app');
  if(fs.realpathSync.native(appRoot).toLowerCase()!==fs.realpathSync.native(expectedRoot).toLowerCase())
    throw new Error('发行目录无效');
  const pkg=JSON.parse(fs.readFileSync(path.join(appRoot,'package.json'),'utf8'));
  if(pkg.name!=='jushuitan-douyin-publisher'||pkg.version!==appVersion||pkg.main!=='dist/main.cjs'||
    pkg.siyuWatchdogDiagnostic!==1)
    throw new Error('发行版本无效');
  if(!Number.isSafeInteger(processId)||processId<=0||!Number.isFinite(processStartedAt)||processStartedAt<=0)
    throw new Error('进程身份无效');
  const marker={version:1,mode:'diagnostic',processId,processStartedAt,executablePath,appVersion,
    executableSha256:executableHash(executablePath),appTreeSha256:appTreeHash(appRoot)};
  writeFileAtomic.sync(path.join(directory,'watchdog-diagnostic.json'),JSON.stringify(marker),
    {encoding:'utf8',mode:0o600,fsync:true});
  return marker;
}
