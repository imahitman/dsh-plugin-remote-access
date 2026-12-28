/**
 * dsh-plugin-remote-access 的浏览器半区：只在「设置」里提供一页可编辑的参数表单。
 *
 * 注册位置：settings.section（设置左侧导航的一页）。
 *
 * **唯一配置源**：`$DSH_HOME/remote-access-config.json`。
 * 本页不再走 DSH 的 configForms / ctx.remote.settings —— 那些读写的是共享 profile 的
 * `cordis.patch.yml`，多个 Windows 用户共用一个 profile 时会互相覆盖。
 *
 * 读写都走本插件自己的 `/__remote_access__/config`：
 *   · GET  → { ok, path, revision, config }
 *   · POST ← { patch: {字段: 值}, revision } → { ok, path, revision, config }
 * 本机（回环）页面由上游 webServer 上的同路径路由回答；手机页面由代理转发（先过访问门）。
 * 两种页面看到的是同一份本用户 JSON，写盘完成才回执。
 *
 * 页面上只说人话：失败给一句「下一步做什么」，内部状态只写开发者控制台。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-remote-access',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // settings.section 的注册 id（与 bundle patch 的行 id 一致，便于排查）。
    const NS = 'remote-access-cidr';

    /**
     * 本页客户端代码的版本（与 package.json 对齐；`tools/test-client.mjs` 有一条断言钉着它）。
     *
     * 为什么页面上要显示出来：手机这一端跑的代码是**服务端按请求发过来的**，插件更新之后
     * 页面必须刷新才会换上新的一份 —— 只看「我把插件升级了」是看不出这件事的。
     * 1.3.2 那次就撞在这上面：代码推上去了、版本号也对了，但手机上跑的还是上一份，
     * 表现成「这个功能根本不存在」。所以设置页底部把「本页客户端版本」与
     * 「电脑那边的通知接口在不在」一起写出来 —— 这两句话能省掉一整轮排查。
     */
    const CLIENT_VERSION = '1.7.1';

    // The computer edits everything; a phone page may change appearance, cache and
    // notification preferences only. The host enforces the same split, so hiding these rows
    // here keeps the phone page from offering a control whose save would come back as 403.
    // Which page this is comes from ctx.remote.$host.isLoopback, the same signal the rest of
    // this file uses (layout, presence, audit) — not from window.location, so a stubbed page
    // in the tests behaves exactly like the real one.
    const HOST_ONLY_KEYS = new Set(['enabled', 'port', 'allowCidrs', 'denyCidrs', 'maxConnections', 'accessCode']);

    // 表单字段（配置只存在本用户 JSON 里；Host 用 DEFAULTS 做同样的归一化）
    const FIELDS = [
      // 分节（section）只是版式：让设置页读起来像一份配置清单，而不是一串控件。
      // 每一节标题下面是同类参数；`hint` 是字段下方那行小字（手机上比 placeholder 好读）。
      { key: 'enabled', type: 'boolean', section: 'Service', label: 'Enable', hint: 'Turn it off to stop listening; no need to uninstall the plugin.' },
      { key: 'port', type: 'number', section: 'Service', label: 'Port', placeholder: '0=random', hint: 'Pin it if you want to bookmark it (default 0 = OS-assigned)' },
      { key: 'allowCidrs', type: 'list', section: 'Service', label: 'Allowed subnets', placeholder: 'One per line', hint: 'The only security boundary; with listen=auto it is also what picks the local address to listen on' },
      { key: 'denyCidrs', type: 'list', section: 'Service', label: 'Excluded subnets', placeholder: 'One per line', hint: 'Manual exceptions to the allowlist — delete an entry to unblock it. A wrong access code no longer adds entries here: that block is timed and lifts by itself' },
      { key: 'maxConnections', type: 'number', section: 'Service', label: 'Max connections', placeholder: '0=unlimited' },
      {
        key: 'logLevel',
        type: 'select',
        section: 'Service',
        label: 'Log level',
        options: [
          { value: 'silent', label: 'Silent' },
          { value: 'info', label: 'Normal' },
          { value: 'debug', label: 'Verbose' },
        ],
      },
      { key: 'accessCode', type: 'password', section: 'Access control', label: 'Access password', placeholder: '4-12 letters or digits', hint: 'Set it and you no longer need to copy a token: open the bare address on your phone and enter it once; three wrong entries block that address for 15 minutes. The current code is never shown — leave this blank to keep it, or type a new one to replace it' },
      // 安卓外壳的状态栏通知：宿主只负责回答「有没有选择在等 / 电脑窗口可见吗」，
      // 弹不弹、弹什么由 App 自己决定（它才知道自己在不在前台）
      { key: 'notifyOnChoice', type: 'boolean', section: 'Phone notifications', label: 'Notify phone when the model needs you', hint: 'When the model asks a question (ask_user_question) or a tool waits for your approval, and nobody answers on the computer, have the app show a status bar notification' },
      { key: 'notifyOnFinish', type: 'boolean', section: 'Phone notifications', label: 'Notify phone when a turn ends', hint: 'Covers both normal completion and errors; errors carry a category (bad model output format / insufficient balance / network unreachable / rate limited…)' },
      { key: 'notifyOnlyWhenWindowHidden', type: 'boolean', section: 'Phone notifications', label: 'Only when the window is not visible', hint: 'Stay quiet while the DSH window is visible on the desktop; turn this off and it alerts whenever the app is not in the foreground' },
      {
        key: 'remoteLayout',
        type: 'select',
        section: 'Remote UI',
        label: 'Remote UI layout',
        options: [
          { value: 'phone', label: 'Phone (adapts to portrait/landscape)' },
          { value: 'desktop', label: 'Desktop' },
          { value: 'auto', label: 'Auto' },
        ],
        hint: 'Applies to remote pages only; the local UI is unaffected. Changes take effect on the phone immediately, no refresh needed',
      },
      // 手机端输入：回车当成换行，只有点「发送」才真的发出去。
      // 为什么单独给一个开关：有人用外接键盘、或就是习惯回车发送；默认按手机的习惯来。
      { key: 'phoneEnterNewline', type: 'boolean', section: 'Remote UI', label: 'Enter = newline on phone', hint: 'Only the Send button sends; Ctrl/Cmd+Enter still sends, and Enter always passes through while an IME is composing' },
      // 「UI 设置」一组（group: 'ui'）：官方「通用设置」里的五项界面偏好，只作用于远程页面。
      // 为什么要有这一份副本：官方设置页在远程页面上是内存态（读写都到不了宿主），手机端改了刷新就还原；
      // 这里存的是同一批值，由 startUiSettingsController 在每次打开远程页面时重新套到页面上。
      // 'default' 一律 = 出厂值（跟着官方默认走），所以默认状态下这一组不做任何事。
      {
        key: 'remoteTheme',
        type: 'select',
        group: 'ui',
        label: 'Appearance',
        options: [
          { value: 'default', label: 'Default' },
          // 顺序照官方那行来（THEME_PREFERENCES = light / dark / system），我们不要自作主张换个先后
          { value: 'light', label: 'Light' },
          { value: 'dark', label: 'Dark' },
          { value: 'system', label: 'System' },
        ],
      },
      { key: 'remoteFontSize', type: 'number', group: 'ui', label: 'Font size', placeholder: '10-22, 0=default' },
      {
        key: 'remoteTranscriptView',
        type: 'select',
        group: 'ui',
        label: 'Work steps display',
        options: [
          { value: 'default', label: 'Default' },
          { value: 'compact', label: 'Compact' },
          { value: 'standard', label: 'Standard' },
          { value: 'detailed', label: 'Verbose' },
          { value: 'verbose', label: 'Expanded' },
        ],
      },
      {
        key: 'remoteDeveloperTools',
        type: 'select',
        group: 'ui',
        label: 'Show code work view',
        options: [
          { value: 'default', label: 'Default' },
          { value: 'on', label: 'On' },
          { value: 'off', label: 'Off' },
        ],
      },
      {
        key: 'remotePerformanceUsage',
        type: 'select',
        group: 'ui',
        label: 'Performance & usage',
        options: [
          { value: 'default', label: 'Default' },
          { value: 'compact', label: 'Compact' },
          { value: 'detailed', label: 'Verbose' },
        ],
      },
      // 「缓存」一组（group: 'cache'）：手机端资源缓存的口径。缓存本体在手机的 WebView 里，
      // 宿主只负责把响应头喂对（详见 index.js 的「手机端缓存策略」与 README 同名一节）。
      { key: 'cacheEnabled', type: 'boolean', group: 'cache', label: 'Enable phone asset cache' },
      { key: 'cacheTtlMinutes', type: 'number', group: 'cache', label: 'Freshness (minutes)', placeholder: '1-1440, default 10' },
      { key: 'cacheProbe', type: 'boolean', group: 'cache', label: 'Revalidate with head/tail chunk fingerprints' },
      // 默认关：这是**逆着上游意愿**的一步（壁纸那类实时抓帧自己写了 no-store），
      // 开着最多会看到「新鲜期」这么久之前的旧帧/旧音轨，所以必须由用户显式打开。
      { key: 'cacheOverrideNoStore', type: 'boolean', group: 'cache', label: 'Take over large no-store media' },
      // 媒体元素取大文件时会发 Range，而浏览器**永远不缓存 206** —— 于是每次进页面都重下整段。
      // 这一项把「从 0 取到结尾」那一种改写成可缓存的整份。默认关：个别播放器可能失去拖动定位。
      { key: 'cacheFullRange', type: 'boolean', group: 'cache', label: 'Treat full-range as whole file' },
    ];

    const DEFAULTS = {
      enabled: true,
      allowCidrs: [],
      denyCidrs: [],
      port: 0,
      maxConnections: 0,
      logLevel: 'info',
      accessCode: '',
      remoteLayout: 'auto',
      phoneEnterNewline: true,
      // 通知这三个也要有出厂值：`decode` 读不到就退回这里，否则「宿主默认开着」会被显示成没开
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
    };

    /** 访问密码的规则，必须与 index.js 的 normalizeAccessCode 一致（check-config-schema 之外的人工约定） */
    const ACCESS_CODE_RE = /^[A-Za-z0-9]{4,12}$/;

    const listToText = (v) => (Array.isArray(v) ? v.join('\n') : v === undefined || v === null ? '' : String(v));
    const textToList = (t) =>
      String(t ?? '')
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);

    function encode(field, raw) {
      if (field.type === 'boolean') return raw === true;
      if (field.type === 'number') {
        const n = Number(raw);
        return Number.isFinite(n) ? n : 0;
      }
      if (field.type === 'list') return textToList(raw);
      return String(raw ?? '');
    }

    function decode(field, value) {
      if (value === undefined || value === null) return DEFAULTS[field.key];
      if (field.type === 'list') return listToText(value);
      if (field.type === 'boolean') return value === true;
      return value;
    }

    /** 输入框里显示什么：0 显示成空（好让占位符露出来） */
    const displayValue = (field, value) => {
      if (field.type === 'number') return Number(value) === 0 ? '' : String(value);
      if (field.type === 'boolean') return value === true;
      return value === undefined || value === null ? '' : value;
    };

    /** 人看的字节数（缓存自检 / 流量账那几行用） */
    function humanBytes(value) {
      const n = Number(value) || 0;
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / 1024 / 1024).toFixed(2)} MB`;
    }

    function draftFrom(value) {
      const source = value && typeof value === 'object' ? value : {};
      const next = {};
      for (const field of FIELDS) next[field.key] = decode(field, source[field.key]);
      return next;
    }

    // ---------------------------------------------------------------- 本用户配置的唯一读写通道
    //
    // 配置只存在宿主那台机器的 `$DSH_HOME/remote-access-config.json`。本页通过插件自己的
    // `/__remote_access__/config` 读写它；不碰 DSH 的 configForms / ctx.remote.settings
    // （那两个读写的是共享 profile，多个 Windows 用户共用时会互相覆盖）。
    const CONFIG_ENDPOINT = '/__remote_access__/config';

    function createConfigStore() {
      let snapshot = { status: 'loading', writable: true, revision: undefined, value: undefined, path: '', error: '' };
      const listeners = new Set();
      const emit = () => {
        for (const fn of [...listeners]) {
          try { fn(); } catch { /* 订阅方自己的问题 */ }
        }
      };
      const applyData = (data) => {
        snapshot = {
          status: 'ready',
          writable: true,
          revision: data.revision,
          value: data.config && typeof data.config === 'object' ? data.config : {},
          path: String(data.path ?? ''),
          error: '',
        };
      };
      async function load() {
        if (typeof window.fetch !== 'function') {
          snapshot = { ...snapshot, status: 'error', writable: false, error: 'fetch is unavailable on this page' };
          emit();
          return;
        }
        try {
          const res = await window.fetch(CONFIG_ENDPOINT, { cache: 'no-store', headers: { accept: 'application/json' } });
          const data = await res.json().catch(() => null);
          if (!res.ok || data === null || data.ok !== true) {
            throw new Error(data?.error ?? `HTTP ${res.status}`);
          }
          applyData(data);
        } catch (err) {
          snapshot = { ...snapshot, status: 'error', writable: false, error: String(err?.message ?? err) };
        }
        emit();
      }
      async function mutate(ops, revision) {
        const patch = {};
        for (const op of ops) {
          const key = op?.path?.[0];
          if (key) patch[key] = op.value;
        }
        const res = await window.fetch(CONFIG_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ patch, revision }),
        });
        const data = await res.json().catch(() => null);
        if (res.status === 409 && data !== null) {
          applyData(data);
          emit();
          return false; // 页面会提示「重新读取后再试」
        }
        if (!res.ok || data === null || data.ok !== true) {
          throw new Error(data?.error ?? `HTTP ${res.status}`);
        }
        applyData(data);
        emit();
        return true;
      }
      load();
      return {
        getSnapshot: () => snapshot,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        mutate,
        reload: load,
      };
    }

    // ---------------------------------------------------------------- 远程 UI 布局
    //
    // 只做一件事：**在远程页面**上，按「远程UI布局」这一项，把桌面那套三栏界面改造成手机上能用的样子。
    // 四条硬约束，改这里之前先读一遍：
    //   1. 本机（回环）页面一个像素都不动。判据是 ctx.remote.$host.isLoopback（页面生命周期内固定），
    //      不是窗口宽度 —— 本机窗口拖窄了也不该变成手机布局。
    //   2. 不碰别人的渲染树：只给自己加的 <style> 与 data-ra-* 标记负责；
    //      唯一挂在框架树之外的东西是抽屉遮罩（body 下、有固定 id），不参与任何组件渲染。
    //   3. 不认 DSH 的 CSS-module 哈希名（BynINW_xxx 这种前缀会随版本变）：优先用 data-slot
    //      （槽位是稳定契约）定位，再用 [class*="_xxx"] 这种「只认后缀」的写法兜住可变哈希。
    //   4. 没有 DOM 的环境（tools/test-client.mjs 的桩子）必须安静地什么都不做。
    const LAYOUT_PHONE_WIDTH = 720;
    const LAYOUT_STYLE_ID = 'dsh-remote-access/layout.css';
    const SCRIM_ID = 'dsh-ra-scrim';
    /**
     * 输入法刚结束后的这段窗口里，回车仍然可能是在「确认候选词」—— 这段时间内不插手。
     * 与官方自己的做法同一口径（它用 10ms），这里放宽一点：多吞一个换行没代价，多吃一个候选词确认很恼人。
     */
    const ENTER_COMPOSE_GUARD_MS = 60;

    /**
     * 手机布局的全部样式。挂在 html[data-ra-layout="phone"] 之下，所以本机页面
     * 拿不到这个属性、也就永远匹配不上任何一条规则（这就是「不动本地」的实现方式）。
     */
    const PHONE_CSS = `
/* 手机上「展开后的工作区抽屉」必须不透明。
   透明来自壁纸引擎的「侧栏液态玻璃」——它自己的旋钮是 --we-sidebar-tint / --we-sidebar-alpha
   （设置项：侧栏玻璃颜色权重 / 侧栏透明度），面板底色由
   color-mix(… var(--we-sidebar-color) var(--we-sidebar-tint, 20%), transparent …) 算出来。
   而手机上展开的抽屉整块盖在正文上，半透明会让两层文字糊在一起。
   这里只在本页把这两个变量拉满：**只作用于手机档，本机一个像素都不动**，也不去覆盖元素表面
   （之前那条 background !important 覆盖 DSH 玻璃表面，会让左侧栏整列不再绘制，已删）。 */
html[data-ra-layout="phone"] {
  --we-sidebar-tint: 100%;
  --we-sidebar-alpha: 1;
}
html[data-ra-layout="phone"] [data-ra-frame] > [class*="_handle"] { /*strong*/ display: none !important; }
html[data-ra-layout="phone"] [data-ra-center],
html[data-ra-layout="phone"] [data-ra-overlay] {
  padding-bottom: env(safe-area-inset-bottom, 0px);
}

/* 关键：手机布局下**关掉框架自己的列宽过渡**。
   框架带着 .BynINW_frame[data-animating] 上的 transition: grid-template-columns …，而 grid-template-columns
   是可动画的布局属性；我用 !important 改写轨道值（48px / 0px）时又挂着这条过渡，真机上出现过
   「DOM 与计算值都对、画面却不重绘，直到手动拖一下宽度才刷新」的卡顿 —— 关掉它就没有这个组合了。
   反正手机端的轨道值由我定，过渡本身也没有意义。 */
html[data-ra-layout="phone"] [data-ra-frame] { transition: none !important; }

/* 侧栏：收起时保持 56px 图标栏；展开时改成「抽屉」压在正文上 —— 而不是把正文挤成 110px 一条 */
/* 三列显式钉住列号：抽屉模式把侧栏改成 position:fixed 后就脱离网格了，
   自动排位会把「正文」顶到第 1 条轨道（0px）上，正文会直接消失。 */
html[data-ra-layout="phone"] [data-ra-sidebar] { grid-column: 1 !important; /*strong*/ }
html[data-ra-layout="phone"] [data-ra-center] { grid-column: 2 !important; /*strong*/ }
html[data-ra-layout="phone"] [data-ra-right] { grid-column: 3 !important; /*strong*/ }
html[data-ra-layout="phone"][data-ra-drawer] [data-ra-frame] { grid-template-columns: 0px minmax(0px, 1fr) 0px !important; /*strong*/ }
html[data-ra-layout="phone"][data-ra-drawer] [data-ra-sidebar] {
  /*strong*/
  position: absolute !important;
  top: 0 !important; bottom: 0 !important; left: 0 !important; right: auto !important;
  /* 工作区/会话名往往很长，但手机上抽屉要留出可点的正文：
     固定 280px，在 320px 屏上仍留 40px（12.5%）可见。这里刻意用普通 px 而不是 min(88vw, 340px)：
     真机上抽屉这一层只要带上「大模糊阴影 + min() 宽度 + 独立层叠」的组合，整块视图就会停止呈现
     （DOM 全对、画面不更新，拖一下视图宽度才恢复）——已用声明级开关逐条验证：
     单独去掉 box-shadow / 宽度里的 min() / z-index 任一条都能恢复。
     所以这一层保持「便宜」：普通宽度 + 1px 描边，不要大模糊阴影。 */
  width: 280px !important;
  z-index: 70 !important;
  border-right: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.3)) !important;
  padding-left: env(safe-area-inset-left, 0px) !important;
  /* 抽屉里滑到底不要带动后面的正文一起滚 */
  overscroll-behavior: contain;
}

/* 右栏：DSH 自己在 viewportWidth < 768 时就选了 autoFullscreen（无轨道 + 全屏浮层），
   所以这里不去抢它的布局，只做收尾 —— 安全区、不横向溢出、以及把手机上没意义的控件藏掉。 */
html[data-ra-layout="phone"] [data-ra-right] {
  /* 抬到正文之上：底部统计、输入框、对话/轨迹页签各自都有层叠上下文，
     不抬的话它们会画在右栏这个浮层上面（真机截图里就是「这一页冒出了输入框和底部 info」）。 */
  position: relative !important; /*strong*/
  z-index: 64 !important; /*strong*/
}
html[data-ra-layout="phone"] [data-sidebar-right-panel] {
  /*strong*/
  /* 这一组（max-width / overflow-x / 安全区内边距 / overscroll）会参与右栏全屏浮层的宽度计算：
     框架自己的全屏做法是 inline width:0 + left/right 负值 + width:auto，我这些 !important 一叠上去
     就可能把它压成 0 宽 —— 正文空白、只看得见输入框与底栏。保守档里先完全不动右栏。 */
  max-width: 100vw !important;
  overflow-x: hidden !important;
  padding-left: env(safe-area-inset-left, 0px) !important;
  padding-right: env(safe-area-inset-right, 0px) !important;
  padding-bottom: env(safe-area-inset-bottom, 0px) !important;
  overscroll-behavior: contain;
}
/* 单独一条：只把「抬到正文之上」这件事放进增强模式，实底那条留在保守模式 */
html[data-ra-layout="phone"] [data-sidebar-right-panel] { z-index: 65 !important; /*strong*/ }

/* 这里曾经给这两个浮层加「不透明实底 + 强雾化」来治「太透」。
   **已删除**：真机上复现到，这条 background（!important 覆盖 DSH 的玻璃表面）会让左侧栏整条不再绘制 ——
   DOM 里它在（0,0 56x950），像素没有；只要摘掉这一条就恢复。排查协议：清本地标记 → 重载（弹窗出现）→
   点掉弹窗 → 截图；摘别的规则都不解决，只有摘这条解决。
   观感那件事现在不再由我插手：不碰壁纸引擎的任何外观开关 —— 原先我强行打开它的「侧栏液态玻璃」正是「左侧透明」的来源，
   壁纸插件不在时就用 DSH 的默认表面 —— 宁可少一点好看，也不能让页面画不出来。 */

/* DSH 0.3 collapses the sidebar into a hidden off-canvas drawer and draws its own
   opener at the leading edge. Reserving the old 48px icon-rail column only adds an
   empty gutter to the left of the chat, so let the center column use the full width. */
html[data-ra-layout="phone"]:not([data-ra-drawer]) [data-ra-frame][data-sidebar-drawer="true"] { /*strong*/
  grid-template-columns: 0px minmax(0px, 1fr) 0px !important;
}
/* Older DSH versions collapse to an icon rail. Keep it visible on phones, only narrower. */
html[data-ra-layout="phone"]:not([data-ra-drawer]) [data-ra-frame]:not([data-sidebar-drawer="true"]) { /*strong*/
  grid-template-columns: 48px minmax(0px, 1fr) 0px !important;
}
/* dsh-qol also injects a hamburger (.astb-sidebar-toggle). Now that the gutter
   is gone it overlaps DSH's canonical opener at the top-left. Keep the QoL
   button only where DSH's opener is not mounted; there it is the only way in. */
html[data-ra-layout="phone"]:has([data-sidebar-opener]) .astb-sidebar-toggle {
  visibility: hidden;
}
/* 「分栏」在 390px 上没有意义，「退出全屏」更是不可能（宽度决定它必须全屏）。
   由脚本按 aria-label 精确打上这个标记再隐藏，避免拿类名去猜。 */
html[data-ra-layout="phone"] [data-ra-phone-hidden] { display: none !important; }

#dsh-ra-scrim { display: none; }
html[data-ra-layout="phone"] #dsh-ra-scrim[data-open] { /*strong*/
  display: block; position: absolute; inset: 0; z-index: 60;
  background: rgba(0,0,0,0.42); -webkit-tap-highlight-color: transparent;
}

/* 设置面板：手机上是「上下两段」。左右两栏时右侧内容只剩一百来像素，中文会一个字一行 */
html[data-ra-layout="phone"] [data-ra-settings-panel] {
  /* 面板本身是 .overlay（fixed 全屏 flex 居中）里的 position:relative flex 子项：
     这里千万别写 inset —— 相对定位下它只会把面板推歪 8px、并让内容把高度撑出视口。
     直接要满屏，内部各区块自己滚。 */
  width: 100% !important; height: 100% !important;
  max-width: none !important; max-height: none !important;
  margin: 0 !important; border-radius: 0 !important;
  flex-direction: column !important;
  padding-top: env(safe-area-inset-top, 0px) !important;
  padding-bottom: env(safe-area-inset-bottom, 0px) !important;
}
html[data-ra-layout="phone"] [data-ra-settings-nav] {
  flex: 0 0 auto !important; width: auto !important; max-width: none !important;
  border-right: 0 !important;
  border-bottom: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.25)) !important;
  padding: 10px 12px 8px !important;
}
html[data-ra-layout="phone"] [data-ra-settings-nav] [class*="_navList"] {
  /* 横向滚动条在手机上不吃触摸（真机两次滑动都不动），改成换行：每个页签都能点到，
     不需要先滑到它。多占一行比「最后一个页签永远够不着」好（07 号票）。 */
  flex-direction: row !important; flex-wrap: wrap !important;
  overflow: visible !important;
  gap: 6px !important; scrollbar-width: none;
}
html[data-ra-layout="phone"] [data-ra-settings-nav] [class*="_navList"]::-webkit-scrollbar { display: none; }
html[data-ra-layout="phone"] [data-ra-settings-nav] [class*="_navCell"] {
  flex: 0 0 auto !important; width: auto !important; min-height: 40px !important; white-space: nowrap !important;
}
html[data-ra-layout="phone"] [data-ra-settings-nav] [class*="_navLabel"] { white-space: nowrap !important; }
html[data-ra-layout="phone"] [data-ra-settings-content] {
  /* min-height: 0 不能省：纵向 flex 子项的默认 min-height 是 auto（就按内容高），
     不写它内容区会被撑到 1185px、把「选项」挤出视口底下。 */
  flex: 1 1 auto !important; width: auto !important;
  min-width: 0 !important; min-height: 0 !important; max-width: none !important;
}
html[data-ra-layout="phone"] [data-ra-settings-content] [class*="_options"] {
  flex: 1 1 auto !important; min-height: 0 !important;
}
html[data-ra-layout="phone"] [data-ra-settings-content] [class*="_row"],
html[data-ra-layout="phone"] [data-ra-settings-content] [class*="_setting"] {
  flex-wrap: wrap !important; min-width: 0 !important;
}
/* iOS 上输入框字号 <16px 会在聚焦时自动放大整页 */
html[data-ra-layout="phone"] [data-ra-settings-content] input,
html[data-ra-layout="phone"] [data-ra-settings-content] textarea,
html[data-ra-layout="phone"] [data-ra-settings-content] select { font-size: 16px !important; }

/* 输入区：工具条允许换行，别把模型名截成「DeepSeek-V4…」 */
html[data-ra-layout="phone"] [data-slot="conversation.composer.bar"] [class*="_card"] {
  padding-left: 10px !important; padding-right: 10px !important;
}
html[data-ra-layout="phone"] [data-slot="conversation.composer.bar"] [class*="_row"] {
  flex-wrap: wrap !important; row-gap: 6px !important;
}
html[data-ra-layout="phone"] [data-slot="conversation.composer.bar"] [class*="_trailing"] {
  flex: 1 1 auto !important; min-width: 0 !important;
}

@media (orientation: landscape) and (max-height: 520px) {
  /* 横屏手机里垂直方向更金贵：导航那条压薄一点 */
  html[data-ra-layout="phone"] [data-ra-settings-nav] { padding: 6px 12px 4px !important; }
}

/* 抽屉的实底：**不覆盖 DSH 的表面元素**（那条 background !important 覆盖表面会让左侧栏整列不再绘制，
   已在 d92a572 删除并验证），改为在抽屉背后垫一层自己的底色 —— 伪元素 + z-index:-1，
   正好夹在父层背景与内容之间。这样即使内层面板仍带着壁纸引擎调出来的半透明底色，合成结果也不透明。
   只在手机档的抽屉上生效、且只在壁纸激活时（透明正是那时才发生）；本机与电脑档不注入。 */
html[data-ra-layout="phone"][data-ra-drawer] body[data-we-wallpaper] [data-ra-sidebar]::before {
  content: "" !important;
  position: absolute !important;
  inset: 0 !important;
  z-index: -1 !important;
  /* 用壁纸引擎自己的「可读性底色」：那是当前主题下真正不透明的表面色（实测 #151849）。
     绝不能用 --dsw-alias-bg-base —— 它被壁纸插件改成了 transparent，垫了等于没垫（已实测）。 */
  background: var(--we-readability-base, #151517) !important; /*strong*/
}

/* ==================================================================== 响应式：窄屏可用性
   只进手机档（本机与电脑档不匹配任何一条）。输入区与顶栏那几条在 411dp 上实测过；
   正文/表格那几条是防御性的 —— 窄屏下宽内容不该顶破正文列。
   档位由 JS 打在 html 上：data-ra-tier = compact（≤480）/ medium（481–720）/ wide（>720）。 */

/* 1. 输入区
   原来 411dp 上模型名截成 "DeepSeek-V4.1-Flasl"（半截字母，没有省略号），发送键停在离
   右边 100px 的位置 —— 因为 trailing 被 flex:1 1 auto 拉满、子项靠左排。 */
html[data-ra-layout="phone"] [data-slot="conversation.input.model"] button {
  min-width: 0 !important;
  max-width: 52vw !important;
  overflow: hidden !important;
}
html[data-ra-layout="phone"] [data-slot="conversation.input.model"] button > * {
  min-width: 0 !important;
  overflow: hidden !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}
html[data-ra-layout="phone"] [data-slot="conversation.composer.bar"] [class*="_trailing"] {
  justify-content: space-between !important;
  gap: 8px !important;
}
html[data-ra-layout="phone"] [data-slot="conversation.composer.bar"] [class*="_primary"] {
  margin-left: auto !important;
  flex: 0 0 auto !important;
}
/* The new-chat workspace row also carries the agent picker, branch picker and
   worktree toggle. At 320px they exceed one line; wrap the trailing options
   beneath the workspace and agent pickers instead of clipping the row. */
html[data-ra-layout="phone"] [class*="_heroWorkspaceRow"] {
  flex-wrap: wrap !important;
  justify-content: center !important;
  row-gap: 4px !important;
  max-width: 100% !important;
  box-sizing: border-box !important;
}
/* The branch picker and New worktree toggle are one trailing flex item that
   normally stacks and right-aligns itself. Give them a centered row of their
   own so phone layouts do not end in a staggered column at the right edge. */
html[data-ra-layout="phone"] [class*="_heroWorkspaceRow"] [class*="_heroOptions"]:has([data-forge-worktree]) {
  flex: 0 0 100% !important;
  max-width: 100% !important;
  min-width: 0 !important;
  margin-left: 0 !important;
  justify-content: center !important;
}
html[data-ra-layout="phone"] [class*="_heroWorkspaceRow"] [data-forge-worktree] {
  flex-direction: row !important;
  flex-wrap: wrap !important;
  justify-content: center !important;
  align-items: center !important;
  column-gap: 4px !important;
  row-gap: 4px !important;
  width: auto !important;
  max-width: 100% !important;
}
/* clutch-dsh-worktree portals its worktree-context pill beside the headline.
   On phones that lands as a floating right-aligned chip. Put the plugin's
   badge centered above the title instead, using coordinates from syncHeroBadge. */
html[data-ra-layout="phone"] [data-worktree-hero-host] {
  visibility: hidden !important;
}
html[data-ra-layout="phone"][data-ra-hero-badge] [data-worktree-hero-host] {
  visibility: visible !important;
  left: var(--ra-hero-badge-left, 50%) !important;
  top: var(--ra-hero-badge-top, 0px) !important;
}
/* 手机顶端栏：贴满屏幕、无圆角，工作区/会话名居中偏左，两侧是侧栏与右栏按钮。 */
html[data-ra-layout="phone"] #dsh-ra-topbar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: calc(40px + env(safe-area-inset-top, 0px));
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: env(safe-area-inset-top, 0px) calc(44px + env(safe-area-inset-right, 0px)) 0 calc(48px + env(safe-area-inset-left, 0px));
  border: 0;
  border-bottom: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.25));
  border-radius: 0;
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 96%, var(--dsw-alias-label-primary, #000));
  background: light-dark(
    color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 96%, var(--dsw-alias-label-primary, #000)),
    color-mix(in srgb, var(--dsw-alias-bg-layer-1, #232324) 55%, var(--dsw-alias-bg-base, #151517))
  );
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: 13px;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  z-index: 24;
  pointer-events: none;
}
html[data-ra-layout="phone"] #dsh-ra-topbar[hidden] { display: none !important; }
html[data-ra-layout="phone"] #dsh-ra-topbar .dsh-ra-topbar-folder {
  flex: 0 0 auto;
  min-width: 0;
  max-width: min(56%, 180px);
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
}
html[data-ra-layout="phone"] #dsh-ra-topbar .dsh-ra-topbar-sep {
  flex: 0 0 auto;
  opacity: 0.42;
}
html[data-ra-layout="phone"] #dsh-ra-topbar .dsh-ra-topbar-chat {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-secondary, currentColor);
  opacity: 0.82;
}
/* The real corner button lives in the header, so the header must paint above
   the top-bar background for that button to remain visible. */
html[data-ra-layout="phone"][data-ra-topbar] [data-slot="conversation.header"] header[class*="_header"] {
  position: relative !important;
  z-index: 26 !important;
}
/* Keep DSH's real right-sidebar button, but dock it inside the short top bar
   instead of the session-control strip above the composer. */
html[data-ra-layout="phone"][data-ra-topbar] [data-slot="conversation.header"] header[class*="_header"] [class*="_headerCorner"] button {
  position: fixed !important;
  top: calc(6px + env(safe-area-inset-top, 0px)) !important;
  right: calc(10px + env(safe-area-inset-right, 0px)) !important;
  left: auto !important;
  width: 28px !important;
  height: 28px !important;
  margin: 0 !important;
  z-index: 26 !important;
  pointer-events: auto !important;
}
html[data-ra-layout="phone"][data-ra-topbar] [data-conversation-scroll] {
  padding-top: env(safe-area-inset-top, 0px) !important;
}
html[data-ra-layout="phone"][data-ra-topbar][data-ra-dock-controls] [data-conversation-scroll] {
  padding-top: calc(40px + env(safe-area-inset-top, 0px)) !important;
}

/* 顶栏：保留会话页签，去掉标题文字与 Chat/Trajectory 那一行（2026-11-07 决定）。
   标题和页签说的是同一件事；Chat/Trajectory 这一行在手机上用得少。
   隐藏 [data-conversation-tabs] 后，DSH 自己的 :not(:has(...)) 规则会把 header 的
   min-height 从 76px 收回，只剩动作行（工作区、更多、右栏、统计）。 */
html[data-ra-layout="phone"][data-ra-tier="compact"] [class*="_crumbs"] {
  display: none !important;
}
html[data-ra-layout="phone"][data-ra-tier="compact"] [data-conversation-tabs] {
  display: none !important;
}
/* 更瘦的顶栏：手机上「在资源管理器打开」指向的是电脑上的目录，模式标签只是说明文字，
   两样都只占宽度。藏掉之后动作行只剩子代理、统计、更多、右栏。 */
html[data-ra-layout="phone"] [class*="_headerUtilities"] [class*="WgQWqa_split"] {
  display: none !important;
}
html[data-ra-layout="phone"] [class*="_headerActions"] [class^="b06baG_"] {
  display: none !important;
}
/* 隐藏 tabs 之后，DSH 自己的 :not(:has(.tabs)) 不生效（元素还在 DOM，只是 display:none），
   header 仍保留 76px 的下限。这里把空档收掉，只留动作行的 30px。 */
html[data-ra-layout="phone"][data-ra-tier="compact"] [class*="_header"]:has([data-conversation-tabs]) {
  min-height: 0 !important;
  padding: 8px 12px !important;
}
/* 320 上动作行放不下（工作区、状态、统计、更多、右栏会挤成一团，最右的按钮被切）。
   让它横向滚动、子项不收缩：每个按钮保持原宽，最右那颗滑一下就能点到。 */
html[data-ra-layout="phone"][data-ra-tier="compact"] [class*="_headerActions"] {
  min-width: 0 !important;
  flex-wrap: nowrap !important;
  overflow-x: auto !important;
  scrollbar-width: none;
}
html[data-ra-layout="phone"][data-ra-tier="compact"] [class*="_headerActions"]::-webkit-scrollbar {
  display: none;
}
html[data-ra-layout="phone"][data-ra-tier="compact"] [class*="_headerActions"] > * {
  flex: 0 0 auto !important;
}

/* DSH 0.3 puts the session header under the session-tab strip. With the QoL
   tab bar active, that header is mostly an empty row plus four controls.
   Keep the controls, remove the header from the flow, and tuck the controls
   into the task-progress row above the composer (or a slim row above the
   composer when there is no progress dock). */
html[data-ra-layout="phone"]:has(.astb-bar) [data-shell-leading] {
  top: 3px !important;
  left: 8px !important;
}
html[data-ra-layout="phone"][data-ra-topbar] [data-shell-leading] {
  top: calc(6px + env(safe-area-inset-top, 0px)) !important;
  left: calc(10px + env(safe-area-inset-left, 0px)) !important;
  /* The bar is a fixed opaque layer above the shell; the opener must paint above it. */
  z-index: 26 !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] {
  position: absolute !important;
  top: 0 !important; left: 0 !important; right: 0 !important;
  height: 0 !important; min-height: 0 !important;
  padding: 0 !important; margin: 0 !important; border: 0 !important;
  overflow: visible !important; display: block !important;
  z-index: 26 !important; pointer-events: none !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_headerLeading"],
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_tabs"] {
  display: none !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_titleRow"] {
  position: fixed !important;
  top: var(--ra-controls-top, 3px) !important;
  right: var(--ra-controls-right, 34px) !important;
  left: auto !important;
  width: var(--ra-controls-width, 142px) !important; height: 28px !important; min-height: 0 !important;
  display: flex !important; align-items: center !important; justify-content: flex-end !important; gap: 3px !important;
  margin: 0 !important; padding: 0 !important; z-index: 25 !important; pointer-events: none !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_titleRow"] > * {
  pointer-events: auto !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_titleCluster"] {
  display: flex !important; align-items: center !important; width: auto !important; flex: 0 0 auto !important;
  min-width: 0 !important; margin: 0 !important; padding: 0 !important; gap: 0 !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_titleCluster"] > :not([class*="_headerActions"]) {
  display: none !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_headerActions"] {
  display: flex !important; align-items: center !important; width: auto !important; height: 28px !important;
  flex: 0 0 auto !important; min-width: 0 !important;
  margin: 0 !important; padding: 0 !important; overflow: visible !important;
}
/* Slots inside headerActions carry labels such as the agent mode and current
   branch. They are not controls, and keeping them widens the session-control
   strip until the task progress bar collapses to its minimum width. */
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_headerActions"] > :not([data-ra-stats]) {
  display: none !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [data-ra-stats] {
  width: 26px !important; height: 26px !important; margin: 0 2px !important; border: 0 !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_headerUtilities"] {
  display: flex !important; align-items: center !important; gap: 2px !important;
  width: auto !important; height: 28px !important; min-width: 0 !important; margin: 0 !important; padding: 0 !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls] [data-slot="conversation.header"] header[class*="_header"] [class*="_headerCorner"] {
  display: flex !important; align-items: center !important; width: auto !important; height: 28px !important;
  flex: 0 0 auto !important; gap: 2px !important;
  margin: 0 !important; padding: 0 !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls="dock"] .timeline-dock-bar {
  padding-right: calc(var(--ra-controls-width, 142px) + 6px) !important;
  box-sizing: border-box !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls="dock"] .timeline-dock-bar .timeline-dock-title {
  display: none !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls="dock"] .timeline-dock-bar .timeline-progress {
  flex: 1 1 auto !important;
  width: auto !important;
  min-width: 24px !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls="stack"] [class*="_composerStack"] {
  padding-top: 32px !important;
}
html[data-ra-layout="phone"]:has(.astb-controls)[data-ra-dock-controls="dock"][data-ra-dock-tight] .timeline-dock-bar .timeline-dock-percent {
  display: none !important;
}

/* 输入框长文本封顶：一条长草稿不该把对话区挤成一条缝（13 号票）。
   手机上只给四行左右的高度，超出在框内滚动；不再让输入框长到四分之一屏。 */
html[data-ra-layout="phone"] [data-composer-input] {
  max-height: min(6em, 24dvh) !important;
  overflow-y: auto !important;
  overscroll-behavior: contain;
}
/* Keep the 32px circles, but give both primary composer taps a 44px hit area.
   Extend + left and send right only: the text box and model icon sit against
   their inner edges in the Messenger grid, so extending inward would steal taps. */
html[data-ra-layout="phone"] [data-composer-card] [class*="_add"],
html[data-ra-layout="phone"] [data-composer-card] [class*="_primary"] {
  position: relative !important;
  overflow: visible !important;
}
html[data-ra-layout="phone"] [data-composer-card] [class*="_add"]::after {
  content: "";
  position: absolute;
  inset: -6px 0 -6px -12px;
  border-radius: 999px;
}
html[data-ra-layout="phone"] [data-composer-card] [class*="_primary"]::after {
  content: "";
  position: absolute;
  inset: -6px -12px -6px 0;
  border-radius: 999px;
}
/* Native pickers and menus may extend to the fixed session controls; hide
   those controls while any native overlay is open so they never paint across it. */
html[data-ra-layout="phone"][data-ra-overlay-open] [data-slot="conversation.header"] header[class*="_header"] [class*="_titleRow"] {
  visibility: hidden !important;
  pointer-events: none !important;
}
/* QoL's previous/next-message buttons sit in their own white capsule over the
   transcript on compact and medium phones. Hide that capsule as well as the
   buttons; removing only the buttons leaves the empty pill covering text. */
html[data-ra-layout="phone"]:not([data-ra-tier="wide"]) .dsh-qol-jump-anchor {
  display: none !important;
}

/* 手机上消息的常驻操作栏太占空间。按住消息打开同一组操作，时间改为向左滑时短暂露出；
   桌面布局不命中这些规则，操作栏仍留在消息右侧。 */
html[data-ra-layout="phone"] [data-ra-msg] {
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}
html[data-ra-layout="phone"] [data-ra-msg] :is(a, button, input, textarea, select, summary, label, pre, code, img, video, canvas, [contenteditable="true"], [role="button"], [role="link"]) {
  -webkit-touch-callout: default;
  -webkit-user-select: text;
  user-select: text;
}
html[data-ra-layout="phone"] [data-ra-msg][tabindex="0"]:focus-visible {
  outline: 2px solid var(--dsw-alias-border-focus, #4f8cff);
  outline-offset: -2px;
  border-radius: 8px;
}
html[data-ra-layout="phone"] [data-ra-msg-actions] {
  display: none !important;
}
html[data-ra-layout="phone"] #dsh-ra-msg-menu {
  position: fixed; inset: 0; z-index: 95; display: none;
  background: rgba(0, 0, 0, 0.32);
}
html[data-ra-layout="phone"] #dsh-ra-msg-menu[data-open] { display: block; }
html[data-ra-layout="phone"] #dsh-ra-msg-menu .dsh-ra-msg-menu-sheet {
  position: absolute; left: 12px; right: 12px; bottom: max(14px, env(safe-area-inset-bottom, 0px));
  max-height: 70vh; overflow-y: auto; padding: 6px; border-radius: 16px;
  background: var(--dsw-alias-bg-layer-2, #2c2c2e);
  color: var(--dsw-alias-label-primary, #f9fafb);
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.28);
}
html[data-ra-layout="phone"] #dsh-ra-msg-menu .dsh-ra-msg-menu-item {
  display: flex; align-items: center; gap: 12px; width: 100%; min-height: 46px;
  padding: 0 12px; border: 0; border-radius: 10px; background: transparent;
  color: inherit; font: inherit; font-size: 14px; text-align: left;
  -webkit-tap-highlight-color: transparent;
}
html[data-ra-layout="phone"] #dsh-ra-msg-menu .dsh-ra-msg-menu-item:active {
  background: rgba(127, 127, 127, 0.2);
}
html[data-ra-layout="phone"] #dsh-ra-msg-menu .dsh-ra-msg-menu-icon {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
  width: 18px; height: 18px;
}
html[data-ra-layout="phone"] #dsh-ra-msg-time {
  position: fixed; right: 10px; z-index: 96; display: none;
  padding: 4px 8px; border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, #2c2c2e);
  color: var(--dsw-alias-label-secondary, #8b949e);
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  font-size: 11px; line-height: 16px; white-space: nowrap; pointer-events: none;
}
html[data-ra-layout="phone"] #dsh-ra-msg-time[data-open] { display: block; }

/* 2. 默认权限入口
   手机档没有官方的会话权限选择器，所以这里留一个盾牌图标按钮，塞进输入区左侧工具行。
   它不能是输入框下方的一行文字：那会把输入区整体顶高，底部留出一条空带。 */
html[data-ra-layout="phone"] [data-ra-permission] {
  display: inline-grid !important;
  place-items: center !important;
  width: 30px !important;
  height: 30px !important;
  padding: 0 !important;
  margin: 0 2px !important;
  border-radius: 999px !important;
  border-color: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35)) !important;
  opacity: 0.85 !important;
}

/* 2a. 会话权限：官方 picker 在会话里本来就有；窄屏的容器查询只藏标签，不该整颗消失。
   这里把它钉成图标按钮，留在左侧工具行，和加号同一行。 */
html[data-ra-layout="phone"] [class*="_modes"] { flex: 0 0 auto !important; }
html[data-ra-layout="phone"] [data-slot="conversation.input.permission"] > span {
  display: inline-flex !important;
  flex: 0 0 auto !important;
}
html[data-ra-layout="phone"] [data-slot="conversation.input.permission"] .dlU_AG_trigger {
  display: inline-flex !important;
  max-width: 40px !important;
  padding: 0 6px !important;
}
html[data-ra-layout="phone"] [data-slot="conversation.input.permission"] .dlU_AG_triggerLabel {
  display: none !important;
}
/* QoL 的 composer-permission（默认开）会把「访问模式」触发器整颗藏掉：
   它的规则是 html[data-qol-composer-permission="on"] [data-composer-card]
   button[class$="_trigger"][aria-label^="Access mode"]。这条比上面那条 .dlU_AG_trigger
   更具体，所以之前我们的规则赢不了 —— 真机上的表现就是「会话里没有权限按钮」。
   这里加上 phone 标记与同一组条件，特异性压过它（2026-11-08）。 */
html[data-ra-layout="phone"][data-qol-composer-permission="on"] [data-composer-card] button[class$="_trigger"][aria-label^="Access mode"],
html[data-ra-layout="phone"][data-qol-composer-permission="on"] [data-composer-card] button[class$="_trigger"][aria-label^="访问模式"] {
  display: inline-flex !important;
}

/* 2b. 底部统计（03/R-02）   compact 上四颗胶囊整条隐藏，收进工具行的一枚图标；点开的浮层由 startStatsButton 填。 */
html[data-ra-layout="phone"][data-ra-tier="compact"] [data-composer-dock] { display: none !important; }
html[data-ra-layout="phone"] [data-ra-stats] {
  display: inline-grid !important;
  place-items: center !important;
  width: 30px !important;
  height: 30px !important;
  padding: 0 !important;
  margin: 0 2px 0 4px !important;
  flex: 0 0 auto !important;
  border-radius: 999px !important;
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.35)) !important;
  background: transparent !important;
  color: inherit !important;
  opacity: 0.85 !important;
}
#dsh-ra-stats-pop {
  position: fixed;
  z-index: 90;
  left: 8px;
  right: 8px;
  top: auto;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2, #2c2c2e);
  color: var(--dsw-alias-label-primary, #f9fafb);
  border: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.3));
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
  font-size: 13px;
  line-height: 1.5;
  display: none;
}
#dsh-ra-stats-pop[data-open] { display: block; }
#dsh-ra-stats-pop .dsh-ra-stats-row { padding: 3px 0; }
#dsh-ra-stats-pop .dsh-ra-stats-row + .dsh-ra-stats-row {
  border-top: 1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.18));
}

/* 3. 正文里的宽东西
   表格、代码块、图片在 411dp 上会顶破正文列；这里让它们自己横向滚动 / 缩放。 */
html[data-ra-layout="phone"] [data-ra-center] table {
  display: block !important;
  max-width: 100% !important;
  overflow-x: auto !important;
  -webkit-overflow-scrolling: touch;
}
html[data-ra-layout="phone"] [data-ra-center] pre {
  max-width: 100% !important;
  overflow-x: auto !important;
  /* 代码块横向滚动，而不是把 120 字符的一行折成三行（06 号票） */
  white-space: pre !important;
}
html[data-ra-layout="phone"] [data-ra-center] pre code {
  white-space: pre !important;
}
html[data-ra-layout="phone"] [data-ra-center] :where(img, video, svg) {
  max-width: 100% !important;
  height: auto !important;
}
html[data-ra-layout="phone"] [data-ra-center] :where(p, li, h1, h2, h3, h4, h5, h6, td, th) {
  overflow-wrap: break-word !important;
}

/* 状态行：长句子用省略号收尾，不要在半句处硬切（06/R-16）。
   DSH 把「Completed in 1s / Analyzing …」放在这枚按钮里；外层 flow item 也必须能收窄，
   否则按钮会按内容撑宽，省略号根本没有机会出现。 */
html[data-ra-layout="phone"] [data-chat-flow-kind="turn-process"] {
  max-width: 100% !important;
  min-width: 0 !important;
}
html[data-ra-layout="phone"] [class*="_4AI11G_root"] {
  max-width: 100% !important;
  min-width: 0 !important;
  overflow: hidden !important;
}
html[data-ra-layout="phone"] [class*="_4AI11G_label"] {
  display: block !important;
  max-width: 100% !important;
  overflow: hidden !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}
`;

    /**
     * Remote-only composer chrome shared by phone and desktop remote layouts.
     * One Messenger-style row keeps + inline at the far left, the message text
     * beside it, and compact permission/model glyphs beside send at the right.
     */
    const REMOTE_CSS = `
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] {
  display: grid !important;
  grid-template-columns: auto minmax(0, 1fr) auto auto !important;
  align-items: center !important;
  column-gap: 0 !important;
  row-gap: 0 !important;
  min-height: 56px !important;
  padding: 8px !important;
  border-radius: 28px !important;
}
html[data-ra-layout] [data-composer-card] > [data-composer-overlay="true"] {
  grid-column: 1 / -1 !important;
  grid-row: 1 !important;
  height: 0 !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] > [class*="_row"] {
  display: contents !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-input-scroll] {
  grid-column: 2 !important;
  grid-row: 1 !important;
  width: auto !important;
  min-width: 0 !important;
  max-width: none !important;
  align-self: center !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-composer-input] {
  padding: 6px 4px !important;
  min-height: 0 !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-composer-placeholder] {
  top: 6px !important;
  left: 4px !important;
  right: 4px !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_tools"] {
  display: contents !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_add"] {
  grid-column: 1 !important;
  grid-row: 1 !important;
  align-self: center !important;
  width: 32px !important;
  height: 32px !important;
  background: transparent !important;
  color: var(--dsw-alias-state-business-primary, #4176e6) !important;
  flex: 0 0 auto !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_modes"] {
  grid-column: 3 !important;
  grid-row: 1 !important;
  align-self: center !important;
  display: flex !important;
  align-items: center !important;
  gap: 0 !important;
  flex: 0 0 auto !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.permission"] button,
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.model"] button {
  width: 40px !important;
  min-width: 40px !important;
  height: 40px !important;
  padding: 0 !important;
  gap: 0 !important;
  justify-content: center !important;
  align-items: center !important;
  border-radius: 999px !important;
  background: transparent !important;
  color: var(--dsw-alias-state-business-primary, #4176e6) !important;
  flex: 0 0 auto !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.permission"] button:hover,
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.model"] button:hover,
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_add"]:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.06)) !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.permission"] button :is([class*="_triggerLabel"], [class*="_chevron"]),
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.model"] button :is([class*="_triggerLabel"], [class*="_triggerEffort"], [class*="_chevron"]) {
  display: none !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.permission"] button [class*="_triggerIcon"],
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [data-slot="conversation.input.model"] button [class*="_triggerIcon"] {
  display: flex !important;
  width: 16px !important;
  height: 16px !important;
  margin: 0 !important;
  color: inherit !important;
  opacity: 1 !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_trailing"] {
  grid-column: 4 !important;
  grid-row: 1 !important;
  align-self: center !important;
  display: flex !important;
  align-items: center !important;
  justify-content: flex-end !important;
  flex: 0 0 auto !important;
  min-width: 0 !important;
  gap: 0 !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_trailing"] [class*="_standardControls"] {
  width: auto !important;
  flex: 0 0 auto !important;
  align-items: center !important;
  gap: 0 !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_trailing"] [class*="_activity"] {
  align-items: center !important;
  gap: 0 !important;
}
html[data-ra-layout] [data-slot="conversation.composer.bar"] [data-composer-card] [class*="_primary"] {
  margin-left: 4px !important;
  flex: 0 0 auto !important;
}
/* Permission and model are setup choices for the next message. Once a draft
   starts, hide both so the input keeps the width; clearing the draft restores
   them. `+` still exposes the same native entries. */
html[data-ra-layout] [data-composer-card][data-ra-has-draft] [data-slot="conversation.input.permission"],
html[data-ra-layout] [data-composer-card][data-ra-has-draft] [data-slot="conversation.input.model"] {
  display: none !important;
}
html[data-ra-layout] [data-composer-placeholder][data-ra-placeholder-short] {
  overflow: hidden !important;
  white-space: nowrap !important;
  -webkit-text-fill-color: transparent !important;
}
html[data-ra-layout] [data-composer-placeholder][data-ra-placeholder-short]::before {
  content: attr(data-ra-short-placeholder);
  white-space: nowrap !important;
  -webkit-text-fill-color: currentColor !important;
}
`;

    /** 布局变化（手机 ↔ 电脑、横屏 ↔ 竖屏）的订阅者，设置页组件靠它跟着重渲染 */
    const layoutListeners = new Set();
    const subscribeLayout = (fn) => {
      layoutListeners.add(fn);
      return () => layoutListeners.delete(fn);
    };
    const emitLayout = () => {
      for (const fn of [...layoutListeners]) {
        try { fn(); } catch { /* 订阅方自己的问题，不牵连布局 */ }
      }
    };

    /** 当前页面的「生效布局」——设置页组件用它决定表单是两列还是一列 */
    const phoneLayoutNow = () =>
      typeof document !== 'undefined' && document.documentElement.getAttribute('data-ra-layout') === 'phone';

    /**
     * 启动布局控制器。返回清理函数；**回环页面直接返回空清理**（这就是「只动远程」的开关）。
     */
    function startLayoutController(ctx, store) {
      const noop = () => {};
      if (typeof document === 'undefined') return noop; // 测试桩子 / 无 DOM
      let remote = false;
      try { remote = ctx?.remote?.$host?.isLoopback === false; } catch { remote = false; }
      if (!remote) return noop; // 本机页面：整段不启用

      let mode = 'auto';
      let applied = null;
      let stopped = false;
      let raScheduled = false;
      /** 「手机端回车=换行」的开头（配置里读；默认开） */
      let enterNewline = true;
      let topbar = null;
      let topbarFolder = null;
      let topbarSep = null;
      let topbarChat = null;

      const matches = (query) => {
        try {
          return typeof window.matchMedia === 'function' ? window.matchMedia(query).matches === true : false;
        } catch {
          return false;
        }
      };

      /** auto 的判据：够窄 或 有触摸指针（后者能兜住「宽屏但确实是手机/平板」） */
      function effectiveOf(nextMode) {
        // 'phone-strong' 是旧值（手机档曾分保守/增强两档），继续按手机档处理
        if (nextMode === 'phone' || nextMode === 'phone-strong') return 'phone';
        if (nextMode === 'desktop') return 'desktop';
        return matches(`(max-width: ${LAYOUT_PHONE_WIDTH}px)`) || matches('(pointer: coarse)')
          ? 'phone'
          : 'desktop';
      }

      /**
       * 手机档内部的宽度档位：compact（≤480）/ medium（481–720）/ wide（>720）。
       *
       * 目前用来决定「浮动箭头该不该藏」——宽屏触摸设备（平板横屏）还留得下它们。
       * 为什么不用 @media：phoneCss() 按 `}` 切块做保守/增强拆分，媒体查询的嵌套花括号
       * 会被切断；档位写成 html 属性后，选择器仍然是一层平铺的规则。
       */
      function syncTier() {
        const width = window.innerWidth || 0;
        const tier = width <= 480 ? 'compact' : width <= 720 ? 'medium' : 'wide';
        const root = document.documentElement;
        if (root.getAttribute('data-ra-tier') !== tier) root.setAttribute('data-ra-tier', tier);
      }

      /**
       * 手机布局的 CSS 分两块：带 strong 标记的「增强」块，和其余「保守」块。
       *
       * 增强块干的都是**直接改 DSH 网格/层叠**的事（钉列号、把侧栏改成定浮层抽屉、把整屏浮层抬到正文之上）。
       * 真机上出现过「DOM 与计算样式全对、画面却不更新，拖一下宽度才显示」——视图/合成层面的问题，
       * 而关掉这些增强块页面就正常呈现。所以默认只注入保守块，增强由配置或 URL 显式开启。
       */
      /** 把某块里「包含关键字的那条声明」删掉（声明级二分用，不动选择器与其余声明） */
      function cutDeclarations(block, cuts) {
        const brace = block.indexOf('{');
        if (brace < 0) return block;
        const head = block.slice(0, brace + 1);
        const body = block
          .slice(brace + 1)
          .split(';')
          .filter((piece) => piece.trim().length > 0 && !cuts.some((word) => word && piece.includes(word)))
          .join(';');
        return body.trim().length > 0 ? head + body : head;
      }

      function phoneCss(strong, skip, cut) {
        const skips = skip || [];
        const cuts = cut || [];
        if (strong && skips.length === 0 && cuts.length === 0) return PHONE_CSS.replace(/\/\*strong\*\//g, '');
        return PHONE_CSS.split('}')
          .map((block) => block.trim())
          .filter((block) => {
            if (block.length === 0) return false;
            if (!strong && block.includes('/*strong*/')) return false;
            return !skips.some((word) => word && block.includes(word));
          })
          .map((block) => (cuts.length === 0 ? block : cutDeclarations(block, cuts)))
          .map((block) => block + '}')
          .join('\n');
      }

      /** 排障开关：URL 上带 ra=off|safe|strong 可临时覆盖远程UI布局（不改宿主配置，刷新即失效） */
      function raOverride() {
        try {
          return new URLSearchParams(window.location.search).get('ra') || '';
        } catch {
          return '';
        }
      }

      /** 排障用：从 URL 取一个逗号分隔的关键字列表 */
      function raWords(name) {
        try {
          return (new URLSearchParams(window.location.search).get(name) || '')
            .split(',')
            .map((word) => word.trim())
            .filter(Boolean);
        } catch {
          return [];
        }
      }

      /** ?skip=z-index,grid-template 丢掉整个规则块；?cut=box-shadow,inset 只删块内那几条声明 */
      function raSkip() {
        return raWords('skip');
      }
      function raCut() {
        return raWords('cut');
      }

      function injectStyle(strong, skip, cut) {
        let tag = document.querySelector(`style[data-ra-layout-css="${LAYOUT_STYLE_ID}"]`);
        if (!tag) {
          tag = document.createElement('style');
          tag.dataset.raLayoutCss = LAYOUT_STYLE_ID;
          document.head.appendChild(tag);
        }
        tag.textContent = `${REMOTE_CSS}\n${phoneCss(strong, skip, cut)}`;
        // 记下当前这份基准内容：弹窗开合后的「重绘兜底」会在这份基准后面追加一个变化的注释，
        // 不记的话它会把上一次的旧样式写回去。
        tag.dataset.raBase = tag.textContent;
      }

      /** 从某个槽位元素往上找到「frame 的直接子元素」（也就是那一列），与类名无关 */
      function columnOf(frame, slot) {
        const slotEl = document.querySelector(`[data-slot="${slot}"]`);
        if (!slotEl) return null;
        let node = slotEl;
        while (node && node.parentElement !== frame) node = node.parentElement;
        return node && node.parentElement === frame ? node : null;
      }

      /**
       * 设置面板的分区标记。这里刻意用「结构」而不是类名：
       * 面板 = 同时含 <nav> 与内容区的那一层，内容区 = 从「关闭」按钮往上、父节点里能看见那个 nav 的一层。
       */
      function tagSettings() {
        // 先清掉上一次的标记。**这一步是必须的**：设置页关掉后标记会残留，而残留的标记会把
        // 「设置页左侧导航 / 内容区」的样式继续作用在那两个元素上（真机上表现为左侧栏消失、中间内容看不见）。
        for (const el of document.querySelectorAll(
          '[data-ra-settings-panel],[data-ra-settings-nav],[data-ra-settings-content]',
        )) {
          el.removeAttribute('data-ra-settings-panel');
          el.removeAttribute('data-ra-settings-nav');
          el.removeAttribute('data-ra-settings-content');
        }
        const closeBtn = document.querySelector('[data-slot="settings.close"]');
        if (!closeBtn) return;
        // 只允许在设置覆盖层内部往上找。**绝不能爬出去**：frame 的直接子元素里就有左侧栏，
        // 而它本身是个 <nav> —— 一旦爬到 frame，就会把「左侧栏」认成设置页导航、把 overlay 层认成内容区，
        // 于是整页被设置样式接管（左侧栏消失、正文空白）。
        // 只允许「在设置面板内部」往上找。**绝不能爬到应用主框架那一层**：frame 的直接子元素里就有左侧栏，
        // 而它本身是个 <nav> —— 一旦命中，就会把「左侧栏」认成设置页导航、把 overlay 层认成内容区，
        // 于是整页被设置样式接管（真机现象：左侧栏消失、正文空白）。
        //
        // 注意：不能用「必须位于 [data-slot="shell.overlay"] 内」来收窄 —— 实测设置面板并不在那个槽位里
        // （它在自己的 wCInkW_panel 里），那样写会让这个函数**永远提前返回**，手机上设置页就一直是电脑版式。
        const frame = document.querySelector('[data-ra-frame]');
        let content = closeBtn;
        while (content && content.parentElement) {
          const parent = content.parentElement;
          if (frame && parent === frame) return;
          if (parent === document.body || parent === document.documentElement) return;
          const nav = [...parent.children].find((child) => child.tagName === 'NAV');
          if (nav) {
            parent.setAttribute('data-ra-settings-panel', '');
            content.setAttribute('data-ra-settings-content', '');
            nav.setAttribute('data-ra-settings-nav', '');
            return;
            return;
          }
          content = parent;
        }
      }

      /**
       * 这个元素「真的能点」吗：可见、有尺寸、且落在视口里。
       *
       * 为什么要专门判一次：DSH 的 DOM 里长期留着**隐藏的同名副本**（dock 把不活跃的 tab
       * 用 `[hidden]` + `transform: translateX(504px)` 停在屏幕右边）。直接 `querySelector`
       * 拿到的往往是那一份 —— 点了按钮却什么也没发生，日志里也看不出异常。
       * 我调这一项时就先被它骗过一次：右栏明明在屏幕上，我却一直在点屏外那份。
       */
      function isClickable(el) {
        if (!el || el.disabled) return false;
        if (el.closest('[hidden], [aria-hidden="true"]')) return false;
        const box = el.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) return false;
        const vw = window.innerWidth || 0;
        const vh = window.innerHeight || 0;
        return box.right > 0 && box.left < vw && box.bottom > 0 && box.top < vh;
      }

      /**
       * 按 aria-label 精确点一个**可见的**按钮，返回是否点到。
       *
       * 这是整个手机布局与 DSH 交互的**唯一**方式：手势也好、遮罩也好，都只是替用户去点它自己
       * 那个按钮，而不是我们去改它的 store / 布局状态。好处是行为永远与「用户自己点」一致，
       * 也不会因为猜错内部状态而让界面进入自相矛盾的形态。
       */
      function clickLabel(label) {
        const candidates = [...document.querySelectorAll('button')].filter(
          (b) => (b.getAttribute('aria-label') ?? '') === label,
        );
        const btn = candidates.find(isClickable);
        if (!btn) return false;
        btn.click();
        return true;
      }

      /** 屏幕上那个正在显示的右栏面板（排除 dock 留在 DOM 里的隐藏副本） */
      const visibleRightPanel = () =>
        [...document.querySelectorAll('[data-sidebar-right-panel]')].find(isClickable) ?? null;

      /** 右侧栏是不是正以可见形态开着（手机上它是「无轨道 + 全屏浮层」） */
      const rightPanelOpen = () => visibleRightPanel() !== null;

      /** 抽屉遮罩：点它等于点「收起侧边栏」，行为与用户自己收起完全一致（不自己改状态） */
      function ensureScrim() {
        let scrim = document.getElementById(SCRIM_ID);
        if (scrim) return scrim;
        scrim = document.createElement('div');
        scrim.id = SCRIM_ID;
        scrim.addEventListener('click', () => { clickLabel('Collapse sidebar'); });
        document.body.appendChild(scrim);
        return scrim;
      }

      /**
       * 手机上没意义的右栏控件：「分栏」在 390px 上分不出两栏，「退出全屏」更是不可能
       * （宽度决定它必须全屏，点了也只会留一个空轨道）。按 aria-label 精确隐藏，
       * 不碰别的按钮 —— 尤其是「收起右侧边栏」，那是手机上唯一该留的出口。
       */
      const PHONE_HIDDEN_LABELS = ['Split', 'Exit fullscreen', 'Split', 'Exit fullscreen'];
      function hideUselessRightControls() {
        const panel = document.querySelector('[data-sidebar-right-panel]');
        if (!panel) return;
        for (const btn of panel.querySelectorAll('button')) {
          const label = (btn.getAttribute('aria-label') ?? '').trim();
          if (PHONE_HIDDEN_LABELS.includes(label)) btn.setAttribute('data-ra-phone-hidden', '');
        }
      }

      /**
       * 会话顶栏里只对电脑有意义的按钮。
       *
       * 「展开底部面板」是电脑的分屏 dock：手机上它没有轨道，点了只会开一个盖住正文的浮层，
       * 而同一行的右栏按钮已经占着位置 —— 两个方块图标并排，411dp 上看着像重复控件。
       * 只藏「展开」这一侧：万一面板是别的路径打开的，「收起」还在，不会把人困住。
       */
      const PHONE_HIDDEN_ANY_LABELS = ['Expand bottom panel'];
      /**
       * 「跳到顶部 / 跳到底部」这对浮动箭头在手机上和正文抢位置：它固定贴在右边缘，
       * 追问卡片、正文最后一行都会被它压住。触摸屏本身就能滚，藏掉这两个更划算。
       * 先按 aria-label 认（英文与中文宿主都用同一套标签），认不出就什么也不做。
       */
      const PHONE_HIDDEN_LABEL_PATTERNS = [
        /^scroll to (top|bottom)$/i,
        /^scroll (up|down)$/i,
        /^回到顶部$/,
        /^回到底部$/,
        /^(上一条|下一条)用户消息$/,
        /^(previous|next) user message$/i,
      ];
      const isNarrowPhone = () => document.documentElement.getAttribute('data-ra-tier') !== 'wide';
      /** 这一轮由本函数藏起来的按钮：标签变了（展开 ↔ 收起）要能把标记收回去 */
      const desktopOnlyMarks = new WeakSet();
      function hideDesktopOnlyControls() {
        const narrow = isNarrowPhone();
        for (const btn of document.querySelectorAll('button[aria-label], [role="button"][aria-label]')) {
          const label = (btn.getAttribute('aria-label') ?? '').trim();
          const want = PHONE_HIDDEN_ANY_LABELS.includes(label)
            || (narrow && PHONE_HIDDEN_LABEL_PATTERNS.some((pattern) => pattern.test(label)));
          if (want) {
            if (!btn.hasAttribute('data-ra-phone-hidden')) btn.setAttribute('data-ra-phone-hidden', '');
            desktopOnlyMarks.add(btn);
          } else if (desktopOnlyMarks.has(btn)) {
            btn.removeAttribute('data-ra-phone-hidden');
            desktopOnlyMarks.delete(btn);
          }
        }
      }

      // 两个浮层的「谁后开」时间戳：手机上它俩都是覆盖整屏的，同时开着只会互相盖。
      // 后开的那个留下，先开的那个替用户收掉（收的方式仍然是点它自己的收起按钮）。
      let drawerOpenedAt = 0;
      let rightOpenedAt = 0;
      let mutualBusy = false;

      /** 手机上两个浮层互斥：谁后开谁留下 */
      function enforceOverlayExclusive(drawer) {
        if (mutualBusy) return;
        const rightOpen = rightPanelOpen();
        if (!drawer || !rightOpen) return;
        const closeDrawer = drawerOpenedAt < rightOpenedAt;
        mutualBusy = true;
        const ok = closeDrawer ? clickLabel('Collapse sidebar') : clickLabel('Collapse right sidebar');
        if (ok) {
          const what = closeDrawer ? 'Left drawer' : 'Right panel';
          try { console.info(`[remote-access] Only one overlay on the phone: closing the ${what} opened first`); } catch { /* 忽略 */ }
        }
        window.setTimeout(() => { mutualBusy = false; }, 300);
      }

      /**
       * 主动踢一次重绘。
       *
       * 真机上出现过：手机布局生效后 DOM 与计算样式全对，画面却停在旧帧，
       * **手动拖一下宽度才显示**。这是引擎侧的失效/合成没跟上，CSS 层保证不了；
       * 所以布局应用后主动做一次「改样式 → 强制同步重排 → 还原」，逼合成器重新栅格化。
       *
       * 用 opacity 而不是自定义属性：自定义属性变化不一定触发绘制，opacity 一定会。
       * 值取 0.999 而不是 1，且下一帧就还原，肉眼不可见。
       */
      function nudgeRepaint() {
        try {
          const html = document.documentElement;
          window.requestAnimationFrame(() => {
            html.style.opacity = '0.999';
            void html.offsetHeight; // 读布局属性 → 强制同步重排，把新样式推进渲染管线
            window.requestAnimationFrame(() => { html.style.removeProperty('opacity'); });
          });
        } catch { /* 忽略：这只是兜底，失败也不该影响布局 */ }
      }

      /** 把「画成什么样」这件事交给 CSS：这里只负责打标记与开关 data-ra-drawer */
      function syncDom() {
        if (stopped) return;
        const phone = document.documentElement.getAttribute('data-ra-layout') === 'phone';
        syncTopbar();
        syncHeroBadge();
        if (!phone) {
          document.documentElement.removeAttribute('data-ra-drawer');
          // 退出手机布局时把借来的玻璃属性还回去，别把本机的原生侧栏观感改了
          try { /* 不再碰这个属性，见下方说明 */ } catch { /* 忽略 */ }
          const scrimOff = document.getElementById(SCRIM_ID);
          if (scrimOff) scrimOff.removeAttribute('data-open');
          clearMessageMarkers();
          document.documentElement.removeAttribute('data-ra-dock-controls');
          document.documentElement.removeAttribute('data-ra-dock-tight');
          document.documentElement.removeAttribute('data-ra-overlay-open');
          document.documentElement.style.removeProperty('--ra-controls-top');
          document.documentElement.style.removeProperty('--ra-controls-right');
          document.documentElement.style.removeProperty('--ra-controls-width');
          syncRemoteChrome();
          return;
        }
        // 「左侧栏覆盖」是壁纸引擎自己的开关：它做的就是给 body 挂这个属性，让原生侧栏跟着玻璃配方走
        // （不那么透出壁纸）。手机端直接借用它 —— 只打在**远程页面**上，所以本机观感不受影响；
        // 没装壁纸插件时这行什么也不做，上面 CSS 里那份实底兜底仍然生效。
        // 手机上把壁纸引擎的「侧栏液态玻璃」总开关**摘掉**（只摘属性、不动任何元素样式）。
        // 那个开关的语义是「开了才透明」（插件 settings-schema 原话：关闭后侧栏恢复原生外观，不透明/不模糊），
        // 而展开后的工作区抽屉在手机上整块盖在正文上，透明会让两层文字糊在一起。
        // 为什么不用 background 兜底：给 [data-ra-sidebar] 加 !important 实底正是「左侧栏整条不绘制」的原因（已删）。
        // 本机不受影响 —— 这段只在远程页面跑；插件若在别处又设回来，syncDom 下一次会再摘掉。
        try { document.body.removeAttribute('data-we-sidebar-glass'); } catch { /* 忽略 */ }
        const frame = document.querySelector('[data-slot="root"] > *');
        if (!frame) return;
        frame.setAttribute('data-ra-frame', '');
        for (const [slot, attr] of [
          ['sidebar', 'sidebar'],
          ['main', 'center'],
          ['rightbar', 'right'],
          ['shell.overlay', 'overlay'],
        ]) {
          const column = columnOf(frame, slot);
          if (column) column.setAttribute(`data-ra-${attr}`, '');
        }
        // 这两项一度被我停用（当时误判它们是「整页不绘制」的元凶）。真正的原因是那条 background 实底（已删除），
        // 而且 tagSettings() 已经收紧（先清旧标记 + 只允许在 shell.overlay 内查找、不许爬进 frame），
        // 所以恢复：设置页在手机上是上下两段可滚动；右栏那两个没意义的控件（分栏 / 退出全屏）在手机上藏掉。
        tagSettings();
        hideUselessRightControls();
        hideDesktopOnlyControls();
        tagMessageActions();
        observeComposerSize();
        syncDockControls();
        syncOverlayChrome();
        syncRemoteChrome();
        // 侧栏展开（没有 data-sidebar-collapsed）→ 抽屉模式：正文占满宽度，侧栏浮在上面
        const drawer = !frame.hasAttribute('data-sidebar-collapsed');
        const drawerChanged = drawer !== wasDrawer;
        if (drawerChanged) {
          wasDrawer = drawer;
          drawerOpenedAt = drawer ? Date.now() : 0;
        }
        const rightOpen = rightPanelOpen();
        const rightChanged = rightOpen !== wasRightOpen;
        if (rightChanged) {
          wasRightOpen = rightOpen;
          rightOpenedAt = rightOpen ? Date.now() : 0;
        }
        if (drawer) document.documentElement.setAttribute('data-ra-drawer', '');
        else document.documentElement.removeAttribute('data-ra-drawer');
        const scrim = ensureScrim();
        if (drawer) scrim.setAttribute('data-open', '');
        else scrim.removeAttribute('data-open');
        // 互斥只在增强模式有意义：那时侧栏是「脱离网格的定浮层」，会和右栏抢同一块屏；
        // 保守模式下侧栏老老实实占着自己那一列，不该去替用户点关任何面板。
        if (document.documentElement.hasAttribute('data-ra-strong')) enforceOverlayExclusive(drawer);
        // 抽屉/右栏状态变化时也踢一次：这两个整屏浮层的出现/消失最容易留下旧帧
        if (drawerChanged || rightChanged) nudgeRepaint();
      }
      let wasDrawer = false;
      let wasRightOpen = false;

      // ---------------------------------------------------------------- message actions on phone
      //
      // Phone layout hides the persistent post-message action row. Holding a
      // message re-opens its native actions in a sheet; swiping left reveals
      // the timestamp that normally lives in that row, then hides it again.
      const MSG_MENU_ID = 'dsh-ra-msg-menu';
      const MSG_TIME_ID = 'dsh-ra-msg-time';
      let messageMenu = null;
      let messageTimeBadge = null;
      let messagePointer = null;
      let messageTimeHideTimer = null;
      let messageMenuGuardUntil = 0;
      let messageMenuReturnFocus = null;

      function messageMenuOpen() {
        return Boolean(messageMenu && messageMenu.hasAttribute('data-open'));
      }

      /** Native message-action kind, independent of the DSH UI language. */
      function actionKind(button) {
        if (!button || button.tagName !== 'BUTTON') return '';
        const icons = [
          ...button.querySelectorAll('svg[data-icon]'),
          ...button.querySelectorAll('use'),
        ].map((node) => {
          if (node.tagName === 'svg') return node.getAttribute('data-icon') || '';
          return node.getAttribute('href') || node.getAttribute('xlink:href') || '';
        }).join(' ').toLowerCase();
        if (/dislike|thumb[-_]?down|thumbs[-_]?down/.test(icons)) return 'bad';
        if (/like|thumb[-_]?up|thumbs[-_]?up/.test(icons)) return 'good';
        if (/branch|fork/.test(icons)) return 'branch';
        if (/copy/.test(icons)) return 'copy';
        const label = `${button.getAttribute('aria-label') || ''} ${button.getAttribute('title') || ''} ${(button.innerText || '').trim()}`.toLowerCase();
        if (/bad response|dislike|thumb.*down|有问题的回答|差评|踩/.test(label)) return 'bad';
        if (/good response|remove rating|remove feedback|\blike\b|thumb.*up|好的回答|好评|赞|取消评价/.test(label)) return 'good';
        if (/branch|fork|分支/.test(label)) return 'branch';
        if (/copy|复制|拷贝/.test(label)) return 'copy';
        return '';
      }

      function hasFeedbackAction(row) {
        if (!row) return false;
        for (const button of row.querySelectorAll('button')) {
          const kind = actionKind(button);
          if (kind === 'good' || kind === 'bad') return true;
        }
        return false;
      }

      function actionLabel(button, kind) {
        const explicit = (button.getAttribute('aria-label') || button.getAttribute('title') || '').trim();
        if (explicit) return explicit;
        const text = (button.innerText || '').trim();
        if (text) return text;
        const zh = /^zh/i.test((document.documentElement.lang || '').trim());
        const labels = zh
          ? { copy: '复制', good: '好的回答', bad: '有问题的回答', branch: '在新对话中分支' }
          : { copy: 'Copy', good: 'Good response', bad: 'Bad response', branch: 'Branch to new chat' };
        return labels[kind] || '';
      }

      function closeMessageMenu() {
        const wasOpen = messageMenuOpen();
        if (messageMenu) messageMenu.removeAttribute('data-open');
        const returnTo = messageMenuReturnFocus;
        messageMenuReturnFocus = null;
        if (wasOpen && returnTo && returnTo.isConnected && typeof returnTo.focus === 'function') {
          try { returnTo.focus({ preventScroll: true }); } catch { /* 忽略 */ }
        }
      }

      function clearMessageMarkers() {
        try { closeMessageMenu(); } catch { /* 忽略 */ }
        try { cancelMessagePointer(); } catch { /* 忽略 */ }
        if (messageTimeHideTimer !== null) {
          try { window.clearTimeout(messageTimeHideTimer); } catch { /* 忽略 */ }
          messageTimeHideTimer = null;
        }
        try { messageMenu?.remove(); } catch { /* 忽略 */ }
        try { messageTimeBadge?.remove(); } catch { /* 忽略 */ }
        messageMenu = null;
        messageTimeBadge = null;
        try {
          for (const el of document.querySelectorAll('[data-ra-tabindex]')) {
            el.removeAttribute('tabindex');
            el.removeAttribute('data-ra-tabindex');
          }
          for (const el of document.querySelectorAll('[data-ra-msg-actions]')) el.removeAttribute('data-ra-msg-actions');
          for (const el of document.querySelectorAll('[data-ra-msg-time]')) el.removeAttribute('data-ra-msg-time');
          for (const el of document.querySelectorAll('[data-ra-msg]')) el.removeAttribute('data-ra-msg');
        } catch { /* 忽略 */ }
      }

      // Phone: the session controls live beside the task-progress dock above
      // the composer. When no dock is visible they keep a slim row above the
      // composer instead of returning under the tabs. Positions are viewport
      // coordinates because the controls are fixed while the composer is sticky.
      function syncDockControls() {
        try {
          const root = document.documentElement;
          const hasTabbar = Boolean(document.querySelector('.astb-controls'));
          const row = document.querySelector('[data-slot="conversation.header"] header[class*="_header"] [class*="_titleRow"]');
          const stack = document.querySelector('[class*="_composerStack"]');
          const hero = Boolean(stack && /(^|\s)\S*_composerHero(\s|$)/.test(String(stack.className)));
          if (row && !hero) {
            let parts = 0;
            let visible = 0;
            for (const child of row.children) {
              const r = child.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) { parts += r.width; visible += 1; }
            }
            const rowStyle = getComputedStyle(row);
            const gap = parseFloat(rowStyle.columnGap) || parseFloat(rowStyle.gap) || 0;
            const width = Math.ceil(parts + gap * Math.max(0, visible - 1)) + 1;
            if (width > 20) root.style.setProperty('--ra-controls-width', `${width}px`);
          }
          let mode = '';
          if (hasTabbar && row && !hero) {
            const dock = document.querySelector('.timeline-dock');
            const dr = dock?.getBoundingClientRect();
            if (dr && dr.width > 16 && dr.height > 16) mode = 'dock';
            else if (stack) {
              const sr = stack.getBoundingClientRect();
              if (sr.width > 16 && sr.height > 16) mode = 'stack';
            }
            if (!mode) mode = 'top';
          }
          if (!mode) {
            root.removeAttribute('data-ra-dock-controls');
            root.removeAttribute('data-ra-dock-tight');
            root.style.removeProperty('--ra-controls-top');
            root.style.removeProperty('--ra-controls-right');
            root.style.removeProperty('--ra-controls-width');
            return;
          }
          root.setAttribute('data-ra-dock-controls', mode);
          const vw = window.innerWidth || 0;
          if (mode === 'dock') {
            const r = document.querySelector('.timeline-dock').getBoundingClientRect();
            root.style.setProperty('--ra-controls-top', `${Math.round(r.top + 4)}px`);
            root.style.setProperty('--ra-controls-right', `${Math.max(0, Math.round(vw - r.right))}px`);
            const bar = document.querySelector('.timeline-dock-bar');
            const controlsWidth = parseFloat(getComputedStyle(root).getPropertyValue('--ra-controls-width')) || 142;
            const tight = Boolean(bar && bar.getBoundingClientRect().width - controlsWidth - 6 < 120);
            if (tight) root.setAttribute('data-ra-dock-tight', '');
            else root.removeAttribute('data-ra-dock-tight');
          } else if (mode === 'stack') {
            root.removeAttribute('data-ra-dock-tight');
            const stack = document.querySelector('[class*="_composerStack"]');
            const r = stack.getBoundingClientRect();
            const card = stack.querySelector('[data-composer-card]');
            const cr = card?.getBoundingClientRect();
            const rightEdge = cr && cr.width > 0 ? cr.right : r.right;
            root.style.setProperty('--ra-controls-top', `${Math.round(r.top + 2)}px`);
            root.style.setProperty('--ra-controls-right', `${Math.max(6, Math.round(vw - rightEdge) + 2)}px`);
          } else {
            root.removeAttribute('data-ra-dock-tight');
            root.style.removeProperty('--ra-controls-top');
            root.style.removeProperty('--ra-controls-right');
          }
        } catch { /* 忽略 */ }
      }

      let composerResizeObserver = null;
      let observedComposerStack = null;

      /**
       * The dock itself moves with layout, while the session controls are fixed
       * to its top. Recompute that fixed offset when the composer changes height
       * so the controls stay beside the progress bar as a multiline draft grows
       * or the draft pickers collapse.
       */
      function observeComposerSize() {
        try {
          const stack = document.documentElement.getAttribute('data-ra-layout') === 'phone'
            ? document.querySelector('[class*="_composerStack"]')
            : null;
          if (stack === observedComposerStack) return;
          composerResizeObserver?.disconnect();
          observedComposerStack = stack;
          if (!stack || typeof ResizeObserver !== 'function') return;
          if (!composerResizeObserver) {
            composerResizeObserver = new ResizeObserver(() => {
              if (stopped) return;
              if (document.documentElement.getAttribute('data-ra-layout') === 'phone') {
                syncDockControls();
                syncHeroBadge();
              }
            });
          }
          composerResizeObserver.observe(stack);
        } catch { /* 忽略 */ }
      }

      /** Hide the fixed session-control strip while a native picker/menu overlaps it. */
      function syncOverlayChrome() {
        try {
          const root = document.documentElement;
          let open = false;
          for (const el of document.querySelectorAll('[role="listbox"], [role="dialog"], [role="menu"]')) {
            const r = el.getBoundingClientRect();
            if (r.width <= 8 || r.height <= 8 || r.right <= 0 || r.left >= window.innerWidth || r.bottom <= 0 || r.top >= window.innerHeight) continue;
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') continue;
            open = true;
            break;
          }
          if (open) root.setAttribute('data-ra-overlay-open', '');
          else root.removeAttribute('data-ra-overlay-open');
        } catch { /* 忽略 */ }
      }

      /**
       * Phone top bar: the active workspace and chat names sit beside the
       * sidebar opener for a short breadcrumb. The real right-sidebar button
       * is positioned into the same bar by CSS.
       */
      function syncTopbar() {
        try {
          const root = document.documentElement;
          if (root.getAttribute('data-ra-layout') !== 'phone') {
            root.removeAttribute('data-ra-topbar');
            if (topbar) topbar.remove();
            topbar = null;
            topbarFolder = null;
            topbarSep = null;
            topbarChat = null;
            return;
          }
          const headerSlot = document.querySelector('[data-slot="conversation.header"]');
          if (!headerSlot) {
            root.removeAttribute('data-ra-topbar');
            if (topbar) topbar.setAttribute('hidden', '');
            return;
          }
          const hasTabbar = Boolean(document.querySelector('.astb-controls'));
          const heroHeader = Boolean(headerSlot.querySelector('header[class*="_headerBlank"]'));
          if (!hasTabbar && !heroHeader) {
            root.removeAttribute('data-ra-topbar');
            if (topbar) topbar.setAttribute('hidden', '');
            return;
          }
          if (!root.hasAttribute('data-ra-topbar')) root.setAttribute('data-ra-topbar', '');
          const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
          const selected = document.querySelector('[data-row-key^="session:"][aria-selected="true"]');
          const section = selected?.closest('[class*="_groupSection"]') || null;
          const workspace = section?.querySelector('[data-row-key^="workspace:"]') || null;
          let folder = clean(workspace?.textContent);
          let chat = clean(selected?.querySelector('[class*="_title"]')?.textContent);
          if (!chat) {
            chat = clean(document.querySelector('[data-slot="conversation.header"] [class*="_crumbCurrent"]')?.textContent);
          }
          if (!chat) {
            const pageTitle = clean(document.title);
            if (pageTitle && pageTitle !== 'DeepSeek Harness') {
              chat = clean(pageTitle.replace(/\s*[—–-]\s*DeepSeek Harness\s*$/i, ''));
            }
          }
          if (!folder) {
            folder = clean(document.querySelector('[data-row-key^="workspace:"][aria-expanded="true"]')?.textContent);
          }
          if (!folder) {
            folder = clean(document.querySelector('[data-composer-card] [class*="_workspaceLabel"]')?.textContent);
          }
          const host = headerSlot.closest('[class*="_root"]') || document.body;
          if (!topbar || !topbar.isConnected) {
            topbar = document.createElement('div');
            topbar.id = 'dsh-ra-topbar';
            topbarFolder = document.createElement('span');
            topbarFolder.className = 'dsh-ra-topbar-folder';
            topbarSep = document.createElement('span');
            topbarSep.className = 'dsh-ra-topbar-sep';
            topbarSep.setAttribute('aria-hidden', 'true');
            topbarSep.textContent = '›';
            topbarChat = document.createElement('span');
            topbarChat.className = 'dsh-ra-topbar-chat';
            topbar.append(topbarFolder, topbarSep, topbarChat);
          }
          if (topbar.parentElement !== host) host.appendChild(topbar);
          if (topbarFolder.textContent !== folder) topbarFolder.textContent = folder;
          if (topbarChat.textContent !== chat) topbarChat.textContent = chat;
          const showSeparator = Boolean(folder && chat);
          if (showSeparator === topbarSep.hasAttribute('hidden')) {
            if (showSeparator) topbarSep.removeAttribute('hidden');
            else topbarSep.setAttribute('hidden', '');
          }
          const empty = !folder && !chat;
          if (empty !== topbar.hasAttribute('hidden')) {
            if (empty) topbar.setAttribute('hidden', '');
            else topbar.removeAttribute('hidden');
          }
        } catch { /* 顶栏只是附加信息，失败不影响会话 */ }
      }

      function clearHeroBadge() {
        try {
          const root = document.documentElement;
          root.removeAttribute('data-ra-hero-badge');
          root.style.removeProperty('--ra-hero-badge-left');
          root.style.removeProperty('--ra-hero-badge-top');
        } catch { /* 忽略 */ }
      }

      let heroBadgeHost = null;
      let heroBadgeObserver = null;
      let heroBadgeResizeObserver = null;
      let heroBadgeFrame = 0;

      function scheduleHeroBadgeFrame() {
        if (stopped || heroBadgeFrame) return;
        if (document.documentElement.getAttribute('data-ra-layout') !== 'phone') return;
        heroBadgeFrame = window.requestAnimationFrame(() => {
          heroBadgeFrame = 0;
          if (stopped) return;
          syncHeroBadge();
        });
      }

      function releaseHeroBadgeHost() {
        try { heroBadgeObserver?.disconnect(); } catch { /* 忽略 */ }
        try { heroBadgeResizeObserver?.disconnect(); } catch { /* 忽略 */ }
        heroBadgeObserver = null;
        heroBadgeResizeObserver = null;
        heroBadgeHost = null;
      }

      function attachHeroBadgeHost(host) {
        if (heroBadgeHost === host) return;
        releaseHeroBadgeHost();
        heroBadgeHost = host;
        try {
          heroBadgeObserver = new MutationObserver(() => scheduleHeroBadgeFrame());
          heroBadgeObserver.observe(host, { attributes: true, attributeFilter: ['style', 'class'], childList: true, characterData: true, subtree: true });
        } catch { heroBadgeObserver = null; }
        try {
          heroBadgeResizeObserver = new ResizeObserver(() => scheduleHeroBadgeFrame());
          heroBadgeResizeObserver.observe(host);
        } catch { heroBadgeResizeObserver = null; }
      }

      function onHeroBadgeScroll() {
        if (stopped || document.documentElement.getAttribute('data-ra-layout') !== 'phone') return;
        if (heroBadgeHost?.isConnected) scheduleHeroBadgeFrame();
      }

      /**
       * The worktree plugin positions its hero context pill beside the headline.
       * On phones there is no room there, so it floats to the right above the
       * centered controls. Center that same portaled node above the headline
       * instead; the plugin keeps ownership of its content and hover card.
       * CSS hides the host until data-ra-hero-badge confirms a valid position.
       */
      function syncHeroBadge() {
        try {
          const root = document.documentElement;
          if (root.getAttribute('data-ra-layout') !== 'phone') { clearHeroBadge(); return; }
          const host = document.querySelector('[data-worktree-hero-host]');
          if (!host) { releaseHeroBadgeHost(); clearHeroBadge(); return; }
          attachHeroBadgeHost(host);
          const stack = document.querySelector('[class*="_composerHero"]');
          const headline = stack?.querySelector('[class*="_headline"]');
          const frame = host?.offsetParent;
          if (!stack || !headline || !(frame instanceof HTMLElement)) { clearHeroBadge(); return; }
          const hostRect = host.getBoundingClientRect();
          const stackRect = stack.getBoundingClientRect();
          const headlineRect = headline.getBoundingClientRect();
          const frameRect = frame.getBoundingClientRect();
          if (!(hostRect.width > 16 && hostRect.height > 8 && stackRect.width > 16 && headlineRect.height > 0)) {
            clearHeroBadge();
            return;
          }
          const left = stackRect.left - frameRect.left + (stackRect.width - hostRect.width) / 2;
          const top = headlineRect.top - frameRect.top - hostRect.height - 6;
          const topbarBottom = document.getElementById('dsh-ra-topbar')?.getBoundingClientRect().bottom || 0;
          if (left < 4 || left + hostRect.width > frameRect.width - 4 || top < topbarBottom + 6) {
            clearHeroBadge();
            return;
          }
          root.style.setProperty('--ra-hero-badge-left', `${left.toFixed(1)}px`);
          root.style.setProperty('--ra-hero-badge-top', `${top.toFixed(1)}px`);
          if (!root.hasAttribute('data-ra-hero-badge')) root.setAttribute('data-ra-hero-badge', '');
        } catch { clearHeroBadge(); }
      }

      /**
       * Remote-only composer details: a short placeholder on both remote layouts
       * a tooltip for the compact permission glyph, and draft state for hiding
       * the setup pickers while the user types. Leave the inert workspace chooser
       * on DSH's full prompt.
       */
      function syncRemoteChrome() {
        try {
          const root = document.documentElement;
          const layout = root.getAttribute('data-ra-layout');
          if (layout !== 'phone' && layout !== 'desktop') return;
          const lang = (root.lang || 'en').toLowerCase();
          const zh = lang.startsWith('zh');
          const input = document.querySelector('[data-composer-input]');
          const editable = input !== null
            && input.getAttribute('data-phase') !== 'inert'
            && input.getAttribute('contenteditable') !== 'false';
          const card = document.querySelector('[data-composer-card]');
          if (card) {
            const raw = input ? String(input.innerText ?? input.textContent ?? '') : '';
            const hasDraft = editable && raw.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').trim().length > 0;
            if (hasDraft) card.setAttribute('data-ra-has-draft', '');
            else card.removeAttribute('data-ra-has-draft');
          }
          const permission = document.querySelector('[data-composer-card] [data-slot="conversation.input.permission"] button');
          if (permission) {
            const label = permission.getAttribute('aria-label');
            if (label && permission.getAttribute('title') !== label) permission.setAttribute('title', label);
          }
          const placeholder = document.querySelector('[data-composer-placeholder]');
          if (placeholder) {
            const short = editable ? (zh ? '发消息' : (lang.startsWith('en') ? 'Message' : '')) : '';
            if (short) {
              placeholder.setAttribute('data-ra-short-placeholder', short);
              placeholder.setAttribute('data-ra-placeholder-short', '');
            } else {
              placeholder.removeAttribute('data-ra-placeholder-short');
              placeholder.removeAttribute('data-ra-short-placeholder');
            }
          }
        } catch { /* 忽略 */ }
      }

      function markMessageFlow(flow) {
        flow.setAttribute('data-ra-msg', '');
        if (!flow.hasAttribute('tabindex')) {
          flow.setAttribute('data-ra-tabindex', '');
          flow.setAttribute('tabindex', '0');
        }
      }

      function tagMessageActions() {
        try {
          const flows = document.querySelectorAll('[data-chat-flow-kind]');
          const turnsWithActions = new Set();
          for (const flow of flows) {
            const rows = flow.querySelectorAll('[class*="_actions"]');
            let actionRow = null;
            for (const row of rows) {
              for (const child of row.children) {
                if (actionKind(child) === 'copy') {
                  actionRow = row;
                  break;
                }
              }
              if (actionRow) break;
            }
            if (!actionRow) continue;
            markMessageFlow(flow);
            actionRow.setAttribute('data-ra-msg-actions', '');
            const turn = flow.getAttribute('data-chat-turn');
            if (turn && hasFeedbackAction(actionRow)) turnsWithActions.add(turn);
            const time = actionRow.querySelector('[class*="_timeStart"], [class*="_timeEnd"]');
            if (time) time.setAttribute('data-ra-msg-time', '');
          }
          // The assistant's prose sits in assistant-step rows; its Copy /
          // feedback row sits in the turn-tail row at the end of the turn.
          // Mark the prose rows too so holding the visible answer opens the
          // action sheet for that turn.
          if (turnsWithActions.size > 0) {
            for (const flow of flows) {
              if (flow.getAttribute('data-chat-flow-kind') !== 'assistant-step') continue;
              const turn = flow.getAttribute('data-chat-turn');
              if (turn && turnsWithActions.has(turn)) markMessageFlow(flow);
            }
          }
        } catch { /* best effort */ }
      }

      function actionsForMessage(flow) {
        if (!flow) return null;
        const own = flow.querySelector('[data-ra-msg-actions]');
        if (own) return own;
        if (flow.getAttribute('data-chat-flow-kind') !== 'assistant-step') return null;
        const turn = flow.getAttribute('data-chat-turn');
        if (!turn) return null;
        for (const row of document.querySelectorAll('[data-ra-msg-actions]')) {
          const owner = row.closest('[data-chat-flow-kind]');
          if (owner && owner.getAttribute('data-chat-turn') === turn && hasFeedbackAction(row)) return row;
        }
        return null;
      }

      function applyFloatingTheme(el, source, useSecondary) {
        try {
          const cs = getComputedStyle(source);
          const bg = (cs.getPropertyValue('--dsw-alias-bg-layer-2') || cs.getPropertyValue('--dsw-alias-bg-layer-1') || '').trim();
          const fg = (cs.getPropertyValue(useSecondary ? '--dsw-alias-label-secondary' : '--dsw-alias-label-primary') || cs.getPropertyValue('--dsw-alias-label-primary') || '').trim();
          const border = (cs.getPropertyValue('--dsw-alias-border-l3') || '').trim();
          if (bg) el.style.background = bg;
          if (fg) el.style.color = fg;
          if (border) el.style.borderColor = border;
        } catch { /* 忽略 */ }
      }

      function ensureMessageMenu() {
        if (messageMenu) return messageMenu;
        const menu = document.createElement('div');
        menu.id = MSG_MENU_ID;
        menu.setAttribute('role', 'presentation');
        menu.addEventListener('click', (event) => {
          if (event.target === menu && Date.now() >= messageMenuGuardUntil) closeMessageMenu();
        });
        document.body.appendChild(menu);
        messageMenu = menu;
        return menu;
      }

      function openMessageMenu(flow) {
        try {
          if (!flow) return;
          const actions = actionsForMessage(flow);
          if (!actions) return;
          const items = [];
          for (const source of actions.querySelectorAll('button')) {
            const kind = actionKind(source);
            if (!kind) continue;
            const label = actionLabel(source, kind);
            if (label) items.push({ label, source });
          }
          if (items.length === 0) return;
          const menu = ensureMessageMenu();
          messageMenuReturnFocus = document.activeElement && typeof document.activeElement.focus === 'function' ? document.activeElement : null;
          menu.textContent = '';
          const sheet = document.createElement('div');
          sheet.className = 'dsh-ra-msg-menu-sheet';
          sheet.setAttribute('role', 'menu');
          sheet.setAttribute('aria-label', /^zh/i.test((document.documentElement.lang || '').trim()) ? '消息操作' : 'Message actions');
          applyFloatingTheme(sheet, flow, false);
          for (const item of items) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'dsh-ra-msg-menu-item';
            button.setAttribute('role', 'menuitem');
            const icon = document.createElement('span');
            icon.className = 'dsh-ra-msg-menu-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.innerHTML = item.source.innerHTML;
            const label = document.createElement('span');
            label.textContent = item.label;
            button.appendChild(icon);
            button.appendChild(label);
            button.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              closeMessageMenu();
              try { item.source.click(); } catch { /* 忽略 */ }
            });
            sheet.appendChild(button);
          }
          menu.appendChild(sheet);
          menu.setAttribute('data-open', '');
          messageMenuGuardUntil = Date.now() + 400;
          const firstItem = sheet.querySelector('.dsh-ra-msg-menu-item');
          if (firstItem) {
            try { firstItem.focus({ preventScroll: true }); } catch { /* 忽略 */ }
          }
        } catch { /* 忽略 */ }
      }

      function ensureMessageTimeBadge() {
        if (messageTimeBadge) return messageTimeBadge;
        const badge = document.createElement('span');
        badge.id = MSG_TIME_ID;
        badge.setAttribute('aria-hidden', 'true');
        document.body.appendChild(badge);
        messageTimeBadge = badge;
        return badge;
      }

      function scheduleMessageTimeHide(delay) {
        if (messageTimeHideTimer !== null) {
          try { window.clearTimeout(messageTimeHideTimer); } catch { /* 忽略 */ }
        }
        messageTimeHideTimer = window.setTimeout(() => {
          messageTimeHideTimer = null;
          try { if (messageTimeBadge) messageTimeBadge.removeAttribute('data-open'); } catch { /* 忽略 */ }
        }, delay);
      }

      function showMessageTime(flow, clientY) {
        try {
          const actions = actionsForMessage(flow);
          const time = actions?.querySelector('[data-ra-msg-time]') || flow.querySelector('[data-ra-msg-time]');
          const text = (time?.textContent || '').trim();
          if (!text) return;
          const badge = ensureMessageTimeBadge();
          badge.textContent = text;
          applyFloatingTheme(badge, flow, true);
          const maxTop = Math.max(52, (window.innerHeight || 845) - 56);
          const top = Math.max(52, Math.min(maxTop, (Number.isFinite(clientY) ? clientY : 120) - 14));
          badge.style.top = `${Math.round(top)}px`;
          badge.setAttribute('data-open', '');
          scheduleMessageTimeHide(1700);
        } catch { /* 忽略 */ }
      }

      function isMessageGestureTarget(target) {
        if (!target || typeof target.closest !== 'function') return false;
        if (target.closest('button, a, input, textarea, select, summary, label, pre, table, code, img, video, canvas, [contenteditable="true"], [role="button"], [role="link"]')) return false;
        const flow = target.closest('[data-ra-msg]');
        if (!flow) return false;
        try {
          for (let el = target; el && el !== flow.parentElement; el = el.parentElement) {
            if (!el || el.nodeType !== 1) continue;
            if (el.scrollWidth - el.clientWidth > 24) {
              const ox = getComputedStyle(el).overflowX;
              if (ox === 'auto' || ox === 'scroll' || ox === 'overlay') return false;
            }
          }
        } catch { /* 忽略 */ }
        return true;
      }

      function cancelMessagePointer() {
        const state = messagePointer;
        messagePointer = null;
        if (state?.timer) {
          try { window.clearTimeout(state.timer); } catch { /* 忽略 */ }
        }
      }

      function onMessagePointerDown(event) {
        if (stopped || !phoneNow()) return;
        if (event.isPrimary === false) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        if (messageMenuOpen() || !isMessageGestureTarget(event.target)) return;
        if (document.documentElement.hasAttribute('data-ra-drawer') || rightPanelOpen()) return;
        cancelMessagePointer();
        const flow = event.target.closest('[data-ra-msg]');
        const state = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          flow,
          moved: false,
          revealed: false,
          longPressed: false,
          timer: null,
        };
        state.timer = window.setTimeout(() => {
          if (messagePointer !== state || state.moved) return;
          state.timer = null;
          state.longPressed = true;
          openMessageMenu(state.flow);
          try { window.navigator?.vibrate?.(8); } catch { /* 忽略 */ }
        }, 520);
        messagePointer = state;
      }

      function onMessagePointerMove(event) {
        const state = messagePointer;
        if (!state || event.pointerId !== state.pointerId) return;
        const dx = event.clientX - state.x;
        const dy = event.clientY - state.y;
        if (!state.moved && Math.abs(dx) + Math.abs(dy) > 10) {
          state.moved = true;
          if (state.timer) {
            try { window.clearTimeout(state.timer); } catch { /* 忽略 */ }
            state.timer = null;
          }
        }
        if (event.pointerType && event.pointerType !== 'mouse') return;
        if (state.longPressed || state.revealed) return;
        if (dx <= -24 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          if (state.timer) {
            try { window.clearTimeout(state.timer); } catch { /* 忽略 */ }
            state.timer = null;
          }
          state.revealed = true;
          showMessageTime(state.flow, event.clientY);
        }
      }

      function onMessagePointerUp(event) {
        const state = messagePointer;
        if (!state || event.pointerId !== state.pointerId) return;
        if (state.timer) {
          try { window.clearTimeout(state.timer); } catch { /* 忽略 */ }
        }
        if (state.revealed) scheduleMessageTimeHide(1400);
        if (state.longPressed) messageMenuGuardUntil = Date.now() + 500;
        messagePointer = null;
      }

      function onMessagePointerCancel(event) {
        const state = messagePointer;
        if (!state || event.pointerId !== state.pointerId) return;
        if (state.revealed) scheduleMessageTimeHide(1400);
        if (state.longPressed) messageMenuGuardUntil = Date.now() + 500;
        cancelMessagePointer();
      }

      function onMessageContextMenu(event) {
        if (stopped || !phoneNow()) return;
        const target = event.target;
        if (target && typeof target.closest === 'function' && target.closest('[data-ra-msg]') && isMessageGestureTarget(target)) {
          event.preventDefault();
        }
      }

      function onMessageKeyDown(event) {
        if (!event) return;
        if (messageMenuOpen()) {
          if (event.key === 'Escape') {
            closeMessageMenu();
            if (event.stopPropagation) event.stopPropagation();
            return;
          }
          if (event.key === 'Tab') {
            const items = [...messageMenu.querySelectorAll('.dsh-ra-msg-menu-item')];
            if (items.length === 0) return;
            const current = items.indexOf(document.activeElement);
            const next = event.shiftKey
              ? (current <= 0 ? items.length - 1 : current - 1)
              : (current === -1 || current === items.length - 1 ? 0 : current + 1);
            event.preventDefault();
            items[next].focus();
          }
          return;
        }
        if (event.key === 'Escape' && messageTimeBadge && messageTimeBadge.hasAttribute('data-open')) {
          messageTimeBadge.removeAttribute('data-open');
          return;
        }
        if (event.key === 'Enter' || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          const target = event.target;
          if (target && typeof target.matches === 'function' && target.matches('[data-ra-msg]') && isMessageGestureTarget(target)) {
            const flow = target.closest('[data-ra-msg]');
            if (actionsForMessage(flow)) {
              event.preventDefault();
              openMessageMenu(flow);
            }
          }
        }
      }

      function cleanupMessageGestures() {
        try {
          window.removeEventListener('pointerdown', onMessagePointerDown);
          window.removeEventListener('pointermove', onMessagePointerMove);
          window.removeEventListener('pointerup', onMessagePointerUp);
          window.removeEventListener('pointercancel', onMessagePointerCancel);
          document.removeEventListener('contextmenu', onMessageContextMenu, true);
          document.removeEventListener('keydown', onMessageKeyDown, true);
        } catch { /* 忽略 */ }
        try { clearMessageMarkers(); } catch { /* 忽略 */ }
      }

      /** DOM 变动很密（聊天流式输出），所以合并到 200ms 一次，且只在手机布局下干活 */
      function scheduleSync() {
        if (stopped || raScheduled) return;
        const layout = document.documentElement.getAttribute('data-ra-layout');
        if (layout !== 'phone' && layout !== 'desktop') return;
        raScheduled = true;
        window.setTimeout(() => {
          raScheduled = false;
          if (document.documentElement.getAttribute('data-ra-layout') === 'phone') syncDom();
          else syncRemoteChrome();
        }, 200);
      }

      function applyLayout() {
        if (stopped) return;
        syncTier();
        const override = raOverride();
        const layout = override === 'off' ? 'desktop' : effectiveOf(mode);
        // 增强只在手机布局下有意义；?ra=strong / ?ra=safe 可以临时强制，便于真机二分
        // 手机档现在默认就是完整版（窄图标栏 + 侧栏抽屉）：原来的「保守版」只留在 ?ra=safe 这条排障开关上，
        // 不再作为可选模式出现在设置里；旧的 'phone-strong' 仍按手机档处理，免得老配置失效。
        const strong = layout === 'phone' && override !== 'safe';
        const skip = layout === 'phone' ? raSkip() : [];
        const cut = layout === 'phone' ? raCut() : [];
        const suffix = `${skip.length ? `|${skip.join(',')}` : ''}${cut.length ? `|cut:${cut.join(',')}` : ''}`;
        const signature = `${strong ? `${layout}:strong` : layout}${suffix}`;
        if (signature === applied) {
          syncDom();
          syncRemoteChrome();
          return;
        }
        applied = signature;
        document.documentElement.setAttribute('data-ra-layout', layout);
        if (strong) document.documentElement.setAttribute('data-ra-strong', '');
        else document.documentElement.removeAttribute('data-ra-strong');
        if (layout === 'phone') injectStyle(strong, skip, cut);
        syncDom();
        syncRemoteChrome();
        // 首次进入手机布局后踢一次重绘：这一步正好是「打开页面就是空白」的现场
        if (layout === 'phone') nudgeRepaint();
        emitLayout();
      }

      /** 从本用户配置里取「远程UI布局」与「手机端回车=换行」；还没读到时按 auto / 开处理 */
      function loadMode() {
        if (stopped) return;
        const snap = store.getSnapshot();
        if (snap.status !== 'ready') return;
        const value = snap.value ?? {};
        const next = String(value.remoteLayout ?? 'auto');
        mode = ['auto', 'phone', 'desktop'].includes(next) ? next : 'auto';
        // 「手机端回车=换行」与布局一起读：这一项是输入体验的开关，默认开
        enterNewline = value.phoneEnterNewline !== false;
        applyLayout();
      }

      injectStyle();
      applyLayout();
      const offStore = store.subscribe(loadMode);
      loadMode();

      // 视口/指针变化（横竖屏切换、外接屏）→ 重算；只在 auto 下有意义
      const mediaSources = [];
      const bindMedia = (query, handler) => {
        try {
          if (typeof window.matchMedia !== 'function') return;
          const mql = window.matchMedia(query);
          const fn = () => handler();
          mql.addEventListener?.('change', fn);
          mediaSources.push(() => mql.removeEventListener?.('change', fn));
        } catch { /* 忽略 */ }
      };
      bindMedia(`(max-width: ${LAYOUT_PHONE_WIDTH}px)`, () => { if (mode === 'auto') applyLayout(); });
      bindMedia('(pointer: coarse)', () => { if (mode === 'auto') applyLayout(); });
      // 档位跟着宽度走（横竖屏切换、分屏、折叠屏展开）。只改属性，不重排 DSH 的网格。
      bindMedia('(max-width: 480px)', () => syncTier());
      try {
        const onResize = () => { syncTier(); scheduleSync(); };
        window.addEventListener('resize', onResize, { passive: true });
        mediaSources.push(() => window.removeEventListener('resize', onResize));
      } catch { /* 忽略 */ }
      try {
        const visual = window.visualViewport;
        const onVisualResize = () => scheduleSync();
        visual?.addEventListener('resize', onVisualResize);
        mediaSources.push(() => visual?.removeEventListener('resize', onVisualResize));
      } catch { /* 忽略 */ }

      // 从别处回到这个页面时重读一次配置。最常见的路径是：在桌面端把「远程UI布局」改完、再拿起手机看 ——
      // 这条路径上**不会有** settings/document-updated 事件（改的不是这个页面），于是页面会一直停在旧档。
      // 配置只在加载时读一次 + 靠事件跟随，遇上「页面早于配置变更」的时序就会看起来像「设置没生效」。
      try {
        const onVisible = () => {
          if (document.visibilityState === 'visible') loadMode();
        };
        document.addEventListener('visibilitychange', onVisible);
        mediaSources.push(() => document.removeEventListener('visibilitychange', onVisible));
      } catch { /* 忽略 */ }

      // ---------------------------------------------------------------- 手机端：回车 = 换行，不发送
      //
      // 官方把「回车发送」与编辑器的按键处理都挂在那棵 Lexical 编辑器上（冒泡阶段）。所以我们在
      // **document 的捕获阶段**先一步 preventDefault + stopPropagation：官方那条命令收不到这个事件，
      // 也就不会发送；然后我们自己把换行插进去。发送按钮不受影响 —— 点它照旧发送。
      //
      // 放行的四种情况，一条都不能少：
      //   · Shift / Ctrl / Cmd / Alt + Enter —— Shift+Enter 本来就是换行，Ctrl/Cmd+Enter 是发送；
      //   · 输入法合成中、或刚结束 60ms 内 —— 中文输入法用回车确认候选词，吃掉它等于打字打不出来；
      //   · 不在主输入框里（`[data-composer-input]`）—— 设置页的输入框、行内编辑器一律不碰；
      //   · 既不是手机布局、也不是粗指针设备 —— 本机与远程的电脑浏览器都保持原样。
      let composing = false;
      let composingAt = 0;

      const phoneLikeNow = () =>
        document.documentElement.getAttribute('data-ra-layout') === 'phone' || matches('(pointer: coarse)');

      function composerOf(target) {
        try {
          return target && typeof target.closest === 'function' ? target.closest('[data-composer-input]') : null;
        } catch {
          return null;
        }
      }

      /**
       * 编辑器根：优先最内层的 `contenteditable`，否则就是标记元素本身。
       * **只挑一个**目标 —— 早先「两个目标都派一遍」的写法正是重复插入的来源之一。
       */
      function editorRootOf(input) {
        try {
          const inner = typeof input.querySelector === 'function' ? input.querySelector('[contenteditable]') : null;
          if (inner && inner !== input) return inner;
        } catch { /* 取不到就用原元素 */ }
        return input;
      }

      /** 合成一个 `beforeinput`（inputType = insertLineBreak），老 WebView 没有 InputEvent 就退回 Event */
      function beforeInputEvent() {
        const init = { bubbles: true, cancelable: true, inputType: 'insertLineBreak' };
        if (typeof InputEvent === 'function') return new InputEvent('beforeinput', init);
        const event = new Event('beforeinput', { bubbles: true, cancelable: true });
        try { event.inputType = 'insertLineBreak'; } catch { /* 只读就算了 */ }
        return event;
      }

      /**
       * 往编辑器里插**一个**换行。三条路依次试，但判据必须是「编辑器有没有真的接管」：
       *   ① 合成 `beforeinput(insertLineBreak)` —— 编辑器（Lexical）收到就**同步** `preventDefault()` 并接下；
       *   ② 没人接管（没被 preventDefault、DOM 也没变）→ `execCommand('insertLineBreak')`，它同步生效；
       *   ③ 还不行才合成一次 `Shift+Enter`（走官方那条路）。
       * 三条都不成时**什么都不做**：绝不退回「发送」。
       *
       * ⚠️ 这里曾经用「同步读 `textContent` 变没变」来决定要不要往下试 —— 而编辑器把结果提交到 DOM 是
       * **异步**的，于是第一条路明明成了、又被判成没成，接着走了第二条，**一次回车插出两个换行**。
       * 现在以 `defaultPrevented` 为主判据（它是同步的），并且每条路最多执行一次。
       */
      function insertLineBreak(input) {
        const target = editorRootOf(input);
        const before = String(input.textContent ?? '');
        const changed = () => String(input.textContent ?? '') !== before;
        let event = null;
        try {
          event = beforeInputEvent();
          target.dispatchEvent(event);
        } catch { event = null; }
        if (event && event.defaultPrevented === true) return true; // ① 编辑器接管了（结果稍后才落到 DOM）
        if (changed()) return true;
        try {
          if (typeof document.execCommand === 'function' && document.execCommand('insertLineBreak') === true) {
            return true; // ② 同步生效；返回 true 即成功，绝不因为「DOM 还没更新」再插一次
          }
        } catch { /* 走 ③ */ }
        if (changed()) return true;
        try {
          target.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }));
        } catch { /* 都不行就只吞掉这一下 */ }
        return changed();
      }

      function onComposerKeyDown(event) {
        if (stopped || !enterNewline) return;
        if (!phoneLikeNow()) return;
        if (!event || (event.key !== 'Enter' && event.keyCode !== 13)) return;
        if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
        const input = composerOf(event.target);
        if (!input) return;
        if (event.isComposing === true || event.keyCode === 229) return;
        if (composing || Date.now() - composingAt < ENTER_COMPOSE_GUARD_MS) return;
        // 到这里：手机端主输入框里的一下裸回车 → 吃掉它，换成换行
        try { event.preventDefault(); } catch { /* 忽略 */ }
        try { event.stopPropagation(); } catch { /* 忽略 */ }
        insertLineBreak(input);
      }

      const onCompositionStart = () => { composing = true; };
      const onCompositionEnd = () => { composing = false; composingAt = Date.now(); };
      let enterBound = false;
      try {
        document.addEventListener('keydown', onComposerKeyDown, true);
        document.addEventListener('compositionstart', onCompositionStart, true);
        document.addEventListener('compositionend', onCompositionEnd, true);
        enterBound = true;
      } catch { /* 没有 DOM 就算了 */ }

      // ---------------------------------------------------------------- 弹窗开合后的重绘
      //
      // 真机上复现到的一条：远程页面每次打开都会弹「预览版说明」（那次「继续」写不进宿主设置，
      // 所以每次都得重来），**点掉它之后手机档下左侧栏整条就不再绘制** —— DOM 里它好好在着
      // （0,0 56x950），像素没有；把我注入的样式清空后画面立刻恢复。
      //
      // 也就是「弹窗关闭这个瞬间」留下的失效没被触发。这里就盯着承载弹窗的 overlay 层：
      // 它一变，手机档下就强制一次样式重算（重写注入的样式表会让所有匹配元素重新计算样式并重绘），
      // 用最便宜的方式把这次重绘踢起来。
      function nudgeStyleRecalc() {
        if (stopped) return;
        if (document.documentElement.getAttribute('data-ra-layout') !== 'phone') return;
        const tag = document.querySelector(`style[data-ra-layout-css="${LAYOUT_STYLE_ID}"]`);
        if (!tag) return;
        // 末尾加一个变化着的时间戳注释：内容变了 → 样式表重新解析 → 受影响元素重算并重绘
        const base = tag.dataset.raBase || (tag.dataset.raBase = tag.textContent);
        tag.textContent = `${base}\n/* nudge ${Date.now()} */`;
      }

      let overlayObserver = null;
      try {
        const overlayLayer = document.querySelector('[data-slot="shell.overlay"]');
        if (overlayLayer) {
          overlayObserver = new MutationObserver(() => nudgeStyleRecalc());
          overlayObserver.observe(overlayLayer, { childList: true, subtree: true });
        }
      } catch { /* 观察不了就算了，这只是治症状的兜底 */ }

      // DOM 与侧栏开合：侧栏那个属性变化要立刻反映（不然抽屉会慢半拍）
      let observer = null;
      try {
        observer = new MutationObserver((records) => {
          if (stopped) return;
          for (const record of records) {
            if (record.type === 'attributes') { syncDom(); return; }
            for (const node of [...record.addedNodes, ...record.removedNodes]) {
              if (node.nodeType !== 1) continue;
              if (node.matches?.('[data-worktree-hero-host]') || node.querySelector?.('[data-worktree-hero-host]')) {
                scheduleHeroBadgeFrame();
                break;
              }
            }
          }
          scheduleSync();
        });
        observer.observe(document.body, {
          childList: true,
          characterData: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['data-sidebar-collapsed'],
        });
      } catch { /* 观察不了就退化成「只在进页面时算一次」 */ }
      try { document.addEventListener('scroll', onHeroBadgeScroll, true); } catch { /* 忽略 */ }
      const onComposerInput = (event) => {
        if (stopped) return;
        const target = event?.target;
        if (!target || typeof target.closest !== 'function' || !target.closest('[data-composer-input]')) return;
        syncRemoteChrome();
        if (document.documentElement.getAttribute('data-ra-layout') === 'phone') syncDockControls();
      };
      try { document.addEventListener('input', onComposerInput, true); } catch { /* 忽略 */ }

      // ---------------------------------------------------------------- 边缘滑动手势
      //
      // 手机上左抽屉与右栏都是覆盖整屏的浮层，给它们配一对滑动（与系统「侧滑返回」同一套直觉）：
      //   向左滑 → 开右栏；  右栏开着时向右滑 → 收右栏
      //   向右滑 → 开左抽屉；抽屉开着时向左滑 → 收左抽屉
      //
      // 起手位置只影响「门槛」：贴边起手（≤28px）算明确意图，56px 就够了；
      // 从正文中间起手要更严格（72px + 更陡的横向比例），免得把正文里的横向滚动/选择手势吃掉。
      // 三条自制规则都是为了不跟正文打架：
      //   1. 只有「明显横向」才接管（|dx| > |dy| * 1.25，贴边起手只需 10px 位移即可判定）；
      //   2. 只有判定为横向之后才 preventDefault —— 纵向手势完全放给浏览器；
      //   3. 正文中间起手时横向比例放到 1.8 倍，宁可少触发也不误伤。
      const EDGE_ZONE = 28;
      const MIN_SWIPE = 56;
      const MIN_SWIPE_MID = 72;
      const RATIO_EDGE = 1.25;
      const RATIO_MID = 1.8;
      let swipe = null;
      let messageSwipe = null;
      const phoneNow = () => document.documentElement.getAttribute('data-ra-layout') === 'phone';

      /**
       * 起手点是不是落在「自己就要吃横向手势」的东西里 —— 是的话我们根本不接管这一划。
       *
       * 真机反馈：拖动壁纸吉祥物、横向拖表格/代码块，都会把抽屉/右栏划出来。原因是原来只看
       * 起手坐标与位移比例，不看**你按的是什么**：画布上的拖动和容器里的横向滚动同样是「明显的横向」。
       * 所以这里沿着祖先链找几类「横向归属方」，命中任意一类就放手：
       *   · 横向能滚的容器（表格、代码块 <pre>、设置页的胶囊条、轮播…）；
       *   · canvas / video / img —— 壁纸吉祥物、图片预览这类拖拽目标；
       *   · draggable、contenteditable、range 滑杆、select/textarea；
       *   · 壁纸引擎自己的节点（data-we* / data-wallpaper*）；
       *   · 当前有非折叠的文本选区（用户在拖选择柄）。
       * 判断失败一律当作「没命中」，也就是保持旧行为，不至于把滑动开关整个弄丢。
       */
      function horizontalOwner(target) {
        try {
          for (let el = target, depth = 0; el && depth < 14; el = el.parentElement, depth += 1) {
            if (typeof Element === 'undefined' || !(el instanceof Element)) break;
            // Message rows own horizontal swipes in phone layout: swiping left
            // reveals the timestamp instead of opening the right sidebar.
            if (el.hasAttribute('data-ra-msg')) return true;
            const tag = el.tagName;
            if (tag === 'CANVAS' || tag === 'VIDEO' || tag === 'IMG') return true;
            if (tag === 'SELECT' || tag === 'TEXTAREA') return true;
            if (tag === 'INPUT' && el.type === 'range') return true;
            if (el.isContentEditable) return true;
            if (el.hasAttribute('draggable') && el.getAttribute('draggable') !== 'false') return true;
            // 壁纸引擎的 data-we-* / data-wallpaper-* 有两类，判据必须分开：
            //   · **页面级那批全挂在 <body> 上**（data-we-glass-page / -wallpaper / -parallax /
            //     -adapter / -glass-chat …，插件一启用就恒在）—— 它们只是 CSS 门控锚点，
            //     不是「会吃掉横向手势的元素」；
            //   · 真正挂在元素上的交互标记（例如壁纸选择器的 data-we-id）才算归属方。
            // 以前不分这两类：body 命中 → **首页**这种 DOM 浅的地方（起手点往上几层就到 body）
            // 整页划不动，而聊天页嵌套更深、14 层内走不到 body，反而正常 —— 真机上就是
            // 「新会话首页左右滑不出面板」。所以根节点一律跳过。
            const isRoot = el === document.body || el === document.documentElement;
            const attrs = typeof el.getAttributeNames === 'function' ? el.getAttributeNames() : [];
            if (!isRoot && attrs.some((n) => n.startsWith('data-we') || n.startsWith('data-wallpaper'))) return true;
            if (el.scrollWidth - el.clientWidth > 24) {
              const overflowX = getComputedStyle(el).overflowX;
              if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') return true;
            }
            const touchAction = getComputedStyle(el).touchAction;
            if (touchAction && (touchAction.includes('pan-x') || touchAction === 'none')) return true;
          }
          const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
          if (sel && !sel.isCollapsed && String(sel).length > 0) return true;
        } catch { /* 判断失败就当没命中 */ }
        return false;
      }

      function onTouchStart(e) {
        if (!phoneNow() || e.touches.length !== 1) { swipe = null; messageSwipe = null; return; }
        // 抽屉开着时，整层都是我们自己的侧栏列表（工作区/会话那一串）：不再问「这一划归谁」——
        // 否则列表里任何一个横向略有溢出的容器都会把「滑回主页」整个吃掉（真机上就是这么发生的）。
        const drawerOpen = document.documentElement.hasAttribute('data-ra-drawer');
        messageSwipe = null;
        if (!drawerOpen && !rightPanelOpen() && isMessageGestureTarget(e.target)) {
          const point = e.touches[0];
          messageSwipe = {
            x: point.clientX,
            y: point.clientY,
            flow: e.target.closest('[data-ra-msg]'),
            horizontal: false,
            revealed: false,
          };
          swipe = null;
          return;
        }
        if (!drawerOpen && horizontalOwner(e.target)) { swipe = null; return; }
        const point = e.touches[0];
        const width = window.innerWidth || 0;
        swipe = {
          x: point.clientX,
          y: point.clientY,
          fromLeft: point.clientX <= EDGE_ZONE,
          fromRight: point.clientX >= width - EDGE_ZONE,
          horizontal: false,
        };
      }

      function onTouchMove(e) {
        if (messageSwipe) {
          if (e.touches.length !== 1) { messageSwipe = null; return; }
          const point = e.touches[0];
          const dx = point.clientX - messageSwipe.x;
          const dy = point.clientY - messageSwipe.y;
          if (!messageSwipe.horizontal) {
            if (Math.abs(dx) < 10) return;
            if (dx >= 0 || Math.abs(dx) <= Math.abs(dy) * 1.4) { messageSwipe = null; return; }
            messageSwipe.horizontal = true;
          }
          if (e.cancelable) e.preventDefault();
          if (!messageSwipe.revealed && dx <= -24) {
            messageSwipe.revealed = true;
            showMessageTime(messageSwipe.flow, point.clientY);
          }
          return;
        }
        if (!swipe || e.touches.length !== 1) return;
        const point = e.touches[0];
        const dx = point.clientX - swipe.x;
        const dy = point.clientY - swipe.y;
        const fromEdge = swipe.fromLeft || swipe.fromRight;
        if (!swipe.horizontal) {
          const need = fromEdge ? 10 : 16;
          if (Math.abs(dx) < need) return;
          const ratio = fromEdge ? RATIO_EDGE : RATIO_MID;
          if (Math.abs(dx) <= Math.abs(dy) * ratio) { swipe = null; return; } // 纵向/斜向：交还给页面
          swipe.horizontal = true;
        }
        if (e.cancelable) e.preventDefault(); // 已确认横向：别让浏览器同时翻页/前进后退
      }

      function onTouchEnd(e) {
        if (messageSwipe) {
          const state = messageSwipe;
          messageSwipe = null;
          if (state.revealed) scheduleMessageTimeHide(1400);
          return;
        }
        const started = swipe;
        swipe = null;
        if (!started || !started.horizontal) return;
        const point = e.changedTouches?.[0];
        if (!point) return;
        const dx = point.clientX - started.x;
        const fromEdge = started.fromLeft || started.fromRight;
        const need = fromEdge ? MIN_SWIPE : MIN_SWIPE_MID;
        if (Math.abs(dx) < need) return;
        const drawer = document.documentElement.hasAttribute('data-ra-drawer');
        const rightOpen = rightPanelOpen();
        if (dx > 0) {
          // 向右滑：抽屉开着时先**收起抽屉**（这就是「回到主页」），其次收右栏，最后才是打开抽屉
          if (drawer) { clickLabel('Collapse sidebar'); return; }
          if (rightOpen) { clickLabel('Collapse right sidebar'); return; }
          clickLabel('Open sidebar');
          return;
        }
        // 向左滑：收起抽屉优先，否则打开右栏
        if (drawer) { clickLabel('Collapse sidebar'); return; }
        if (!rightOpen) clickLabel('Open right sidebar');
      }

      try {
        window.addEventListener('touchstart', onTouchStart, { passive: true });
        window.addEventListener('touchmove', onTouchMove, { passive: false });
        window.addEventListener('touchend', onTouchEnd, { passive: true });
      } catch { /* 没有触摸 API 就算了 */ }
      try {
        window.addEventListener('pointerdown', onMessagePointerDown, { passive: true });
        window.addEventListener('pointermove', onMessagePointerMove, { passive: true });
        window.addEventListener('pointerup', onMessagePointerUp, { passive: true });
        window.addEventListener('pointercancel', onMessagePointerCancel, { passive: true });
        document.addEventListener('contextmenu', onMessageContextMenu, true);
        document.addEventListener('keydown', onMessageKeyDown, true);
      } catch { /* 忽略 */ }

      // ---------------------------------------------------------------- 会话行：点一条就把抽屉收掉
      //
      // 手机上「左侧工作区列表」就是抽屉：点一条会话，DSH 切过去了，抽屉却还盖在正文上，
      // 得再点一次遮罩才看得见刚选中的会话 —— 于是「选会话」成了两步。所以这里替用户
      // **多点一下它自己的「收起侧边栏」**：与遮罩、手势、返回键走的是同一条路（不改任何状态）。
      //
      // 顺带按住另一件事：DSH 在**会话切换时会把光标塞进输入框**
      // （`dsh-client-ui-conversation` 里那个 `useEffect(…, [sessionId])` 调的 focusDraftEditor）。
      // 电脑上这是好意（切完就能直接打字），手机上一执行就弹出软键盘，把刚选中的会话盖掉一半。
      // 我们不改它那份逻辑，只在这一下之后的一小段窗口里让输入框**不可聚焦**（inert），
      // 窗口一过立刻恢复 —— 用户自己点输入框照常能打字，也不影响任何别处的焦点行为。
      const SESSION_FOCUS_GUARD_MS = 400;

      let focusGuardTimer = null;

      /** DSH 的输入框宿主（`data-composer-input` 是它自己给那个 contenteditable 的标记） */
      const composerInput = () => document.querySelector('[data-composer-input]');

      /** 这一小段窗口里不让输入框拿到焦点 */
      function guardComposerFocus() {
        const input = composerInput();
        try { if (input) input.inert = true; } catch { /* 老 WebView 没有 inert，下面那手兜底 */ }
        if (focusGuardTimer !== null) {
          try { window.clearTimeout(focusGuardTimer); } catch { /* 忽略 */ }
        }
        focusGuardTimer = window.setTimeout(() => {
          focusGuardTimer = null;
          try { if (input) input.inert = false; } catch { /* 忽略 */ }
        }, SESSION_FOCUS_GUARD_MS);
      }

      /** inert 不被支持（或它没拦住）时的兜底：窗口里谁把焦点塞进输入框，就把它交回去 */
      function onComposerFocusIn(event) {
        if (focusGuardTimer === null) return;
        const target = event?.target;
        if (!target || typeof target.closest !== 'function') return;
        if (!target.closest('[data-composer-input]')) return;
        try { target.blur?.(); } catch { /* 忽略 */ }
      }

      /**
       * 文档级（冒泡）地认「点了一条会话」。
       *
       * 为什么挂在 document 的冒泡阶段而不是侧栏的捕获阶段：点的这一下必须**先**走完 DSH 自己的
       * 处理（它才算把会话切过去），我们再去点「收起侧边栏」；捕获阶段抢在前面的话，抽屉一收，
       * 那一行可能已经被卸载，DSH 的 onClick 就轮不到执行了（会话反而没切过去）。
       *
       * 三道闸门缺一不可：
       *   1. 只在手机布局下（电脑布局里侧栏是普通一列，点完本来就看得到正文）；
       *   2. 抽屉得开着（不然这一下只是页面上的普通点击）；
       *   3. 点的得是**会话行**本身：行里那几个按钮（…菜单 / 置顶 / 归档）是行操作、自己
       *      stopPropagation 到不了这里；工作区分组行是 `workspace:…`，点它只是展开收起。
       */
      function onDocumentClick(event) {
        if (stopped || !phoneNow()) return;
        if (!document.documentElement.hasAttribute('data-ra-drawer')) return;
        const target = event?.target;
        if (!target || typeof target.closest !== 'function') return;
        const row = target.closest('[data-row-key]');
        if (!row || !row.closest('[data-ra-sidebar]')) return;
        if (!String(row.getAttribute('data-row-key') ?? '').startsWith('session:')) return;
        // 行里那几个按钮（…菜单 / 置顶 / 归档）是**行操作**，不是「选了这条会话」。DSH 自己在
        // 那一段上 stopPropagation，正常根本到不了这里；再挡一次是为了它哪天不再拦时，
        // 用户点个菜单不会连抽屉一起收掉、会话也切过去。
        if (target.closest('button')) return;
        guardComposerFocus();
        clickLabel('Collapse sidebar');
      }

      try {
        document.addEventListener('click', onDocumentClick);
        document.addEventListener('focusin', onComposerFocusIn, true);
      } catch { /* 没有 DOM 事件 API 就算了 */ }

      // ---------------------------------------------------------------- 返回键（手机布局里的浮层）
      //
      // 安卓外壳（android/）把系统返回键整个接管了，顺序是「先关网页里的浮层 → 再网页历史后退 → 最后退出」。
      // 网页这一半只回答两个问题，**自己不写任何状态**：
      //   · count()    —— 现在有几层该先关掉的东西（外壳据此决定这一下返回键归谁）；
      //   · closeTop() —— 关掉最上面那层，返回是否真的关掉了。
      // 关的方式仍然是「替用户点它自己的入口」：官方浮层派发一次合成 Escape（官方 Modal 基元的关闭
      // 路径之一，而且它自己保证只有最上面那层响应；`[role=menu]` 的下拉菜单也吃这一套），
      // 右栏与左抽屉点它们自己的「收起…」按钮，全局面板走官方 `layout.selectPanel(null)`
      // —— 与手势、遮罩、手点左上角图标走的是同一条路。
      // 为什么以 phoneLayoutNow() 为闸：这几样**只有手机布局**才叫浮层（电脑布局里侧栏就是普通一列，
      // 没什么可「关掉」的）。外壳不在（普通浏览器里打开）时没人调用这两个函数，等于不存在。

      /** 可见的官方浮层（[role=dialog][aria-modal] 或 [role=menu]）里最上面那个 */
      function topOfficialOverlay() {
        try {
          const nodes = [...document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="menu"]')];
          for (let i = nodes.length - 1; i >= 0; i -= 1) if (isClickable(nodes[i])) return nodes[i];
        } catch { /* 选择器不支持就当没有浮层 */ }
        return null;
      }

      /**
       * 主区是不是停在「插件 / 自动化任务」这类**全局面板**上（左上角那个面板列表选中的那个）。
       *
       * 这一层不猜 DOM，读的是官方自己那份状态：`ctx.layout.panelInfo` 的 `activePanelId`
       * （null = 会话）。layout 是内置 UI 插件提供的服务，这里用 `ctx.get` **可选取** ——
       * 取不到（更老的 DSH）就当没有这一层；绝不把它写进 inject：inject 里少一个必需服务，
       * 整个插件会直接加载失败，代价太大。
       */
      function activeGlobalPanel() {
        try {
          const id = ctx.get?.('layout')?.panelInfo?.getSnapshot?.()?.activePanelId;
          return id ? String(id) : null;
        } catch {
          return null;
        }
      }

      /** 回会话：官方入口是 `layout.selectPanel(null)`，与手点左上角那个会话图标同一条路 */
      function backToConversation() {
        try {
          const layout = ctx.get?.('layout');
          if (!layout || typeof layout.selectPanel !== 'function') return false;
          layout.selectPanel(null);
          return true;
        } catch {
          return false;
        }
      }

      /** 手机布局下「返回键该先关掉」的层数，从上往下：官方浮层 → 右栏 → 左抽屉 → 全局面板 */
      function backLayerCount() {
        if (stopped || !phoneLayoutNow()) return 0;
        let count = 0;
        if (messageMenuOpen()) count += 1;
        if (topOfficialOverlay()) count += 1;
        if (rightPanelOpen()) count += 1;
        // 抽屉：优先读我们自己的标记，再回退到官方 frame 的属性。
        // 后者是同步 200ms 才刷一次的，刚点开侧栏就按返回时可能还没打上标记 —— 那样外壳会以为
        // 没有可关的层，直接把 App 退到后台（真机上复现过）。两处都算，宁多勿漏。
        if (drawerOpenNow()) count += 1;
        if (activeGlobalPanel()) count += 1;
        return count;
      }

      /** 左侧栏是不是正以抽屉形态展开（手机布局） */
      function drawerOpenNow() {
        if (document.documentElement.hasAttribute('data-ra-drawer')) return true;
        try {
          const frame = document.querySelector('[data-slot="root"] > *');
          return Boolean(frame && frame.hasAttribute('data-ra-frame') && !frame.hasAttribute('data-sidebar-collapsed'));
        } catch {
          return false;
        }
      }

      /** 关掉最上面那层；返回是否交出了一层（外壳吃掉这一下返回键） */
      function closeTopBackLayer() {
        if (stopped || !phoneLayoutNow()) return false;
        if (messageMenuOpen()) {
          closeMessageMenu();
          return true;
        }
        if (topOfficialOverlay()) {
          try {
            // 合成事件没有 isTrusted，但官方那条 document 上的 Escape 监听不查它（真机上验过）；
            // keyCode 一起给上，是为了兜住只认 keyCode 的老监听。
            document.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Escape',
              code: 'Escape',
              keyCode: 27,
              bubbles: true,
              cancelable: true,
            }));
            return true;
          } catch {
            return false;
          }
        }
        if (rightPanelOpen()) return clickLabel('Collapse right sidebar');
        if (drawerOpenNow()) return clickLabel('Collapse sidebar') || clickSidebarToggle();
        if (activeGlobalPanel()) return backToConversation();
        return false;
      }

      /**
       * 兜底：直接点官方顶栏那枚侧栏开关（展开时它的 aria-label 会变，这里按几何位置找最左上的按钮）。
       * 只在 label 文案对不上时才会走到，正常路径仍是 clickLabel。
       */
      function clickSidebarToggle() {
        try {
          const buttons = [...document.querySelectorAll('button, [role="button"]')];
          for (const b of buttons) {
            const r = b.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.top < 120 && r.left < 120 && isClickable(b)) {
              b.click();
              return true;
            }
          }
        } catch { /* 忽略 */ }
        return false;
      }

      // 外壳的唯一入口。它只读这两个函数，既不改我们的 DOM 也不碰配置。
      const backApi = { version: 1, count: backLayerCount, closeTop: closeTopBackLayer };
      try { window.__dshRaBack = backApi; } catch { /* 忽略 */ }

      // 配置被改（本机设置页保存 / 另一台设备改了）→ 立刻生效，不必刷新
      const offs = [];
      try { offs.push(ctx.on('connection/reset', () => loadMode())); } catch { /* 忽略 */ }

      return () => {
        stopped = true;
        // 收回给外壳的入口：停用之后它必须立刻变成「问不到东西」，而不是拿到一份过期的答案
        try { if (window.__dshRaBack === backApi) delete window.__dshRaBack; } catch { /* 忽略 */ }
        try { offStore?.(); } catch { /* 忽略 */ }
        for (const off of offs) {
          try { off?.(); } catch { /* 忽略 */ }
        }
        for (const off of mediaSources) {
          try { off(); } catch { /* 忽略 */ }
        }
        try {
          window.removeEventListener('touchstart', onTouchStart);
          window.removeEventListener('touchmove', onTouchMove);
          window.removeEventListener('touchend', onTouchEnd);
        } catch { /* 忽略 */ }
        cleanupMessageGestures();
        // 会话行那两下：监听要收回；万一停用时正卡在「按住焦点」的窗口里，输入框也要放开
        try {
          document.removeEventListener('click', onDocumentClick);
          document.removeEventListener('focusin', onComposerFocusIn, true);
          document.removeEventListener('input', onComposerInput, true);
        } catch { /* 忽略 */ }
        // 「回车=换行」那三个监听：停用后必须彻底安静（本机页面 / 卸载 / HMR 重挂）
        if (enterBound) {
          try {
            document.removeEventListener('keydown', onComposerKeyDown, true);
            document.removeEventListener('compositionstart', onCompositionStart, true);
            document.removeEventListener('compositionend', onCompositionEnd, true);
          } catch { /* 忽略 */ }
        }
        if (focusGuardTimer !== null) {
          try { window.clearTimeout(focusGuardTimer); } catch { /* 忽略 */ }
          focusGuardTimer = null;
        }
        try {
          const input = composerInput();
          if (input) input.inert = false;
        } catch { /* 忽略 */ }
        try { observer?.disconnect(); } catch { /* 忽略 */ }
        try { composerResizeObserver?.disconnect(); } catch { /* 忽略 */ }
        try { if (heroBadgeFrame) window.cancelAnimationFrame(heroBadgeFrame); } catch { /* 忽略 */ }
        heroBadgeFrame = 0;
        releaseHeroBadgeHost();
        try { document.removeEventListener('scroll', onHeroBadgeScroll, true); } catch { /* 忽略 */ }
        try { topbar?.remove(); } catch { /* 忽略 */ }
        try { document.documentElement.removeAttribute('data-ra-topbar'); } catch { /* 忽略 */ }
        clearHeroBadge();
        topbar = null;
        topbarFolder = null;
        topbarSep = null;
        topbarChat = null;
      };
    }

    // ---------------------------------------------------------------- 电脑窗口可见性上报（只在本机页面）
    //
    // 手机要不要弹状态栏通知，还差一个只有渲染进程才知道的事实：**电脑前有没有人正看着 DSH**。
    // 窗口收进托盘 / 最小化 / 页面被关掉时，Electron 那边的窗口状态拿不到，但页面的
    // document.visibilityState 会变成 hidden —— 所以由本机页面自己在变化时报一次，
    // 宿主记下「可见 / 不可见」，安卓外壳轮询时一并取走。
    //
    // 三条约定：
    //   1. 只在本机（回环）页面上报 —— 与手机布局同一个开关（ctx.remote.$host.isLoopback）。
    //      远程页面报的是「手机自己可见吗」，那件事由外壳 App 自己回答，不该混进这个判断。
    //   2. 只发一个布尔值、一个固定路径；端点不在（老版本 DSH / 插件没启用）时安静失败。
    //   3. 带 25 秒心跳：页面被关掉或电脑关机后，宿主那份报告会过期，自动退回「不可见」，
    //      于是手机照常收到通知 —— 失效方向是「多提醒一次」，不是「该提醒时没提醒」。
    const PRESENCE_URL = '/__remote_access__/presence';
    const PRESENCE_HEARTBEAT_MS = 25000;

    /**
     * 启动窗口可见性上报。返回清理函数；**非回环页面直接返回空清理**。
     * @param ctx - 客户端根上下文（用 ctx.remote.$host.isLoopback 判断页面在哪一端）
     */
    function startPresenceReporter(ctx) {
      const noop = () => {};
      if (typeof document === 'undefined') return noop;
      let loopback = false;
      try { loopback = ctx?.remote?.$host?.isLoopback === true; } catch { loopback = false; }
      if (!loopback) return noop;
      if (typeof window === 'undefined' || typeof window.fetch !== 'function') return noop;

      let stopped = false;
      let timer = null;
      const send = () => {
        if (stopped) return;
        const visible = document.visibilityState !== 'hidden';
        try {
          const request = window.fetch(PRESENCE_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ visible }),
            cache: 'no-store',
          });
          // 路由不存在（老 DSH）或插件没启用时会 404/405：那是预期内的，别把噪音丢进控制台
          if (request && typeof request.catch === 'function') request.catch(() => {});
        } catch { /* fetch 本身不可用就算了 */ }
      };
      const onVisibility = () => send();

      document.addEventListener('visibilitychange', onVisibility);
      try { timer = window.setInterval(send, PRESENCE_HEARTBEAT_MS); } catch { timer = null; }
      send();

      return () => {
        if (stopped) return;
        stopped = true;
        try { if (timer !== null) window.clearInterval(timer); } catch { /* 忽略 */ }
        try { document.removeEventListener('visibilitychange', onVisibility); } catch { /* 忽略 */ }
      };
    }

    // ---------------------------------------------------------------- UI 设置（只在远程页面生效）
    //
    // 官方的「通用设置」里有五项界面偏好，本插件把它们存进**本用户配置**（唯一配置源）。
    // 套用方式：
    //   · 外观 / 字号：只投影到本页 DOM（不写宿主设置），本机页面一个像素都不动；
    //   · 工作步骤展示 / 显示代码工作视图 / 性能与用量：官方在 0.2.1 只提供「写宿主」入口，
    //     本插件不写任何别的配置，因此它们跟随电脑设置，状态行会如实说明。
    //
    // 三条硬约束：
    //   1. 本机（回环）页面一个像素都不动 —— 与布局控制器同一个开关。
    //   2. 宿主的官方配置一个字都不写。
    //   3. 没有 DOM / 没有对应服务的环境必须安静地什么都不做（tools/test-client.mjs 的桩子）。

    /** 0.2.1 的 ui-layout 用这两个属性切换内置调色板（与官方 ThemePresenter 同一对） */
    const THEME_SOURCE_ATTR = 'data-ds-theme-source';
    const DARK_THEME_ATTR = 'data-ds-dark-theme';
    /** 0.2.1 的 ui-layout 把三种字号写成 body 上的 CSS 变量 */
    const FONT_SIZE_VARS = [
      ['text', '--dsh-content-font-size'],
      ['code', '--dsh-code-font-size'],
      ['terminal', '--dsh-terminal-font-size'],
    ];

    /**
     * 出厂值：'default' 的语义是「照着这几个值套一遍」，而不是「什么都不做」。
     * 为什么不做成「什么都不做」：用户在同一台手机上先选了「完全展开」、又改回「出厂值」时，
     * 页面上的状态还留着上一次的选择；显式套回官方默认值才是「出厂值」该有的语义。
     * 这几个值取自官方源码：ui-theme 的 DEFAULT_PREFERENCE（system）与字号默认 14；
     * ui-chat 的 DEFAULT_TRANSCRIPT_VIEW_MODE（Web 端 detailed）与 DEFAULT_PERFORMANCE_USAGE（detailed）；
     * ui-settings 的 developerTools 默认 true（内存作用域下本页的本地默认值也是 true）。
     */
    const FACTORY_UI = {
      setTheme: 'system',
      setFontSize: 14,
    };

    function themeServiceOf(ctx) {
      try {
        return typeof ctx?.get === 'function' ? ctx.get('theme') : null;
      } catch {
        return null;
      }
    }

    /** 把「外观」只投影到本页：改 root/body 属性与 color-scheme，不碰 ctx.theme 的持久化入口 */
    function projectThemeLocal(ctx, raw) {
      if (typeof document === 'undefined' || document.documentElement === null) return;
      const preference = ['dark', 'light', 'system'].includes(String(raw)) ? String(raw) : FACTORY_UI.setTheme;
      let scheme = preference;
      if (preference === 'system') {
        let dark = false;
        try {
          dark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
        } catch { /* 老 WebView 没有 matchMedia：按浅色 */ }
        scheme = dark ? 'dark' : 'light';
      }
      const root = document.documentElement;
      root.style.colorScheme = scheme;
      root.setAttribute(THEME_SOURCE_ATTR, preference === 'system' ? 'system' : scheme);
      const body = document.body;
      if (!body) return;
      if (scheme === 'dark') body.setAttribute(DARK_THEME_ATTR, '');
      else body.removeAttribute(DARK_THEME_ATTR);
      // 宿主若用自定义主题，会把自己的 token 以内联变量挂在 body 上；本页换成内置浅/深色时
      // 必须先撤掉它们，否则内置调色板会被旧 token 盖住。
      try {
        const snapshot = themeServiceOf(ctx)?.getTheme?.();
        for (const name of Object.keys(snapshot?.active?.tokens ?? {})) body.style.removeProperty(name);
      } catch { /* 忽略 */ }
    }

    /** 把「字号大小」只投影到本页；0 = 恢复官方当前的字号（三种角色都恢复） */
    function projectFontSizeLocal(ctx, raw) {
      if (typeof document === 'undefined' || document.body === null) return;
      const px = Number(raw);
      let snapshot = null;
      try { snapshot = themeServiceOf(ctx)?.getTheme?.(); } catch { /* 忽略 */ }
      const host = snapshot?.fontSizes ?? {
        text: FACTORY_UI.setFontSize,
        code: FACTORY_UI.setFontSize,
        terminal: FACTORY_UI.setFontSize,
      };
      const valid = Number.isInteger(px) && px >= 10 && px <= 22;
      // 与 1.3.8 的语义一致：这一项只改「正文」字号；代码/终端保持官方值。
      // 改成「出厂值」时三种角色都恢复，免得上一轮的值残留在本页。
      for (const [role, name] of FONT_SIZE_VARS) {
        if (valid && role !== 'text') {
          document.body.style.setProperty(name, `${Number(host[role] ?? FACTORY_UI.setFontSize)}px`);
        } else {
          document.body.style.setProperty(name, `${valid ? px : Number(host[role] ?? FACTORY_UI.setFontSize)}px`);
        }
      }
    }

    /** 「UI 设置」在页面上的生效近况：给设置页那一组显示一行状态 */
    let uiStatus = null;
    const uiStatusListeners = new Set();
    const subscribeUiStatus = (fn) => {
      uiStatusListeners.add(fn);
      return () => uiStatusListeners.delete(fn);
    };
    const uiStatusNow = () => uiStatus;
    function publishUiStatus(next) {
      uiStatus = next;
      for (const fn of [...uiStatusListeners]) {
        try { fn(); } catch { /* 订阅方自己的问题，不牵连写入 */ }
      }
    }

    /**
     * 回环链接：`http://127.0.0.1:<port>/…` 在手机上指的是**手机自己**。
     *
     * 只在远程页面接管（本机页面本来就打得开）。点中这种链接时先问宿主：「这个端口我能
     * 从哪条入口打开」，宿主要么给一个同源的路径（链接指向 DSH 自己），要么为这个端口
     * 起一个镜像监听并回一条带一次性令牌的网址。令牌换 cookie、302 到原路径，之后的每个
     * 请求都带 cookie —— 于是页面的绝对路径、WebSocket 都与桌面上一致。
     *
     * 打开位置：优先应用内「浏览器」页签（手机上没有弹窗也能开）；没有这个页签才退回
     * `window.open`，再不行就整页跳转。都失败时按原来的方式打开（行为不比以前差）。
     */
    function startLoopbackLinks(ctx) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
      // 本机页面不接管：那里的 127.0.0.1 本来就是对的
      try {
        if (ctx?.remote?.$host?.isLoopback !== false) return () => {};
      } catch { return () => {}; }

      const LOOPBACK = (host) => {
        const h = String(host ?? '').toLowerCase();
        if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
        return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
      };

      /** 应用内浏览器页签：手机上这是唯一不依赖弹窗的打开方式 */
      const openInBrowserTab = (url) => {
        try {
          const tabs = typeof ctx?.get === 'function' ? ctx.get('sidebarRightTabs') : undefined;
          const sidebar = typeof ctx?.get === 'function' ? ctx.get('sidebarRight') : undefined;
          if (tabs && typeof tabs.get === 'function' && tabs.get('browser') !== undefined
            && sidebar && typeof sidebar.openTab === 'function') {
            sidebar.openTab('browser', { params: { url } });
            return true;
          }
        } catch { /* 没有侧栏就退回弹窗 */ }
        return false;
      };

      const openUrl = (url) => {
        if (openInBrowserTab(url)) return;
        try {
          if (window.open(url, '_blank', 'noopener,noreferrer')) return;
        } catch { /* 弹窗被拦 */ }
        try { window.location.assign(url); } catch { /* 什么都不做 */ }
      };

      const resolve = async (href, port, scheme, path) => {
        const res = await window.fetch('/__remote_access__/loop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ port, scheme, path }),
          cache: 'no-store',
        });
        if (res.status === 404) throw new Error('host plugin has no loopback endpoint (update it and restart DSH)');
        if (res.status === 401 || res.status === 403) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body?.error || 'loopback link refused');
        }
        if (!res.ok) throw new Error(`loopback link failed (${res.status})`);
        return res.json();
      };

      const onClick = (event) => {
        if (event.defaultPrevented) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const target = event.target instanceof Element ? event.target : null;
        const anchor = target ? target.closest('a[href]') : null;
        if (!anchor) return;
        let url = null;
        try {
          url = new URL(anchor.getAttribute('href') ?? '', window.location.href);
        } catch { return; }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
        if (!LOOPBACK(url.hostname)) return;
        // 从这一刻起这一击归我们：DSH 自己的 window.open 在手机上是被拦掉的那一条路
        event.preventDefault();
        event.stopPropagation();
        const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
        resolve(anchor.href, port, url.protocol.slice(0, -1), `${url.pathname}${url.search}${url.hash}`)
          .then((answer) => {
            if (!answer?.ok || !answer.url) throw new Error(answer?.error || 'no url');
            if (answer.sameOrigin) {
              // 指向 DSH 自己：同源，直接在当前页面打开
              try { window.location.assign(answer.url); } catch { /* 忽略 */ }
              return;
            }
            openUrl(answer.url);
          })
          .catch((error) => {
            try { console.warn('DSH remote access: loopback link not proxied —', error?.message || error); } catch { /* 忽略 */ }
            // 失败时保持原来的行为（手机浏览器会打开一个新标签页，安卓壳里则什么也没有）
            try { window.open(anchor.href, '_blank', 'noopener,noreferrer'); } catch { /* 忽略 */ }
          });
      };

      document.addEventListener('click', onClick, true);
      return () => { try { document.removeEventListener('click', onClick, true); } catch { /* 忽略 */ } };
    }

    /**
     * 手机上双指缩放预览里的照片和视频。
     *
     * 照片在文档预览里本来就有缩放（桌面端是 ctrl+滚轮，`ZoomViewport` 只认这个），所以
     * 这里把双指手势折算成一条 `ctrl+wheel` 事件派给它的滚动区 —— 复用 DSH 自己的锚点、
     * 上下限和「按页签记住缩放」，不另造一套变换。视频在媒体预览里是原生 `<video>`，
     * 没有缩放通道，就用 transform 直接放大（最多 3 倍，两指拖动平移；原生控件跟着画面一起
     * 缩放，缩回 1 倍就复原）。单指不接管：视频控件条的拖动仍是原生行为。
     *
     * 只在远程页面挂：本机页面用触控板/鼠标，行为保持不变。
     */
    function startMediaZoom(ctx) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
      try {
        if (ctx?.remote?.$host?.isLoopback !== false) return () => {};
      } catch { return () => {}; }
      if (typeof Element === 'undefined' || typeof WheelEvent !== 'function') return () => {};

      const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
      const distance = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const midpoint = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
      const VIDEO_MAX = 3;

      /**
       * 预览里的照片。看**原始尺寸**，不看渲染后的框：一张全景图按 fit-width 在手机上可能
       * 只有 30 px 高，但它是照片；头像是 `img` 但原始尺寸也小。
       */
      const photoOf = (node) => {
        const image = node.closest('img');
        if (image === null) return null;
        const frame = image.closest('[data-document-zoom-frame]');
        const scrollport = frame === null ? null : frame.querySelector('[data-document-zoom-scrollport]');
        if (scrollport === null) return null;
        const rect = image.getBoundingClientRect();
        const width = image.naturalWidth || rect.width;
        const height = image.naturalHeight || rect.height;
        if (width < 96 && height < 96) return null;
        return { kind: 'photo', scrollport };
      };

      /** 媒体预览里的视频 */
      const videoOf = (node) => {
        const video = node.closest('video');
        return video === null ? null : { kind: 'video', element: video };
      };

      const mediaOf = (node) => (node instanceof Element ? photoOf(node) ?? videoOf(node) : null);

      /**
       * 双指里只有一根落在媒体上也算：用户「大概按在照片上」时另一根常常落进留白。
       * 依次看每根手指的落点，不是一个就放弃。
       */
      const mediaNear = (touches) => {
        const first = touches[0];
        const direct = first === undefined ? null : mediaOf(first.target);
        if (direct !== null) return direct;
        for (const touch of touches) {
          const media = mediaOf(touch.target);
          if (media !== null) return media;
        }
        return null;
      };

      /** 照片：把缩放折算成一条 ctrl+wheel，交给 `ZoomViewport` 自己处理 */
      const wheelZoom = (scrollport, deltaY, x, y) => {
        if (deltaY === 0) return;
        scrollport.dispatchEvent(new WheelEvent('wheel', {
          ctrlKey: true,
          deltaY,
          deltaMode: 0,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }));
      };

      /** 视频：元素自身的变换，按元素布局尺寸夹住平移范围 */
      const transforms = new WeakMap();
      const applyVideo = (video, state) => {
        video.style.transformOrigin = '0 0';
        video.style.transform = state.scale === 1
          ? ''
          : `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
      };
      const clampVideo = (video, state) => {
        const width = video.offsetWidth || 1;
        const height = video.offsetHeight || 1;
        state.x = clamp(state.x, width * (1 - state.scale), 0);
        state.y = clamp(state.y, height * (1 - state.scale), 0);
        return state;
      };
      const resetVideo = (video) => {
        transforms.delete(video);
        applyVideo(video, { scale: 1, x: 0, y: 0 });
      };
      /** 同一个 `<video>` 在换文件时会被复用：状态按 `src` 记，换了就从头开始 */
      const srcOf = (video) => video.currentSrc || video.getAttribute('src') || '';

      let gesture = null;
      let moveAttached = false;

      const onTouchMove = (event) => {
        if (gesture === null) return;
        // 双指中抬起一指：这一轮结束，剩下那根不去当平移（视频控件条要留给原生）
        if (event.touches.length < 2) {
          gesture = null;
          detachMove();
          return;
        }
        if (event.cancelable) event.preventDefault();
        const [a, b] = event.touches;
        const now = distance(a, b);

        if (gesture.kind === 'photo') {
          if (gesture.last > 0 && now > 0) {
            const deltaY = clamp(-100 * Math.log(now / gesture.last), -40, 40);
            // 只把**实际生效**的比例记进 last：一次事件最多 e^0.4 倍，快速捏合时剩下的
            // 差额留到下一次事件里补，不丢。
            gesture.last = gesture.last * Math.exp(-deltaY * 0.01);
            const center = midpoint(a, b);
            wheelZoom(gesture.scrollport, deltaY, center.x, center.y);
          }
          return;
        }

        const scale = clamp(gesture.startScale * (now / gesture.start), 1, VIDEO_MAX);
        const center = midpoint(a, b);
        const ratio = scale / gesture.startScale;
        // 锚点用元素本地坐标：屏幕坐标要减去元素盒子的布局原点（ox/oy），否则画面会随着
        // 捏合方向漂走（视频上方还有页签条，偏移能有几十像素）。
        const state = {
          scale,
          x: center.x - gesture.ox - ratio * gesture.anchorX,
          y: center.y - gesture.oy - ratio * gesture.anchorY,
          src: gesture.src,
        };
        clampVideo(gesture.element, state);
        transforms.set(gesture.element, state);
        applyVideo(gesture.element, state);
      };

      const attachMove = () => {
        if (moveAttached) return;
        moveAttached = true;
        document.addEventListener('touchmove', onTouchMove, { passive: false });
      };
      const detachMove = () => {
        if (!moveAttached) return;
        moveAttached = false;
        try { document.removeEventListener('touchmove', onTouchMove, { passive: false }); } catch { /* 忽略 */ }
      };

      const onTouchStart = (event) => {
        if (gesture !== null) return;
        if (event.touches.length !== 2) return;
        const media = mediaNear(event.touches) ?? mediaOf(event.target);
        if (media === null) return;
        // 这一击归我们：否则浏览器会去缩整页
        if (event.cancelable) event.preventDefault();
        const [a, b] = event.touches;
        if (media.kind === 'photo') {
          gesture = { kind: 'photo', scrollport: media.scrollport, last: distance(a, b) };
          attachMove();
          return;
        }
        const video = media.element;
        const src = srcOf(video);
        let known = transforms.get(video);
        if (known === undefined || known.src !== src) known = { scale: 1, x: 0, y: 0, src };
        const rect = video.getBoundingClientRect();
        const center = midpoint(a, b);
        gesture = {
          kind: 'video',
          element: video,
          src,
          start: distance(a, b) || 1,
          startScale: known.scale,
          startX: known.x,
          startY: known.y,
          // 元素盒子的布局原点 = 当前 rect 减去自己写进去的平移
          ox: rect.left - known.x,
          oy: rect.top - known.y,
          anchorX: center.x - (rect.left - known.x) - known.x,
          anchorY: center.y - (rect.top - known.y) - known.y,
        };
        attachMove();
      };

      const onTouchEnd = (event) => {
        if (gesture === null) return;
        if (event.touches.length >= 2) return;
        if (gesture.kind === 'video') {
          const state = transforms.get(gesture.element);
          if (state !== undefined && state.scale < 1.02) resetVideo(gesture.element);
        }
        gesture = null;
        detachMove();
      };

      document.addEventListener('touchstart', onTouchStart, { passive: false });
      document.addEventListener('touchend', onTouchEnd);
      document.addEventListener('touchcancel', onTouchEnd);
      return () => {
        detachMove();
        try { document.removeEventListener('touchstart', onTouchStart, { passive: false }); } catch { /* 忽略 */ }
        try { document.removeEventListener('touchend', onTouchEnd); } catch { /* 忽略 */ }
        try { document.removeEventListener('touchcancel', onTouchEnd); } catch { /* 忽略 */ }
      };
    }

    /**
     * 「新会话默认权限」小胶囊。
     *
     * DSH 自己的权限选择器只在**已经有会话投影**时出现，所以新建会话时选不了写权限
     * （用户看到的就是「只有模型选择」）。这里在输入区加一个小胶囊，读写
     * `/__remote_access__/permission`：它落到宿主 settings 的 `permission.defaultPreset`，
     * 对**接下来创建的每个会话**生效。已有会话里 DSH 自己的选择器仍在，两者互不覆盖：
     * 这个胶囊写默认值，那个写当前会话。
     *
     * 端点不存在（老宿主）或未授权时，胶囊自动不出现。
     */
    /**
     * Geometry audit (ticket 01): open the remote page with `?ra=audit`, wait for the layout,
     * and the page posts its own DOM rects + scroll widths to the host, which writes one JSON
     * file per run. No console, no desktop browser, no credentials.
     */
    function startPageAudit() {
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.get('ra') !== 'audit') return;
        setTimeout(() => {
          try {
            const nodes = [];
            for (const el of document.querySelectorAll('body *')) {
              if (nodes.length >= 800) break;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              const cs = getComputedStyle(el);
              if (cs.visibility === 'hidden') continue;
              const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
              const slot = el.getAttribute('data-slot');
              nodes.push({
                selector: el.tagName.toLowerCase()
                  + (el.id ? `#${el.id}` : '')
                  + (slot ? `[data-slot="${slot}"]` : '')
                  + (cls ? `.${cls}` : ''),
                rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                overflowX: cs.overflowX,
              });
            }
            const payload = {
              url: location.pathname,
              mode: document.documentElement.getAttribute('data-ra-layout'),
              tier: document.documentElement.getAttribute('data-ra-tier'),
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              scrollWidth: document.scrollingElement ? document.scrollingElement.scrollWidth : 0,
              at: new Date().toISOString(),
              nodes,
            };
            fetch('/__remote_access__/audit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            }).then((res) => res.json()).then((json) => {
              try { console.info('DSH audit saved', json?.file || json); } catch { /* 忽略 */ }
            }).catch(() => { /* 审计失败不影响页面 */ });
          } catch { /* 采集失败不影响页面 */ }
        }, 1500);
      } catch { /* 没有 window.location 就不跑 */ }
    }

    function startPermissionChip(ctx) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
      const path = '/__remote_access__/permission';
      let stopped = false;
      let options = [];
      let current = '';
      let chip = null;
      let menu = null;
      let timer = null;
      let loading = false;

      const doc = document;

      const nameOf = (value) => {
        const builtin = {
          'read-only': 'Read-only',
          'workspace-write': 'Workspace write',
          'danger-full-access': 'Full access',
          auto: 'Auto',
          custom: 'Custom',
        };
        if (builtin[value]) return builtin[value];
        const hit = options.find((option) => option.value === value);
        return hit && hit.name ? hit.name : value;
      };

      const SHIELD_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M8 1.8 13.2 3.6v4.1c0 3.2-2.2 5.7-5.2 6.5-3-.8-5.2-3.3-5.2-6.5V3.6L8 1.8Z"/></svg>';

      const labelChip = () => {
        // 没有值就别挂一颗写着 "…" 的胶囊：端点不可用（例如宿主配置里的默认预设
        // 不认识）时，那行文字只会被当成坏掉的 UI。ensureChip 也会因此不创建它。
        if (!chip || !current) return;
        // 把它写成「默认值」而不是「当前权限」：它改的是下一次会话的开局，
        // 不是眼前这一条会话；官方的会话切换器在电脑档另行提供。
        const phone = doc.documentElement.getAttribute('data-ra-layout') === 'phone';
        // 手机档用图标按钮，塞进输入区左侧工具行：文字胶囊会另占底部一行，
        // 把输入框整体顶高。桌面档空间够，保留文字。
        if (phone) {
          chip.innerHTML = SHIELD_SVG;
          chip.setAttribute('aria-label', `Default permission: ${nameOf(current)}`);
        } else {
          chip.textContent = `Default: ${nameOf(current)}`;
          chip.removeAttribute('aria-label');
        }
        chip.title = `Default permission for new sessions: ${nameOf(current)}`;
      };

      const removeChip = () => {
        try { chip?.remove(); } catch { /* 忽略 */ }
        chip = null;
      };

      async function load() {
        if (stopped || loading) return;
        loading = true;
        try {
          const res = await window.fetch(path, { cache: 'no-store', headers: { accept: 'application/json' } });
          if (!res.ok) {
            // 未授权（还没解锁）/ 老宿主没有这个端点 / 宿主服务不可用 → 这颗胶囊没有意义。
            // 其它错误（例如宿主预设配置坏了导致的 500）不清掉已经读到的值：页面再可见时还会重试。
            if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 503) {
              removeChip();
              current = '';
            }
            return;
          }
          const data = await res.json();
          if (!data?.ok || !Array.isArray(data.options)) return;
          options = data.options;
          current = String(data.current ?? '');
          labelChip();
          ensureChip();
        } catch {
          /* 网络错误先留着胶囊，下一轮再试 */
        } finally {
          loading = false;
        }
      }

      function closeMenu() {
        if (!menu) return;
        try { menu.remove(); } catch { /* 忽略 */ }
        menu = null;
        doc.removeEventListener('click', onOutside, true);
        doc.removeEventListener('keydown', onKey, true);
      }

      function onOutside(event) {
        if (menu && !menu.contains(event.target) && event.target !== chip) closeMenu();
      }

      function onKey(event) {
        if (event.key === 'Escape') closeMenu();
      }

      async function choose(value) {
        if (!value || value === current) { closeMenu(); return; }
        closeMenu();
        try {
          // 写：走 DSH 自己的 Remote settings（与官方设置页同一条路；本插件的 inject 已声明
          // remote.settings）。宿主端直接 settings.update 会撞 "HMR transactions cannot be nested"。
          const settings = ctx?.remote?.settings;
          if (settings && typeof settings.describe === 'function' && typeof settings.mutate === 'function') {
            const view = await settings.describe();
            const envelope = view && typeof view === 'object' && view.value && typeof view.value === 'object' ? view.value : view;
            const ns = (envelope?.namespaces ?? []).find((entry) => entry.ns === 'permission');
            const revision = Number.isInteger(ns?.revision) ? ns.revision : undefined;
            const response = await settings.mutate('permission', [{ op: 'set', path: ['defaultPreset'], value }], revision);
            if (!response?.ok) throw new Error(response?.error ?? 'settings mutate failed');
            current = value;
            labelChip();
            return;
          }
          // 兜底：本插件端点（老宿主或没有 Remote settings 的页面）
          const res = await window.fetch(path, {
            method: 'POST',
            cache: 'no-store',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ defaultPreset: value }),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
          current = value;
          labelChip();
        } catch (err) {
          try { console.error('[remote-access] Could not set the default permission preset', err); } catch { /* 忽略 */ }
          // 失败时把胶囊上的文字改回去，别让界面停在用户以为已经生效的状态
          labelChip();
        }
      }

      function openMenu() {
        if (menu) { closeMenu(); return; }
        if (!options.length) return;
        menu = doc.createElement('div');
        menu.setAttribute('role', 'menu');
        Object.assign(menu.style, {
          position: 'fixed',
          zIndex: '90',
          minWidth: '190px',
          padding: '4px',
          display: 'flex',
          flexDirection: 'column',
          gap: '2px',
          borderRadius: '10px',
          border: '1px solid rgba(127,127,127,.35)',
          background: 'var(--dsw-alias-bg-base, #17181c)',
          color: 'var(--dsw-alias-label-primary, inherit)',
          boxShadow: '0 12px 32px rgba(0,0,0,.35)',
        });
        for (const option of options.filter((entry) => entry.value !== 'auto' && entry.value !== 'custom')) {
          const item = doc.createElement('button');
          item.type = 'button';
          item.textContent = nameOf(option.value);
          if (option.description) item.title = option.description;
          Object.assign(item.style, {
            textAlign: 'left',
            padding: '8px 10px',
            borderRadius: '7px',
            border: '0',
            background: option.value === current ? 'rgba(127,127,127,.18)' : 'transparent',
            color: 'inherit',
            font: 'inherit',
            cursor: 'pointer',
          });
          item.addEventListener('click', (event) => { event.stopPropagation(); choose(option.value); });
          menu.appendChild(item);
        }
        doc.body.appendChild(menu);
        const rect = chip.getBoundingClientRect();
        const width = menu.offsetWidth || 190;
        const height = menu.offsetHeight || 0;
        menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
        menu.style.top = `${Math.max(8, rect.top - height - 8)}px`;
        // 下一拍再挂「点外面关闭」，否则这次点击会立刻把菜单关掉
        setTimeout(() => {
          if (stopped || !menu) return;
          doc.addEventListener('click', onOutside, true);
          doc.addEventListener('keydown', onKey, true);
        }, 0);
      }

      function ensureChip() {
        if (stopped) return;
        // 值还没读到时不要先挂一颗空的：那正是真机上 "Permissions: …" 的来源。
        if (!current) { removeChip(); return; }
        // 只在「新会话」里出现：它设的是下一次会话的开局，进了会话就没有作用。
        // 会话里还留着它会误导（像是当前会话的权限），而且手机档会挤掉模型名 ——
        // 实测 412 的会话里，30px 的盾牌把模型标签压成了图标。
        const draft = !!doc.querySelector('[data-slot="conversation.hero.brand.mark"]');
        if (!draft) { removeChip(); return; }
        // 一个场景只留一个权限入口：官方 picker 在场时插件不挂第二颗；
        // 官方 picker 不在场的场合（手机档、还没选工作区的草稿）才由这颗胶囊补位，
        // 让「默认权限」在聊天里就能改，而不是非要去设置页。
        const official = doc.querySelector('[data-slot="conversation.input.permission"] button');
        if (official && official.getBoundingClientRect().width > 0) { removeChip(); return; }
        const composer = doc.querySelector('[data-slot="conversation.composer.bar"]');
        if (!composer) { removeChip(); return; }
        if (!chip) {
          chip = doc.createElement('button');
          chip.type = 'button';
          chip.setAttribute('data-ra-permission', '');
          Object.assign(chip.style, {
            fontSize: '12px',
            lineHeight: '18px',
            padding: '3px 8px',
            margin: '0 6px',
            borderRadius: '8px',
            border: '1px solid rgba(127,127,127,.35)',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            opacity: '0.85',
            alignSelf: 'center',
          });
          chip.addEventListener('click', (event) => { event.stopPropagation(); openMenu(); });
          labelChip();
        }
        const phone = doc.documentElement.getAttribute('data-ra-layout') === 'phone';
        if (phone !== !!chip.querySelector('svg')) labelChip();
        // 无论手机还是电脑，都塞进左侧工具行（加号旁边）：这里只占一行里的一点宽度，
        // 不会在输入框下方再起一行、把输入区顶高。官方 picker 出现时整颗胶囊会被移除。
        const tools = composer.querySelector('[class*="_tools"]');
        if (tools) {
          if (chip.parentElement !== tools) tools.appendChild(chip);
          return;
        }
        const model = doc.querySelector('[data-slot="conversation.input.model"]');
        if (model && model.parentElement) {
          if (chip.parentElement !== model.parentElement) model.parentElement.insertBefore(chip, model);
          return;
        }
        if (chip.parentElement !== composer) composer.appendChild(chip);
      }

      load();
      ensureChip();
      timer = typeof window.setInterval === 'function' ? window.setInterval(() => { ensureChip(); }, 1500) : null;
      const onVisible = () => { if (doc.visibilityState === 'visible') { ensureChip(); load(); } };
      doc.addEventListener('visibilitychange', onVisible);

      return () => {
        stopped = true;
        if (timer) window.clearInterval(timer);
        doc.removeEventListener('visibilitychange', onVisible);
        closeMenu();
        removeChip();
      };
    }

    /**
     * 底部统计：compact 上四颗胶囊整条隐藏，收进输入区工具行的一枚图标。
     * 浮层里的文字直接读那四颗胶囊的可见文本 —— 它们还在 DOM 里，只是被 CSS 藏了；
     * 不去复制 DSH 的状态，也不碰它的弹窗。
     */
    function startStatsButton(ctx) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
      const doc = document;
      let stopped = false;
      let button = null;
      let pop = null;
      let timer = null;

      const dock = () => doc.querySelector('[data-composer-dock]');
      const hostRow = () => {
        // 会话头部比输入区工具行更宽裕：放这里就不会把模型名挤成图标。
        const header = doc.querySelector('[data-slot="conversation.header"]');
        if (header) {
          const actions = header.querySelector('[class*="_headerActions"]');
          if (actions) return actions;
          return header.querySelector('header') || header;
        }
        const composer = doc.querySelector('[data-slot="conversation.composer.bar"]');
        return composer ? composer.querySelector('[class*="_tools"]') : null;
      };
      const rowsFromDock = () => {
        const node = dock();
        if (!node) return [];
        return [...node.querySelectorAll('button')]
          .map((b) => (b.textContent || '').replace(/\s+/g, ' ').replace(/\s*·\s*/g, ' · ').trim())
          .filter(Boolean);
      };

      const close = () => { if (pop) pop.removeAttribute('data-open'); };

      const open = () => {
        if (!pop) {
          pop = doc.createElement('div');
          pop.id = 'dsh-ra-stats-pop';
          pop.setAttribute('role', 'dialog');
          pop.setAttribute('aria-label', 'Session statistics');
          doc.body.appendChild(pop);
        }
        const rows = rowsFromDock();
        if (rows.length === 0) { close(); return; }
        pop.textContent = '';
        for (const line of rows) {
          const row = doc.createElement('div');
          row.className = 'dsh-ra-stats-row';
          row.textContent = line;
          pop.appendChild(row);
        }
        pop.setAttribute('data-open', '');
        pop.style.bottom = '84px';
        // 浮层挂在 body 上，而主题变量定义在页面子树里 —— 之前是白底白字，框是空的。
        // 从按钮（在主题里）读一次解析后的颜色，写到内联样式上。
        try {
          if (button) {
            const cs = getComputedStyle(button);
            const layer2 = (cs.getPropertyValue('--dsw-alias-bg-layer-2') || '').trim();
            const layer1 = (cs.getPropertyValue('--dsw-alias-bg-layer-1') || '').trim();
            const fg = (cs.getPropertyValue('--dsw-alias-label-primary') || '').trim();
            // `--dsw-alias-bg-elevated` 在这个版本里没有定义，曾回退成白底白字。
            const bg = layer2 || layer1;
            if (bg) pop.style.background = bg;
            if (fg) pop.style.color = fg;
          }
        } catch { /* 忽略 */ }
      };

      const onDocPointer = (event) => {
        if (!pop || !pop.hasAttribute('data-open')) return;
        if (pop.contains(event.target)) return;
        if (button && button.contains(event.target)) return;
        close();
      };
      const onKey = (event) => { if (event.key === 'Escape') close(); };

      const remove = () => {
        close();
        try { button?.remove(); } catch { /* 忽略 */ }
        button = null;
      };

      const ensure = () => {
        if (stopped) return;
        const phone = doc.documentElement.getAttribute('data-ra-layout') === 'phone';
        if (!phone) { remove(); return; }
        const host = hostRow();
        // 只有真的有统计可看时才挂按钮：新会话里 dock 也在，但里面是空的。
        if (!host || rowsFromDock().length === 0) { remove(); return; }
        if (!button) {
          button = doc.createElement('button');
          button.type = 'button';
          button.setAttribute('data-ra-stats', '');
          button.setAttribute('aria-label', 'Session statistics');
          button.title = 'Session statistics';
          button.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3 13V8"/><path d="M8 13V4"/><path d="M13 13V10"/></svg>';
          button.addEventListener('click', (event) => {
            event.preventDefault();
            if (pop && pop.hasAttribute('data-open')) close();
            else open();
          });
          doc.addEventListener('pointerdown', onDocPointer, true);
          doc.addEventListener('keydown', onKey);
        }
        if (button.parentElement !== host) host.appendChild(button);
      };

      ensure();
      timer = window.setInterval(ensure, 1500);
      const onVisible = () => { if (doc.visibilityState === 'visible') ensure(); };
      doc.addEventListener('visibilitychange', onVisible);

      return () => {
        stopped = true;
        if (timer) window.clearInterval(timer);
        doc.removeEventListener('visibilitychange', onVisible);
        doc.removeEventListener('pointerdown', onDocPointer, true);
        doc.removeEventListener('keydown', onKey);
        close();
        try { pop?.remove(); } catch { /* 忽略 */ }
        pop = null;
        remove();
      };
    }

    /**
     * 「UI 设置」控制器：只把**外观 / 字号**投影到远程页面的本页 DOM。
     * 另外三项在 DSH 0.2.1 上只提供「写宿主设置」的入口，而本插件不写任何别的配置，
     * 所以它们跟随电脑设置（设置页状态行会写明）。
     */
    function startUiSettingsController(ctx, store) {
      const noop = () => {};
      if (typeof document === 'undefined') return noop;
      let remote = false;
      try { remote = ctx?.remote?.$host?.isLoopback === false; } catch { remote = false; }
      if (!remote) return noop;

      let stopped = false;
      const offs = [];

      function apply() {
        if (stopped) return;
        const snap = store.getSnapshot();
        if (snap.status !== 'ready') return;
        const config = snap.value ?? {};
        try { projectThemeLocal(ctx, config.remoteTheme); } catch { /* 忽略 */ }
        try { projectFontSizeLocal(ctx, config.remoteFontSize); } catch { /* 忽略 */ }
        publishUiStatus({
          applied: ['Appearance', 'Font size'],
          pending: [],
          skipped: ['Work steps display', 'Show code work view', 'Performance & usage'],
          localOnly: true,
        });
      }

      try { offs.push(store.subscribe(apply)); } catch { /* 忽略 */ }
      // 桌面端改主题也会广播 theme/change，官方 presenter 会先套宿主主题；
      // 本页的远程外观必须在它之后重新投影一次，否则手机上会瞬间跟着电脑变。
      try { offs.push(ctx.on('theme/change', () => apply())); } catch { /* 忽略 */ }
      const onVisible = () => { if (document.visibilityState === 'visible') apply(); };
      document.addEventListener('visibilitychange', onVisible);
      offs.push(() => document.removeEventListener('visibilitychange', onVisible));

      apply();

      return () => {
        stopped = true;
        for (const off of offs) {
          try { off(); } catch { /* 忽略 */ }
        }
        uiStatus = null;
      };
    }

    return {
      // 服务必须声明才能访问，否则属性访问会抛 "... without inject"。
      // remote.settings：本插件自己的配置**不用**它（只读写本用户 JSON），
      // 但「默认权限」这一项是 DSH 自己的设置，官方入口就是它。
      inject: ['slots', 'remote', 'remote.settings'],
      apply(ctx) {
        // 所有配置读写都走本插件自己的端点（唯一数据源：本用户 JSON）。
        // 不用 ctx.configForms / ctx.remote.settings —— 它们读写的是共享 profile。
        const store = createConfigStore();

        // 远程页面才有布局改造；本机页面这里直接是个空清理函数（「不动本地」的开关就在这一行）
        const stopLayout = startLayoutController(ctx, store);
        const stopUi = startUiSettingsController(ctx, store);
        // 反过来：只有本机页面才上报窗口可见性（安卓外壳靠它决定要不要弹通知）
        const stopPresence = startPresenceReporter(ctx);
        // 手机几何审计：URL 带 ?ra=audit 时采一次
        try { if (ctx?.remote?.$host?.isLoopback === false) startPageAudit(); } catch { /* 忽略 */ }
        // 输入区的「默认权限」胶囊：新会话没有会话投影时也能先定写权限
        const stopChip = startPermissionChip(ctx);
        const stopStats = startStatsButton(ctx);
        // 远程页面上的 127.0.0.1 链接：交给宿主的镜像入口打开
        const stopLoopLinks = startLoopbackLinks(ctx);
        // 手机上的双指缩放：预览里的照片与视频
        const stopMediaZoom = startMediaZoom(ctx);
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => stopLayout);
          if (typeof ctx.effect === 'function') ctx.effect(() => () => { stopLayout(); stopUi(); stopPresence(); stopChip(); stopStats(); stopLoopLinks(); stopMediaZoom(); });
        } catch { /* 忽略 */ }

        function Panel() {
          const [snap, setSnap] = React.useState(() => store.getSnapshot());
          const [draft, setDraft] = React.useState(null);
          const [status, setStatus] = React.useState('');
          const [busy, setBusy] = React.useState(false);
          // 「UI 设置」「缓存」是两层可折叠的下一级菜单，默认都收起
          const [groupsOpen, setGroupsOpen] = React.useState({});
          const toggleGroup = (id) => setGroupsOpen((open) => ({ ...open, [id]: open[id] !== true }));
          const cacheOpen = groupsOpen.cache === true;
          const revisionRef = React.useRef(snap.revision);

          const isLocal = (() => {
            try { return ctx.remote?.$host?.isLoopback === true; } catch { return false; }
          })();
          // 本机页面显示全部；远程页面只留外观 / 缓存 / 通知（宿主对同一组键做同一个白名单）
          const visibleFields = (list) => (isLocal ? list : list.filter((field) => !HOST_ONLY_KEYS.has(field.key)));
          const source = snap.value;

          /**
           * 页脚那句自检：本页跑的是哪一份客户端代码，以及电脑那边的通知接口在不在。
           *
           * 只在远程页面探一次（本机页面不需要通知，也不该去打这个端点）。
           * 这是「为什么手机上没弹通知」这类问题最省事的答案：代码旧了 / 宿主旧了 / 开关关了，
           * 三种原因在这里一眼能分开 —— 不必再让人去猜是网络还是插件。
           */
          const [linkNote, setLinkNote] = React.useState('');
          React.useEffect(() => {
            if (isLocal || typeof window.fetch !== 'function') return undefined;
            let alive = true;
            (async () => {
              try {
                const res = await window.fetch('/__remote_access__/notify?wait=0', { cache: 'no-store' });
                if (!alive) return;
                if (res.status === 404) {
                  setLinkNote('The desktop plugin does not have the notification API yet (only from 1.3.1) → update the plugin and restart DSH');
                  return;
                }
                if (res.status === 401 || res.status === 403) {
                  setLinkNote('The notification API needs re-unlocking: refresh this page and re-enter the access password');
                  return;
                }
                const data = await res.json().catch(() => null);
                if (!alive) return;
                if (!res.ok || data === null) {
                  setLinkNote(`Notification API returned HTTP ${res.status}`);
                  return;
                }
                const host = data.enabled === false
                  ? '"Notify phone on questions" is turned off on the desktop'
                  : 'The desktop plugin supports question notifications ✓';
                // 外壳自报的那份通知环境（它每次轮询都会带一份上来）。
                // 「通知发了却不弹横幅」这种问题发生在手机那一端，宿主看不见 —— 这行字就是答案。
                // 这里**不打勾**：「通道=高」只是必要条件，厂商那层（小米的「后台弹出界面」等）
                // 系统不交给应用判断；打了勾反而会让人以为万事俱备。
                const phone = data.phone;
                let phoneNote = '';
                if (phone && phone.app) {
                  const bannerOk = phone.notifications && phone.importance >= 4;
                  const finishOk = phone.notifications && (phone.importanceFinish ?? 0) >= 4;
                  const parts = [
                    `Notifications ${phone.notifications ? 'on' : 'off'}`,
                    `Question channel=${phone.importance}${bannerOk ? '' : ' (no banner)'}`,
                  ];
                  // 「任务结束」是单独一条通道，重要性也分开报（老 APK 不带这个字段，就只说提问那条）
                  if (phone.importanceFinish !== undefined) {
                    parts.push(`Finish channel=${phone.importanceFinish}${finishOk ? '' : ' (no banner)'}`);
                  }
                  phoneNote = ` · Phone app ${phone.app}: ${parts.join(', ')}`;
                }
                setLinkNote(host + phoneNote);
              } catch {
                if (alive) setLinkNote('Cannot read the plugin status from the desktop');
              }
            })();
            return () => { alive = false; };
          }, [isLocal]);

          React.useEffect(() => {
            const off = store.subscribe(() => setSnap(store.getSnapshot()));
            // 补偿订阅之前已经完成的那次加载：否则「加载比组件挂载还快」时页面会停在 loading
            setSnap(store.getSnapshot());
            return off;
          }, []);

          /**
           * 「缓存」那一组的自检：只在手机上、且**展开这一组时**才去问一次宿主。
           * 默认收起 = 平时一个额外请求都不发；展开才 1 次（这条路径与通知自检同一套鉴权）。
           * 同一个端点带 `?reset=1` 就是「把流量账清零」—— 复现「退出重进还是大流量」时先清一次，
           * 再走一遍，回来看这一轮到底送出了多少。
           */
          const [cacheNote, setCacheNote] = React.useState('');
          const [cacheInfo, setCacheInfo] = React.useState(null);
          const [cacheBusy, setCacheBusy] = React.useState(false);
          const readCacheInfo = async (reset, alive) => {
            if (isLocal) {
              setCacheNote('Local pages do not go through this cache proxy; when this group is opened on the phone, these fields show what is actually in effect there');
              return;
            }
            if (typeof window.fetch !== 'function') return;
            if (reset) setCacheBusy(true);
            try {
              const res = await window.fetch(`/__remote_access__/cache${reset ? '?reset=1' : ''}`, { cache: 'no-store' });
              if (alive && !alive()) return;
              if (res.status === 404) {
                setCacheNote('The desktop plugin does not have the cache API yet (only from 1.3.8) → update the plugin and restart DSH');
                return;
              }
              if (res.status === 401 || res.status === 403) {
                setCacheNote('The cache API needs re-unlocking: refresh this page and re-enter the access password');
                return;
              }
              const data = await res.json().catch(() => null);
              if (alive && !alive()) return;
              if (!res.ok || data === null) {
                setCacheNote(`Cache API returned HTTP ${res.status}`);
                return;
              }
              const policy = data.policy ?? {};
              const stats = data.stats ?? {};
              const head = policy.enabled === false
                ? 'Phone-side caching is turned off on the desktop'
                : `content-addressed immutable · no validator ${policy.ttlMinutes} min · ` +
                  `Probe ${policy.probe === false ? 'off' : 'on'}`;
              const traffic = data.traffic ?? null;
              const trafficText = traffic
                ? ` · sent this round ${humanBytes(traffic.totalOut)} (of which uncached ${humanBytes(traffic.uncachedOut)})` +
                  `、WebSocket ${humanBytes(traffic.wsOut)}`
                : '';
              setCacheNote(`${head} · this session 304 ${stats.notModified ?? 0} times / small assets ${stats.inline ?? 0} / probes ${stats.probe ?? 0}${trafficText}`);
              setCacheInfo({ policy, stats, traffic, at: Date.now() });
            } catch {
              if (!alive || alive()) setCacheNote('Cannot read the cache status from the desktop');
            } finally {
              if (reset) setCacheBusy(false);
            }
          };
          React.useEffect(() => {
            if (!cacheOpen) return undefined;
            let alive = true;
            readCacheInfo(false, () => alive);
            return () => { alive = false; };
            // 只在「展开这一组」与「本机 ↔ 远程」切换时读一次（readCacheInfo 每次渲染都是新的，
            // 但它只读一次远端状态，不进 deps 才不会被自己反复触发）
          }, [cacheOpen, isLocal]);

          // 布局在「手机 ↔ 电脑」之间切换时（改了这一项、或横竖屏转了）让表单跟着重排
          const [, bumpLayout] = React.useState(0);
          React.useEffect(() => subscribeLayout(() => bumpLayout((n) => n + 1)), []);

          // 「UI 设置」的生效近况（只在这一组里显示一行小字）
          const [, bumpUi] = React.useState(0);
          React.useEffect(() => subscribeUiStatus(() => bumpUi((n) => n + 1)), []);

          React.useEffect(() => {
            if (revisionRef.current === snap.revision) return;
            revisionRef.current = snap.revision;
            setDraft(null);
          }, [snap.revision]);


          const current = draft ?? draftFrom(source);
          const setField = (key, value) => setDraft({ ...current, [key]: value });

          const onSave = async () => {
            // 先本地校验访问密码：Host 只认 4–12 位字母数字，不合规的值会被它丢掉。
            // 以前这里直接写盘 → 值被静默丢弃 → 用户以为设好了密码，手机上却撞见 DSH 那句英文 401。
            // 现在不合规就地拦下、说清规则，绝不写盘。
            const code = String(current.accessCode ?? '').trim();
            if (code && !ACCESS_CODE_RE.test(code)) {
              setStatus('Access password unchanged: only 4–12 letters or digits are accepted (no spaces or symbols).');
              return;
            }
            setBusy(true);
            setStatus('Saving…');
            try {
              const base = source ?? {};
              // 两侧都过一遍「decode → encode」再比：Host 的配置里可能压根没有某个键
              // （老配置 + 新字段），直接拿裸值比会把它当成「用户改过」而多写一次默认值。
              const baseView = draftFrom(base);
              const changed = {};
              for (const field of visibleFields(FIELDS)) {
                const next = encode(field, current[field.key]);
                const before = encode(field, baseView[field.key]);
                if (JSON.stringify(next) !== JSON.stringify(before)) changed[field.key] = next;
              }
              const count = Object.keys(changed).length;
              if (count === 0) {
                setStatus('No changes.');
                return;
              }
              const ops = Object.entries(changed).map(([key, value]) => ({ op: 'set', path: [key], value }));
              const accepted = await store.mutate(ops, snap.revision);
              if (accepted !== true) throw new Error('Write rejected (the config was changed elsewhere); click Reload and try again.');
              setDraft(null);
              setStatus(`Saved ${count} items.`);
            } catch (err) {
              try { console.error('[remote-access] Save failed', err); } catch { /* 忽略 */ }
              setStatus(`Save failed: ${err?.message ?? err}`);
            } finally {
              setBusy(false);
            }
          };

          const onReload = () => {
            setStatus('');
            setDraft(null);
            store.reload();
          };

          // 手机上一列排（标签在上、控件在下）：300px 宽的设置页塞不下「标签 + 输入框」两列。
          // 其余场合保持原来的两列，和 DSH 设置页其它条目一致。phoneLayoutNow() 读的是控制器
          // 打在 <html> 上的标记，所以判定与本插件真正施加的布局永远同一份。
          const phone = phoneLayoutNow();
          const rowStyle = phone
            ? {
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr)',
                gap: '4px',
                alignItems: 'stretch',
              }
            : {
                display: 'grid',
                gridTemplateColumns: 'minmax(84px, max-content) minmax(180px, 1fr)',
                gap: '8px 12px',
                alignItems: 'center',
              };
          const inputStyle = {
            width: '100%',
            boxSizing: 'border-box',
            padding: phone ? '9px 10px' : '4px 6px',
            font: 'inherit',
            // 手机上不写死字号：iOS 在 <16px 的输入框聚焦时会自动放大整页
            // （对象键顺序有意义：font 简写在先，fontSize 在后才能盖住它）
            fontSize: phone ? 16 : undefined,
            color: 'inherit',
            background: 'rgba(127,127,127,0.08)',
            border: '1px solid rgba(127,127,127,0.35)',
            borderRadius: phone ? 8 : 4,
          };
          const labelStyle = phone ? { fontSize: 13, opacity: 0.85 } : undefined;
          const buttonStyle = phone ? { minHeight: 40, padding: '8px 16px', borderRadius: 8 } : undefined;
          // 复选框在手机上是行首一个 44px 的方块，单指才好点
          const checkStyle = phone ? { width: 22, height: 22 } : undefined;

          // 分组：都是可折叠的下一级菜单，默认收起（手机上不能一进来就铺满屏）。
          // 标题上带「已改 N 项」，收起来也知道动过没有 —— 判据是「与出厂默认值不同」，
          // 布尔项要按布尔比（否则默认就开着的那几项会被算成「已改」）。
          const uiFields = visibleFields(FIELDS).filter((field) => field.group === 'ui');
          const cacheFields = visibleFields(FIELDS).filter((field) => field.group === 'cache');
          const changedCount = (fields) => fields.filter((field) => {
            const raw = current[field.key];
            const fallback = DEFAULTS[field.key];
            if (field.type === 'boolean') return (raw === true) !== (fallback === true);
            if (field.type === 'number') return Number(raw) !== Number(fallback);
            return String(raw ?? '') !== String(fallback ?? '');
          }).length;
          const uiChanged = changedCount(uiFields);
          const cacheChanged = changedCount(cacheFields);
          const groupStyle = {
            marginTop: phone ? 14 : 16,
            border: '1px solid rgba(127,127,127,0.3)',
            borderRadius: phone ? 10 : 8,
            padding: `0 ${phone ? 10 : 12}px ${phone ? 10 : 12}px`,
          };
          const groupHeaderStyle = {
            width: '100%',
            minHeight: phone ? 44 : undefined,
            padding: phone ? '12px 0' : '10px 0',
            textAlign: 'left',
            font: 'inherit',
            fontWeight: 600,
            color: 'inherit',
            background: 'none',
            border: 'none',
            cursor: 'pointer',
          };
          const groupHintStyle = { fontSize: 12, opacity: 0.7, margin: '0 0 8px' };
          const uiState = uiStatusNow();
          const uiHint = uiState
            ? uiState.pending.length > 0
              ? `Not wired into the official entry points yet: ${uiState.pending.join(', ')}`
              : uiState.localOnly
                ? `Applied on this page only: ${uiState.applied.join(', ') || 'none'}` +
                  (uiState.skipped.length > 0
                    ? `; ${uiState.skipped.join(', ')} follow the desktop settings from DSH 0.2.1 on (the official API only offers host writes; this plugin will not change your desktop for you)`
                    : '')
                : uiState.applied.length > 0
                  ? `Applied to this page: ${uiState.applied.join(', ')}`
                  : 'Nothing to apply on this page'
            : 'Takes effect on remote pages after saving (the local UI is unaffected)';

          const renderField = (field) => {
            const value = displayValue(field, current[field.key]);
            const common = {
              key: `${field.key}-i`,
              disabled: busy,
              style: inputStyle,
              onChange: (e) => setField(field.key, e.target.value),
            };
            let input;
            if (field.type === 'boolean') {
              input = h('input', {
                key: `${field.key}-i`,
                type: 'checkbox',
                checked: value === true,
                disabled: busy,
                style: checkStyle,
                onChange: (e) => setField(field.key, e.target.checked),
              });
            } else if (field.type === 'list') {
              input = h('textarea', {
                ...common,
                rows: 2,
                value,
                placeholder: field.placeholder,
                style: { ...inputStyle, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
              });
            } else if (field.type === 'select') {
              input = h(
                'select',
                { ...common, value: current[field.key] ?? '' },
                field.options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
              );
            } else if (field.type === 'password') {
              input = h('input', {
                ...common,
                type: 'password',
                autoComplete: 'new-password',
                value,
                placeholder: field.placeholder,
              });
            } else {
              input = h('input', {
                ...common,
                type: field.type === 'number' ? 'number' : 'text',
                value,
                placeholder: field.placeholder,
              });
            }
            return [
              h('div', { key: `${field.key}-l`, style: labelStyle }, field.label),
              input,
              field.hint
                ? h(
                    'div',
                    {
                      key: `${field.key}-h`,
                      style: { fontSize: 11, opacity: 0.55, lineHeight: 1.6, gridColumn: phone ? '1' : '2' },
                    },
                    field.hint,
                  )
                : null,
            ];
          };

          /**
           * 主区按「节」铺开：每节一个标题行，然后是该节的字段（标签 / 控件 / 一行小字说明）。
           * 版式与 DSH 设置页其它条目一致，宽屏两列、手机单列。
           */
          const renderSections = (fields) => {
            const out = [];
            let lastSection = '';
            for (const field of fields) {
              const section = field.section ?? '';
              if (section && section !== lastSection) {
                lastSection = section;
                out.push(
                  h(
                    'div',
                    {
                      key: `section-${section}`,
                      style: {
                        gridColumn: phone ? '1' : '1 / -1',
                        marginTop: out.length === 0 ? 0 : phone ? 14 : 16,
                        paddingBottom: 4,
                        borderBottom: '1px solid rgba(127,127,127,0.25)',
                        fontSize: 12,
                        fontWeight: 600,
                        opacity: 0.85,
                      },
                    },
                    section,
                  ),
                );
              }
              out.push(...renderField(field));
            }
            return out;
          };

          /** 一层可折叠的下一级菜单（UI 设置 / 缓存）：默认收起，标题带「已改 N 项」 */
          const renderGroup = (id, title, hint, fields, changed, extra) => h(
            'div',
            { key: `group-${id}`, style: groupStyle },
            h(
              'button',
              {
                type: 'button',
                style: groupHeaderStyle,
                'aria-expanded': groupsOpen[id] === true ? 'true' : 'false',
                onClick: () => toggleGroup(id),
              },
              `${groupsOpen[id] === true ? '▾' : '▸'} ${title}${changed > 0 ? ` (${changed} changed)` : ''}`,
            ),
            h('div', { style: groupHintStyle }, hint),
            groupsOpen[id] === true ? h('div', { style: rowStyle }, fields.flatMap(renderField)) : null,
            groupsOpen[id] === true ? extra : null,
          );

          /**
           * 「缓存」那一组展开后的三块（自上而下）：
           *   1. 生效策略 —— 一条一条对上，不必去翻配置文件；
           *   2. 本次会话计数 —— `304` 就是省下来的重传次数；
           *   3. 本轮流量账 —— 按 URL 排字节（组合包那类「DSH 自己发 immutable」的响应看不见缓存计数，
           *      只能靠字节数），配「刷新 / 清零本轮统计」。
           * 版式与设置页其它条目一致：左标签、右等宽数字；窄屏单列也不挤。
           */
          const cachePolicy = cacheInfo?.policy ?? null;
          const cacheCounters = cacheInfo?.stats ?? null;
          const cacheTraffic = cacheInfo?.traffic ?? null;
          const blockStyle = { marginTop: 12, paddingTop: 10, borderTop: '1px solid rgba(127,127,127,0.25)' };
          const blockTitleStyle = { fontSize: 12, fontWeight: 600, opacity: 0.9, margin: '0 0 6px' };
          const statRowStyle = {
            display: 'grid',
            gridTemplateColumns: phone ? 'minmax(88px, max-content) minmax(0, 1fr)' : 'minmax(112px, max-content) minmax(0, 1fr)',
            gap: '1px 10px',
            fontSize: 12,
            lineHeight: 1.75,
          };
          const statLabelStyle = { opacity: 0.62 };
          const statValueStyle = { fontVariantNumeric: 'tabular-nums', wordBreak: 'break-word' };
          const flagText = (on, off) => (on ? 'on · active' : `off · ${off}`);
          const statRow = (label, value) =>
            h(
              'div',
              { key: `stat-${label}`, style: statRowStyle },
              h('span', { style: statLabelStyle }, label),
              h('span', { style: statValueStyle }, value),
            );
          const trafficGrid = { display: 'grid', gridTemplateColumns: '68px 40px minmax(0, 1fr)', gap: '2px 8px' };

          const cacheExtra = h(
            'div',
            { style: { fontSize: 12 } },
            // ---- 生效策略
            h(
              'div',
              { style: blockStyle },
              h('div', { style: blockTitleStyle }, 'Effective policy'),
              statRow('Content-addressed assets', 'immutable (not refetched for a year)'),
              statRow('Other static assets', cachePolicy ? `${cachePolicy.ttlMinutes} min (serve stale first, revalidate in the background)` : '—'),
              statRow('Revalidation', cachePolicy ? (cachePolicy.probe === false ? 'Length + type' : 'First/last 64 KB chunk fingerprints') : '—'),
              statRow('no-store large media', cachePolicy ? flagText(cachePolicy.overrideNoStore, 'Respect upstream') : '—'),
              statRow('Whole-range requests', cachePolicy ? flagText(cachePolicy.overrideRange, 'Pass 206 through as-is') : '—'),
              statRow('Body to disk', cachePolicy && cachePolicy.storesOnHost === false ? 'Not on host disk (zero bytes)' : '—'),
            ),
            // ---- 本次会话计数
            h(
              'div',
              { style: blockStyle },
              h('div', { style: blockTitleStyle }, 'This session'),
              statRow('304 (zero bytes)', cacheCounters ? `${cacheCounters.notModified} times` : '—'),
              statRow('Small-asset buffer', cacheCounters ? `${cacheCounters.inline} times` : '—'),
              statRow('Chunk probes', cacheCounters ? `${cacheCounters.probe} times (${cacheCounters.probeFail} failed)` : '—'),
              statRow('no-store overrides', cacheCounters ? `${cacheCounters.override ?? 0} times` : '—'),
            ),
            // ---- 本轮流量账
            h(
              'div',
              { style: blockStyle },
              h('div', { style: blockTitleStyle }, 'Traffic this round (bytes by URL)'),
              ...(cacheTraffic
                ? [
                    h(
                      'div',
                      { key: 'traffic-total', style: { ...statRowStyle, marginBottom: 6 } },
                      h('span', { style: statLabelStyle }, 'Sent / received'),
                      h(
                        'span',
                        { style: statValueStyle },
                        `${humanBytes(cacheTraffic.totalOut)} / ${humanBytes(cacheTraffic.totalIn)}` +
                          `  of which uncached ${humanBytes(cacheTraffic.uncachedOut)}` +
                          `　WebSocket ${humanBytes(cacheTraffic.wsOut)} / ${humanBytes(cacheTraffic.wsIn)}`,
                      ),
                    ),
                    h(
                      'div',
                      {
                        key: 'traffic-head',
                        style: {
                          ...trafficGrid,
                          fontSize: 11,
                          opacity: 0.55,
                          borderBottom: '1px solid rgba(127,127,127,0.25)',
                          paddingBottom: 3,
                          marginBottom: 3,
                        },
                      },
                      h('span', { style: { textAlign: 'right' } }, 'Sent'),
                      h('span', { style: { textAlign: 'right' } }, 'Count'),
                      h('span', null, 'URL'),
                    ),
                    ...cacheTraffic.top.slice(0, 6).map((row) => {
                      const uncached = row.hits - row.cached;
                      return h(
                        'div',
                        { key: `row-${row.key}`, style: { marginBottom: row.reason ? 4 : 0 } },
                        h(
                          'div',
                          { style: { ...trafficGrid, fontVariantNumeric: 'tabular-nums', lineHeight: 1.6 } },
                          h('span', { style: { textAlign: 'right' } }, humanBytes(row.out)),
                          h('span', { style: { textAlign: 'right', opacity: uncached > 0 ? 0.95 : 0.6 } }, String(row.hits)),
                          h(
                            'span',
                            { style: { wordBreak: 'break-all', opacity: 0.9 } },
                            row.key,
                            uncached > 0 ? `  (${uncached} uncached → will be re-sent next time)` : null,
                          ),
                        ),
                        row.reason
                          ? h(
                              'div',
                              { style: { fontSize: 11, opacity: 0.55, paddingLeft: phone ? 0 : 116 } },
                              `Reason: ${row.reason}`,
                            )
                          : null,
                      );
                    }),
                  ]
                : [h('div', { key: 'traffic-none', style: statRowStyle }, h('span', { style: statLabelStyle }, cacheNote || '—'))]),
              !isLocal
                ? h(
                    'div',
                    { style: { marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' } },
                    h(
                      'button',
                      { type: 'button', style: buttonStyle, disabled: cacheBusy || busy, onClick: () => readCacheInfo(false, null) },
                      cacheBusy ? 'Loading…' : 'Refresh',
                    ),
                    h(
                      'button',
                      { type: 'button', style: buttonStyle, disabled: cacheBusy || busy, onClick: () => readCacheInfo(true, null) },
                      cacheBusy ? 'Working…' : 'Reset this round',
                    ),
                  )
                : null,
              !isLocal
                ? h(
                    'div',
                    { style: { marginTop: 6, fontSize: 11, opacity: 0.55, lineHeight: 1.7 } },
                    'How to use: tap Reset this round → fully quit the app (swipe it away from recents) → reopen it; what you see here is the real usage for that round.' +
                      'Live polling (such as the audio spectrum) and session channels (the RPC that chat images use) are outside what the cache covers, so large numbers there are normal.',
                  )
                : null,
            ),
          );

          // 分组之外的都排在主区（缓存与 UI 设置都收在各自的下一级菜单里）
          const mainRows = renderSections(visibleFields(FIELDS).filter((field) => !field.group));

          return h(
            'div',
            { style: { padding: phone ? '4px 2px' : '2px 0' } },
            h('div', { style: rowStyle }, mainRows),
            renderGroup('ui', 'UI settings', uiHint, uiFields, uiChanged),
            renderGroup(
              'cache',
              'Cache',
              cacheNote || `Default: content-addressed assets pinned for a year, everything else ${DEFAULTS.cacheTtlMinutes} min; bodies are never written to the host disk`,
              cacheFields,
              cacheChanged,
              cacheExtra,
            ),
            h(
              'div',
              {
                style: phone
                  ? { marginTop: 14, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }
                  : { marginTop: 12, display: 'flex', gap: 12, alignItems: 'center' },
              },
              h('button', { type: 'button', style: buttonStyle, onClick: onSave, disabled: busy }, busy ? 'Saving…' : 'Save'),
              h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: onReload }, 'Reload'),
              status ? h('span', { style: { opacity: 0.9 } }, status) : null,
            ),
            // 自检那行：本页代码的版本 + 电脑那端通知接口的状态（排「怎么没通知」时先看它）
            h(
              'div',
              { style: { marginTop: 10, fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
              `Page client ${CLIENT_VERSION}${linkNote ? ` · ${linkNote}` : ''}`,
            ),
            // 配置读写失败时直接把原因写出来（本页只认这一个文件，读不到就什么都改不了）
            snap.status === 'error'
              ? h(
                  'div',
                  { style: { marginTop: 10, fontSize: 12, color: 'inherit', opacity: 0.9, lineHeight: 1.6 } },
                  `Cannot read this user's config: ${snap.error || 'unknown error'} (click Reload to retry)`,
                )
              : null,
            // 配置来源那一行：只有本用户 JSON，没有共享 profile
            h(
              'div',
              { style: { marginTop: 6, fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
              `Config lives only at: ${snap.path || '$DSH_HOME/remote-access-config.json'}` +
                '(one per Windows user; the plugin neither reads nor writes a shared profile).',
            ),
          );
        }

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: NS, order: 100, label: 'Remote access' }, Panel),
        );
      },
    };
  },
});
