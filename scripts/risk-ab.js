// Read-only A/B measurement: does sending product-detail requests directly
// (saved token+gwfp, no browser fingerprint) trigger Jushuitan risk control
// (10209998/1020200) more often than sending the same read inside the
// signed-in page? Alternates direct / in-page detail reads for one product,
// counts risk codes per channel, and prints the verdict lines agreed with
// Aoi: direct rate <= 1.5x in-page keeps direct-first; > 2x moves detail
// reads to the page by default. This script only ever sends the read-only
// detail query; it never lists, edits or submits anything.
//
// Usage (on the shop machine, BitBrowser window open and logged in):
//   node scripts/risk-ab.js --port 54345 --spu <itemSpuId> --co <itemCoId>
//   node scripts/risk-ab.js --port 54345 --list-first
// Options: --count 100 (per channel), --gap-min 2000 --gap-max 8000 (ms),
//          --dry-run (print the plan, send nothing)
import {VendorSession} from '../src/vendor.js';
import {authHeaders} from '../src/shops.js';
import {DETAIL_PATH} from '../src/verification-wait.js';

const ORIGIN = 'https://gyl.scm121.com';
const RISK_CODES = ['10209998', '1020200'];

function parseArgs(argv) {
  const args = {count: 100, gapMin: 2000, gapMax: 8000, dryRun: false, listFirst: false};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--dry-run') args.dryRun = true;
    else if (key === '--list-first') args.listFirst = true;
    else if (key === '--port') args.port = Number(argv[++i]);
    else if (key === '--spu') args.spu = String(argv[++i] || '');
    else if (key === '--co') args.co = String(argv[++i] || '');
    else if (key === '--count') args.count = Number(argv[++i]);
    else if (key === '--gap-min') args.gapMin = Number(argv[++i]);
    else if (key === '--gap-max') args.gapMax = Number(argv[++i]);
    else throw new Error('未知参数：' + key);
  }
  return args;
}

function verdict(directRate, pageRate) {
  if (pageRate === 0) return directRate === 0
    ? '两组均未触发风控，维持直发为主'
    : '页面组未触发、直发组有触发：详情类请求改默认走页面';
  const ratio = directRate / pageRate;
  if (ratio <= 1.5) return `直发触发率是页面组的 ${ratio.toFixed(2)} 倍（≤1.5），维持直发为主`;
  if (ratio > 2) return `直发触发率是页面组的 ${ratio.toFixed(2)} 倍（>2），详情类请求改默认走页面`;
  return `直发触发率是页面组的 ${ratio.toFixed(2)} 倍（1.5–2 之间），报 Aoi 定口径`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const randomGap = (min, max) => Math.floor(min + Math.random() * Math.max(0, max - min));

async function directDetail(auth, body) {
  const response = await fetch(ORIGIN + DETAIL_PATH, {
    method: 'POST',
    headers: {...authHeaders(auth), 'Content-Type': 'application/json'},
    body, redirect: 'error', signal: AbortSignal.timeout(30000)
  });
  const result = await response.json().catch(() => null);
  return result?.success === true ? 'ok' : String(result?.code || 'unknown');
}

// Raw in-page read mirroring live-fetch fetchInPage, without the
// verification-recovery flow, so a risk response is measured as-is.
async function pageDetail(session, auth, body) {
  const input = {path: DETAIL_PATH, token: auth.token, gwfp: auth.gwfp, version: auth.version || '', body};
  const result = await session.cdp.evaluate(`(async (input) => {
    const response = await fetch(input.path, {method: 'POST', credentials: 'include',
      headers: {'Content-Type': 'application/json', 'Accept': 'application/json, text/plain, */*',
        'Authorization': input.token, gwfp: input.gwfp, appCode: 'gyl.scm121.com', Source: 'CHANNEL',
        'App-Version': window.__APP_VERSION__ || input.version || 'CHANNEL_20261113203251'},
      body: input.body});
    return {status: response.status, body: await response.text()};
  })(${JSON.stringify(input)})`, 35000);
  const parsed = JSON.parse(result.body);
  return parsed?.success === true ? 'ok' : String(parsed?.code || 'unknown');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!Number.isInteger(args.count) || args.count < 1 || args.count > 500) throw new Error('--count 须为 1–500');
  if (args.dryRun) {
    console.log(JSON.stringify({dryRun: true, endpoint: DETAIL_PATH, perChannel: args.count,
      gapMs: [args.gapMin, args.gapMax], channels: ['direct', 'page'],
      riskCodes: RISK_CODES, spu: args.spu || '(list-first)', co: args.co || '(list-first)'}, null, 2));
    return;
  }
  if (!Number.isInteger(args.port)) throw new Error('请用 --port 指定比特窗口调试端口');
  const session = await VendorSession.open(args.port);
  try {
    let {spu, co} = args;
    if (args.listFirst) {
      const data = await session.list(1);
      const items = data?.data?.list || data?.data?.records || data?.data || [];
      const first = Array.isArray(items) ? items[0] : null;
      spu = String(first?.itemSpuId ?? first?.spuId ?? '');
      co = String(first?.itemCoId ?? first?.coId ?? '');
      if (!spu || !co) throw new Error('商品列表第一页没有可用的 itemSpuId/itemCoId，请改用 --spu/--co');
    }
    if (!/^[a-z0-9_-]{1,100}$/i.test(spu || '') || !/^\d{1,30}$/.test(co || ''))
      throw new Error('请用 --spu/--co 指定一个商品，或用 --list-first');
    const auth = await session.freshAuth();
    const body = JSON.stringify({itemSpuId: spu, itemCoId: co});
    const counts = {direct: {}, page: {}};
    const tally = (channel, code) => { counts[channel][code] = (counts[channel][code] || 0) + 1; };
    for (let round = 0; round < args.count; round++) {
      for (const channel of round % 2 === 0 ? ['direct', 'page'] : ['page', 'direct']) {
        let code;
        try { code = channel === 'direct' ? await directDetail(auth, body) : await pageDetail(session, auth, body); }
        catch (error) { code = 'error:' + String(error?.code || error?.message || 'unknown').slice(0, 40); }
        tally(channel, code);
        console.log(JSON.stringify({round: round + 1, channel, code}));
        await sleep(randomGap(args.gapMin, args.gapMax));
      }
    }
    const rate = channel => RISK_CODES.reduce((sum, code) => sum + (counts[channel][code] || 0), 0) / args.count;
    const directRate = rate('direct'), pageRate = rate('page');
    console.log(JSON.stringify({perChannel: args.count, counts,
      directRiskRate: directRate, pageRiskRate: pageRate,
      verdict: verdict(directRate, pageRate)}, null, 2));
  } finally { session.close(); }
}

main().catch(error => { console.error(error?.message || error); process.exitCode = 1; });
