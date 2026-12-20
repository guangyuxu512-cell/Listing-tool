import fs from 'node:fs';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';

const nonce = /^[a-f0-9]{32}$/;
function read(file) {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 4096) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* no active handover */ }
  return null;
}

function save(directory, name, value) {
  writeFileAtomic.sync(path.join(directory, name), JSON.stringify(value), {mode:0o600, fsync:true});
}

export function requestUpdateExit({directory, activity, workspaces, close, now=Date.now}) {
  if (!activity?.identity || activity.updating) return false;
  const request = read(path.join(directory, 'watchdog-update-request.json'));
  const identity = activity.identity;
  if (request?.version !== 1 || typeof request.nonce !== 'string' || !nonce.test(request.nonce) || request.processId !== identity.processId ||
      request.processStartedAt !== identity.processStartedAt || request.executablePath !== identity.executablePath ||
      request.from !== identity.appVersion || !Number.isSafeInteger(request.expires) ||
      request.expires <= now() || request.expires > now()+60000 ||
      workspaces().some(w => w.busy || w.hasUnstagedFeedback)) return false;
  try {
    if (!activity.prepareUpdate()) return false;
    save(directory, 'watchdog-update-exit.json', request);
    close();
    return true;
  } catch {
    activity.updating = false;
    return false;
  }
}

// Before opening any workspace, prove the new process can load the installed
// runtime. Never run ordinary startup on timeout or a stale confirmation.
export async function waitForUpdateCommit({directory, appRoot, executablePath, appVersion,
  id, now=Date.now, sleep=ms=>new Promise(resolve=>setTimeout(resolve, ms))}) {
  if (typeof id !== 'string' || !nonce.test(id)) return false;
  const pkg = read(path.join(appRoot,'package.json'));
  if (pkg?.name !== 'jushuitan-douyin-publisher' || pkg.version !== appVersion ||
      pkg.siyuWatchdogUpdate !== 1 || pkg.main !== 'dist/main.cjs' ||
      fs.realpathSync.native(appRoot).toLowerCase() !==
      fs.realpathSync.native(path.join(path.dirname(executablePath),'resources','app')).toLowerCase()) return false;
  const ready = {version:1,nonce:id,processId:process.pid,executablePath,appVersion};
  save(directory,'watchdog-update-ready.json',ready);
  const end = now()+45000;
  while (now() < end) {
    const commit = read(path.join(directory,'watchdog-update-commit.json'));
    if (commit?.version === 1 && commit.nonce === id && commit.processId === ready.processId &&
        commit.appVersion === appVersion && commit.executablePath === executablePath) return true;
    await sleep(200);
  }
  return false;
}
