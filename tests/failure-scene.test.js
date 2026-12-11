import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createFailureSceneRecorder,sanitizeSetting,pruneFailureScenes} from '../src/failure-scene.js';
import {createLoginEventLog} from '../src/login-events.js';

const profileId='d347100498a94641bc739a7fb25ebca3';
function tempDir(){
  return fs.mkdtempSync(path.join(os.tmpdir(),'jst-scenes-'));
}
function fakeCdp({screenshotFails=false}={}){
  return {
    evaluate:async expression=>{
      if(expression.includes('location.href'))return {url:'https://account.scm121.com/user/login',title:'登录'};
      if(expression.includes('aliyunCaptcha'))return {'#aliyunCaptcha-window-popup':{present:true,visible:true},
        '#aliyunCaptcha-img':{present:true,visible:true}};
      return {kind:'rejected',reason:'password',submitting:false};
    },
    send:async method=>{
      if(screenshotFails)throw new Error('capture failed');
      assert.equal(method,'Page.captureScreenshot');
      return {data:Buffer.from('png-bytes').toString('base64')};
    }
  };
}

test('现场包包含截图、manifest、状态快照和事件尾，字段完整',async()=>{
  const directory=tempDir();
  const events=createLoginEventLog({file:path.join(directory,'login-events.jsonl')});
  events.append({event:'session_observation',profileId,code:'10209998',status:'needs_verification'});
  events.append({event:'challenge_attempt',profileId,code:'unconfirmed',status:'unconfirmed'});
  const recorder=createFailureSceneRecorder({directory:path.join(directory,'failure-scenes'),
    readEventsTail:count=>events.tail(count)});
  const scene=await recorder.capture({profileId,event:'challenge_unconfirmed',gate:'challenge_budget',
    reasonCode:'unconfirmed',status:'聚水潭登录验证未确认，需要处理',
    page:{cdp:fakeCdp(),url:'https://account.scm121.com/user/login'},
    pages:[{id:'tab-1',url:'https://account.scm121.com/user/login'}],
    setting:{secret:'ENCRYPTED-SECRET-VALUE',challengeOutcome:'unconfirmed',challengeAttempts:3,challengeRounds:1,
      pendingLoginVerification:true,loginRejected:''},
    verdict:{version:2,passed:false}});
  assert.ok(scene.sceneId.endsWith('-d3471004'));
  const manifest=JSON.parse(fs.readFileSync(path.join(scene.dir,'manifest.json'),'utf8'));
  assert.equal(manifest.event,'challenge_unconfirmed');
  assert.equal(manifest.gate,'challenge_budget');
  assert.equal(manifest.reasonCode,'unconfirmed');
  assert.equal(manifest.profileId,profileId);
  assert.equal(manifest.page.url,'https://account.scm121.com/user/login');
  assert.equal(manifest.sliderSelectors['#aliyunCaptcha-window-popup'].visible,true);
  assert.deepEqual(manifest.rejection,{kind:'rejected',reason:'password'});
  assert.deepEqual(manifest.captchaVerdict,{version:2,passed:false});
  assert.equal(manifest.screenshot,'screenshot.png');
  assert.ok(manifest.recentBusinessCodes.some(item=>item.code==='10209998'));
  assert.equal(fs.readFileSync(path.join(scene.dir,'screenshot.png'),'utf8'),'png-bytes');
  const snapshot=fs.readFileSync(path.join(scene.dir,'state-snapshot.json'),'utf8');
  assert.ok(!snapshot.includes('ENCRYPTED-SECRET-VALUE'));
  const parsed=JSON.parse(snapshot);
  assert.equal(parsed.secret.present,true);
  assert.match(parsed.secret.sha256,/^[a-f0-9]{64}$/);
  assert.equal(parsed.challengeAttempts,3);
  const tail=fs.readFileSync(path.join(scene.dir,'events-tail.jsonl'),'utf8').trim().split('\n');
  assert.equal(tail.length,2);
});

test('截图失败或无页面时现场包仍落盘并在 manifest 注明',async()=>{
  const directory=tempDir();
  const recorder=createFailureSceneRecorder({directory});
  const failed=await recorder.capture({profileId,event:'login_recovery_failed',gate:'recovery',
    page:{cdp:fakeCdp({screenshotFails:true})}});
  assert.match(failed.manifest.screenshot,/^skipped: capture failed/);
  assert.ok(fs.existsSync(path.join(failed.dir,'manifest.json')));
  const noPage=await recorder.capture({profileId,event:'session_expired',gate:'session_observer',reasonCode:'1006'});
  assert.equal(noPage.manifest.screenshot,'skipped: no page');
  assert.deepEqual(noPage.manifest.recentBusinessCodes,[]);
});

test('保留策略只留最近 20 个现场，删最旧的',async()=>{
  const directory=tempDir();
  let tick=Date.parse('2026-12-11T00:00:00Z');
  const recorder=createFailureSceneRecorder({directory,now:()=>tick});
  for(let i=0;i<25;i++){tick+=1000;await recorder.capture({profileId,event:'session_expired'});}
  const kept=fs.readdirSync(directory).sort();
  assert.equal(kept.length,20);
  assert.ok(kept[0].includes('000006'));
  assert.deepEqual(pruneFailureScenes(directory,20),kept.slice().reverse());
});

test('sanitizeSetting 只记 secret 有无与哈希',()=>{
  assert.equal(sanitizeSetting(null),null);
  const clean=sanitizeSetting({secret:'',challengeAttempts:3});
  assert.deepEqual(clean.secret,{present:false,sha256:''});
  assert.equal(clean.challengeAttempts,3);
});
