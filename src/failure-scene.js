import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {loginPageState} from './login-page.js';

// Failure-scene evidence packs: when login recovery or verification stops,
// capture what the window actually showed (screenshot, page state, gate and
// reason, autoLogin snapshot, recent events) so the next diagnosis starts
// from evidence instead of guesses. Capture is best-effort and never blocks
// the main flow; secrets are recorded only as presence + hash.

export const SCENE_BUSINESS_CODES = ['1006', '401', '403', '10209998', '1020200'];
export const MAX_FAILURE_SCENES = 20;

const SLIDER_SELECTORS = ['#aliyunCaptcha-window-popup', '#aliyunCaptcha-img', '#aliyunCaptcha-puzzle',
  '#aliyunCaptcha-sliding-slider', '#aliyunCaptcha-btn-refresh'];

export function sceneStamp(now = Date.now()) {
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

export function sanitizeSetting(setting) {
  if (!setting || typeof setting !== 'object') return null;
  const clean = {...setting};
  const secret = typeof clean.secret === 'string' ? clean.secret : '';
  clean.secret = {present: !!secret,
    sha256: secret ? createHash('sha256').update(secret).digest('hex') : ''};
  return clean;
}

export function pruneFailureScenes(directory, maxScenes = MAX_FAILURE_SCENES) {
  try {
    const entries = fs.readdirSync(directory, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && /^\d{8}T\d{6}Z?-/.test(entry.name))
      .map(entry => entry.name).sort().reverse();
    for (const name of entries.slice(maxScenes))
      fs.rmSync(path.join(directory, name), {recursive: true, force: true});
    return entries.slice(0, maxScenes);
  } catch { return []; }
}

async function probePage(cdp) {
  const info = {};
  try { info.page = await cdp.evaluate("({url:location.href,title:document.title})", 3000); } catch {}
  try {
    info.sliderSelectors = await cdp.evaluate(`(() => {
      const result = {};
      for (const selector of ${JSON.stringify(SLIDER_SELECTORS)}) {
        const element = document.querySelector(selector);
        result[selector] = {present: !!element,
          visible: !!element && element.getClientRects().length > 0 &&
            getComputedStyle(element).visibility !== 'hidden'};
      }
      return result;
    })()`, 3000);
  } catch {}
  try {
    const state = await cdp.evaluate(`(${loginPageState.toString()})()`, 3000);
    info.rejection = state?.kind === 'rejected' ? {kind: state.kind, reason: state.reason || ''} : null;
  } catch {}
  return info;
}

export function createFailureSceneRecorder({directory, now = Date.now, maxScenes = MAX_FAILURE_SCENES,
  readSetting = null, readEventsTail = null} = {}) {
  async function capture({profileId = '', event = '', gate = '', reasonCode = '', status = '',
    page = null, pages = null, setting = undefined, verdict = null, recentCodes = null} = {}) {
    try {
      fs.mkdirSync(directory, {recursive: true});
      const stamp = sceneStamp(now());
      const suffix = String(profileId || '').slice(0, 8) || 'unknown';
      let sceneId = `${stamp}-${suffix}`;
      let dir = path.join(directory, sceneId);
      for (let attempt = 2; fs.existsSync(dir); attempt++) {
        sceneId = `${stamp}-${suffix}-${attempt}`;
        dir = path.join(directory, sceneId);
      }
      fs.mkdirSync(dir, {recursive: true});
      const events = readEventsTail ? await readEventsTail(50) : [];
      const codes = recentCodes || events
        .filter(item => SCENE_BUSINESS_CODES.includes(String(item?.code || '')))
        .slice(-10).map(item => ({code: String(item.code), at: item.at || ''}));
      const manifest = {
        sceneId, at: new Date(now()).toISOString(), profileId, event, gate,
        reasonCode: String(reasonCode || ''), status: String(status || ''),
        page: page?.url ? {url: page.url} : null,
        pages: Array.isArray(pages) ? pages.map(item => ({id: item.id || '', url: item.url || ''})) : null,
        sliderSelectors: null, rejection: null,
        recentBusinessCodes: codes,
        captchaVerdict: verdict ? {version: verdict.version ?? null, passed: !!verdict.passed} : null,
        screenshot: 'skipped: no page'
      };
      const cdp = page?.cdp;
      if (cdp) {
        const info = await probePage(cdp);
        if (info.page) manifest.page = info.page;
        manifest.sliderSelectors = info.sliderSelectors || null;
        manifest.rejection = info.rejection || null;
        try {
          const shot = await cdp.send('Page.captureScreenshot', {format: 'png'}, 10000);
          if (!shot?.data) throw new Error('empty screenshot');
          fs.writeFileSync(path.join(dir, 'screenshot.png'), Buffer.from(shot.data, 'base64'));
          manifest.screenshot = 'screenshot.png';
        } catch (error) {
          manifest.screenshot = 'skipped: ' + String(error?.message || error).slice(0, 120);
        }
      }
      const snapshot = setting !== undefined ? setting
        : readSetting ? await readSetting(profileId).catch(() => null) : null;
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
      fs.writeFileSync(path.join(dir, 'state-snapshot.json'),
        JSON.stringify(sanitizeSetting(snapshot), null, 2));
      fs.writeFileSync(path.join(dir, 'events-tail.jsonl'),
        events.map(item => JSON.stringify(item)).join('\n') + (events.length ? '\n' : ''));
      pruneFailureScenes(directory, maxScenes);
      return {sceneId, dir, manifest};
    } catch { return null; }
  }
  return {capture, directory};
}
