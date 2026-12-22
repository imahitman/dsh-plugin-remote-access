/**
 * dsh-plugin-remote-access —— 把本机 DSH 的网页界面开放给指定网段（例如 Tailscale），
 * 供手机 / 另一台电脑通过一条「带票的网址」访问。
 *
 * 设计要点：
 *  1. 只监听「允许网段」里属于本机的地址（listen=auto），别的一律不绑，绝不含 0.0.0.0；
 *  2. 每个连进来的对端也必须落在允许网段内、且不在黑名单 / 拉黑名单里，否则 403；
 *  3. 默认仍走 DSH 自己的令牌/cookie（没票就是 401）；可选用 accessCode 开一个「网段内输一次密码」
 *     的解锁页，解锁后由本插件在服务端补票，浏览器始终看不到 token —— 一次输错就把该地址写进
 *     本用户配置的「排除的网段」(denyCidrs)，在设置页里删掉该项即可解封；
 *  4. 默认把 Host/Origin 改写成上游回环 authority，因此不必去改 client-connection 的配置；
 *  5. 无论成功失败都会写一份「自诊断文件」，把生效配置、上游探测、监听结果写清楚；
 *  6. 配置**只**存在 `$DSH_HOME/remote-access-config.json`（每个 Windows 用户各一份），
 *     插件不读也不写 profile 的 `cordis.patch.yml`：设置页通过本插件自己的
 *     `/__remote_access__/config` 端点读写这个文件，保存后原地重挂监听。
 *
 * 零第三方依赖；配置格式是普通 JSON，可手改。
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { pipeline, Transform } from 'node:stream';

/** 拉黑的对端地址 → CIDR 文本（IPv4 用 /32，IPv6 用 /128） */
export function banCidrOf(peer) {
  const ip = String(peer ?? '').trim();
  return ip.includes(':') ? `${ip}/128` : `${ip}/32`;
}

/** 从 denyCidrs 里挑出「单主机」项（x/32、x/128，或无掩码的裸 IP）——用于展示与快速判断 */
export function bannedHostsOf(denyCidrs = []) {
  const hosts = new Set();
  for (const raw of Array.isArray(denyCidrs) ? denyCidrs : []) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    const single = /^([^/\s]+)\/(?:32|128)$/.exec(text);
    if (single) {
      hosts.add(single[1]);
      continue;
    }
    if (!text.includes('/') && /^[0-9a-f:.]+$/i.test(text)) hosts.add(text);
  }
  return hosts;
}

/**
 * Wrong-code policy: two misses are free, the third blocks the source address for a while.
 * The block is timed and lives in memory only — a web page can post the unlock form without
 * reading the reply, so a permanent, config-persisted ban would be a remote kill switch.
 */
const FAILURE_LIMIT = 3;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
const BAN_MS = 15 * 60 * 1000;

/** How soon a coalesced status-file write lands; note() may fire many times per second. */
const STATUS_FLUSH_MS = 250;
/** Largest body an unauthenticated request may push through the proxy. */
const UNAUTHORIZED_BODY_MAX = 1024 * 1024;

/** Keys whose change needs the listener re-attached: binding, upstream, limits. */
const RESTART_KEYS = new Set([
  'enabled',
  'allowCidrs',
  'denyCidrs',
  'listen',
  'port',
  'maxConnections',
  'allowWebSocket',
  'upstream',
  'rewriteHost',
  'forwardClientHeaders',
  'timeoutMs',
  // The proxy captures this config object when it starts, so the cache keys must re-mount
  // the listener too — otherwise a saved cache change would never take effect.
  'cacheEnabled',
  'cacheTtlMinutes',
  'cacheProbe',
  'cacheOverrideNoStore',
  'cacheFullRange',
  // Mirror listeners are built from these, so a change has to tear them down.
  'loopbackLinks',
  'loopbackPorts',
  'loopbackMaxPorts',
  'loopbackIdleMinutes',
]);

/**
 * The keys a remote settings page may change. Everything else — networking, upstream, the
 * port, the allow and deny lists, credentials — is edited on the computer only.
 */
const REMOTE_EDITABLE_KEYS = new Set([
  'remoteLayout',
  'phoneEnterNewline',
  'notifyOnChoice',
  'notifyOnlyWhenWindowHidden',
  'notifyOnFinish',
  'remoteTheme',
  'remoteFontSize',
  'remoteTranscriptView',
  'remoteDeveloperTools',
  'remotePerformanceUsage',
  'cacheEnabled',
  'cacheTtlMinutes',
  'cacheProbe',
  'cacheOverrideNoStore',
  'cacheFullRange',
  'logLevel',
]);

// 配置不走 DSH 的 Config 树（也就不需要 schemastery）：
// 所有参数只存在本用户的 remote-access-config.json 里，见下面的「本用户配置」一节。


const DEFAULTS = {
  enabled: true,
  allowCidrs: ['100.64.0.0/10'],
  denyCidrs: [],
  listen: ['auto'],
  port: 0,
  maxConnections: 64,
  allowWebSocket: true,
  upstream: 'auto',
  rewriteHost: true,
  forwardClientHeaders: true,
  timeoutMs: 0,
  urlFile: '',
  printUrl: true,
  accessCode: '',
  remoteLayout: 'auto',
  phoneEnterNewline: true,

  notifyOnChoice: true,
  notifyOnlyWhenWindowHidden: true,
  notifyOnFinish: true,

  remoteTheme: 'default',
  remoteFontSize: 0,
  remoteTranscriptView: 'default',
  remoteDeveloperTools: 'default',
  remotePerformanceUsage: 'default',
  cacheEnabled: true,
  cacheTtlMinutes: 10,
  cacheProbe: true,
  cacheOverrideNoStore: false,
  cacheFullRange: false,
  // Loopback link passthrough: off until the computer's owner turns it on, because it
  // reaches services this plugin knows nothing about.
  loopbackLinks: false,
  /** Empty = every port. A list here is the allowlist of ports a phone may reach. */
  loopbackPorts: [],
  loopbackMaxPorts: 8,
  loopbackIdleMinutes: 30,
  logLevel: 'info',
};

// ---------------------------------------------------------------- 配置
//
// 配置**不**放在 DSH 的 profile（`cordis.patch.yml`）里，也不注册 DSH Config 表单：
// 每个 Windows 用户只认自己的 `$DSH_HOME/remote-access-config.json`。
// 设置页通过 `/__remote_access__/config` 端点读写它（见 apply 里的端点）。

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** 兼容两种形态的 config：普通值，或 Schema 字段引用（后者要 .get()） */
function unwrap(v) {
  if (v && typeof v === 'object' && typeof v.get === 'function') {
    try {
      const inner = v.get();
      if (inner !== v) return inner;
    } catch { /* 退回原值 */ }
  }
  return v;
}

function pickConfig(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(DEFAULTS)) {
    const value = unwrap(raw[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * 解锁密码的规范化：只认 4–12 位字母或数字。
 * 为什么要「拒绝」而不是原样收下：这个值一旦生效就是网段内的唯一凭据，
 * 打错一个符号（比如带空格、或写成 `12-34`）如果静默变成「没设密码」，
 * 用户会以为设好了、然后在手机上撞见 DSH 自己那句英文 401 —— 那是最难查的一种失效。
 * 所以这里返回空串，由 apply() 用一条 warn 把「你写的值没生效」说清楚。
 */
export function normalizeAccessCode(raw) {
  const text = String(raw ?? '').trim();
  return /^[A-Za-z0-9]{4,12}$/.test(text) ? text : '';
}

function normalizeConfig(rawIn) {
  const c = { ...DEFAULTS, ...pickConfig(rawIn) };
  c.allowCidrs = asArray(unwrap(c.allowCidrs)).map((s) => String(s).trim()).filter(Boolean);
  c.denyCidrs = asArray(unwrap(c.denyCidrs)).map((s) => String(s).trim()).filter(Boolean);
  const listen = asArray(unwrap(c.listen)).map((s) => String(s).trim()).filter(Boolean);
  c.listen = listen.length === 0 || (listen.length === 1 && listen[0] === 'auto') ? 'auto' : listen;
  c.port = Number.isInteger(c.port) && c.port >= 0 && c.port <= 65535 ? c.port : 0;
  c.maxConnections =
    Number.isInteger(c.maxConnections) && c.maxConnections >= 0 ? c.maxConnections : DEFAULTS.maxConnections;
  c.timeoutMs = Number.isInteger(c.timeoutMs) && c.timeoutMs >= 0 ? c.timeoutMs : 0;
  c.enabled = c.enabled !== false;
  c.rewriteHost = c.rewriteHost !== false;
  c.forwardClientHeaders = c.forwardClientHeaders !== false;
  c.allowWebSocket = c.allowWebSocket !== false;
  c.printUrl = c.printUrl !== false;
  // 解锁密码收 4–12 位字母或数字（大小写敏感）。带空格、符号或长度不对一律视为没设，
  // 避免「随手打了一串，以为设上了」——这类被丢掉的值会在 apply 里明确告警。
  c.accessCode = normalizeAccessCode(unwrap(c.accessCode));
  c.remoteLayout = ['auto', 'phone', 'desktop'].includes(String(unwrap(c.remoteLayout)))
    ? String(unwrap(c.remoteLayout))
    : 'auto';
  // 手机端「回车=换行」：与其它布尔开关同一口径，非 false 即开
  c.phoneEnterNewline = c.phoneEnterNewline !== false;
  // 手机端缓存：开关非 false 即开；新鲜期卡在 1–1440 分钟（写错值退回默认，不悄悄变成「永久」）
  c.cacheEnabled = c.cacheEnabled !== false;
  const cacheTtl = Number(unwrap(c.cacheTtlMinutes));
  c.cacheTtlMinutes = Number.isInteger(cacheTtl) && cacheTtl >= 1 && cacheTtl <= 1440
    ? cacheTtl
    : DEFAULTS.cacheTtlMinutes;
  c.cacheProbe = c.cacheProbe !== false;
  // 「连 no-store 的大静态媒体也缓存」是**显式**开关：默认关，因为它是逆着上游意愿来的
  c.cacheOverrideNoStore = c.cacheOverrideNoStore === true;
  // 「整段 Range 当整份缓存」同理：默认关（会改变媒体分段的语义）
  c.cacheFullRange = c.cacheFullRange === true;
  // 通知这一组是布尔开关，非 false 即开（与其它布尔项同一口径，写错值不会悄悄改变行为）
  c.notifyOnChoice = c.notifyOnChoice !== false;
  c.notifyOnlyWhenWindowHidden = c.notifyOnlyWhenWindowHidden !== false;
  c.notifyOnFinish = c.notifyOnFinish !== false;
  // 「UI 设置」一组：取值一律「出厂值优先」——不认识的值退回 'default'（= 不干预官方默认），
  // 而不是随便挑一个看起来合理的档位，免得配置里写错一个字就悄悄改了手机上的外观。
  const pickUiOne = (raw, allowed) => (allowed.includes(String(unwrap(raw))) ? String(unwrap(raw)) : 'default');
  c.remoteTheme = pickUiOne(c.remoteTheme, ['default', 'dark', 'light', 'system']);
  const uiFontSize = Number(unwrap(c.remoteFontSize));
  c.remoteFontSize = Number.isInteger(uiFontSize) && uiFontSize >= 10 && uiFontSize <= 22 ? uiFontSize : 0;
  c.remoteTranscriptView = pickUiOne(c.remoteTranscriptView, ['default', 'compact', 'standard', 'detailed', 'verbose']);
  c.remoteDeveloperTools = pickUiOne(c.remoteDeveloperTools, ['default', 'on', 'off']);
  c.remotePerformanceUsage = pickUiOne(c.remotePerformanceUsage, ['default', 'compact', 'detailed']);
  // 回环链接透传只认显式开启：这条路径把手机带到本机别的服务上，默认不该存在。
  c.loopbackLinks = c.loopbackLinks === true;
  c.loopbackPorts = asArray(unwrap(c.loopbackPorts))
    .map((raw) => Number(unwrap(raw)))
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
  const maxPorts = Number(unwrap(c.loopbackMaxPorts));
  c.loopbackMaxPorts = Number.isInteger(maxPorts) && maxPorts >= 1 && maxPorts <= 32 ? maxPorts : DEFAULTS.loopbackMaxPorts;
  const idle = Number(unwrap(c.loopbackIdleMinutes));
  c.loopbackIdleMinutes = Number.isInteger(idle) && idle >= 1 && idle <= 1440 ? idle : DEFAULTS.loopbackIdleMinutes;
  c.logLevel = ['silent', 'info', 'debug'].includes(String(c.logLevel)) ? String(c.logLevel) : 'info';
  return c;
}

/** 状态文件路径（urlFile 为空 → <DSH_HOME>/remote-access-url.txt；'off' → 不写） */
function statusPathOf(cfg) {
  if (cfg.urlFile === 'off') return '';
  return cfg.urlFile && cfg.urlFile !== '' ? cfg.urlFile : defaultStatusFile();
}

/**
 * 解锁 cookie 的签名密钥材料（落盘持久化）。签名密钥由它**与当前 accessCode** 一起派生：
 * 改密码 = 撤销所有设备，删掉这个文件也一样。重启 DSH 不影响已签发的 cookie。
 */
function secretPathOf() {
  // Always beside the default status file under DSH_HOME. `urlFile` is part of the config,
  // so deriving this directory from it let a config write move the unlock-cookie key.
  return path.join(path.dirname(defaultStatusFile()), 'remote-access-secret');
}

function loadSecret(cfg) {
  const file = secretPathOf();
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{32,}$/i.test(saved)) return saved;
  } catch { /* 还没有就建一个 */ }
  const created = randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(file, `${created}\n`, { mode: 0o600 });
  } catch { /* 写不进去就只在本次进程内有效 */ }
  return created;
}

// ---------------------------------------------------------------- IP / 网段

function ip4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const s of parts) {
    const v = Number(s);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = ((n << 8) | v) >>> 0;
  }
  return n >>> 0;
}

function inCidr4(ip, cidr) {
  const [base, bitsRaw] = String(cidr).split('/');
  const bits = bitsRaw === undefined || bitsRaw === '' ? 32 : Number(bitsRaw);
  const a = ip4ToInt(ip);
  const b = ip4ToInt(base);
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

function bareIp(ip) {
  const s = String(ip || '');
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

function matchAny(ip, cidrs) {
  const v4 = !String(ip).includes(':');
  for (const entry of cidrs) {
    if (String(entry).includes(':')) {
      const [prefix] = String(entry).split('/');
      if (!v4 && String(ip).toLowerCase().startsWith(prefix.toLowerCase())) return true;
    } else if (v4 && inCidr4(ip, entry)) {
      return true;
    }
  }
  return false;
}

/** 白名单命中且不在黑名单里 */
function peerAllowed(ip, cfg) {
  if (!matchAny(ip, cfg.allowCidrs)) return false;
  if (cfg.denyCidrs.length && matchAny(ip, cfg.denyCidrs)) return false;
  return true;
}

function localAddrsIn(cidrs) {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (!ni || ni.internal) continue;
      const ip = ni.address;
      if (String(ip).includes(':')) continue;
      if (matchAny(ip, cidrs)) out.push(ip);
    }
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------- 上游探测

/**
 * 解析上游地址。0.2.1 起 Web 可以自己开 HTTPS（`--tls-cert/--tls-key`），
 * 所以这里必须把协议一起带出来 —— 只记 host/port 会拿 http 去连 https 端口。
 * @returns {{ protocol: 'http:'|'https:', host: string, port: number } | null}
 */
export function parseUpstream(spec) {
  const s = String(spec).trim();
  let m = /^(https?):\/\/([^/:]+)(?::(\d+))?/.exec(s);
  if (m) {
    const secure = m[1] === 'https';
    return { protocol: secure ? 'https:' : 'http:', host: m[2], port: Number(m[3] || (secure ? 443 : 80)) };
  }
  m = /^([^:/]+):(\d+)$/.exec(s);
  if (m) return { protocol: 'http:', host: m[1], port: Number(m[2]) };
  return null;
}

/**
 * Whether an upstream host is this machine.
 *
 * The proxy appends the instance ticket to authorized requests, so an upstream that is not
 * loopback is a place that credential can leak to. The upstream is therefore pinned to
 * loopback rather than trusted because the config says so.
 */
export function isLoopbackHost(host) {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice(7);
    return net.isIP(mapped) === 4 && mapped.startsWith('127.');
  }
  // Must be an actual IPv4 literal: `127.evil.com` starts with 127. but is a DNS name.
  return net.isIP(h) === 4 && h.startsWith('127.');
}

/**
 * Same-origin admission for the POST endpoints a browser can drive: the unlock form, the
 * remote config page and the geometry audit. A cross-site page can post an urlencoded form
 * without reading the reply, so the reply is not what needs protecting — the ban this form
 * can trigger, and the config it can move, are.
 *
 * - `Sec-Fetch-Site: cross-site` is always refused.
 * - `Origin`, when a browser sends it (all modern browsers do on POST), must name the
 *   request's own authority; a mismatch is refused.
 * - No `Origin` and no `Sec-Fetch-Site` means a non-browser client (curl, the Android
 *   shell). A web page cannot omit Origin on a POST, so that request is not forgeable.
 */
function sameOriginOf(req) {
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'cross-site') return { ok: false, why: 'Sec-Fetch-Site: cross-site' };
  const origin = req.headers.origin;
  if (origin === undefined) return { ok: true };
  const host = String(req.headers.host ?? '');
  if (!host) return { ok: false, why: 'no Host header to compare against Origin' };
  // A browser that sends Origin also sends Sec-Fetch-Site. Without it, the client may be an
  // old browser, and Origin can only be trusted when the authority is an address literal:
  // a name that resolves to this listener (DNS rebinding, hosts entry) is refused.
  if (site === '') {
    const bare = host.startsWith('[')
      ? host.replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
      : host.replace(/:\d+$/, '');
    if (net.isIP(bare) === 0 && bare.toLowerCase() !== 'localhost') {
      return { ok: false, why: `Host ${host} is a name, and no Sec-Fetch-Site header vouches for the page` };
    }
  }
  let parsed;
  try {
    parsed = new URL(String(origin));
  } catch {
    return { ok: false, why: 'unparseable Origin' };
  }
  const expected = `${parsed.protocol}//${host}`;
  if (String(origin) !== expected) return { ok: false, why: `Origin ${origin} is not ${expected}` };
  return { ok: true };
}

/** HTML-escape a value interpolated into a server-rendered page. */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 探测本机 DSH 界面的地址。
 *
 * 0.2.1 的桌面端改成「系统分配端口」，不再固定 19387；因此 auto 优先读
 * `webServer.getOrigin()`（它同时给出协议和真实监听端口），读不到再退回
 * `port` / 环境变量。写死端口那套在这里已经不再可靠。
 */
export function resolveUpstream(ctx, cfg, note) {
  try {
    const related = Object.keys(ctx ?? {})
      .filter((k) => /web|http|server|connect|browser|profile/i.test(k))
      .slice(0, 24);
    note('debug', `Keys on ctx related to web/connection: ${related.length ? related.join(',') : '(none)'}`);
  } catch (err) {
    note('debug', `Failed to enumerate ctx keys: ${err?.message}`);
  }

  /** An auto-detected upstream must be this machine too: the ticket only goes to loopback. */
  const acceptAuto = (parsed, source) => {
    if (!parsed) return null;
    if (!isLoopbackHost(parsed.host)) {
      note('warn', `upstream: ${source} points at ${parsed.host}, which is not loopback; ignored`);
      return null;
    }
    return parsed;
  };

  if (cfg.upstream && cfg.upstream !== 'auto') {
    const parsed = parseUpstream(cfg.upstream);
    if (parsed && !isLoopbackHost(parsed.host)) {
      // The proxy hands the instance ticket to its upstream, so that upstream must be this
      // machine. An off-machine target is refused rather than silently trusted.
      note('warn', `upstream: ${parsed.host} is not a loopback address, so it is ignored — this plugin only fronts the DSH on this machine; falling back to auto-detect`);
    } else if (parsed) {
      note('info', `upstream: using explicit config ${parsed.protocol}//${parsed.host}:${parsed.port}`);
      return parsed;
    } else {
      note('warn', `upstream: config could not be parsed (${cfg.upstream}), falling back to auto-detect`);
    }
  }

  for (const name of ['webStartup', 'webServer', 'webRuntime', 'webApp', 'web']) {
    let svc;
    try { svc = ctx?.[name]; } catch { /* 需要 inject 才能属性访问 */ }
    if (svc === undefined || svc === null) {
      try { svc = typeof ctx?.get === 'function' ? ctx.get(name) : undefined; } catch { /* 忽略 */ }
    }
    if (svc === undefined || svc === null) {
      note('debug', `probe ctx.${name}: not present`);
      continue;
    }
    // 0.2.1：webServer.getOrigin() 直接给出「协议 + 真实监听端口」。
    // 桌面端现在用系统分配端口，只有这里拿到的才是本进程真正在听的那个。
    try {
      const origin = typeof svc?.getOrigin === 'function' ? svc.getOrigin() : svc?.origin;
      const parsed = typeof origin === 'string' ? parseUpstream(origin) : null;
      const accepted = acceptAuto(parsed, `ctx.${name}.getOrigin()`);
      if (accepted) {
        note('debug', `probe ctx.${name}.getOrigin(): ${origin}`);
        return accepted;
      }
    } catch (err) {
      note('debug', `probe ctx.${name}.getOrigin() failed: ${err?.message}`);
    }
    const keys = (() => {
      try { return Object.keys(svc).slice(0, 12).join(','); } catch { return '(cannot enumerate)'; }
    })();
    const port = Number(svc?.port ?? svc?.address?.port ?? NaN);
    // webStartup 的 tls 是「配了证书」而不是监听结果；webServer 的 protocol 才是事实
    const secure =
      svc?.protocol === 'https:' ||
      (name === 'webStartup' && svc?.tls !== undefined && svc?.tls !== null);
    note('debug', `probe ctx.${name}: present, keys=[${keys}], port=${Number.isFinite(port) ? port : 'none'}, protocol=${secure ? 'https:' : 'http:'}`);
    if (Number.isInteger(port) && port > 0) return { protocol: secure ? 'https:' : 'http:', host: '127.0.0.1', port };
  }

  for (const key of ['DSH_WEB_PORT', 'DSH_PORT']) {
    const v = Number(process.env[key] ?? NaN);
    note('debug', `probe $${key}: ${process.env[key] ?? '(not set)'}`);
    if (Number.isInteger(v) && v > 0) return { host: '127.0.0.1', port: v };
  }

  for (const [k, v] of Object.entries(process.env)) {
    if (!/^DSH_.*URL$/i.test(k) || typeof v !== 'string') continue;
    const parsed = parseUpstream(v);
    note('debug', `probe $${k}=${v}`);
    const accepted = acceptAuto(parsed, `$${k}`);
    if (accepted) return accepted;
  }
  return null;
}

// ---------------------------------------------------------------- 反向代理

/** 解锁页路径与放行 cookie 名（密钥落盘，改密码会撤销所有设备） */
const UNLOCK_PATH = '/__remote_access__/unlock';
const UNLOCK_COOKIE = 'dsh-ra-ok';
/**
 * One unlock cookie now carries its own issue time and a per-device nonce, and the server
 * enforces the lifetime. The browser's Max-Age follows it but is not trusted.
 * `RA_UNLOCK_TTL_MS` exists for the tests; leave it unset in normal use.
 */
const UNLOCK_TTL_MS = (() => {
  const raw = Number(process.env.RA_UNLOCK_TTL_MS ?? NaN);
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 24 * 60 * 60 * 1000;
})();
const UNLOCK_COOKIE_VERSION = 'v2';

/**
 * 取一个具名 cookie 的值。
 * 必须按名字精确匹配：以前用 `cookie.includes('dsh-ra-ok=' + value)`，`xdsh-ra-ok=…` 这种
 * 名字也会命中，等于给伪造留了一道缝。
 */
function cookieNamed(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

/** 取请求里第一张 DSH 会话 cookie（名字形如 `dsh-auth-…`），连同它自己的值 */
function dshAuthCookieOf(header) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    if (/^dsh-auth-/i.test(name)) return `${name}=${part.slice(at + 1).trim()}`;
  }
  return '';
}

/** 等长比较两个口令：先各自哈希，长度就固定了，比较耗时也不随内容变化 */
function sameSecret(a, b) {
  return timingSafeEqual(
    createHash('sha256').update(String(a)).digest(),
    createHash('sha256').update(String(b)).digest(),
  );
}

/** HMAC-SHA256 of a short string, hex. Signs unlock cookies. */
function hmacHex(key, data) {
  return createHmac('sha256', key).update(String(data)).digest('hex');
}

/** 安卓外壳轮询「有没有选择在等我」的端点（由本插件的代理自己回答，不落到上游） */
const NOTIFY_PATH = '/__remote_access__/notify';
/** 本机 DSH 页面回报「窗口此刻可见吗」的端点（注册在上游 webServer 上，只有本机能直接打到） */
const PRESENCE_PATH = '/__remote_access__/presence';
/** 手机端缓存策略的自检端点（设置页「缓存」子菜单里读它） */
const CACHE_PATH = '/__remote_access__/cache';
/**
 * 本插件配置的读写端点。同一套路径挂两处：
 *   · 上游 webServer（本机回环页面直接打）；
 *   · 本插件代理（手机页面，需要先通过访问门）。
 * 只读写 `$DSH_HOME/remote-access-config.json`，不碰 DSH 的 settings / profile。
 */
const CONFIG_PATH = '/__remote_access__/config';
/**
 * Default permission preset for sessions created next. DSH's own permission picker only
 * renders once a session has a `permissions` projection, so a brand-new session cannot
 * choose one; this endpoint lets a small chip in the composer set the deployment default.
 */
const PERMISSION_PATH = '/__remote_access__/permission';
/** Geometry audit: the phone page posts its own DOM rects here (ticket 01). */
const AUDIT_PATH = '/__remote_access__/audit';
/** 本插件自己的命名空间前缀：落在这里的请求绝不能转发给上游 */
const PLUGIN_PREFIX = '/__remote_access__';

// ---------------------------------------------------------------- 回环链接透传
//
// A chat link written as `http://127.0.0.1:<port>/…` names *this computer*. On a remote
// page it resolves against the phone's own loopback, so it can only work if this proxy
// serves it. One listener per target port, bound on the same interface the page came in
// on, keeps the proxied page on a real origin — absolute paths, cookies and WebSockets
// behave as they would on the desk, which a path prefix under the remote entry cannot do.
const LOOP_MINT_PATH = `${PLUGIN_PREFIX}/loop`;
/** First request on a mirror listener: trades the minted token for a cookie, then redirects. */
const LOOP_OPEN_PATH = '/__ra_loop_open__';
const LOOP_COOKIE = 'dsh-ra-loop';
const LOOP_COOKIE_VERSION = 'v1';
/**
 * How long one mirror origin stays usable after a link was opened. It is a bearer cookie
 * for a local service, so it is deliberately shorter than the unlock cookie.
 * `RA_LOOP_TTL_MS` exists for the tests; leave it unset in normal use.
 */
const LOOP_TTL_MS = (() => {
  const raw = Number(process.env.RA_LOOP_TTL_MS ?? NaN);
  return Number.isFinite(raw) && raw > 0 ? raw : 12 * 60 * 60 * 1000;
})();
/** Hop-by-hop headers never cross a proxy hop. */
const HOP_BY_HOP = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer',
]);

/**
 * Normalized request path, using the same rule as DSH's own router
 * (`new URL(url, base).pathname`). The raw `req.url` is not enough: `./` and `%2e`
 * segments are normalized upstream, so a raw string compare let
 * `/__remote_access__/./config` slip past the gate and hit the upstream's
 * registration of the same endpoint.
 */
function normalizedPathOf(url) {
  try {
    return new URL(String(url ?? '/'), 'http://x').pathname;
  } catch {
    return String(url ?? '/');
  }
}

/** 极简解锁页：只在手机上调一次，够用就好，不依赖任何外部资源 */
function unlockPageHtml(hint, query = '') {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>DSH Remote Access</title><style>
:root{color-scheme:light dark;--bg:#f2f5fb;--card:#fff;--fg:#0f172a;--muted:#64748b;--line:#e2e8f0;--field:#f8fafc;
--accent:#2563eb;--accent-fg:#fff;--err:#dc2626;--shadow:0 18px 48px rgba(15,23,42,.14)}
@media (prefers-color-scheme:dark){:root{--bg:#0b0d12;--card:#141821;--fg:#e8eaed;--muted:#9aa4b2;--line:#242a36;
--field:#0f131a;--accent:#3b82f6;--err:#f87171;--shadow:0 18px 48px rgba(0,0,0,.45)}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px 20px calc(24px + env(safe-area-inset-bottom));
background:radial-gradient(1100px 520px at 50% -12%,rgba(59,130,246,.20),transparent 62%),var(--bg);color:var(--fg);
font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
main{width:min(100%,380px)}
.brand{display:flex;align-items:center;gap:10px;justify-content:center;margin:0 0 16px}
.mark{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;font-size:12px;font-weight:700;color:#fff;
background:linear-gradient(140deg,#60a5fa,#1d4ed8);box-shadow:0 8px 20px rgba(37,99,235,.35)}
.brand b{font-size:15px;font-weight:600}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px;box-shadow:var(--shadow)}
h1{margin:0 0 4px;font-size:19px;font-weight:650;letter-spacing:.01em}
p.sub{margin:0 0 18px;font-size:13px;color:var(--muted)}
label{display:block;margin:0 0 6px;font-size:12px;color:var(--muted)}
input{width:100%;padding:13px 14px;font:inherit;font-size:20px;letter-spacing:.22em;text-align:center;color:inherit;
border:1px solid var(--line);border-radius:12px;background:var(--field);outline:none;transition:border-color .15s,box-shadow .15s}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent)}
button{margin:14px 0 0;width:100%;padding:13px;font:inherit;font-weight:600;color:var(--accent-fg);background:var(--accent);
border:0;border-radius:12px;cursor:pointer;transition:filter .15s,transform .05s}
button:hover{filter:brightness(1.06)}
button:active{transform:translateY(1px)}
button[disabled]{opacity:.7;cursor:default}
.err{margin:12px 0 0;min-height:1.2em;font-size:13px;color:var(--err)}
.foot{margin:14px 0 0;font-size:12px;line-height:1.6;color:var(--muted);text-align:center}
</style></head><body><main>
<div class="brand"><span class="mark">DSH</span><b>Remote Access</b></div>
<div class="card">
<h1>Enter access code</h1>
<p class="sub">This device has to unlock once. It then stays unlocked for 30 days.</p>
<form method="post" action="${UNLOCK_PATH}${query}" autocomplete="off">
<label for="code">Access code</label>
<input id="code" name="code" type="password" inputmode="text" maxlength="12" autofocus required
 autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go">
<button type="submit" id="go">Unlock</button>
</form>
<div class="err">${hint}</div>
</div>
<div class="foot">The code is on the computer under Settings → Remote Access → Access code. Three wrong entries block this device for 15 minutes.</div>
<script>var f=document.querySelector('form');f.addEventListener('submit',function(){var b=document.getElementById('go');
b.disabled=true;b.textContent='Verifying…';});document.getElementById('code').focus();</script>
</main></body></html>`;
}


/**
 * 「这次访问没有可用凭据」时的页面：替换 DSH 自己那句
 * `dsh web authentication required; reopen the URL printed by dsh web.`
 *
 * 为什么必须换掉：那句话对手机用户等于零信息 —— 它不会说「这张票是旧的」，
 * 也不会说「去哪儿拿当前那张」。而这里是**唯一**知道全部来龙去脉的地方：
 * 我们知道页面导航拿的是哪张票、知道本次实例当前有没有解锁密码。
 *
 * 两条不能违反的约束：
 *   1. 绝不把当前 token 写进这个页面 —— 它发给的是**尚未通过校验**的对端，
 *      写上去等于把本机操作权限送人。所以只说「去哪拿」。
 *   2. 不降低任何鉴权：这里只是把「没凭据」讲清楚，不代替 DSH 放行。
 */
function noCredentialPageHtml({ hadToken, hasAccessCode, statusPath }) {
  const reason = hadToken
    ? 'The <code>?token=…</code> in this link has expired — every DSH start issues a new ticket, so old links, and links left behind by another account, no longer work.'
    : 'This visit carried no credential: no <code>?token=…</code> in the URL, and no DSH login cookie in this browser.';
  const how = hasAccessCode
    ? 'This instance has an access code set. Retry in a moment and you will get the code entry page.'
    : 'On the computer running DSH, open Settings → Remote Access and copy the current Remote Access URL (the one carrying the ticket), or set an access code there — then you can open the bare address and type the code.';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Remote Access · New ticket required</title><style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f1115;color:#e8eaed;
font:15px/1.65 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(94vw,420px);padding:22px 22px 18px;border-radius:14px;background:#171a21;box-shadow:0 8px 32px #0006}
h1{margin:0 0 10px;font-size:17px;font-weight:600}
p{margin:0 0 12px}
code{font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:#0f1115;padding:1px 5px;border-radius:4px}
ol{margin:0;padding-left:1.25em}
li{margin:0 0 6px}
.hint{margin-top:14px;font-size:12.5px;opacity:.65;word-break:break-all}
a{color:#60a5fa}
</style></head><body><main>
<h1>This visit could not be verified</h1>
<p>${reason}</p>
<p>What to do next:</p>
<ol>
  <li>${how}</li>
  <li>Do not reuse URLs from older tabs; open the one you just copied.</li>
</ol>
<p class="hint">Status file (this machine): <code>${escapeHtml(statusPath || '<DSH_HOME>/remote-access-url.txt')}</code><br>
This page is generated by dsh-plugin-remote-access. It only explains what happened; it does not authorize any request.</p>
<p><a href="/">Try again</a></p>
</main></body></html>`;
}


/** 读一个小请求体（解锁表单，限 2KB） */
function readSmallBody(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return; // keep draining, so the caller can still write a clean reply
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function upstreamHeaders(headers, up, cfg, peer) {
  const h = { ...headers };
  if (cfg.rewriteHost) {
    const scheme = up.protocol === 'https:' ? 'https' : 'http';
    h.host = `${up.host}:${up.port}`;
    // Origin 带协议：DSH 0.2.1 的 Host/Origin 栅栏会比较它，写错协议与没改写一样会被拒
    if (h.origin !== undefined) h.origin = `${scheme}://${up.host}:${up.port}`;
  }
  if (cfg.forwardClientHeaders) {
    // We are the first hop: a client-supplied X-Forwarded-For would be a claim, not a fact.
    h['x-forwarded-for'] = peer;
    h['x-forwarded-proto'] = up.protocol === 'https:' ? 'https' : 'http';
  } else {
    delete h['x-forwarded-for'];
    delete h['x-forwarded-proto'];
  }
  return h;
}

// ---------------------------------------------------------------- 手机端缓存策略
//
// 缓存本体在**手机**的 WebView 里，宿主一个字节的大文件都不落盘。这里只做两件事：
//   1. 把响应头喂对：上游什么都不发的那些静态资源，由我们补上新鲜期与（弱）校验器；
//   2. 替手机判定条件请求：手机带我们自己发的校验器回来时，只做一次「响应头 + 首/尾片段」的核对，
//      对得上就回 304（零字节），对不上才把新的一份发过去。
//
// 为什么坚持不落盘、也不读宿主文件系统：资源可能在任何盘、任何路径上（非默认目录、多个 Windows
// 用户各自的空间、用软/硬链接搭出来的共用目录）。判定只看「URL（剔除 token）」与上游给的响应头，
// 上述这些形态对我们就是透明的，也不会出现「A 用户缓存被 B 用户读到」。缓存满了不归我们管：
// Chromium 的 HTTP 缓存自己 LRU 淘汰，被淘汰的代价只是重新下载一次。
//
// 三类资源的通用判据（不认任何插件名、不认路径前缀）：
//   · 内容寻址（URL 里真有内容哈希）→ immutable，一年不重取；
//   · 上游已给 ETag/Last-Modified  → 只补新鲜期，校验器仍由上游回答；
//   · 上游什么都没给（壁纸就是这类）→ 新鲜期内一次请求都不发；过期后由我们用首/尾片段指纹核对。

const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
/** stale-while-revalidate：过期后先出旧的、后台再去核对，手机端不会看到等待 */
const CACHE_SWR_SECONDS = 12 * 3600;
/** 上游临时出错时，允许多久之内继续用手上这份 */
const CACHE_STALE_IF_ERROR_SECONDS = 86400;
/** 小于这个大小的响应直接缓冲整份算 sha256（精确校验器），不发探针 */
const CACHE_INLINE_MAX_BYTES = 256 * 1024;
/** 大资源只取首/尾各这么多字节做指纹 —— 不整份哈希 */
const CACHE_PROBE_BYTES = 64 * 1024;
/** application/octet-stream 这类「不知道是什么」的，小文件一律不缓存（多半是接口）*/
const CACHE_BINARY_MIN_BYTES = 64 * 1024;
/** 我们自己铸的校验器前缀：认得出它，才知道这个条件请求该由我们回答（而不是转给上游） */
const CACHE_ETAG_PREFIX = 'dshra-';

/** 短哈希：只用于指纹，不做安全用途 */
function shortHash(value, chars) {
  return createHash('sha256').update(value).digest('hex').slice(0, chars);
}

/**
 * URL 里的内容标识（没有就返回空串 = 不能按 immutable 处理）。
 *
 * 三种通用形态，都不认识具体插件：
 *   · `?rev=<hash>` —— DSH 插件包的产物修订号（由 size+mtime+ctime 推出，同一 URL ⇒ 同一份字节）；
 *   · `index-5SrrfWpU.js` 这类哈希文件名（Vite 产物）；
 *   · URL 里出现 64 位十六进制（内容寻址的附件 id 等）。
 * 判据刻意收紧：文件名段必须带哈希形态（同时含字母与数字、8–32 位），免得把 `client.js`、
 * `long-name.js` 这种普通名字当成内容哈希 —— 那会把可变的资源钉死一年。
 */
export function contentRevOf(rawUrl) {
  const url = String(rawUrl ?? '');
  if (!url) return '';
  const rev = /[?&]rev=([A-Za-z0-9._-]{8,})/.exec(url);
  if (rev) return `rev:${rev[1]}`;
  const sha = /(?:^|[^0-9a-f])([0-9a-f]{64})(?:[^0-9a-f]|$)/.exec(url);
  if (sha) return `sha:${sha[1]}`;
  const path = url.split(/[?#]/)[0];
  for (const segment of path.split('/')) {
    const named = /^.*?[-.]([A-Za-z0-9_-]{8,32})\.([A-Za-z0-9]{1,6})$/.exec(segment);
    if (!named) continue;
    const hash = named[1];
    if (/[0-9]/.test(hash) && /[A-Za-z]/.test(hash)) return `name:${hash}`;
  }
  return '';
}

/** 静态资源类型：只有这些「可共享的静态产物」才值得我们补缓存头，HTML / 接口一律不碰 */
export function staticKindOf(contentType) {
  const ct = String(contentType ?? '').toLowerCase().split(';')[0].trim();
  if (!ct) return '';
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return 'media';
  if (ct.startsWith('font/') || ct.startsWith('application/font') || ct === 'application/vnd.ms-fontobject') return 'font';
  if (ct === 'text/css' || ct === 'text/javascript' || ct === 'application/javascript' || ct === 'application/wasm') return 'text';
  if (ct === 'application/octet-stream') return 'binary';
  if (ct === 'application/json' || ct === 'application/manifest+json') return 'json';
  return '';
}

/** If-None-Match 可能是列表；统一剥掉 W/ 与引号再比 */
export function etagTokensOf(value) {
  return String(value ?? '')
    .split(',')
    .map((piece) => piece.trim().replace(/^W\//i, ''))
    .filter(Boolean);
}

/** 这个条件请求用的是不是我们自己铸的校验器 */
export function isOwnEtag(value) {
  return etagTokensOf(value).some((token) => token.startsWith(`"${CACHE_ETAG_PREFIX}`));
}

/** 首/尾片段指纹：长度 + 类型 + 首片段 + 尾片段（不整份哈希） */
export function fingerprintEtagOf({ len, ct, head, tail }) {
  const parts = [Number.isFinite(len) ? String(len) : '-', shortHash(String(ct ?? ''), 8)];
  if (head) parts.push(shortHash(head, 16));
  if (tail) parts.push(shortHash(tail, 16));
  return `W/"${CACHE_ETAG_PREFIX}${parts.join('-')}"`;
}

/** 小资源：缓冲整份后算出的精确校验器（与指纹同一个前缀，比较时是同一个族） */
export function inlineEtagOf(len, ct, body) {
  return `W/"${CACHE_ETAG_PREFIX}${Number(len)}-${shortHash(String(ct ?? ''), 8)}-${shortHash(body, 16)}"`;
}

/** 给这类资源用的新鲜期头（T2/T3 共用；private：不许任何共享缓存留存 —— 多半是用户自己的东西） */
function ttlHeaderOf(plan) {
  const scope = plan.scope === 'public' ? 'public' : 'private';
  return `${scope}, max-age=${plan.ttlSeconds}, stale-while-revalidate=${CACHE_SWR_SECONDS}, stale-if-error=${CACHE_STALE_IF_ERROR_SECONDS}`;
}

/**
 * 「上游明说 no-store，但这是个大静态媒体」时由用户显式接管的方案（默认关，见 cacheOverrideNoStore）。
 * 只碰图片 / 音频 / 视频 / 字体 —— JSON、无类型二进制、文本一概不碰（那是接口与代码）。
 *
 * ⚠️ **刻意不要求 content-length**：壁纸那种抓帧是 `createReadStream` 直接 pipe 出去的（分块传输、
 * 没有长度头），上一版就是因为卡了长度而**一次都没生效**。大小改由探针读到的首段判定：
 * 探针拿到不足 64 KB 且总长确定 → 当作实时小端点，不缓存；超过 64 KB 或长度未知 → 按大媒体处理。
 */
export function cacheOverridePlan(url, headers, ttlSeconds) {
  const kind = staticKindOf(headers['content-type']);
  if (!['image', 'media', 'font'].includes(kind)) return null;
  const len = Number(headers['content-length']);
  const size = Number.isFinite(len) && len >= 0 ? len : NaN;
  const cc = String(headers['cache-control'] ?? '').toLowerCase();
  return { mode: 'override', kind, size, ttlSeconds, scope: cc.includes('public') ? 'public' : 'private' };
}

/**
 * 这个响应为什么没带缓存口径 —— 只给「大且没带」的那些写一句人话，进流量账。
 * 排查时最有用的就是这一列：看到「带 Range 的分段请求」就知道浏览器永远不会缓存它。
 */
export function cacheSkipReason({ url, status, method, headers, cfg, range }) {
  if (range !== undefined && range !== null) {
    return `Ranged request (${String(range).slice(0, 24)}; browsers do not cache 206)`;
  }
  if (!cfg || cfg.cacheEnabled === false) return 'Cache master switch is off';
  if (String(method ?? 'GET').toUpperCase() !== 'GET') return `${String(method ?? '').toUpperCase()} request`;
  if (Number(status) !== 200) return `HTTP ${status}`;
  const h = headers ?? {};
  if (h['set-cookie'] !== undefined) return 'Carries Set-Cookie';
  const cc = String(h['cache-control'] ?? '').toLowerCase();
  if (cc.includes('no-store')) return 'Upstream sent no-store';
  if (cc.includes('no-cache')) return 'Upstream sent no-cache';
  if (cc.includes('max-age')) return 'Upstream already set freshness (passed through)';
  const rev = contentRevOf(url);
  const kind = staticKindOf(h['content-type']);
  const len = Number(h['content-length']);
  const size = Number.isFinite(len) && len >= 0 ? len : NaN;
  if (!kind && !rev) return `Type not on the allowlist (${String(h['content-type'] ?? 'no content-type').split(';')[0]})`;
  if (kind === 'json' && !rev) return 'JSON, not content-addressed';
  if (kind === 'binary' && !rev && !(size >= CACHE_BINARY_MIN_BYTES)) return 'Small unknown binary';
  return 'Other';
}

/**
 * 给一个「将要发给手机」的响应决定缓存口径。返回 null = 一个字都不改（不在白名单、或上游已有自己的口径）。
 * 纯粹的头部判断：不看盘、不看路径、不看插件名。
 */
export function cachePlanOf({ url, status, method, headers, cfg }) {
  if (!cfg || cfg.cacheEnabled === false) return null;
  if (String(method ?? 'GET').toUpperCase() !== 'GET') return null;
  if (Number(status) !== 200) return null;
  const h = headers ?? {};
  if (h['set-cookie'] !== undefined) return null;
  const cc = String(h['cache-control'] ?? '').toLowerCase();
  const ttlSeconds = Math.max(60, Math.round(Number(cfg.cacheTtlMinutes ?? 10) * 60));
  // 上游明确说「别存」「每次都得问」→ **默认尊重它**（壁纸插件对实时抓帧/预览族就是这么写的）。
  // 但「大静态媒体」允许由用户显式接管（默认关）：那种资源一取就是几 MB，而它其实很少变。
  if (cc.includes('no-store') || cc.includes('no-cache')) {
    return cfg.cacheOverrideNoStore === true ? cacheOverridePlan(url, h, ttlSeconds) : null;
  }
  const vary = String(h['vary'] ?? '').toLowerCase();
  if (/(^|[,\s])(\*|cookie|authorization)([,\s]|$)/.test(vary)) return null;
  // 上游自己给了新鲜期（immutable / max-age / must-revalidate）→ 那是它的口径，不插手
  if (cc.includes('max-age')) return null;
  const rev = contentRevOf(url);
  const kind = staticKindOf(h['content-type']);
  const rawLen = Number(h['content-length']);
  const size = Number.isFinite(rawLen) && rawLen >= 0 ? rawLen : NaN;
  if (!kind && !rev) return null;
  // 接口多半是 json / 未知二进制：只有内容寻址（静态产物）才敢碰
  if (kind === 'json' && !rev) return null;
  if (kind === 'binary' && !rev && !(size >= CACHE_BINARY_MIN_BYTES)) return null;
  const scope = cc.includes('public') ? 'public' : 'private';
  if (rev) return { mode: 'immutable', kind, size, ttlSeconds, scope, rev };
  if (h.etag !== undefined || h['last-modified'] !== undefined) {
    return { mode: 'validated', kind, size, ttlSeconds, scope };
  }
  return { mode: 'fingerprint', kind, size, ttlSeconds, scope };
}

/** 这次会话里的缓存计数：只用于状态文件与设置页那行自检，不落盘 */
export function createCacheStats() {
  return { immutable: 0, validated: 0, ttl: 0, notModified: 0, inline: 0, probe: 0, probeFail: 0, override: 0, recent: [] };
}

/** 记一笔决策（设置页与状态文件里能看到「这条 URL 被判成哪一类」）*/
export function noteCacheDecision(stats, url, kind) {
  if (!stats || !kind) return;
  stats.recent.push({ at: new Date().toISOString(), kind, url: String(url ?? '').slice(0, 200) });
  if (stats.recent.length > 8) stats.recent.splice(0, stats.recent.length - 8);
}

// ---------------------------------------------------------------- 流量账（只给人看，不落盘）
//
// 为什么必须有它：组合包（`/plugins/??…&rev=…`）那类响应是 **DSH 自己发的 immutable**，按「尊重上游」
// 的原则我们一个字都不改 —— 于是「我们加了什么头」的计数**看不见它们**，而它们正是十几 MB 的大头。
// 所以这里按 URL 记**字节数**，不管我们插没插手：谁在重传、重传了多少，一眼能看出来。
//
// 上限固定（最多 200 个键）、只聚合到路径（丢掉查询串）、只进内存 —— 这是排查用的账本，不是监控系统。

const TRAFFIC_KEYS_MAX = 200;

export function createTrafficStats() {
  return { since: Date.now(), totalIn: 0, totalOut: 0, wsIn: 0, wsOut: 0, uncachedOut: 0, rows: new Map() };
}

/**
 * 记一笔流量。
 * @param cached 这一份响应带没带缓存口径（我们补的、或上游本来就有的）——没带的就是「下次还会重传」的
 */
export function noteTraffic(stats, key, inBytes = 0, outBytes = 0, cached = true, reason = '') {
  if (!stats || !key) return;
  stats.totalIn += inBytes;
  stats.totalOut += outBytes;
  if (!cached) stats.uncachedOut += outBytes;
  let row = stats.rows.get(key);
  if (!row) {
    if (stats.rows.size >= TRAFFIC_KEYS_MAX) {
      // 满了就丢最小的一行（排查用，丢谁都不影响结论）
      let smallest = null;
      for (const [k, v] of stats.rows) {
        if (smallest === null || v.out < stats.rows.get(smallest).out) smallest = k;
      }
      if (smallest !== null) stats.rows.delete(smallest);
    }
    row = { hits: 0, in: 0, out: 0, cached: 0, reason: '' };
    stats.rows.set(key, row);
  }
  row.hits += 1;
  row.in += inBytes;
  row.out += outBytes;
  if (cached) row.cached += 1;
  // 只给「大且没带缓存口径」的留一句原因：这是排查时唯一能直接读懂的一列
  if (!cached && reason && outBytes >= 64 * 1024) row.reason = String(reason).slice(0, 80);
}

/** 给状态文件 / 设置页用的一份快照：按送出字节从多到少排，最多 top 条 */
export function trafficView(stats, top = 8) {
  const rows = [...(stats?.rows ?? new Map()).entries()]
    .map(([key, v]) => ({ key, ...v }))
    .sort((a, b) => b.out - a.out)
    .slice(0, top);
  return {
    since: stats?.since ?? 0,
    totalIn: stats?.totalIn ?? 0,
    totalOut: stats?.totalOut ?? 0,
    wsIn: stats?.wsIn ?? 0,
    wsOut: stats?.wsOut ?? 0,
    uncachedOut: stats?.uncachedOut ?? 0,
    top: rows,
  };
}

/** 清零（复现「退出重进」这类问题时先清一次，再看这一轮花了多少） */
export function resetTraffic(stats) {
  if (!stats) return;
  stats.since = Date.now();
  stats.totalIn = 0;
  stats.totalOut = 0;
  stats.wsIn = 0;
  stats.wsOut = 0;
  stats.uncachedOut = 0;
  stats.rows.clear();
}

/** 人看的字节数 */
export function humanBytes(value) {
  const n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

// ---------------------------------------------------------------- 待答选择（安卓外壳的状态栏通知）

/** 桌面窗口可见性报告多久算过期：页面心跳 25s，而后台窗口的定时器会被系统节流，所以留足余量 */
const DESKTOP_FRESH_MS = 150000;
/** 一条通知里最多带几个选项标签（多了状态栏也显示不下） */
const MAX_OPTION_LABELS = 4;

/** 掐成一行短文本：通知里不需要换行，也不该把整篇计划塞进状态栏 */
function notifyText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

/**
 * 把一轮结束时的错误翻成一句人话（通知里就靠这一句让人知道该干什么）。
 *
 * 依据是 **DSH 自己的错误码**（`dsh-llm` / `dsh-llm-deepseek` 里那些字面量），不是猜的：
 *   MALFORMED_RESPONSE（模型输出格式错，常伴随 JSON 解析失败）、QUOTA / ACCOUNT_QUOTA（余额 / 额度）、
 *   AUTH / INVALID_CREDENTIAL（凭据失效）、RATE_LIMIT（限流）、CONTEXT_WINDOW_EXCEEDED（上下文超长）、
 *   SERVER（上游 5xx）、EMPTY_RESPONSE（空回复）；网络那一族看 Node 的 errno。
 * 认不出来就退到错误本身那句话 —— 宁可原文，也不编一个假分类。
 */
export function describeAgentError(error) {
  const code = String(error?.code ?? error?.errno ?? '').toUpperCase();
  const name = String(error?.name ?? '');
  const message = String(error?.message ?? error ?? '');
  const hay = `${code} ${name} ${message}`.toUpperCase();
  const has = (...needles) => needles.some((needle) => hay.includes(needle));
  if (has('MALFORMED_RESPONSE', 'INVALID_JSON', 'JSONDECODE', 'UNEXPECTED_TOKEN', 'PARSE')) {
    return { reason: 'Bad model output format', detail: notifyText(message || 'The model returned invalid JSON / an unexpected structure', 160) };
  }
  if (has('ACCOUNT_QUOTA', 'QUOTA', 'INSUFFICIENT', 'BALANCE', '402')) {
    return { reason: 'Insufficient balance / quota', detail: notifyText(message || 'Your account balance or quota is used up; top up on the account page or switch to another model', 160) };
  }
  if (has('ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'FETCH FAILED', 'SOCKET HANG UP', 'UND_ERR', 'NETWORK')) {
    return { reason: 'Network unreachable', detail: notifyText(message || 'Cannot reach the model service: check the network / proxy / local gateway', 160) };
  }
  if (has('RATE_LIMIT', 'TOO MANY REQUESTS', '429')) {
    return { reason: 'Rate limited', detail: notifyText(message || 'Too many requests, so it was rate limited; it will retry automatically later', 160) };
  }
  if (has('AUTH', 'INVALID_CREDENTIAL', 'UNAUTHORIZED', 'SESSION_EXPIRED', '401', '403')) {
    return { reason: 'Credentials expired', detail: notifyText(message || 'Login credentials are invalid or expired: sign in again / switch API key', 160) };
  }
  if (has('CONTEXT_WINDOW_EXCEEDED', 'TOO MANY TOKENS', 'CONTEXT')) {
    return { reason: 'Context too long', detail: notifyText(message || 'This turn exceeded the model context window: compact the session or start a new one', 160) };
  }
  if (has('EMPTY_RESPONSE')) {
    return { reason: 'Empty model response', detail: notifyText(message || 'The model returned nothing this time; a retry usually fixes it', 160) };
  }
  if (has('SERVER', 'BAD GATEWAY', '502', '503', '504')) {
    return { reason: 'Model server error', detail: notifyText(message || 'Upstream service returned 5xx: retry later', 160) };
  }
  return { reason: 'Error', detail: notifyText(message || 'This turn ended with an error (see the DSH logs on the desktop for details)', 160) };
}

/**
 * 「待答选择 + 一轮结束」中心：把宿主里正在等用户回答的提问、以及最近一次「跑完了 / 出错了」
 * 记成一份可轮询的状态。
 *
 * 四件事都在这里：
 *   1. track() —— 模型提问时（user-questions/request 瀑布）记一条，瀑布结束/被中止时清掉；
 *   2. reportFinish() —— 一轮结束（正常或异常）时记一条（只留最近一条，带自增 id 供外壳去重）；
 *   3. reportDesktop() —— 本机 DSH 页面回报「窗口可见吗」，用来判断电脑前有没有人看着；
 *   4. subscribe() —— 给长轮询用：状态一变就叫醒所有挂着的请求。
 *
 * rev 是给长轮询用的版本号：外壳带着上次的 rev 来问，一样就挂住等变化，不一样就立刻回。
 * 「结束」也要推 rev —— 不然外壳得等下一次轮询周期才知道跑完了（那就不是通知，是延迟）。
 */
export function createChoiceCenter(now = () => Date.now()) {
  /** id → 一条待答选择（id 用工具调用的 callId，同一批提问不会重复记） */
  const pending = new Map();
  const waiters = new Set();
  let rev = 0;
  let desktopVisible = null; // null = 还没收到过任何回报
  let desktopAt = 0;
  let seq = 0;
  /** 最近一次「一轮结束」（正常或出错）——只留一条；外壳按 id 去重 */
  let finish = null;
  let finishSeq = 0;
  /** 外壳最近一次自报的通知环境（App 版本 / 通知开没开 / 通道重要性），以及去重用的指纹 */
  let phoneSeen = null;
  let phoneLine = '';
  /** 本实例标记：见 view() 里那段「为什么光用 id 不行」 */
  const bootId = Math.random().toString(36).slice(2, 10);

  function wake() {
    if (waiters.size === 0) return;
    const list = [...waiters];
    waiters.clear();
    for (const fn of list) {
      try { fn(); } catch { /* 等待者自己的连接已经断了，随它去 */ }
    }
  }

  function bump() {
    rev += 1;
    wake();
  }

  /**
   * 记一条待答选择，返回清除函数（幂等）。
   * request 是 AskUserQuestionRequestEvent：questions 至少一条；wait.callId 有就用它当 id。
   */
  function track(request) {
    const questions = Array.isArray(request?.questions) ? request.questions : [];
    if (questions.length === 0) return () => {};
    const callId = request?.wait?.callId;
    const id = callId === undefined || callId === null ? `q${++seq}` : String(callId);
    const first = questions[0] ?? {};
    pending.set(id, {
      id,
      at: now(),
      header: notifyText(first.header, 80),
      question: notifyText(first.question, 300),
      options: (Array.isArray(first.options) ? first.options : [])
        .map((option) => notifyText(option?.label, 60))
        .filter(Boolean)
        .slice(0, MAX_OPTION_LABELS),
      count: questions.length,
      timed: request?.wait?.timed === true,
    });
    bump();
    let cleared = false;
    const clear = () => {
      if (cleared) return;
      cleared = true;
      if (pending.delete(id)) bump();
    };
    try { request?.signal?.addEventListener?.('abort', clear, { once: true }); } catch { /* 没有 signal 就靠瀑布结束 */ }
    return clear;
  }

  /**
   * 记一条「等你批准」。approval/request 的载荷只有 agent 与 callId，
   * 我们**不读**工具参数（锁屏上不该出现命令原文），只写一句人话。
   */
  function trackApproval(request) {
    const callId = request?.callId;
    const id = callId === undefined || callId === null ? `a${++seq}` : `a${String(callId)}`;
    let session = '';
    try {
      const title = request?.agent?.session?.title;
      session = typeof title === 'string' ? title.trim() : '';
    } catch { /* 取不到就用通用文案 */ }
    pending.set(id, {
      id,
      at: now(),
      header: 'Approval needed',
      question: session
        ? `"${session}" is waiting for your approval. Open DSH to allow or deny.`
        : 'A tool is waiting for your approval. Open DSH to allow or deny.',
      options: [],
      count: 1,
      timed: false,
    });
    bump();
    let cleared = false;
    const clear = () => {
      if (cleared) return;
      cleared = true;
      if (pending.delete(id)) bump();
    };
    try { request?.signal?.addEventListener?.('abort', clear, { once: true }); } catch { /* 没有 signal 就靠瀑布结束 */ }
    return clear;
  }

  /**
   * 记一条「一轮结束」。
   *
   * 只留最近一条：这是**通知**，不是日志 —— 手机只该为最新那次响一声。
   * id 自增，外壳按它去重（同一条不重复弹；新的一条算新通知，横幅才会重新弹一次）。
   *
   * @param detail `{ ok, reason, message, ms }`：ok=false 表示异常结束，reason 是人话分类
   */
  function reportFinish(detail) {
    const info = detail && typeof detail === 'object' ? detail : {};
    finishSeq += 1;
    finish = {
      id: finishSeq,
      at: now(),
      ok: info.ok !== false,
      reason: notifyText(info.reason, 40),
      message: notifyText(info.message, 200),
      title: notifyText(info.title, 80),
      ms: Number.isFinite(info.ms) ? Number(info.ms) : 0,
    };
    bump();
    return finish;
  }

  /** 本机页面回报窗口可见性；报告过期（页面关了 / 电脑那边没在跑）时按「不可见」处理 */
  function reportDesktop(visible) {
    const next = visible === true;
    const changed = desktopVisible !== next;
    desktopVisible = next;
    desktopAt = now();
    if (changed) bump();
  }

  function desktopView() {
    const known = desktopAt > 0 && now() - desktopAt < DESKTOP_FRESH_MS;
    return { known, visible: known && desktopVisible === true, at: desktopAt };
  }

  /**
   * 外壳自报的「它那边的通知环境」：App 版本、通知开没开、「模型提问」通道的重要性。
   *
   * 为什么要让手机报上来：**「通知发出来了但不弹横幅」这种问题发生在手机那一端**，
   * 宿主和网页都看不见 —— 而设置页底部那行自检正是回答它的地方。报上来还顺带解决另一件事：
   * 一眼能看出手机上跑的 APK 到底是哪一版（「我装了新版」与「装上了」并不总是一回事）。
   * 注意**不要**因为这份报告去动 rev：外壳每次轮询都会报一次，动 rev 就成了自己叫醒自己的死循环。
   */
  function reportPhone(report) {
    if (!report || !report.app) return false;
    const line = `${report.app}|${report.notifications}|${report.importance}|${report.importanceFinish}`;
    const changed = line !== phoneLine;
    phoneLine = line;
    phoneSeen = { ...report, at: now() };
    return changed;
  }

  /** 给外壳的那份 JSON：外壳看 pending / finish / desktop.visible；phone 是它自己报上来的回显 */
  function view(cfg) {
    return {
      ok: true,
      rev,
      at: now(),
      // 本实例的标记（每次 apply 都换一个）：外壳用它 + finish.id 组成去重键 ——
      // 光用 id 不行：DSH 重启后 id 从 1 重新数，外壳会误以为「这条又变新了」而重复提醒。
      boot: bootId,
      enabled: cfg?.notifyOnChoice !== false,
      enabledFinish: cfg?.notifyOnFinish !== false,
      onlyWhenWindowHidden: cfg?.notifyOnlyWhenWindowHidden !== false,
      desktop: desktopView(),
      phone: phoneSeen,
      pending: [...pending.values()].sort((a, b) => a.at - b.at),
      finish,
    };
  }

  return {
    track,
    trackApproval,
    reportFinish,
    reportDesktop,
    reportPhone,
    phone: () => phoneSeen,
    finish: () => finish,
    view,
    desktopView,
    rev: () => rev,
    pendingCount: () => pending.size,
    subscribe(fn) {
      waiters.add(fn);
      return () => waiters.delete(fn);
    },
  };
}

// ---------------------------------------------------------------- 回环镜像监听
//
// The remote entry fronts one upstream (the DSH UI). A loopback link needs a different
// upstream, so it gets a listener of its own. Two properties matter:
//   * it keeps the target's real paths (`/src/main.tsx`, `/@vite/client`), because the
//     browser treats the mirror as the page's own origin;
//   * it is gated by a cookie minted only through the (already gated) remote entry, so a
//     port is not reachable simply because the plugin is on.
// The cookie is bound to one scheme+port, so a token for 5173 cannot open 8080.

/** Replace the target's own origin in a header value (Location, Referer) with the mirror's. */
function rewriteToMirrorOrigin(value, target, mirrorOrigin) {
  const text = String(value ?? '');
  if (!text) return text;
  const origins = [
    `${target.protocol}//${target.host}:${target.port}`,
    `${target.protocol}//${target.host === '127.0.0.1' ? 'localhost' : '127.0.0.1'}:${target.port}`,
  ];
  for (const origin of origins) {
    if (text.startsWith(origin)) return mirrorOrigin + text.slice(origin.length);
  }
  return text;
}

/**
 * Cookies forwarded to the target.
 *
 * Cookies are scoped by **host**, not by port, so the browser sends every cookie this host
 * holds to a mirror origin too — including the unlock cookie and DSH's session cookies.
 * Those are credentials for the remote entry, never for a local service: strip them.
 */
function withoutLoopCookie(header) {
  return String(header ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (part === '') return false;
      const at = part.indexOf('=');
      const name = (at < 0 ? part : part.slice(0, at)).trim().toLowerCase();
      if (name === LOOP_COOKIE.toLowerCase()) return false;
      if (name === UNLOCK_COOKIE.toLowerCase()) return false;
      if (name.startsWith('dsh-auth-')) return false;
      return true;
    })
    .join('; ');
}

function loopForwardHeaders(headers, target, peer) {
  const h = { ...headers };
  for (const name of HOP_BY_HOP) delete h[name];
  const scheme = target.protocol === 'https:' ? 'https' : 'http';
  h.host = `${target.host}:${target.port}`;
  if (h.origin !== undefined) h.origin = `${scheme}://${target.host}:${target.port}`;
  if (h.referer !== undefined) {
    try {
      const ref = new URL(String(h.referer));
      h.referer = `${scheme}://${target.host}:${target.port}${ref.pathname}${ref.search}`;
    } catch { delete h.referer; }
  }
  const cookies = withoutLoopCookie(headers.cookie);
  if (cookies) h.cookie = cookies;
  else delete h.cookie;
  h['x-forwarded-for'] = peer;
  h['x-forwarded-proto'] = target.protocol === 'https:' ? 'https' : 'http';
  return h;
}

/**
 * Headers for an upgrade handshake. `loopForwardHeaders` removes hop-by-hop headers, and
 * `Connection`/`Upgrade` are exactly that — but an upgrade request needs them back, plus
 * every header the client named in `Connection`.
 */
function loopUpgradeHeaders(headers, target, peer) {
  const h = loopForwardHeaders(headers, target, peer);
  const listed = String(headers.connection ?? '').split(',');
  for (const raw of listed) {
    const name = raw.trim().toLowerCase();
    if (!name || name === 'close' || name === 'keep-alive') continue;
    if (headers[name] !== undefined) h[name] = headers[name];
  }
  h.connection = 'Upgrade';
  if (headers.upgrade !== undefined) h.upgrade = headers.upgrade;
  return h;
}

/**
 * One mirror listener for one loopback target.
 *
 * @param addr      interface to bind (the address the page is already using)
 * @param cfg       current config
 * @param target    `{ protocol, host, port }` — always a loopback literal
 * @param note      logger
 * @param hooks     `{ allowed(peer), touch(), handshake(req,res), authorized(req), onListening(port), onError(err) }`
 * @returns the server (already listening or about to)
 */
function startLoopMirror(addr, cfg, target, note, hooks) {
  const mirrorOriginOf = (req) => `http://${String(req.headers.host ?? `${addr}:${target.port}`)}`;
  // One keep-alive pool per mirror, destroyed with it: a pooled socket to the target must
  // not outlive the mirror (and must not keep the target's server from closing in tests).
  const secure = target.protocol === 'https:';
  const agent = secure
    ? new https.Agent({ keepAlive: true, rejectUnauthorized: false })
    : new http.Agent({ keepAlive: true });
  const fail = (res, code, text) => {
    try {
      // 头已经发出去了就不能再写状态行：把这条残缺响应掐掉，让浏览器自己重试
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
    } catch { /* 下游已经断了 */ }
  };

  const handle = (req, res) => {
    try {
      const peer = bareIp(req.socket.remoteAddress);
      if (!hooks.allowed(peer)) {
        note('debug', `Loopback mirror: rejected ${peer} → 403`);
        fail(res, 403, '403 forbidden: peer not allowed\n');
        return;
      }
      let pathname = '/';
      try {
        pathname = normalizedPathOf(req.url);
      } catch {
        fail(res, 400, '400 bad request\n');
        return;
      }
      if (pathname === LOOP_OPEN_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
        hooks.handshake(req, res);
        return;
      }
      if (!hooks.authorized(req)) {
        fail(res, 401, '401 unauthorized: open this link again from the DSH page\n');
        return;
      }
      // 活跃使用不等于「刚发过牌」：页面每取一个资源都算一次，否则用着用着就被空闲清理关掉
      try { hooks.touch?.(); } catch { /* 忽略 */ }

      const headers = loopForwardHeaders(req.headers, target, peer);
      const request = (secure ? https : http).request({
        host: target.host,
        port: target.port,
        method: req.method,
        path: req.url,
        headers,
        agent,
        timeout: cfg.timeoutMs > 0 ? cfg.timeoutMs : 0,
        ...(secure ? { rejectUnauthorized: false } : {}),
      }, (upRes) => {
        try { upRes.socket?.setTimeout?.(0); } catch { /* 没有 socket 就算了 */ }
        const out = { ...upRes.headers };
        for (const name of HOP_BY_HOP) delete out[name];
        const mirrorOrigin = mirrorOriginOf(req);
        if (out.location !== undefined) out.location = rewriteToMirrorOrigin(out.location, target, mirrorOrigin);
        // The handshake token never reaches the target page as a Referer.
        out['referrer-policy'] = 'no-referrer';
        res.writeHead(upRes.statusCode ?? 502, out);
        // pipeline, not pipe: when the target dies mid-body the phone's response must be
        // destroyed too, or the request hangs with no end and no error (the main proxy hit
        // exactly this and switched to pipeline for the same reason).
        pipeline(upRes, res, (err) => {
          if (err) {
            note('debug', `Loopback mirror ${target.port}: response aborted (${err?.message})`);
            try { res.destroy(); } catch { /* 已经断了 */ }
          }
        });
      });
      request.on('timeout', () => request.destroy(new Error('timeout waiting for the local service')));
      request.on('error', (err) => {
        note('debug', `Loopback mirror ${target.port}: ${err?.message}`);
        fail(res, 502, `502 bad gateway: nothing answered on 127.0.0.1:${target.port}\n`);
      });
      res.on('close', () => { try { request.destroy(); } catch { /* 已经断了 */ } });
      req.pipe(request);
    } catch (err) {
      note('error', `Loopback mirror exception (caught): ${err?.stack ?? err}`);
      fail(res, 500, '500 internal proxy error\n');
    }
  };

  const server = http.createServer(handle);
  // Destroying the pool cannot wait for 'close': a free keep-alive socket keeps the server
  // open, so 'close' would never fire. closeMirror calls this before server.close().
  server.raDispose = () => { try { agent.destroy(); } catch { /* 忽略 */ } };
  server.on('close', () => { try { agent.destroy(); } catch { /* 忽略 */ } });
  // Mirrors are part of the same surface, so the connection cap and the WebSocket switch
  // apply to them exactly as they do to the main listener.
  if (Number.isInteger(cfg.maxConnections) && cfg.maxConnections > 0) {
    server.maxConnections = cfg.maxConnections;
  }
  server.on('upgrade', (req, socket, head) => {
    try {
      if (cfg.allowWebSocket === false) {
        try { socket.destroy(); } catch { /* 已经断了 */ }
        return;
      }
      const peer = bareIp(socket.remoteAddress);
      if (!hooks.allowed(peer) || !hooks.authorized(req)) {
        try { socket.destroy(); } catch { /* 已经断了 */ }
        return;
      }
      try { hooks.touch?.(); } catch { /* 忽略 */ }
      const headers = loopUpgradeHeaders(req.headers, target, peer);
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        raw += `${k}: ${Array.isArray(v) ? v.join(', ') : v}\r\n`;
      }
      raw += '\r\n';
      const onConnect = (up) => {
        try {
          up.write(raw);
          if (head && head.length) up.write(head);
          socket.pipe(up);
          up.pipe(socket);
        } catch (err) {
          note('error', `Loopback mirror upgrade (caught): ${err?.stack ?? err}`);
          try { up.destroy(); } catch { /* 已经断了 */ }
          try { socket.destroy(); } catch { /* 已经断了 */ }
        }
      };
      const up = target.protocol === 'https:'
        ? tls.connect({ host: target.host, port: target.port, rejectUnauthorized: false }, () => onConnect(up))
        : net.connect(target.port, target.host, () => onConnect(up));
      up.on('error', () => { try { socket.destroy(); } catch { /* 已经断了 */ } });
      socket.on('error', () => { try { up.destroy(); } catch { /* 已经断了 */ } });
      // A destroyed downstream socket does not emit 'error'; without these, the upstream
      // leg to the target would stay open (and keep the target's server up) after the page
      // closes its connection.
      socket.on('close', () => { try { up.destroy(); } catch { /* 已经断了 */ } });
      up.on('close', () => { try { socket.destroy(); } catch { /* 已经断了 */ } });
    } catch (err) {
      note('error', `Loopback mirror upgrade exception (caught): ${err?.stack ?? err}`);
      try { socket.destroy(); } catch { /* 已经断了 */ }
    }
  });
  /**
   * Bind on the target's own port number when possible: the mirror origin then differs from
   * the desk origin only in the host, so links inside the page keep working untouched.
   * A port already taken on this interface falls back to a free one.
   */
  let fellBack = false;
  server.on('error', (err) => {
    if (!fellBack && err?.code === 'EADDRINUSE' && target.port !== 0) {
      fellBack = true;
      note('debug', `Loopback mirror: port ${target.port} is taken on ${addr}; using a free port`);
      try { server.close(); } catch { /* 已关闭 */ }
      try { server.listen({ host: addr, port: 0 }); } catch { /* 由 error 兜底 */ }
      return;
    }
    hooks.onError(err);
  });
  server.on('listening', () => {
    const actual = server.address();
    hooks.onListening(actual && typeof actual === 'object' ? actual.port : 0);
  });
  server.listen({ host: addr, port: target.port });
  return server;
}

/**
 * 起一个监听。
 * @param gate 访问门：`{ accessCode, cookieValue, banPath, authorize(req), banned(ip), ban(ip), withTicket(url, cookie), note }`
 *   —— 门只在 accessCode 非空时启用；为空时行为与以前完全一致（裸地址交给 DSH 自己 401）。
 * @param choice 待答选择中心（`createChoiceCenter()`）；给了就接管 `NOTIFY_PATH`，不给就照旧全转给上游。
 * @param cacheStats 手机端缓存的计数（`createCacheStats()`）；只用于状态文件与设置页自检。
 * @param trafficStats 流量账（`createTrafficStats()`）；按 URL 记字节，只进内存。
 * @param opts `{ port, onError }`：监听端口（默认 cfg.port）与「监听失败时先别只打日志」的回调
 *   （`start()` 用它做端口退让：EADDRINUSE 时换一个空闲端口重试）。
 */
function startProxy(addr, cfg, up, note, onListening, gate, choice, cacheStats, trafficStats, opts = {}) {
  let active = 0;

  const deny = (res, code, text) => {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(text);
  };

  // ---------------------------------------------------------------- 手机端缓存：探针与自检
  //
  // 这里的所有动作都只谈「响应头 + 几 KB 片段」：不落盘、不读宿主文件系统、不按路径建键。
  // 也正因为如此，资源在哪个盘、哪个 Windows 用户的空间、是不是软/硬链接搭出来的共用目录，
  // 对这整套逻辑都是透明的。

  /** 只读上游这一份的开头若干字节（拿到头就够时立刻掐断连接），用于首/尾片段指纹 */
  function readTruncated(url, rangeValue, limit, clientHost) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      // Host 与主请求保持同一口径：rewriteHost=false 的用户是靠原样 Host 工作的，探针不能自作主张改写
      const hostHeader = cfg.rewriteHost ? `${up.host}:${up.port}` : String(clientHost || `${up.host}:${up.port}`);
      const headers = { host: hostHeader };
      if (rangeValue) headers.range = rangeValue;
      let req;
      try {
        req = upstreamClientOf(up).request(
          {
            host: up.host,
            port: up.port,
            method: 'GET',
            path: gate.withTicket(url, undefined),
            headers,
            timeout: cfg.timeoutMs > 0 ? cfg.timeoutMs : 0,
            ...tlsOptionsOf(up),
          },
          (res) => {
            const chunks = [];
            let got = 0;
            // complete = 上游自己把响应发完了（而不是我们读够 limit 就掐断）——
            // override 判定「这是不是个小响应」全靠它：分块传输没有长度头，读完了才知道它到底多大。
            const finish = (complete) =>
              done({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks), complete: complete === true });
            res.on('data', (chunk) => {
              const room = limit - got;
              if (room <= 0) return;
              chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
              got += Math.min(chunk.length, room);
              if (got >= limit) {
                try { res.destroy(); } catch { /* 已经断了 */ }
                finish(false);
              }
            });
            res.on('end', () => finish(true));
            res.on('error', () => done(null));
          },
        );
      } catch {
        done(null);
        return;
      }
      req.on('timeout', () => req.destroy(new Error('probe timeout')));
      req.on('error', () => done(null));
      req.end();
    });
  }

  /**
   * 上游「当前这一份」的指纹：长度 + 类型 + 首片段（+ 尾片段）。
   * 只读首/尾各 64 KB —— 不整份哈希、不落盘，也不需要知道资源在宿主哪儿。
   */
  async function probeFingerprint(url, clientHost) {
    const head = await readTruncated(url, `bytes=0-${CACHE_PROBE_BYTES - 1}`, CACHE_PROBE_BYTES, clientHost);
    if (!head || (head.status !== 200 && head.status !== 206)) return { ok: false };
    const total = (() => {
      if (head.status === 206) {
        const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(head.headers['content-range'] ?? ''));
        if (m) return Number(m[1]);
      }
      const len = Number(head.headers['content-length']);
      return Number.isFinite(len) ? len : NaN;
    })();
    let tail = null;
    const wantTail = cfg.cacheProbe !== false && head.status === 206 && Number.isFinite(total) && total > CACHE_PROBE_BYTES * 2;
    if (wantTail) {
      const last = await readTruncated(url, `bytes=-${CACHE_PROBE_BYTES}`, CACHE_PROBE_BYTES, clientHost);
      if (last && last.status === 206) tail = last.body;
    }
    return {
      ok: true,
      len: total,
      ct: head.headers['content-type'],
      // 响应比 64 KB 还短时，这一段就是全部内容 —— 指纹因此是「整份」的（小文件本来就不贵）
      head: head.body,
      // 上游把这份发完了没有（override 判定「小响应」要用；分块传输没有长度头，只有这个能作数）
      complete: head.complete === true,
      tail,
    };
  }

  /**
   * 读满一份小响应（≤ limit），拿它算精确校验器。
   * 超过上限时**只是暂停**、不销毁：调用方会把已读到的前缀发出去、剩下的继续转发。
   */
  function readWhole(upRes, limit) {
    return new Promise((resolve) => {
      const chunks = [];
      let got = 0;
      let settled = false;
      const settle = (value) => {
        if (settled) return;
        settled = true;
        upRes.removeListener('data', onData);
        upRes.removeListener('end', onEnd);
        upRes.removeListener('error', onError);
        upRes.removeListener('close', onClose);
        resolve(value);
      };
      const onData = (chunk) => {
        got += chunk.length;
        if (got > limit) {
          try { upRes.pause(); } catch { /* 已经停了 */ }
          settle({ ok: false, part: Buffer.concat(chunks) });
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => settle({ ok: true, body: Buffer.concat(chunks) });
      const onError = () => settle({ ok: false, part: Buffer.concat(chunks) });
      // 半路被掐断时 end 与 error 都可能不来（只来 close），所以这条必须兜住 —— 否则这个 Promise 永远不落地
      const onClose = () => settle({ ok: false, part: Buffer.concat(chunks) });
      upRes.on('data', onData);
      upRes.on('end', onEnd);
      upRes.on('error', onError);
      upRes.on('close', onClose);
      upRes.resume();
    });
  }

  /** 回一个我们自己判定的 304（零字节）；上游那份响应由调用方掐掉 */
  function sendNotModified(res, plan, etag) {
    try {
      res.writeHead(304, {
        etag,
        'cache-control': plan.mode === 'immutable' ? CACHE_IMMUTABLE : ttlHeaderOf(plan),
      });
      res.end();
    } catch { try { res.destroy(); } catch { /* 已经断了 */ } }
  }

  /**
   * 设置页「缓存」子菜单读的自检：策略口径 + 本次会话的计数 + 最近几条判定 + 流量账。
   * 与通知端点同一套鉴权：没授权不给。带 `?reset=1` 时顺手把流量账清零（复现问题时先清一次）。
   */
  async function handleCache(req, res) {
    if (req.method !== 'GET') {
      deny(res, 405, '405 method not allowed\n');
      return;
    }
    if (!(await gate.authorizeStrict(req))) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    const stats = cacheStats ?? createCacheStats();
    const url = new URL(String(req.url), 'http://127.0.0.1');
    if (url.searchParams.get('reset') === '1') resetTraffic(trafficStats);
    const traffic = trafficView(trafficStats, 10);
    const body = {
      ok: true,
      policy: {
        enabled: cfg.cacheEnabled !== false,
        ttlMinutes: cfg.cacheTtlMinutes,
        swrHours: CACHE_SWR_SECONDS / 3600,
        probe: cfg.cacheProbe !== false,
        immutable: true,
        honorsNoStore: cfg.cacheOverrideNoStore !== true,
        overrideNoStore: cfg.cacheOverrideNoStore === true,
        overrideRange: cfg.cacheFullRange === true,
        storesOnHost: false,
      },
      stats: {
        immutable: stats.immutable,
        validated: stats.validated,
        ttl: stats.ttl,
        notModified: stats.notModified,
        inline: stats.inline,
        probe: stats.probe,
        probeFail: stats.probeFail,
        override: stats.override ?? 0,
      },
      recent: stats.recent.slice(-5),
      traffic,
    };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  /**
   * 安卓外壳的「待答选择」长轮询：走我们自己的鉴权，回答完就结束，不落到上游。
   *
   * 语义（对着外壳那一端写死的）：
   *   GET /__remote_access__/notify?rev=<上次的版本号>&wait=<秒>&av=<App版本>&n=<0|1>&ch=<通道重要性>
   *     * rev 与当前不同 → 立刻回当前状态；
   *     * rev 相同 → 挂住最多 wait 秒，状态一变就回（外壳因此不用空转轮询）；
   *     * av / n / ch 是外壳顺带自报的通知环境（App 版本、通知开没开、「模型提问」通道的重要性）：
   *       设置页底部那行自检要显示它，状态文件里也留一份 —— 「发了通知却不弹横幅」发生在手机那端，
   *       宿主本该看不见，这是让它看得见的唯一办法。
   * 没授权（没带票、也没带放行 cookie）一律 401：这里会带上「模型在问什么」，不能白给。
   */
  async function handleNotify(req, res) {
    if (req.method !== 'GET') {
      deny(res, 405, '405 method not allowed\n');
      return;
    }
    if (!(await gate.authorizeStrict(req))) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    // The gate can take up to 5 s (upstream probe). A phone that drops during that window
    // has already emitted 'close', so a listener attached below would never fire and the
    // timer plus the choice subscription would leak. Bail out first.
    if (req.destroyed || res.destroyed) return;
    let answered = false;
    // Declared before send(): send may run right away (wait=0) and must be able to stop
    // the timer/subscription that a later branch installs.
    let stop = () => {};
    const send = () => {
      if (answered) return;
      answered = true;
      stop();
      try {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(choice.view(cfg)));
      } catch { try { res.destroy(); } catch { /* 已经断了 */ } }
    };

    let wait = 0;
    let since = NaN;
    try {
      const url = new URL(String(req.url), 'http://127.0.0.1');
      wait = Math.min(30, Math.max(0, Math.floor(Number(url.searchParams.get('wait')) || 0)));
      since = Number(url.searchParams.get('rev'));
      // 只有外壳会带 av；设置页那次探测（浏览器里 fetch 的）不带，别用它把记录清空
      const app = url.searchParams.get('av') ?? '';
      if (app) {
        const changed = choice.reportPhone({
          app,
          notifications: url.searchParams.get('n') !== '0',
          importance: Number(url.searchParams.get('ch') ?? '0') || 0,
          // 「任务结束」是单独一条通道：它被调低时横幅同样弹不出来，所以分开自报（老 APK 不带这个参数）
          importanceFinish: Number(url.searchParams.get('fch') ?? '0') || 0,
        });
        if (changed) {
          const seen = choice.phone();
          const ok = seen.notifications && seen.importance >= 4;
          const okFinish = seen.notifications && (seen.importanceFinish ?? 0) >= 4;
          note(
            'info',
            `Shell reports: app ${seen.app}, notifications ${seen.notifications ? 'on' : 'off'}, ` +
              `question channel importance=${seen.importance}${ok ? '' : ' (no banner in this state: see the vendor section in the README)'}` +
              `, task-finish channel importance=${seen.importanceFinish ?? 0}${okFinish ? '' : ' (same as above)'}`,
          );
        }
      }
    } catch { /* URL 坏了就当普通请求，立刻回一份当前状态 */ }

    if (wait <= 0 || !Number.isFinite(since) || since !== choice.rev()) {
      send();
      return;
    }
    const timer = setTimeout(send, wait * 1000);
    timer.unref?.();
    stop = choice.subscribe(() => {
      clearTimeout(timer);
      stop();
      send();
    });
    req.on('close', () => {
      clearTimeout(timer);
      stop();
      answered = true; // 对端走了，别再往这条连接里写
    });
  }

  const server = http.createServer((req, res) => {
    // 边界护栏：这个回调里的任何同步异常都会变成 uncaughtException 并**带走整个 DSH 宿主**
    // （线上真发生过一次：下游已销毁时 pipeline 同步抛 ERR_STREAM_UNABLE_TO_PIPE）。
    // 代理是网络边缘，输入全是不可信的，所以这里必须什么都不许漏出去。
    // handleRequest 是 async 的（严格鉴权要向上游核对一次 cookie），拒绝也必须在这里收掉，
    // 否则会变成 unhandledRejection。
    const fail = (err) => {
      note('error', `Exception while handling a request (caught; host is unaffected): ${err?.stack ?? err}`);
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('500 internal proxy error\n');
      } catch { /* 下游已经断了 */ }
    };
    try {
      const pending = handleRequest(req, res);
      if (pending && typeof pending.catch === 'function') pending.catch(fail);
    } catch (err) {
      fail(err);
    }
  });

  async function handleRequest(req, res) {
    const peer = bareIp(req.socket.remoteAddress);
    if (!peerAllowed(peer, cfg) || gate.banned(peer)) {
      note('debug', `Rejected ${peer} → 403 (outside the allowed subnets, on the deny list, or banned)`);
      deny(res, 403, '403 forbidden: peer not allowed\n');
      return;
    }

    // 待答选择端点：由我们自己回答（带了鉴权），不问上游 —— 上游不知道这个协议
    const pathname = normalizedPathOf(req.url);
    if (pathname === NOTIFY_PATH) {
      if (!choice) {
        deny(res, 404, '404 not found\n');
        return;
      }
      await handleNotify(req, res);
      return;
    }

    // 手机端缓存策略的自检：设置页「缓存」子菜单展开时才来读它
    if (pathname === CACHE_PATH) {
      await handleCache(req, res);
      return;
    }

    // This plugin's own config: the phone settings page reads and writes the per-user JSON
    // on the host. It must pass the strict gate — the response is what carries the listener
    // settings, and the request can move the port or widen the allowed ranges.
    if (pathname === CONFIG_PATH) {
      if (!(await gate.authorizeStrict(req))) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      if (typeof opts.config !== 'function') {
        deny(res, 404, '404 not found\n');
        return;
      }
      opts.config(req, res, { remote: true });
      return;
    }

    // Default permission preset for the sessions this page starts next.
    if (pathname === PERMISSION_PATH) {
      if (!(await gate.authorizeStrict(req))) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      // The default preset is host-wide: a session started on the computer inherits it too.
      // A page that arrived over the network does not get to move it.
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'the default permission preset is changed on the computer only' }));
      return;
    }

    // Geometry audit: the phone page posts its own DOM rects here, so a capture needs no
    // desktop browser and no console (ticket 01).
    if (pathname === AUDIT_PATH) {
      if (!(await gate.authorizeStrict(req))) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      if (typeof opts.audit !== 'function') {
        deny(res, 404, '404 not found\n');
        return;
      }
      await opts.audit(req, res);
      return;
    }

    // A loopback link on the phone: answer where it can be opened, and start that listener
    // on first use. Gated strictly, because the answer is the door to another local service.
    if (pathname === LOOP_MINT_PATH) {
      if (!(await gate.authorizeStrict(req))) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      if (typeof opts.loopMint !== 'function') {
        deny(res, 404, '404 not found\n');
        return;
      }
      await opts.loopMint(req, res);
      return;
    }

    // Anything else under the plugin namespace is ours. Forwarding it would let the
    // upstream's own registration of `/presence` (window visibility) be reached without
    // the gate, and any future route would inherit the same hole. The unlock endpoint
    // below is the one path that stays reachable before authorization.
    if ((pathname === PLUGIN_PREFIX || pathname.startsWith(`${PLUGIN_PREFIX}/`)) && pathname !== UNLOCK_PATH) {
      deny(res, 404, '404 not found\n');
      return;
    }

    // 解锁端点是 POST-only：GET 落到这里会被当作普通路径转给上游，
    // 而上游将来若在这个路径上挂了路由，就等于绕过访问门。
    if (pathname === UNLOCK_PATH && req.method !== 'POST') {
      deny(res, 405, '405 method not allowed\n');
      return;
    }

    // 解锁提交：先过同源检查，再计次数（连错三次封 15 分钟，只记在内存里）
    if (req.method === 'POST' && pathname === UNLOCK_PATH && gate.accessCode) {
      const crossOrigin = sameOriginOf(req);
      if (!crossOrigin.ok) {
        // Drain the body before answering: an unread POST body stays in the keep-alive socket
        // and the next request on it parses as garbage.
        req.resume();
        note('warn', `Refused a cross-origin unlock POST from ${peer}: ${crossOrigin.why}`);
        deny(res, 403, '403 forbidden: cross-origin unlock attempt\n');
        return;
      }
      readSmallBody(req).then((body) => {
        const code = new URLSearchParams(body).get('code') ?? '';
        if (code === '') {
          // 保留查询串，否则一次输错就再也带不回审计标记
          let auditQuery = '';
          try {
            if (new URL(String(req.url ?? '/'), 'http://x').searchParams.get('ra') === 'audit') auditQuery = '?ra=audit';
          } catch { /* 解析不了就不带 */ }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(unlockPageHtml('Password cannot be empty', auditQuery));
          return;
        }
        if (sameSecret(code, gate.accessCode)) {
          note('info', `${peer} unlocked`);
          // A successful unlock clears the wrong-code counter: two typos and a good login
          // must not leave a third typo able to block the device.
          gate.clearFailures(peer);
          // 审计标记要穿过这次 303：`?ra=audit` 的页面在解锁后仍然要采一次几何。
          let location = '/';
          try {
            const asked = new URL(String(req.url ?? '/'), 'http://x').searchParams.get('ra');
            if (asked === 'audit') location = '/?ra=audit';
          } catch { /* 解析不了就回根路径 */ }
          res.writeHead(303, {
            location,
            'set-cookie': `${UNLOCK_COOKIE}=${gate.mintCookie()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(UNLOCK_TTL_MS / 1000)}`,
          });
          res.end();
          return;
        }
        const reply = (result) => {
          if (result?.banned) {
            deny(res, 403, `403 forbidden: wrong code — this address is blocked for ${Math.round(BAN_MS / 60000)} minutes\n`);
            return;
          }
          deny(res, 403, `403 forbidden: wrong code (attempt ${result?.count ?? 1} of ${FAILURE_LIMIT})\n`);
        };
        gate.ban(peer).then(reply, () => deny(res, 403, '403 forbidden: wrong code\n'));
      }).catch(() => {
        // Terminal guard: deny() writes the response, and a throw here would be an
        // unhandled rejection — the class of failure that takes the host down.
        try { deny(res, 400, '400 bad request\n'); } catch { try { res.destroy(); } catch { /* 已经断了 */ } }
      });
      return;
    }

    // 远程页面改配置不走这里：DSH 的 Remote 通道（ctx.remote.settings.mutate）本来就是通的，
    // 客户端只是按「非回环页面」策略不去调它。曾经在这里自建过一个 /config 端点，
    // 结果是写盘撞上 HMR 事务（"HMR transactions cannot be nested"）——别再走那条路。

    const authorized = gate.authorize(req);
    // 没授权 + 是个页面导航 → 给解锁页；其余一律交给 DSH 自己答（保持原来的 401 行为）
    if (!authorized && gate.accessCode && isNavigation(req)) {
      // 表单默认提交到固定路径，会把 `?ra=audit` 丢掉；把当前的查询串带上，
      // 解锁后的 303 才能把审计标记传回页面（见下面的 unlock 提交分支）。
      let auditQuery = '';
      try {
        if (new URL(String(req.url ?? '/'), 'http://x').searchParams.get('ra') === 'audit') auditQuery = '?ra=audit';
      } catch { /* 解析不了就不带 */ }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(unlockPageHtml('', auditQuery));
      return;
    }

    // An unauthenticated peer still reaches the upstream (DSH answers 401), but it must not
    // stream an arbitrarily large body through this process while it is unauthenticated.
    if (!authorized && req.method !== 'GET' && req.method !== 'HEAD') {
      const declared = Number(req.headers['content-length'] ?? NaN);
      if (Number.isFinite(declared) && declared > UNAUTHORIZED_BODY_MAX) {
        req.resume();
        deny(res, 413, '413 payload too large: unlock with the access code before uploading this\n');
        return;
      }
    }

    const options = {
      host: up.host,
      port: up.port,
      method: req.method,
      path: authorized ? gate.withTicket(req.url, req.headers.cookie) : req.url,
      headers: upstreamHeaders(req.headers, up, cfg, peer),
      // 这个属性必须**显式**写出来，哪怕是 0：
      // Node ≥19 的 http.globalAgent 自带 `{ keepAlive: true, timeout: 5000 }`，
      // 不传 options.timeout 就会继承那个 5 秒的 socket 空闲超时 —— 上游只要 5 秒没吐字节，
      // 正在传输的响应就被下面的 upReq.destroy() 掐断（大文件、视频、流式帧最先中招），
      // 而日志里打印的是 cfg.timeoutMs（0），看起来像是「没设超时却超时了」。
      timeout: cfg.timeoutMs > 0 ? cfg.timeoutMs : 0,
    };

    const failUpstream = (err) => {
      note('debug', `Upstream request failed: ${err?.message}`);
      // A response we already finished (a 413 from the body limiter, say) must not be
      // destroyed from here: the client would see a truncated reply instead of the status.
      if (res.writableEnded || res.destroyed) return;
      // 响应头已经发出去时 writeHead 会抛错（以前被吞掉），而 res 既不 end 也不 destroy，
      // 手机端就一直挂着等 —— 这里明确收尾：要么回 502，要么把这条残缺响应掐掉让浏览器自己重试。
      if (res.headersSent) {
        try { res.destroy(); } catch { /* 已经断了 */ }
        return;
      }
      try {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('502 bad gateway: upstream unreachable\n');
      } catch { /* 已经断了 */ }
    };

    // Only a credential that can be checked without the upstream may be repaired: the
    // current ticket in the URL, or the unlock cookie. A `dsh-auth-*` name alone is not
    // enough — the repair injects this instance's ticket, so trusting the name here let
    // anyone mint a real session with `Cookie: dsh-auth-x=1`.
    const canRepair = gate.authorizeForRepair(req) && /^(GET|HEAD)$/i.test(String(req.method));
    let repaired = false;

    // ---------------------------------------------------------------- 这一笔的流量账
    //
    // 键只到路径（丢掉查询串）：组合包的路径都是 `/plugins/`，正好把它们合成一笔 ——
    // 「十几 MB 到底花在哪儿」看的就是这一行。入向字节按请求体累加（上传/JSON RPC 也有量）。
    const trafficKey = `${String(req.method).toUpperCase()} ${String(req.url).split('?')[0]}`;
    let bytesIn = 0;
    let bytesOut = 0;
    let trafficDone = false;
    let skipReason = '';
    const countIn = (chunk) => { bytesIn += chunk?.length ?? 0; };
    const finishTraffic = (cached) => {
      if (trafficDone) return;
      trafficDone = true;
      noteTraffic(trafficStats, trafficKey, bytesIn, bytesOut, cached !== false, skipReason);
    };

    /**
     * 上游的响应到了。**故意写成 async**：手机端缓存要在这条路上「先核对、再决定发不发」，
     * 而核对要先读完上游的响应头，有时还要读几 KB 片段。
     * 所有异常都由外面那个 onUpstream 兜住 —— 这条路径绝不能把异常放出请求回调。
     */
    const handleUpstream = async (upRes) => {
      // 响应头到了：从现在起不再按「空闲」掐这条连接（timeoutMs 的语义就是「等响应头」）。
      // 否则显式设了 30s 超时的用户，照样会在下大文件 / 看长流的时候被中途掐断。
      try { upRes.socket?.setTimeout?.(0); } catch { /* 没有 socket 就算了 */ }

      /**
       * 下游已经不能写了（手机切后台、关标签、abort、切网）时就走到这里。
       *
       * 为什么必须专门判一次：`stream.pipeline` / `pipe` 在目标是**已销毁**的流时不是发 error，
       * 而是**同步抛** `ERR_STREAM_UNABLE_TO_PIPE`。这里是在 HTTP 请求回调里，同步抛出去就是
       * uncaughtException —— 线上实测直接把 DSH 的宿主进程带崩（外壳报 host exited with 1 并重启）。
       * 代理再怎么写错，也不该有能力崩掉宿主，所以这条路径只「把上游读干丢掉」。
       */
      const dropUpstream = (why, scope = 'downstream') => {
        // 两种来路要分得清：下游没了（手机切后台/关标签）是常态；缓存判定完成（回 304）是我们主动不要这份正文
        note('debug', `${scope === 'cache' ? 'cache decision made' : 'downstream disconnected'}, discarding this upstream response (${why})`);
        try { upRes.destroy(); } catch { /* 已经断了 */ }
      };
      if (res.destroyed || res.writableEnded) {
        dropUpstream('res already destroyed');
        return;
      }

      // 上游说没票，可我们明明判过已授权 → 多半是浏览器那张 DSH cookie 失效了（每次重启 DSH 都换）。
      // 用本实例当前的票再试一次：DSH 会 303 + 发一张新 cookie，用户不用手动清 cookie、换网址。
      if (upRes.statusCode === 401 && canRepair && !repaired) {
        repaired = true;
        upRes.resume(); // 丢掉这次的 401 响应
        note('info', `${peer}: DSH cookie is no longer valid → retrying once automatically with this instance's current ticket`);
        const retry = upstreamClientOf(up).request(
          { ...options, path: gate.withTicket(req.url, req.headers.cookie, true), ...tlsOptionsOf(up) },
          onUpstream,
        );
        retry.on('error', failUpstream);
        retry.end();
        return;
      }

      // 补过票还是 401，而且这是个「地址栏导航」→ 说明这个人真的进不来。
      // 别把 DSH 那句英文（dsh web authentication required; …）甩给他：换我们自己的说明页。
      if (upRes.statusCode === 401 && req.method === 'GET' && isNavigation(req)) {
        upRes.resume();
        respondUnauthorizedNavigation(res, req, gate, peer, note);
        return;
      }

      /**
       * 「整段 Range」当整份：媒体元素取大文件时发 `Range: bytes=0-`，上游回 206 带上整份字节。
       * 206 **永远不会被浏览器缓存**，于是每次进页面都重下整段（实测壁纸音轨 3.8 MB × 2）。
       * 这里只在「请求就是从 0 取到结尾」且「上游回的确实覆盖 0..total-1」时才把状态改写成 200 ——
       * 字节与一份普通 200 完全相同，所以只是把「可缓存」这件事还回来。
       * 默认关（cacheFullRange）；个别播放器可能因此失去拖动定位。
       */
      let statusOverride = 0;
      let headers = upRes.headers;
      let rangedAsFull = false;
      if (cfg.cacheFullRange === true && upRes.statusCode === 206 && req.headers.range !== undefined) {
        const askedWhole = /^bytes=0-\s*$/i.test(String(req.headers.range).trim());
        const covered = /^bytes\s+0-(\d+)\/(\d+)\s*$/i.exec(String(upRes.headers['content-range'] ?? '').trim());
        if (askedWhole && covered && Number(covered[1]) + 1 === Number(covered[2])) {
          rangedAsFull = true;
          statusOverride = 200;
          headers = { ...upRes.headers };
          delete headers['content-range'];
          if (!headers['content-length']) headers['content-length'] = covered[2];
          note('debug', `Whole Range treated as the whole file (${covered[2]} bytes): ${String(req.url).slice(0, 100)}`);
        }
      }
      const statusOf = () => statusOverride || upRes.statusCode || 502;

      /** 写响应头 + 转发正文：所有分支的收尾都走这里，语义与以前逐字一致 */
      const passThrough = (extraHeaders, cached) => {
        try {
          res.writeHead(statusOf(), extraHeaders);
        } catch (err) {
          dropUpstream(`Failed to write response headers: ${err?.message}`);
          return;
        }
        // 用 pipeline 而不是 pipe：上游半路断掉时它会**同时收掉下游**。
        // 只 pipe 的话，上游 socket 被 destroy 只会让 upRes 发个 error，而 res 既不 end 也不 destroy，
        // 手机端就一直挂在那个残缺响应上等（这正是「壁纸卡着不动」的一种收尾形态）。
        // 它同样可能同步抛，所以外面再兜一层 try/catch —— 这条路径绝不能把异常放出请求回调。
        try {
          pipeline(upRes, res, (err) => {
            finishTraffic(cached);
            if (!err) return;
            note('debug', `Forwarding aborted (closing downstream too so the phone is not left hanging): ${err?.message}`);
          });
          // 记账监听挂在 pipe 之后：先挂 data 会让流提前进入 flowing 模式，首块有丢的风险
          upRes.on('data', (chunk) => { bytesOut += chunk?.length ?? 0; });
          upRes.on('end', () => finishTraffic(cached));
          upRes.on('close', () => finishTraffic(cached));
        } catch (err) {
          finishTraffic(cached);
          dropUpstream(`Cannot set up forwarding: ${err?.message}`);
        }
      };

      // ---------------------------------------------------------------- 手机端缓存
      //
      // 缓存头只在「上游没给任何缓存口径」时补；带 Range 的请求一般不碰
      // （那是 `<video>` 在拖进度，206 不该被当成一份完整副本留在缓存里）——
      // 唯一的例外是上面把「从 0 到结尾」改写成整份 200 的那一种，那时它确实就是一份完整的。
      const noRange = req.headers.range === undefined || rangedAsFull;
      let plan = null;
      try {
        if (noRange) {
          plan = cachePlanOf({ url: req.url, status: statusOf(), method: req.method, headers, cfg });
        }
      } catch { plan = null; }

      // override 模式下先卡大小：小于 64 KB 的（例如每秒来一次的实时小端点）不碰。
      // 长度已知时当场判；长度未知时留给探针判（见下面 fingerprint 分支）。
      if (plan && plan.mode === 'override' && Number.isFinite(plan.size) && plan.size < CACHE_BINARY_MIN_BYTES) {
        plan = null;
      }

      try {
        if (plan && (plan.mode === 'fingerprint' || plan.mode === 'override') && plan.size <= CACHE_INLINE_MAX_BYTES) {
          // 小资源：缓冲整份算精确校验器（顺手就能把条件请求答掉）
          const whole = await readWhole(upRes, CACHE_INLINE_MAX_BYTES);
          if (res.destroyed || res.writableEnded) {
            dropUpstream('res already destroyed (while buffering a small asset)');
            return;
          }
          if (whole.ok) {
            const etag = inlineEtagOf(whole.body.length, headers['content-type'], whole.body);
            if (cacheStats) {
              if (plan.mode === 'override') cacheStats.override += 1;
              else cacheStats.inline += 1;
            }
            noteCacheDecision(cacheStats, req.url, plan.mode === 'override' ? 'override' : 'inline');
            if (etagTokensOf(req.headers['if-none-match']).includes(etag.replace(/^W\//i, ''))) {
              if (cacheStats) cacheStats.notModified += 1;
              sendNotModified(res, plan, etag);
              return;
            }
            try {
              res.writeHead(statusOf(), { ...headers, etag, 'cache-control': ttlHeaderOf(plan) });
              res.end(whole.body);
              bytesOut += whole.body.length;
              finishTraffic(true);
            } catch (err) {
              note('debug', `Failed to return the buffered small asset: ${err?.message}`);
              finishTraffic(true);
            }
            return;
          }
          // 上游比声明的还长 / 中途断了：已读到的那段照发，剩下的继续转发（不猜校验器）
          note('debug', 'Small asset exceeded the buffer limit; falling back to plain forwarding');
          try {
            res.writeHead(statusOf(), { ...headers, 'cache-control': ttlHeaderOf(plan) });
            if (whole.part.length) { res.write(whole.part); bytesOut += whole.part.length; }
          } catch (err) {
            dropUpstream(`Failed to write response headers: ${err?.message}`);
            finishTraffic(true);
            return;
          }
          try {
            pipeline(upRes, res, () => finishTraffic(true));
            upRes.on('data', (chunk) => { bytesOut += chunk?.length ?? 0; });
            upRes.on('end', () => finishTraffic(true));
            upRes.on('close', () => finishTraffic(true));
          } catch (err) {
            dropUpstream(`Cannot set up forwarding: ${err?.message}`);
            finishTraffic(true);
          }
          return;
        }

        if (plan && (plan.mode === 'fingerprint' || plan.mode === 'override')) {
          // 大资源：只取首/尾各 64 KB 做指纹 —— 不整份哈希、不落盘
          const probe = cfg.cacheProbe !== false ? await probeFingerprint(req.url, req.headers.host) : null;
          // override 模式下用探针把「小的实时端点」挡在外面：
          //   · 读完了才知道它小于 64 KB（分块传输没有长度头，这就是唯一可靠判据）；
          //   · 或者长度明确且不足 64 KB。
          const overrideTooSmall = plan.mode === 'override' && probe && probe.ok
            && probe.head.length < CACHE_PROBE_BYTES
            && (probe.complete === true || (Number.isFinite(probe.len) && probe.len < CACHE_BINARY_MIN_BYTES));
          if (overrideTooSmall) {
            note('debug', `Not caching the small no-store response (${probe.len} bytes): ${String(req.url).slice(0, 90)}`);
          } else if (probe && probe.ok) {
            const etag = fingerprintEtagOf(probe);
            if (cacheStats) {
              if (plan.mode === 'override') cacheStats.override += 1;
              else cacheStats.probe += 1;
            }
            noteCacheDecision(cacheStats, req.url, plan.mode === 'override' ? 'override' : 'fingerprint');
            if (etagTokensOf(req.headers['if-none-match']).includes(etag.replace(/^W\//i, ''))) {
              if (cacheStats) cacheStats.notModified += 1;
              note('debug', `Phone cache still valid → 304 (zero bytes): ${String(req.url).slice(0, 120)}`);
              dropUpstream('304 already decided; this body is not needed', 'cache');
              sendNotModified(res, plan, etag);
              finishTraffic(true);
              return;
            }
            headers = { ...headers, etag, 'cache-control': ttlHeaderOf(plan) };
          } else if (plan.mode === 'override') {
            // 探针没成功：override 是逆着上游意愿来的，没有大小证据就不动它（保持上游的 no-store）
            if (cacheStats) cacheStats.probeFail += 1;
          } else {
            // 普通路线：探针失败也至少把新鲜期补上，期内不再重传
            if (cacheStats) cacheStats.probeFail += 1;
            headers = { ...headers, 'cache-control': ttlHeaderOf(plan) };
          }
          if (cacheStats && !overrideTooSmall) cacheStats.ttl += 1;
        } else if (plan && plan.mode === 'immutable') {
          // 内容寻址：URL 里的哈希就是内容身份，一年不用再问
          if (cacheStats) cacheStats.immutable += 1;
          noteCacheDecision(cacheStats, req.url, 'immutable');
          headers = { ...headers, 'cache-control': CACHE_IMMUTABLE };
        } else if (plan && plan.mode === 'validated') {
          // 上游自己有校验器：只补新鲜期，条件请求仍由上游回答
          if (cacheStats) cacheStats.validated += 1;
          noteCacheDecision(cacheStats, req.url, 'validated');
          headers = { ...headers, 'cache-control': ttlHeaderOf(plan) };
        }
      } catch (err) {
        // 缓存这条路怎么错都不该影响转发：退回上游原样
        note('warn', `Failed to add cache headers (forwarding as usual): ${err?.message}`);
        headers = upRes.headers;
      }

      // 这一份到底带没带缓存口径：我们补了 / 上游本来就有 max-age → 手机下次可以不问；
      // 两样都没有 → 它下次还得整份重传（记账里那一列就是「还会重传的字节」，并附一句原因）
      const sentCacheControl = String(headers['cache-control'] ?? '');
      const cachedNow = sentCacheControl.includes('max-age') || sentCacheControl.includes('immutable');
      if (!cachedNow) {
        try {
          skipReason = cacheSkipReason({
            url: req.url,
            status: statusOf(),
            method: req.method,
            headers: upRes.headers,
            cfg,
            range: req.headers.range,
          });
        } catch { skipReason = ''; }
      }
      passThrough(headers, cachedNow);
    };

    const onUpstream = (upRes) => {
      handleUpstream(upRes).catch((err) => {
        note('error', `Exception while handling the upstream response (caught): ${err?.stack ?? err}`);
        finishTraffic(false);
        try { upRes.destroy(); } catch { /* 已经断了 */ }
        if (!res.headersSent) {
          try { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('502 bad gateway\n'); } catch { /* 已经断了 */ }
        } else {
          try { res.destroy(); } catch { /* 已经断了 */ }
        }
      });
    };

    const upReq = upstreamClientOf(up).request({ ...options, ...tlsOptionsOf(up) }, onUpstream);
    upReq.on('timeout', () => {
      // 打真实来源：options.timeout 是本次请求真正生效的那个值（以后不会再有「0ms 却超时」的鬼话）
      note('debug', `Timed out waiting for upstream response headers (${options.timeout || 'agent default'}ms)`);
      upReq.destroy(new Error('upstream timeout'));
    });
    upReq.on('error', (err) => { finishTraffic(false); failUpstream(err); });
    // 入向字节（上传、JSON RPC 也有量）：监听挂在 pipe 之后，理由与上面一样。
    // ⚠️ **不要**在这里挂 `req.on('end'/'close')` 去结账：GET 的请求体是空的，会**立刻** end，
    // 于是账在正文还没发出去时就结掉了（字节数全是 0）。结账只由响应那一侧负责。
    req.on('data', countIn);

    if (authorized) {
      req.pipe(upReq);
    } else {
      // Unauthenticated body cap. `req.pipe(upReq)` forwards each chunk before any listener
      // sees it, so a plain `data` counter is too late — the bytes are already upstream. A
      // Transform in front of the upstream stops the chunk that would cross the limit.
      let sent = 0;
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          sent += chunk?.length ?? 0;
          if (sent > UNAUTHORIZED_BODY_MAX) {
            cb(new Error('unauthenticated body too large'));
            return;
          }
          cb(null, chunk);
        },
      });
      limiter.on('error', (err) => {
        note('warn', `${peer}: unauthenticated request body cut at ${UNAUTHORIZED_BODY_MAX} bytes (${err?.message})`);
        try { req.unpipe(limiter); } catch { /* 已经断了 */ }
        try { upReq.destroy(); } catch { /* 已经断了 */ }
        try { req.resume(); } catch { /* 已经断了 */ }
        if (!res.headersSent) {
          try {
            res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
            res.end('413 payload too large: unlock with the access code before uploading this\n');
          } catch { /* 已经断了 */ }
        }
      });
      req.pipe(limiter).pipe(upReq);
    }
  }

  server.on('connection', (socket) => {
    if (cfg.maxConnections > 0 && active >= cfg.maxConnections) {
      note('debug', `Connection count over the limit of ${cfg.maxConnections}; dropping the new connection`);
      socket.destroy();
      return;
    }
    active += 1;
    socket.on('close', () => { active -= 1; });
  });

  // WebSocket / 事件流透传（DSH 界面靠它推送）。升级请求走 DSH cookie，不补票（补票会被 303 打断）；
  // cookie 失效时先靠上面那次「401 → 带票重试」把 cookie 换新（页面导航会走到），WS 自己不做重试。
  server.on('upgrade', (req, socket, head) => {
    // 与 handleRequest 同样的护栏：这里的同步异常一样会变成 uncaughtException 带走宿主。
    // handleUpgrade 现在是 async 的（严格鉴权要向上游核对 cookie），拒绝也必须在这里收掉。
    const fail = (err) => {
      note('error', `Exception while handling the WebSocket upgrade (caught): ${err?.stack ?? err}`);
      try { socket.destroy(); } catch { /* 已经断了 */ }
    };
    try {
      const pending = handleUpgrade(req, socket, head);
      if (pending && typeof pending.catch === 'function') pending.catch(fail);
    } catch (err) {
      fail(err);
    }
  });

  async function handleUpgrade(req, socket, head) {
    // Attach this before the first await: a client that resets while the gate is probing
    // the upstream emits 'error' on the raw socket, and an unhandled 'error' is an
    // uncaughtException that takes the whole DSH host down. The 401/403 early returns
    // need the listener too.
    let upstream = null;
    socket.on('error', () => {
      try { upstream?.destroy(); } catch { /* 已经断了 */ }
      try { socket.destroy(); } catch { /* 已经断了 */ }
    });
    const peer = bareIp(socket.remoteAddress);
    if (!peerAllowed(peer, cfg) || gate.banned(peer)) {
      note('debug', `Rejected WebSocket from ${peer}`);
      socket.destroy();
      return;
    }
    if (!cfg.allowWebSocket) {
      note('debug', 'allowWebSocket=false, rejecting WebSocket upgrade');
      socket.destroy();
      return;
    }
    // The plugin's own namespace never reaches the upstream over WS either.
    if (normalizedPathOf(req.url).startsWith(`${PLUGIN_PREFIX}/`)) {
      note('debug', `Rejected WebSocket to a plugin endpoint: ${peer}`);
      try { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* 已经断了 */ }
      try { socket.destroy(); } catch { /* 已经断了 */ }
      return;
    }
    // The upgrade used to check the subnet only, so the HTTP gate did not apply to the
    // realtime channel at all. Same strict check as the plugin's own endpoints: the upstream
    // must accept the cookie, or the peer must hold the unlock cookie (or the current ticket).
    let authorized = false;
    try {
      authorized = await gate.authorizeStrict(req);
    } catch { /* 核对失败按未授权处理 */ }
    if (!authorized) {
      note('debug', `Rejected WebSocket from ${peer}: not authorized`);
      // end(), not write()+destroy(): the latter can drop the 401 before it flushes.
      try { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch { /* 已经断了 */ }
      return;
    }
    // 0.2.1 起 Web 可能直接开 HTTPS；WebSocket 也必须跟着走 TLS，
    // 否则浏览器升级请求会被明文写进 TLS 端口，连 101 都拿不到。
    const connectUpstream = (cb) =>
      up.protocol === 'https:'
        ? tls.connect({ host: up.host, port: up.port, ...tlsOptionsOf(up) }, cb)
        : net.connect(up.port, up.host, cb);
    upstream = connectUpstream(() => {
      // 这个回调在握手完成后才跑，已经不在 handleUpgrade 的 try/catch 里了；
      // 写一个已经断掉的 socket 在 Node 24 上是同步抛 —— 一抛就是 uncaughtException 带走宿主。
      try {
        const headers = upstreamHeaders(req.headers, up, cfg, peer);
        let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
        for (const [k, v] of Object.entries(headers)) {
          if (v === undefined) continue;
          raw += `${k}: ${Array.isArray(v) ? v.join(', ') : v}\r\n`;
        }
        raw += '\r\n';
        upstream.write(raw);
        if (head && head.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      } catch (err) {
        note('error', `Exception during the WebSocket upstream handshake (caught): ${err?.stack ?? err}`);
        try { upstream.destroy(); } catch { /* 已经断了 */ }
        try { socket.destroy(); } catch { /* 已经断了 */ }
        return;
      }
      // WebSocket 也要记账，而且**按通道分开**：重进页面时会话状态与聊天图片是从这里推下来的，
      // HTTP 缓存一条都帮不上忙 —— 「退出重进还是大流量」的答案经常就在这几行。
      if (trafficStats) {
        const wsKey = `WS ${String(req.url).split('?')[0]}`;
        let wsIn = 0;
        let wsOut = 0;
        let wsFlushed = false;
        socket.on('data', (chunk) => { const n = chunk?.length ?? 0; wsIn += n; trafficStats.wsIn += n; });
        upstream.on('data', (chunk) => { const n = chunk?.length ?? 0; wsOut += n; trafficStats.wsOut += n; });
        const flushWs = () => {
          if (wsFlushed) return;
          wsFlushed = true;
          noteTraffic(trafficStats, wsKey, wsIn, wsOut, true);
        };
        socket.on('close', flushWs);
        upstream.on('close', flushWs);
      }
    });
    upstream.on('error', (err) => {
      note('debug', `WebSocket upstream failed: ${err?.message}`);
      socket.destroy();
    });
  }

  server.on('error', (err) => {
    if (typeof opts.onError === 'function') {
      try {
        opts.onError(err);
        return;
      } catch { /* 退回到下面这条唯一的日志 */ }
    }
    note('error', `Failed to listen on ${addr}: ${err?.message}`);
  });
  server.listen({ host: addr, port: opts.port ?? cfg.port }, () => {
    const actual = server.address();
    const port = actual && typeof actual === 'object' ? actual.port : cfg.port;
    note('info', `Listening on ${addr}:${port}`);
    onListening(addr, port);
  });
  return server;
}

/**
 * 「页面导航被 DSH 拒了（401）」时的收尾。
 *
 * 分两种情况，都不降低鉴权：
 *   * 设了解锁密码 → 回解锁页（凭据过期就重新输一次；连错三次封 15 分钟）；
 *   * 没设密码 → 回我们自己的中文说明页，讲清「票是旧的 / 根本没带票」和去哪儿拿当前那张。
 *
 * 只接管「地址栏导航」：子资源与 RPC 的 401 保持原样（前端按 JSON/文本自己处理），
 * 免得把机器可读的错误语义换成一张 HTML。
 */
function respondUnauthorizedNavigation(res, req, gate, peer, note) {
  const hadToken = /(?:[?&])token=/.test(String(req.url ?? ''));
  if (gate.accessCode) {
    note('info', `DSH rejected the credentials for ${peer} → back to the unlock page to re-enter the password`);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(unlockPageHtml('The previous login credentials have expired; please re-enter the access password'));
    return;
  }
  note(
    'info',
    `${peer} has no usable credentials (${hadToken ? 'carried an expired ticket' : 'no ticket at all'}) → served the explanation page (no longer exposing that English message from DSH)`,
  );
  res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(
    noCredentialPageHtml({ hadToken, hasAccessCode: false, statusPath: gate.statusPath }),
  );
}

/** 是不是「浏览器地址栏打开的页面」——只有这种请求才值得回解锁页 */
function isNavigation(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const url = String(req.url ?? '/');
  if (url === '/' || url.startsWith('/?') || url.startsWith('/#')) return true;
  return String(req.headers.accept ?? '').includes('text/html');
}

// ---------------------------------------------------------------- 带票网址

function connectionOf(ctx) {
  try {
    const direct = ctx?.connection;
    if (direct) return direct;
  } catch { /* 需要 inject 才能做属性访问 */ }
  try {
    return typeof ctx?.get === 'function' ? ctx.get('connection') : undefined;
  } catch {
    return undefined;
  }
}

/** Mint the current DSH launch token; null when neither auth API can provide one. */
function mintTicket(ctx, up, note, { quiet = false } = {}) {
  const warn = quiet ? () => {} : note;
  const base = `${up.protocol ?? 'http:'}//${up.host}:${up.port}`;
  const conn = connectionOf(ctx);
  const fn = conn?.authenticatedUrl;
  if (typeof fn === 'function') {
    try {
      const tokenized = fn.call(conn, base);
      if (typeof tokenized === 'string') {
        const m = /[?&]token=([^&\s]+)/.exec(tokenized);
        if (m) return decodeURIComponent(m[1]);
        warn('warn', 'authenticatedUrl did not include a token parameter');
      }
    } catch (err) {
      warn('warn', `authenticatedUrl call failed: ${err?.message}`);
    }
  }

  // DSH 0.2.2+ removed connection.authenticatedUrl. The Token provider now
  // contributes its signed launch URL through webserver/entry-url. Ask for it
  // on demand so a live plugin reload still gets the current token.
  try {
    const entries = [];
    let webServer;
    try {
      webServer = typeof ctx?.get === 'function' ? ctx.get('webServer') : ctx?.webServer;
    } catch { /* the emit below still has the plugin context as its target */ }
    if (typeof ctx?.emit === 'function') {
      ctx.emit(webServer ?? ctx, 'webserver/entry-url', base, entries);
      for (const entry of entries) {
        const url = typeof entry?.url === 'string' ? entry.url : '';
        const m = /[?&]token=([^&\s]+)/.exec(url);
        if (m) return decodeURIComponent(m[1]);
      }
      warn('warn', 'webserver/entry-url returned no signed launch URL');
    }
  } catch (err) {
    warn('warn', `webserver/entry-url call failed: ${err?.message}`);
  }
  warn('warn', 'Cannot mint a ticket (cannot create ticketed URLs or re-ticket requests after unlock)');
  return null;
}

function mintUrl(ticket, extAddr, port) {
  const hostPart = String(extAddr).includes(':') ? `[${extAddr}]` : String(extAddr);
  const external = `http://${hostPart}:${port}/`;
  return ticket ? `${external}?token=${encodeURIComponent(ticket)}` : external;
}

/** DSH 用户数据根：默认 `~/.dsh`，`$DSH_HOME` 可覆盖（与 DSH 自己的 home-paths 同一口径） */
function dshHomeOf() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function defaultStatusFile() {
  return path.join(dshHomeOf(), 'remote-access-url.txt');
}

// ---------------------------------------------------------------- 本用户配置（唯一配置源）
//
// 为什么要有它：多个 Windows 用户可以共用同一份 profile（常见做法是把
// `.dsh\profiles\desktop` 做成 junction / 符号链接指到同一个目录）。那样一来
// `cordis.patch.yml` 里的 `port`、密码等**也是共享的**：两个人同时开 DSH，
// 第二个实例必然撞 `EADDRINUSE`，于是「插件明明启用了，手机却连不上」。
//
// 所以配置只放本用户的 `$DSH_HOME/remote-access-config.json`：
//   · 插件**不读也不写** profile 的 `cordis.patch.yml`（也不注册 DSH Config 表单）；
//   · 设置页通过 `/__remote_access__/config` 端点读写这个文件，保存后原地重挂监听；
//   · 首次启动按代码里的默认值建一份；端口被占用时自动换空闲端口并写回本文件。
//
// 文件是可手改的 JSON（权限 0600）：`config` 是全部生效值。
const LOCAL_CONFIG_FILE_NAME = 'remote-access-config.json';

/** 本用户配置文件路径（固定 $DSH_HOME/remote-access-config.json） */
export function localConfigPath() {
  return path.join(dshHomeOf(), LOCAL_CONFIG_FILE_NAME);
}

/** 只收已知字段（手改文件里多写的键直接忽略） */
function pickLocalConfig(raw) {
  return pickConfig(raw);
}

/**
 * 读本用户配置。三种结果：
 *   `{ ok: true, config }` / `{ ok: false, missing: true }` / `{ ok: false, reason }`。
 * 手改时既可以写 `{ config }` 包装，也可以把字段直接写在顶层。
 */
export function readLocalConfigFile(file = localConfigPath()) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return err?.code === 'ENOENT'
      ? { ok: false, missing: true }
      : { ok: false, reason: err?.message ?? String(err) };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `Not valid JSON: ${err?.message ?? err}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'Top level is not an object' };
  }
  const wrapped = parsed.config && typeof parsed.config === 'object' && !Array.isArray(parsed.config);
  return { ok: true, config: pickLocalConfig(wrapped ? parsed.config : parsed) };
}

/** 写本用户配置（0600）。调用方负责把写失败说清楚（状态文件 + 日志） */
export function writeLocalConfigFile(file, config) {
  const payload = {
    version: 1,
    note:
      'This file is the remote access config of the current Windows user (the only config source).' +
      'The plugin neither reads nor writes cordis.patch.yml in the profile; saving changes hot-reloads, and deleting the file rebuilds it from defaults on the next start.',
    updatedAt: new Date().toISOString(),
    config: pickLocalConfig(config),
  };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
}

/**
 * 上游是 https 时，只有**本机回环**才接受 DSH 的自签证书（没有中间人空间）。
 * 显式配成远端 https 的，仍按 Node 默认校验证书 —— 不能因为一个自签兜底就把远端 TLS 也关掉。
 */
function tlsOptionsOf(up) {
  if (up?.protocol !== 'https:') return {};
  const host = String(up.host ?? '').toLowerCase();
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  return loopback ? { rejectUnauthorized: false } : {};
}

/** 按上游协议选 http / https 客户端（0.2.1 起 Web 可以自己开 HTTPS） */
function upstreamClientOf(up) {
  return up?.protocol === 'https:' ? https : http;
}

/**
 * Does the upstream really accept this DSH cookie?
 *
 * The plugin answers `/__remote_access__/config`, `/notify` and `/cache` itself, so the
 * upstream never sees those requests. Trusting a cookie because its name starts with
 * `dsh-auth-` therefore let any peer inside the allowed range read the access code with a
 * forged header. Here the cookie is replayed once against the upstream index and only a
 * non-401/403 answer counts. Verdicts are cached per cookie value for 30 seconds (at most
 * 64 entries), so a page load costs one extra upstream request at most.
 *
 * @param up - upstream `{ protocol, host, port }`, or null when the proxy has no target yet
 * @param cookie - the `dsh-auth-…` pair from the request
 * @returns whether the upstream accepted the cookie
 */
const dshCookieVerdicts = new Map();
/** 同时在飞的上游核对上限：换 cookie 就能触发一次上游请求，不能无限开 */
const PROBE_IN_FLIGHT_LIMIT = 16;
let probesInFlight = 0;

function verifyDshCookie(up, cookie, hostHeader) {
  if (!up || !cookie) return Promise.resolve(false);
  // 键要带上游身份：换端口/换实例后，旧判定不能拿来用在新上游上
  const key = createHash('sha256').update(`${up.protocol}//${up.host}:${up.port}\n${cookie}`).digest('hex');
  const hit = dshCookieVerdicts.get(key);
  if (hit && hit.until > Date.now()) {
    // 触碰一次，让 64 条上限淘汰最久未用的那条，而不是一次 clear 把邻居全清掉
    dshCookieVerdicts.delete(key);
    dshCookieVerdicts.set(key, hit);
    return Promise.resolve(hit.ok);
  }
  if (probesInFlight >= PROBE_IN_FLIGHT_LIMIT) return Promise.resolve(false);
  probesInFlight += 1;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, cacheable) => {
      if (settled) return;
      settled = true;
      probesInFlight -= 1;
      if (cacheable) {
        if (dshCookieVerdicts.size >= 64) {
          const oldest = dshCookieVerdicts.keys().next().value;
          dshCookieVerdicts.delete(oldest);
        }
        dshCookieVerdicts.set(key, { ok, until: Date.now() + 30_000 });
      }
      resolve(ok);
    };
    let req;
    try {
      req = upstreamClientOf(up).request({
        host: up.host,
        port: up.port,
        method: 'GET',
        path: '/',
        headers: { host: hostHeader || `${up.host}:${up.port}`, cookie, accept: 'text/html' },
        timeout: 5000,
        ...tlsOptionsOf(up),
      }, (res) => {
        const status = res.statusCode ?? 0;
        // 404/5xx 是「现在不知道」，不能当放行；3xx 也不算（见下）。
        // Only a 2xx means the upstream accepted the cookie. A 3xx is a redirect to a
        // login page: treating it as acceptance let any `dsh-auth-*` name pass the gate.
        const ok = status >= 200 && status < 300;
        const definitive = ok || status === 401 || status === 403 || (status >= 300 && status < 400);
        res.resume();
        res.on('end', () => finish(ok, definitive));
        res.on('error', () => finish(false, false));
      });
    } catch {
      finish(false, false);
      return;
    }
    req.on('timeout', () => { req.destroy(); finish(false, false); });
    req.on('error', () => finish(false, false));
    req.end();
  });
}

/** 单次探测上游是否可达（任何 HTTP 状态码都算可达） */
function probeOnce(up) {
  return new Promise((resolve) => {
    const client = up.protocol === 'https:' ? https : http;
    const req = client.get(
      { host: up.host, port: up.port, path: '/', timeout: 2500, ...tlsOptionsOf(up) },
      (res) => {
        res.resume();
        resolve(true);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

/** DSH 界面可能比插件晚起来，所以重试若干次再下结论 */
async function verifyUpstream(up, note, attempts = 8, intervalMs = 2000) {
  for (let i = 1; i <= attempts; i += 1) {
    if (await probeOnce(up)) {
      note('info', `Upstream self-check passed: ${up.host}:${up.port} (attempt ${i}; a 401 is normal "no ticket")`);
      return true;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  note('error', `Upstream self-check keeps failing: cannot reach ${up.host}:${up.port} — set upstream to the port the DSH UI actually uses, or to auto`);
  return false;
}

// ---------------------------------------------------------------- 入口

/** Connection supplies the legacy ticket API; webServer is required to find and proxy the GUI. */
export const inject = ['connection', 'webServer'];

export function apply(ctx) {
  // ---------------------------------------------------------------- 唯一配置源：本用户 JSON
  // 注意：这里**不看** DSH 传进来的 config —— 插件不读也不写 profile 的 cordis.patch.yml。
  const configFile = localConfigPath();
  const bootNotes = [];
  let cfg;
  const read = readLocalConfigFile(configFile);
  if (read.ok) {
    cfg = normalizeConfig(read.config);
  } else if (read.missing) {
    cfg = normalizeConfig({});
    try {
      writeLocalConfigFile(configFile, cfg);
      bootNotes.push([
        'info',
        `Created this user's config at ${configFile} (from code defaults; the plugin neither reads nor writes a shared profile)`,
      ]);
    } catch (err) {
      bootNotes.push(['warn', `Failed to create this user's config (${err?.message}); using defaults in memory for this run: ${configFile}`]);
    }
  } else {
    // 内容坏了：先备份、再按默认值重建；IO 类错误（权限 / 被占用）不动原文件
    const contentProblem = read.reason === 'Top level is not an object' || String(read.reason ?? '').startsWith('Not valid JSON');
    let backup = '';
    cfg = normalizeConfig({});
    if (contentProblem) {
      try {
        backup = `${configFile}.bad-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        fs.renameSync(configFile, backup);
      } catch { backup = ''; }
      try {
        writeLocalConfigFile(configFile, cfg);
        bootNotes.push([
          'warn',
          `Cannot read this user's config (${read.reason})${backup ? `, backed up as ${backup}` : ''}; rebuilt from defaults: ${configFile}`,
        ]);
      } catch (err) {
        bootNotes.push(['warn', `Cannot read this user's config (${read.reason}) and rebuilding it failed (${err?.message}); using defaults for this run`]);
      }
    } else {
      bootNotes.push(['warn', `Cannot read this user's config (${read.reason}); using defaults for this run: ${configFile}`]);
    }
  }
  let configRevision = 1;
  const notes = [];
  let urls = [];
  let servers = [];
  /**
   * Loopback mirrors: key `addr|scheme|port` → `{ key, addr, target, port, server, lastUsed }`.
   * One listener per target port, created on first link and closed when idle or when the
   * main listener restarts.
   */
  const mirrors = new Map();
  /** One in-flight bind per mirror key, so two clicks cannot start two listeners. */
  const mirrorPending = new Map();
  let mirrorSweep = null;
  /** Per-run id: a mirror cookie minted before a restart is refused after it. */
  let loopBootId = '';
  let ticket = null; // 当前进程的 DSH token：给「已解锁但还没有 DSH cookie」的请求补票
  let closed = false;
  let cookieSecret = ''; // start() 里从持久化密钥读出来

  /**
   * The signing key of one unlock cookie: derived from the persisted secret AND the current
   * access code. Changing the code therefore revokes every device. The old design kept the
   * two decoupled, so a leaked cookie outlived every password change.
   */
  const cookieKeyOf = () => hmacHex(cookieSecret, `unlock:${cfg.accessCode}`);

  /** Mint one device's cookie: `v2.<issued>.<nonce>.<mac>`, all server-checkable. */
  function mintUnlockCookie() {
    const issued = String(Date.now());
    const nonce = randomBytes(9).toString('hex');
    return `${UNLOCK_COOKIE_VERSION}.${issued}.${nonce}.${hmacHex(cookieKeyOf(), `${issued}.${nonce}`)}`;
  }

  /** Whether a presented value is one of our cookies, unexpired and correctly signed. */
  function verifyUnlockCookie(value) {
    const parts = String(value ?? '').split('.');
    if (parts.length !== 4 || parts[0] !== UNLOCK_COOKIE_VERSION) return false;
    // Sign the exact text that was sent, so one cookie has exactly one valid spelling.
    const issuedRaw = parts[1];
    if (!/^\d{1,16}$/.test(issuedRaw)) return false;
    const issued = Number(issuedRaw);
    if (!Number.isSafeInteger(issued) || issued <= 0) return false;
    const age = Date.now() - issued;
    if (age < 0 || age > UNLOCK_TTL_MS) return false;
    return sameSecret(hmacHex(cookieKeyOf(), `${issuedRaw}.${parts[2]}`), parts[3]);
  }
  let bans = new Set();
  /** Timed blocks: peer → the instant the block lifts. Manual denyCidrs entries have no entry here. */
  let banUntil = new Map();
  /** Recent wrong-code attempts inside the window: peer → { first, count }. */
  const failures = new Map();
  let bansCheckedAt = 0;
  /** 待答选择 + 电脑窗口可见性：安卓外壳靠它决定要不要弹状态栏通知 */
  const choice = createChoiceCenter();
  /** 手机端缓存的计数（只进状态文件与设置页自检；宿主不缓存任何正文） */
  const cacheStats = createCacheStats();
  /** 流量账：按 URL 记字节，用来回答「大流量到底花在哪儿」（只进内存，不落盘） */
  const trafficStats = createTrafficStats();

  function render() {
    return [
      '# dsh-plugin-remote-access status (this file contains access tokens, which grant local control — do not share it)',
      `# Updated: ${new Date().toISOString()}`,
      '',
      urls.length ? `Remote access URL: ${urls.join('  ')}` : 'Remote access URL: (not generated yet)',
      cfg.accessCode && urls.length ? `Phone access: ${urls[0].split('?')[0]} — open it directly and enter the access password once` : '',
      `Unlock password: ${cfg.accessCode ? 'set (3 failed attempts block the address for 15 min)' : 'not set (ticketed URL required)'}`,
      `Blocked hosts: ${[...new Set([...bannedHostsOf(cfg.denyCidrs), ...bans])].join(', ') || '(none)'}` +
        '(manual entries: delete under Settings → Remote access → Excluded subnets; wrong-code blocks are timed and lift by themselves)',
      `Access secret: ${secretPathOf()} (unlock cookies are signed with it plus the current password; changing the password, or deleting this file, makes every device re-enter the password)`,
      `This user's config: ${configFile} (the only config source; the plugin neither reads nor writes a shared profile)`,
      `Phone cache: ${(() => {
        if (cfg.cacheEnabled === false) return 'off (cacheEnabled=false)';
        return (
          `Content-addressed immutable · no validator for ${cfg.cacheTtlMinutes} min (SWR ${CACHE_SWR_SECONDS / 3600} h) · ` +
          `fingerprint probe ${cfg.cacheProbe === false ? 'off' : 'on'} · response bodies never touch the host disk`
        );
      })()}`,
      `Cache counters: immutable ${cacheStats.immutable} · validated ${cacheStats.validated} · ` +
        `no validator ${cacheStats.ttl} (small-asset buffer ${cacheStats.inline}, probes ${cacheStats.probe}, probe failures ${cacheStats.probeFail}) · ` +
        `304s returned to the phone ${cacheStats.notModified} times`,
      `Loopback links: ${(() => {
        if (cfg.loopbackLinks !== true) return 'off (loopbackLinks=false) — a 127.0.0.1 link on the phone opens nothing';
        const ports = Array.isArray(cfg.loopbackPorts) && cfg.loopbackPorts.length ? `ports ${cfg.loopbackPorts.join(', ')}` : 'any port';
        return `on (${ports}, mirrors ${mirrors.size}/${cfg.loopbackMaxPorts}, idle close ${cfg.loopbackIdleMinutes} min)`;
      })()}`,
      // 流量账：排查「退出重进还是大流量」就看这几行 —— 谁在重传、重传了多少字节
      ...(() => {
        const t = trafficView(trafficStats, 5);
        const lines = [
          `Traffic (since ${new Date(t.since).toISOString()}): sent ${humanBytes(t.totalOut)}` +
            `(of which uncached ${humanBytes(t.uncachedOut)}) · received ${humanBytes(t.totalIn)}` +
            ` · WebSocket sent ${humanBytes(t.wsOut)} / received ${humanBytes(t.wsIn)}`,
        ];
        for (const row of t.top) {
          lines.push(
            `  sent ${humanBytes(row.out)} (${row.hits} times${row.cached === row.hits ? ', all cached' : `, ${row.hits - row.cached} uncached`})  ${row.key}` +
              `${row.reason ? ` —— ${row.reason}` : ''}`,
          );
        }
        if (t.top.length === 0) lines.push('  (no traffic recorded yet)');
        return lines;
      })(),
      `Pending choices: ${
        cfg.notifyOnChoice
          ? `${choice.pendingCount()} pending (a notification appears when the Android app is in the background)`
          : 'notifications off (notifyOnChoice=false)'
      }`,
      `Round finished: ${(() => {
        const last = choice.finish();
        const flag = cfg.notifyOnFinish ? 'phone is notified' : 'notifications off (notifyOnFinish=false)';
        if (!last) return `no round has finished yet (${flag})`;
        const when = new Date(last.at).toISOString();
        return last.ok
          ? `last round: finished normally (${Math.max(1, Math.round((last.ms || 0) / 1000))} s, ${when}) · ${flag}`
          : `last round: ended with an error — ${last.reason}: ${last.message} (${when}) · ${flag}`;
      })()}`,
      `Desktop window: ${(() => {
        const d = choice.desktopView();
        if (!d.known) return 'unknown (the desktop page never reported; phone treats it as not visible)';
        return `${d.visible ? 'visible' : 'not visible'} (reported ${new Date(d.at).toISOString()})`;
      })()}`,
      `Phone: ${(() => {
        const p = choice.phone();
        if (!p) return 'never reported yet (the shell sends one with every poll)';
        const banner = p.notifications && p.importance >= 4;
        return (
          `App ${p.app}, notifications ${p.notifications ? 'on' : 'off'}, banner channel importance=${p.importance}` +
          `${banner ? '' : '(no banner possible)'} (reported ${new Date(p.at).toISOString()})`
        );
      })()}`,
      '',
      '--- Effective config ---',
      JSON.stringify({ ...cfg, accessCode: cfg.accessCode ? '***' : '' }, null, 2),
      '',
      '--- Diagnostics ---',
      ...notes.map((n) => `${n.at}  [${n.level}] ${n.msg}`),
      '',
    ].join('\n');
  }

  let statusFlushTimer = null;

  function writeStatusFile() {
    if (cfg.urlFile === 'off') return;
    // A disposed instance must not write: an upstream self-check can still be retrying.
    if (closed) return;
    try {
      fs.writeFileSync(statusPathOf(cfg), render(), { mode: 0o600 });
    } catch (err) {
      try { ctx?.logger?.warn?.(`[remote-access] Failed to write status file: ${err?.message}`); } catch { /* 忽略 */ }
    }
  }

  /**
   * Status-file writes are coalesced. `note()` runs on every rejected request, and a render
   * plus a synchronous write per request let anything that can reach the port stall the host.
   */
  function flush() {
    if (cfg.urlFile === 'off' || statusFlushTimer) return;
    statusFlushTimer = setTimeout(() => {
      statusFlushTimer = null;
      writeStatusFile();
    }, STATUS_FLUSH_MS);
    try { statusFlushTimer.unref?.(); } catch { /* 忽略 */ }
  }

  /** Write now: startup, port adopt, config saves and shutdown must not wait for the timer. */
  function flushNow() {
    if (statusFlushTimer) {
      clearTimeout(statusFlushTimer);
      statusFlushTimer = null;
    }
    writeStatusFile();
  }

  const note = (level, msg) => {
    notes.push({ at: new Date().toISOString(), level, msg });
    if (notes.length > 200) notes.splice(0, notes.length - 200); // 热重载会反复跑，别把状态文件撑爆
    const toLogger = cfg.logLevel === 'debug' || (cfg.logLevel === 'info' && level !== 'debug');
    if (toLogger) {
      try {
        if (level === 'error') ctx?.logger?.error?.(`[remote-access] ${msg}`);
        else if (level === 'warn') ctx?.logger?.warn?.(`[remote-access] ${msg}`);
        else ctx?.logger?.info?.(`[remote-access] ${msg}`);
      } catch { /* 日志不可用就算了 */ }
    }
    flush();
  };

  let ticketRetryTimer = null;
  let ticketRetryCount = 0;

  /** Adopt the launch token and turn already-published bare URLs into ticketed URLs. */
  function adoptTicket(next) {
    if (!next || next === ticket) return;
    ticket = next;
    let changed = false;
    urls = urls.map((u) => {
      const [pathPart, queryPart = ''] = String(u).split('?');
      const kept = queryPart.split('&').filter((pair) => pair !== '' && !/^token=/i.test(pair));
      kept.push(`token=${encodeURIComponent(next)}`);
      const updated = `${pathPart}?${kept.join('&')}`;
      if (updated !== u) changed = true;
      return updated;
    });
    if (changed) {
      note('info', 'Launch ticket received; ticketed URLs are ready');
      flushNow();
    }
  }

  // DSH 0.3 has no connection.authenticatedUrl. The Token provider registers
  // its signed-URL listener while the loader is still starting, so the first
  // query can race it. Retry briefly instead of publishing a ticketless URL.
  function scheduleTicketRetry() {
    if (closed || ticket || ticketRetryTimer || ticketRetryCount >= 25) return;
    ticketRetryTimer = setTimeout(() => {
      ticketRetryTimer = null;
      ticketRetryCount += 1;
      if (closed || ticket) return;
      const up = currentUp;
      if (!up) {
        scheduleTicketRetry();
        return;
      }
      const token = mintTicket(ctx, up, note, { quiet: true });
      if (token) {
        adoptTicket(token);
        return;
      }
      if (ticketRetryCount >= 25) {
        note('warn', 'Cannot mint a ticket (cannot create ticketed URLs or re-ticket requests after unlock)');
        return;
      }
      scheduleTicketRetry();
    }, 200);
    try { ticketRetryTimer.unref?.(); } catch { /* 忽略 */ }
  }

  // Also catch a late announcement from the Token provider or WebApp.
  if (typeof ctx?.on === 'function') {
    ctx.on('webserver/entry-url', (_baseUrl, entries) => {
      try {
        for (const entry of Array.isArray(entries) ? entries : []) {
          const m = /[?&]token=([^&\s]+)/.exec(typeof entry?.url === 'string' ? entry.url : '');
          if (!m) continue;
          const next = decodeURIComponent(m[1]);
          if (!next) continue;
          adoptTicket(next);
          return;
        }
      } catch (err) {
        note('warn', `Failed to capture the launch ticket from webserver/entry-url: ${err?.message}`);
      }
    });
  }

  note('info', `apply started; DSH_HOME=${process.env.DSH_HOME ?? '(not set)'} DSH_PROFILE=${process.env.DSH_PROFILE ?? '(not set)'}`);
  for (const [level, msg] of bootNotes) note(level, msg);
  // 文件里的密码如果没通过校验，**必须**看得见：静默失效会让人以为「设过了」，
  // 然后在手机上撞见 DSH 那句英文 401（以前就是这么坑的）。这里只说长度/字符要求，不回显密码本身。
  {
    const rawCode = String(unwrap(read.ok ? read.config?.accessCode : '') ?? '').trim();
    if (rawCode && !cfg.accessCode) {
      note(
        'warn',
        'The access password did not take effect: only 4–12 letters or digits are accepted, and the value currently set contains characters that are not allowed.' +
          `Change it under Settings → Remote access → Access password, or edit ${configFile} directly.`,
      );
    }
  }

  // ---------------------------------------------------------------- 待答选择与窗口可见性
  // 这一对是给安卓 App 的状态栏通知用的，两个来源都在宿主：
  //   * 模型提问 —— user-questions/request 是 host 侧的瀑布事件，我们挂一个「只观察不抢答」的监听：
  //     永远把 next() 交下去（真正回答的是官方那条 Web 回答者或回环上的客户端），只在它左右记一笔；
  //   * 电脑窗口可见吗 —— 本机页面的 client.js 往 PRESENCE_PATH POST 自己的 document.visibilityState。
  //     为什么必须由页面自己报：窗口收进托盘 / 最小化只有渲染进程知道，宿主看不到 Electron 的窗口状态。

  try {
    if (typeof ctx?.on === 'function') {
      // prepend 是必须的，不是「顺手」：这是条瀑布事件，官方那条转发监听（dsh-api-remotes）会把请求
      // 交给浏览器端持有 —— 有客户端接住时它**不会**调 next()，排在它后面的监听根本轮不到执行。
      // 而「手机在后台看着、没人回答」恰恰是我们要通知的场景，所以必须挂在最外层：
      // 每次都先经我们记一笔，再把 next() 原样交下去（我们不抢答、不改结果）。
      ctx.on('user-questions/request', (request, next) => {
        let clear = () => {};
        try {
          clear = choice.track(request);
          const waiting = choice.pendingCount();
          if (cfg.notifyOnChoice && waiting > 0) {
            note(
              'info',
              `The model is asking (${waiting} pending): ${notifyText(request?.questions?.[0]?.question, 80)}`,
            );
          }
        } catch { clear = () => {}; }
        let done;
        try {
          done = Promise.resolve(typeof next === 'function' ? next() : undefined);
        } catch (err) {
          clear();
          throw err;
        }
        // 不管回答、超时还是被取消，都要把这条待答撤下来 —— 否则手机会一直响着一条已经没人等的问题
        done.then(clear, clear);
        return done;
      }, { prepend: true });
      note('debug', 'Hooked user-questions/request (outermost): records a pending question when the model asks');
      // 审批请求：同一类「在等你」的打扰（工具要跑、要你点头）。同样挂在最外层只观察，
      // 批准/拒绝仍由官方回答者决定，我们不抢答。
      ctx.on('approval/request', (request, next) => {
        let clear = () => {};
        try {
          clear = choice.trackApproval(request);
          if (cfg.notifyOnChoice) note('info', 'A tool needs approval → phone alert queued');
        } catch (err) {
          note('warn', `Failed to record the approval request: ${err?.message}`);
        }
        let done;
        try {
          done = Promise.resolve(typeof next === 'function' ? next() : undefined);
        } catch (err) {
          clear();
          throw err;
        }
        done.then(clear, clear);
        return done;
      }, { prepend: true });
      note('debug', 'Hooked approval/request (outermost): records a pending approval when a tool needs one');
    } else {
      note('debug', 'This context has no ctx.on, so model questions are not recorded as pending (and the phone gets no notification)');
    }
  } catch (err) {
    note('warn', `Failed to attach the pending-question listener: ${err?.message}`);
  }

  // ---------------------------------------------------------------- 一轮结束的通知（正常 / 异常）
  //
  // 事件来自 DSH 自己，不是我们猜的：
  //   · `agent/status`  payload `{ agent, status }` —— running ↔ idle；running→idle 就是「这一轮跑完了」。
  //     主 agent 与子 agent 都会发，用 `agent.id === agent.session.id` 只认主 agent（子 agent 结束不打扰你）。
  //   · `agent/error`   payload `{ agent, turn, step, error }` —— 异常结束，一次拿到错误对象，
  //     按 DSH 自己的错误码分类（见 describeAgentError）。
  //
  // 为什么要防抖：循环里 `running → maintenance` 也会被映射成 idle（maintenance 期间的 status 也是 idle），
  // 所以不能一收到 idle 就报「跑完了」。真结束会一直是 idle；中间抖一下的，紧接着的 running 会把它取消。
  const FINISH_DEBOUNCE_MS = 2000;
  let finishTimer = null;
  let runStartedAt = 0;
  let runError = null;
  /** 这一轮所属会话的标题：通知里要能看出是哪条聊天 */
  let runTitle = '';
  /** 这一轮的主 agent：结束时再取一次标题，自动标题可能在这轮才生成 */
  let runAgent = null;
  /**
   * 这一轮有没有真的 `running` 过。
   *
   * 为什么必须有它：`agent/status` 不保证「running → idle」只出现一次 —— 中间态（维护 / 压缩、
   * 以及紧接着又跑一轮）都可能再发一次 idle；只防计时器的话，**一次消息会报两次「结束」**，
   * 手机上就是「一条消息弹两回」。现在的规矩很硬：**一次 running 只兑现一次结束**，
   * 没有 running 过的 idle 一律忽略。
   */
  let runActive = false;

  /** 只认主 agent：子 agent 有自己的 id，不拿 session.id 当 id */
  function isMainAgent(agent) {
    try {
      return Boolean(agent && agent.session && agent.id === agent.session.id);
    } catch {
      return false;
    }
  }

  /** 会话标题；取不到就返回空串，外壳那边会退回通用文案 */
  function sessionLabel(agent) {
    try {
      const title = agent?.session?.title;
      return typeof title === 'string' ? title.trim() : '';
    } catch {
      return '';
    }
  }

  function publishFinish() {
    const ms = runStartedAt > 0 ? Date.now() - runStartedAt : 0;
    const error = runError;
    const title = sessionLabel(runAgent) || runTitle;
    runStartedAt = 0;
    runError = null;
    runTitle = '';
    runAgent = null;
    runActive = false;
    const record = error
      ? choice.reportFinish({ ok: false, reason: error.reason, message: error.detail, ms, title })
      : choice.reportFinish({ ok: true, ms, title });
    if (cfg.notifyOnFinish) {
      note(
        'info',
        error
          ? `Turn ended with an error (${error.reason}): ${error.detail} → phone alert queued`
          : `Turn finished normally (took ${Math.max(1, Math.round(ms / 1000))} s) → phone alert queued`,
      );
    }
    return record;
  }

  try {
    if (typeof ctx?.on === 'function') {
      ctx.on('agent/status', (payload) => {
        try {
          const agent = payload?.agent;
          if (!isMainAgent(agent)) return;
          const status = String(payload?.status ?? '');
          if (status === 'running') {
            // 新的一轮开始：清掉上一轮的残留，并取消还没落地的「结束」
            runStartedAt = Date.now();
            runActive = true;
            runError = null;
            runAgent = agent;
            runTitle = sessionLabel(agent);
            if (finishTimer) {
              clearTimeout(finishTimer);
              finishTimer = null;
            }
            return;
          }
          if (status !== 'idle') return;
          if (!runActive) return; // 没有 running 过的 idle：中间态，不是「跑完了」
          if (finishTimer) clearTimeout(finishTimer);
          finishTimer = setTimeout(() => {
            finishTimer = null;
            if (!runActive) return; // 这两秒里又跑起来了 → 这一条不算结束
            try { publishFinish(); } catch (err) { note('warn', `Failed to report turn end: ${err?.message}`); }
          }, FINISH_DEBOUNCE_MS);
          finishTimer.unref?.();
        } catch (err) {
          note('warn', `Failed to handle agent/status (does not affect the run): ${err?.message}`);
        }
      });
      // 只记第一个错误：后面的多半是它的连锁反应（重试、收尾），报一串只会更糊涂
      ctx.on('agent/error', (payload) => {
        try {
          const agent = payload?.agent;
          if (!isMainAgent(agent)) return;
          if (!runError) runError = describeAgentError(payload?.error);
        } catch (err) {
          note('warn', `Failed to handle agent/error (does not affect the run): ${err?.message}`);
        }
      });
      note('debug', 'Hooked agent/status and agent/error: notifies the phone when a turn ends (normally or with an error)');
    } else {
      note('debug', 'This context has no ctx.on, so turn ends will not notify the phone');
    }
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => {
        if (finishTimer) {
          clearTimeout(finishTimer);
          finishTimer = null;
        }
      });
    }
  } catch (err) {
    note('warn', `Failed to attach the turn-end listener: ${err?.message}`);
  }

  /**
   * 本机页面回报窗口可见性的路由。
   *
   * 为什么走上游 webServer 而不是本插件自己的代理：只有本机那一页能直接打到 webServer（回环），
   * 而它是唯一知道窗口可见性的页面；手机那一端要的数据则在下一条路上（NOTIFY_PATH）。
   * 为什么要求 application/json：跨站表单只能发 text/plain 之类，发不出 JSON；
   * 要求 JSON 就等于要求一次 CORS 预检 —— 而我们不答预检，网页里的一次跨站 POST 因此打不进来。
   */
  function handlePresence(req, res) {
    const done = (code, text) => {
      try {
        res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(text ?? '');
      } catch { try { res.destroy(); } catch { /* 已经断了 */ } }
    };
    if (req.method !== 'POST') {
      done(405, '405 method not allowed\n');
      return;
    }
    if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      done(415, '415 unsupported media type: send application/json\n');
      return;
    }
    readSmallBody(req, 1024).then((body) => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        done(400, '400 bad request: body is not JSON\n');
        return;
      }
      if (!parsed || typeof parsed.visible !== 'boolean') {
        done(400, '400 bad request: expected {"visible": true|false}\n');
        return;
      }
      choice.reportDesktop(parsed.visible);
      note('debug', `Desktop page reported window visibility: ${parsed.visible ? 'visible' : 'not visible'}`);
      done(204, '');
    }).catch(() => done(400, '400 bad request\n'));
  }

  /**
   * 本插件配置的读写（唯一数据源 `$DSH_HOME/remote-access-config.json`）。
   *
   * GET  → `{ ok, path, revision, config }`
   * POST ← `{ patch: {字段: 值}, revision }`，返回写盘后的完整配置；revision 对不上回 409。
   *
   * 鉴权由挂载处负责：代理那侧要求先过访问门；上游 webServer 那侧只服务本机回环页面。
   */
  /**
   * The config as the settings page may see it.
   *
   * The access code is write-only: a reader gets `accessCode: ''` and
   * `hasAccessCode: true|false` instead of the secret. Returning it in clear let any caller
   * that passed the gate — including a forged `dsh-auth-*` cookie before the strict gate
   * existed — log in with the very value the gate protects. The page still sets a new code
   * by sending one in a patch; leaving the field blank keeps the current one.
   */
  function configView(source) {
    const plain = pickConfig(source);
    return { ...plain, accessCode: '', hasAccessCode: Boolean(plain.accessCode) };
  }

  function handleConfig(req, res, options = {}) {
    // One handler serves both mounts: the loopback route the computer's settings page uses,
    // and the proxy route a phone reaches. Only the phone is `remote`, and it may change
    // appearance and notification preferences — never networking or credentials.
    const remote = options.remote === true;
    const send = (code, body) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      } catch { try { res.destroy(); } catch { /* 已经断了 */ } }
    };
    if (req.method === 'GET') {
      send(200, { ok: true, path: configFile, revision: configRevision, config: configView(cfg) });
      return;
    }
    if (req.method !== 'POST') {
      send(405, { ok: false, error: '405 method not allowed' });
      return;
    }
    if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      send(415, { ok: false, error: '415 unsupported media type: send application/json' });
      return;
    }
    if (remote) {
      const crossOrigin = sameOriginOf(req);
      if (!crossOrigin.ok) {
        req.resume(); // drain, or the next request on this keep-alive socket parses garbage
        send(403, { ok: false, error: `cross-origin config write refused: ${crossOrigin.why}` });
        return;
      }
    }
    readSmallBody(req, 64 * 1024).then((body) => {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        send(400, { ok: false, error: 'body is not JSON' });
        return;
      }
      const rawPatch = parsed?.patch;
      if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
        send(400, { ok: false, error: 'expected {"patch": {…}}' });
        return;
      }
      if (parsed.revision !== undefined && Number(parsed.revision) !== configRevision) {
        send(409, {
          ok: true,
          error: 'revision mismatch',
          path: configFile,
          revision: configRevision,
          config: configView(cfg),
        });
        return;
      }
      // The access code is write-only, so a read-modify-write client that echoes the GET
      // result back would send `accessCode: ''` and silently disable the gate. Blank means
      // "keep"; clearing is an explicit `clearAccessCode: true`.
      const patch = { ...rawPatch };
      if (remote) {
        const blocked = Object.keys(patch).filter((key) => !REMOTE_EDITABLE_KEYS.has(key));
        if (blocked.length) {
          send(403, {
            ok: false,
            error: `this page cannot change ${blocked.join(', ')}; networking and credentials are edited on the computer`,
          });
          return;
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'accessCode')) {
        const text = String(patch.accessCode ?? '').trim();
        if (text === '') delete patch.accessCode;
        else if (!/^[A-Za-z0-9]{4,12}$/.test(text)) {
          // Fail closed: a value the gate would reject must not silently switch the gate off.
          send(400, { ok: false, error: 'the access code must be 4–12 letters or digits; the previous code is unchanged' });
          return;
        } else patch.accessCode = text;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'clearAccessCode')) {
        if (patch.clearAccessCode === true) patch.accessCode = '';
        delete patch.clearAccessCode;
      }
      try {
        const next = persistConfig({ ...pickConfig(cfg), ...patch }, 'Settings page', { restart: false });
        send(200, { ok: true, path: configFile, revision: configRevision, config: configView(next) });
        // 先把回执发出去，再重挂监听：start() 会 closeAllConnections()，
        // 同步做会把正在回执的这条 POST 自己掐掉（远程页面看到的是「连接被重置」）。
        // 只有会改绑定/上游/限流的键才需要重挂：改个外观或密码不该把手机正在用的连接弹掉。
        const needsRestart = Object.keys(patch).some((key) => RESTART_KEYS.has(key));
        if (!needsRestart) {
          note('debug', 'Config saved; no listener-relevant key changed, so the listener stays up');
          return;
        }
        setImmediate(() => {
          if (!closed) {
            try { start(); } catch (err) { note('error', `Failed to re-attach listeners with the new config: ${err?.message}`); }
          }
        });
      } catch (err) {
        send(500, { ok: false, error: String(err?.message ?? err) });
      }
    }).catch(() => send(400, { ok: false, error: 'bad request' }));
  }

  /**
   * Default permission preset for sessions created next.
   *
   * DSH renders its permission picker only when a Session projection exists, so a brand-new
   * session has no way to choose one. This endpoint reports the deployment catalog and writes
   * `permission.defaultPreset` through the Host settings service; the composer chip in
   * `client.js` calls it.
   */
  /**
   * Geometry audit sink (ticket 01). The remote page collects its own DOM rects when opened
   * with `?ra=audit` and posts them here; one JSON file per run under
   * `<DSH_HOME>/remote-access-audit/`. No credentials are stored: the payload is layout only.
   */
  async function handleAudit(req, res) {
    const send = (code, body) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      } catch { try { res.destroy(); } catch { /* already gone */ } }
    };
    if (req.method !== 'POST') { send(405, { ok: false, error: 'method not allowed' }); return; }
    const crossOrigin = sameOriginOf(req);
    if (!crossOrigin.ok) {
      req.resume(); // drain, or the next request on this keep-alive socket parses garbage
      send(403, { ok: false, error: `cross-origin audit post refused: ${crossOrigin.why}` });
      return;
    }
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2_000_000) { send(413, { ok: false, error: 'payload too large' }); req.destroy(); return; }
        chunks.push(chunk);
      }
    } catch { return; }
    let data;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      send(400, { ok: false, error: 'body is not JSON' });
      return;
    }
    try {
      const dir = path.join(dshHomeOf(), 'remote-access-audit');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = path.join(dir, `audit-${stamp}.json`);
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      send(200, { ok: true, file });
    } catch (err) {
      send(500, { ok: false, error: String(err?.message || err) });
    }
  }

  async function handlePermission(req, res) {
    const send = (code, body) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      } catch { try { res.destroy(); } catch { /* 已经断了 */ } }
    };
    const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : undefined;
    if (!presets || typeof presets.catalog !== 'function') {
      send(503, { ok: false, error: 'permission presets are not available on this host' });
      return;
    }
    let catalog;
    try {
      catalog = presets.catalog();
    } catch (err) {
      send(500, { ok: false, error: String(err?.message ?? err) });
      return;
    }
    const options = (catalog?.options ?? []).map((option) => ({
      value: String(option.value),
      name: String(option.name ?? ''),
      description: String(option.description ?? ''),
    }));
    if (req.method === 'GET') {
      let current = String(catalog?.defaultPreset ?? options[0]?.value ?? '');
      let revision;
      try {
        const settings = ctx.get('settings');
        const described = settings?.describe?.() ?? [];
        const view = Array.isArray(described) ? described.find((entry) => entry?.ns === 'permission') : undefined;
        if (typeof view?.value?.defaultPreset === 'string') current = view.value.defaultPreset;
        if (Number.isInteger(view?.revision)) revision = view.revision;
      } catch { /* 用 catalog 自带的默认值 */ }
      send(200, { ok: true, current, revision, options });
      return;
    }
    if (req.method !== 'POST') {
      send(405, { ok: false, error: '405 method not allowed' });
      return;
    }
    if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      send(415, { ok: false, error: '415 unsupported media type: send application/json' });
      return;
    }
    let body;
    try {
      body = JSON.parse(await readSmallBody(req, 16 * 1024));
    } catch {
      send(400, { ok: false, error: 'body is not JSON' });
      return;
    }
    const next = String(body?.defaultPreset ?? '');
    // Auto and custom are session-only: DSH rejects auto as a future-session default, and
    // accepting it here would resurrect the R-01 failure for every new chat.
    if (next === 'auto' || next === 'custom') {
      send(400, { ok: false, error: `preset cannot be a default: ${next}` });
      return;
    }
    if (!options.some((option) => option.value === next)) {
      send(400, { ok: false, error: `unknown preset: ${next || '(empty)'}` });
      return;
    }
    const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined;
    if (!settings || typeof settings.update !== 'function') {
      send(503, { ok: false, error: 'settings service is not available' });
      return;
    }
    try {
      // Run the write on a later tick. A settings update triggers a config reload, and doing
      // that synchronously inside this webServer handler lands inside the plugin's own HMR
      // transaction ("HMR transactions cannot be nested"). One setImmediate later is outside it.
      await new Promise((resolve, reject) => {
        setImmediate(() => {
          settings.update('permission', { defaultPreset: next }).then(resolve, reject);
        });
      });
      note('info', `Default permission preset for new sessions set to ${next}`);
      send(200, { ok: true, current: next });
    } catch (err) {
      send(500, { ok: false, error: String(err?.message ?? err) });
    }
  }

  try {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
    if (webServer && typeof webServer.register === 'function') {
      ctx.effect(() => webServer.register({
        kind: 'exact',
        path: PRESENCE_PATH,
        handler: (req, res) => {
          // 与代理同一条纪律：这里的同步异常一样会变成 uncaughtException 带走宿主
          try {
            handlePresence(req, res);
          } catch (err) {
            note('error', `Exception while handling the visibility report (caught): ${err?.message}`);
            try { res.destroy(); } catch { /* 已经断了 */ }
          }
        },
      }), 'remote-access: window visibility report');
      note('debug', `Registered ${PRESENCE_PATH}: local pages report window visibility through it`);

      // 本机页面的设置表单走这条：只读写本用户 JSON，不碰 DSH 的 settings / profile
      ctx.effect(() => webServer.register({
        kind: 'exact',
        path: CONFIG_PATH,
        handler: (req, res) => {
          try {
            handleConfig(req, res);
          } catch (err) {
            note('error', `Exception while handling the config request (caught): ${err?.message}`);
            try { res.destroy(); } catch { /* 已经断了 */ }
          }
        },
      }), 'remote-access: user config');
      note('debug', `Registered ${CONFIG_PATH} (local): the settings page reads and writes ${configFile}`);

      // 新会话默认权限：本机页面与手机页面走同一个处理函数
      ctx.effect(() => webServer.register({
        kind: 'exact',
        path: PERMISSION_PATH,
        handler: (req, res) => {
          handlePermission(req, res).catch((err) => {
            note('error', `Exception while handling the permission request (caught): ${err?.message}`);
            try { res.destroy(); } catch { /* 已经断了 */ }
          });
        },
      }), 'remote-access: default permission preset');
    } else {
      note(
        'debug',
        'No webServer available, so local pages cannot report window visibility or read/write the config — the phone treats the window as not visible (and notifies as usual)',
      );
    }
  } catch (err) {
    note('warn', `Failed to register the visibility route: ${err?.message}`);
  }

  // ---------------------------------------------------------------- 拉黑
  // 连错三次密码 → 该地址封 15 分钟，**只在内存里**，到点自动解封；不写用户配置，
  // 也就没有「一条网页表单把手机永久锁在门外」这条路。配置里的单主机 denyCidrs
  // （设置页「排除的网段」）仍然是权威的永久封禁，按人手写、人手删。

  /**
   * 拉黑来源：配置里的单主机 denyCidrs（永久，权威）+ 本进程记下的定时封禁（到期自动消失）。
   * force=true 才按配置**重建**（设置页删掉某项 → 重挂监听 → 到这儿生效）。
   */
  function refreshBans(force) {
    const now = Date.now();
    if (!force && now - bansCheckedAt < 1000) return; // 别每个请求都读盘
    bansCheckedAt = now;
    if (force) {
      bans = new Set();
      banUntil = new Map([...banUntil].filter(([, until]) => until > now));
      for (const host of banUntil.keys()) bans.add(host);
    }
    for (const host of bannedHostsOf(cfg.denyCidrs)) bans.add(host);
  }

  /**
   * Record one wrong access code. The block is timed and memory-only: nothing about it is
   * written to the user's config, so it can lift by itself and no page can make it permanent.
   *
   * @returns {{ banned: boolean, count: number }} what to tell the peer
   */
  async function ban(peer) {
    refreshBans(false);
    const now = Date.now();
    // Drop attempts that fell outside the window so the map cannot grow without bound.
    if (failures.size > 256) {
      for (const [who, seen] of failures) if (now - seen.first >= FAILURE_WINDOW_MS) failures.delete(who);
    }
    const seen = failures.get(peer);
    const inside = seen !== undefined && now - seen.first < FAILURE_WINDOW_MS;
    const count = inside ? seen.count + 1 : 1;
    const first = inside ? seen.first : now;
    if (count < FAILURE_LIMIT) {
      failures.set(peer, { first, count });
      note('warn', `${peer} entered a wrong password (${count}/${FAILURE_LIMIT}); ${FAILURE_LIMIT - count} more blocks this address for ${Math.round(BAN_MS / 60000)} min`);
      return { banned: false, count };
    }
    failures.delete(peer);
    bans.add(peer);
    banUntil.set(peer, now + BAN_MS);
    bansCheckedAt = 0;
    note('warn', `${peer} entered the wrong password ${FAILURE_LIMIT} times and is blocked for ${Math.round(BAN_MS / 60000)} min; the block lifts by itself`);
    return { banned: true, count };
  }

  // ---------------------------------------------------------------- 访问门
  // accessCode 为空时整扇门是「透明的」：行为与以前完全一致（裸地址交给 DSH 自己 401）。

  const gate = {
    get accessCode() { return cfg.accessCode; },
    get statusPath() { return statusPathOf(cfg); },
    mintCookie: mintUnlockCookie,
    banned(peer) {
      refreshBans(false);
      if (!bans.has(peer)) return false;
      const until = banUntil.get(peer);
      if (until === undefined) return true; // manual denyCidrs entry: permanent until removed by hand
      if (until > Date.now()) return true;
      bans.delete(peer);
      banUntil.delete(peer);
      // A manual single-host entry in denyCidrs outlives the timed block; keep it.
      if (bannedHostsOf(cfg.denyCidrs).has(peer)) {
        bans.add(peer);
        return true;
      }
      note('info', `Ban on ${peer} lifted after ${Math.round(BAN_MS / 60000)} min`);
      return false;
    },
    ban,
    /** Called on a successful unlock: the wrong-code counter for that peer starts over. */
    clearFailures(peer) {
      failures.delete(peer);
    },
    /**
     * 已授权：带票（**必须是本实例当前那张**）、DSH 自己的 cookie，或我们发过的放行 cookie。
     * 为什么票要校验：每次启动/换实例都会换一张 token，从旧网址或别的实例抄来的票在 DSH 那里
     * 只会换来 401（那句英文提示）。这里判成「没授权」，于是能落到解锁页、或者走 DSH 自己的 401。
     */
    authorize(req) {
      const found = /(?:[?&])token=([^&]*)/.exec(String(req.url ?? ''));
      if (found) {
        try {
          if (decodeURIComponent(found[1]) === ticket) return true;
        } catch { /* 票的编码坏了，就当没票 */ }
      }
      const cookie = String(req.headers.cookie ?? '');
      if (cfg.accessCode) {
        // With a code set, the unlock cookie is the only pass-through credential besides the
        // ticket. A `dsh-auth-*` cookie on its own must not authorize: DSH minted one for
        // every device that ever unlocked and it outlives the code, so accepting it would
        // make a password change revoke nothing.
        return verifyUnlockCookie(cookieNamed(cookie, UNLOCK_COOKIE));
      }
      return /dsh-auth-/i.test(cookie);
    },
    /**
     * Strict authorization for the endpoints this plugin answers itself
     * (`/__remote_access__/config`, `/notify`, `/cache`) and for WebSocket upgrades.
     *
     * `authorize()` trusts a cookie by its name, which is fine for pass-through traffic
     * because the upstream validates it — but these endpoints never reach the upstream.
     * Before this check existed, `Cookie: dsh-auth-x=1` read back the access code in
     * clear text from any peer inside the allowed range. Accept a DSH cookie only after
     * the upstream itself accepts it.
     */
    async authorizeStrict(req) {
      const found = /(?:[?&])token=([^&]*)/.exec(String(req.url ?? ''));
      if (found) {
        try {
          if (decodeURIComponent(found[1]) === ticket) return true;
        } catch { /* 票的编码坏了，就当没票 */ }
      }
      const cookie = String(req.headers.cookie ?? '');
      if (cfg.accessCode) return verifyUnlockCookie(cookieNamed(cookie, UNLOCK_COOKIE));
      if (!dshAuthCookieOf(cookie)) return false;
      // Replay the whole Cookie header, not one pair: after a DSH restart the browser
      // holds the old `dsh-auth-…` (30 days) and the new one, and Chromium sends the
      // older first. Sending only that pair made every strict endpoint answer 401 for
      // a perfectly valid page. The upstream picks the cookie it knows.
      const host = cfg.rewriteHost
        ? `${currentUp?.host}:${currentUp?.port}`
        : String(req.headers.host ?? `${currentUp?.host}:${currentUp?.port}`);
      return verifyDshCookie(currentUp, cookie, host);
    },
    /**
     * Authorization that needs no upstream round-trip: the current ticket, or our unlock
     * cookie. The ticket auto-repair uses this and nothing else — repairing a request
     * that only presented a `dsh-auth-*` name would hand any peer a real DSH session.
     */
    authorizeForRepair(req) {
      const found = /(?:[?&])token=([^&]*)/.exec(String(req.url ?? ''));
      if (found) {
        try {
          if (decodeURIComponent(found[1]) === ticket) return true;
        } catch { /* 票的编码坏了，就当没票 */ }
      }
      const cookie = String(req.headers.cookie ?? '');
      return Boolean(cfg.accessCode) && verifyUnlockCookie(cookieNamed(cookie, UNLOCK_COOKIE));
    },
    /** 给已授权但还没有 DSH cookie 的请求补票；force=true 时连「已有 DSH cookie」也照样补
     *  （只在自动修复那条路上用：cookie 失效时得靠票把 DSH 重新认下来） */
    withTicket(url, cookie, force = false) {
      if (!force && /dsh-auth-/i.test(String(cookie ?? ''))) return url;
      if (!ticket) return url;
      // The ticket is a bearer credential for this instance. Hand it only to the upstream
      // this plugin resolved, and only while that upstream is this machine: a repointed
      // upstream would receive the token in the query string.
      if (!currentUp || !isLoopbackHost(currentUp.host)) return url;
      // 票要作为查询参数追加，但不能破坏原有的查询串：
      // 以前用正则把 `&token=..&` 整段吞掉，`?a=1&token=X&b=2` 会变成 `?a=1b=2`。
      const [pathPart, queryPart = ''] = String(url).split('?');
      const kept = queryPart.split('&').filter((pair) => pair !== '' && !/^token=/i.test(pair));
      kept.push(`token=${encodeURIComponent(ticket)}`);
      return `${pathPart}?${kept.join('&')}`;
    },
  };

  // 设置页读写的是本插件自己的 `/__remote_access__/config` 端点（见下面的 handleConfig）：
  // 它只碰 `$DSH_HOME/remote-access-config.json`，不经过 DSH 的 settings / configEditor。

  // ---------------------------------------------------------------- 回环镜像：开、关、发牌

  /** Signing key for mirror cookies: same persisted secret and access code as the unlock gate. */
  const loopCookieKeyOf = () => hmacHex(cookieKeyOf(), `loop:${cfg.accessCode}`);

  /**
   * `loop.<version>.<boot>.<issued>.<nonce>.<scheme>.<port>.<peer>.<mac>`
   *
   * Bound to one target, one peer and one run of the listener: a link that leaks (history,
   * logs, a screenshot) is useless from another address, and a restart voids every mirror
   * cookie because the mirrors themselves are gone.
   */
  /** The peer as one dot-free token: an address contains dots (IPv4) or colons (IPv6). */
  const peerTokenOf = (peer) => Buffer.from(String(peer)).toString('hex');

  function mintLoopCookie(scheme, port, peer) {
    const issued = String(Date.now());
    const nonce = randomBytes(9).toString('hex');
    const payload = `loop.${LOOP_COOKIE_VERSION}.${loopBootId}.${issued}.${nonce}.${scheme}.${port}.${peerTokenOf(peer)}`;
    return `${payload}.${hmacHex(loopCookieKeyOf(), payload)}`;
  }

  function verifyLoopCookie(value, scheme, port, peer) {
    const parts = String(value ?? '').split('.');
    if (parts.length !== 9 || parts[0] !== 'loop' || parts[1] !== LOOP_COOKIE_VERSION) return false;
    if (parts[2] !== loopBootId) return false;
    const issued = Number(parts[3]);
    if (!Number.isSafeInteger(issued) || issued <= 0) return false;
    const age = Date.now() - issued;
    if (age < 0 || age > LOOP_TTL_MS) return false;
    if (parts[5] !== scheme || Number(parts[6]) !== Number(port)) return false;
    if (parts[7] !== peerTokenOf(peer)) return false;
    const payload = parts.slice(0, 8).join('.');
    return sameSecret(hmacHex(loopCookieKeyOf(), payload), parts[8]);
  }

  /** Whether a link to `port` may be opened: master switch plus the optional allowlist. */
  function loopPortAllowed(port) {
    if (cfg.loopbackLinks !== true) return false;
    const list = Array.isArray(cfg.loopbackPorts) ? cfg.loopbackPorts : [];
    return list.length === 0 || list.includes(Number(port));
  }

  function closeMirror(entry) {
    mirrors.delete(entry.key);
    // The keep-alive pool first: a free socket would otherwise hold the server open forever.
    try { entry.server?.raDispose?.(); } catch { /* 忽略 */ }
    try { entry.server?.closeAllConnections?.(); } catch { /* 忽略 */ }
    try { entry.server?.close(); } catch { /* 已关闭 */ }
  }

  function closeMirrors() {
    for (const entry of [...mirrors.values()]) closeMirror(entry);
    // Bind-on-demand results that have not settled yet: their onListening sees a newer
    // listenSeq and closes itself, so the map must not keep the promise around.
    mirrorPending.clear();
    if (mirrorSweep) {
      clearInterval(mirrorSweep);
      mirrorSweep = null;
    }
  }

  /**
   * How often the sweep runs and how long a mirror may sit unused. The env overrides exist
   * for the tests only; leave them unset in normal use.
   */
  function loopSweepMs() {
    const raw = Number(process.env.RA_LOOP_SWEEP_MS ?? NaN);
    return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
  }
  function loopIdleMs() {
    const raw = Number(process.env.RA_LOOP_IDLE_MS ?? NaN);
    return Number.isFinite(raw) && raw > 0 ? raw : Math.max(1, cfg.loopbackIdleMinutes) * 60_000;
  }

  /** Close mirrors nobody used for `loopbackIdleMinutes`; a stale cookie then stops working. */
  function startMirrorSweep() {
    if (mirrorSweep) return;
    mirrorSweep = setInterval(() => {
      const limit = loopIdleMs();
      const now = Date.now();
      for (const entry of [...mirrors.values()]) {
        if (now - entry.lastUsed > limit) {
          note('debug', `Loopback mirror 127.0.0.1:${entry.target.port} idle for ${Math.round((now - entry.lastUsed) / 1000)} s → closed`);
          closeMirror(entry);
        }
      }
    }, loopSweepMs());
    try { mirrorSweep.unref?.(); } catch { /* 忽略 */ }
  }

  /**
   * Listen for mirrors in the browser, and hand it one token for one target.
   * The response is the first URL to open: the handshake path on the mirror origin.
   *
   * One in-flight bind per key: two clicks on the same link must not race into two
   * listeners, where the loser's server would keep running outside the map.
   */
  function ensureMirror(addr, scheme, port) {
    const key = `${addr}|${scheme}|${port}`;
    const found = mirrors.get(key);
    if (found) {
      found.lastUsed = Date.now();
      return Promise.resolve(found);
    }
    const inflight = mirrorPending.get(key);
    if (inflight) return inflight;
    if (mirrors.size >= Math.max(1, cfg.loopbackMaxPorts)) {
      let oldest = null;
      for (const entry of mirrors.values()) if (oldest === null || entry.lastUsed < oldest.lastUsed) oldest = entry;
      if (oldest) {
        note('info', `Loopback mirror limit (${cfg.loopbackMaxPorts}) reached: closing the least recently used one (127.0.0.1:${oldest.target.port})`);
        closeMirror(oldest);
      }
    }
    const target = { protocol: scheme === 'https' ? 'https:' : 'http:', host: '127.0.0.1', port };
    const entry = { key, addr, target, port: 0, server: null, lastUsed: Date.now() };
    const seq = listenSeq;
    const peerOf = (req) => bareIp(req.socket.remoteAddress);
    const pending = new Promise((resolve, reject) => {
      let settled = false;
      let server = null;
      try {
        server = startLoopMirror(addr, cfg, target, note, {
          allowed: (peer) => peerAllowed(peer, cfg) && !gate.banned(peer),
          touch: () => { entry.lastUsed = Date.now(); },
          handshake: (req, res) => handleLoopHandshake(req, res, entry),
          authorized: (req) => verifyLoopCookie(
            cookieNamed(String(req.headers.cookie ?? ''), LOOP_COOKIE), scheme, port, peerOf(req),
          ),
          onListening: (actual) => {
            if (settled) return;
            // 监听已经重挂/进程已退出：这次绑定来晚了，关掉它，别留一个没人管的监听
            if (closed || seq !== listenSeq) {
              settled = true;
              try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
              try { server?.close(); } catch { /* 忽略 */ }
              reject(new Error('the remote entry restarted while this mirror was binding'));
              return;
            }
            entry.port = actual;
            entry.server = server;
            mirrors.set(key, entry);
            settled = true;
            resolve(entry);
          },
          onError: (err) => {
            if (settled) return;
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err?.message ?? err)));
          },
        });
        entry.server = server;
      } catch (err) {
        // 绑定地址本身不合法（网卡刚消失）时 listen 会同步抛：这里收掉，别把请求挂死
        reject(err);
      }
    });
    mirrorPending.set(key, pending);
    const forget = () => { if (mirrorPending.get(key) === pending) mirrorPending.delete(key); };
    pending.then(forget, forget);
    return pending;
  }

  /** First request on a mirror origin: trade the minted token for a cookie, then redirect. */
  function handleLoopHandshake(req, res, entry) {
    const scheme = entry.target.protocol === 'https:' ? 'https' : 'http';
    let token = '';
    let wanted = '/';
    try {
      const url = new URL(String(req.url ?? '/'), 'http://x');
      token = String(url.searchParams.get('t') ?? '');
      wanted = String(url.searchParams.get('p') ?? '/');
    } catch { /* 解析不了就按没带令牌 */ }
    if (!verifyLoopCookie(token, scheme, entry.target.port, bareIp(req.socket.remoteAddress))) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('403 forbidden: this link is not valid for this port (open it again from the DSH page)\n');
      return;
    }
    const location = wanted.startsWith('/') && !wanted.startsWith('//') && !/[\r\n\\]/.test(wanted) ? wanted : '/';
    entry.lastUsed = Date.now();
    res.writeHead(302, {
      location,
      'set-cookie': `${LOOP_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(LOOP_TTL_MS / 1000)}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end();
  }

  /**
   * POST `/__remote_access__/loop` — the remote page asks where a loopback link went.
   * Body `{ port, scheme?, path }`; answer `{ ok, url }` or `{ ok:false, error }`.
   */
  async function handleLoopMint(req, res) {
    const reply = (code, body) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      } catch { /* 下游已经断了 */ }
    };
    if (req.method !== 'POST') return reply(405, { ok: false, error: 'POST only' });
    if (!(await gate.authorizeStrict(req))) return reply(401, { ok: false, error: 'unauthorized' });
    let body = null;
    try {
      body = JSON.parse(await readSmallBody(req, 4096));
    } catch {
      return reply(400, { ok: false, error: 'bad body' });
    }
    const port = Number(body?.port);
    const scheme = body?.scheme === 'https' ? 'https' : 'http';
    const targetPath = String(body?.path ?? '/');
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      return reply(400, { ok: false, error: 'bad port' });
    }
    if (!targetPath.startsWith('/') || targetPath.startsWith('//') || targetPath.length > 2048 || /[\r\n\\]/.test(targetPath)) {
      return reply(400, { ok: false, error: 'bad path' });
    }
    if (cfg.loopbackLinks !== true) {
      return reply(403, {
        ok: false,
        error: 'loopback links are off (set loopbackLinks to true in this user\'s remote-access-config.json)',
      });
    }
    // A link back to the DSH UI itself needs no mirror: the page already has that origin.
    // Answer before the port allowlist, because that list is about *other* local services.
    if (currentUp && port === currentUp.port) {
      return reply(200, { ok: true, sameOrigin: true, url: targetPath });
    }
    if (!loopPortAllowed(port)) {
      return reply(403, { ok: false, error: `port ${port} is not in loopbackPorts` });
    }
    const addr = bareIp(req.socket.localAddress ?? '');
    if (!addr || !currentAddrs.includes(addr)) {
      return reply(400, { ok: false, error: 'request did not arrive on a remote-entry address' });
    }
    try {
      const peer = bareIp(req.socket.remoteAddress);
      const entry = await ensureMirror(addr, scheme, port);
      const token = mintLoopCookie(scheme, port, peer);
      const hostForUrl = addr.includes(':') ? `[${addr}]` : addr;
      const url = `http://${hostForUrl}:${entry.port}${LOOP_OPEN_PATH}?t=${encodeURIComponent(token)}&p=${encodeURIComponent(targetPath)}`;
      note('info', `Loopback link: 127.0.0.1:${port} → ${hostForUrl}:${entry.port} for ${bareIp(req.socket.remoteAddress)}`);
      return reply(200, { ok: true, url, port: entry.port, target: port });
    } catch (err) {
      note('warn', `Loopback mirror for 127.0.0.1:${port} failed: ${err?.message}`);
      return reply(502, { ok: false, error: String(err?.message ?? 'cannot listen') });
    }
  }

  // ---------------------------------------------------------------- 起停

  /** 每次重挂监听都换一个序号：晚到的 listen 回调据此作废，不会把旧端口写回状态文件 */
  let listenSeq = 0;
  let currentUp = null;
  let currentAddrs = [];
  /** 允许网段里的本机地址可能比 DSH 晚出现（开机时 Tailscale 还没拿到地址），空结果必须能自愈 */
  const ADDRESS_RETRY_MS = 5000;
  let addressRetryTimer = null;
  let addressMissLogged = false;

  function stopServers() {
    listenSeq += 1;
    if (addressRetryTimer) {
      clearTimeout(addressRetryTimer);
      addressRetryTimer = null;
    }
    // Mirrors belong to the listener that minted their cookies: a restart voids them.
    closeMirrors();
    for (const server of servers) {
      try { server.closeAllConnections?.(); } catch { /* 忽略 */ }
      try { server.close(); } catch { /* 已关闭 */ }
    }
    servers = [];
    urls = [];
  }

  /**
   * 让系统给一个空闲端口。
   *
   * 为什么不在 EADDRINUSE 时直接 `port: 0`：一个实例可能同时监听 IPv4/IPv6 两个地址，
   * 每个 `port: 0` 会拿到**不同**的随机端口，手机端就得记两条不一样的网址。
   * 先探一个、再用它逐个绑定，两个地址就还是同一个端口。
   */
  function findFreePort(host) {
    return new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(0));
      probe.listen({ host, port: 0 }, () => {
        const actual = probe.address();
        const port = actual && typeof actual === 'object' ? actual.port : 0;
        probe.close(() => resolve(port));
      });
    });
  }

  /**
   * 端口被占用时的退让：记住这次实际用的端口，并**写回本用户配置**。
   *
   * 两个 Windows 用户共用同一份 profile 时，各自的配置仍然是独立文件；谁先占住
   * 同一个端口，另一个就换一个空闲端口并写回自己的文件，下次直接用。
   */
  function adoptPort(actualPort, busyPort) {
    if (!Number.isInteger(actualPort) || actualPort <= 0) return;
    cfg = { ...cfg, port: actualPort };
    let saved = false;
    try {
      writeLocalConfigFile(configFile, { ...pickConfig(cfg), port: actualPort });
      saved = true;
    } catch (err) {
      note('warn', `Failed to write port ${actualPort} into this user's config: ${err?.message}`);
    }
    note(
      'warn',
      `Port ${busyPort} is already in use (probably another Windows user / another DSH instance is using it) → ` +
        `Using ${actualPort} this time` +
        (saved ? `, and wrote it into this user's config (${configFile}); it will be reused next time` : '; the config for this user is not writable, so this may change again after a restart'),
    );
    flushNow();
  }

  function listenOn(wantPort, meta = {}) {
    const seq = listenSeq;
    let fellBack = false;
    for (const addr of currentAddrs) {
      try {
        servers.push(
          startProxy(
            addr,
            cfg,
            currentUp,
            note,
            (boundAddr, port) => {
              if (seq !== listenSeq || closed) return;
              urls.push(mintUrl(ticket, boundAddr, port));
              if (cfg.printUrl) note('info', `Remote access URL: ${urls[urls.length - 1]}`);
              if (meta.adoptPort && !meta.adopted) {
                meta.adopted = true;
                adoptPort(port, meta.busyPort);
              }
              flushNow();
            },
            gate,
            choice,
            cacheStats,
            trafficStats,
            {
              port: wantPort,
              config: handleConfig,
              audit: handleAudit,
              loopMint: handleLoopMint,
              onError: (err) => {
                note('error', `Failed to listen on ${addr}: ${err?.message}`);
                // 只对「端口被占用」退让一次：换一个空闲端口继续服务，而不是整个远程入口都打不开。
                if (seq !== listenSeq || closed || fellBack) return;
                if (err?.code !== 'EADDRINUSE' || wantPort === 0) return;
                fellBack = true;
                note('warn', `Port ${wantPort} is in use: retrying on a free port`);
                findFreePort(addr).then((port) => {
                  if (seq !== listenSeq || closed) return;
                  stopServers();
                  listenOn(port, { adoptPort: true, busyPort: wantPort });
                }).catch(() => { /* 探不到就维持原来的报错 */ });
              },
            },
          ),
        );
      } catch (err) {
        note('error', `Failed to start ${addr}: ${err?.message}`);
      }
    }
  }

  /**
   * 允许网段里的地址还没出现时，每 ADDRESS_RETRY_MS 重扫一次接口；拿到地址才走一次完整 start()。
   *
   * 空结果的那些重试只扫接口、不跑 start()：否则每次重试都会再发一轮上游自检（8 次 × 2 秒），
   * 网卡慢的那几十秒里会叠出一堆并行的自检。
   */
  function scheduleAddressRetry() {
    if (closed || addressRetryTimer) return;
    addressRetryTimer = setTimeout(() => {
      addressRetryTimer = null;
      if (closed) return;
      if (localAddrsIn(cfg.allowCidrs).length === 0) {
        scheduleAddressRetry();
        return;
      }
      start();
    }, ADDRESS_RETRY_MS);
    try { addressRetryTimer.unref?.(); } catch { /* 忽略 */ }
  }

  function start() {
    stopServers();
    if (ticketRetryTimer) {
      clearTimeout(ticketRetryTimer);
      ticketRetryTimer = null;
    }
    ticketRetryCount = 0;
    // 每次重挂都由一次明确的 start() 驱动（开机、改配置、重试成功）：诊断信息重新说一遍。
    addressMissLogged = false;
    // Mirror cookies die with the listener that minted them (the mirrors do too).
    loopBootId = randomBytes(6).toString('hex');
    // A listener restart usually follows a config change (port, upstream): verdicts about
    // the previous upstream must not authorize against the new one.
    dshCookieVerdicts.clear();
    if (!cfg.enabled) {
      note('info', 'enabled=false, not starting');
      return;
    }

    const up = resolveUpstream(ctx, cfg, note);
    if (!up) {
      note('error', 'Cannot find the DSH UI port: set upstream to http://127.0.0.1:<port> in the per-user config');
      return;
    }
    note('info', `Upstream is ${up.host}:${up.port}`);
    void verifyUpstream(up, note);

    const mintedTicket = mintTicket(ctx, up, note, { quiet: true });
    if (mintedTicket) ticket = mintedTicket;
    cookieSecret = loadSecret(cfg);
    refreshBans(true);
    if (cfg.accessCode) {
      note('info', 'Unlock password enabled: within the subnet, open the bare address and enter the password once (3 wrong entries block that address for 15 min)');
    }
    if (bans.size) note('warn', `Currently ${bans.size} banned addresses: ${[...bans].join(', ')}`);

    currentUp = up;
    if (!ticket) {
      note('info', 'Launch ticket not ready yet; retrying for a few seconds');
      scheduleTicketRetry();
    }
    currentAddrs = cfg.listen === 'auto' ? localAddrsIn(cfg.allowCidrs) : cfg.listen;
    if (currentAddrs.length === 0) {
      if (!addressMissLogged) {
        note('info', `Local candidate addresses (${JSON.stringify(cfg.allowCidrs)}) = []`);
        note('warn', `No allowed local address yet: retrying every ${ADDRESS_RETRY_MS / 1000} s (an interface such as Tailscale may still be starting)`);
        addressMissLogged = true;
      }
      scheduleAddressRetry();
      return;
    }
    note('info', `Local candidate addresses (${JSON.stringify(cfg.allowCidrs)}) = ${JSON.stringify(currentAddrs)}`);

    listenOn(cfg.port);
    startMirrorSweep();
    flushNow();
  }

  function dispose() {
    if (closed) return;
    closed = true;
    stopServers();
    if (statusFlushTimer) {
      clearTimeout(statusFlushTimer);
      statusFlushTimer = null;
    }
    if (ticketRetryTimer) {
      clearTimeout(ticketRetryTimer);
      ticketRetryTimer = null;
    }
    // No final status write: the file describes a listener, and this one is gone. Writing
    // "not generated yet" here would erase the URL of another instance that is still up.
    try { ctx?.logger?.info?.('[remote-access] Stopped listening'); } catch { /* 忽略 */ }
  }

  // ---------------------------------------------------------------- 配置读写（唯一入口）

  /**
   * 把一份完整配置写进本用户 JSON，然后按新参数重挂监听。
   *
   * @param nextRaw 完整配置（会先 normalize，非法值退回默认）
   * @param source  日志里写「谁改的」
   * @param opts.restart=false 时只写盘 + 重建内存里的拉黑集合，不重挂监听（拉黑用）
   * @returns 归一化后的新配置
   */
  function persistConfig(nextRaw, source, { restart = true } = {}) {
    const next = normalizeConfig(nextRaw);
    // Fail closed on a credential write: a value the gate would reject must not switch the
    // gate off. Keep the code that is currently in force.
    if (nextRaw && typeof nextRaw === 'object') {
      const incoming = String(unwrap(nextRaw.accessCode) ?? '').trim();
      if (incoming !== '' && next.accessCode === '' && cfg?.accessCode) next.accessCode = cfg.accessCode;
    }
    writeLocalConfigFile(configFile, next);
    const changed = Object.keys(next).filter((key) => JSON.stringify(next[key]) !== JSON.stringify(cfg[key]));
    cfg = next;
    configRevision += 1;
    note('info', `Config updated (${source}${changed.length ? `：${changed.join(', ')}` : ''}）→ ${configFile}`);
    if (restart) start();
    else refreshBans(true);
    flushNow();
    return next;
  }

  // ---------------------------------------------------------------- 首次启动 + 收尾

  start();

  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => dispose);
  } catch { /* 靠返回值清理 */ }
  return dispose;
}
