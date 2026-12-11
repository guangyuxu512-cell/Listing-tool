import test from 'node:test';
import assert from 'node:assert/strict';
import {hasPendingLoginVerification,challengeBudgetLeaseExpired,bitOpenLeaseExpired,selectStaleTabs}
  from '../src/login-recovery.js';

const now=Date.parse('2026-12-11T17:00:00Z');

test('围栏租约：新围栏挡写，10 分钟后过期不再挡，无时间戳的旧围栏按过期读',()=>{
  assert.equal(hasPendingLoginVerification({pendingLoginVerification:true,pendingLoginVerificationAt:now-1000},now),true);
  assert.equal(hasPendingLoginVerification({pendingLoginVerification:true,pendingLoginVerificationAt:now-11*60_000},now),false);
  assert.equal(hasPendingLoginVerification({pendingLoginVerification:true},now),false);
  assert.equal(hasPendingLoginVerification({pendingLoginVerification:false},now),false);
  assert.equal(hasPendingLoginVerification({unconfirmedRetryUsed:true,unconfirmedChallengeCleared:false,
    unconfirmedRetryAt:now-1000},now),true);
  // 未确认补偿围栏不自行过期：靠恢复运行的预算租约重置 unconfirmedRetryUsed 解开
  assert.equal(hasPendingLoginVerification({unconfirmedRetryUsed:true,unconfirmedChallengeCleared:false,
    unconfirmedRetryAt:now-31*60_000},now),true);
  assert.equal(hasPendingLoginVerification({unconfirmedRetryUsed:false,unconfirmedChallengeCleared:false,
    pendingLoginVerification:true},now),false);
  assert.equal(hasPendingLoginVerification({unconfirmedRetryUsed:true,unconfirmedChallengeCleared:true,
    unconfirmedRetryAt:now-1000},now),false);
});

test('SY0002 死锁现场 d3471004：unconfirmed 预算耗尽加旧围栏，租约能解开',()=>{
  const deadlocked={challengeOutcome:'unconfirmed',challengeAttempts:3,challengeRounds:1,
    pendingLoginVerification:true,loginRejected:'',challengeAttempted:true,challengePassed:false,
    unconfirmedRetryUsed:true,challengeAt:now-31*60_000};
  // 写围栏（无时间戳旧围栏）已过期；未确认补偿围栏由预算租约在恢复运行时重置
  assert.equal(challengeBudgetLeaseExpired(deadlocked,now),true);
  assert.equal(hasPendingLoginVerification({...deadlocked,unconfirmedRetryUsed:false},now),false);
  // 刚尝试过的同形状不解开：租约未到不重置预算
  assert.equal(challengeBudgetLeaseExpired({...deadlocked,challengeAt:now-1000},now),false);
  // 已通过的挑战永远不重置
  assert.equal(challengeBudgetLeaseExpired({...deadlocked,challengePassed:true},now),false);
  // 密码被拒终局不参与预算重置
  assert.equal(challengeBudgetLeaseExpired({...deadlocked,loginRejected:'password'},now),false);
});

test('重置后停滞态：attempted 未清而 outcome 已空，租约到期仍能再重置',()=>{
  // SY0002 实测：第一次租约重置清了 outcome/attempts/rounds 但没清
  // challengeAttempted，canAttempt 需 passed、retry 需已耗尽 outcome，
  // 两条路都不触发，登录页滑块无人拖。
  const parked={challengeAttempted:true,challengePassed:false,challengeOutcome:'',
    challengeAttempts:0,challengeRounds:0,challengeAt:now-31*60_000,loginRejected:''};
  assert.equal(challengeBudgetLeaseExpired(parked,now),true);
  // 刚重置完的新鲜停滞态不立刻再重置（租约未到）
  assert.equal(challengeBudgetLeaseExpired({...parked,challengeAt:now-1000},now),false);
  // attempted 已清的干净状态不触发
  assert.equal(challengeBudgetLeaseExpired({...parked,challengeAttempted:false},now),false);
});

test('bitOpen 租约：未知态超过 10 分钟或无时间戳可复位，新近的仍等待',()=>{
  assert.equal(bitOpenLeaseExpired({bitOpenStarted:true,bitOpenStartedAt:now-11*60_000},now),true);
  assert.equal(bitOpenLeaseExpired({bitOpenStarted:true},now),true);
  assert.equal(bitOpenLeaseExpired({bitOpenStarted:true,bitOpenStartedAt:now-1000},now),false);
  // 已被拒绝的开窗在租约后允许重置尝试次数重试（ensureProfilePort 的 attempts 路径）
  assert.equal(bitOpenLeaseExpired({bitOpenStarted:true,bitOpenStartedAt:now-11*60_000,bitOpenRejected:true},now),true);
  assert.equal(bitOpenLeaseExpired({bitOpenStarted:false,bitOpenStartedAt:now-11*60_000},now),false);
});

const loginUrl='https://account.scm121.com/user/login';
test('清理选择：只选自有标记与陈旧验证页，不碰人工页',()=>{
  const setting={tabId:'owned',freshLoginNonce:'current-nonce'};
  const pages=[
    {id:'marker-old',url:'about:blank#siyu-jst-login-old-nonce'},
    {id:'marker-current',url:'about:blank#siyu-jst-login-current-nonce'},
    {id:'leftover-blank',url:'about:blank'},
    {id:'detail-slider',url:'https://gyl.scm121.com/channel/goodsDetailNew/index?spuId=1'},
    {id:'detail-clean',url:'https://gyl.scm121.com/channel/goodsDetailNew/index?spuId=2'},
    {id:'login-slider',url:loginUrl},
    {id:'manual',url:'https://example.com/'},
    {id:'manual-jst',url:'https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index'}
  ];
  const sliders=new Set(['detail-slider','login-slider']);
  const fresh=selectStaleTabs(pages,setting,{sliderVisibleIds:sliders,leaseExpired:false});
  assert.deepEqual(fresh.map(item=>item.id).sort(),['detail-slider','leftover-blank','marker-old']);
  const leased=selectStaleTabs(pages,setting,{sliderVisibleIds:sliders,leaseExpired:true});
  assert.deepEqual(leased.map(item=>item.id).sort(),['detail-slider','leftover-blank','login-slider','marker-old']);
});

test('清理选择：自有页已转成商品页且租约过期才列为候选，登录页保留',()=>{
  const setting={tabId:'owned',owned:true,freshOwnedGeneration:true};
  const goods='https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index';
  assert.deepEqual(selectStaleTabs([{id:'owned',url:goods}],setting,{leaseExpired:true}).map(item=>item.reason),
    ['owned_converted']);
  assert.deepEqual(selectStaleTabs([{id:'owned',url:goods}],setting,{leaseExpired:false}),[]);
  assert.deepEqual(selectStaleTabs([{id:'owned',url:loginUrl}],setting,{leaseExpired:true}),[]);
});

test('清理选择：自有登录页滑块过期即关，租约过期且滑块还在也关，人工页不碰',()=>{
  const setting={tabId:'owned',owned:true,freshOwnedGeneration:true};
  const pages=[{id:'owned',url:loginUrl},{id:'manual',url:loginUrl}];
  // Expired slider image on our own login tab: close it even before the
  // budget lease, so recovery reopens a fresh login page instead of
  // dragging a dead image (SY0002 d3471004, 2026-12-11).
  assert.deepEqual(selectStaleTabs(pages,setting,{expiredSliderIds:new Set(['owned'])}).map(item=>item.reason).sort(),
    ['owned_expired_challenge','stale_login_page']);
  // Slider still up after the budget lease expired: also reopen fresh.
  assert.deepEqual(selectStaleTabs(pages,setting,{sliderVisibleIds:new Set(['owned']),leaseExpired:true}).map(item=>item.reason).sort(),
    ['owned_stale_challenge','stale_login_page']);
  // Fresh slider, lease not expired: keep the page and drag it.
  assert.deepEqual(selectStaleTabs(pages,setting,{sliderVisibleIds:new Set(['owned']),leaseExpired:false}),[]);
  // A non-recorded platform page with an expired slider is stale too,
  // but a page with no slider evidence is never selected.
  assert.deepEqual(selectStaleTabs(pages,setting,{expiredSliderIds:new Set(['manual'])}).map(item=>item.reason),
    ['stale_expired_challenge']);
  // Fresh-login cleanup: when our own tab closes for a fresh login, a
  // leftover platform login page (business page redirected to login)
  // closes too, or it blocks fresh-page creation forever.
  const withStray=[{id:'owned',url:loginUrl},{id:'stray',url:loginUrl+'?redirect=x'}];
  assert.deepEqual(selectStaleTabs(withStray,setting,{expiredSliderIds:new Set(['owned'])}).map(item=>item.reason).sort(),
    ['owned_expired_challenge','stale_login_page']);
  // Without our own tab closing, the stray login page is left alone.
  assert.deepEqual(selectStaleTabs(withStray,setting,{sliderVisibleIds:new Set(['owned'])}),[]);
  // Own tab already closed on an earlier start, fresh-page creation
  // pending: the stray login page still closes so creation can proceed.
  const pending={tabId:'',freshLoginNonce:'1e698503-79ef-4564-9bc9-e2e9dfbe00f8'};
  assert.deepEqual(selectStaleTabs([{id:'stray',url:loginUrl}],pending,{}).map(item=>item.reason),
    ['stale_login_page']);
});
