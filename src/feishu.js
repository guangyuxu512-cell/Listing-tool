import {createHmac} from 'node:crypto';

export function validFeishuWebhook(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch {}
  if (url?.origin !== 'https://open.feishu.cn' || url.username || url.password || url.search || url.hash ||
      !/^\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9_-]{6,128}$/.test(url.pathname)) {
    throw new Error('请填写飞书群自定义机器人的 Webhook 地址');
  }
  return url.href;
}

const shortName = value => String(value || '').replace(/[\x00-\x1f<>]/g, '').trim().slice(0, 80);
const statusText = {finished:'已完成', stopped:'已暂停', error:'异常结束'};
const saleText = {0:'立即上架', 1:'放入草稿箱', 2:'放入仓库'};
const pending = new Set(['uncertain', 'watching', 'submitting', 'upserting']);

// Failure-scene evidence lines: the webhook card cannot carry the
// screenshot, so it carries the scene id and the path on the shop machine.
function sceneLines(detail){
  if(!detail||typeof detail!=='object')return [];
  const lines=[];
  const status=shortName(detail.status||'');
  if(status)lines.push('状态：'+status);
  const code=String(detail.reasonCode||'').replace(/[^\w.-]/g,'').slice(0,40);
  if(code)lines.push('原因码：'+code);
  const sceneId=String(detail.sceneId||'').replace(/[^\w-]/g,'').slice(0,80);
  if(sceneId)lines.push('现场编号：'+sceneId);
  const scenePath=String(detail.scenePath||'').replace(/[\x00-\x1f<>]/g,'').slice(0,200);
  if(scenePath)lines.push('现场路径：'+scenePath);
  return lines;
}

export function verificationFailureText(profileName, reason='blocked', detail=null) {
  return ['聚水潭抖音上架 · 安全验证未完成',shortName(profileName)||'比特窗口',
    reason==='unconfirmed'?'商品详情或验证状态尚未确认，已保留页面，任务已暂停。':
      '刷新后仍需要安全验证，上架任务已暂停。',
    ...sceneLines(detail)].join('\n');
}

export function loginFailureText(profileName, detail=null){
  const actions={
    password:'聚水潭提示账号或密码错误。已停止用这组资料重试，请在连接设置更新后保存。',
    account:'聚水潭提示账号不存在。请核对账号，更新后保存。',
    locked:'聚水潭提示账号已锁定。请先在原窗口按平台要求处理。',
    verification:'请打开对应的比特窗口完成验证，登录后点「读取登录」。',
    mismatch:'当前账号与原接单账号不同，未用新账号上报。请核对店铺，切回原账号后点「读取登录」。',
    unauthorized:'上架中转拒绝了此窗口的授权。请检查连接设置中的远程配对。',
    offline:'此窗口连续无法向上架中转报到，请检查网络和远程连接。'
  };
  return ['聚水潭抖音上架 · 登录待处理',shortName(profileName)||'比特窗口',
    actions[detail?.reasonCode]||'登录或验证状态暂未确认，请在上架工具中查看。',
    ...sceneLines(detail)].join('\n');
}

function countTasks(tasks) {
  const counts = {success:0, failed:0, pending:0, deferred:0, queued:0};
  for (const task of tasks) {
    if (pending.has(task.status)) counts.pending++;
    else if (Object.hasOwn(counts, task.status)) counts[task.status]++;
    else counts.queued++;
  }
  return `已提交 ${counts.success} · 失败 ${counts.failed} · 待确认 ${counts.pending} · 暂缓 ${counts.deferred} · 未执行 ${counts.queued}`;
}

export function completionText(job, profileName) {
  const tasks = job.tasks || [];
  const byShop = new Map();
  for (const task of tasks) {
    if (!byShop.has(task.shopId)) byShop.set(task.shopId, {name:shortName(task.shopName) || '店铺', tasks:[]});
    byShop.get(task.shopId).tasks.push(task);
  }
  const lines = [`聚水潭抖音上架 · ${statusText[job.status] || '任务结束'}`,
    `${shortName(profileName) || '比特窗口'} · ${saleText[job.saleType] || '上架任务'}`,
    `共 ${tasks.length} 件 · ${countTasks(tasks)}`];
  if(job.stopReason?.message)lines.push('停止原因：'+shortName(job.stopReason.message));
  for (const {name, tasks:rows} of [...byShop.values()].slice(0, 30)) lines.push(`${name}  ${countTasks(rows)}`);
  if (byShop.size > 30) lines.push(`另有 ${byShop.size - 30} 家店铺已计入汇总`);
  return lines.join('\n');
}

export async function sendFeishuNotice({webhook, signingSecret, text, fetcher = fetch, now = Date.now}) {
  const url = validFeishuWebhook(webhook);
  const body = {msg_type:'text', content:{text}};
  if (signingSecret) {
    body.timestamp = String(Math.floor(now() / 1000));
    body.sign = createHmac('sha256', body.timestamp + '\n' + signingSecret).update('').digest('base64');
  }
  let response, result;
  try {
    response = await fetcher(url, {method:'POST', headers:{'Content-Type':'application/json'},
      redirect:'error', signal:AbortSignal.timeout(8000), body:JSON.stringify(body)});
    result = await response.json();
  } catch { throw new Error('飞书通知连接失败'); }
  const code = String(result?.code ?? result?.StatusCode ?? '');
  if (!response.ok || code !== '0') {
    throw new Error(/^\d{1,8}$/.test(code) ? '飞书通知发送失败（' + code + '）' : '飞书通知发送失败');
  }
}

let sendTurn = Promise.resolve();
let lastSend = 0;
export function queueFeishuNotice(options) {
  const turn = sendTurn.then(async () => {
    const delay = 250 - (Date.now() - lastSend);
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    lastSend = Date.now();
  });
  sendTurn = turn;
  return turn.then(() => sendFeishuNotice(options));
}
