// e2e-loopback.mjs —— 在真浏览器里走一遍「远程页面点 127.0.0.1 链接」。
//
// 不需要重启 DSH：这里用本插件自己的 index.js 起一个**测试用**的远程入口（另一个端口），
// 上游指向正在运行的 DSH（默认 http://127.0.0.1:43189）。页面由运行中的 DSH 提供，
// 客户端代码就是当前仓库里的 client.js —— 所以这一遍验的是真页面上的真行为。
//
// 用法：
//   node tools/e2e-loopback.mjs            # 跑一遍并截图
//   node tools/e2e-loopback.mjs --probe    # 只打印页面结构（调选择器时用）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const toolsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const plugin = await import(new URL('../index.js', import.meta.url).href);
// playwright-core 不一定装在本仓库；设计评审那份是这台机器上已验证可用的副本。
const playwrightPath = (() => {
  try { return require.resolve('playwright-core'); } catch { /* 退回设计评审那份 */ }
  return path.resolve(toolsDir, '..', '..', '..', 'design-review', 'node_modules', 'playwright-core');
})();
const { chromium } = require(playwrightPath);

const EVERYTHING = '100.64.0.0/10';
const DSH_UPSTREAM = process.env.DSH_UPSTREAM ?? 'http://127.0.0.1:43189';
const OUT_DIR = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '.scratch', 'loopback-e2e');
const probeOnly = process.argv.includes('--probe');

const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const statusText = fs.readFileSync(path.join(dshHome, 'remote-access-url.txt'), 'utf8');
const dshToken = /[?&]token=([A-Za-z0-9_\-]+)/.exec(statusText)?.[1];
if (!dshToken) throw new Error('cannot read the DSH token from remote-access-url.txt (is DSH running?)');
const localIp = /Remote access URL: http:\/\/([^:/]+):/.exec(statusText)?.[1] ?? '127.0.0.1';
// 一个假的「本机开发服务器」：页面里故意用根路径资源，验证镜像 origin 下绝对路径也能取到。
const target = http.createServer((req, res) => {
  if (req.url.startsWith('/asset.js')) {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end('window.__assetLoaded = true;');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><body>
    <h1 id="target-title">local dev server</h1>
    <script src="/asset.js"></script>
    <script>document.body.dataset.asset = String(window.__assetLoaded === true);</script>
  </body></html>`);
});
await new Promise((r) => target.listen(0, '127.0.0.1', r));
const targetPort = target.address().port;

// 测试用一份独立的 $DSH_HOME：绝不碰用户真正的 remote-access-config.json
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-e2e-home-'));
process.env.DSH_HOME = testHome;
const statusFile = path.join(testHome, 'remote-access-url.txt');
plugin.writeLocalConfigFile(path.join(testHome, 'remote-access-config.json'), {
  allowCidrs: [EVERYTHING],
  listen: [localIp],
  port: 0,
  upstream: DSH_UPSTREAM,
  urlFile: statusFile,
  loopbackLinks: true,
  logLevel: 'info',
});
const logs = [];
const ctx = {
  logger: { info: (m) => logs.push(m), warn: (m) => logs.push('WARN ' + m), error: (m) => logs.push('ERR ' + m) },
  connection: { authenticatedUrl: (base) => `${base}/?token=${dshToken}` },
  effect: (fn) => { try { fn(); } catch { /* 忽略 */ } },
  get: (name) => (name === 'webServer' ? { getOrigin: () => DSH_UPSTREAM } : undefined),
};
const dispose = plugin.apply(ctx, {});
await new Promise((r) => setTimeout(r, 800));

const text = fs.existsSync(statusFile) ? fs.readFileSync(statusFile, 'utf8') : '';
const entry = /(?:Remote access URL|远程访问网址): (\S+)/.exec(text)?.[1] ?? '';
if (!entry || entry.startsWith('(')) {
  console.error('no remote entry URL; status file says:\n' + text.slice(0, 800));
  process.exit(1);
}
const base = entry.split('?')[0].replace(/\/+$/, '');

// --serve：不起浏览器，只把这个测试入口挂在那里（用真实浏览器手动点，或给 browser 桥用）
if (process.argv.includes('--serve')) {
  console.log(`entry=${base}/?token=${encodeURIComponent(dshToken)}`);
  console.log(`target=http://127.0.0.1:${targetPort}/`);
  console.log('serving; Ctrl+C to stop');
  await new Promise(() => {});
}

// --verify：不启浏览器，用 HTTP 走完整条链（真 DSH + 真镜像 + 真目标服务）。
// 这台机器的沙箱不允许 spawn Chromium，所以「点一下」这一层由 test-client.mjs 的 DOM 桩子覆盖，
// 这里证明宿主的真实链路是通的。
if (process.argv.includes('--verify')) {
  const results = [];
  const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '   ' + extra : ''}`);
  const pageRes = await fetch(`${base}/?token=${encodeURIComponent(dshToken)}`, { redirect: 'manual' });
  const pageHtml = await pageRes.text();
  const pageCookies = (pageRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  check('真 DSH 页面经测试入口打开（带票 → 换 DSH cookie）',
    (pageRes.status === 200 && pageHtml.includes('__DSH_BOOT__')) || (pageRes.status === 303 && /dsh-auth-/.test(pageCookies)),
    `HTTP ${pageRes.status} ${pageHtml.slice(0, 40)}`);
  check('DSH 发了会话 cookie', /dsh-auth-/.test(pageCookies), pageCookies.slice(0, 24));
  const home = await fetch(`${base}/`, { headers: { cookie: pageCookies } });
  const homeHtml = await home.text();
  check('带着 cookie 取到页面外壳', home.status === 200 && homeHtml.includes('__DSH_BOOT__'), `HTTP ${home.status}`);

  const mintRes = await fetch(`${base}/__remote_access__/loop`, {
    method: 'POST',
    headers: { cookie: pageCookies, 'content-type': 'application/json' },
    body: JSON.stringify({ port: targetPort, path: '/preview?x=1' }),
  });
  const mintBody = await mintRes.json().catch(() => ({}));
  check('宿主为回环端口发牌', mintRes.status === 200 && mintBody.ok === true && String(mintBody.url).includes('__ra_loop_open__'), JSON.stringify(mintBody).slice(0, 160));

  const handshakeRes = await fetch(String(mintBody.url ?? base), { redirect: 'manual' });
  const loopCookie = (handshakeRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  check('首次访问换成镜像 cookie 并 302 回原路径', handshakeRes.status === 302 && handshakeRes.headers.get('location') === '/preview?x=1' && loopCookie.startsWith('dsh-ra-loop='), `HTTP ${handshakeRes.status} → ${handshakeRes.headers.get('location')}`);

  const mirrorOrigin = new URL(String(mintBody.url ?? base)).origin;
  const mirrored = await fetch(`${mirrorOrigin}/preview?x=1`, { headers: { cookie: loopCookie } });
  const mirroredHtml = await mirrored.text();
  check('镜像把本机服务的内容送来了', mirrored.status === 200 && mirroredHtml.includes('local dev server'), `HTTP ${mirrored.status}`);
  const asset = await fetch(`${mirrorOrigin}/asset.js`, { headers: { cookie: loopCookie } });
  check('镜像下根路径资源也能取到（真 origin，不是路径前缀）', asset.status === 200 && (await asset.text()).includes('__assetLoaded'), `HTTP ${asset.status}`);
  const anonymous = await fetch(`${mirrorOrigin}/preview?x=1`);
  check('镜像不是无门槛的', anonymous.status === 401, `HTTP ${anonymous.status}`);

  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  dispose();
  await new Promise((r) => target.close(r));
  process.exit(failed ? 1 : 0);
}

// 用这台机器上已装好的 Chromium（npm 的 playwright-core 版本不必与它一致）
const chromiumPath = process.env.RA_CHROMIUM ?? path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
  'ms-playwright', 'chromium-1248', 'chrome-win64', 'chrome.exe',
);
const browser = await chromium.launch({ headless: true, executablePath: chromiumPath });
fs.mkdirSync(OUT_DIR, { recursive: true });

const cells = [
  { name: 'desktop', viewport: { width: 1280, height: 800 }, mobile: false },
  { name: 'mobile', viewport: { width: 412, height: 845 }, mobile: true },
];
const report = [];
for (const cell of cells) {
  const context = await browser.newContext({ viewport: cell.viewport, deviceScaleFactor: 1, isMobile: cell.mobile && false });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(`${base}/?token=${encodeURIComponent(dshToken)}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(4000);
  await page.screenshot({ path: path.join(OUT_DIR, `${cell.name}-page.png`) });

  if (probeOnly) {
    const body = (await page.evaluate(() => document.body.innerText)).slice(0, 1200);
    report.push(`--- ${cell.name} ---\n${body}`);
    await context.close();
    continue;
  }

  // 注入一条与聊天里一模一样的链接（真实聊天走的是同一套 <a href> + openExternalLink）
  await page.evaluate((port) => {
    const a = document.createElement('a');
    a.id = 'ra-e2e-link';
    a.href = `http://127.0.0.1:${port}/preview?x=1`;
    a.textContent = 'local preview';
    a.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483647;background:#0b0;color:#fff;padding:6px 10px';
    document.body.appendChild(a);
  }, targetPort);
  await page.click('#ra-e2e-link');
  await page.waitForTimeout(3500);

  const frames = page.frames().map((f) => f.url());
  const frame = page.frames().find((f) => f.url().includes('__ra_loop_open__') || (/\/preview\?x=1/.test(f.url()) && !f.url().includes(':19388')));
  let frameText = '';
  let assetFlag = '';
  if (frame) {
    try {
      await frame.waitForSelector('#target-title', { timeout: 8000 });
      frameText = await frame.evaluate(() => document.getElementById('target-title')?.textContent ?? '');
      assetFlag = await frame.evaluate(() => document.body.dataset.asset ?? '');
    } catch (err) {
      frameText = 'ERR ' + err.message;
    }
  }
  await page.screenshot({ path: path.join(OUT_DIR, `${cell.name}-after-click.png`) });
  report.push(JSON.stringify({
    cell: cell.name,
    entry: base,
    frames,
    frameText,
    assetFlag,
    consoleErrors: errors.slice(0, 5),
  }, null, 2));
  await context.close();
}

await browser.close();
dispose();
await new Promise((r) => target.close(r));
console.log(report.join('\n\n'));
console.log('\nscreenshots: ' + OUT_DIR);
