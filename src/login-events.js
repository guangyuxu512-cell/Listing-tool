import fs from 'node:fs';
import path from 'node:path';

// Append-only JSONL log of login-recovery events (time, profile, event,
// gate, reason code). Events must never carry credentials, tokens or
// request bodies; callers pass only identifiers and outcome codes.
export function createLoginEventLog({file, now = Date.now} = {}) {
  function append(event) {
    try {
      fs.mkdirSync(path.dirname(file), {recursive: true});
      const line = JSON.stringify({at: new Date(now()).toISOString(), ...event}) + '\n';
      fs.appendFileSync(file, line, {mode: 0o600});
      return line;
    } catch { return null; }
  }
  function tail(count = 50) {
    try {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-count).map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
  }
  return {append, tail, file};
}
