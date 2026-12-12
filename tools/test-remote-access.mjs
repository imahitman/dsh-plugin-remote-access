// test-remote-access.mjs —— 不依赖 DSH 的功能测试（node tools/test-remote-access.mjs）
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
const indexModule = await import(new URL('../index.js', import.meta.url).href);
const {
  banCidrOf, bannedHostsOf, normalizeAccessCode, createChoiceCenter,
  contentRevOf, cacheSkipReason, describeAgentError, parseUpstream, resolveUpstream, isLoopbackHost,
  localConfigPath, readLocalConfigFile, writeLocalConfigFile,
} = indexModule;

// 每个场景一棵独立的 $DSH_HOME：插件**只**读那里的 remote-access-config.json。
// 第二个参数（DSH profile 的 config）现在会被完全忽略 —— 测试也借此把这一点钉住。
const tempHomes = [];
let currentHome = '';
const apply = (ctx, config) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-home-'));
  currentHome = home;
  process.env.DSH_HOME = home;
  tempHomes.push(home);
  writeLocalConfigFile(path.join(home, 'remote-access-config.json'), config ?? {});
  return indexModule.apply(ctx);
};
/** 当前场景的本用户配置（插件写盘后的那份） */
const currentConfig = () => readLocalConfigFile(localConfigPath()).config ?? {};

const results = [];
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '   ' + extra : ''}`);

// ---------------------------------------------------------------- DSH 0.2.1：地址与协议
//
// 0.2.1 的桌面端改用系统分配端口，Web 还能自己开 HTTPS。auto 必须优先读
// webServer.getOrigin()（协议 + 真实端口），不能再靠写死 19387。
check(
  '0.2.1：显式 upstream 保留 https 协议',
  JSON.stringify(parseUpstream('https://127.0.0.1:3080')) === JSON.stringify({ protocol: 'https:', host: '127.0.0.1', port: 3080 }),
  JSON.stringify(parseUpstream('https://127.0.0.1:3080')),
);
check(
  '0.2.1：显式 upstream 的 http 协议',
  JSON.stringify(parseUpstream('http://127.0.0.1:58945')) === JSON.stringify({ protocol: 'http:', host: '127.0.0.1', port: 58945 }),
  JSON.stringify(parseUpstream('http://127.0.0.1:58945')),
);
const loopback = [
  ['127.0.0.1', true], ['::1', true], ['localhost', true], ['::ffff:127.0.0.1', true],
  ['192.168.1.5', false], ['100.119.144.14', false], ['example.com', false],
  ['127.evil.com', false], ['127.0.0.1.nip.io', false],
];
for (const [host, want] of loopback) {
  check(`上游固定回环：isLoopbackHost(${host})`, isLoopbackHost(host) === want, String(want));
}
const refusedUpstream = resolveUpstream(
  { get: () => undefined },
  { upstream: 'http://192.168.1.5:43189' },
  () => {},
);
check(
  '上游固定回环：非回环的显式 upstream 被忽略',
  refusedUpstream === null || refusedUpstream.host !== '192.168.1.5',
  JSON.stringify(refusedUpstream),
);
const autoOffMachine = resolveUpstream(
  { get: (name) => (name === 'webServer' ? { getOrigin: () => 'http://192.168.1.5:58945' } : undefined) },
  { upstream: 'auto' },
  () => {},
);
check(
  '上游固定回环：auto 探到的非回环地址也被忽略',
  autoOffMachine === null || isLoopbackHost(autoOffMachine.host),
  JSON.stringify(autoOffMachine),
);
const originAuto = resolveUpstream(
  { get: (name) => (name === 'webServer' ? { getOrigin: () => 'http://127.0.0.1:58945' } : undefined) },
  { upstream: 'auto' },
  () => {},
);
check(
  '0.2.1：auto 从 getOrigin() 读到随机端口',
  originAuto?.protocol === 'http:' && originAuto?.port === 58945,
  JSON.stringify(originAuto),
);
const tlsAuto = resolveUpstream(
  { get: (name) => (name === 'webServer' ? { port: 3080, protocol: 'https:' } : undefined) },
  { upstream: 'auto' },
  () => {},
);
check(
  '0.2.1：auto 跟随 webServer.protocol=https',
  tlsAuto?.protocol === 'https:' && tlsAuto?.port === 3080,
  JSON.stringify(tlsAuto),
);

// 假上游：模拟 DSH 界面（把收到的 Host/Origin/token 回显出来）+ 一个 upgrade 端点。
// 鉴权要像真的：没有 cookie 的页面请求放行（代理自己那条链路），但任何 dsh-auth-* 名字
// 只有当前那张（dsh-auth-fresh）才算数 —— 否则「只凭 cookie 名字」的伪造在测试里也能过。
const upstream = http.createServer((req, res) => {
  const cookie = String(req.headers.cookie ?? '');
  // 只回「收了多少字节」：给未授权请求体的上限测试用（不读完整份就不回，正好能看住切断点）
  if (req.url.startsWith('/echo-body')) {
    let received = 0;
    req.on('data', (c) => { received += c.length; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`received=${received}`);
    });
    return;
  }
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  const hasFresh = /(?:^|;\s*)dsh-auth-fresh(?:=|;|$)/.test(cookie);
  const hasStale = /(?:^|;\s*)dsh-auth-stale(?:=|;|$)/.test(cookie);
  // 过期的 cookie：没票 → 401（那句英文）；带票 → 303 + 发一张新 cookie
  if (hasStale && !hasFresh && !token) {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('dsh web authentication required; reopen the URL printed by dsh web.\n');
    return;
  }
  if (hasStale && !hasFresh && token) {
    res.writeHead(303, { location: './', 'set-cookie': 'dsh-auth-fresh; Path=/; HttpOnly' });
    res.end();
    return;
  }
  // 任何别的 dsh-auth-* 名字都当伪造：DSH 从不认它
  if (/dsh-auth-/i.test(cookie) && !hasFresh) {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('dsh web authentication required; reopen the URL printed by dsh web.\n');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(
    `upstream host=${req.headers.host} origin=${req.headers.origin ?? '-'} xff=${req.headers['x-forwarded-for'] ?? '-'} xfp=${req.headers['x-forwarded-proto'] ?? '-'} token=${token ?? '-'} path=${req.url}`,
  );
});
upstream.on('upgrade', (req, socket) => {
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  socket.write('hello-ws');
  socket.end();
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upPort = upstream.address().port;

const statusFile = path.join(os.tmpdir(), `ra-test-${Date.now()}.txt`);
const logs = [];
const makeCtx = (extra = {}) => {
  const { webServer, ...rest } = extra;
  return {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push('WARN ' + m), error: (m) => logs.push('ERR ' + m) },
    connection: { authenticatedUrl: (base) => `${base.replace(/\/+$/, '')}/?token=TESTTOKEN` },
    // 真 Cordis 的 ctx.effect 会立刻跑一遍回调并接管它返回的清理函数；桩子也要跑，
    // 否则「在 effect 里注册资源」的代码（窗口可见性路由）在测试里等于没挂上。
    effect: (fn) => {
      try { fn(); } catch { /* 忽略 */ }
    },
    get: (name) => (name === 'webServer' ? webServer : undefined),
    ...rest,
  };
};

const readUrl = (file) => {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  // The fork prints English; keep accepting the upstream Chinese label so a merge stays easy.
  // 没生成时那行是「(not generated yet)」/「（尚未生成）」：按空格切出来的第一个词是 "(not"，
  // 不能当成网址（以前只有中文标签，这个坑一直没被踩到）。
  const m = /(?:Remote access URL|远程访问网址): (\S+)/.exec(text);
  const raw = m?.[1] ?? '';
  const url = raw && !raw.startsWith('(') && !raw.startsWith('（') ? raw : '';
  return { text, url };
};

/** 状态文件里的监听端口：同样同时接受英文标签与上游的中文标签 */
const URL_PORT = /(?:Remote access URL|远程访问网址): http:\/\/127\.0\.0\.1:(\d+)/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 直接打一次代理端口，方便断言状态码 / 头 / 正文 */
const call = (port, { method = 'GET', path: p = '/', headers = {}, body } = {}) =>
  new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: 'ERR ' + e.message }));
    if (body !== undefined) req.write(body);
    req.end();
  });

const unlockO = (port, body) =>
  call(port, {
    method: 'POST',
    path: '/__remote_access__/unlock',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });

// ---- 场景 1：正常配置（允许回环）----
const dispose1 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: statusFile,
});
await new Promise((r) => setTimeout(r, 400));
const s1 = readUrl(statusFile);
check('状态文件生成', s1.text.length > 0);
check('带票网址含 token', s1.url.includes('token=TESTTOKEN'), s1.url);
const port1 = s1.url ? Number(new URL(s1.url).port) : 0;
check('能解析出监听端口', port1 > 0, String(port1));

const body = await new Promise((resolve) => {
  http
    .get({ host: '127.0.0.1', port: port1, path: '/', headers: { origin: 'http://127.0.0.1:9999' } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d));
    })
    .on('error', (e) => resolve('ERR ' + e.message));
});
check('HTTP 转发到上游', body.includes('upstream host='), body.slice(0, 80));
check('Host 改写成上游 authority', body.includes(`host=127.0.0.1:${upPort}`), (body.match(/host=[^ ]+/) ?? [''])[0]);
check('Origin 一并改写', body.includes(`origin=http://127.0.0.1:${upPort}`), (body.match(/origin=[^ ]+/) ?? [''])[0]);
check('补上 x-forwarded-for', /xff=127\.0\.0\.1/.test(body), (body.match(/xff=[^ ]+/) ?? [''])[0]);
// 我们是第一跳：客户端自称的 X-Forwarded-For 不是事实，必须被覆盖
const spoofedXff = await call(port1, { path: '/', headers: { 'x-forwarded-for': '1.2.3.4' } });
check(
  '客户端自称的 X-Forwarded-For 被覆盖',
  /xff=127\.0\.0\.1\b/.test(spoofedXff.body) && !spoofedXff.body.includes('1.2.3.4'),
  (spoofedXff.body.match(/xff=[^ ]+/) ?? [''])[0],
);
check('X-Forwarded-Proto 跟随上游协议（http）', /xfp=http\b/.test(spoofedXff.body), (spoofedXff.body.match(/xfp=[^ ]+/) ?? [''])[0]);

// 没设密码（透明门）时，严格端点靠「整条 Cookie 头回放给上游核对」：
// 浏览器会同时带着旧的一张和新的一张，只发旧的那张会让本来有效的页面 401。
const replayCfg = await call(port1, {
  path: '/__remote_access__/config',
  headers: { cookie: 'dsh-auth-stale=1; dsh-auth-fresh=1', accept: 'application/json' },
});
check('无密码模式：多张 dsh-auth 整条回放，旧的前面也能过（200）', replayCfg.status === 200, `HTTP ${replayCfg.status}`);

// ---- 场景 2：WebSocket 升级透传 ----
// 升级请求现在也要过访问门：带一张上游认得的 DSH cookie 才算已授权（伪造的名字不再算数）。
const ws = await new Promise((resolve) => {
  const sock = net.connect(port1, '127.0.0.1', () => {
    sock.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port1}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: dsh-auth-fresh=1\r\n\r\n`);
  });
  let d = '';
  sock.on('data', (c) => {
    d += c.toString();
    if (d.includes('hello-ws')) {
      sock.destroy();
      resolve(d);
    }
  });
  sock.on('error', (e) => resolve('ERR ' + e.message));
  setTimeout(() => {
    sock.destroy();
    resolve(d || '(超时)');
  }, 2000);
});
check('WebSocket 101 与数据透传', ws.includes('101') && ws.includes('hello-ws'), ws.split('\r\n')[0]);

// 同一实例：不带凭据的升级必须被拒（以前只看网段，HTTP 的门形同虚设）
const wsDenied = await new Promise((resolve) => {
  const sock = net.connect(port1, '127.0.0.1', () => {
    sock.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port1}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
  });
  let d = '';
  sock.on('data', (c) => { d += c.toString(); });
  sock.on('error', () => resolve(d));
  sock.on('close', () => resolve(d));
  setTimeout(() => { sock.destroy(); resolve(d || '(超时)'); }, 2000);
});
check(
  'WebSocket 升级未授权 → 401，不再透传',
  /HTTP\/1\.1 401/.test(wsDenied) && !/hello-ws/.test(wsDenied),
  JSON.stringify(wsDenied.split('\r\n')[0] ?? ''),
);

// ---- 场景 3：对端不在允许网段 → 403 ----
fs.writeFileSync(statusFile, '');
const dispose2 = apply(makeCtx(), {
  allowCidrs: ['10.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: statusFile,
});
await new Promise((r) => setTimeout(r, 400));
const s2 = readUrl(statusFile);
const port2 = s2.url ? Number(new URL(s2.url).port) : 0;
const code2 = await new Promise((resolve) => {
  http
    .get({ host: '127.0.0.1', port: port2, path: '/' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
    .on('error', () => resolve(0));
});
check('网段外对端被 403 拒绝', code2 === 403, `HTTP ${code2}`);

// ---- 场景 4：拿不到令牌时仍能工作（退化但不崩）----
const dispose3 = apply(
  { logger: logs.push.bind(logs), connection: {}, effect: () => {} },
  { allowCidrs: ['127.0.0.0/8'], listen: ['127.0.0.1'], port: 0, upstream: `http://127.0.0.1:${upPort}`, urlFile: statusFile },
);
await new Promise((r) => setTimeout(r, 400));
const s3 = readUrl(statusFile);
check('无 authenticatedUrl 时也写出状态与地址', s3.url.startsWith('http://127.0.0.1:'), s3.url);

// ---- 场景 5：解锁密码（网段内输一次即进；输错一次写进本用户配置的「排除的网段」）----
const statusFile2 = path.join(os.tmpdir(), `ra-unlock-${Date.now()}.txt`);
const unlockCfg = {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: statusFile2,
  accessCode: '864209',
};
const dispose4 = apply(makeCtx(), unlockCfg);
await sleep(400);
const s4 = readUrl(statusFile2);
const port4 = s4.url ? Number(new URL(s4.url).port) : 0;
check('解锁模式：状态文件给出裸地址与密码状态', /Phone access: http:\/\/127\.0\.0\.1:\d+\//.test(s4.text) && s4.text.includes('not set') === false);
check('解锁模式：密码不进状态文件', !s4.text.includes('864209'));
check('本用户配置：状态文件写明唯一配置源', s4.text.includes(localConfigPath()) && s4.text.includes('the only config source'));

const nav = await call(port4, { headers: { accept: 'text/html' } });
check('裸地址拿到解锁页（不复制 token）', nav.status === 200 && nav.body.includes('/__remote_access__/unlock'), `HTTP ${nav.status}`);

const empty = await unlockO(port4, 'code=');
check(
  '空密码不算一次尝试（不拉黑）',
  empty.status === 200 && (currentConfig().denyCidrs ?? []).length === 0,
  `HTTP ${empty.status} deny=${JSON.stringify(currentConfig().denyCidrs)}`,
);

const stale = await call(port4, { path: '/?token=STALE-FROM-ANOTHER-INSTANCE', headers: { accept: 'text/html' } });
check(
  '旧票/别人的票不算已授权 → 给解锁页（而不是 DSH 那句英文 401）',
  stale.status === 200 && stale.body.includes('/__remote_access__/unlock'),
  `HTTP ${stale.status}`,
);
const fresh = await call(port4, { path: '/?token=TESTTOKEN' });
check('本实例当前的票可用', fresh.status === 200 && fresh.body.includes('upstream host='), `HTTP ${fresh.status}`);

// 同源表单正常计数（不是所有 POST 都被拦下）
const posOrigin = await call(port4, {
  method: 'POST',
  path: '/__remote_access__/unlock',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${port4}` },
  body: 'code=000000',
});
check(
  '同源 Origin → 计入次数（attempt 1/3）',
  posOrigin.status === 403 && /attempt 1 of 3/.test(posOrigin.body),
  `HTTP ${posOrigin.status} ${posOrigin.body.trim()}`,
);
check(
  '密码错误不写本用户配置',
  (currentConfig().denyCidrs ?? []).length === 0,
  JSON.stringify(currentConfig().denyCidrs),
);
const wrong2 = await unlockO(port4, 'code=000000');
check(
  '密码错误 2/3 → 403 并报次数',
  wrong2.status === 403 && /attempt 2 of 3/.test(wrong2.body),
  `HTTP ${wrong2.status} ${wrong2.body.trim()}`,
);
const stillOpen = await call(port4, { headers: { accept: 'text/html' } });
check('两次错误后仍然可达（不误锁）', stillOpen.status === 200, `HTTP ${stillOpen.status}`);

// 跨站表单不能借这个端点把手机锁死：同源检查先于计数
const crossSite = await call(port4, {
  method: 'POST',
  path: '/__remote_access__/unlock',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://evil.example' },
  body: 'code=000000',
});
check(
  '跨站 Origin → 403，且不计入次数',
  crossSite.status === 403 && /cross-origin/.test(crossSite.body),
  `HTTP ${crossSite.status} ${crossSite.body.trim()}`,
);
// 没有 Sec-Fetch-Site 时，Origin 只对「地址字面量」可信：一个解析到本机的域名也算跨站
const nameHost = await call(port4, {
  method: 'POST',
  path: '/__remote_access__/unlock',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://rebind.example:80', host: 'rebind.example:80' },
  body: 'code=000000',
});
check(
  'Host 是域名（无 Sec-Fetch-Site）→ 403，且不计入次数',
  nameHost.status === 403 && /cross-origin/.test(nameHost.body),
  `HTTP ${nameHost.status} ${nameHost.body.trim()}`,
);
const wrong3 = await unlockO(port4, 'code=000000');
check(
  '第三次错误 → 403 并封 15 分钟',
  wrong3.status === 403 && /blocked for 15 minutes/.test(wrong3.body),
  `HTTP ${wrong3.status} ${wrong3.body.trim()}`,
);
const banned = await call(port4, { headers: { accept: 'text/html' } });
check('封禁期内一律 403', banned.status === 403, `HTTP ${banned.status}`);

// 状态文件写入被合并：一连串被拒请求不该一次次同步写盘（F9）
const realWriteFile = fs.writeFileSync;
let statusWrites = 0;
fs.writeFileSync = (...args) => { statusWrites += 1; return realWriteFile.apply(fs, args); };
try {
  await Promise.all(Array.from({ length: 8 }, () => call(port4, { headers: { accept: 'text/html' } })));
  await sleep(400);
} finally {
  fs.writeFileSync = realWriteFile;
}
check('连续被拒：状态文件写盘被合并（8 个请求 ≤ 2 次）', statusWrites <= 2, `${statusWrites} writes`);

// 解封 = 重启（定时封禁只在内存里；配置里不再留下任何封禁条目）
const dispose5 = apply(makeCtx(), unlockCfg);
await sleep(400);
let port5 = Number(new URL(readUrl(statusFile2).url).port);
check(
  '重启后定时封禁自动消失',
  (currentConfig().denyCidrs ?? []).length === 0,
  JSON.stringify(currentConfig().denyCidrs),
);

// 成功解锁会把错误计数清零：两次打错 + 一次输对之后，再错一次应当重新从 1/3 起算
await unlockO(port5, 'code=000000');
await unlockO(port5, 'code=000000');
const goodAfterTypos = await unlockO(port5, 'code=864209');
const afterGood = await unlockO(port5, 'code=000000');
check(
  '成功解锁清零错误计数（再错一次仍是 1/3）',
  goodAfterTypos.status === 303 && afterGood.status === 403 && /attempt 1 of 3/.test(afterGood.body),
  `good=${goodAfterTypos.status} after=${afterGood.status} ${afterGood.body.trim()}`,
);
const ok = await unlockO(port5, 'code=864209');
const setCookie = String(ok.headers['set-cookie'] ?? '');
check('密码正确 → 303 + 放行 cookie', ok.status === 303 && setCookie.includes('dsh-ra-ok='), `HTTP ${ok.status}`);
const cookie = setCookie.split(';')[0];
const unlocked = await call(port5, { headers: { cookie, accept: 'text/html' } });
check('解锁后直达上游', unlocked.status === 200 && unlocked.body.includes('upstream host='), `HTTP ${unlocked.status}`);
check('服务端补票：浏览器看不到 token', unlocked.body.includes('token=TESTTOKEN'), (unlocked.body.match(/token=\S*/) ?? [''])[0]);

// 配置端点：只有真凭据能读；访问密码是「只写」的，响应里永远不回显
const forgedCfg = await call(port5, {
  path: '/__remote_access__/config',
  headers: { cookie: 'dsh-auth-stale=1', accept: 'application/json' },
});
check(
  '配置端点（远程）：伪造 dsh-auth-* cookie 不再放行',
  forgedCfg.status === 401,
  `HTTP ${forgedCfg.status}`,
);
const anonCfg = await call(port5, { path: '/__remote_access__/config', headers: { accept: 'application/json' } });
check('配置端点（远程）：没有凭据一律 401', anonCfg.status === 401, `HTTP ${anonCfg.status}`);
const unlockedCfg = await call(port5, {
  path: '/__remote_access__/config',
  headers: { cookie, accept: 'application/json' },
});
let unlockedJson = null;
try { unlockedJson = JSON.parse(unlockedCfg.body); } catch { /* 非 JSON */ }
check(
  '配置端点（远程）：放行 cookie 读到配置，访问密码只写不回显',
  unlockedCfg.status === 200 &&
    unlockedJson?.ok === true &&
    unlockedJson?.config?.accessCode === '' &&
    unlockedJson?.config?.hasAccessCode === true,
  JSON.stringify({ status: unlockedCfg.status, accessCode: unlockedJson?.config?.accessCode, has: unlockedJson?.config?.hasAccessCode }),
);

// 远程页面只能改外观与通知偏好：网络与凭据必须在电脑上改
const remoteWiden = await call(port5, {
  method: 'POST',
  path: '/__remote_access__/config',
  headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ patch: { listen: ['0.0.0.0'], allowCidrs: ['0.0.0.0/0'] } }),
});
check(
  '远程改配置：网络键被拒（403）',
  remoteWiden.status === 403 && /cannot change/.test(remoteWiden.body),
  `HTTP ${remoteWiden.status} ${remoteWiden.body.slice(0, 120)}`,
);
check(
  '远程改配置：被拒后监听网段不变',
  JSON.stringify(currentConfig().listen) === JSON.stringify(['127.0.0.1']),
  JSON.stringify(currentConfig().listen),
);
// 白名单回归：六个「只能在电脑上改」的键，**单独**提交也必须 403。
// 只测 listen / allowCidrs 这类根本不在名单里的键，白名单里误加了 port 或 accessCode 也测不出来。
const beforeHostOnly = currentConfig();
const hostOnlyProbes = {
  enabled: false,
  port: 19401,
  allowCidrs: ['0.0.0.0/0'],
  denyCidrs: ['100.64.0.0/10'],
  maxConnections: 999,
  accessCode: 'zz9999',
};
for (const [key, value] of Object.entries(hostOnlyProbes)) {
  const res = await call(port5, {
    method: 'POST',
    path: '/__remote_access__/config',
    headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ patch: { [key]: value } }),
  });
  check(
    `远程改配置：${key} 单独提交也被拒（403）`,
    res.status === 403 && JSON.stringify(currentConfig()[key]) === JSON.stringify(beforeHostOnly[key]),
    `HTTP ${res.status} ${key}=${JSON.stringify(currentConfig()[key])}`,
  );
}
const remoteTheme = await call(port5, {
  method: 'POST',
  path: '/__remote_access__/config',
  headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ patch: { remoteTheme: 'dark' } }),
});
check(
  '远程改配置：外观键仍可写（200）',
  remoteTheme.status === 200 && currentConfig().remoteTheme === 'dark',
  `HTTP ${remoteTheme.status} theme=${currentConfig().remoteTheme}`,
);
// 缓存键会改变代理的行为，它必须进 RESTART_KEYS：保存后监听要重挂（端口随之变化）
const portBeforeCache = Number(new URL(readUrl(statusFile2).url).port);
const remoteCache = await call(port5, {
  method: 'POST',
  path: '/__remote_access__/config',
  headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ patch: { cacheEnabled: false } }),
});
await sleep(500);
const portAfterCache = Number(new URL(readUrl(statusFile2).url).port);
check(
  '远程改缓存键 → 生效（监听重挂）',
  remoteCache.status === 200 && currentConfig().cacheEnabled === false && portAfterCache !== portBeforeCache,
  `HTTP ${remoteCache.status} enabled=${currentConfig().cacheEnabled} port ${portBeforeCache}→${portAfterCache}`,
);
port5 = portAfterCache;
const remoteCred = await call(port5, {
  method: 'POST',
  path: '/__remote_access__/config',
  headers: { cookie, 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ patch: { accessCode: 'bad code!', clearAccessCode: true } }),
});
check(
  '远程改配置：凭据键被拒，密码仍是原来那个',
  remoteCred.status === 403 && currentConfig().accessCode === '864209',
  `HTTP ${remoteCred.status} code=${currentConfig().accessCode}`,
);

const remotePerm = await call(port5, {
  path: '/__remote_access__/permission',
  headers: { cookie, accept: 'application/json' },
});
check(
  '手机页不能改默认权限预设（403）',
  remotePerm.status === 403 && /computer only/.test(remotePerm.body),
  `HTTP ${remotePerm.status} ${remotePerm.body.slice(0, 80)}`,
);

// 已授权但 URL 上带着旧票：转发前必须换成本实例当前这张，否则 DSH 会回它自己的 401
const swapped = await call(port5, {
  path: '/?token=STALE-FROM-ANOTHER-INSTANCE',
  headers: { cookie, accept: 'text/html' },
});
check(
  '已授权 + 旧票：转发前换成本实例当前的票',
  swapped.status === 200 && swapped.body.includes('token=TESTTOKEN') && !swapped.body.includes('STALE'),
  swapped.body,
);

// ---- 场景 5d：浏览器那张 DSH cookie 失效时，代理自动带票重试一次（DSH 会 303 发新 cookie）----
// 只凭 cookie 名字的请求不再补票：补票会注入本实例的票，等于把会话送给任何网段内的对端。
const forgedRepair = await call(port5, { headers: { cookie: 'dsh-auth-stale', accept: 'text/html' } });
check(
  '伪造 dsh-auth-*：不自动补票、不发新 cookie（只能落到解锁页）',
  forgedRepair.status !== 303 &&
    !String(forgedRepair.headers['set-cookie'] ?? '').includes('dsh-auth-fresh') &&
    forgedRepair.body.includes('/__remote_access__/unlock'),
  `HTTP ${forgedRepair.status} ${String(forgedRepair.headers['set-cookie'] ?? '').slice(0, 40)}`,
);
// 真失效的 cookie + 可离线核实的凭据（放行 cookie）→ 仍会自动重试一次
const healed = await call(port5, { headers: { cookie: `dsh-auth-stale; ${cookie}`, accept: 'text/html' } });
check(
  '失效的 DSH cookie（带放行 cookie）：自动带票重试 → 303 + 新 cookie',
  healed.status === 303 && String(healed.headers['set-cookie'] ?? '').includes('dsh-auth-fresh'),
  `HTTP ${healed.status} ${String(healed.headers['set-cookie'] ?? '').slice(0, 40)}`,
);
const healedNav = await call(port5, { headers: { cookie: `dsh-auth-fresh; ${cookie}`, accept: 'text/html' } });
check(
  '换到新 cookie 后正常直达上游',
  healedNav.status === 200 && healedNav.body.includes('upstream host='),
  `HTTP ${healedNav.status}`,
);
const noTicket = await call(port5, { headers: { cookie: `dsh-auth-fresh; ${cookie}` } });
check(
  '有效 cookie 不会被塞票（塞了 DSH 每次都会 303）',
  noTicket.status === 200 && noTicket.body.includes('token=-'),
  noTicket.body,
);

// 补票必须保留原有查询串（旧实现会把 `&token=..&` 整段吞掉，`?a=1&b=2` 变成 `?a=1b=2`）
const queryKeep = await call(port5, {
  path: '/?a=1&token=STALE-FROM-ANOTHER-INSTANCE&b=2',
  headers: { cookie, accept: 'text/html' },
});
check(
  '补票不破坏原查询串',
  queryKeep.status === 200 &&
    queryKeep.body.includes('path=/?a=1&b=2&token=TESTTOKEN') &&
    !queryKeep.body.includes('STALE'),
  (queryKeep.body.match(/path=[^ ]+/) ?? [''])[0],
);

// 解锁端点只认 POST：GET 不能被当普通路径转给上游
const unlockGet = await call(port5, { path: '/__remote_access__/unlock', headers: { accept: 'text/html' } });
check('GET /__remote_access__/unlock → 405（不转发）', unlockGet.status === 405, `HTTP ${unlockGet.status}`);

// 未授权的大请求体：按声明的 Content-Length 直接 413，不往上游灌
const oversizeBody = Buffer.alloc(1100 * 1024, 0x61);
const bigRes = await call(port5, {
  method: 'POST',
  path: '/',
  headers: { 'content-type': 'application/octet-stream', 'content-length': String(oversizeBody.length) },
  body: oversizeBody,
});
check('未授权的大请求体被 413 挡下', bigRes.status === 413, `HTTP ${bigRes.status}`);

// 分块（无 Content-Length）同样要在越过上限时立刻切断，而不是先灌给上游
const chunkedBody = Buffer.alloc(2 * 1024 * 1024, 0x62);
const chunkedRes = await call(port5, {
  method: 'POST',
  path: '/echo-body',
  headers: { 'content-type': 'application/octet-stream' },
  body: chunkedBody,
});
check('未授权的分块大请求体也被切断（413）', chunkedRes.status === 413, `HTTP ${chunkedRes.status}`);

// 解锁表单超过 2 KB：readSmallBody 拒绝 → 400，且不会留下未处理的 rejection
const obeseForm = 'code=' + 'a'.repeat(4096);
const obeseRes = await call(port5, {
  method: 'POST',
  path: '/__remote_access__/unlock',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: obeseForm,
});
check('解锁表单超过 2 KB → 400（不是崩溃）', obeseRes.status === 400, `HTTP ${obeseRes.status}`);

// ---- 场景 5e：访问门的回归点 ----
const dotCfg = await call(port5, { path: '/__remote_access__/./config', headers: { accept: 'application/json' } });
check('路径规范化：/__remote_access__/./config 仍要过门（401）', dotCfg.status === 401, `HTTP ${dotCfg.status}`);
const encCfg = await call(port5, { path: '/__remote_access__/%2e/config', headers: { accept: 'application/json' } });
check('路径规范化：%2e 变体同样要过门（401）', encCfg.status === 401, `HTTP ${encCfg.status}`);
const presence = await call(port5, { path: '/__remote_access__/./presence', headers: { accept: 'application/json' } });
check('插件命名空间不再转发给上游（/presence 走代理 → 404）', presence.status === 404, `HTTP ${presence.status}`);
const multi = await call(port5, {
  path: '/__remote_access__/config',
  headers: { cookie: 'dsh-auth-stale=1; dsh-auth-fresh=1', accept: 'application/json' },
});
let multiJson = null;
try { multiJson = JSON.parse(multi.body); } catch { /* 非 JSON */ }
check(
  '有密码时：只有 dsh-auth、没有放行 cookie → 401（改密码后必须重新解锁）',
  multi.status === 401 && multiJson?.ok === false,
  `HTTP ${multi.status}`,
);
const nearMiss = await call(port5, {
  path: '/__remote_access__/config',
  headers: { cookie: cookie.replace('dsh-ra-ok=', 'xdsh-ra-ok='), accept: 'application/json' },
});
check('放行 cookie 必须名字精确（xdsh-ra-ok=… 不算）', nearMiss.status === 401, `HTTP ${nearMiss.status}`);
const forgedPost = await call(port5, {
  method: 'POST',
  path: '/__remote_access__/config',
  headers: { cookie: 'dsh-auth-forged=1', accept: 'application/json', 'content-type': 'application/json' },
  body: JSON.stringify({ patch: { maxConnections: 99 } }),
});
check(
  '伪造 cookie 的 POST 不写配置',
  forgedPost.status === 401 && currentConfig().maxConnections !== 99,
  `HTTP ${forgedPost.status}`,
);

// ---- 场景 5b：配置端点（本机 webServer）——只读写本用户 JSON ----
const cfgRoutes = [];
const cfgWebServer = { register: (route) => { cfgRoutes.push(route); return () => {}; } };
const cfgStatus = path.join(os.tmpdir(), `ra-cfg-${Date.now()}.txt`);
const disposeCfg = apply(makeCtx({ webServer: cfgWebServer }), { ...unlockCfg, urlFile: cfgStatus });
await sleep(400);
const cfgRoute = cfgRoutes.find((r) => r.path === '/__remote_access__/config');
check('配置端点：本机 webServer 上已注册', !!cfgRoute);
// 上面的最小 req 不足以驱动 readSmallBody；用一个真正的事件发射器重做
const cfgCallReal = (method, body, headers = { 'content-type': 'application/json' }) => new Promise((resolve) => {
  const listeners = new Map();
  const req = {
    method,
    url: '/__remote_access__/config',
    headers,
    on(name, fn) { listeners.set(name, fn); return this; },
  };
  const res = {
    status: 0,
    writeHead(code, h) { this.status = code; this.headers = h; },
    end(text) { resolve({ status: this.status, headers: this.headers, body: JSON.parse(text || '{}') }); },
    destroyed: false,
    writableEnded: false,
    destroy() {},
  };
  cfgRoute.handler(req, res);
  if (body !== undefined) {
    listeners.get('data')?.(Buffer.from(body));
    listeners.get('end')?.();
  }
});
const gotCfg = await cfgCallReal('GET');
check(
  '配置端点：GET 返回本用户配置与固定路径',
  gotCfg.status === 200 &&
    gotCfg.body.ok === true &&
    gotCfg.body.config.accessCode === '' &&
    gotCfg.body.config.hasAccessCode === true &&
    gotCfg.body.path === localConfigPath(),
  JSON.stringify({ status: gotCfg.status, path: gotCfg.body.path, accessCode: gotCfg.body.config?.accessCode }),
);
const revCfg = gotCfg.body.revision;
const postCfg = await cfgCallReal('POST', JSON.stringify({ patch: { maxConnections: 9 }, revision: revCfg }));
check(
  '配置端点：POST 写盘并热重挂（配置只在 JSON 里）',
  postCfg.status === 200 && currentConfig().maxConnections === 9,
  JSON.stringify({ status: postCfg.status, maxConnections: currentConfig().maxConnections }),
);
const staleCfg = await cfgCallReal('POST', JSON.stringify({ patch: { maxConnections: 10 }, revision: revCfg }));
check(
  '配置端点：revision 过旧回 409 并带回当前值',
  staleCfg.status === 409 && staleCfg.body.config.maxConnections === 9,
  JSON.stringify({ status: staleCfg.status, maxConnections: staleCfg.body.config?.maxConnections }),
);
const putCfg = await cfgCallReal('PUT', '{}');
check('配置端点：只接受 GET/POST', putCfg.status === 405, `HTTP ${putCfg.status}`);
const badTypeCfg = await cfgCallReal('POST', '{}', { 'content-type': 'text/plain' });
check('配置端点：POST 要求 application/json', badTypeCfg.status === 415, `HTTP ${badTypeCfg.status}`);
// 只写字段的契约：读改写客户端会回传空串，不能因此把密码清掉
const blankCfg = await cfgCallReal('POST', JSON.stringify({ patch: { accessCode: '   ' } }));
check(
  '配置端点：空白 accessCode 视为「保持」，不会清掉密码',
  blankCfg.status === 200 && currentConfig().accessCode === '864209',
  JSON.stringify({ status: blankCfg.status, code: currentConfig().accessCode }),
);
const clearCfg = await cfgCallReal('POST', JSON.stringify({ patch: { clearAccessCode: true } }));
check('配置端点：clearAccessCode 才是显式清除', clearCfg.status === 200 && currentConfig().accessCode === '', String(currentConfig().accessCode));
const setCfg = await cfgCallReal('POST', JSON.stringify({ patch: { accessCode: 'Kx7pQ2' } }));
check('配置端点：可以设置新密码', setCfg.status === 200 && currentConfig().accessCode === 'Kx7pQ2', String(currentConfig().accessCode));
disposeCfg();

// ---- 场景 5c：端口被占用 → 换空闲端口并写回本用户配置 ----
const occupier = net.createServer(() => {});
await new Promise((r) => occupier.listen(0, '127.0.0.1', r));
const busyPort = occupier.address().port;
const fbStatus1 = path.join(os.tmpdir(), `ra-fb1-${Date.now()}.txt`);
const disposeFb1 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: busyPort,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: fbStatus1,
});
await sleep(900);
const fbText1 = readUrl(fbStatus1).text;
const fbPort1 = Number(URL_PORT.exec(fbText1)?.[1] ?? 0);
check('端口被占用：没有卡死，换端口后照常监听', fbPort1 > 0 && fbPort1 !== busyPort, `${busyPort} → ${fbPort1}`);
check('端口被占用：诊断里写明原因', fbText1.includes('is already in use'));
check('端口被占用：实际端口写进本用户配置', currentConfig().port === fbPort1, JSON.stringify(currentConfig().port));
const fbHome = currentHome;
disposeFb1();
await sleep(200);
// 同一个 $DSH_HOME 再起一次：共享 profile 没有参与，靠的是本用户 JSON 里记住的端口
const fbStatus2 = path.join(os.tmpdir(), `ra-fb2-${Date.now()}.txt`);
const disposeFb2 = indexModule.apply(Object.assign(makeCtx(), {}));
await sleep(600);
const fbPort2 = Number(URL_PORT.exec(readUrl(fbStatus1).text)?.[1] ?? 0);
check('端口被占用：重启后仍用记住的端口', fbPort2 === fbPort1 && fbPort2 > 0, `${fbPort1} / ${fbPort2}`);
disposeFb2();
await new Promise((r) => occupier.close(r));

// ---- 场景 5f：地址晚出现（开机先起 DSH、Tailscale 后拿到地址）→ 自动补挂监听 ----
// 线上事故：开机 13:22 起 DSH，Tailscale 还没拿到 100.x 地址，插件扫到空列表就永久放弃，
// 手机端一直打不开。修好以后：空结果只记一次，之后每 5 秒重扫接口，地址一出现就补挂。
const realNetworkInterfaces = os.networkInterfaces;
const retryFile = path.join(os.tmpdir(), `ra-retry-${Date.now()}.txt`);
let fakeInterfaces = () => ({});
os.networkInterfaces = () => fakeInterfaces();
const disposeRetry = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: 'auto',
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: retryFile,
});
await sleep(700);
const retryBefore = readUrl(retryFile);
check(
  '地址晚出现：先如实记录「没有可用地址」并说明会重试',
  retryBefore.url === '' && /retrying every 5 s/.test(retryBefore.text),
  (retryBefore.text.match(/No allowed local address[^\n]*/) ?? ['(没有这条记录)'])[0].slice(0, 80),
);
await sleep(5200); // 跨过一个重试周期，地址仍未出现
const retryQuiet = readUrl(retryFile);
check(
  '地址仍然缺席：重试不刷屏（那条警告只记一次）',
  retryQuiet.url === '' && (retryQuiet.text.match(/No allowed local address/g) ?? []).length === 1,
  `${(retryQuiet.text.match(/No allowed local address/g) ?? []).length} 条`,
);
fakeInterfaces = () => ({
  fake0: [{
    address: '127.0.0.1',
    netmask: '255.0.0.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: '127.0.0.1/8',
  }],
});
let retryUrl = '';
const retryDeadline = Date.now() + 8000;
while (Date.now() < retryDeadline && !retryUrl) {
  await sleep(200);
  retryUrl = readUrl(retryFile).url;
}
check('地址晚出现：下一个重试周期内自动补挂监听', retryUrl.startsWith('http://127.0.0.1:'), retryUrl || '(没有网址)');
const retryPort = retryUrl ? Number(new URL(retryUrl).port) : 0;
const retryRes = retryPort ? await call(retryPort, { path: '/' }) : { status: 0, body: '' };
check(
  '地址晚出现：补挂后代理照常转发',
  retryRes.status === 200 && retryRes.body.includes('upstream host='),
  `HTTP ${retryRes.status}`,
);
disposeRetry();
os.networkInterfaces = realNetworkInterfaces;

// ---- 场景 5e：改密码会撤销所有设备的放行 cookie（签名密钥跟着密码走）----
const rotFile = path.join(os.tmpdir(), `ra-rot-${Date.now()}.txt`);
const rotCfg = {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: rotFile,
  accessCode: '864209',
};
const dispose7 = apply(makeCtx(), rotCfg);
await sleep(400);
const rotHome = currentHome;
const port7 = Number(new URL(readUrl(rotFile).url).port);
const firstUnlock = await unlockO(port7, 'code=864209');
const setCookie7 = String(firstUnlock.headers['set-cookie'] ?? '');
const cookie7 = setCookie7.split(';')[0];
check(
  '放行 cookie 是 v2 形式（版本.签发时间.nonce.mac）',
  /^dsh-ra-ok=v2\.\d+\.[0-9a-f]{8,}\.[0-9a-f]{64}$/.test(cookie7),
  cookie7.slice(0, 40),
);
const secondUnlock = await unlockO(port7, 'code=864209');
const cookie7b = String(secondUnlock.headers['set-cookie'] ?? '').split(';')[0];
check('每台设备一张 cookie（同一个密码两次解锁值不同）', cookie7 !== cookie7b, `${cookie7.slice(0, 24)} vs ${cookie7b.slice(0, 24)}`);
const legacyCookie = await call(port7, {
  path: '/__remote_access__/config',
  headers: { cookie: 'dsh-ra-ok=' + 'de'.repeat(32), accept: 'application/json' },
});
check('旧格式（无版本的裸密钥）cookie 不再放行', legacyCookie.status === 401, `HTTP ${legacyCookie.status}`);
// 篡改任一字段都会改写签名输入，MAC 不再匹配
const flipLast = (value) => value.slice(0, -1) + (value.endsWith('a') ? 'b' : 'a');
const rawCookie7 = cookie7.replace(/^dsh-ra-ok=/, '');
const parts7 = rawCookie7.split('.');
const tamperedMac = ['dsh-ra-ok=' + [parts7[0], parts7[1], parts7[2], flipLast(parts7[3])].join('.')];
const tamperedMacRes = await call(port7, {
  path: '/__remote_access__/config',
  headers: { cookie: tamperedMac[0], accept: 'application/json' },
});
check('篡改 MAC → 401', tamperedMacRes.status === 401, `HTTP ${tamperedMacRes.status}`);
const tamperedNonce = ['dsh-ra-ok=' + [parts7[0], parts7[1], flipLast(parts7[2]), parts7[3]].join('.')];
const tamperedNonceRes = await call(port7, {
  path: '/__remote_access__/config',
  headers: { cookie: tamperedNonce[0], accept: 'application/json' },
});
check('篡改 nonce → 401', tamperedNonceRes.status === 401, `HTTP ${tamperedNonceRes.status}`);
const beforeRotate = await call(port7, { headers: { cookie: cookie7, accept: 'text/html' } });
check('改密码前：放行 cookie 可用', beforeRotate.status === 200 && beforeRotate.body.includes('upstream host='), `HTTP ${beforeRotate.status}`);
dispose7();
await sleep(200);
writeLocalConfigFile(localConfigPath(), { ...currentConfig(), accessCode: '246813' });
process.env.DSH_HOME = rotHome;
const dispose7b = indexModule.apply(makeCtx());
await sleep(400);
const port7b = Number(new URL(readUrl(rotFile).url).port);
const afterRotate = await call(port7b, { headers: { cookie: cookie7, accept: 'text/html' } });
// 改密码会换掉 cookie 的签名密钥：所有设备都被撤销（这是有意为之的撤销口）
check(
  '改密码后：先前那张 cookie 失效（撤销所有设备）',
  !afterRotate.body.includes('upstream host=') && afterRotate.body.includes('/__remote_access__/unlock'),
  `HTTP ${afterRotate.status}`,
);
const staleCode = await unlockO(port7b, 'code=864209');
check('改密码后：旧密码不再放行', staleCode.status === 403, `HTTP ${staleCode.status}`);

// ---- 场景 5f：cookie 的服务器端有效期（把 TTL 调短，再拿一份新模块实例）----
process.env.RA_UNLOCK_TTL_MS = '120';
const shortModule = await import(new URL(`../index.js?ttl=${Date.now()}`, import.meta.url).href);
delete process.env.RA_UNLOCK_TTL_MS;
const ttlHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-ttl-'));
const ttlFile = path.join(ttlHome, 'remote-access-url.txt');
process.env.DSH_HOME = ttlHome;
writeLocalConfigFile(localConfigPath(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: ttlFile,
  accessCode: '864209',
});
const disposeTtl = shortModule.apply(makeCtx());
await sleep(400);
const ttlPort = Number(new URL(readUrl(ttlFile).url).port);
const ttlUnlock = await unlockO(ttlPort, 'code=864209');
const ttlCookie = String(ttlUnlock.headers['set-cookie'] ?? '').split(';')[0];
const ttlFresh = await call(ttlPort, {
  path: '/__remote_access__/config',
  headers: { cookie: ttlCookie, accept: 'application/json' },
});
check('TTL 内：cookie 可用', ttlFresh.status === 200, `HTTP ${ttlFresh.status}`);
await sleep(300);
const ttlStale = await call(ttlPort, {
  path: '/__remote_access__/config',
  headers: { cookie: ttlCookie, accept: 'application/json' },
});
check(
  '超过服务器端 TTL → 401（不看浏览器的 Max-Age）',
  ttlStale.status === 401,
  `HTTP ${ttlStale.status}`,
);
disposeTtl();
process.env.DSH_HOME = rotHome;

for (const d of [dispose1, dispose2, dispose3, dispose4, dispose5, dispose7b]) {
  try { d(); } catch { /* 忽略 */ }
}
upstream.close();
for (const f of [statusFile, statusFile2, rotFile, cfgStatus, fbStatus1]) {
  try { fs.rmSync(f, { force: true }); } catch { /* 忽略 */ }
}

// ---- 纯函数：拉黑地址 → CIDR；本用户配置文件的读写形态 ----
check('banCidrOf：IPv4 用 /32', banCidrOf('100.64.0.5') === '100.64.0.5/32', banCidrOf('100.64.0.5'));
check('banCidrOf：IPv6 用 /128', banCidrOf('fe80::1') === 'fe80::1/128', banCidrOf('fe80::1'));
const singleHosts = bannedHostsOf(['10.0.0.0/8', '100.64.0.5/32', '::1/128', '1.2.3.4']);
check(
  'bannedHostsOf：只挑单主机项（网段不算）',
  [...singleHosts].sort().join(',') === '1.2.3.4,100.64.0.5,::1',
  [...singleHosts].join(','),
);
check('localConfigPath：固定为 $DSH_HOME/remote-access-config.json', localConfigPath().endsWith('remote-access-config.json') && localConfigPath() === path.join(process.env.DSH_HOME, 'remote-access-config.json'));
const shapeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-shape-'));
const shapeFile = path.join(shapeHome, 'remote-access-config.json');
writeLocalConfigFile(shapeFile, { port: 19388, accessCode: 'abcd12', unknownKey: 'x' });
const shapeRaw = JSON.parse(fs.readFileSync(shapeFile, 'utf8'));
check('writeLocalConfigFile：写 {version, config} 包装、只保留已知字段', shapeRaw.version === 1 && shapeRaw.config.port === 19388 && !('unknownKey' in shapeRaw.config));
check('writeLocalConfigFile：不写 sharedBaseline（没有共享 profile 这回事）', !('sharedBaseline' in shapeRaw));
check('readLocalConfigFile：读回 config', readLocalConfigFile(shapeFile).config?.accessCode === 'abcd12');
fs.writeFileSync(shapeFile, JSON.stringify({ port: 19389, logLevel: 'debug' }));
check('readLocalConfigFile：兼容手写的扁平 JSON', readLocalConfigFile(shapeFile).config?.port === 19389 && readLocalConfigFile(shapeFile).config?.logLevel === 'debug');
fs.writeFileSync(shapeFile, '{ bad json');
check('readLocalConfigFile：坏 JSON 报原因（不抛）', readLocalConfigFile(shapeFile).ok === false && String(readLocalConfigFile(shapeFile).reason).includes('JSON'));
fs.rmSync(shapeHome, { recursive: true, force: true });

// ---- 场景 8：访问密码的规则（曾经静默丢弃非法值 → 用户以为设好了，手机却撞见英文 401）----
//
// 注意：主上游在场景 7 结束时已经 close 了，这里自己起一个「像 DSH 那样鉴权」的假上游：
// 只认本进程当前那张 TESTTOKEN，认了就 303 + 发新 cookie，否则一律回那句英文 401。
const authUpstream = http.createServer((req, res) => {
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  if (token !== 'TESTTOKEN') {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('dsh web authentication required; reopen the URL printed by dsh web.\n');
    return;
  }
  res.writeHead(303, { location: './', 'set-cookie': 'dsh-auth-fresh; Path=/; HttpOnly' });
  res.end();
});
await new Promise((r) => authUpstream.listen(0, '127.0.0.1', r));
const authPort = authUpstream.address().port;

check('normalizeAccessCode：接受 4–12 位纯数字', normalizeAccessCode('864209') === '864209');
check('normalizeAccessCode：接受字母数字混排', normalizeAccessCode('1433223m') === '1433223m');
check('normalizeAccessCode：去掉首尾空白后仍然接受', normalizeAccessCode('  ab12cd  ') === 'ab12cd');
check('normalizeAccessCode：内有空格 → 不收', normalizeAccessCode('12 34 56') === '', JSON.stringify(normalizeAccessCode('12 34 56')));
check('normalizeAccessCode：含符号 → 不收', normalizeAccessCode('12-34-56') === '');
check('normalizeAccessCode：太短 → 不收', normalizeAccessCode('123') === '');
check('normalizeAccessCode：太长 → 不收', normalizeAccessCode('1234567890123') === '');

const illegalFile = path.join(os.tmpdir(), `ra-illegal-${Date.now()}.txt`);
const dispose8 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${authPort}`,
  urlFile: illegalFile,
  accessCode: '12-34-56', // 非法：含符号
});
await new Promise((r) => setTimeout(r, 400));
const illegalText = fs.readFileSync(illegalFile, 'utf8');
check(
  '非法密码不再静默失效：日志/状态文件里明确写出来',
  illegalText.includes('The access password did not take effect'),
  (illegalText.match(/The access password did not take effect[^\n]*/) ?? ['(没有告警)'])[0].slice(0, 60),
);
check('非法密码不会回显进状态文件', !illegalText.includes('12-34-56'));
const illegalPort = Number(URL_PORT.exec(illegalText)?.[1] ?? 0);
check('非法密码时仍然照常监听（不带解锁页）', illegalPort > 0, String(illegalPort));
dispose8();

// ---- 场景 9：字母密码真的能用（解锁 → 放行）----
const alphaFile = path.join(os.tmpdir(), `ra-alpha-${Date.now()}.txt`);
const dispose9 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${authPort}`,
  urlFile: alphaFile,
  accessCode: '1433223m',
});
await new Promise((r) => setTimeout(r, 400));
const alphaPort = Number(URL_PORT.exec(fs.readFileSync(alphaFile, 'utf8'))?.[1] ?? 0);
check('字母密码：状态文件认作已设置', /Unlock password: set/.test(fs.readFileSync(alphaFile, 'utf8')));
const alphaNav = await call(alphaPort, { headers: { accept: 'text/html' } });
check('字母密码：裸地址给解锁页', alphaNav.status === 200 && alphaNav.body.includes('/__remote_access__/unlock'), `HTTP ${alphaNav.status}`);
const alphaOk = await unlockO(alphaPort, 'code=1433223m');
check('字母密码：输对 → 303 + 放行 cookie', alphaOk.status === 303 && String(alphaOk.headers['set-cookie']).includes('dsh-ra-ok='), `HTTP ${alphaOk.status}`);
dispose9();

// ---- 场景 10：没凭据时的 401 页面（原来直接把 DSH 那句英文甩给用户）----
const noCredFile = path.join(os.tmpdir(), `ra-nocred-${Date.now()}.txt`);
const dispose10 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${authPort}`,
  urlFile: noCredFile,
  // 上游只有在带票时才放行：这里模拟「浏览器带了 DSH 认不出的 cookie」
});
await new Promise((r) => setTimeout(r, 400));
const noCredPort = Number(URL_PORT.exec(fs.readFileSync(noCredFile, 'utf8'))?.[1] ?? 0);

// 一张作废的票、浏览器里也没有任何 DSH cookie → 判不出身份 → 原样透传 → 上游 401
// （带 dsh-auth- cookie 的情况属于「已授权但 cookie 失效」，那条路是自动补票，见场景 5d）
const staleTicket = await call(noCredPort, {
  path: '/?token=STALE',
  headers: { accept: 'text/html' },
});
check(
  '作废的票：页面导航不再出现 DSH 那句英文',
  !staleTicket.body.includes('dsh web authentication required'),
  staleTicket.body.slice(0, 60),
);
check('作废的票：给出说明页', staleTicket.body.includes('could not be verified'));
check(
  '作废的票：说明页里绝不带 token',
  !/token=[A-Za-z0-9]/.test(staleTicket.body),
  (staleTicket.body.match(/token=\S*/) ?? ['(无)'])[0],
);
check('作废的票：状态码仍然是 401（不假装通过）', staleTicket.status === 401, `HTTP ${staleTicket.status}`);
check('作废的票：说的是「票已作废」而不是「没带票」', staleTicket.body.includes('has expired'));

// 完全没带票
const noCredTicket = await call(noCredPort, { headers: { accept: 'text/html' } });
check('完全没带票：也回说明页', noCredTicket.status === 401 && noCredTicket.body.includes('could not be verified'));

// 子资源（非导航）的 401 必须保持原样，别把机器可读的错误换成 HTML
const subResource = await call(noCredPort, {
  path: '/api/thing?token=STALE',
  headers: { accept: 'application/json' },
});
check(
  '非导航请求的 401 原样透传（不动 RPC/子资源的语义）',
  subResource.status === 401 && subResource.body.includes('dsh web authentication required'),
  `HTTP ${subResource.status} ${subResource.body.slice(0, 40)}`,
);
dispose10();

// ××× 设了解锁密码但凭据失效 → 回解锁页重新输，而不是英文 401
const reUnlockFile = path.join(os.tmpdir(), `ra-reunlock-${Date.now()}.txt`);
const dispose11 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${authPort}`,
  urlFile: reUnlockFile,
  accessCode: '864209',
});
await new Promise((r) => setTimeout(r, 400));
const reUnlockPort = Number(URL_PORT.exec(fs.readFileSync(reUnlockFile, 'utf8'))?.[1] ?? 0);
// 浏览器里有一张「本插件发过的」放行 cookie（值为过期的那张）→ authorize 认它，
// 于是直接进上游；上游照着「cookie + 没票」回 401 → 插件必须回到解锁页。
const staleUnlock = await call(reUnlockPort, {
  headers: { accept: 'text/html', cookie: 'dsh-ra-ok=expired-value' },
});
check(
  '解锁 cookie 过期：回解锁页重新输密码（不是英文 401）',
  staleUnlock.status === 200 && staleUnlock.body.includes('/__remote_access__/unlock'),
  `HTTP ${staleUnlock.status}`,
);
dispose11();

// ---- 场景 11：上游「慢」不再被默认 5 秒空闲超时掐断（视频/大文件/壁纸都栽在这上面）----
//
// 这个用例故意要 5 秒多：Node ≥19 的 http.globalAgent 自带 { keepAlive: true, timeout: 5000 }，
// 只有真的等过 5 秒才能证明「我们没继承那个超时」。Node 18 上它恒过（没有那个默认值）。
const slowPath = `/${Date.now()}-slow`;

const slowUpstream = http.createServer((req, res) => {
  if (req.url === slowPath) {
    // 5.3 秒后才给响应头：默认 5s 空闲超时会在第 5 秒把请求 destroy 掉
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('slow-ok');
    }, 5300);
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => slowUpstream.listen(0, '127.0.0.1', r));
const slowPort = slowUpstream.address().port;
const slowFile = path.join(os.tmpdir(), `ra-slow-${Date.now()}.txt`);
const dispose12 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${slowPort}`,
  urlFile: slowFile,
  timeoutMs: 0,
});
await new Promise((r) => setTimeout(r, 400));
const slowProxyPort = Number(URL_PORT.exec(fs.readFileSync(slowFile, 'utf8'))?.[1] ?? 0);
const slowStart = Date.now();
const slow = await call(slowProxyPort, { path: slowPath });
const slowMs = Date.now() - slowStart;
check(
  'timeoutMs=0 时不会继承 agent 的 5 秒空闲超时（慢上游照常拿到完整响应）',
  slow.status === 200 && slow.body === 'slow-ok',
  `HTTP ${slow.status} body=${JSON.stringify(slow.body)} 用时 ${slowMs}ms`,
);
dispose12();
slowUpstream.close();

// 显式设了超时也只是「等响应头」：头一到就交棒，正文慢慢来也不许掐
const headPath = `/${Date.now()}-head`;
const headUpstream = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.write('head-');
  setTimeout(() => res.end('tail'), 1200);
});
await new Promise((r) => headUpstream.listen(0, '127.0.0.1', r));
const headPort = headUpstream.address().port;
const headFile = path.join(os.tmpdir(), `ra-head-${Date.now()}.txt`);
const dispose13 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${headPort}`,
  urlFile: headFile,
  timeoutMs: 500, // 头立刻就到；正文 1.2 秒后才完 —— 超时必须只作用于「等头」
});
await new Promise((r) => setTimeout(r, 400));
const headProxyPort = Number(URL_PORT.exec(fs.readFileSync(headFile, 'utf8'))?.[1] ?? 0);
const headRes = await call(headProxyPort, { path: '/anything' });
check(
  'timeoutMs 只作用于「等响应头」：正文慢于超时也不会被掐断',
  headRes.status === 200 && headRes.body === 'head-tail',
  `HTTP ${headRes.status} body=${JSON.stringify(headRes.body)}`,
);
dispose13();
headUpstream.close();

// ---- 场景 12：上游半路断掉时，下游不能一直挂着 ----
/**
 * 「只求有结果」的调用：像真浏览器一样把 end / aborted / close / error 都当成结束。
 * 用来证明「代理端没有悬挂」：真正的问题是 res 既不 end 也不 destroy，
 * 那时这个函数会一直不 resolve（外层 Promise.race 判它悬挂）。
 */
const callUntilClose = (port, { path: p = '/', headers = {} } = {}) =>
  new Promise((resolve) => {
    let done = false;
    const finish = (why, status, body) => {
      if (done) return;
      done = true;
      resolve({ why, status, body });
    };
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => finish('end', res.statusCode, d));
      res.on('aborted', () => finish('aborted', res.statusCode, d));
      res.on('close', () => finish('close', res.statusCode, d));
      res.on('error', (e) => finish('res-error:' + e.code, res.statusCode, d));
    });
    req.on('error', (e) => finish('req-error:' + e.code, 0, ''));
    req.end();
  });

const brokenUpstream = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' });
  res.write('partial');
  setTimeout(() => res.socket?.destroy(), 60);
});
await new Promise((r) => brokenUpstream.listen(0, '127.0.0.1', r));
const brokenPort = brokenUpstream.address().port;
const brokenFile = path.join(os.tmpdir(), `ra-broken-${Date.now()}.txt`);
const dispose14 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${brokenPort}`,
  urlFile: brokenFile,
});
await new Promise((r) => setTimeout(r, 400));
const brokenProxyPort = Number(URL_PORT.exec(fs.readFileSync(brokenFile, 'utf8'))?.[1] ?? 0);
const brokenRes = await Promise.race([
  callUntilClose(brokenProxyPort, { path: '/x' }).then((r) => ({ ...r, hung: false })),
  new Promise((r) => setTimeout(() => r({ why: 'timeout', status: 0, body: '', hung: true }), 3000)),
]);
check(
  '上游半路断掉：代理端不悬挂（下游被一起收掉，3 秒内结束）',
  brokenRes.hung !== true,
  brokenRes.hung ? '客户端还在等（悬挂）' : `结束方式=${brokenRes.why} status=${brokenRes.status} body=${JSON.stringify(brokenRes.body)}`,
);
dispose14();
brokenUpstream.close();

// ---- 场景 13：下游先断开、上游后响应 → 不许抛出未捕获异常 ----
//
// 线上事故复现：手机上关标签/切后台之后，上游的响应才到，`stream.pipeline(upRes, res)`
// 会**同步抛** ERR_STREAM_UNABLE_TO_PIPE；它抛在 HTTP 请求回调里 → uncaughtException
// → DSH 宿主进程直接退出（外壳报 `host exited with 1` 并重启）。
//
// 这里有个**版本陷阱**，改这段之前务必知道：
//   下游已经 destroyed 时，pipeline 在 **Node ≥ 24 才会同步抛**，Node 22/20 根本不抛
//   （本机实测同一矩阵：Node 22.18 全部 no-throw，Electron 44 的 Node 24.21 全部 SYNC-THROW）。
//   DSH 宿主的 Node 正是 24.x，而开发机常常是 22 —— 所以「用未捕获异常来断言」在开发机上会假过。
// 因此主判据用**版本无关**的那一条：状态文件里必须留下「下游已断开，丢弃这次上游响应」。
// （另加一条 uncaughtException 断言，在 Node ≥ 24 上才真正有牙齿。）
const lateUpstream = http.createServer((req, res) => {
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('late-body');
  }, 300);
});
await new Promise((r) => lateUpstream.listen(0, '127.0.0.1', r));
const lateUpPort = lateUpstream.address().port;
const lateFile = path.join(os.tmpdir(), `ra-late-${Date.now()}.txt`);
const dispose15 = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${lateUpPort}`,
  urlFile: lateFile,
  logLevel: 'debug',
});
await new Promise((r) => setTimeout(r, 400));
const lateProxyPort = Number(URL_PORT.exec(fs.readFileSync(lateFile, 'utf8'))?.[1] ?? 0);

const uncaught = [];
const collectUncaught = (err) => uncaught.push(err);
process.on('uncaughtException', collectUncaught);
try {
  // 发一条请求，然后在下游**立刻**断开（60ms 后发 RST；上游 300ms 才回应）
  const probe = net.connect(lateProxyPort, '127.0.0.1');
  await new Promise((resolve) => {
    probe.on('connect', () => {
      probe.write('GET /late HTTP/1.1\r\nHost: probe\r\n\r\n');
      setTimeout(() => { probe.resetAndDestroy(); resolve(); }, 60);
    });
    probe.on('error', () => resolve());
  });
  await new Promise((r) => setTimeout(r, 800)); // 等上游那次响应到达代理
} finally {
  process.off('uncaughtException', collectUncaught);
}
const lateText = fs.readFileSync(lateFile, 'utf8');
check(
  '下游断开后上游才响应：识别为「下游已断开」并丢弃，不去 pipe',
  lateText.includes('downstream disconnected, discarding this upstream response'),
  (lateText.match(/downstream disconnected[^\n]*/) ?? ['(没有这条记录)'])[0].slice(0, 70),
);
check(
  '下游断开后上游才响应：不抛未捕获异常（Node ≥ 24 上这条才有牙齿）',
  uncaught.length === 0,
  `${uncaught.map((e) => e?.code ?? e?.message).join(', ') || '(无)'}；本机 node ${process.versions.node}`,
);
dispose15();
lateUpstream.close();

// ---- 场景 16：待答选择中心（单元）----
// 时间可控：报告过期、rev 递增这些都得在假时钟上验，不能靠 sleep 150 秒。
let fakeNow = 1_000_000;
const center = createChoiceCenter(() => fakeNow);
check('待答中心：初始没有待答选择，也没收到过窗口报告', center.pendingCount() === 0 && center.desktopView().known === false);
const clearA = center.track({
  questions: [{ id: 'a', header: '方案', question: '要用哪个方案？', options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }] }],
  wait: { callId: 'call-a', timed: false },
});
const viewA = center.view({ notifyOnChoice: true, notifyOnlyWhenWindowHidden: true });
check(
  '待答中心：记下问题正文与选项',
  viewA.pending.length === 1 &&
    viewA.pending[0].question === '要用哪个方案？' &&
    viewA.pending[0].options.join('|') === '甲|乙|丙',
  JSON.stringify(viewA.pending[0] ?? {}).slice(0, 90),
);
check('待答中心：同一次提问按 callId 去重', (() => {
  const again = center.track({ questions: [{ id: 'a', question: '要用哪个方案？' }], wait: { callId: 'call-a' } });
  const size = center.pendingCount();
  again();
  return size === 1;
})());
clearA();
check('待答中心：清除函数幂等，清完就没有待答', center.pendingCount() === 0 && (clearA(), center.pendingCount() === 0));

center.reportDesktop(false);
check('待答中心：窗口报告「不可见」', center.desktopView().known === true && center.desktopView().visible === false);
center.reportDesktop(true);
check('待答中心：窗口报告「可见」', center.desktopView().visible === true);
fakeNow += 200000; // 超过 DESKTOP_FRESH_MS（150 秒）
check('待答中心：报告过期 → 退回「不知道」（手机端照常通知）', center.desktopView().known === false);

const wakeSeen = [];
const offWake = center.subscribe(() => wakeSeen.push(center.rev()));
const revBefore = center.rev();
let resolveQuestion;
const questionDone = new Promise((r) => { resolveQuestion = r; });
const clearB = center.track({ questions: [{ id: 'b', question: '继续吗？' }], wait: { callId: 'call-b' } });
check('待答中心：状态一变就叫醒挂着的长轮询', wakeSeen.length === 1 && center.rev() > revBefore, `rev ${revBefore} → ${center.rev()}`);
center.subscribe(() => {}); // 第二个订阅者
offWake();
resolveQuestion();
clearB();
check('待答中心：订阅可以退订，退订后不再被叫醒', wakeSeen.length === 1);

// 审批请求走同一条待答通道（approval/request 的载荷只有 agent 与 callId，不读工具参数）
const clearApproval = center.trackApproval({ callId: 'call-approval', agent: { session: { title: '夜间构建' } } });
const approvalView = center.view({ notifyOnChoice: true, notifyOnlyWhenWindowHidden: true });
check(
  '待答中心：审批请求记成「待批准」并带上会话标题',
  approvalView.pending.length === 1 &&
    approvalView.pending[0].header === 'Approval needed' &&
    approvalView.pending[0].question.includes('夜间构建'),
  JSON.stringify(approvalView.pending[0] ?? {}).slice(0, 90),
);
clearApproval();
check('待答中心：审批清除后不再待答（幂等）', center.pendingCount() === 0 && (clearApproval(), center.pendingCount() === 0));
check('待答中心：开关原样透给外壳', (() => {
  const off = center.view({ notifyOnChoice: false, notifyOnlyWhenWindowHidden: false });
  return off.enabled === false && off.onlyWhenWindowHidden === false;
})());
void questionDone;

// ---- 场景 17：/__remote_access__/notify（安卓外壳轮询的那个端点）----
const notifyFile = path.join(os.tmpdir(), `ra-notify-${Date.now()}.txt`);
let presenceHandler = null;
let questionListener = null;
let questionListenerPrepend = null;
let approvalListener = null;
let approvalListenerPrepend = null;
/** 「一轮结束」那两个监听：agent/status（running ↔ idle）与 agent/error */
let agentStatusListener = null;
let agentErrorListener = null;
const notifyCtx = makeCtx({
  webServer: {
    register: (route) => {
      if (route?.path === '/__remote_access__/presence') presenceHandler = route.handler;
      return () => { presenceHandler = null; };
    },
  },
  on: (event, listener, options) => {
    if (event === 'user-questions/request') {
      questionListener = listener;
      questionListenerPrepend = options?.prepend === true;
    }
    if (event === 'approval/request') {
      approvalListener = listener;
      approvalListenerPrepend = options?.prepend === true;
    }
    // 「一轮结束」那两个事件：宿主侧只观察、不改行为，测试里把监听收起来手动喂
    if (event === 'agent/status') agentStatusListener = listener;
    if (event === 'agent/error') agentErrorListener = listener;
  },
});
const dispose16 = apply(notifyCtx, {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: notifyFile,
  logLevel: 'debug',
});
await sleep(400);
const notifyStatus = readUrl(notifyFile);
const notifyPort = notifyStatus.url ? Number(new URL(notifyStatus.url).port) : 0;
const notifyToken = notifyStatus.url ? new URL(notifyStatus.url).searchParams.get('token') : '';
check('通知端点：默认挂上了 user-questions/request 监听', typeof questionListener === 'function');
check('通知端点：默认挂上了 approval/request 监听（少了它审批永远不上手机）', typeof approvalListener === 'function');
check('通知端点：审批监听也挂在最外层（prepend）', approvalListenerPrepend === true, String(approvalListenerPrepend));
check(
  '通知端点：这条监听挂在最外层（prepend）—— 官方转发会持有请求且不调 next()，排在后面就轮不到',
  questionListenerPrepend === true,
  String(questionListenerPrepend),
);
check('通知端点：默认注册了窗口可见性路由', typeof presenceHandler === 'function');

const notifyPath = (extra = '') => `/__remote_access__/notify${extra}`;
const unauthorized = await call(notifyPort, { path: notifyPath() });
check('通知端点：没授权 → 401（这里会带上「模型在问什么」，不能白给）', unauthorized.status === 401, `HTTP ${unauthorized.status}`);
const first = await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) });
let notifyJson = null;
try { notifyJson = JSON.parse(first.body); } catch { /* 下面断言会说是空的 */ }
check(
  '通知端点：带票 → JSON 状态（没有待答、窗口未知）',
  first.status === 200 && notifyJson?.ok === true && notifyJson.pending.length === 0 && notifyJson.desktop.known === false,
  `HTTP ${first.status} ${first.body.slice(0, 80)}`,
);
check(
  '通知端点：只允许 GET',
  (await call(notifyPort, { method: 'POST', path: notifyPath(`?token=${notifyToken}`), body: 'x' })).status === 405,
);

// 外壳自报的通知环境：设置页底部那行自检与状态文件都靠它（「通知发了却不弹横幅」只有手机知道）
const revBeforeReport = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body).rev;
const reported = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}&wait=0&av=1.3.5&n=1&ch=4`) })).body);
check(
  '外壳自报：端点回显 App 版本 / 通知开没开 / 通道重要性',
  reported.phone?.app === '1.3.5' && reported.phone.notifications === true && reported.phone.importance === 4,
  JSON.stringify(reported.phone ?? null),
);
check(
  '外壳自报：不推进 rev（外壳每次轮询都报一次，推进 rev 就成了自己叫醒自己的死循环）',
  reported.rev === revBeforeReport,
  `rev ${revBeforeReport} → ${reported.rev}`,
);
const stillThere = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body);
check(
  '外壳自报：设置页那次探测（不带 av）不会把它清空',
  stillThere.phone?.app === '1.3.5',
  JSON.stringify(stillThere.phone ?? null),
);
const lowChannel = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}&wait=0&av=1.3.5&n=1&ch=2`) })).body);
check(
  '外壳自报：通道被调低时如实回显（页脚据此说「横幅弹不出来」）',
  lowChannel.phone?.importance === 2,
  JSON.stringify(lowChannel.phone ?? null),
);

// 模型提问 → 端点立刻能看到；回答（瀑布结束）→ 立刻消失
let resolveAsk;
const askDone = new Promise((r) => { resolveAsk = r; });
const waterfallResult = questionListener(
  {
    questions: [
      { id: 'q1', header: '选方案', question: '要用哪个方案？', options: [{ label: '甲' }, { label: '乙' }] },
      { id: 'q2', question: '顺便确认一下？' },
    ],
    wait: { callId: 'call-1', timed: false },
    signal: new AbortController().signal,
  },
  () => askDone,
);
check('通知端点：监听不抢答（把 next() 的结果原样交回瀑布）', typeof waterfallResult?.then === 'function');
const withPending = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body);
check(
  '通知端点：模型提问 → pending 里带出正文 / 选项 / 题目条数',
  withPending.pending.length === 1 &&
    withPending.pending[0].question === '要用哪个方案？' &&
    withPending.pending[0].header === '选方案' &&
    withPending.pending[0].options.join('|') === '甲|乙' &&
    withPending.pending[0].count === 2,
  JSON.stringify(withPending.pending[0] ?? {}).slice(0, 110),
);

// 长轮询：带着当前 rev 挂住 → 状态一变立刻回（不等满 wait）
const pollStart = Date.now();
const longPoll = call(notifyPort, { path: notifyPath(`?token=${notifyToken}&rev=${withPending.rev}&wait=5`) });
await sleep(150);
resolveAsk({ answers: [] });
const polled = await longPoll;
const pollMs = Date.now() - pollStart;
const polledJson = JSON.parse(polled.body);
check(
  '通知端点：长轮询挂住，状态一变立刻回（rev 也往前走）',
  polled.status === 200 && polledJson.rev > withPending.rev && pollMs < 2000,
  `用时 ${pollMs}ms，rev ${withPending.rev} → ${polledJson.rev}`,
);
const afterAnswer = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body);
check('通知端点：回答之后待答清空（手机上的通知该消失）', afterAnswer.pending.length === 0);

// 审批请求：同一条待答通道（工具要跑、要你点头）。监听只观察，不抢答官方回答者。
let releaseApproval;
const approvalGate = new Promise((r) => { releaseApproval = r; });
let approvalNextCalls = 0;
const approvalFlow = approvalListener(
  { callId: 'approval-1', agent: { session: { title: '夜间构建' } } },
  () => { approvalNextCalls += 1; return approvalGate; },
);
const withApproval = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body);
check(
  '通知端点：审批请求 → 待答里出现「待批准」（缺它手机上永远不响）',
  withApproval.pending.length === 1 &&
    withApproval.pending[0].header === 'Approval needed' &&
    withApproval.pending[0].question.includes('夜间构建'),
  JSON.stringify(withApproval.pending[0] ?? {}).slice(0, 110),
);
check(
  '通知端点：审批监听不抢答（把 next() 的结果原样交回瀑布）',
  typeof approvalFlow?.then === 'function' && approvalNextCalls === 1,
  `next 调用 ${approvalNextCalls} 次`,
);
releaseApproval(true);
await approvalFlow;
await sleep(30);
const afterApproval = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body);
check('通知端点：批准之后待答清空', afterApproval.pending.length === 0);

// 窗口可见性：本机页面 POST 上来，端点里就能看到（这也是「电脑只有托盘」的判据）
const presenceServer = http.createServer((req, res) => presenceHandler(req, res));
await new Promise((r) => presenceServer.listen(0, '127.0.0.1', r));
const presencePort = presenceServer.address().port;
const postPresence = (body, headers = { 'content-type': 'application/json' }) =>
  call(presencePort, { method: 'POST', path: '/__remote_access__/presence', headers, body });
check('窗口可见性：收下页面回报（204）', (await postPresence('{"visible":false}')).status === 204);
const hidden = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body);
check(
  '窗口可见性：窗口不可见 → 端点报 visible=false 且 known=true（手机该响）',
  hidden.desktop.known === true && hidden.desktop.visible === false,
  JSON.stringify(hidden.desktop),
);
check('窗口可见性：窗口可见 → 端点报 visible=true（手机不该响）', await (async () => {
  await postPresence('{"visible":true}');
  const view = JSON.parse((await call(notifyPort, { path: notifyPath(`?token=${notifyToken}`) })).body);
  return view.desktop.visible === true;
})());
check('窗口可见性：要 JSON 类型（挡住跨站表单 POST）', (await postPresence('{"visible":true}', { 'content-type': 'text/plain' })).status === 415);
check('窗口可见性：GET 不收', (await call(presencePort, { path: '/__remote_access__/presence' })).status === 405);
check('窗口可见性：body 不是 JSON → 400', (await postPresence('visible=true')).status === 400);
check('窗口可见性：字段类型不对 → 400', (await postPresence('{"visible":"yes"}')).status === 400);

// 关掉开关：外壳仍能轮询，但会看到 enabled=false（它据此完全不打扰用户）
// 先停掉上一个实例：两个实例写同一份状态文件时，晚到的写会把新的那份盖掉。
dispose16();
const dispose17 = apply(notifyCtx, {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: notifyFile,
  logLevel: 'debug',
  notifyOnChoice: false,
  notifyOnlyWhenWindowHidden: false,
});
await sleep(400);
const offStatus = readUrl(notifyFile);
const offPort = offStatus.url ? Number(new URL(offStatus.url).port) : 0;
const offToken = offStatus.url ? new URL(offStatus.url).searchParams.get('token') : '';
const offJson = JSON.parse((await call(offPort, { path: `/__remote_access__/notify?token=${offToken}` })).body);
check(
  '通知开关：关掉后端点如实回答 enabled=false / onlyWhenWindowHidden=false',
  offJson.enabled === false && offJson.onlyWhenWindowHidden === false,
  JSON.stringify(offJson).slice(0, 90),
);
dispose17();
dispose16();
presenceServer.close();

// ---------------------------------------------------------------- 一轮结束的通知（正常 / 异常）
//
// 事件来自 DSH 自己，不是猜的：`agent/status` 的 running→idle 就是「这一轮跑完了」，
// `agent/error` 带着错误对象。这里用假 agent 手动喂（`id === session.id` 才算主 agent），钉住：
//   正常结束会记一条、异常结束带分类、子 agent 不打扰、idle 有防抖、结束会推 rev（长轮询立刻回）。
const finishFile = path.join(os.tmpdir(), `ra-finish-${Date.now()}.txt`);
let finishStatusListener = null;
let finishErrorListener = null;
const finishCtx = makeCtx({
  on: (event, listener) => {
    if (event === 'agent/status') finishStatusListener = listener;
    if (event === 'agent/error') finishErrorListener = listener;
  },
});
const disposeFinish = apply(finishCtx, {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: finishFile,
  logLevel: 'debug',
});
await sleep(400);
const finishUrl = readUrl(finishFile).url;
const finishPort = Number(new URL(finishUrl).port);
const finishToken = new URL(finishUrl).searchParams.get('token');
const readFinish = async () =>
  JSON.parse((await call(finishPort, { path: `/__remote_access__/notify?token=${finishToken}` })).body);

const mainAgent = { id: 'sess-1', session: { id: 'sess-1' } };
const subAgent = { id: 'sub-9', session: { id: 'sess-1' } };
check(
  '一轮结束：装上了 agent/status 与 agent/error 两个监听',
  typeof finishStatusListener === 'function' && typeof finishErrorListener === 'function',
);
// 子 agent（子任务）跑完不该打扰用户：它有自己的 id，不等于 session.id
finishStatusListener?.({ agent: subAgent, status: 'running' });
finishStatusListener?.({ agent: subAgent, status: 'idle' });
await sleep(2300);
check(
  '一轮结束：子 agent 跑完不通知（只有主 agent 才算「这一轮」）',
  (await readFinish()).finish === null,
  JSON.stringify((await readFinish()).finish),
);
// 正常一轮：running → idle；idle 不立刻落地（2 秒防抖，因为 running→maintenance 也会映射成 idle）
finishStatusListener?.({ agent: mainAgent, status: 'running' });
await sleep(50);
finishStatusListener?.({ agent: mainAgent, status: 'idle' });
check(
  '一轮结束：idle 有 2 秒防抖（不把中间态的 maintenance 当成「跑完了」）',
  (await readFinish()).finish === null,
  JSON.stringify((await readFinish()).finish),
);
await sleep(2300);
const afterDone = await readFinish();
check(
  '一轮结束：正常跑完 → 记一条 ok=true（外壳据此弹「跑完了」）',
  afterDone.finish && afterDone.finish.ok === true && afterDone.finish.id === 1 && afterDone.finish.ms >= 2000,
  JSON.stringify(afterDone.finish),
);
// 长轮询：结束也要推 rev，否则外壳要等下一轮才看到 —— 那就不是通知了
const finishPoll = call(finishPort, {
  path: `/__remote_access__/notify?token=${finishToken}&rev=${afterDone.rev}&wait=5`,
});
await sleep(150);
finishStatusListener?.({ agent: mainAgent, status: 'running' });
await sleep(50);
finishErrorListener?.({
  agent: mainAgent,
  turn: 1,
  step: 2,
  error: Object.assign(new Error('insufficient balance'), { code: 'ACCOUNT_QUOTA' }),
});
finishStatusListener?.({ agent: mainAgent, status: 'idle' });
await sleep(2300);
const finishPolled = JSON.parse((await finishPoll).body);
check(
  '一轮结束：结束会推 rev（长轮询立刻回）',
  finishPolled.finish && finishPolled.finish.id === 2,
  JSON.stringify(finishPolled.finish),
);
check(
  '一轮结束：余额/额度不足翻成一句人话（不是把英文栈甩给用户）',
  finishPolled.finish.ok === false && finishPolled.finish.reason.includes('balance') && finishPolled.finish.message.length > 0,
  JSON.stringify(finishPolled.finish),
);

const finishStatusLine = (readUrl(finishFile).text.match(/^Round finished: .*$/m) ?? ['(没有这一行)'])[0];
check(
  '一轮结束：状态文件里写明最近一次的结论（异常 + 分类）',
  finishStatusLine.includes('ended with an error') && finishStatusLine.includes('balance'),
  finishStatusLine,
);

// 「一条消息弹两次」的第一个来源：idle 会重复出现（中间态 maintenance、以及紧接着又跑一轮）。
// 规矩是「一次 running 只兑现一次结束」—— 没有 running 过的 idle 一律忽略。
const idBeforeExtraIdle = finishPolled.finish.id;
finishStatusListener?.({ agent: mainAgent, status: 'idle' });
finishStatusListener?.({ agent: mainAgent, status: 'idle' });
await sleep(2400);
const afterExtraIdle = await readFinish();
check(
  '一轮结束：没有 running 过的 idle 不报（中间态不会弹出第二条）',
  afterExtraIdle.finish.id === idBeforeExtraIdle,
  `id ${idBeforeExtraIdle} → ${afterExtraIdle.finish.id}`,
);
// 一次完整的一轮：running → idle →（多余的 idle）只兑现一条
finishStatusListener?.({ agent: mainAgent, status: 'running' });
finishStatusListener?.({ agent: mainAgent, status: 'idle' });
await sleep(2300);
const afterOneCycle = (await readFinish()).finish;
finishStatusListener?.({ agent: mainAgent, status: 'idle' });
await sleep(2300);
const afterSecondIdle = (await readFinish()).finish;
check(
  '一轮结束：一次 running 只兑现一次结束（running → idle → idle 只多一条）',
  afterOneCycle.id === idBeforeExtraIdle + 1 && afterSecondIdle.id === afterOneCycle.id,
  `id ${idBeforeExtraIdle} → ${afterOneCycle.id} → ${afterSecondIdle.id}`,
);
const finishBoot = (await readFinish()).boot;
check(
  '一轮结束：载荷带宿主实例标记 boot（外壳用它 + id 去重，跨 DSH 重启不会误判成新的一条）',
  typeof finishBoot === 'string' && finishBoot.length >= 4,
  JSON.stringify(finishBoot),
);
check(
  '错误分类：模型输出格式错 / 网络 / 限流 / 凭据 / 上下文 / 服务端 各归各类',
  describeAgentError({ code: 'MALFORMED_RESPONSE', message: 'bad json' }).reason.includes('format') &&
    describeAgentError({ code: 'ECONNREFUSED' }).reason.includes('Network') &&
    describeAgentError({ code: 'RATE_LIMIT' }).reason.includes('Rate limited') &&
    describeAgentError({ code: 'INVALID_CREDENTIAL' }).reason.includes('Credentials') &&
    describeAgentError({ code: 'CONTEXT_WINDOW_EXCEEDED' }).reason.includes('Context') &&
    describeAgentError({ code: 'SERVER', message: 'HTTP 503' }).reason.includes('server'),
  [
    describeAgentError({ code: 'MALFORMED_RESPONSE' }).reason,
    describeAgentError({ code: 'ECONNREFUSED' }).reason,
    describeAgentError({ code: 'RATE_LIMIT' }).reason,
    describeAgentError({ code: 'INVALID_CREDENTIAL' }).reason,
    describeAgentError({ code: 'CONTEXT_WINDOW_EXCEEDED' }).reason,
    describeAgentError({ code: 'SERVER' }).reason,
  ].join(' | '),
);
check(
  '错误分类：认不出来的错误老实说「出错」并带上原文（不编造分类）',
  describeAgentError(new Error('something weird happened')).reason === 'Error' &&
    describeAgentError(new Error('something weird happened')).detail.includes('something weird'),
  JSON.stringify(describeAgentError(new Error('something weird happened'))),
);
// 关掉这个开关 → 端点如实回答（外壳据此不弹；原有的「提问」不受影响）
const disposeFinishOff = apply(finishCtx, {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  urlFile: finishFile,
  notifyOnFinish: false,
});
await sleep(400);
const offFinishUrl = readUrl(finishFile).url;
const offFinish = JSON.parse(
  (await call(Number(new URL(offFinishUrl).port), {
    path: `/__remote_access__/notify?token=${new URL(offFinishUrl).searchParams.get('token')}`,
  })).body,
);
check(
  '一轮结束：开关关掉时端点如实回答 enabledFinish=false（enabled 仍是 true）',
  offFinish.enabledFinish === false && offFinish.enabled === true,
  JSON.stringify({ enabled: offFinish.enabled, enabledFinish: offFinish.enabledFinish }),
);
disposeFinishOff();
disposeFinish();
try { fs.rmSync(finishFile, { force: true }); } catch { /* 忽略 */ }

authUpstream.close();

// ---------------------------------------------------------------- 手机端缓存（1.3.8）
//
// 这一节的判据都是「通用 HTTP 事实」：方法与状态码、上游给没给缓存头 / 校验器、响应类型白名单。
// 这里刻意**不提任何插件名**：壁纸只是「上游什么都不发的静态大文件」的一个例子。
//
// 假上游按上游真实行为分三类：
//   · 内容寻址（rev= / 哈希文件名）—— 上游发 immutable，或干脆什么都不发；
//   · 上游自己给了校验器（ETag/Last-Modified）—— 我们只补新鲜期，不改它的校验器；
//   · 什么都不给的大静态文件 —— 我们补新鲜期 + 自铸弱校验器，并用首/尾片段核对。
const cacheFile = path.join(os.tmpdir(), `ra-cache-${Date.now()}.txt`);
/** 壁纸那类大文件的内容；`version` 一变就换内容，用来验「换了图但字节数一模一样」 */
let bigVersion = 'A';
const bigBody = (fill) => Buffer.alloc(300 * 1024, fill);
let cacheUpstreamHits = 0;

const serveRange = (req, res, body, contentType, extraHeaders = {}) => {
  const range = req.headers.range;
  const headers = { 'content-type': contentType, 'accept-ranges': 'bytes', ...extraHeaders };
  if (!range) {
    res.writeHead(200, { ...headers, 'content-length': String(body.length) });
    res.end(body);
    return;
  }
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  let start = m && m[1] ? Number(m[1]) : 0;
  let end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
  if (m && !m[1] && m[2]) {
    start = Math.max(0, body.length - Number(m[2]));
    end = body.length - 1;
  }
  res.writeHead(206, {
    ...headers,
    'content-range': `bytes ${start}-${end}/${body.length}`,
    'content-length': String(end - start + 1),
  });
  res.end(body.subarray(start, end + 1));
};

const cacheUpstream = http.createServer((req, res) => {
  cacheUpstreamHits += 1;
  const path0 = String(req.url).split('?')[0];
  if (path0 === '/assets/index-5SrrfWpU.js') {
    // Vite 哈希产物：上游一个缓存头都不发（实测如此）
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end('console.log(1)');
    return;
  }
  if (path0.startsWith('/plugins/')) {
    // DSH 自己给聚合包发的就是 immutable —— 我们不许改它、也不许再加一个头
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' });
    res.end('plugin-bundle');
    return;
  }
  if (path0 === '/wallpaper/big.jpg') {
    serveRange(req, res, bigBody(bigVersion), 'image/jpeg');
    return;
  }
  if (path0 === '/wallpaper/small.png') {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.alloc(3 * 1024, 7));
    return;
  }
  if (path0 === '/wallpaper/validated.jpg') {
    res.writeHead(200, { 'content-type': 'image/jpeg', etag: '"upstream-1"', 'last-modified': 'Wed, 01 Oct 2026 00:00:00 GMT' });
    res.end(Buffer.alloc(1024, 3));
    return;
  }
  if (path0 === '/wallpaper/never.jpg') {
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
    res.end(Buffer.alloc(1024, 4));
    return;
  }
  if (path0 === '/wallpaper/never-big.jpg') {
    // 壁纸那类「实时抓帧」的真实样子：几 MB、上游明确 no-store —— 每次进页面都要重传
    const body = Buffer.alloc(200 * 1024, 9);
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': String(body.length) });
    res.end(body);
    return;
  }
  if (path0 === '/api/state') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end('{"state":"live"}');
    return;
  }
  if (path0 === '/api/tiny.bin') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.alloc(1024, 5));
    return;
  }
  if (path0 === '/data/big.bin') {
    // 真实的大二进制（.pkg / .tex 这类）都会带 Content-Length —— 我们靠它判断值不值得缓存
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(100 * 1024) });
    res.end(Buffer.alloc(100 * 1024, 6));
    return;
  }
  if (path0 === '/wallpaper/frame-chunked.png') {
    // 与真实抓帧逐字一致：createReadStream 直接 pipe（**分块传输、没有 content-length**）+ no-store
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
    res.end(Buffer.alloc(300 * 1024, 11));
    return;
  }
  if (path0 === '/wallpaper/tiny-live.gif') {
    // 每秒钟来一次的实时小端点（没有长度、no-store）：不能被 override 顺手缓存
    res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' });
    res.end(Buffer.alloc(120, 12));
    return;
  }
  if (path0 === '/audio/track.mp3') {
    // 媒体元素的分段取：客户端发 Range: bytes=0-，上游回覆盖整份的 206（浏览器永远不缓存它）
    const body = Buffer.alloc(120 * 1024, 13);
    if (req.headers.range) {
      res.writeHead(206, {
        'content-type': 'audio/mpeg',
        'accept-ranges': 'bytes',
        'content-range': `bytes 0-${body.length - 1}/${body.length}`,
        'content-length': String(body.length),
      });
      res.end(body);
      return;
    }
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-length': String(body.length) });
    res.end(body);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('nope');
});
await new Promise((r) => cacheUpstream.listen(0, '127.0.0.1', r));
const cacheUpPort = cacheUpstream.address().port;

const disposeCache = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${cacheUpPort}`,
  urlFile: cacheFile,
  logLevel: 'debug',
});
await sleep(400);
const cacheStatus = readUrl(cacheFile);
const cachePort = cacheStatus.url ? Number(new URL(cacheStatus.url).port) : 0;
const cacheToken = cacheStatus.url ? new URL(cacheStatus.url).searchParams.get('token') : '';

/** 只关心「头 + 正文长度」的请求 */
const callRaw = (p, headers = {}) =>
  new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: cachePort, method: 'GET', path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.from('ERR ' + e.message) }));
    req.end();
  });

// 内容寻址：URL 里的哈希就是内容身份 → 一年不用再问（这是原来只认 /plugins//assets/ 前缀的通用化）
const viteAsset = await callRaw('/assets/index-5SrrfWpU.js?token=' + cacheToken);
check(
  '缓存：哈希文件名的静态产物 → immutable（上游本来什么都不发）',
  String(viteAsset.headers['cache-control'] ?? '').includes('immutable'),
  String(viteAsset.headers['cache-control'] ?? '(无)'),
);
check(
  '缓存：普通文件名不算内容哈希（client.js 这种不许被钉一年）',
  contentRevOf('/plugins/dsh-plugin-remote-access/client.js') === '' &&
    contentRevOf('/assets/vendor-BNsW4eBh.css') === 'name:BNsW4eBh' &&
    contentRevOf('/plugins/??a/client.js,b/client.js&rev=3c6a5cf08bfc') === 'rev:3c6a5cf08bfc',
);

// 上游已有自己的口径 → 一个字都不改（这是「尊重上游」那条纪律）
const pluginBundle = await callRaw('/plugins/whatever/client.js?rev=deadbeef01&token=' + cacheToken);
check(
  '缓存：上游已发 immutable 的聚合包 → 原样透传，不加第二个头',
  pluginBundle.headers['cache-control'] === 'public, max-age=31536000, immutable',
  String(pluginBundle.headers['cache-control'] ?? '(无)'),
);

// 无校验器的大静态文件：补新鲜期 + 自铸弱校验器（壁纸就是这一类）
const big1 = await callRaw('/wallpaper/big.jpg?token=' + cacheToken);
const bigEtag = String(big1.headers.etag ?? '');
check(
  '缓存：上游什么都不给的大图 → 补新鲜期（private + max-age + SWR）',
  String(big1.headers['cache-control'] ?? '').includes('max-age=600') &&
    String(big1.headers['cache-control'] ?? '').includes('stale-while-revalidate') &&
    String(big1.headers['cache-control'] ?? '').startsWith('private'),
  String(big1.headers['cache-control'] ?? '(无)'),
);
check(
  '缓存：同时铸一个弱校验器（我们自己发的，带 dshra- 前缀）',
  /^W\/"dshra-\d+-\w+-\w+(-\w+)?"$/.test(bigEtag),
  bigEtag,
);
check('缓存：正文照常发给手机（没被缓存层吃掉）', big1.body.length === 300 * 1024, `${big1.body.length} 字节`);

// 手机拿着这个校验器回来 → 只读几 KB 片段就能回 304（零字节）
const hitsBefore = cacheUpstreamHits;
const bigAgain = await callRaw(`/wallpaper/big.jpg?token=${cacheToken}`, { 'if-none-match': bigEtag });
check(
  '缓存：条件请求命中 → 304 且零字节（这就是「不再重传」的关键一步）',
  bigAgain.status === 304 && bigAgain.body.length === 0,
  `HTTP ${bigAgain.status} / ${bigAgain.body.length} 字节`,
);
check(
  '缓存：判定只用「头部 + 首/尾片段」的探针（读的是 206 片段，不是整份）',
  cacheUpstreamHits - hitsBefore <= 3,
  `上游被打了 ${cacheUpstreamHits - hitsBefore} 次`,
);

// 换了壁纸、但字节数一模一样 → 首/尾片段指纹必须发现它变了（弱长度校验会漏掉这一种）
bigVersion = 'B';
const bigChanged = await callRaw(`/wallpaper/big.jpg?token=${cacheToken}`, { 'if-none-match': bigEtag });
check(
  '缓存：换了图但长度一模一样 → 不会误判成 304（首/尾片段指纹）',
  bigChanged.status === 200 && String(bigChanged.headers.etag ?? '') !== bigEtag,
  `HTTP ${bigChanged.status} / ${bigChanged.headers.etag}`,
);

// 小资源：缓冲整份算精确校验器（不发探针）
const small1 = await callRaw('/wallpaper/small.png?token=' + cacheToken);
const smallEtag = String(small1.headers.etag ?? '');
const small2 = await callRaw(`/wallpaper/small.png?token=${cacheToken}`, { 'if-none-match': smallEtag });
check(
  '缓存：小图片缓冲整份算精确校验器，条件请求同样回 304',
  small1.body.length === 3 * 1024 && small2.status === 304 && small2.body.length === 0,
  `HTTP ${small2.status} / ${small2.body.length} 字节`,
);

// 上游自己有校验器 → 只补新鲜期，校验器仍然是上游那一份（条件请求继续由上游回答）
const validated = await callRaw('/wallpaper/validated.jpg?token=' + cacheToken);
check(
  '缓存：上游已有 ETag/Last-Modified → 只补新鲜期，校验器原样保留',
  validated.headers.etag === '"upstream-1"' &&
    String(validated.headers['cache-control'] ?? '').includes('max-age=600'),
  `${validated.headers.etag} / ${validated.headers['cache-control']}`,
);

// 上游说 no-store → 尊重它（壁纸插件对「随时可能变」的那些端点是这么写的）
const never = await callRaw('/wallpaper/never.jpg?token=' + cacheToken);
check(
  '缓存：上游 no-store 的资源一个字都不改',
  never.headers['cache-control'] === 'no-store' && never.headers.etag === undefined,
  String(never.headers['cache-control'] ?? '(无)'),
);

// 默认关的那个开关：连 no-store 的大媒体也缓存（壁纸抓帧就是这个场景，一次几 MB）
const neverBig = await callRaw('/wallpaper/never-big.jpg?token=' + cacheToken);
const neverBigJson = JSON.parse((await call(cachePort, { path: `/__remote_access__/cache?token=${cacheToken}` })).body);
check(
  '缓存：默认不碰 no-store（哪怕它是 200 KB 的大图）',
  neverBig.headers['cache-control'] === 'no-store' && neverBig.headers.etag === undefined,
  `${neverBig.headers['cache-control']} / etag=${neverBig.headers.etag ?? '(无)'}`,
);
check(
  '流量账：大且没带缓存口径的那一行会写明原因（排查时唯一能直接读懂的一列）',
  (neverBigJson.traffic.top.find((row) => row.key === 'GET /wallpaper/never-big.jpg')?.reason ?? '').includes('no-store'),
  JSON.stringify(neverBigJson.traffic.top.find((row) => row.key === 'GET /wallpaper/never-big.jpg') ?? null),
);
check(
  '缓存原因：Range / no-store / JSON 各说各的原因（不是一句含糊的「没缓存」）',
  cacheSkipReason({ url: '/a.jpg', status: 200, method: 'GET', headers: { 'content-type': 'image/jpeg' }, cfg: {}, range: 'bytes=0-' }).includes('Range') &&
    cacheSkipReason({ url: '/a.jpg', status: 200, method: 'GET', headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }, cfg: {} }).includes('no-store') &&
    cacheSkipReason({ url: '/api/x', status: 200, method: 'GET', headers: { 'content-type': 'application/json' }, cfg: {} }).includes('JSON') &&
    cacheSkipReason({ url: '/x', status: 200, method: 'POST', headers: {}, cfg: {} }).includes('POST'),
);

// 打开开关后：同一个 no-store 大图会被补上新鲜期 + 弱校验器，条件请求也能 304
const disposeCacheForce = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${cacheUpPort}`,
  urlFile: cacheFile,
  cacheOverrideNoStore: true,
});
await sleep(400);
const forcePort = Number(new URL(readUrl(cacheFile).url).port);
const forceToken = new URL(readUrl(cacheFile).url).searchParams.get('token');
const forceRaw = (p, headers = {}) =>
  new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: forcePort, method: 'GET', path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.from('ERR ' + e.message) }));
    req.end();
  });
const forced = await forceRaw('/wallpaper/never-big.jpg?token=' + forceToken);
const forcedEtag = String(forced.headers.etag ?? '');
check(
  '缓存：开了「no-store 的大媒体也缓存」后，大图带上新鲜期与弱校验器',
  String(forced.headers['cache-control'] ?? '').includes('max-age=600') &&
    /^W\/"dshra-/.test(forcedEtag) &&
    forced.body.length === 200 * 1024,
  `${forced.headers['cache-control']} / ${forcedEtag}`,
);
const forcedAgain = await forceRaw(`/wallpaper/never-big.jpg?token=${forceToken}`, { 'if-none-match': forcedEtag });
check(
  '缓存：这类资源同样能靠片段指纹回 304（不用把整份再传一遍）',
  forcedAgain.status === 304 && forcedAgain.body.length === 0,
  `HTTP ${forcedAgain.status} / ${forcedAgain.body.length} 字节`,
);

// 真实抓帧的形态：**分块传输、没有 content-length**（上一版就是卡在这里一次都没生效）
const forcedChunked = await forceRaw('/wallpaper/frame-chunked.png?token=' + forceToken);
const forcedChunkedEtag = String(forcedChunked.headers.etag ?? '');
check(
  '缓存：没有 content-length 的分块抓帧也能缓存（按探针首段判大小，不靠长度头）',
  String(forcedChunked.headers['cache-control'] ?? '').includes('max-age=600') &&
    /^W\/"dshra-/.test(forcedChunkedEtag) &&
    forcedChunked.body.length === 300 * 1024,
  `${forcedChunked.headers['cache-control']} / ${forcedChunkedEtag} / ${forcedChunked.body.length} 字节`,
);
const forcedChunkedAgain = await forceRaw(`/wallpaper/frame-chunked.png?token=${forceToken}`, { 'if-none-match': forcedChunkedEtag });
check(
  '缓存：分块抓帧的条件请求同样回 304',
  forcedChunkedAgain.status === 304 && forcedChunkedAgain.body.length === 0,
  `HTTP ${forcedChunkedAgain.status} / ${forcedChunkedAgain.body.length} 字节`,
);
// 每秒来一次的实时小端点：不能被 override 顺手缓存（那是在缓存一个「当前值」）
const tinyLive = await forceRaw('/wallpaper/tiny-live.gif?token=' + forceToken);
check(
  '缓存：override 不碰实时小响应（120 字节、没有长度）',
  tinyLive.headers['cache-control'] === 'no-store' && tinyLive.headers.etag === undefined,
  `${tinyLive.headers['cache-control']} / etag=${tinyLive.headers.etag ?? '(无)'}`,
);
const forceJson = JSON.parse((await call(forcePort, { path: `/__remote_access__/cache?token=${forceToken}` })).body);
check(
  '缓存：自检端点在开关打开时如实报 overrideNoStore / overrideRange / honorsNoStore',
  forceJson.policy.overrideNoStore === true &&
    forceJson.policy.overrideRange === false &&
    forceJson.policy.honorsNoStore === false &&
    forceJson.stats.override >= 1,
  JSON.stringify(forceJson.policy),
);
disposeCacheForce();

// ---------------------------------------------------------------- 整段 Range 当整份（cacheFullRange）
//
// 媒体元素取大文件时发 `Range: bytes=0-`，上游回覆盖整份的 206 —— 而浏览器**永远不缓存 206**，
// 于是每次进页面都重下整段（实测壁纸音轨 3.8 MB × 2）。这个开关把这一种改写成整份 200。
const halfRange = await callRaw(`/audio/track.mp3?token=${cacheToken}`, { range: 'bytes=0-' });
check(
  '缓存：默认不动带 Range 的请求（206 原样透传，一个字都不改）',
  halfRange.status === 206 && halfRange.headers['cache-control'] === undefined && halfRange.headers.etag === undefined,
  `HTTP ${halfRange.status} / cc=${halfRange.headers['cache-control'] ?? '(无)'}`,
);

const disposeFullRange = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${cacheUpPort}`,
  urlFile: cacheFile,
  cacheFullRange: true,
});
await sleep(400);
const fullPort = Number(new URL(readUrl(cacheFile).url).port);
const fullToken = new URL(readUrl(cacheFile).url).searchParams.get('token');
const fullRaw = (p, headers = {}) =>
  new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: fullPort, method: 'GET', path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.from('ERR ' + e.message) }));
    req.end();
  });
const wholeAudio = await fullRaw('/audio/track.mp3?token=' + fullToken, { range: 'bytes=0-' });
check(
  '缓存：开了「整段 Range 当整份」后，206 改写成可缓存的 200（字节一模一样）',
  wholeAudio.status === 200 &&
    wholeAudio.headers['content-range'] === undefined &&
    String(wholeAudio.headers['cache-control'] ?? '').includes('max-age=600') &&
    wholeAudio.headers.etag !== undefined &&
    wholeAudio.body.length === 120 * 1024,
  `HTTP ${wholeAudio.status} / cc=${wholeAudio.headers['cache-control']} / ${wholeAudio.body.length} 字节`,
);
const wholeAudioAgain = await fullRaw('/audio/track.mp3?token=' + fullToken, {
  range: 'bytes=0-',
  'if-none-match': String(wholeAudio.headers.etag),
});
check(
  '缓存：改写后的整份同样能 304（第二次进页面零字节）',
  wholeAudioAgain.status === 304 && wholeAudioAgain.body.length === 0,
  `HTTP ${wholeAudioAgain.status} / ${wholeAudioAgain.body.length} 字节`,
);
// 只取中间一段（比如拖动进度）绝不能被当成整份
const partial = await fullRaw('/audio/track.mp3?token=' + fullToken, { range: 'bytes=100-200' });
check(
  '缓存：不是「从 0 到结尾」的分段一律原样透传（拖动定位不受影响）',
  partial.status === 206,
  `HTTP ${partial.status}`,
);
disposeFullRange();

// 接口与未知二进制不碰：JSON 只有内容寻址才敢动；小的 octet-stream 多半是接口
const apiState = await callRaw('/api/state?token=' + cacheToken);
const tinyBin = await callRaw('/api/tiny.bin?token=' + cacheToken);
check(
  '缓存：JSON 接口与小块二进制不加任何缓存头（不做通用 HTTP 缓存）',
  apiState.headers['cache-control'] === undefined &&
    apiState.headers.etag === undefined &&
    tinyBin.headers['cache-control'] === undefined &&
    tinyBin.headers.etag === undefined,
);
// 大块二进制（.pkg / .tex 这类未知类型）才值得缓存
const bigBin = await callRaw('/data/big.bin?token=' + cacheToken);
check(
  '缓存：大块未知二进制（≥64 KB）照常补新鲜期 + 校验器',
  String(bigBin.headers['cache-control'] ?? '').includes('max-age=600') && bigBin.headers.etag !== undefined,
  `${bigBin.headers['cache-control']} / ${bigBin.headers.etag}`,
);

// Range 请求一律不碰：那是 <video> 在拖进度，206 不该被当成一份完整副本
const ranged = await callRaw(`/wallpaper/big.jpg?token=${cacheToken}`, { range: 'bytes=0-1023' });
check(
  '缓存：带 Range 的请求原样透传（不给 206 加任何缓存口径）',
  ranged.status === 206 &&
    ranged.headers['cache-control'] === undefined &&
    ranged.headers.etag === undefined &&
    ranged.body.length === 1024,
  `HTTP ${ranged.status} / cc=${ranged.headers['cache-control'] ?? '(无)'}`,
);

// 关掉开关 → 一律不插手（用户随时可以退回去）
const disposeCacheOff = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${cacheUpPort}`,
  urlFile: cacheFile,
  cacheEnabled: false,
});
await sleep(400);
const offCachePort = Number(new URL(readUrl(cacheFile).url).port);
const offCacheToken = new URL(readUrl(cacheFile).url).searchParams.get('token');
const offAsset = await new Promise((resolve) => {
  const req = http.request({ host: '127.0.0.1', port: offCachePort, method: 'GET', path: `/assets/index-5SrrfWpU.js?token=${offCacheToken}` }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
  });
  req.end();
});
check(
  '缓存：cacheEnabled=false 时一个头都不加（开关真的能退回去）',
  offAsset.headers['cache-control'] === undefined,
  String(offAsset.headers['cache-control'] ?? '(无)'),
);
disposeCacheOff();

// 自检端点：设置页「缓存」子菜单展开时读它
const cacheNoAuth = await call(cachePort, { path: '/__remote_access__/cache' });
const cacheJson = JSON.parse((await call(cachePort, { path: `/__remote_access__/cache?token=${cacheToken}` })).body);
check('缓存自检端点：没授权 401（不白给）', cacheNoAuth.status === 401, `HTTP ${cacheNoAuth.status}`);
check(
  '缓存自检端点：报出口径与计数（手机端设置页那行字就是它）',
  cacheJson.ok === true &&
    cacheJson.policy.ttlMinutes === 10 &&
    cacheJson.policy.storesOnHost === false &&
    cacheJson.policy.honorsNoStore === true &&
    cacheJson.stats.notModified >= 2 &&
    Array.isArray(cacheJson.recent),
  JSON.stringify(cacheJson.policy),
);
check(
  '缓存自检端点：只允许 GET',
  (await call(cachePort, { method: 'POST', path: `/__remote_access__/cache?token=${cacheToken}` })).status === 405,
);

// 流量账：排查「退出重进还是大流量」靠它 —— 组合包那类响应是 DSH 自己发的 immutable，
// 「我们加了什么头」的计数看不见它们，所以这里按 URL 记字节（谁在重传、重传了多少）。
check(
  '流量账：按 URL 记字节（大图那笔就是 300 KB 量级）',
  cacheJson.traffic.totalOut > 300 * 1024 &&
    cacheJson.traffic.top.some((row) => row.key === 'GET /wallpaper/big.jpg' && row.out >= 300 * 1024),
  JSON.stringify(cacheJson.traffic.top.slice(0, 3)),
);
check(
  '流量账：单独记 WebSocket 与「没有缓存口径」的字节（后者就是下次还会重传的量）',
  cacheJson.traffic.wsOut === 0 && typeof cacheJson.traffic.uncachedOut === 'number',
  `wsOut=${cacheJson.traffic.wsOut} uncachedOut=${cacheJson.traffic.uncachedOut}`,
);
const resetJson = JSON.parse(
  (await call(cachePort, { path: `/__remote_access__/cache?reset=1&token=${cacheToken}` })).body,
);
check(
  '流量账：?reset=1 清零（复现问题时先清一次，再看这一轮花了多少）',
  resetJson.traffic.totalOut === 0 && resetJson.traffic.top.length === 0 && resetJson.stats.notModified > 0,
  JSON.stringify(resetJson.traffic).slice(0, 140),
);
disposeCache();
cacheUpstream.close();
try { fs.rmSync(cacheFile, { force: true }); } catch { /* 忽略 */ }

// ---------------------------------------------------------------- 场景：DSH 0.2.1 的 HTTPS 上游
//
// 0.2.1 的 Web 可以自己开 HTTPS。这里用 openssl 现场签一张自签证书，起一个 HTTPS 假上游，
// 再让插件以 https:// 为上游跑一遍 HTTP 转发 + WebSocket 透传。没有 openssl 就明确 SKIP。
let httpsUpstream = null;
let httpsDispose = null;
let httpsDir = null;
try {
  httpsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-https-'));
  const keyFile = path.join(httpsDir, 'key.pem');
  const certFile = path.join(httpsDir, 'cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1'],
    { stdio: 'ignore' },
  );
  httpsUpstream = https.createServer(
    { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) },
    (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`secure host=${req.headers.host} origin=${req.headers.origin ?? '-'}`);
    },
  );
  httpsUpstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.write('hello-tls');
    socket.end();
  });
  await new Promise((r) => httpsUpstream.listen(0, '127.0.0.1', r));
  const httpsPort = httpsUpstream.address().port;
  const httpsStatus = path.join(os.tmpdir(), `ra-https-status-${Date.now()}.txt`);
  httpsDispose = apply(makeCtx(), {
    allowCidrs: ['127.0.0.0/8'],
    listen: ['127.0.0.1'],
    port: 0,
    upstream: `https://127.0.0.1:${httpsPort}`,
    urlFile: httpsStatus,
  });
  await new Promise((r) => setTimeout(r, 400));
  const httpsUrl = readUrl(httpsStatus);
  const httpsProxyPort = httpsUrl.url ? Number(new URL(httpsUrl.url).port) : 0;

  const secureBody = await new Promise((resolve) => {
    http
      .get({ host: '127.0.0.1', port: httpsProxyPort, path: '/', headers: { origin: 'http://127.0.0.1:9999' } }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(d));
      })
      .on('error', (e) => resolve('ERR ' + e.message));
  });
  check(
    '0.2.1：HTTPS 上游能正常转发（Host/Origin 按 https 改写）',
    secureBody.includes('secure host=127.0.0.1:') && secureBody.includes(`origin=https://127.0.0.1:${httpsPort}`),
    secureBody.slice(0, 120),
  );

  const secureWs = await new Promise((resolve) => {
    const sock = net.connect(httpsProxyPort, '127.0.0.1', () => {
      sock.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${httpsProxyPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    });
    let d = '';
    sock.on('data', (c) => {
      d += c.toString();
      if (d.includes('hello-tls')) {
        sock.destroy();
        resolve(d);
      }
    });
    sock.on('error', (e) => resolve('ERR ' + e.message));
    setTimeout(() => {
      sock.destroy();
      resolve(d || '(超时)');
    }, 2000);
  });
  check('0.2.1：HTTPS 上游的 WebSocket 也能透传', secureWs.includes('101') && secureWs.includes('hello-tls'), secureWs.split('\r\n')[0]);
  httpsDispose();
  httpsDispose = null;
  await new Promise((r) => httpsUpstream.close(r));
  httpsUpstream = null;
  fs.rmSync(httpsStatus, { force: true });
} catch (err) {
  check('0.2.1：HTTPS 上游测试（openssl 不可用则 SKIP）', true, `SKIP: ${String(err?.message ?? err).slice(0, 100)}`);
  try { httpsDispose?.(); } catch { /* 忽略 */ }
  try { httpsUpstream?.close(); } catch { /* 忽略 */ }
} finally {
  try {
    if (httpsDir) fs.rmSync(httpsDir, { recursive: true, force: true });
  } catch { /* 忽略 */ }
}

// ---- 场景 12：配置只认本用户 JSON（DSH profile 的 config 被完全忽略）----
const tailUp = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('tail-upstream'); });
await new Promise((r) => tailUp.listen(0, '127.0.0.1', r));
const tailUpPort = tailUp.address().port;
const onlyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-only-home-'));
process.env.DSH_HOME = onlyHome;
const onlyFile = path.join(onlyHome, 'remote-access-config.json');
const onlyStatus = path.join(onlyHome, 'status.txt');
writeLocalConfigFile(onlyFile, {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${tailUpPort}`,
  urlFile: onlyStatus,
  logLevel: 'silent',
});
const disposeOnly = indexModule.apply(makeCtx(), {
  port: 9999,
  allowCidrs: ['10.0.0.0/8'],
  accessCode: 'SHOULD-NOT-EXIST',
  logLevel: 'debug',
});
await sleep(400);
const onlyText = fs.readFileSync(onlyStatus, 'utf8');
check(
  '配置来源：DSH 传入的 config 被完全忽略（端口 / 网段 / 密码都不采用）',
  !onlyText.includes('9999') && !onlyText.includes('10.0.0.0/8') && !onlyText.includes('SHOULD-NOT-EXIST'),
  (onlyText.match(/"accessCode": "[^"]*"/) ?? [''])[0],
);
check(
  '配置来源：生效配置就是 JSON 里那份',
  /"port": 0/.test(onlyText) && /"allowCidrs": \[\s*"127\.0\.0\.0\/8"/.test(onlyText),
  (onlyText.match(/"port": \d+/) ?? [''])[0],
);
const onlyPort = Number(URL_PORT.exec(onlyText)?.[1] ?? 0);
check('配置来源：按 JSON 里的 allowCidrs 监听成功', onlyPort > 0, String(onlyPort));

// 远程（手机）页面的配置端点：走代理，先过访问门
const noAuthCfg = await call(onlyPort, { path: '/__remote_access__/config', headers: { accept: 'application/json' } });
check('配置端点（远程）：没票 401（能读到访问密码，不能白给）', noAuthCfg.status === 401, `HTTP ${noAuthCfg.status}`);
const remoteGet = await call(onlyPort, { path: '/__remote_access__/config?token=TESTTOKEN', headers: { accept: 'application/json' } });
let remoteGetJson = null;
try { remoteGetJson = JSON.parse(remoteGet.body); } catch { /* 非 JSON */ }
check(
  '配置端点（远程）：带票 GET 读到本用户配置',
  remoteGet.status === 200 && remoteGetJson?.ok === true && remoteGetJson?.path === onlyFile,
  `HTTP ${remoteGet.status}`,
);
const remoteRev = remoteGetJson?.revision;
const remotePost = await call(onlyPort, {
  method: 'POST',
  path: '/__remote_access__/config?token=TESTTOKEN',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ patch: { remoteTheme: 'light' }, revision: remoteRev }),
});
let remotePostJson = null;
try { remotePostJson = JSON.parse(remotePost.body); } catch { /* 非 JSON */ }
check(
  '配置端点（远程）：POST 写进同一个 JSON',
  remotePost.status === 200 && readLocalConfigFile(onlyFile).config?.remoteTheme === 'light',
  `HTTP ${remotePost.status}`,
);
disposeOnly();
await new Promise((r) => tailUp.close(r));

// ---- 场景 13：首次启动按默认值建文件；坏文件先备份再重建 ----
const seedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-seed-home-'));
process.env.DSH_HOME = seedHome;
const seedStatus = path.join(seedHome, 'status.txt');
const seedUp = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('seed-up'); });
await new Promise((r) => seedUp.listen(0, '127.0.0.1', r));
const seedUpPort = seedUp.address().port;
const disposeSeed = indexModule.apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${seedUpPort}`,
  urlFile: seedStatus,
  localConfigFile: 'off', // 这个键现在不存在，会被忽略
});
await sleep(300);
const seeded = readLocalConfigFile(path.join(seedHome, 'remote-access-config.json'));
check('首次启动：文件不存在 → 按代码默认值建一份', seeded.ok && seeded.config?.allowCidrs?.[0] === '100.64.0.0/10' && seeded.config?.port === 0, JSON.stringify(seeded.config?.allowCidrs));
disposeSeed();
await sleep(150);
// 默认值里没有 upstream/urlFile，监听会失败；上面那条只关心文件。
const badHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-bad-home-'));
process.env.DSH_HOME = badHome;
fs.writeFileSync(path.join(badHome, 'remote-access-config.json'), '{ 这不是 JSON');
const disposeBad2 = indexModule.apply(makeCtx());
await sleep(200);
const badRebuilt = readLocalConfigFile(path.join(badHome, 'remote-access-config.json'));
const badBackups = fs.readdirSync(badHome).filter((n) => n.startsWith('remote-access-config.json.bad-'));
check('坏文件：先备份、再按默认值重建', badRebuilt.ok && badBackups.length === 1, `${badBackups.length} 个备份`);
disposeBad2();
await new Promise((r) => seedUp.close(r));

// ---- 场景 14：回环链接透传（手机上点 http://127.0.0.1:<port>/…）----
//
// 手机打开 127.0.0.1 指的是手机自己，所以宿主必须替它去连本机那个端口。要点：
//   · 只有打开开关才存在这条路径；
//   · 拿到的网址带一次性令牌，首次请求换成 cookie 再 302 到原路径；
//   · 令牌绑定一个端口，换个端口就用不了；
//   · 目标看到的 Host 是 127.0.0.1:<自己的端口>（开发服务器按 Host 拒绝外来请求）。
const loopTarget = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<h1>local service</h1><p>${req.method} ${req.url}</p><p>host=${req.headers.host}</p><p>cookie=${req.headers.cookie ?? ''}</p>`);
});
// 开发服务器的 HMR 走 WebSocket：镜像必须把升级握手也转过去
loopTarget.on('upgrade', (req, socket) => {
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  socket.write('hello-from-target');
});
await new Promise((r) => loopTarget.listen(0, '127.0.0.1', r));
const loopTargetPort = loopTarget.address().port;
const loopTarget2 = http.createServer((req, res) => { res.writeHead(200).end('second'); });
await new Promise((r) => loopTarget2.listen(0, '127.0.0.1', r));
const loopTarget2Port = loopTarget2.address().port;

const loopFile = path.join(os.tmpdir(), `ra-loop-${Date.now()}.txt`);
const loopUp = http.createServer((req, res) => { res.writeHead(200).end('ui'); });
await new Promise((r) => loopUp.listen(0, '127.0.0.1', r));
const loopUpPort = loopUp.address().port;
const disposeLoop = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${loopUpPort}`,
  urlFile: loopFile,
  accessCode: '864209',
  loopbackLinks: true,
});
await sleep(400);
const loopText = fs.readFileSync(loopFile, 'utf8');
const loopPort = Number(URL_PORT.exec(loopText)?.[1] ?? 0);
check('回环透传：状态文件写明开关状态', /Loopback links: on/.test(loopText), (loopText.match(/Loopback links: [^\n]*/) ?? ['(无)'])[0].slice(0, 80));

const loopUnlock = await unlockO(loopPort, 'code=864209');
const loopCookie = String(loopUnlock.headers['set-cookie'] ?? '').split(';')[0];
check('回环透传：先解锁拿 cookie', loopUnlock.status === 303 && loopCookie.startsWith('dsh-ra-ok='), `HTTP ${loopUnlock.status}`);

const mint = (opts) => call(loopPort, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { cookie: loopCookie, 'content-type': 'application/json' },
  body: JSON.stringify(opts),
});
const mintNoAuth = await call(loopPort, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ port: loopTargetPort, path: '/' }),
});
check('回环透传：没有凭据 → 401', mintNoAuth.status === 401, `HTTP ${mintNoAuth.status}`);

const minted = await mint({ port: loopTargetPort, path: '/hello?x=1' });
let mintedJson = {};
try { mintedJson = JSON.parse(minted.body); } catch { /* 下面断言会失败 */ }
check('回环透传：拿到镜像网址', minted.status === 200 && mintedJson.ok === true && String(mintedJson.url).includes('/__ra_loop_open__'), `HTTP ${minted.status} ${minted.body.slice(0, 120)}`);
const mirrorUrl = String(mintedJson.url ?? '');
const mirror = (() => { try { return new URL(mirrorUrl); } catch { return null; } })();
check('回环透传：镜像网址是可解析的 http 地址', mirror !== null && mirror.protocol === 'http:' && Number(mirror.port) > 0, mirrorUrl);

const handshake = mirror ? await call(Number(mirror.port), { path: mirror.pathname + mirror.search }) : { status: 0, headers: {} };
const loopAuthority = String(handshake.headers['set-cookie'] ?? '').split(';')[0];
check('回环透传：首次访问 → 302 到原路径', handshake.status === 302 && handshake.headers.location === '/hello?x=1', `HTTP ${handshake.status} location=${handshake.headers.location}`);
check('回环透传：换到绑定端口的那张 cookie', loopAuthority.startsWith('dsh-ra-loop='), loopAuthority.slice(0, 24));

const forwarded = mirror ? await call(Number(mirror.port), {
  path: '/hello?x=1',
  headers: { cookie: `dsh-ra-ok=v2.dead.beef.cafe; dsh-auth-fake=1; keep=yes; ${loopAuthority}` },
}) : { status: 0, body: '' };
check('回环透传：带 cookie 时真的取到本机服务', forwarded.status === 200 && forwarded.body.includes('local service'), `HTTP ${forwarded.status}`);
check('回环透传：目标看到的 Host 是它自己的回环地址', forwarded.body.includes(`host=127.0.0.1:${loopTargetPort}`), (forwarded.body.match(/host=[^\n<]*/) ?? ['(无)'])[0]);
check('回环透传：我们自己的 cookie 不会转给目标', !forwarded.body.includes('dsh-ra-loop='), (forwarded.body.match(/cookie=[^\n<]*/) ?? ['(无)'])[0]);
// Cookie 按主机共享，不按端口：浏览器会把远程入口的凭据一起送到镜像 origin。
check(
  '回环透传：解锁 cookie 与 DSH 会话 cookie 都不转给目标',
  !forwarded.body.includes('dsh-ra-ok=') && !forwarded.body.includes('dsh-auth-'),
  (forwarded.body.match(/cookie=[^\n<]*/) ?? ['(无)'])[0],
);
check('回环透传：目标自己的 cookie 照常转发', forwarded.body.includes('keep=yes'), (forwarded.body.match(/cookie=[^\n<]*/) ?? ['(无)'])[0]);

const noCookie = mirror ? await call(Number(mirror.port), { path: '/hello?x=1' }) : { status: 0, body: '' };
check('回环透传：镜像不是无门槛的（没 cookie → 401）', noCookie.status === 401, `HTTP ${noCookie.status}`);

// WebSocket（开发服务器的 HMR）：升级握手必须原样过去，Connection/Upgrade 不能被当跳头删掉
// 这里用裸 socket 发握手：要验的正是线上的字节，而不是 Node 客户端自己的 upgrade 判定。
const wsResult = mirror ? await new Promise((resolve) => {
  let finished = false;
  const done = (value) => {
    if (finished) return;
    finished = true;
    try { socket.destroy(); } catch { /* 忽略 */ }
    resolve(value);
  };
  const socket = net.connect(Number(mirror.port), '127.0.0.1', () => {
    socket.write(
      `GET /hmr HTTP/1.1\r\nHost: 127.0.0.1:${mirror.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      `Cookie: ${loopAuthority}\r\n\r\n`,
    );
  });
  let data = '';
  socket.on('data', (chunk) => {
    data += chunk;
    if (data.includes('hello-from-target')) done({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0), body: data });
  });
  socket.on('error', (err) => done({ status: 0, body: err.message }));
  setTimeout(() => done({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0), body: data || 'timeout' }), 3000);
}) : { status: 0, body: '' };
check('回环透传：WebSocket 升级也透传（HMR 不会断）', wsResult.status === 101 && wsResult.body.includes('hello-from-target'), `HTTP ${wsResult.status} ${String(wsResult.body).slice(0, 40)}`);
await sleep(200); // 让镜像把下游关闭传导到目标那一侧，再收服务器

// 令牌绑定对端地址：换一个地址就不认（链接泄露到别的设备也用不了）
const tampered = (() => {
  const parts = String(loopAuthority).replace(/^dsh-ra-loop=/, '').split('.');
  parts[7] = Buffer.from('10.9.9.9').toString('hex');
  return parts.join('.');
})();
const wrongPeer = mirror ? await call(Number(mirror.port), { path: `${mirror.pathname}?t=${encodeURIComponent(tampered)}&p=%2F` }) : { status: 0 };
check('回环透传：令牌绑定对端地址（换个地址 403）', wrongPeer.status === 403, `HTTP ${wrongPeer.status}`);

// 反斜杠不能让 302 变成跨站
const backslash = await mint({ port: loopTargetPort, path: '/\\evil.example/x' });
check('回环透传：带反斜杠的路径被拒（防 302 跨站）', backslash.status === 400, `HTTP ${backslash.status}`);

// 令牌绑定端口：换一个镜像端口就该被拒
const minted2 = await mint({ port: loopTarget2Port, path: '/' });
let mintedJson2 = {};
try { mintedJson2 = JSON.parse(minted2.body); } catch { /* 忽略 */ }
const mirror2 = (() => { try { return new URL(String(mintedJson2.url ?? '')); } catch { return null; } })();
const crossToken = mirror2 ? await call(Number(mirror2.port), { path: String(mirror.search ?? '') ? mirror.pathname + mirror.search : '/' }) : { status: 0 };
check('回环透传：一个端口的令牌不能开另一个端口', mirror2 !== null && crossToken.status === 403, `HTTP ${crossToken.status}`);

// 指向 DSH 自己：不必镜像，同源路径即可
const sameOrigin = await mint({ port: loopUpPort, path: '/session/abc' });
let sameJson = {};
try { sameJson = JSON.parse(sameOrigin.body); } catch { /* 忽略 */ }
check('回环透传：指向 DSH 自己的链接走同源', sameOrigin.status === 200 && sameJson.ok === true && sameJson.sameOrigin === true && sameJson.url === '/session/abc', sameOrigin.body.slice(0, 120));

disposeLoop();
await sleep(150);

// 开关默认关；端口白名单生效
const loopOffFile = path.join(os.tmpdir(), `ra-loop-off-${Date.now()}.txt`);
const disposeLoopOff = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${loopUpPort}`,
  urlFile: loopOffFile,
  accessCode: '864209',
});
await sleep(400);
const loopOffPort = Number(URL_PORT.exec(fs.readFileSync(loopOffFile, 'utf8'))?.[1] ?? 0);
const loopOffUnlock = await unlockO(loopOffPort, 'code=864209');
const loopOffCookie = String(loopOffUnlock.headers['set-cookie'] ?? '').split(';')[0];
const loopOffMint = await call(loopOffPort, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { cookie: loopOffCookie, 'content-type': 'application/json' },
  body: JSON.stringify({ port: loopTargetPort, path: '/' }),
});
check('回环透传：默认关闭（loopbackLinks 不写就是关）', loopOffMint.status === 403, `HTTP ${loopOffMint.status}`);
check('回环透传：关闭时状态文件也写明', /Loopback links: off/.test(fs.readFileSync(loopOffFile, 'utf8')));
disposeLoopOff();
await sleep(150);

const loopAllowFile = path.join(os.tmpdir(), `ra-loop-allow-${Date.now()}.txt`);
const disposeLoopAllow = apply(makeCtx(), {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${loopUpPort}`,
  urlFile: loopAllowFile,
  accessCode: '864209',
  loopbackLinks: true,
  loopbackPorts: [loopTarget2Port],
});
await sleep(400);
const loopAllowPort = Number(URL_PORT.exec(fs.readFileSync(loopAllowFile, 'utf8'))?.[1] ?? 0);
const loopAllowUnlock = await unlockO(loopAllowPort, 'code=864209');
const loopAllowCookie = String(loopAllowUnlock.headers['set-cookie'] ?? '').split(';')[0];
const blockedMint = await call(loopAllowPort, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { cookie: loopAllowCookie, 'content-type': 'application/json' },
  body: JSON.stringify({ port: loopTargetPort, path: '/' }),
});
const allowedMint = await call(loopAllowPort, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { cookie: loopAllowCookie, 'content-type': 'application/json' },
  body: JSON.stringify({ port: loopTarget2Port, path: '/' }),
});
check('回环透传：白名单之外的端口 → 403', blockedMint.status === 403, `HTTP ${blockedMint.status}`);
check('回环透传：白名单之内的端口照常', allowedMint.status === 200, `HTTP ${allowedMint.status}`);
// 指向 DSH 自身的链接不需要镜像，所以也不该被白名单挡住
const sameWithAllowlist = await call(loopAllowPort, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { cookie: loopAllowCookie, 'content-type': 'application/json' },
  body: JSON.stringify({ port: loopUpPort, path: '/' }),
});
let sameWithAllowlistJson = {};
try { sameWithAllowlistJson = JSON.parse(sameWithAllowlist.body); } catch { /* 忽略 */ }
check(
  '回环透传：白名单之外、但指向 DSH 自己的链接仍走同源',
  sameWithAllowlist.status === 200 && sameWithAllowlistJson.sameOrigin === true,
  `HTTP ${sameWithAllowlist.status} ${sameWithAllowlist.body.slice(0, 80)}`,
);
disposeLoopAllow();
await sleep(150);

// ---- 回归：review 里修掉的四个缺陷，各钉一条用例 ----

/** 用裸 socket 发一次 WebSocket 握手，返回状态码与收到的前几百字节 */
const rawUpgrade = (port, pathname, cookie, timeoutMs = 2500) => new Promise((resolve) => {
  let finished = false;
  const done = (value) => {
    if (finished) return;
    finished = true;
    try { sock.destroy(); } catch { /* 忽略 */ }
    resolve(value);
  };
  const sock = net.connect(Number(port), '127.0.0.1', () => {
    sock.write(
      `GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      `Cookie: ${cookie}\r\n\r\n`,
    );
  });
  let data = '';
  sock.on('data', (chunk) => {
    data += chunk;
    if (data.includes('\r\n\r\n')) done({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0), body: data });
  });
  sock.on('error', (err) => done({ status: 0, body: err.message }));
  setTimeout(() => done({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0), body: data || 'timeout' }), timeoutMs);
});

/** 一次一连接（agent:false）：验「新建连接会不会被拒」时必须避开 keep-alive 复用 */
const callOnce = (port, { method = 'GET', path: p = '/', headers = {}, body } = {}) =>
  new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: 'ERR ' + e.message }));
    if (body !== undefined) req.write(body);
    req.end();
  });

/** 起一个回环透传实例并完成一次「解锁 → 发牌 → 换 cookie」，返回镜像信息 */
const openLoopMirror = async (config, targetPort) => {
  const file = path.join(os.tmpdir(), `ra-loop-reg-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  const dispose = apply(makeCtx(), { ...config, urlFile: file });
  await sleep(450);
  const entry = Number(URL_PORT.exec(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')?.[1] ?? 0);
  if (!entry) return { dispose, mirror: null };
  const unlock = await unlockO(entry, 'code=864209');
  const gateCookie = String(unlock.headers['set-cookie'] ?? '').split(';')[0];
  const minted = await call(entry, {
    method: 'POST',
    path: '/__remote_access__/loop',
    headers: { cookie: gateCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ port: targetPort, path: '/' }),
  });
  let json = {};
  try { json = JSON.parse(minted.body); } catch { /* 下面会失败 */ }
  if (!json.ok) return { dispose, mirror: null };
  const url = new URL(json.url);
  const handshake = await callOnce(Number(url.port), { path: url.pathname + url.search });
  const loopCookie = String(handshake.headers['set-cookie'] ?? '').split(';')[0];
  return { dispose, mirror: { entry, url, port: Number(url.port), cookie: loopCookie } };
};

const LOOP_BASE = {
  allowCidrs: ['127.0.0.0/8'],
  listen: ['127.0.0.1'],
  port: 0,
  upstream: `http://127.0.0.1:${loopUpPort}`,
  accessCode: '864209',
  loopbackLinks: true,
};

// 1) 空闲清理只看「真的没人用」：持续有请求的镜像不许被关掉
process.env.RA_LOOP_SWEEP_MS = '100';
process.env.RA_LOOP_IDLE_MS = '500';
const idleCase = await openLoopMirror(LOOP_BASE, loopTargetPort);
const idleOk = idleCase.mirror !== null;
await sleep(300);
const touchedOnce = idleOk ? await call(idleCase.mirror.port, { path: '/', headers: { cookie: idleCase.mirror.cookie } }) : { status: 0 };
await sleep(300);
const touchedTwice = idleOk ? await call(idleCase.mirror.port, { path: '/', headers: { cookie: idleCase.mirror.cookie } }) : { status: 0 };
check(
  '回环透传回归：持续使用的镜像不会被空闲清理关掉',
  idleOk && touchedOnce.status === 200 && touchedTwice.status === 200,
  `第一次 ${touchedOnce.status}，第二次 ${touchedTwice.status}`,
);
await sleep(900);
const afterIdle = idleOk ? await call(idleCase.mirror.port, { path: '/', headers: { cookie: idleCase.mirror.cookie } }) : { status: 0 };
check('回环透传回归：真的没人用之后才关掉', !idleOk || afterIdle.status === 0, `HTTP ${afterIdle.status}`);
idleCase.dispose();
delete process.env.RA_LOOP_SWEEP_MS;
delete process.env.RA_LOOP_IDLE_MS;
await sleep(150);

// 2) 重挂监听后旧 cookie 失效：同一份 home（同一把密钥）、同一密码、同一目标端口
const bootHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-loop-boot-'));
process.env.DSH_HOME = bootHome;
const bootStatus = path.join(bootHome, 'status.txt');
writeLocalConfigFile(path.join(bootHome, 'remote-access-config.json'), { ...LOOP_BASE, urlFile: bootStatus });
const disposeBootA = indexModule.apply(makeCtx(), {});
await sleep(450);
const bootPortA = Number(URL_PORT.exec(fs.readFileSync(bootStatus, 'utf8'))?.[1] ?? 0);
const bootUnlockA = await unlockO(bootPortA, 'code=864209');
const bootGateA = String(bootUnlockA.headers['set-cookie'] ?? '').split(';')[0];
const bootMintA = await call(bootPortA, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { cookie: bootGateA, 'content-type': 'application/json' },
  body: JSON.stringify({ port: loopTargetPort, path: '/' }),
});
let bootJsonA = {};
try { bootJsonA = JSON.parse(bootMintA.body); } catch { /* 忽略 */ }
const bootUrlA = (() => { try { return new URL(bootJsonA.url); } catch { return null; } })();
const bootHandshakeA = bootUrlA ? await call(Number(bootUrlA.port), { path: bootUrlA.pathname + bootUrlA.search }) : { headers: {} };
const bootCookieA = String(bootHandshakeA.headers['set-cookie'] ?? '').split(';')[0];
disposeBootA();
await sleep(200);

const disposeBootB = indexModule.apply(makeCtx(), {});
await sleep(450);
const bootPortB = Number(URL_PORT.exec(fs.readFileSync(bootStatus, 'utf8'))?.[1] ?? 0);
const bootUnlockB = await unlockO(bootPortB, 'code=864209');
const bootGateB = String(bootUnlockB.headers['set-cookie'] ?? '').split(';')[0];
const bootMintB = await call(bootPortB, {
  method: 'POST',
  path: '/__remote_access__/loop',
  headers: { cookie: bootGateB, 'content-type': 'application/json' },
  body: JSON.stringify({ port: loopTargetPort, path: '/' }),
});
let bootJsonB = {};
try { bootJsonB = JSON.parse(bootMintB.body); } catch { /* 忽略 */ }
const bootUrlB = (() => { try { return new URL(bootJsonB.url); } catch { return null; } })();
const bootHandshakeB = bootUrlB ? await call(Number(bootUrlB.port), { path: bootUrlB.pathname + bootUrlB.search }) : { headers: {} };
const staleCookie = bootUrlB ? await call(Number(bootUrlB.port), { path: '/', headers: { cookie: bootCookieA } }) : { status: 0 };
check(
  '回环透传回归：重挂监听后旧 cookie 失效（新实例不认上一次的）',
  bootCookieA !== '' && staleCookie.status === 401,
  `旧 cookie=${String(bootCookieA).slice(0, 18)}… → HTTP ${staleCookie.status}`,
);
disposeBootB();
fs.rmSync(bootHome, { recursive: true, force: true });
await sleep(150);

// 3) allowWebSocket=false 在镜像上同样生效
const noWsCase = await openLoopMirror({ ...LOOP_BASE, allowWebSocket: false }, loopTargetPort);
const noWsUpgrade = noWsCase.mirror ? await rawUpgrade(noWsCase.mirror.port, '/hmr', noWsCase.mirror.cookie) : { status: 0, body: 'no mirror' };
check(
  '回环透传回归：allowWebSocket=false 时镜像也拒绝升级',
  noWsCase.mirror !== null && noWsUpgrade.status !== 101,
  `HTTP ${noWsUpgrade.status}`,
);
noWsCase.dispose();
await sleep(150);

// 4) 镜像也受 maxConnections 约束
const capCase = await openLoopMirror({ ...LOOP_BASE, maxConnections: 1 }, loopTargetPort);
let capSocket = null;
if (capCase.mirror) {
  capSocket = await new Promise((resolve) => {
    const sock = net.connect(capCase.mirror.port, '127.0.0.1', () => resolve(sock));
    sock.on('error', () => resolve(sock));
  });
  await sleep(150);
}
const overCap = capCase.mirror ? await callOnce(capCase.mirror.port, { path: '/', headers: { cookie: capCase.mirror.cookie } }) : { status: 200 };
check(
  '回环透传回归：镜像也受 maxConnections 约束',
  capCase.mirror !== null && overCap.status === 0,
  `HTTP ${overCap.status}`,
);
try { capSocket?.destroy(); } catch { /* 忽略 */ }
capCase.dispose();
await sleep(150);

try { loopTarget.closeAllConnections?.(); } catch { /* 忽略 */ }
try { loopTarget2.closeAllConnections?.(); } catch { /* 忽略 */ }
try { loopUp.closeAllConnections?.(); } catch { /* 忽略 */ }
// 关了就算数：这条用例已经跑完，别让一个残留的 keep-alive 套接字把整轮拖住
const closed = [loopTarget, loopTarget2, loopUp].map((server) => new Promise((resolve) => {
  try { server.close(() => resolve()); } catch { resolve(); }
}));
await Promise.race([Promise.all(closed), sleep(1500)]);
for (const dir of [onlyHome, seedHome, badHome]) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
}
for (const f of [illegalFile, alphaFile, noCredFile, reUnlockFile, slowFile, headFile, brokenFile, lateFile, notifyFile]) {
  try { fs.rmSync(f, { force: true }); } catch { /* 忽略 */ }
}

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);