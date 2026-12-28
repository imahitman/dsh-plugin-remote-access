// test-client.mjs —— 用极简 React / 宿主桩子把 client.js 真跑一遍（不需要 DSH、不需要浏览器）。
//
// 1.5.0 起的契约：设置页**只**通过本插件自己的 `/__remote_access__/config` 读写
// `$DSH_HOME/remote-access-config.json`，不碰 DSH 的 configForms / ctx.remote.settings。
// 这里用一个假的 fetch 模拟宿主端点，覆盖：读、保存（只提交改动字段 + revision 栅栏）、
// 409 冲突、读失败、本机/远程两种页面、布局与 UI 投影。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const results = [];
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '   ' + extra : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 极简 React 桩子
function createReact() {
  let hooks = [];
  let deps = [];
  let cursor = 0;
  let schedule = () => {};
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length > 1 ? children : children[0] },
    }),
    useState(init) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init;
      return [
        hooks[i],
        (next) => {
          hooks[i] = typeof next === 'function' ? next(hooks[i]) : next;
          schedule();
        },
      ];
    },
    useRef(init) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useEffect(fn, list) {
      const i = cursor++;
      const prev = deps[i];
      const changed = !list || !prev || list.length !== prev.length || list.some((v, k) => v !== prev[k]);
      if (!changed) return;
      deps[i] = list;
      queueMicrotask(fn);
    },
  };
  return {
    React,
    reset: () => { cursor = 0; },
    resetAll: () => { hooks = []; deps = []; cursor = 0; },
    onSchedule: (fn) => { schedule = fn; },
  };
}

function flatten(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  out.push(node);
  flatten(node.props?.children, out);
  return out;
}
const byKey = (tree, key) => flatten(tree).find((n) => n?.props?.key === key);
const textOf = (node) => (Array.isArray(node?.props?.children) ? node.props.children.join('') : String(node?.props?.children ?? ''));
const buttons = (tree) => flatten(tree).filter((n) => n?.type === 'button');
const allText = (tree) => flatten(tree).map((n) => String(n?.props?.children ?? '')).join('\n');

// ---------------------------------------------------------------- 装配被测客户端
const clientPath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'client.js');
const react = createReact();
let plugin = null;
globalThis.window = {
  __ModuleLoader__: {
    load({ factory }) {
      plugin = factory((name) => {
        if (name === 'react') return react.React;
        throw new Error(`桩子里没有模块: ${name}`);
      });
    },
  },
};
await import(pathToFileURL(clientPath).href);

check('client.js 通过 module-loader 注册', plugin !== null && typeof plugin.apply === 'function');
check('注册进 settings.section', plugin.inject.includes('slots') && plugin.inject.includes('remote'));
check(
  '插件配置不走 configForms；remote.settings 只用于默认权限',
  !plugin.inject.includes('configForms') &&
    plugin.inject.includes('remote.settings') &&
    String(fs.readFileSync(clientPath, 'utf8')).includes("mutate('permission'"),
  plugin.inject.join(','),
);

const pkgVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(clientPath), 'package.json'), 'utf8')).version;
const declared = /const CLIENT_VERSION = '([^']+)'/.exec(fs.readFileSync(clientPath, 'utf8'))?.[1];
check('CLIENT_VERSION 与 package.json 一致', declared === pkgVersion, `client=${declared} package=${pkgVersion}`);

// ---------------------------------------------------------------- 假宿主：配置端点 + 通知/缓存
const CONFIG_PATH = '/__remote_access__/config';
const CONFIG_FILE = 'C:\\Users\\tester\\.dsh\\remote-access-config.json';
let serverConfig = {
  enabled: true,
  allowCidrs: ['100.64.0.0/10'],
  denyCidrs: [],
  port: 19388,
  maxConnections: 66,
  logLevel: 'silent',
  // The host endpoint is write-only for the access code: it sends '' plus a flag.
  accessCode: '',
  hasAccessCode: true,
  remoteLayout: 'auto',
};
let serverRevision = 3;
let configFails = false;
const fetchCalls = [];
const jsonRes = (body, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
});
globalThis.window.fetch = async (url, init = {}) => {
  const u = String(url);
  fetchCalls.push({ url: u, init });
  if (u.startsWith(CONFIG_PATH)) {
    if (configFails) throw new Error('（测试）连接断了');
    if (String(init.method ?? 'GET').toUpperCase() === 'GET') {
      return jsonRes({ ok: true, path: CONFIG_FILE, revision: serverRevision, config: { ...serverConfig } });
    }
    const body = JSON.parse(String(init.body ?? '{}'));
    if (body.revision !== undefined && body.revision !== serverRevision) {
      return jsonRes({ ok: true, error: 'revision mismatch', path: CONFIG_FILE, revision: serverRevision, config: { ...serverConfig } }, 409);
    }
    serverConfig = { ...serverConfig, ...(body.patch ?? {}) };
    serverRevision += 1;
    return jsonRes({ ok: true, path: CONFIG_FILE, revision: serverRevision, config: { ...serverConfig } });
  }
  if (u.startsWith('/__remote_access__/notify')) {
    return jsonRes({ ok: true, enabled: true, pending: [], desktop: { known: false, visible: false }, phone: null });
  }
  if (u.startsWith('/__remote_access__/cache')) {
    return jsonRes({ ok: true, policy: { enabled: true, ttlMinutes: 10, probe: true }, stats: {}, traffic: null });
  }
  if (u.startsWith('/__remote_access__/presence')) return { status: 204, ok: true, json: async () => null };
  return jsonRes({ ok: false, error: 'not found' }, 404);
};

// ---------------------------------------------------------------- 页面桩子
let Panel = null;
function makeCtx({ isLoopback = false, themeCalls = null } = {}) {
  const ctx = {
    remote: { $host: { isLoopback } },
    on: () => () => {},
    slots: {
      inject: (_name, callback) => callback(),
      register: (_options, Component) => {
        Panel = Component;
        return () => {};
      },
    },
    get: (name) => {
      if (name !== 'theme' || themeCalls === null) return undefined;
      return {
        getTheme: () => ({ preference: 'system', active: { colorScheme: 'light', tokens: {} }, fontSizes: { text: 14, code: 14, terminal: 14 } }),
        setTheme: (id) => themeCalls.push(['setTheme', id]),
        setFontSize: (...args) => themeCalls.push(['setFontSize', ...args]),
      };
    },
  };
  return ctx;
}

let tree = null;
const render = () => {
  react.reset();
  tree = Panel();
};
react.onSchedule(render);
const valueOf = (key) => byKey(tree, `${key}-i`)?.props?.value;

// ---------------------------------------------------------------- 场景一：远程（手机）页面
//
// 手机端只开放外观 / 缓存 / 通知；监听、网段、端口、密码只能在电脑上改（宿主端
// REMOTE_EDITABLE_KEYS 是同一个白名单）。这里把「控件都不给」钉住 —— 手机上摆一个
// 点下去回 403 的按钮，比不摆更糟。
serverConfig = { ...serverConfig, port: 19388, maxConnections: 66, logLevel: 'silent' };
serverRevision = 3;
plugin.apply(makeCtx({ isLoopback: false }));
check('拿到设置页组件', typeof Panel === 'function');
render();
await sleep(80);

const HOST_ONLY = ['enabled', 'port', 'allowCidrs', 'denyCidrs', 'maxConnections', 'accessCode'];
check(
  '远程页面：服务与凭据字段整行隐藏（宿主对它们回 403）',
  HOST_ONLY.every((key) => byKey(tree, `${key}-i`) === undefined),
  HOST_ONLY.filter((key) => byKey(tree, `${key}-i`) !== undefined).join(',') || '(all hidden)',
);
check(
  '远程页面：外观 / 缓存 / 通知字段还在',
  byKey(tree, 'notifyOnChoice-i') !== undefined && byKey(tree, 'notifyOnFinish-i') !== undefined,
);
check('远程页面：页脚显示配置来源，不再是共享 profile', allText(tree).includes(CONFIG_FILE) && allText(tree).includes('the plugin neither reads nor writes a shared profile'));

// 保存：只提交改动字段，并带 revision（用手机能改的通知项）
byKey(tree, 'notifyOnChoice-i').props.onChange({ target: { checked: false } });
await sleep(10);
buttons(tree).find((b) => textOf(b) === 'Save').props.onClick();
await sleep(80);
const postCall = fetchCalls.find((c) => c.url.startsWith(CONFIG_PATH) && String(c.init.method ?? '').toUpperCase() === 'POST');
const postBody = postCall ? JSON.parse(String(postCall.init.body)) : null;
check('保存：只把改动过的字段提交给插件端点', postBody !== null && JSON.stringify(Object.keys(postBody.patch)) === '["notifyOnChoice"]' && postBody.patch.notifyOnChoice === false, JSON.stringify(postBody));
check('保存：带上了 revision 栅栏', postBody?.revision === 3, String(postBody?.revision));
check('保存：服务端文件更新后再渲染出新值', serverConfig.notifyOnChoice === false && byKey(tree, 'notifyOnChoice-i')?.props?.checked === false, JSON.stringify(serverConfig.notifyOnChoice));
check('保存：页面提示已保存', allText(tree).includes('Saved'));

// 409：别处改过 → 不当成功，提示重新读取
serverRevision += 1;
byKey(tree, 'notifyOnChoice-i').props.onChange({ target: { checked: true } });
await sleep(10);
buttons(tree).find((b) => textOf(b) === 'Save').props.onClick();
await sleep(80);
check('保存冲突：提示「重新读取」而不是谎报成功', allText(tree).includes('Reload') || allText(tree).includes('Write rejected'), allText(tree).split('\n').find((t) => t.includes('拒绝') || t.includes('重新读取')) ?? '');

// 读失败：页面上看得见，不是空白
configFails = true;
plugin.apply(makeCtx({ isLoopback: false }));
react.resetAll();
render();
await sleep(120);
check('读失败：页面写明「读不到本用户配置」', allText(tree).includes("Cannot read this user's config"), allText(tree).match(/Cannot read this user's config[^\n]*/)?.[0] ?? '');
configFails = false;
serverRevision += 1;

// ---------------------------------------------------------------- 场景二：本机（回环）页面
//
// 同一套端点、同一份 JSON；这里没有任何 configForms / remote.settings 可退。
serverConfig = { ...serverConfig, port: 0, maxConnections: 64, logLevel: 'info' };
serverRevision += 1;
plugin.apply(makeCtx({ isLoopback: true }));
react.resetAll();
render();
await sleep(80);
check(
  '本机页面：服务与凭据字段可见（同一份配置的完整视图）',
  ['enabled', 'port', 'allowCidrs', 'denyCidrs', 'maxConnections', 'accessCode'].every((key) => byKey(tree, `${key}-i`) !== undefined),
);
check('本机页面：访问密码不回显（只写字段）', valueOf('accessCode') === '', JSON.stringify(valueOf('accessCode')));
check('本机页面：0 值显示成空（让占位符露出）', byKey(tree, 'port-i')?.props?.placeholder === '0=random' && valueOf('port') === '', JSON.stringify(valueOf('port')));
check('本机页面：同样从插件端点读到 64', valueOf('maxConnections') === '64', JSON.stringify(valueOf('maxConnections')));
const beforeLocalPosts = fetchCalls.filter((c) => c.url.startsWith(CONFIG_PATH) && String(c.init.method ?? '').toUpperCase() === 'POST').length;
byKey(tree, 'maxConnections-i').props.onChange({ target: { value: '70' } });
await sleep(10);
buttons(tree).find((b) => textOf(b) === 'Save').props.onClick();
await sleep(80);
const afterLocalPosts = fetchCalls.filter((c) => c.url.startsWith(CONFIG_PATH) && String(c.init.method ?? '').toUpperCase() === 'POST').length;
check('本机页面：保存走的也是同一个插件端点（没有 configForms）', afterLocalPosts === beforeLocalPosts + 1);
check('本机页面：写进同一份 JSON', serverConfig.maxConnections === 70, String(serverConfig.maxConnections));

// ---------------------------------------------------------------- 场景三：远程 UI 布局
function makeEl(tag, attrs = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    children: [],
    parentElement: null,
    dataset: {},
    style: {
      setProperty(name, value) { this[name] = String(value); },
      removeProperty(name) { delete this[name]; },
      getPropertyValue(name) { return this[name] ?? ''; },
    },
    textContent: '',
    _attrs: new Map(Object.entries(attrs)),
    getAttribute(n) { return this._attrs.has(n) ? this._attrs.get(n) : null; },
    setAttribute(n, v) { this._attrs.set(n, String(v)); },
    removeAttribute(n) { this._attrs.delete(n); },
    hasAttribute(n) { return this._attrs.has(n); },
    addEventListener() {},
    removeEventListener() {},
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    contains() { return false; },
  };
  return el;
}
function installDom({ width = 1386, coarse = false } = {}) {
  const html = makeEl('html');
  const head = makeEl('head');
  const body = makeEl('body');
  const styles = [];
  const media = (query) => ({
    matches: /max-width/.test(query) ? width <= Number(/max-width:\s*(\d+)/.exec(query)[1]) : coarse,
    addEventListener() {},
    removeEventListener() {},
  });
  globalThis.document = {
    documentElement: html,
    head,
    body,
    createElement: (tag) => {
      const el = makeEl(tag);
      if (tag === 'style') styles.push(el);
      return el;
    },
    getElementById: () => null,
    querySelector: (sel) => (String(sel).startsWith('style[') ? styles.find((s) => s.dataset.raLayoutCss) ?? null : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.window.matchMedia = media;
  globalThis.window.setTimeout = setTimeout;
  // 统计按钮每 1.5 s 轮询一次 dock（startStatsButton）；那份轮询不在本测试的射程内，
  // 给一个不排期的桩子，免得把它当成被测行为，也免得它拖住 Node 退出。
  globalThis.window.setInterval = () => 0;
  globalThis.window.clearInterval = () => {};
  return { html, head, body, styles };
}
function applyWithLayout({ isLoopback, remoteLayout }) {
  serverConfig = { ...serverConfig, remoteLayout };
  serverRevision += 1;
  let panel = null;
  plugin.apply({
    remote: { $host: { isLoopback } },
    on: () => () => {},
    slots: { inject: (_n, cb) => cb(), register: (_o, C) => { panel = C; return () => {}; } },
  });
  return panel;
}

const localDom = installDom({ width: 390, coarse: true }); // 故意用手机尺寸：判据不是宽度
applyWithLayout({ isLoopback: true, remoteLayout: 'phone' });
await sleep(100);
check('本机页面：不设 data-ra-layout（哪怕 390px + 配置 phone）', localDom.html.getAttribute('data-ra-layout') === null, String(localDom.html.getAttribute('data-ra-layout')));
check('本机页面：不注入任何样式', localDom.styles.length === 0, `${localDom.styles.length} 个 <style>`);

const forcedDom = installDom({ width: 1386, coarse: false });
applyWithLayout({ isLoopback: false, remoteLayout: 'phone' });
await sleep(100);
check('远程页面：配置 phone 时无视宽度', forcedDom.html.getAttribute('data-ra-layout') === 'phone', String(forcedDom.html.getAttribute('data-ra-layout')));
check('远程页面：注入手机布局样式表', forcedDom.styles.length === 1 && forcedDom.styles[0].textContent.includes('data-ra-settings-panel'), `${forcedDom.styles.length} 个`);
const phoneSheet = (forcedDom.styles[0]?.textContent ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
check(
  '手机布局：DSH 0.3 收起的抽屉不在左侧留 48px 空列',
  phoneSheet.includes('html[data-ra-layout="phone"]:not([data-ra-drawer]) [data-ra-frame][data-sidebar-drawer="true"] { grid-template-columns: 0px minmax(0px, 1fr) 0px !important; }'),
  'missing zero-column rule for data-sidebar-drawer',
);
check(
  '手机布局：图标栏版本的 48px 回退只用于非抽屉收起态',
  phoneSheet.includes('html[data-ra-layout="phone"]:not([data-ra-drawer]) [data-ra-frame]:not([data-sidebar-drawer="true"]) { grid-template-columns: 48px minmax(0px, 1fr) 0px !important; }'),
  'missing 48px icon-rail fallback',
);
check(
  '手机布局：DSH 自带 opener 在场时隐藏 QoL 重复汉堡',
  phoneSheet.includes('html[data-ra-layout="phone"]:has([data-sidebar-opener]) .astb-sidebar-toggle { visibility: hidden; }'),
  'missing duplicate-opener rule',
);
check(
  '手机布局：输入框长草稿封顶在四行左右',
  phoneSheet.includes('html[data-ra-layout="phone"] [data-composer-input] { max-height: min(6em, 24dvh) !important;'),
  'composer cap is not min(6em, 24dvh)',
);
check(
  '手机布局：侧栏按钮在顶端栏内垂直居中',
  phoneSheet.includes('html[data-ra-layout="phone"]:has(.astb-bar) [data-shell-leading] { top: 3px !important; left: 8px !important; }') &&
    phoneSheet.includes('html[data-ra-layout="phone"][data-ra-topbar] [data-shell-leading] { top: calc(6px + env(safe-area-inset-top, 0px)) !important; left: calc(10px + env(safe-area-inset-left, 0px)) !important; z-index: 26 !important; }'),
  'missing top-aligned shell-leading rule',
);
check(
  '手机布局：会话操作栏移出消息正文并单独隐藏',
  phoneSheet.includes('html[data-ra-layout="phone"] [data-ra-msg-actions] { display: none !important; }'),
  'missing hidden message action row rule',
);
check(
  '手机布局：消息内嵌交互内容保留文本选择与原生上下文入口',
  phoneSheet.includes('html[data-ra-layout="phone"] [data-ra-msg] :is(a, button, input, textarea, select, summary, label, pre, code, img, video, canvas, [contenteditable="true"], [role="button"], [role="link"]) { -webkit-touch-callout: default; -webkit-user-select: text; user-select: text; }'),
  'missing interactive-descendant override',
);
check(
  '手机布局：会话按钮停靠在任务进度条所在行',
  phoneSheet.includes('html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls="dock"] .timeline-dock-bar { padding-right: calc(var(--ra-controls-width, 142px) + 6px) !important;'),
  'missing task-dock control reservation rule',
);
check(
  '手机布局：极窄屏的进度条行让出百分比以保留会话按钮',
  phoneSheet.includes('html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls="dock"][data-ra-dock-tight] .timeline-dock-bar .timeline-dock-percent { display: none !important; }'),
  'missing tight-dock percentage rule',
);
check(
  '手机布局：会话控制行只统计按钮，不让模式与分支标签撑宽',
  phoneSheet.includes('[class*="_headerActions"] > :not([data-ra-stats]) { display: none !important; }') &&
    phoneSheet.includes('[class*="_headerCorner"] { display: flex !important; align-items: center !important; width: auto !important;'),
  'missing header-slot or auto-width corner rules',
);
check(
  '手机布局：新聊天页的工作区与模式/分支选项可换行，320px 不截断',
  phoneSheet.includes('html[data-ra-layout="phone"] [class*="_heroWorkspaceRow"] { flex-wrap: wrap !important; justify-content: center !important; row-gap: 4px !important; max-width: 100% !important; box-sizing: border-box !important; }'),
  'missing hero workspace-row wrap rule',
);
check(
  '手机布局：新聊天页的分支与 New worktree 排成居中的独立一行',
  phoneSheet.includes('html[data-ra-layout="phone"] [class*="_heroWorkspaceRow"] [class*="_heroOptions"]:has([data-forge-worktree]) { flex: 0 0 100% !important; max-width: 100% !important; min-width: 0 !important; margin-left: 0 !important; justify-content: center !important; }') &&
    phoneSheet.includes('html[data-ra-layout="phone"] [class*="_heroWorkspaceRow"] [data-forge-worktree] { flex-direction: row !important; flex-wrap: wrap !important; justify-content: center !important; align-items: center !important; column-gap: 4px !important; row-gap: 4px !important; width: auto !important; max-width: 100% !important; }'),
  'missing centered hero worktree-options rules',
);
check(
  '手机布局：worktree 上下文徽标居中放在标题上方',
  phoneSheet.includes('html[data-ra-layout="phone"] [data-worktree-hero-host] { visibility: hidden !important; }') &&
    phoneSheet.includes('html[data-ra-layout="phone"][data-ra-hero-badge] [data-worktree-hero-host] { visibility: visible !important; left: var(--ra-hero-badge-left, 50%) !important; top: var(--ra-hero-badge-top, 0px) !important; }') &&
    fs.readFileSync(clientPath, 'utf8').includes('function syncHeroBadge()') &&
    fs.readFileSync(clientPath, 'utf8').includes('function scheduleHeroBadgeFrame()') &&
    fs.readFileSync(clientPath, 'utf8').includes('function onHeroBadgeScroll()') &&
    fs.readFileSync(clientPath, 'utf8').includes("const headline = stack?.querySelector('[class*=\"_headline\"]');") &&
    /syncTopbar\(\);\s+syncHeroBadge\(\);/.test(fs.readFileSync(clientPath, 'utf8')),
  'missing centered worktree-badge rules or sync',
);
check(
  '手机布局：全宽顶端栏显示工作区与会话名，并按安全区和栏高留出滚动空间',
  phoneSheet.includes('html[data-ra-layout="phone"] #dsh-ra-topbar {') &&
    phoneSheet.includes('background: light-dark(') &&
    phoneSheet.includes('color-mix(in srgb, var(--dsw-alias-bg-layer-1, #232324) 55%, var(--dsw-alias-bg-base, #151517))') &&
    phoneSheet.includes('#dsh-ra-topbar .dsh-ra-topbar-folder { flex: 0 0 auto; min-width: 0; max-width: min(56%, 180px); overflow: hidden; text-overflow: ellipsis; font-weight: 600; }') &&
    phoneSheet.includes('html[data-ra-layout="phone"][data-ra-topbar] [data-slot="conversation.header"] header[class*="_header"] [class*="_headerCorner"] button { position: fixed !important;') &&
    phoneSheet.includes('html[data-ra-layout="phone"][data-ra-topbar] [data-conversation-scroll] { padding-top: env(safe-area-inset-top, 0px) !important; }') &&
    phoneSheet.includes('html[data-ra-layout="phone"][data-ra-topbar][data-ra-dock-controls] [data-conversation-scroll] { padding-top: calc(40px + env(safe-area-inset-top, 0px)) !important; }') &&
    fs.readFileSync(clientPath, 'utf8').includes("function syncTopbar()") &&
    fs.readFileSync(clientPath, 'utf8').includes('[data-row-key^="session:"][aria-selected="true"]') &&
    fs.readFileSync(clientPath, 'utf8').includes("const hasTabbar = Boolean(document.querySelector('.astb-controls'));") &&
    fs.readFileSync(clientPath, 'utf8').includes('if (!hasTabbar && !heroHeader)'),
  'missing phone top-bar layout or title sync',
);
check(
  '手机布局：隐藏 QoL 用户消息跳转箭头，避免盖住正文',
  phoneSheet.includes('html[data-ra-layout="phone"]:not([data-ra-tier="wide"]) .dsh-qol-jump-anchor { display: none !important; }') &&
    fs.readFileSync(clientPath, 'utf8').includes('/^(上一条|下一条)用户消息$/') &&
    fs.readFileSync(clientPath, 'utf8').includes('/^(previous|next) user message$/i'),
  'missing QoL jump-label patterns',
);
check(
  '手机布局：+ 与发送按钮保留 32px 外观但拥有 44px 命中区',
  phoneSheet.includes('html[data-ra-layout="phone"] [data-composer-card] [class*="_add"]::after { content: ""; position: absolute; inset: -6px 0 -6px -12px; border-radius: 999px; }') &&
    phoneSheet.includes('html[data-ra-layout="phone"] [data-composer-card] [class*="_primary"]::after { content: ""; position: absolute; inset: -6px -12px -6px 0; border-radius: 999px; }'),
  'missing asymmetric 44px hit areas that avoid input/model overlap',
);
check(
  '手机布局：打开原生选择器时隐藏固定的会话控制条，避免覆盖弹层',
  phoneSheet.includes('html[data-ra-layout="phone"][data-ra-overlay-open] [data-slot="conversation.header"] header[class*="_header"] [class*="_titleRow"] { visibility: hidden !important; pointer-events: none !important; }'),
  'missing overlay-controls rule',
);
check(
  '远程输入框：手机与远程电脑共用单行胶囊，+、输入、权限/模型、发送各占一列',
  phoneSheet.includes('grid-template-columns: auto minmax(0, 1fr) auto auto !important;') &&
    phoneSheet.includes('[class*="_tools"] { display: contents !important; }') &&
    phoneSheet.includes('[class*="_modes"] { grid-column: 3 !important;') &&
    phoneSheet.includes('[class*="_trailing"] { grid-column: 4 !important;'),
  'missing Messenger-style grid placement',
);
check(
  '远程输入框：权限和模型保留为可见的紧凑图标按钮（不是 display:none）',
  phoneSheet.includes('[data-slot="conversation.input.permission"] button, html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.model"] button { width: 40px !important; min-width: 40px !important; height: 40px !important;') &&
    !phoneSheet.includes('html[data-ra-layout] [data-composer-card] [data-slot="conversation.input.permission"], html[data-ra-layout] [data-composer-card] [data-slot="conversation.input.model"], html[data-ra-layout] [data-ra-permission] { display: none !important; }') &&
    phoneSheet.includes('[class*="_triggerIcon"], html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.model"] button [class*="_triggerIcon"] { display: flex !important;'),
  'missing visible compact picker rules',
);
check(
  '远程输入框：占位文字与可输入文字左缘、上缘一致',
  phoneSheet.includes('[data-composer-placeholder] { top: 6px !important; left: 4px !important; right: 4px !important; }') &&
    phoneSheet.includes('[data-composer-input] { padding: 6px 4px !important; min-height: 0 !important; }'),
  'missing aligned placeholder rules',
);
check(
  '远程输入框：开始输入后隐藏权限和模型，清空后恢复；发送和 + 始终保留',
  phoneSheet.includes('[data-composer-card][data-ra-has-draft] [data-slot="conversation.input.permission"], html[data-ra-layout] [data-composer-card][data-ra-has-draft] [data-slot="conversation.input.model"] { display: none !important; }') &&
    !phoneSheet.includes('[data-ra-has-draft] [class*="_primary"]') &&
    !phoneSheet.includes('[data-ra-has-draft] [class*="_add"]'),
  'missing draft-time picker visibility rule',
);
check(
  '远程输入框：手机与远程电脑都用短占位，且不覆盖不可输入的工作区选择器',
  phoneSheet.includes('[data-composer-placeholder][data-ra-placeholder-short]::before { content: attr(data-ra-short-placeholder); white-space: nowrap !important; -webkit-text-fill-color: currentColor !important; }') &&
    phoneSheet.includes('[data-composer-placeholder][data-ra-placeholder-short] { overflow: hidden !important; white-space: nowrap !important; -webkit-text-fill-color: transparent !important; }'),
  'missing short placeholder rules',
);
check(
  '远程输入框：短占位沿用输入框字号和行高，不写死 14px/16px/24px',
  !phoneSheet.includes('data-ra-placeholder-short] { font-size: 0 !important; }') &&
    !/data-ra-placeholder-short\]::before \{ content: attr\(data-ra-short-placeholder\); (?:font-size|line-height):/.test(phoneSheet),
  'short placeholder still hardcodes a font size',
);

function installComposerProbe({ placeholderText, editable, phase, lang = 'en', text = '' }) {
  const dom = installDom({ width: 390, coarse: true });
  dom.html.lang = lang;
  const card = makeEl('div', { 'data-composer-card': 'true' });
  const input = makeEl('div', {
    'data-composer-input': 'true',
    contenteditable: String(editable),
    'data-phase': phase,
  });
  input.textContent = text;
  const placeholder = makeEl('div', { 'data-composer-placeholder': 'true' });
  placeholder.textContent = placeholderText;
  const permission = makeEl('button', { 'aria-label': 'Access mode, current: Workspace Write' });
  const baseQuery = globalThis.document.querySelector;
  globalThis.document.querySelector = (selector) => {
    if (selector === '[data-composer-card]') return card;
    if (selector === '[data-composer-placeholder]') return placeholder;
    if (selector === '[data-composer-input]') return input;
    if (selector === '[data-composer-card] [data-slot="conversation.input.permission"] button') return permission;
    return baseQuery(selector);
  };
  return { dom, card, input, placeholder, permission };
}

for (const remoteLayout of ['phone', 'desktop']) {
  const probe = installComposerProbe({ placeholderText: 'Describe what you want to build, / commands, @ files or sessions', editable: true, phase: 'plain' });
  applyWithLayout({ isLoopback: false, remoteLayout });
  await sleep(120);
  check(
    `远程输入框：${remoteLayout} 可输入状态显示短占位并给权限图标加悬停提示`,
    probe.placeholder.getAttribute('data-ra-short-placeholder') === 'Message' &&
      probe.placeholder.getAttribute('data-ra-placeholder-short') === '' &&
      !probe.card.hasAttribute('data-ra-has-draft') &&
      probe.permission.getAttribute('title') === 'Access mode, current: Workspace Write',
    JSON.stringify([...probe.placeholder._attrs]),
  );
}

const inertComposer = installComposerProbe({ placeholderText: 'Choose a workspace to start', editable: false, phase: 'inert' });
applyWithLayout({ isLoopback: false, remoteLayout: 'phone' });
await sleep(120);
check(
  '远程输入框：未选工作区时保留原选择器占位，不替换成 Message',
  inertComposer.placeholder.getAttribute('data-ra-placeholder-short') === null &&
    inertComposer.placeholder.getAttribute('data-ra-short-placeholder') === null &&
    inertComposer.placeholder.textContent === 'Choose a workspace to start',
  JSON.stringify([...inertComposer.placeholder._attrs]),
);

const zhComposer = installComposerProbe({ placeholderText: '描述你想构建的内容', editable: true, phase: 'plain', lang: 'zh-CN' });
applyWithLayout({ isLoopback: false, remoteLayout: 'phone' });
await sleep(120);
check(
  '远程输入框：中文短占位为 发消息',
  zhComposer.placeholder.getAttribute('data-ra-short-placeholder') === '发消息',
  JSON.stringify([...zhComposer.placeholder._attrs]),
);

for (const remoteLayout of ['phone', 'desktop']) {
  const draftComposer = installComposerProbe({ placeholderText: 'Describe what you want to build, / commands, @ files or sessions', editable: true, phase: 'plain', text: 'Start drafting' });
  applyWithLayout({ isLoopback: false, remoteLayout });
  await sleep(120);
  check(
    `远程输入框：${remoteLayout} 草稿非空时标记隐藏权限和模型，清空草稿后移除标记`,
    draftComposer.card.hasAttribute('data-ra-has-draft'),
    JSON.stringify([...draftComposer.card._attrs]),
  );
  draftComposer.input.textContent = '';
  applyWithLayout({ isLoopback: false, remoteLayout });
  await sleep(120);
  check(
    `远程输入框：${remoteLayout} 清空草稿后恢复权限和模型`,
    !draftComposer.card.hasAttribute('data-ra-has-draft'),
    JSON.stringify([...draftComposer.card._attrs]),
  );
}

const invisibleDraft = installComposerProbe({ placeholderText: 'Describe what you want to build, / commands, @ files or sessions', editable: true, phase: 'plain', text: '\u200e\u2060\u00ad\ufeff' });
applyWithLayout({ isLoopback: false, remoteLayout: 'phone' });
await sleep(120);
check(
  '远程输入框：只有零宽/格式字符不算开始输入，权限和模型仍可见',
  !invisibleDraft.card.hasAttribute('data-ra-has-draft'),
  JSON.stringify([...invisibleDraft.card._attrs]),
);

const deskDom = installDom({ width: 390, coarse: true });
applyWithLayout({ isLoopback: false, remoteLayout: 'desktop' });
await sleep(100);
check('远程页面：配置 desktop 时窄屏也不上手机布局', deskDom.html.getAttribute('data-ra-layout') === 'desktop', String(deskDom.html.getAttribute('data-ra-layout')));

const autoNarrow = installDom({ width: 390, coarse: false });
applyWithLayout({ isLoopback: false, remoteLayout: 'auto' });
await sleep(100);
check('远程页面：auto + 窄视口 → phone', autoNarrow.html.getAttribute('data-ra-layout') === 'phone', String(autoNarrow.html.getAttribute('data-ra-layout')));

const autoTouch = installDom({ width: 1180, coarse: true });
applyWithLayout({ isLoopback: false, remoteLayout: 'auto' });
await sleep(100);
check('远程页面：auto + 触摸 → phone', autoTouch.html.getAttribute('data-ra-layout') === 'phone', String(autoTouch.html.getAttribute('data-ra-layout')));

// ---------------------------------------------------------------- 场景四：UI 设置只投影本页
//
// 外观 / 字号投影到 DOM；另外三项跟随电脑设置。**官方 setTheme/setFontSize 一个都不许调**。
const uiDom = installDom({ width: 1386, coarse: false });
const themeCalls = [];
serverConfig = { ...serverConfig, remoteTheme: 'dark', remoteFontSize: 16, remoteTranscriptView: 'verbose', remoteDeveloperTools: 'off', remotePerformanceUsage: 'compact' };
serverRevision += 1;
plugin.apply(makeCtx({ isLoopback: false, themeCalls }));
await sleep(120);
check('UI 设置：外观投影到本页（dark）', uiDom.html.style.colorScheme === 'dark' && uiDom.html.getAttribute('data-ds-theme-source') === 'dark', JSON.stringify(uiDom.html.style.colorScheme));
check('UI 设置：字号投影到 body 变量（16px）', String(uiDom.body?.style?.['--dsh-content-font-size']) === '16px', String(uiDom.body?.style?.['--dsh-content-font-size']));
check('UI 设置：官方 setTheme/setFontSize 一个都不调（不写电脑）', themeCalls.length === 0, JSON.stringify(themeCalls));
const localUiDom = installDom({ width: 1386, coarse: false });
const localThemeCalls = [];
plugin.apply(makeCtx({ isLoopback: true, themeCalls: localThemeCalls }));
await sleep(80);
check(
  'UI 设置：本机页不投影（回环页面一个像素都不动）',
  localUiDom.html.style.colorScheme === undefined && localThemeCalls.length === 0,
  String(localUiDom.html.style.colorScheme),
);

// ---------------------------------------------------------------- 场景五：窗口可见性上报
installDom({ width: 1386, coarse: false });
fetchCalls.length = 0;
plugin.apply(makeCtx({ isLoopback: true }));
await sleep(80);
check('窗口可见性：本机页面进页面就上报一次', fetchCalls.some((c) => c.url.startsWith('/__remote_access__/presence')), String(fetchCalls.length));
fetchCalls.length = 0;
plugin.apply(makeCtx({ isLoopback: false }));
await sleep(80);
check('窗口可见性：远程页面一个请求都不发', !fetchCalls.some((c) => c.url.startsWith('/__remote_access__/presence')));

// ---------------------------------------------------------------- 场景六：远程页面的 127.0.0.1 链接
//
// 手机上的 127.0.0.1 是手机自己。远程页面必须把这一击接管下来，问宿主「这个端口从哪条
// 入口打开」，然后打开宿主给的镜像网址；本机页面与普通外链一律不碰。
const linkDom = installDom({ width: 1386, coarse: false });
globalThis.Element = class Element {};
const clickListeners = [];
globalThis.document.addEventListener = (type, fn) => { if (type === 'click') clickListeners.push(fn); };
globalThis.document.removeEventListener = () => {};
const navCalls = [];
const openCalls = [];
const tabCalls = [];
globalThis.window.location = {
  href: 'http://100.1.2.3:19388/',
  assign: (url) => { navCalls.push(url); },
};
globalThis.window.open = (url) => { openCalls.push(url); return { closed: false }; };
const originalFetch = globalThis.window.fetch;
let loopAnswer = { status: 200, body: { ok: true, url: 'http://100.1.2.3:5173/__ra_loop_open__?t=T&p=%2Fpreview' } };
globalThis.window.fetch = async (url, init = {}) => {
  if (String(url).startsWith('/__remote_access__/loop')) {
    fetchCalls.push({ url: String(url), init });
    return {
      status: loopAnswer.status,
      ok: loopAnswer.status >= 200 && loopAnswer.status < 300,
      json: async () => loopAnswer.body,
    };
  }
  return originalFetch(url, init);
};
const makeLink = (href) => {
  const anchor = Object.assign(new globalThis.Element(), {
    href,
    getAttribute: (name) => (name === 'href' ? href : null),
  });
  anchor.closest = (selector) => (String(selector).includes('a[href]') ? anchor : null);
  return anchor;
};
const clickOn = (href, extra = {}) => {
  const anchor = makeLink(href);
  const event = {
    defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    target: anchor, prevented: 0, stopped: 0,
    preventDefault() { event.defaultPrevented = true; event.prevented += 1; },
    stopPropagation() { event.stopped += 1; },
    ...extra,
  };
  for (const fn of [...clickListeners]) fn(event);
  return event;
};

// 远程页面：接管 → 问宿主 → 打开镜像网址（有应用内浏览器页签时走页签，不弹窗）
clickListeners.length = 0;
fetchCalls.length = 0;
const sidebarCtx = makeCtx({ isLoopback: false });
sidebarCtx.get = (name) => {
  if (name === 'sidebarRightTabs') return { get: (kind) => (kind === 'browser' ? {} : undefined) };
  if (name === 'sidebarRight') return { openTab: (...args) => tabCalls.push(args) };
  return undefined;
};
plugin.apply(sidebarCtx);
await sleep(80);
const click = clickOn('http://127.0.0.1:5173/preview?x=1');
check('回环链接：接管这一击（阻止默认行为）', click.prevented === 1 && click.stopped === 1);
await sleep(60);
const posted = fetchCalls.find((c) => c.url.startsWith('/__remote_access__/loop'));
let postedBody = {};
try { postedBody = JSON.parse(String(posted?.init?.body ?? '{}')); } catch { /* 断言会失败 */ }
check(
  '回环链接：把端口与路径交给宿主',
  posted !== undefined && postedBody.port === 5173 && postedBody.scheme === 'http' && postedBody.path === '/preview?x=1',
  JSON.stringify(postedBody),
);
check(
  '回环链接：镜像网址开在应用内浏览器页签（手机上不依赖弹窗）',
  tabCalls.length === 1 && tabCalls[0][0] === 'browser' && tabCalls[0][1]?.params?.url === loopAnswer.body.url,
  JSON.stringify(tabCalls[0] ?? null),
);
check('回环链接：走了页签就不再弹窗', openCalls.length === 0, JSON.stringify(openCalls));

// 外链与本机页面：一个请求都不发
clickListeners.length = 0;
fetchCalls.length = 0;
plugin.apply(makeCtx({ isLoopback: false }));
await sleep(40);
const externalClick = clickOn('https://example.com/doc');
await sleep(30);
check('回环链接：普通外链不接管', externalClick.prevented === 0 && !fetchCalls.some((c) => c.url.startsWith('/__remote_access__/loop')));

clickListeners.length = 0;
fetchCalls.length = 0;
plugin.apply(makeCtx({ isLoopback: true }));
await sleep(40);
const localClick = clickOn('http://127.0.0.1:5173/preview');
check('回环链接：本机页面不接管（那里的 127.0.0.1 本来就是对的）', localClick.prevented === 0 && clickListeners.length === 0);

// 宿主说不行（开关关着 / 老宿主）：退回原来的打开方式，不再假装成功
clickListeners.length = 0;
openCalls.length = 0;
loopAnswer = { status: 403, body: { ok: false, error: 'loopback links are off' } };
plugin.apply(makeCtx({ isLoopback: false }));
await sleep(40);
const refused = clickOn('http://127.0.0.1:5173/preview');
check('回环链接：宿主拒绝时仍然拦下默认行为', refused.prevented === 1);
await sleep(60);
check('回环链接：宿主拒绝时退回原方式打开（不再比从前更差）', openCalls.length === 1 && openCalls[0] === 'http://127.0.0.1:5173/preview', JSON.stringify(openCalls));

// 指向 DSH 自己：同源路径整页打开，不经过镜像
clickListeners.length = 0;
navCalls.length = 0;
loopAnswer = { status: 200, body: { ok: true, sameOrigin: true, url: '/session/abc' } };
plugin.apply(makeCtx({ isLoopback: false }));
await sleep(40);
clickOn('http://127.0.0.1:43189/session/abc');
await sleep(60);
check('回环链接：指向 DSH 自己的链接同源整页打开', navCalls.length === 1 && navCalls[0] === '/session/abc', JSON.stringify(navCalls));

// ---------------------------------------------------------------- 场景七：手机上双指缩放预览
//
// 照片没有自己的缩放通道，靠把双指手势折算成 ctrl+wheel 交给文档预览；视频则直接改
// transform。本机页面不挂（桌面端用触控板），也不许把普通单指滑动吃掉。
const touchDom = installDom({ width: 412, coarse: true });
if (typeof globalThis.Element !== 'function') globalThis.Element = class Element {};
const wheelEvents = [];
globalThis.WheelEvent = class WheelEvent {
  constructor(type, init = {}) {
    Object.assign(this, init);
    this.type = type;
    wheelEvents.push(this);
  }
};
const touchHandlers = {};
globalThis.document.addEventListener = (type, fn) => {
  if (type.startsWith('touch')) touchHandlers[type] = fn;
};
globalThis.document.removeEventListener = (type) => { delete touchHandlers[type]; };
const touchEvent = (target, points) => ({
  target,
  touches: points,
  cancelable: true,
  defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; },
});

const scrollport = { dispatched: [], dispatchEvent(event) { this.dispatched.push(event); return true; } };
const frame = { querySelector: (selector) => (String(selector).includes('document-zoom-scrollport') ? scrollport : null) };
const makePhoto = ({ naturalWidth = 1200, naturalHeight = 800, width = 480, height = 320 } = {}) => {
  const photo = Object.assign(new globalThis.Element(), {
    naturalWidth,
    naturalHeight,
    closest: (selector) => {
      if (selector === 'img') return photo;
      if (String(selector).includes('document-zoom-frame')) return frame;
      return null;
    },
    getBoundingClientRect: () => ({ width, height }),
  });
  return photo;
};
const photo = makePhoto();

plugin.apply(makeCtx({ isLoopback: false }));
await sleep(60);
check('媒体缩放：平时不挂 touchmove（滚动快路径不被挡）', touchHandlers.touchmove === undefined);
const pinchStart = touchEvent(photo, [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 200 }]);
touchHandlers.touchstart(pinchStart);
check('媒体缩放：双指开始于照片时接管这一击', pinchStart.defaultPrevented === true && typeof touchHandlers.touchmove === 'function');
const pinchMove = touchEvent(photo, [{ clientX: 80, clientY: 80 }, { clientX: 220, clientY: 220 }]);
touchHandlers.touchmove(pinchMove);
check(
  '媒体缩放：照片的双指手势变成文档预览的一条 ctrl+wheel',
  pinchMove.defaultPrevented === true && wheelEvents.length === 1 && wheelEvents[0].ctrlKey === true && wheelEvents[0].deltaY < 0,
  JSON.stringify(wheelEvents[0] ?? null),
);
// 抬起一指 → 这一轮结束，touchmove 立刻摘掉，剩下那根手指不去动滚动
touchHandlers.touchend({ target: photo, touches: [{ clientX: 220, clientY: 220 }] });
check('媒体缩放：抬起一指就收手（touchmove 摘掉）', touchHandlers.touchmove === undefined);
touchHandlers.touchend({ target: photo, touches: [] });

// 双指里只有一根落在照片上也算（用户「大概按在照片上」）
wheelEvents.length = 0;
const offTarget = Object.assign(new globalThis.Element(), { closest: () => null });
const nearMiss = touchEvent(offTarget, [{ clientX: 10, clientY: 10 }, { clientX: 200, clientY: 200 }]);
nearMiss.touches[1].target = photo;
touchHandlers.touchstart(nearMiss);
check('媒体缩放：另一根手指落在留白也算', nearMiss.defaultPrevented === true);
touchHandlers.touchend({ target: photo, touches: [] });

// 小图标不是照片：原始尺寸 24 px（哪怕外面套着预览框）
wheelEvents.length = 0;
const icon = makePhoto({ naturalWidth: 24, naturalHeight: 24, width: 24, height: 24 });
const iconPinch = touchEvent(icon, [{ clientX: 10, clientY: 10 }, { clientX: 40, clientY: 40 }]);
touchHandlers.touchstart(iconPinch);
check('媒体缩放：小图标不接管', iconPinch.defaultPrevented === false && wheelEvents.length === 0);

// 视频：双指放大写到 transform；锚点按元素本地坐标算（页签条让元素不在 (0,0)）
const videoStyle = {};
const video = Object.assign(new globalThis.Element(), {
  currentSrc: 'a.mp4',
  offsetWidth: 400,
  offsetHeight: 300,
  style: videoStyle,
  closest: (selector) => (selector === 'video' ? video : null),
  getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 300 }),
  getAttribute: () => null,
});
const videoStart = touchEvent(video, [{ clientX: 200, clientY: 150 }, { clientX: 400, clientY: 250 }]);
touchHandlers.touchstart(videoStart);
const videoMove = touchEvent(video, [{ clientX: 200, clientY: 150 }, { clientX: 500, clientY: 250 }]);
touchHandlers.touchmove(videoMove);
// 起始中心 (300,200)，起始距离 √(200²+100²)=223.6；移动到 (350,200)，距离 316.2 → 1.414 倍
// ox=100, oy=50, anchorX=300-100=200, anchorY=200-50=150
// x = 350-100-1.414×200 = -32.8；y = 200-50-1.414×150 = -62.1
const transform = String(videoStyle.transform ?? '');
const parts = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(transform);
check(
  '媒体缩放：视频放大按元素坐标锚定（不随页签条漂移）',
  parts !== null
    && Math.abs(Number(parts[1]) + 32.8) < 1.5
    && Math.abs(Number(parts[2]) + 62.1) < 1.5
    && Math.abs(Number(parts[3]) - 1.414) < 0.01,
  transform,
);
touchHandlers.touchend({ target: video, touches: [] });

// 换文件（同一个 <video> 被复用）：上一份的缩放不跟过来
video.currentSrc = 'b.mp4';
const videoStart2 = touchEvent(video, [{ clientX: 200, clientY: 150 }, { clientX: 300, clientY: 150 }]);
touchHandlers.touchstart(videoStart2);
const videoMove2 = touchEvent(video, [{ clientX: 200, clientY: 150 }, { clientX: 350, clientY: 150 }]);
touchHandlers.touchmove(videoMove2);
const scale2 = Number(/scale\(([\d.]+)\)/.exec(String(videoStyle.transform))?.[1] ?? 0);
check('媒体缩放：换一个视频后从 1 倍重新开始', Math.abs(scale2 - 1.5) < 0.01, String(videoStyle.transform));
touchHandlers.touchend({ target: video, touches: [] });

// 本机页面：不挂触摸监听
installDom({ width: 412, coarse: true });
const localTouchHandlers = {};
globalThis.document.addEventListener = (type, fn) => { if (type.startsWith('touch')) localTouchHandlers[type] = fn; };
plugin.apply(makeCtx({ isLoopback: true }));
await sleep(40);
check('媒体缩放：本机页面不接管触摸', Object.keys(localTouchHandlers).length === 0);


globalThis.window.fetch = originalFetch;
delete globalThis.Element;
delete globalThis.WheelEvent;

delete globalThis.document;
delete globalThis.MutationObserver;

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
