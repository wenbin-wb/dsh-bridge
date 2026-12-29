import { MOBILE_STYLES_CSS } from './mobile-styles.js'
import { THEME_TOKENS_CSS } from './theme-tokens.js'
import {
  resolveHostFamilies,
  renderMobileStyles,
  watchHostFamilies,
  familiesSignature,
  ABSENT_FAMILY,
} from './host-families.js'
import {
  getAdminToken, clearAdminToken,
  queuePendingOperation, unlockAdmin, onUnlocked,
  fetchLoopbackTokenOnce,
} from './unlock-manager.js'
import { hasOfficialDirectoryPicker, shouldYieldToOfficialPicker } from './picker-yield.js'
import {
  shouldYieldMobileHeader,
  shouldYieldMobileStyles,
  shouldYieldComposerCollapse,
  shouldYieldAllPageTweaks,
  shouldYieldMobileDrawerTrigger,
  detectHostMobileDrawerTrigger,
  setRuntimeFeatureOverrides,
  getRuntimeFeatureOverrides,
} from './mobile-yield.js'
import {
  registerSettingsNavIcon,
  markSettingsNavIconSlotActive,
  REMOTE_NAV_ICON_SHAPES,
} from './settings-nav-icon.js'
import { createTranslator } from './locales.mjs'
import { needsTunnelPassword } from './tunnel-guard.js'
// dsh-bridge 客户端插件：设置页「远程访问」面板

// 兼容非 HTTPS 环境（如手机局域网 HTTP 访问）：为非安全上下文补齐 crypto.randomUUID
if (typeof window !== 'undefined') {
  if (!window.crypto) {
    window.crypto = {};
  }
  if (!window.crypto.randomUUID) {
    window.crypto.randomUUID = function() {
      if (typeof window.crypto.getRandomValues === 'function') {
        return ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, function(c) {
          return (c ^ window.crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> (c / 4)).toString(16);
        });
      }
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
        var r = (Math.random() * 16) | 0;
        var v = c === 'x' ? r : (r & 0x3) | 0x8;
        return v.toString(16);
      });
    };
  }
}

import { BRIDGE_RPC_CHANNEL, BRIDGE_ENDPOINTS } from '../lib/bridge-rpc-constants.js';

import { installResourceUrlCompat } from './resource-url-compat.js';

const RESOURCE_URL_COMPAT = installResourceUrlCompat();
if (typeof window !== 'undefined') window.__dshResourceUrlCompat = RESOURCE_URL_COMPAT;

// 移动端断点上限：宿主用 viewportWidth < 768 判定右侧栏自动全屏
// （@deepseek-ai/dsh-client-ui-sidebar-right 的 autoFullscreen），
// 故桥的移动端分支一律取「<= 767」，与 mobile-styles.js 的 @media (max-width: 767px) 对齐，
// 避免 768px 单点上"桥渲染顶栏、宿主却按桌面（push）布局"的错位。
const MOBILE_MAX_WIDTH = 767;

// 设置中心「两级钻取」的窄屏断点：必须与 mobile-styles.js 的
// `@media (max-width: 480px)` 6.2 块保持一致（改一处必须改另一处）。
// 481–767px 仍有 ~350px 以上内容宽度，保留左侧图标轨道即可；
// <=480px 时轨道要吃掉 21% 宽度、第三方设置节必然溢出，才切换为列表/详情两页。
const SETTINGS_DRILLDOWN_MAX_WIDTH = 480;
// 交互层的就绪开关，打在 <html> 上（监听器要在弹窗出现前装好，那时 panel 还不存在）。
// CSS 6.2 整块以它为前置选择器：开关没打开就整块惰性，<=480px 退回 88px 图标轨道，
// 不会出现「把内容藏了、却没人负责把用户带进去」的死列表。
const DRILLDOWN_GATE_ATTR = 'data-dshbr-drilldown';
const DRILLDOWN_GATE_READY = 'ready';
const DRILLDOWN_GATE_FLAG = 'dshBrDrilldownGate';
// 视图状态标记：打在宿主设置弹窗的 panel 上，CSS 6.2 块按此切换列表页/详情页。
const SETTINGS_VIEW_ATTR = 'data-dshbr-settings-view';
const SETTINGS_VIEW_DETAIL = 'detail';

function isLocalEnvironment() {
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname || '';
  const proto = window.location.protocol || '';
  return (
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === '::1' ||
    host === '' ||
    proto === 'file:' ||
    proto === 'vscode-webview:' ||
    proto === 'app:' ||
    // 官方 Desktop（0.2.0-rc.2）页面来源为 dsh-app://app/；与 BridgePanel 的
    // isLocalhost 判定保持一致，否则同一页面在两处本机判定上会得到相反结论。
    (proto === 'dsh-app:' && host === 'app') ||
    typeof window.__DSH_ELECTRON__ !== 'undefined' ||
    (typeof navigator !== 'undefined' && navigator.userAgent && navigator.userAgent.includes('Electron'))
  );
}

// ---- 访问会话失效（HTTP 401）统一处理 ----
// 背景：DSH 重启或 session 过期后，内存中的访问会话全部清空，旧 cookie 立即失效，
// 所有 RPC 请求被代理以 HTTP 401 拦截。此时若停留在管理锁屏只会无限循环
// （authAdminUnlock 已豁免可解锁成功，但解锁后 getStatus 依旧 401 → 面板又把锁重置回 true）。
// 正确行为：整页重载回绿色图标登录页，重新输入访问密码获取新的访问会话 cookie。
// 代理对未认证的 HTML 请求会渲染登录页，因此 reload 即等于回到登录页。
const ACCESS_EXPIRED_FLAG = 'dsh_access_expired_reloaded';

function isAccessSessionFailure(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('401') || msg.includes('transport failure') || msg.includes('unauthorized');
}

/**
 * 访问会话失效时整页重载回登录页。
 * @returns {boolean} true = 已触发重载；false = 本页已重载过一次仍未恢复（放弃重载，避免死循环）
 */
function reloadToLoginPage() {
  try {
    if (sessionStorage.getItem(ACCESS_EXPIRED_FLAG)) {
      sessionStorage.removeItem(ACCESS_EXPIRED_FLAG);
      return false;
    }
    sessionStorage.setItem(ACCESS_EXPIRED_FLAG, '1');
  } catch {}
  window.location.reload();
  return true;
}

/** 访问恢复（getStatus 成功）后清除重载标记，让后续会话失效仍可自动回登录页 */
function clearAccessExpiredFlag() {
  try { sessionStorage.removeItem(ACCESS_EXPIRED_FLAG); } catch {}
}

const GITHUB_URL = 'https://github.com/wenbin-wb/dsh-bridge';
const RELEASES_URL = 'https://github.com/wenbin-wb/dsh-bridge/releases';
const ISSUES_URL = 'https://github.com/wenbin-wb/dsh-bridge/issues/new';
const TUNNEL_DOCS_URL = 'https://github.com/wenbin-wb/dsh-bridge/blob/main/docs/custom-tunnel.md';
const CLOUDFLARE_TUTORIAL_URL = 'https://github.com/wenbin-wb/dsh-bridge/blob/main/docs/cloudflare-fixed-domain.md';

// 隧道高危操作的前置条件文案（issue #75）：未设访问密码时服务端会拒绝 requireConfigured
// 系列操作，客户端把它显式呈现出来（旧实现只写顶部横幅，卡片在长页下方时用户看不到）。
const TUNNEL_PASSWORD_TEXT = '开启公网隧道前，请先在「安全认证」中设置访问密码';

// 模块级翻译函数：apply() 里随 ctx.locale 初始化（跟随 DSH 主体语言），
// 供 setupMobileExperience / setupComposerCollapse 等各函数读取（不通过参数传递）。
let localeT = (key) => key;

// ---- 渲染层兜底翻译（panel 文案）----
//
// 面板里绝大多数文案是 h() 的字符串子节点（h 是 React.createElement 的本地别名）。
// 逐处 localeT 包裹 300+ 个静态文案既噪音大、又必然漏；这里在创建元素时统一过一遍
// 「中文原文 → 英文」词典（client/panel-locales.mjs）：
//   - 只翻译字符串子节点，以及 title / placeholder / aria-label / alt 四个属性；
//   - 词典精确命中才替换，未命中一律原样返回 —— 用户数据、路径、会话标题、日志、
//     代码片段不会被误翻；中文模式下 localeT 原样返回原文，行为与改造前一致；
//   - 动态拼接文案（含变量）在调用点显式 localeT('…${x}…', { x }) 处理，见各处调用；
//   - 源码完整性由 test/panel-i18n.test.mjs 强制（新中文文案漏译会直接测试失败）。
const TRANSLATABLE_PROPS = ['title', 'placeholder', 'aria-label', 'alt'];

function translateChild(child) {
  if (typeof child === 'string') return child ? localeT(child) : child;
  if (Array.isArray(child)) return child.map(translateChild);
  return child;
}

function translateProps(props) {
  if (!props || typeof props !== 'object') return props;
  let next = props;
  for (const key of TRANSLATABLE_PROPS) {
    const value = props[key];
    if (typeof value !== 'string' || !value) continue;
    if (next === props) next = { ...props };
    next[key] = localeT(value);
  }
  return next;
}

function h(type, props, ...children) {
  return React.createElement(type, translateProps(props), ...children.map(translateChild));
}

// 生成升级命令（拼接具体版本号；用 add 而非 update，update --latest 受已安装依赖版本约束可能无法升级到最新版）
function upgradeCommands(latest) {
  const spec = `@wenbin_wb/dsh-bridge@${latest}`;
  return [
    { id: 'dsh',    cmd: `dsh plugin --profile web add ${spec}` },
    { id: 'npx',    cmd: `npx --yes @deepseek-ai/dsh plugin --profile web add ${spec}` },
  ];
}

const name = 'dsh-bridge';
// 注：locale 服务不能通过 inject 声明（动态插件激活时该服务不在运行时上下文，
// 声明会导致「entry did not activate」）；改用 apply 内 ctx.get('locale') 可选获取，
// 无则退化为本地 en/zh 词典（见 locales.mjs）。
const inject = ['slots', 'connection', 'workspaces', 'sessions'];

// semver 比较：a > b
function semverGt(a, b) {
  const parse = (v) => {
    const [main = '', pre = ''] = String(v).split('-');
    const [maj = 0, min = 0, pat = 0] = main.split('.').map(Number);
    return { maj, min, pat, pre };
  };
  const av = parse(a), bv = parse(b);
  if (av.maj !== bv.maj) return av.maj > bv.maj;
  if (av.min !== bv.min) return av.min > bv.min;
  if (av.pat !== bv.pat) return av.pat > bv.pat;
  if (!av.pre && bv.pre) return true;
  if (av.pre && !bv.pre) return false;
  return av.pre > bv.pre;
}

const s = {
  card:     { background: 'var(--dsw-alias-bg-layer-2,#f9fafb)', border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', borderRadius: 12, padding: '16px 18px', marginBottom: 16, boxSizing: 'border-box' },
  block:    { borderTop: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', marginTop: 12, paddingTop: 12 },
  muted:    { color: 'var(--dsw-alias-label-tertiary,#8b93a1)', fontSize: 12, lineHeight: 1.5 },
  label:    { color: 'var(--dsw-alias-label-primary,currentColor)', fontSize: 13, fontWeight: 500 },
  code:     { fontFamily: 'ui-monospace,Menlo,monospace', fontSize: 12, wordBreak: 'break-all', color: 'var(--dsw-alias-label-primary,currentColor)' },
  btnPri:   { font: 'inherit', cursor: 'pointer', border: 'none', background: 'var(--dsw-alias-brand-primary,#4f6ef7)', color: 'var(--dsw-alias-label-primary-foreground,#fff)', height: 32, padding: '0 14px', borderRadius: 999, fontSize: 13, fontWeight: 500, display: 'inline-flex', alignItems: 'center', gap: 4 },
  btnGhost: { font: 'inherit', cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2,#d1d5db)', background: 'var(--dsw-alias-bg-layer-2,#f9fafb)', color: 'var(--dsw-alias-label-primary,currentColor)', height: 32, padding: '0 14px', borderRadius: 999, fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 4, textDecoration: 'none' },
  btnLink:  { font: 'inherit', cursor: 'pointer', border: 'none', background: 'none', color: 'var(--dsw-alias-brand-primary,#4f6ef7)', fontSize: 12, padding: 0, display: 'inline-flex', alignItems: 'center', gap: 3, textDecoration: 'none' },
  // 实心警示按钮：背景与前景必须成对指定。s.btnPri 的前景令牌是配"品牌色"的，浅色主题下
  // 为白色，直接套在琥珀底上只有 3.19:1（不达 AA）；改用琥珀配色的 amber-500 / amber-900，
  // 两套主题下都是 7.2:1（琥珀调色板在明暗主题取值相同）。
  btnWarn:  { background: 'var(--dsw-alias-state-warn-primary,#f59e0b)', color: 'var(--dsw-static-amber-900,#27241f)' },
  qr:       { width: 200, height: 200, maxWidth: '100%', borderRadius: 10, border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', margin: '8px 0', display: 'block', background: '#ffffff', padding: 6, boxSizing: 'border-box' },
  tag:      { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: '3px 10px', borderRadius: 999, fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap', flexShrink: 0, minWidth: 'max-content', lineHeight: 1.4 },
  input:    { width: '100%', font: 'inherit', fontSize: 13, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2,#d1d5db)', background: 'var(--dsw-alias-bg-layer-2,#f9fafb)', color: 'var(--dsw-alias-label-primary,currentColor)', outline: 'none', boxSizing: 'border-box' },
  warn:     { background: 'var(--dsw-alias-state-warn-bg,#fffbeb)', border: '1px solid var(--dsw-alias-state-warn-border,#fde68a)', borderRadius: 8, padding: '10px 14px', fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)', lineHeight: 1.6 },
  err:      { background: 'var(--dsw-alias-state-error-bg,#fef2f2)', border: '1px solid var(--dsw-alias-state-error-border,#fecaca)', borderRadius: 8, padding: '10px 14px', fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)', lineHeight: 1.6 },
  tip:      { background: 'var(--dsw-alias-bg-layer-2,#f9fafb)', borderRadius: 8, padding: '10px 14px', fontSize: 12, color: 'var(--dsw-alias-label-secondary,#6b7280)', lineHeight: 1.6 },
};

// ---- 官方品牌与 UI SVG 图标 ----

const Icons = {
  wechat: (props) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', ...props },
    h('path', { d: 'M8.5 2C4.36 2 1 4.91 1 8.5c0 2.01 1.05 3.81 2.69 4.97l-.69 2.06 2.45-1.22c.94.43 1.98.69 3.05.69.21 0 .42-.01.62-.03-.23-.62-.37-1.28-.37-1.97 0-3.59 3.36-6.5 7.5-6.5.21 0 .41.01.62.03C15.87 4.54 12.44 2 8.5 2zM6 6.5a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm5 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm7.5 3.5c-3.59 0-6.5 2.46-6.5 5.5 0 1.66.86 3.14 2.21 4.1l-.56 1.69 2.01-1c.78.36 1.64.57 2.54.57 3.59 0 6.5-2.46 6.5-5.5s-2.91-5.5-6.5-5.5zm-2 4a1 1 0 1 1 0 2 1 1 0 0 1 0-2zm4 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2z' })
  ),
  qq: (props) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', ...props },
    h('path', { d: 'M12 2C7.58 2 4 5.37 4 9.53c0 1.95.78 3.73 2.07 5.07-.37 1.15-.99 2.19-1.8 3.08-.18.2-.04.52.23.52 2.22 0 3.99-1.07 4.9-1.86.8.25 1.66.39 2.6.39 4.42 0 8-3.37 8-7.53S16.42 2 12 2zm-3 8a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5zm6 0a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5z' })
  ),
  feishu: (props) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', ...props },
    h('path', { d: 'M12 2.5L3.5 11.2l6.8 1.8 2.2 6.5 1.8-4.7 5.2-1.4L12 2.5zm-.8 11.1l-4.1-1.1 6.5-6.6-4.2 8.3 1.8-.6z' })
  ),
  telegram: (props) => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'currentColor', ...props },
    h('path', { d: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.64 6.8c-.15 1.58-.8 5.42-1.13 7.19-.14.75-.42 1-.68 1.03-.58.05-1.02-.38-1.58-.75-.88-.58-1.38-.94-2.23-1.5-.99-.65-.35-1.01.22-1.59.15-.15 2.71-2.48 2.76-2.69a.2.2 0 0 0-.05-.18c-.06-.05-.14-.03-.21-.02-.09.02-1.49.95-4.22 2.79-.4.27-.76.41-1.08.4-.36-.01-1.04-.2-1.55-.37-.63-.2-1.12-.31-1.08-.66.02-.18.27-.36.74-.55 2.92-1.27 4.86-2.11 5.83-2.51 2.78-1.16 3.35-1.36 3.73-1.36.08 0 .27.02.39.12.1.08.13.19.14.27-.01.06.01.24 0 .38z' })
  ),
  lan: (props) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', ...props },
    h('path', { d: 'M12 3c-4.97 0-9 4.03-9 9 0 2.12.74 4.07 1.97 5.61L4.29 19.3a1 1 0 0 0 1.41 1.41l1.7-1.7C9.02 19.64 10.46 20 12 20c4.97 0 9-4.03 9-9s-4.03-9-9-9zm0 15c-3.31 0-6-2.69-6-6s2.69-6 6-6 6 2.69 6 6-2.69 6-6 6zm0-9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z' })
  ),
  tunnel: (props) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', ...props },
    h('path', { d: 'M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM19 18H6c-2.21 0-4-1.79-4-4 0-2.05 1.53-3.76 3.56-3.97l1.07-.11.5-.95C8.08 7.14 9.94 6 12 6c2.62 0 4.88 1.86 5.39 4.43l.3 1.5 1.53.11c1.56.1 2.78 1.41 2.78 2.96 0 1.65-1.35 3-3 3z' })
  ),
  security: (props) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', ...props },
    h('path', { d: 'M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z' })
  ),
  bot: (props) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'currentColor', ...props },
    h('path', { d: 'M20 9V7c0-1.1-.9-2-2-2h-3c0-1.66-1.34-3-3-3S9 3.34 9 5H6c-1.1 0-2 .9-2 2v2c-1.66 0-3 1.34-3 3s1.34 3 3 3v4c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2v-4c1.66 0 3-1.34 3-3s-1.34-3-3-3zm-2 10H6V7h12v12zm-9-6c-.83 0-1.5-.67-1.5-1.5S8.17 10 9 10s1.5.67 1.5 1.5S9.83 13 9 13zm6 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5z' })
  ),
  github: (props) => h('svg', { viewBox: '0 0 24 24', width: 13, height: 13, fill: 'currentColor', ...props },
    h('path', { d: 'M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z' })
  ),
  refresh: (props) => h('svg', { viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', ...props },
    h('path', { d: 'M23 4v6h-6M1 20v-6h6' }),
    h('path', { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' })
  ),
  check: (props) => h('svg', { viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 2.5, strokeLinecap: 'round', strokeLinejoin: 'round', ...props },
    h('polyline', { points: '20 6 9 17 4 12' })
  ),
  ops: (props) => h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', ...props },
    h('circle', { cx: 12, cy: 12, r: 3 }),
    h('path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z' })
  ),
};

// ---- 子组件 ----

// 通用复制 hook：返回 [copied, copy]，copy(text) 复制文本并短暂显示成功状态
function useCopy() {
  const [copied, setCopied] = React.useState(false);
  const copy = React.useCallback((text) => {
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy());
    } else {
      fallbackCopy();
    }
    // 降级方案：使用 document.execCommand (HTTP 环境下 Clipboard API 不可用)
    function fallbackCopy() {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const success = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (success) done();
    }
  }, []);
  return [copied, copy];
}

function StatusTag({ running, status }) {
  let bg = 'var(--dsw-alias-bg-layer-2,#f3f4f6)';
  let color = 'var(--dsw-alias-label-secondary,#6b7280)';
  let text = running ? '运行中' : '未启动';

  if (status === 'connected') {
    bg = 'var(--dsw-alias-state-success-bg,#ecfdf5)';
    color = 'var(--dsw-alias-label-primary, #0f1115)';
    text = '已连接';
  } else if (status === 'starting' || status === 'connecting' || status === 'downloading') {
    bg = 'var(--dsw-alias-state-info-bg,#eff6ff)';
    color = 'var(--dsw-alias-label-primary, #0f1115)';
    text = status === 'downloading' ? '下载中…' : '连接中…';
  } else if (status === 'reconnecting') {
    bg = 'var(--dsw-alias-state-warn-bg,#fffbeb)';
    color = 'var(--dsw-alias-label-primary, #0f1115)';
    text = '自动重连中…';
  } else if (status === 'paused') {
    bg = 'var(--dsw-alias-state-warn-bg,#fffbeb)';
    color = 'var(--dsw-alias-label-primary, #0f1115)';
    text = '暂停中';
  } else if (status === 'error') {
    bg = 'var(--dsw-alias-state-error-bg,#fef2f2)';
    color = 'var(--dsw-alias-label-primary, #0f1115)';
    text = '异常';
  } else if (running) {
    bg = 'var(--dsw-alias-state-success-bg,#ecfdf5)';
    color = 'var(--dsw-alias-label-primary, #0f1115)';
    text = '运行中';
  }

  return h('span', {
    style: { ...s.tag, background: bg, color },
  }, text);
}

function QrBlock({ url, qr, onReset, auth, onNavigateSecurity }) {
  const [copied, setCopied] = React.useState(false);
  const [showQr, setShowQr] = React.useState(true);

  const copy = React.useCallback(() => {
    // 优先使用现代 Clipboard API
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(url)
        .then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        })
        .catch(() => fallbackCopy());
    } else {
      fallbackCopy();
    }
    
    // 降级方案：使用 document.execCommand (HTTP 环境下 Clipboard API 不可用)
    function fallbackCopy() {
      const textarea = document.createElement('textarea');
      textarea.value = url;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const success = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (success) {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    }
  }, [url]);

  const toggleQr = React.useCallback(() => setShowQr(v => !v), []);

  return h('div', { style: { marginTop: 10 } },
    auth?.enabled
      ? h('div', {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, padding: '6px 10px',
            background: 'var(--dsw-alias-state-success-bg,#ecfdf5)',
            border: '1px solid var(--dsw-alias-state-success-primary,#10b981)',
            borderRadius: 8, fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)',
            marginBottom: 8, fontWeight: 500, flexWrap: 'wrap',
            cursor: onNavigateSecurity ? 'pointer' : 'default',
          },
          onClick: onNavigateSecurity,
          title: onNavigateSecurity ? '点击前往「安全认证」配置' : undefined,
        },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } }, '🛡️ 访问安全认证已生效 · 扫码设备免密'),
          onNavigateSecurity && h('span', { style: { textDecoration: 'underline', fontSize: 11, fontWeight: 600 } }, '设置 ➔')
        )
      : h('div', {
          style: { ...s.warn, cursor: onNavigateSecurity ? 'pointer' : 'default', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 },
          onClick: onNavigateSecurity,
          title: onNavigateSecurity ? '点击前往「安全认证」开启访问保护' : undefined,
        },
          h('span', null, '⚠️ 当前未开启访问认证，建议在「安全认证」开启密码或扫码保护。'),
          onNavigateSecurity && h('span', { style: { fontWeight: 600, textDecoration: 'underline', fontSize: 12, color: 'var(--dsw-alias-brand-primary,#4f6ef7)' } }, '去开启 ➔')
        ),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
      h('div', { style: { padding: '6px 10px', background: 'var(--dsw-alias-bg-layer-1,#ffffff)', border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', borderRadius: 8 } },
        h('code', { style: { ...s.code, display: 'block', wordBreak: 'break-all', fontSize: 12, lineHeight: 1.5 } }, url),
      ),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
        h('button', {
          style: { ...s.btnGhost, height: 28, padding: '0 12px', fontSize: 12, flex: '1 1 auto', justifyContent: 'center' },
          onClick: copy,
        }, copied ? '✓ 已复制' : '复制链接'),
        h('button', {
          style: { ...s.btnGhost, height: 28, padding: '0 12px', fontSize: 12, flex: '1 1 auto', justifyContent: 'center' },
          onClick: toggleQr,
        }, showQr ? '隐藏二维码' : '显示二维码'),
      ),
    ),
    showQr && qr && h('div', { style: { marginTop: 10 } },
      h('img', { src: qr, alt: 'QR', style: s.qr }),
      h('div', { style: { ...s.muted, marginTop: 4 } }, '请在私密环境下使用'),
      h('div', { style: { ...s.muted, marginTop: 4, fontSize: 11, color: 'var(--dsw-alias-brand-primary, #4f6ef7)' } },
        '📱 提示：手机浏览器扫码打开后，在菜单点击「添加到主屏幕」即可作为独立全屏 App 运行。'
      ),
    ),
    onReset && h('div', { style: { marginTop: 8 } },
      h('button', {
        style: { ...s.btnGhost, fontSize: 12, height: 28 },
        onClick: onReset,
        title: '关闭隧道并重新开启，可获得新的 URL',
      }, '🔄 重置链接'),
    ),
  );
}

const LanNetworkSelector = React.memo(function LanNetworkSelector({ lan, onSelectIp }) {
  const interfaces = lan?.interfaces || [];
  const selectedIp = lan?.selectedIp || '';
  const currentIp = lan?.ip || '';
  const [switching, setSwitching] = React.useState(false);

  if (!interfaces || interfaces.length <= 1) return null;

  const handleChange = async (e) => {
    const val = e.target.value;
    setSwitching(true);
    try {
      await onSelectIp(val || null);
    } finally {
      setSwitching(false);
    }
  };

  return h('div', {
    style: {
      ...s.block,
      background: 'var(--dsw-alias-bg-layer-2, rgba(243, 244, 246, 0.6))',
      padding: '10px 12px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2, #e5e7eb)',
      marginTop: 8,
      marginBottom: 6,
    },
  },
    h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 6,
        fontSize: 12,
        fontWeight: 500,
        color: 'var(--dsw-alias-label-primary, currentColor)',
      },
    },
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
        '🛜 局域网网卡 / IP 选择'
      ),
      switching && h('span', {
        style: { fontSize: 11, color: 'var(--dsw-alias-brand-primary, #4f6ef7)' },
      }, '切换中…')
    ),
    h('div', { style: { ...s.muted, fontSize: 11, marginBottom: 6 } },
      '检测到主机存在多张网卡（如物理 Wi-Fi、以太网、WSL 或虚拟机）。若默认 IP 无法被移动端访问，可手动切换：'
    ),
    h('select', {
      style: {
        ...s.input,
        height: 32,
        fontSize: 12,
        padding: '0 8px',
        background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
        cursor: 'pointer',
      },
      value: selectedIp,
      onChange: handleChange,
      disabled: switching,
    },
      h('option', { value: '' }, localeT('⚡ 自动推荐 (${ip} · ${label})', {
        ip: interfaces[0]?.address || currentIp,
        label: interfaces[0]?.label || interfaces[0]?.name || '',
      })),
      interfaces.map((iface) => h('option', {
        key: `${iface.name}-${iface.address}`,
        value: iface.address,
      }, iface.isVirtual
        ? localeT('${address} · ${name} [虚拟/WSL]', { address: iface.address, name: localeT(iface.label || iface.name) })
        : localeT('${address} · ${name}', { address: iface.address, name: localeT(iface.label || iface.name) }))),
    ),
  );
});

const CustomTunnelGuide = React.memo(function CustomTunnelGuide() {
  return h('div', { style: s.block },
    h('a', {
      href: TUNNEL_DOCS_URL,
      target: '_blank',
      rel: 'noreferrer',
      style: { ...s.btnGhost, fontSize: 12, height: 28, display: 'inline-flex' },
    }, '查看自建隧道服务器搭建教程'),
  );
});

// ── 公网入口总览卡：把"当前生效的访问地址"提到页面主角位置 ──────────────
/**
 * 隧道前置条件内联提示（issue #75）：按钮旁常驻说明 + 直达「安全认证」。
 * 整行可点（与 QrBlock 的提示同一交互），保证用户在任何滚动位置都能看到反馈。
 */
const TunnelPasswordNotice = React.memo(function TunnelPasswordNotice({ onNavigateSecurity, compact = false }) {
  return h('div', {
    style: {
      ...s.warn,
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6,
      marginTop: compact ? 8 : 0, marginBottom: compact ? 0 : 10,
      cursor: onNavigateSecurity ? 'pointer' : 'default',
    },
    onClick: onNavigateSecurity,
    // 可键盘操作（与 QrBlock 的提示同款交互，但补上 a11y：焦点 + Enter/Space）
    role: onNavigateSecurity ? 'button' : undefined,
    tabIndex: onNavigateSecurity ? 0 : undefined,
    onKeyDown: onNavigateSecurity
      ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onNavigateSecurity(); } }
      : undefined,
    title: onNavigateSecurity ? '点击前往「安全认证」配置' : undefined,
  },
    h('span', { style: { flex: '1 1 auto' } }, localeT(TUNNEL_PASSWORD_TEXT)),
    onNavigateSecurity && h('span', {
      style: { fontWeight: 600, textDecoration: 'underline', fontSize: 12, color: 'var(--dsw-alias-brand-primary,#4f6ef7)', flexShrink: 0 },
    }, localeT('去设置 ➔')),
  );
});

const TunnelEntryCard = React.memo(function TunnelEntryCard({
  entry, onCopy, copied, autoStart, onToggleAutoStart, onStart, onStop, onReset,
}) {
  const [showQr, setShowQr] = React.useState(false);
  const hasUrl = Boolean(entry && entry.url);
  const active = Boolean(entry && entry.running);

  return h('div', {
    style: {
      ...s.card,
      borderColor: active ? 'var(--dsw-alias-state-success-border,#a7f3d0)' : undefined,
      background: active ? 'linear-gradient(180deg, var(--dsw-alias-bg-layer-2,#f9fafb), var(--dsw-alias-bg-layer-1,#ffffff))' : undefined,
    },
  },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 } },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('span', { style: { fontSize: 16 } }, '🌐'),
          h('div', { style: s.label }, '公网访问入口'),
        ),
        h('div', { style: { ...s.muted, marginTop: 4 } },
          entry
            ? `${localeT(entry.title)} · ${localeT(entry.desc)}`
            : '尚未配置任何公网隧道，可在下方开启 Cloudflare 隧道或配置自建隧道'
        ),
      ),
      h(StatusTag, {
        running: active,
        status: (entry && entry.phase && entry.phase !== 'ready') ? entry.phase : undefined,
      }),
    ),

    h('div', { style: { ...s.block, display: 'flex', flexDirection: 'column', gap: 10 } },
      // 有地址：大号 URL + 复制
      hasUrl && h('div', {
        style: {
          padding: '10px 12px',
          background: 'var(--dsw-alias-bg-layer-1,#ffffff)',
          border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
          borderRadius: 10,
          display: 'flex', alignItems: 'center', gap: 10,
        },
      },
        h('code', {
          style: { ...s.code, flex: '1 1 auto', fontSize: 13.5, wordBreak: 'break-all', lineHeight: 1.5 },
        }, entry.url),
        h('button', {
          style: { ...s.btnGhost, flexShrink: 0, height: 28, padding: '0 12px', fontSize: 12 },
          onClick: () => onCopy && onCopy(entry.url),
        }, copied ? '✓ 已复制' : '复制'),
      ),
      // 状态细节（重连/错误/连接中）——无 URL 时格外重要，让用户知道隧道在自愈而非消失
      entry && entry.stateDetail && h('div', {
        style: {
          fontSize: 12, lineHeight: 1.5,
          color: entry.phase === 'error' || entry.phase === 'reconnecting'
            ? 'var(--dsw-alias-label-primary, #0f1115)'
            : 'var(--dsw-alias-label-secondary,#6b7280)',
        },
      }, entry.stateDetail),
      // 操作行：running → 关闭/停止重连（+ 重置）；!running → 开启
      active && onStop && h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          style: s.btnGhost,
          onClick: onStop,
        }, entry && entry.phase === 'reconnecting' ? '停止重连' : '关闭'),
        onReset && h('button', {
          style: { ...s.btnGhost, height: 28, padding: '0 12px', fontSize: 12 },
          onClick: onReset,
          title: '关闭并重新开启，更换临时地址',
        }, '🔄 重置链接'),
      ),
      // running 但无 onStop 的入口（如外部登记）：只给重置/二维码辅助，无开关
      active && !onStop && onReset && h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          style: { ...s.btnGhost, height: 28, padding: '0 12px', fontSize: 12 },
          onClick: onReset,
          title: '关闭并重新开启，更换临时地址',
        }, '🔄 重置链接'),
      ),
      // 未运行：引导开启（连接中/下载中禁用）
      !active && onStart && h('button', {
        style: {
          ...s.btnPri, alignSelf: 'flex-start',
          opacity: (entry && entry.configured === false) ? 0.4 : 1,
          background: (entry && entry.phase === 'connecting') ? '#2563eb' : undefined,
          color: (entry && entry.phase === 'connecting')
            ? '#ffffff'
            : 'var(--dsw-alias-label-primary-foreground, #fff)',
        },
        onClick: onStart,
        disabled: Boolean((entry && entry.configured === false) || (entry && (entry.phase === 'connecting' || entry.phase === 'downloading'))),
        title: (entry && entry.configured === false) ? '请先在「隧道配置」中保存服务器配置' : '',
      }, (entry && entry.phase === 'connecting') ? '连接中…' : (entry && entry.phase === 'downloading') ? '下载中…' : '开启公网隧道'),
      // 二维码辅助按钮：有地址未运行时也可查看（外部登记等）
      hasUrl && entry.qr && h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          style: { ...s.btnGhost, height: 28, padding: '0 12px', fontSize: 12 },
          onClick: () => setShowQr((v) => !v),
        }, showQr ? '隐藏二维码' : '显示二维码'),
      ),
      showQr && hasUrl && entry.qr && h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6 } },
        h('img', { src: entry.qr, alt: 'QR', style: { ...s.qr, margin: 0 } }),
        h('div', { style: { ...s.muted, fontSize: 11 } }, '请在私密环境下扫码使用'),
      ),
    ),

    onToggleAutoStart && h('label', {
      style: {
        display: 'flex', alignItems: 'center', gap: 6, marginTop: 12, paddingTop: 10,
        borderTop: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
        fontSize: 12, color: 'var(--dsw-alias-label-secondary,#6b7280)', cursor: 'pointer', userSelect: 'none',
      },
      title: 'DSH 启动时自动恢复该隧道的运行状态',
    },
      h('input', {
        type: 'checkbox',
        checked: Boolean(autoStart),
        onChange: (e) => onToggleAutoStart(e.target.checked),
      }),
      h('span', null, '随 DSH 启动自动开启'),
    ),
  );
});

// 隧道配置折叠分组：把 CF / 自建 / 外部 三套"不常用"配置收进一处
const TunnelConfigGroup = React.memo(function TunnelConfigGroup({ children }) {
  const [open, setOpen] = React.useState(false);
  return h('div', { style: s.card },
    h('div', {
      style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer', userSelect: 'none', gap: 8 },
      onClick: () => setOpen((v) => !v),
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('span', { style: { fontSize: 14 } }, '⚙️'),
        h('div', { style: s.label }, '隧道配置'),
        h('span', { style: { ...s.muted, fontSize: 11 } }, 'Token · 固定域名 · 自建服务器 · 外部登记'),
      ),
      h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary,#9ca3af)', flexShrink: 0 } }, open ? '收起 ▴' : '展开 ▾'),
    ),
    open && h('div', { style: { marginTop: 4 } }, children),
  );
});

const CustomTunnelConfigForm = React.memo(function CustomTunnelConfigForm({ serverUrl: initUrl, accessToken: initToken, onSave }) {
  const [serverUrl, setServerUrl]     = React.useState(initUrl ?? '');
  const [accessToken, setAccessToken] = React.useState(initToken ?? '');
  const [saving, setSaving]           = React.useState(false);
  const [saveSuccess, setSaveSuccess] = React.useState(false);

  const syncedRef = React.useRef(false);
  React.useEffect(() => {
    if (!syncedRef.current && (initUrl || initToken)) {
      setServerUrl(initUrl ?? '');
      setAccessToken(initToken ?? '');
      syncedRef.current = true;
    }
  }, [initUrl, initToken]);

  const dirty = serverUrl !== (initUrl ?? '') || accessToken !== (initToken ?? '');
  const [saveErr, setSaveErr] = React.useState(null);
  const handleSave = React.useCallback(async () => {
    setSaving(true);
    setSaveSuccess(false);
    setSaveErr(null);
    try {
      await onSave(serverUrl, accessToken);
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 2500);
    } catch (e) {
      setSaveErr(e.message || '保存配置失败');
    } finally {
      setSaving(false);
    }
  }, [onSave, serverUrl, accessToken]);
  const handleUrlChange   = React.useCallback((e) => { setServerUrl(e.target.value); setSaveSuccess(false); setSaveErr(null); }, []);
  const handleTokenChange = React.useCallback((e) => { setAccessToken(e.target.value); setSaveSuccess(false); setSaveErr(null); }, []);

  return h('div', { style: s.block },
    h('div', { style: { ...s.muted, marginBottom: 8 } }, '隧道服务器配置'),
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h('input', {
        style: s.input,
        placeholder: 'WebSocket 地址，例如 wss://tunnel.example.com/connect',
        value: serverUrl,
        onChange: handleUrlChange,
        onKeyDown: (e) => { if (e.key === 'Enter' && dirty && !saving) handleSave(); },
        disabled: saving,
      }),
      h('input', {
        style: s.input,
        type: 'password',
        placeholder: '隧道服务端连接令牌（Tunnel Access Token）',
        value: accessToken,
        onChange: handleTokenChange,
        onKeyDown: (e) => { if (e.key === 'Enter' && dirty && !saving) handleSave(); },
        disabled: saving,
      }),
      saveErr && h('div', { style: s.err }, `❌ ${localeT(saveErr)}`),
      h('div', { style: { ...s.muted, fontSize: 11 } },
        '💡 用于与您的 VPS 隧道服务端建立反向通道（与 Web 网页访客访问密码互相独立）。'
      ),
      h('button', {
        style: {
          ...s.btnPri,
          alignSelf: 'flex-start',
          opacity: (!dirty || saving) ? (saveSuccess ? 1 : 0.5) : 1,
          background: saveSuccess ? '#047857' : undefined,
          // 成功态底色是写死的绿，前景必须一并写死：label-primary-foreground 在暗色主题
          // 下是深色，配中绿底只有 3.3:1。#047857 + 白 = 5.48:1，两主题一致。
          color: saveSuccess ? '#ffffff' : 'var(--dsw-alias-label-primary-foreground, #fff)',
        },
        disabled: (!dirty && !saveSuccess) || saving,
        onClick: handleSave,
      }, saving ? '保存中…' : saveSuccess ? '✓ 已保存' : '保存配置'),
    ),
  );
});

const TunnelCard = React.memo(function TunnelCard({
  title,
  desc,
  data,
  autoStart,
  onToggleAutoStart,
  onStart,
  onStop,
  onReset,
  auth,
  onNavigateSecurity,
  children
}) {
  const { running, configured, url, qr, state } = data ?? {};
  const phase = state?.phase ?? 'idle';

  return h('div', { style: s.card },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 } },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: s.label }, title),
        h('div', { style: { ...s.muted, marginTop: 2 } }, desc),
      ),
      h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 } },
        h(StatusTag, { running, status: phase === 'ready' ? undefined : phase }),
        onToggleAutoStart && h('label', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            fontSize: 11,
            color: 'var(--dsw-alias-label-secondary,#6b7280)',
            cursor: 'pointer',
            userSelect: 'none',
          },
          title: 'DSH 启动时自动恢复该隧道的运行状态',
        },
          h('input', {
            type: 'checkbox',
            checked: Boolean(autoStart),
            onChange: (e) => onToggleAutoStart(e.target.checked),
          }),
          '随 DSH 启动自动开启',
        ),
      ),
    ),
    children,
    phase !== 'idle' && phase !== 'ready' && h('div', {
      style: {
        ...s.block, fontSize: 12,
        color: phase === 'error' || phase === 'reconnecting'
          ? 'var(--dsw-alias-label-primary, #0f1115)'
          : 'var(--dsw-alias-label-secondary,#6b7280)',
      },
    }, state?.detail ?? phase),
    url && h(QrBlock, { url, qr, onReset, auth, onNavigateSecurity }),
    (onStart || onStop) && h('div', {
      style: { ...s.block, display: 'flex', gap: 8, flexWrap: 'wrap' },
    },
      !running && onStart && needsTunnelPassword(auth)
        && h(TunnelPasswordNotice, { onNavigateSecurity, compact: true }),
      !running && onStart && h('button', {
        style: { ...s.btnPri, opacity: configured === false ? 0.4 : 1 },
        onClick: onStart,
        disabled: configured === false || phase === 'connecting' || phase === 'downloading',
        title: configured === false ? '请先保存服务器配置' : '',
      }, phase === 'connecting' ? '连接中…' : phase === 'downloading' ? '下载中…' : '开启'),
      running && onStop && h('button', {
        style: s.btnGhost,
        onClick: onStop,
      }, phase === 'reconnecting' ? '停止重连' : '关闭'),
    ),
  );
});

// Cloudflare 命名隧道（固定域名 / Token）高级配置表单
// 隧道可观测性（issue #71 P1-A/P2-B）：数据面端到端探测状态 + 实际使用的 cloudflared 二进制。
// 数据面与 /ready 互补：/ready 只回答"连接器有没有健康边缘连接"，这里回答
// "公网用户能否真的访问到入口"（DNS/TLS/边缘/回源整条链路），排障时不再被假绿误导。
const CloudflareDiagnostics = React.memo(function CloudflareDiagnostics({ dataPlane, binary, foreignRunner }) {
  const lines = [];
  if (dataPlane) {
    const n = dataPlane.consecutiveFailures || 0;
    if (dataPlane.state === 'ok') {
      lines.push(localeT('✅ 数据面正常（每 60s 探测公网入口${ip}）', {
        ip: dataPlane.resolvedIp ? localeT(' · ${ip}', { ip: dataPlane.resolvedIp }) : '',
      }));
    } else if (dataPlane.state === 'unstable') {
      lines.push(localeT('⚠️ 数据面间歇失败（连续 ${count} 次）：${reason}', { count: n, reason: localeT(dataPlane.lastError) || localeT('原因未知') }));
    } else if (dataPlane.state === 'degraded') {
      lines.push(localeT('❌ 数据面不可达（连续 ${count} 次）：${reason}', { count: n, reason: localeT(dataPlane.lastError) || localeT('原因未知') }));
    } else if (dataPlane.lastError) {
      lines.push(localeT('数据面探测：${reason}', { reason: localeT(dataPlane.lastError) }));
    }
  }
  if (foreignRunner && foreignRunner.pid) {
    lines.push(localeT('⚠️ 检测到另一个 cloudflared（PID ${pid}，凭据来源 --${via}）正在使用相同的 tunnel token：隧道状态可能只反映一半，请停用其中一侧', {
      pid: foreignRunner.pid,
      via: foreignRunner.via,
    }));
  }
  if (binary && binary.path) {
    const src = binary.source === 'system' ? '系统安装（不参与版本钉死）'
      : (binary.source === 'managed' ? '插件内置' : '外部指定');
    lines.push(localeT('cloudflared：${path}（${version} · ${source}）', {
      path: binary.path,
      version: localeT(binary.version || '版本未知'),
      source: localeT(src),
    }));
  }
  // 版本支持窗口（issue #108）：lib 侧 getBinaryInfo() 只在「插件自管理」且超出
  // Cloudflare 一年支持窗口时把 outdated 置 true；supportedUntil 为 'YYYY-MM-DD'。
  // 系统安装由用户自行维护、未启动时没有二进制，两种情况 lib 都返回 outdated=false，
  // 这里不再重复判断。supportedUntil 缺失（契约异常）时仍提示，只是不带截止日期。
  if (binary && binary.outdated) {
    const until = typeof binary.supportedUntil === 'string' && binary.supportedUntil ? binary.supportedUntil : '';
    lines.push(until
      ? localeT('⚠️ cloudflared 版本已超出 Cloudflare 一年支持窗口（支持至 ${date}），建议升级插件或改用系统安装的 cloudflared', { date: until })
      : localeT('⚠️ cloudflared 版本已超出 Cloudflare 一年支持窗口，建议升级插件或改用系统安装的 cloudflared'));
  }
  if (!lines.length) return null;
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, margin: '6px 0 10px' } },
    lines.map((t, i) => h('div', {
      key: i,
      style: { ...s.muted, fontSize: 11, wordBreak: 'break-all' },
    }, t)));
});

// 三个网络参数（issue #71 P1-B）：取值白名单来自 Cloudflare 官方 Tunnel run parameters
// 文档（--protocol auto|http2|quic；--edge-ip-version auto|4|6；--region 仅 us）。
const CLOUDFLARE_NETWORK_SELECTS = [
  { key: 'protocol', label: '网络协议', opts: [['', '默认（auto）'], ['quic', '强制 QUIC'], ['http2', '强制 HTTP/2']] },
  { key: 'edgeIpVersion', label: '边缘 IP', opts: [['', '默认（4）'], ['4', 'IPv4（4）'], ['6', 'IPv6（6）'], ['auto', '自动（auto）']] },
  { key: 'region', label: '边缘区域', opts: [['', '全球（默认）'], ['us', '美国（us）']] },
];

const CloudflareConfigForm = React.memo(function CloudflareConfigForm({ token, hostname, network, onSave }) {
  const [open, setOpen] = React.useState(Boolean(token || hostname));
  const [tokenVal, setTokenVal] = React.useState(token || '');
  const [hostnameVal, setHostnameVal] = React.useState(hostname || '');
  const [netVals, setNetVals] = React.useState(() => ({
    protocol: network?.protocol || '',
    edgeIpVersion: network?.edgeIpVersion || '',
    region: network?.region || '',
  }));
  const [saving, setSaving] = React.useState(false);
  const [msg, setMsg] = React.useState(null);

  // issue #83：依赖必须全是标量。父组件此前传入每次渲染都新建的 network 字面量对象，
  // 3s 轮询（load(true) → setStatus → 重渲染）会让本 effect 每 tick 重跑一次，
  // 把用户正在输入的域名/Token 用服务端旧值覆盖回去（表现为「输入被自动清空」）。
  // 这里只盯三个标量字段：值没变就不重跑，从根上断掉「轮询 → 覆盖输入」的链路。
  // 父组件同时用 useMemo 稳定 network 引用（纵深防御），见 BridgePanel 的 cfNetwork。
  React.useEffect(() => {
    setTokenVal(token || '');
    setHostnameVal(hostname || '');
    setNetVals({
      protocol: network?.protocol || '',
      edgeIpVersion: network?.edgeIpVersion || '',
      region: network?.region || '',
    });
  }, [token, hostname, network?.protocol, network?.edgeIpVersion, network?.region]);

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      // 只回传被修改的字段：掩码 '******' 与未变更的 token 都不上传，服务端保留现值
      const patch = {};
      if (hostnameVal !== (hostname || '')) patch.hostname = hostnameVal;
      if (tokenVal !== (token || '')) patch.token = tokenVal;
      // 网络参数：只上传发生变化的字段（undefined = 服务端保留现值）
      for (const { key } of CLOUDFLARE_NETWORK_SELECTS) {
        if ((netVals[key] || '') !== ((network || {})[key] || '')) patch[key] = netVals[key] || '';
      }
      if (Object.keys(patch).length > 0) await onSave(patch);
      setMsg({ ok: true, text: '✓ 固定域名配置已保存' });
    } catch (err) {
      setMsg({ ok: false, text: err.message || '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  return h('div', {
    style: {
      ...s.block,
      borderTop: '1px solid var(--dsw-alias-border-secondary, #e5e7eb)',
      paddingTop: 10,
      marginTop: 10,
    },
  },
    h('div', {
      style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer', userSelect: 'none' },
      onClick: () => setOpen(v => !v),
    },
      h('div', { style: { fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-brand-primary, #3b82f6)' } },
        '⚙️ 高级配置：固定域名 (Cloudflare Token) ',
        (token || hostname) && h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-primary, #0f1115)', fontWeight: 400 } }, '● 已配置固定域名')
      ),
      h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary, #9ca3af)' } }, open ? '▴ 折叠' : '▾ 展开'),
    ),
    open && h('form', { onSubmit: handleSave, style: { marginTop: 10 } },
      h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #6b7280)', marginBottom: 8, lineHeight: 1.5 } },
        '在 Cloudflare Zero Trust 控制台创建 Tunnel 即可获取专属 Token 并绑定自己的域名（如 dsh.yourname.com），每次重启 URL 永不变更。不填则使用默认免登录临时随机域名。'
      ),
      h('a', {
        href: CLOUDFLARE_TUTORIAL_URL,
        target: '_blank',
        rel: 'noreferrer',
        style: { ...s.btnLink, marginBottom: 10 },
      }, '📖 查看「Cloudflare 固定域名」申请与配置教程'),
      h('div', { style: { marginBottom: 8 } },
        h('input', {
          style: s.input,
          type: 'text',
          placeholder: '自定义固定域名 (例如: dsh.yourdomain.com)',
          value: hostnameVal,
          onChange: (e) => setHostnameVal(e.target.value),
        }),
      ),
      h('div', { style: { marginBottom: 8 } },
        h('input', {
          style: s.input,
          type: 'password',
          placeholder: 'Tunnel Token (例如: eyJhIjoi...)',
          value: tokenVal,
          onChange: (e) => setTokenVal(e.target.value),
        }),
      ),
      h('div', {
        style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6, marginBottom: 8 },
      },
        CLOUDFLARE_NETWORK_SELECTS.map(({ key, label, opts }) => h('label', {
          key,
          style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: 'var(--dsw-alias-label-secondary, #6b7280)' },
        },
          label,
          h('select', {
            style: {
              ...s.input, height: 28, fontSize: 12, padding: '0 6px', cursor: 'pointer',
              background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
            },
            value: netVals[key] || '',
            onChange: (e) => setNetVals((v) => ({ ...v, [key]: e.target.value })),
          },
            opts.map(([val, text]) => h('option', { key: val, value: val }, text)),
          ),
        )),
      ),
      h('div', { style: { ...s.muted, fontSize: 11, marginBottom: 8, lineHeight: 1.5 } },
        '网络参数取值来自 Cloudflare 官方白名单；改动需重新开启隧道（关闭→开启）后生效，当前二进制不支持的参数会自动跳过并在日志告警。'
      ),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('button', {
          type: 'submit',
          style: { ...s.btnPri, height: 28, fontSize: 12, padding: '0 12px' },
          disabled: saving,
        }, saving ? '保存中…' : '保存固定域名配置'),
        (tokenVal || hostnameVal) && h('button', {
          type: 'button',
          style: { ...s.btnGhost, height: 28, fontSize: 12, padding: '0 10px' },
          onClick: () => {
            setTokenVal('');
            setHostnameVal('');
            onSave({ token: '', hostname: '' });
          },
        }, '清除'),
        msg && h('span', {
          style: { fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)' },
        }, msg.text),
      ),
    ),
  );
});

// 外部已部署隧道登记卡片：用户自行部署（Docker cloudflared / 其他反向代理）时，
// 插件不下载不管理，仅登记公网地址用于面板展示二维码/URL 与放行 CORS。
const ExternalTunnelCard = React.memo(function ExternalTunnelCard({ ext, onSave }) {
  const [urlVal, setUrlVal] = React.useState(ext?.url ?? '');
  const [saving, setSaving] = React.useState(false);
  const [msg, setMsg] = React.useState(null);

  React.useEffect(() => {
    setUrlVal(ext?.url ?? '');
  }, [ext?.url]);

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      await onSave(urlVal.trim());
      setMsg({ ok: true, text: urlVal.trim() ? '✓ 外部隧道地址已登记' : '✓ 已清除登记' });
    } catch (err) {
      setMsg({ ok: false, text: err.message || '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  return h('div', { style: s.card },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 } },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: s.label }, '外部已部署隧道'),
        h('div', { style: { ...s.muted, marginTop: 2 } },
          '已在 Docker / 服务器上自行部署隧道（如 cloudflared）时，登记公网地址即可在面板展示入口与二维码；插件不会重复下载或管理该隧道。'
        ),
      ),
      h(StatusTag, { running: Boolean(ext?.configured) }),
    ),
    ext?.configured && h(QrBlock, { url: ext?.url, qr: ext?.qr }),
    h('form', { onSubmit: handleSave, style: { marginTop: 10, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h('input', {
        style: { ...s.input, flex: '1 1 220px', minWidth: 0 },
        type: 'text',
        placeholder: 'https://tunnel.yourdomain.com 或 trycloudflare 地址',
        value: urlVal,
        onChange: (e) => setUrlVal(e.target.value),
      }),
      h('button', {
        type: 'submit',
        style: { ...s.btnPri, height: 28, fontSize: 12, padding: '0 12px' },
        disabled: saving,
      }, saving ? '保存中…' : '保存'),
      ext?.configured && h('button', {
        type: 'button',
        style: { ...s.btnGhost, height: 28, fontSize: 12, padding: '0 10px' },
        onClick: () => { setUrlVal(''); onSave(''); },
      }, '清除'),
      msg && h('span', {
        style: { fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)' },
      }, msg.text),
    ),
  );
});

// ---- 自定义允许来源（issue #120：自有域名反代访问代理端口）----
//
// 背景：用户用 Nginx/Caddy 把自有域名反代到 3082 代理端口时，浏览器的 Origin 不在白名单，
// WebSocket 升级被 403、loopback-token 被拒，前端报「DSH 无法连接」。这里让用户显式登记域名。
const CustomOriginsCard = React.memo(function CustomOriginsCard({ origins, onSave }) {
  const [text, setText] = React.useState((origins ?? []).join('\n'));
  const [saving, setSaving] = React.useState(false);
  const [msg, setMsg] = React.useState(null);

  React.useEffect(() => {
    setText((origins ?? []).join('\n'));
  }, [origins]);

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      const res = await onSave(text);
      const rejected = res?.rejectedOrigins ?? [];
      const saved = res?.customOrigins ?? [];
      if (rejected.length) {
        // 部分失败必须逐条报出来：用户粘十几行时不能只说"保存成功"
        // 用整句 + localeT 占位符，避免把片段拼成多个独立的可翻译字面量
        setMsg({ ok: false, text: localeT('已保存 ${n} 条；以下 ${m} 条被忽略（需 http/https 绝对地址）：${list}', { n: saved.length, m: rejected.length, list: rejected.join(', ') }) });
      } else {
        setMsg({ ok: true, text: saved.length ? localeT('✓ 已登记 ${n} 个来源', { n: saved.length }) : '✓ 已清空' });
      }
    } catch (err) {
      setMsg({ ok: false, text: err.message || '保存失败' });
    } finally {
      setSaving(false);
    }
  };

  const count = (origins ?? []).length;
  return h('div', { style: s.card },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 } },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: s.label }, '自定义允许来源（域名反代）'),
        h('div', { style: { ...s.muted, marginTop: 2 } },
          '用自有域名（Nginx / Caddy 等）反代本插件的代理端口时，在此登记该域名，否则页面会提示「DSH 无法连接」。每行一个，需带 https:// 或 http://。'
        ),
      ),
      h(StatusTag, { running: count > 0 }),
    ),
    // 安全提示必须显眼：登记来源等于授权该域名读取本机代理端口的响应
    h('div', {
      style: {
        marginTop: 8, padding: '8px 10px', borderRadius: 6, fontSize: 12, lineHeight: 1.6,
        background: 'var(--dsw-alias-state-warn-bg, #fffbeb)',
        border: '1px solid var(--dsw-alias-state-warn-border, #fde68a)',
        color: 'var(--dsw-alias-label-primary, #0f1115)',
      },
    }, '⚠️ 只登记你自己掌控的域名。登记后，来自该域名的网页将被允许读取本机代理端口的响应（含管理令牌）。不要填公共托管、短链或他人可控制的域名。'),
    h('form', { onSubmit: handleSave, style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
      h('textarea', {
        style: { ...s.input, minHeight: 72, fontFamily: 'monospace', fontSize: 12, resize: 'vertical' },
        placeholder: 'https://dsh.example.com\nhttps://dsh.example.org:8443',
        value: text,
        onChange: (e) => setText(e.target.value),
      }),
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('button', {
          type: 'submit',
          style: { ...s.btnPri, height: 28, fontSize: 12, padding: '0 12px' },
          disabled: saving,
        }, saving ? '保存中…' : '保存'),
        count > 0 && h('button', {
          type: 'button',
          style: { ...s.btnGhost, height: 28, fontSize: 12, padding: '0 10px' },
          onClick: async () => { setText(''); await handleSave({ preventDefault() {} }); },
        }, '清空'),
        msg && h('span', {
          // 正文一律 label-primary（项目不变式）：state-*-primary 是填充色，当文字色在浅底上只有 1.95~4.11:1
          // 失败态改用既有 s.err 那套「红底 + label-primary 正文」的表达，并加边框强调
          style: msg.ok
            ? { fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)' }
            : { fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)', background: 'var(--dsw-alias-state-error-bg,#fef2f2)', border: '1px solid var(--dsw-alias-state-error-border,#fecaca)', borderRadius: 6, padding: '4px 8px' },
        }, msg.text),
      ),
    ),
  );
});

// ---- 访问安全认证卡片 ----

const AccessAuthCard = React.memo(function AccessAuthCard({ auth, rpcCall, onUpdate }) {
  const [enabled, setEnabled] = React.useState(auth?.enabled ?? false);
  const [mode, setMode] = React.useState(auth?.mode ?? 'token_and_password');
  const [scope, setScope] = React.useState(auth?.scope ?? 'all');
  const [adminPolicy, setAdminPolicy] = React.useState(auth?.adminPolicy ?? 'password_unlock');
  const [adminProtection, setAdminProtection] = React.useState(auth?.adminProtection ?? true);

  // 1. 访客访问密码状态
  const [accessPassword, setAccessPassword] = React.useState('');
  const [showAccessPassword, setShowAccessPassword] = React.useState(false);
  const [savingAccess, setSavingAccess] = React.useState(false);
  const [saveAccessSuccess, setSaveAccessSuccess] = React.useState(false);
  const [msgAccess, setMsgAccess] = React.useState(null);

  // 2. 后台管理密码状态
  const [adminPassword, setAdminPassword] = React.useState('');
  const [showAdminPassword, setShowAdminPassword] = React.useState(false);
  const [savingAdmin, setSavingAdmin] = React.useState(false);
  const [saveAdminSuccess, setSaveAdminSuccess] = React.useState(false);
  const [msgAdmin, setMsgAdmin] = React.useState(null);

  const [topMsg, setTopMsg] = React.useState(null);

  // 解锁成功后清除"操作已被拦截"等错误提示（解锁发生在 BridgePanel，这里需监听）
  React.useEffect(() => {
    const off = onUnlocked(() => {
      setTopMsg(null);
      setMsgAccess(null);
      setMsgAdmin(null);
    });
    return off;
  }, []);

  React.useEffect(() => {
    if (auth) {
      setEnabled(auth.enabled ?? false);
      setMode(auth.mode ?? 'token_and_password');
      setScope(auth.scope ?? 'all');
      setAdminPolicy(auth.adminPolicy ?? 'password_unlock');
      setAdminProtection(auth.adminProtection ?? true);
    }
  }, [auth]);

  const handleToggleEnabled = async () => {
    const prev = enabled;
    const next = !enabled;
    // 开启安全防护但尚未设置任何密码
    const noPasswordYet = !auth?.hasPassword && !auth?.hasAdminPassword;
    if (next && noPasswordYet && mode !== 'token_only') {
      if (mode === 'password_only') {
        // password_only 模式必须已有密码才能开启（服务端同样强制），就地引导设密码
        window.alert(localeT('「仅密码 / PIN 码登录」模式必须先设置访问密码才能开启安全防护。\n\n请先在下方「设置外部访客访问密码 / PIN 码」输入密码并点击「保存访问密码」，然后再开启。'));
        setTopMsg({ ok: false, text: '请先设置访客访问密码，再开启安全防护' });
        return;
      }
      const go = window.confirm(
        localeT('⚠️ 您尚未设置任何访问密码或管理密码。\n\n开启安全防护后，任何知道局域网 IP / 隧道地址的访客仍可直接进入（当前相当于"免密开放"状态）。\n\n是否仍要开启？建议先关闭，在下方「设置外部访客访问密码」处设置密码后再开启。')
      );
      if (!go) return;
    }
    setEnabled(next);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authUpdateConfig, { enabled: next });
      if (!res?.ok) throw new Error(res?.error?.message || '更新失败');
      setTopMsg({ ok: true, text: next
        ? (noPasswordYet
          ? '✓ 安全防护已开启（注意：尚未设置密码，访客仍可免密进入，请立即在下方设置访问密码）'
          : '✓ 访问安全认证已开启（现有登录态已刷新）')
        : '✓ 访问安全认证已关闭（访问免密，管理保护不受影响）' });
      onUpdate?.();
    } catch (e) {
      setEnabled(prev);
      setTopMsg({ ok: false, text: e.message || '更新失败' });
    }
  };

  const handleToggleAdminProtection = async () => {
    const prev = adminProtection;
    const next = !adminProtection;
    setAdminProtection(next);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authUpdateConfig, { adminProtection: next });
      if (!res?.ok) throw new Error(res?.error?.message || '更新失败');
      setTopMsg({ ok: true, text: next ? '✓ 管理保护已开启（修改配置需管理密码）' : '✓ 管理保护已关闭（修改配置免密，请谨慎）' });
      onUpdate?.();
    } catch (e) {
      setAdminProtection(prev);
      setTopMsg({ ok: false, text: e.message || '更新失败' });
    }
  };

  const handleChangeMode = async (m) => {
    // 切换到「仅密码登录」但尚未设置任何密码：提前引导先设密码，避免切过去后
    // 无密码可登录（服务端同样有守卫拒绝，双保险防自我锁死）
    if (m === 'password_only' && !auth?.hasPassword && !auth?.hasAdminPassword) {
      window.alert(localeT('「仅密码 / PIN 码登录」需要先设置访问密码。\n\n请在下方「设置外部访客访问密码 / PIN 码」处输入密码并点击「保存访问密码」，然后再切换到此模式或开启安全防护。'));
      setTopMsg({ ok: false, text: '请先在下方设置访客访问密码，再切换为「仅密码登录」模式' });
      return;
    }
    const prev = mode;
    setMode(m);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authUpdateConfig, { mode: m });
      if (!res?.ok) throw new Error(res?.error?.message || '更新失败');
      setTopMsg({ ok: true, text: '✓ 外部验证模式已切换，已刷新全域登录态' });
      onUpdate?.();
    } catch (e) {
      setMode(prev);
      setTopMsg({ ok: false, text: e.message || '更新失败' });
    }
  };

  const handleChangeScope = async (sc) => {
    const prev = scope;
    setScope(sc);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authUpdateConfig, { scope: sc });
      if (!res?.ok) throw new Error(res?.error?.message || '更新失败');
      setTopMsg({ ok: true, text: '✓ 防护生效范围已更新' });
      onUpdate?.();
    } catch (e) {
      setScope(prev);
      setTopMsg({ ok: false, text: e.message || '更新失败' });
    }
  };

  const handleChangeAdminPolicy = async (pol) => {
    const prev = adminPolicy;
    setAdminPolicy(pol);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authUpdateConfig, { adminPolicy: pol });
      if (!res?.ok) throw new Error(res?.error?.message || '更新失败');
      setTopMsg({ ok: true, text: '✓ 远程管理防篡改策略已更新' });
      onUpdate?.();
    } catch (e) {
      setAdminPolicy(prev);
      setTopMsg({ ok: false, text: e.message || '更新失败' });
    }
  };

  // 保存访客访问密码
  const handleSaveAccessPassword = async () => {
    setSavingAccess(true);
    setMsgAccess(null);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authUpdateConfig, { password: accessPassword });
      if (res?.ok) {
        setSaveAccessSuccess(true);
        setMsgAccess({ ok: true, text: '✓ 访客访问密码已成功保存！原有的历史访客会话已全部安全刷新。' });
        setAccessPassword('');
        setTimeout(() => setSaveAccessSuccess(false), 3500);
        onUpdate?.();
      } else {
        setMsgAccess({ ok: false, text: res?.error?.message || '保存失败' });
      }
    } catch (e) {
      setMsgAccess({ ok: false, text: e.message || '保存失败' });
    } finally {
      setSavingAccess(false);
    }
  };

  // 保存后台管理密码
  const handleSaveAdminPassword = async () => {
    setSavingAdmin(true);
    setMsgAdmin(null);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authUpdateConfig, { adminPassword });
      if (res?.ok) {
        setSaveAdminSuccess(true);
        setMsgAdmin({ ok: true, text: '✓ 后台管理密码已成功保存！远程管理解锁状态已重置生效。' });
        setAdminPassword('');
        setTimeout(() => setSaveAdminSuccess(false), 3500);
        onUpdate?.();
      } else {
        setMsgAdmin({ ok: false, text: res?.error?.message || '保存失败' });
      }
    } catch (e) {
      setMsgAdmin({ ok: false, text: e.message || '保存失败' });
    } finally {
      setSavingAdmin(false);
    }
  };

  const handleRegenerateToken = async () => {
    if (!confirm(localeT('重置后，之前包含旧 Token 的二维码和分享链接将立即失效。是否确认重置？'))) return;
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.authRegenerateToken, {});
      if (!res?.ok) throw new Error(res?.error?.message || '重置失败');
      setTopMsg({ ok: true, text: '✓ 安全 Token 已重置，二维码与专属链接已刷新' });
      onUpdate?.();
    } catch (e) {
      setTopMsg({ ok: false, text: e.message || '重置失败' });
    }
  };

  const scopeLabel = scope === 'all' ? '全部通道 (局域网+公网)' : scope === 'public_only' ? '仅公网隧道' : '仅局域网';
  const modeLabel = mode === 'token_and_password' ? '扫码免密 + 密码' : mode === 'password_only' ? '仅密码登录' : '仅安全 Token';
  const adminLabel = adminPolicy === 'password_unlock' ? '需密码解锁' : adminPolicy === 'local_only' ? '仅限电脑本机管理' : '宽松模式';

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
    // ---- 顶部总控与状态概览卡片 ----
    h('div', { style: s.card },
      h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 },
      },
        h('div', { style: { flex: '1 1 260px' } },
          h('div', { style: { ...s.label, fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 } },
            '🔐 全局访问安全防护体系',
          ),
          h('div', { style: { ...s.muted, marginTop: 4 } },
            '集成外部访问门禁拦截与管理后台防篡改控制，双重守护远程会话与网络配置安全',
          ),
        ),
        h('button', {
          style: { ...(enabled ? s.btnPri : s.btnGhost), whiteSpace: 'nowrap', flexShrink: 0 },
          onClick: handleToggleEnabled,
        }, enabled ? '✓ 已启用安全防护' : '未开启安全防护'),
      ),

      enabled && h('div', {
        style: {
          display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 14, paddingTop: 12,
          borderTop: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
        },
      },
        h('div', {
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 10px',
            borderRadius: 16, fontSize: 11, background: 'var(--dsw-alias-bg-layer-2,#f3f4f6)',
            color: 'var(--dsw-alias-label-secondary,#4b5563)',
          },
        }, '🌐 保护范围: ', h('strong', { style: { color: 'var(--dsw-alias-brand-primary,#4f6ef7)' } }, scopeLabel)),
        h('div', {
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 10px',
            borderRadius: 16, fontSize: 11, background: 'var(--dsw-alias-bg-layer-2,#f3f4f6)',
            color: 'var(--dsw-alias-label-secondary,#4b5563)',
          },
        }, '🔑 外部验证: ', h('strong', { style: { color: 'var(--dsw-alias-brand-primary,#4f6ef7)' } }, modeLabel)),
        h('div', {
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 10px',
            borderRadius: 16, fontSize: 11, background: 'var(--dsw-alias-bg-layer-2,#f3f4f6)',
            color: 'var(--dsw-alias-label-secondary,#4b5563)',
          },
        }, '🔒 后台防篡改: ', h('strong', { style: { color: 'var(--dsw-alias-label-primary, #0f1115)' } }, adminLabel)),
      ),

      topMsg && h('div', {
        style: {
          marginTop: 12, padding: '8px 12px', borderRadius: 6, fontSize: 12,
          background: topMsg.ok ? 'var(--dsw-alias-state-success-bg,#ecfdf5)' : 'var(--dsw-alias-state-error-bg,#fef2f2)',
          color: 'var(--dsw-alias-label-primary, #0f1115)',
        },
      }, topMsg.text),

      // 访问认证已开启但尚未设置任何密码/Token 保护：局域网/公网访客可免密进入，高危提示
      enabled && !auth?.hasPassword && !auth?.hasAdminPassword && h('div', {
        style: {
          marginTop: 12, padding: '10px 14px', borderRadius: 6, fontSize: 12,
          background: 'var(--dsw-alias-state-error-bg,#fef2f2)',
          border: '1px solid var(--dsw-alias-state-error-border,#fecaca)',
          color: 'var(--dsw-alias-label-primary, #0f1115)',
          lineHeight: 1.6,
        },
      }, '⚠️ ', h('strong', null, '尚未设置任何访问密码或管理密码'),
        ' —— 此时“访问认证已开启”但任何知道局域网 IP / 隧道地址的人都能直接进入（隧道入口自身不设防，详见下方安全须知）。',
        '建议立即在下方设置', h('strong', null, '访客访问密码'), '或', h('strong', null, '管理密码'), '后再对外开放。'),
    ),

    h(React.Fragment, null,
      // =========================================================================
      // ---- 第一道防线：外部访问门禁（控制谁能进入 Web 界面使用 AI） ----
      // =========================================================================
      // 第一道防线卡片：已开启防护，或【尚未设置任何密码】时始终显示——
      // 未设密码时必须给出密码输入框，否则用户开启防护（尤其 password_only）后
      // 会因无密码被锁在登录墙外且找不到设密码入口（自我锁死，v2.10.5 修复）。
      (enabled || !auth?.hasPassword) && h('div', { style: s.card },
        h('div', { style: { marginBottom: 14 } },
          h('div', { style: { ...s.label, fontSize: 14, display: 'flex', alignItems: 'center', gap: 6 } },
            '🛡️ 第一道防线：外部访问门禁（控制谁能使用 AI）',
          ),
          h('div', { style: { ...s.muted, marginTop: 3 } },
            '控制外部设备通过局域网 IP 或公网隧道（Cloudflare/自建隧道）进入 DSH 聊天界面时的身份验证方式',
          ),
        ),

        // 验证模式选择
        h('div', { style: { marginBottom: 16 } },
          h('label', { style: { ...s.label, display: 'block', marginBottom: 8, fontSize: 12 } }, '验证模式选择'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            [
              { id: 'token_and_password', title: '🟢 扫码免密 + 密码认证 (推荐)', desc: '二维码自带专属 Token 扫码秒进；直接输 IP/公网域名需输密码' },
              { id: 'password_only', title: '🔑 仅密码 / PIN 码登录', desc: '所有外部访问必须手动输入访问密码方可进入' },
              { id: 'token_only', title: '🎫 仅安全 Token 免密', desc: '仅持有带安全 Token 的二维码或专属分享链接方可进入' },
            ].map(opt => {
              const isSel = mode === opt.id;
              return h('div', {
                key: opt.id,
                onClick: () => handleChangeMode(opt.id),
                style: {
                  flex: '1 1 200px',
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: `1px solid ${isSel ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : 'var(--dsw-alias-border-l2,#e5e7eb)'}`,
                  background: isSel ? 'var(--dsw-alias-state-info-bg,#eff6ff)' : 'var(--dsw-alias-bg-layer-2,#f9fafb)',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                },
              },
                h('div', { style: { fontSize: 13, fontWeight: isSel ? 600 : 500, color: isSel ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : 'var(--dsw-alias-label-primary,currentColor)' } }, opt.title),
                h('div', { style: { ...s.muted, fontSize: 11, marginTop: 4 } }, opt.desc),
              );
            })
          ),
        ),

        // 防护生效范围
        h('div', { style: { marginBottom: 16 } },
          h('label', { style: { ...s.label, display: 'block', marginBottom: 8, fontSize: 12 } }, '防护生效通道'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            [
              { id: 'all', title: '全部通道防护 (推荐)', desc: '局域网 IP 直连与公网隧道全部受安全保护' },
              { id: 'public_only', title: '仅公网隧道开启防护', desc: '局域网内设备直接免密直连，公网隧道强制验证' },
              { id: 'lan_only', title: '仅局域网开启防护', desc: '仅局域网直连需验证，公网隧道不开启' },
            ].map(opt => {
              const isSel = scope === opt.id;
              return h('div', {
                key: opt.id,
                onClick: () => handleChangeScope(opt.id),
                style: {
                  flex: '1 1 180px',
                  padding: '9px 12px',
                  borderRadius: 8,
                  border: `1px solid ${isSel ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : 'var(--dsw-alias-border-l2,#e5e7eb)'}`,
                  background: isSel ? 'var(--dsw-alias-state-info-bg,#eff6ff)' : 'var(--dsw-alias-bg-layer-2,#f9fafb)',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                },
              },
                h('div', { style: { fontSize: 13, fontWeight: isSel ? 600 : 500, color: isSel ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : 'var(--dsw-alias-label-primary,currentColor)' } }, opt.title),
                h('div', { style: { ...s.muted, fontSize: 11, marginTop: 3 } }, opt.desc),
              );
            })
          ),
        ),

        // 访客访问密码输入框 (当非 token_only 时展示)
        mode !== 'token_only' && h('div', { style: { marginBottom: 16 } },
          h('label', { style: { ...s.label, display: 'block', marginBottom: 6, fontSize: 12 } },
            localeT('设置外部访客访问密码 ${status}', {
              status: auth?.hasPassword
                ? localeT('(✓ 已设置访客密码)')
                : localeT('(⚠️ 尚未设置密码，直接输入 IP 将免密)'),
            }),
          ),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('input', {
              type: showAccessPassword ? 'text' : 'password',
              style: { ...s.input, flex: 1 },
              placeholder: auth?.hasPassword ? '输入新密码以修改（留空保存可清除访客密码）' : '设置外部访客访问密码 / PIN 码',
              value: accessPassword,
              onChange: e => setAccessPassword(e.target.value),
            }),
            h('button', {
              style: { ...s.btnGhost, height: 32, fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0 },
              onClick: () => setShowAccessPassword(v => !v),
            }, showAccessPassword ? '隐藏' : '显示'),
            h('button', {
              style: {
                ...s.btnPri, height: 32, fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0,
                background: saveAccessSuccess ? '#047857' : 'var(--dsw-alias-brand-primary, #4f6ef7)',
                // 纯色底必须配纯色前景：#059669 + 白 = 3.77:1（不达 AA），
                // 而继承的 label-primary-foreground 暗色是深色，配中绿底仅 3.3:1。
                color: saveAccessSuccess ? '#ffffff' : 'var(--dsw-alias-label-primary-foreground, #fff)',
                // 前景色继承 s.btnPri 的 var(--dsw-alias-label-primary-foreground)：暗色主题下
                // 品牌色是近白（--dsw-static-neutral-bluish-50 = #f9fafb），硬编码白字会看不见。
                cursor: savingAccess ? 'wait' : 'pointer',
              },
              onClick: handleSaveAccessPassword,
              disabled: savingAccess,
            }, savingAccess ? '保存中…' : saveAccessSuccess ? '✓ 已成功保存！' : '保存访问密码'),
          ),
          h('div', { style: { ...s.muted, fontSize: 11, marginTop: 4 } },
            '💡 当外部朋友或同事未通过二维码扫码，而是直接输入 IP 或公网域名访问时，需输入此密码登录。'
          ),
          msgAccess && h('div', {
            style: {
              marginTop: 8, padding: '6px 12px', borderRadius: 6, fontSize: 12,
              background: msgAccess.ok ? 'var(--dsw-alias-state-success-bg,#ecfdf5)' : 'var(--dsw-alias-state-error-bg,#fef2f2)',
              color: 'var(--dsw-alias-label-primary, #0f1115)',
            },
          }, msgAccess.text),
        ),

        // 免密 Token 管理
        mode !== 'password_only' && h('div', { style: s.block },
          h('label', { style: { ...s.label, display: 'block', marginBottom: 6, fontSize: 12 } }, '免密扫码 Token (专属访问凭据)'),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('code', { style: { ...s.code, flex: 1, padding: '6px 10px', background: 'var(--dsw-alias-bg-layer-1,#fff)', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)' } },
              auth?.secretToken ? `${auth.secretToken.slice(0, 10)}****************` : '未生成'
            ),
            h('button', {
              style: { ...s.btnGhost, height: 32, fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0 },
              onClick: handleRegenerateToken,
              title: '重新生成 Token，使之前分享的旧二维码和链接立即失效',
            }, '🔄 重置安全 Token'),
          ),
          h('div', { style: { ...s.muted, fontSize: 11, marginTop: 4 } },
            '💡 控制台生成的局域网与公网二维码已自动嵌入此 Token，手机扫码即可免密进入聊天界面（但不赋予后台管理设置权限）。'
          ),
        ),
      ),

      // =========================================================================
      // ---- 第二道防线：后台管理防篡改（控制谁能修改本插件所有设置） ----
      // =========================================================================
      h('div', { style: s.card },
        h('div', { style: { marginBottom: 14 } },
          h('div', { style: { ...s.label, fontSize: 14, display: 'flex', alignItems: 'center', gap: 6 } },
            '🔒 第二道防线：管理后台防篡改（控制谁能修改本插件所有设置）',
          ),
          h('div', { style: { ...s.muted, marginTop: 3 } },
            '锁定整个插件设置后台（包含局域网、公网隧道、IM 机器人密钥与安全设置），防止他人随意篡改配置',
          ),
          h('div', {
            style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l2,#e5e7eb)' },
          },
            h('div', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary,currentColor)' } },
              adminProtection ? '🛡️ 管理保护已开启（修改配置需管理密码）' : '⚠️ 管理保护已关闭（修改配置免密）'
            ),
            h('button', {
              type: 'button',
              style: { ...(adminProtection ? s.btnGhost : s.btnPri), height: 28, fontSize: 12, padding: '0 12px' },
              onClick: handleToggleAdminProtection,
            }, adminProtection ? '关闭管理保护' : '开启管理保护'),
          ),
        ),

        // 管理员密码设置
        h('div', { style: { marginBottom: 16 } },
          h('label', { style: { ...s.label, display: 'block', marginBottom: 6, fontSize: 12 } },
            localeT('设置独立管理员密码 ${status}', {
              status: auth?.hasAdminPassword
                ? localeT('(✓ 已设置独立管理密码)')
                : localeT('(未单独设置，默认使用上述访客访问密码)'),
            }),
          ),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('input', {
              type: showAdminPassword ? 'text' : 'password',
              style: { ...s.input, flex: 1 },
              placeholder: auth?.hasAdminPassword ? '输入新密码以修改（留空保存可清除独立管理密码）' : '设置后台管理解锁密码（建议与访客密码不同）',
              value: adminPassword,
              onChange: e => setAdminPassword(e.target.value),
            }),
            h('button', {
              style: { ...s.btnGhost, height: 32, fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0 },
              onClick: () => setShowAdminPassword(v => !v),
            }, showAdminPassword ? '隐藏' : '显示'),
            h('button', {
              style: {
                ...s.btnPri, height: 32, fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0,
                background: saveAdminSuccess ? '#047857' : 'var(--dsw-alias-brand-primary, #4f6ef7)',
                // 纯色底必须配纯色前景（同上：#059669 + 白 = 3.77:1，#047857 + 白 = 5.48:1）。
                color: saveAdminSuccess ? '#ffffff' : 'var(--dsw-alias-label-primary-foreground, #fff)',
                // 同上：不得硬编码前景色，否则暗色主题下品牌色为近白时按钮文字不可见。
                cursor: savingAdmin ? 'wait' : 'pointer',
              },
              onClick: handleSaveAdminPassword,
              disabled: savingAdmin,
            }, savingAdmin ? '保存中…' : saveAdminSuccess ? '✓ 已成功保存！' : '保存管理密码'),
          ),
          h('div', { style: { ...s.muted, fontSize: 11, marginTop: 4, color: 'var(--dsw-alias-brand-primary,#4f6ef7)' } },
            '🔑 核心作用：用于远程设备进入设置后台时的解锁验证。设置后，即便把访问密码告知他人，他人也无法进入设置后台改配置。'
          ),
          msgAdmin && h('div', {
            style: {
              marginTop: 8, padding: '6px 12px', borderRadius: 6, fontSize: 12,
              background: msgAdmin.ok ? 'var(--dsw-alias-state-success-bg,#ecfdf5)' : 'var(--dsw-alias-state-error-bg,#fef2f2)',
              color: 'var(--dsw-alias-label-primary, #0f1115)',
            },
          }, msgAdmin.text),
        ),

        // 远程管理权限控制策略
        h('div', { style: s.block },
          h('label', { style: { ...s.label, display: 'block', marginBottom: 8, fontSize: 12 } }, '远程设备管理权限策略'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            [
              { id: 'password_unlock', title: '🔒 需密码解锁 (推荐)', desc: '远程手机/外网打开本插件设置时默认全局锁定，输入管理密码解锁后方可使用' },
              { id: 'local_only', title: '🚫 仅限电脑本机管理 (最严格)', desc: '远程设备彻底锁定整个设置后台，仅允许在 127.0.0.1 电脑本机上操作' },
              { id: 'open', title: '🔓 宽松模式', desc: '任何已通过第一道防线登录的设备均可直接修改所有配置' },
            ].map(opt => {
              const isSel = adminPolicy === opt.id;
              return h('div', {
                key: opt.id,
                onClick: () => handleChangeAdminPolicy(opt.id),
                style: {
                  flex: '1 1 180px',
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: `1px solid ${isSel ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : 'var(--dsw-alias-border-l2,#e5e7eb)'}`,
                  background: isSel ? 'var(--dsw-alias-state-info-bg,#eff6ff)' : 'var(--dsw-alias-bg-layer-2,#f9fafb)',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                },
              },
                h('div', { style: { fontSize: 13, fontWeight: isSel ? 600 : 500, color: isSel ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : 'var(--dsw-alias-label-primary,currentColor)' } }, opt.title),
                h('div', { style: { ...s.muted, fontSize: 11, marginTop: 4 } }, opt.desc),
              );
            })
          ),
        ),
      ),
    ),
  );
});

// ---- 同平台多账号（issue #78）----
//
// 一个平台类型（platformId：feishu/wechat/qq/telegram）下可以有 N 个账号实例
// （instanceId：迁移来的首个账号为 type，新增账号为 type:2、type:3…）。
// 每个实例独立凭证/白名单/会话归属，服务端 listPlatforms 以 instanceId 为键返回
// status（含 instanceId / platformId / displayName），面板据此按类型过滤出账号列表。

/** 单类型账号上限：与服务端硬校验保持一致（超出时服务端返回可读错误） */
const PLATFORM_ACCOUNT_LIMIT = 10;

/**
 * 从 listPlatforms 返回值里过滤出某个平台类型下的全部账号（保持服务端返回顺序 =
 * 账号配置顺序）。兼容旧服务端：没有 platformId/instanceId 时按对象键推断类型，
 * 旧数据 `platforms[type]` 视为该类型唯一的账号。
 * @param {Record<string, object>|null|undefined} platforms
 * @param {string} type
 * @returns {{ instanceId: string, status: object }[]}
 */
function platformAccountsOf(platforms, type) {
  const accounts = [];
  for (const [key, status] of Object.entries(platforms ?? {})) {
    if (!status || typeof status !== 'object') continue;
    const keyType = String(status.instanceId ?? key).split(':')[0];
    const platformType = status.platformId ?? status.id ?? keyType;
    if (platformType !== type) continue;
    accounts.push({ instanceId: status.instanceId ?? key, status });
  }
  return accounts;
}

/**
 * 账号展示名：优先用服务端 displayName（name 为空时由服务端合成「平台名 + 序号」，
 * 见契约 §1）；旧服务端没有该字段时按同样的规则在本地兜底。
 */
function accountDisplayName(status, platformLabel, index) {
  const displayName = typeof status?.displayName === 'string' ? status.displayName.trim() : '';
  return displayName || `${platformLabel} ${index}`;
}

function isPlatformStatusActive(status) {
  return status === 'connected' || status === 'starting' || status === 'reconnecting';
}

/**
 * 更新提示里的 releaseNotes 归一化。
 *
 * 背景：`package.json` 的 releaseNotes 由 npm registry 原样带回（`lib/index.js` 的
 * `checkVersion()`），旧版本写的是一整段长文（无换行、带【v2.14.0】前缀与 `**` 强调符），
 * 在卡片的 `white-space: pre-line` 容器里会挤成一坨、和下方说明混在一起。这里统一归一：
 *   ① 去掉开头的「【vX.Y.Z】」版本前缀（卡片标题已有版本号，避免重复）；
 *   ② 按行拆分；单行过长（历史版本的整段写法）再按分号/句号拆成短句；
 *   ③ 去掉 markdown 强调符与多余空白；④ 最多 8 条、每条最多 120 字（超出显示省略号）。
 * 只用于渲染，不修改 registry 原始内容。
 */
function formatReleaseNotes(notes) {
  if (typeof notes !== 'string') return [];
  const text = notes.trim();
  if (!text) return [];
  const withoutVersion = text.replace(/^【\s*v?\d+(?:\.\d+)*\s*】\s*/i, '');
  const lines = [];
  for (const raw of withoutVersion.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.length > 80) {
      // 历史版本的"一整段"写法：按分号/句号拆句，避免在卡片里显示成一大坨
      for (const part of line.split(/[；;]/)) {
        const sentence = part.trim().replace(/[。.]$/, '');
        if (sentence) lines.push(sentence);
      }
    } else {
      lines.push(line.replace(/^[•·\-*]\s+/, ''));
    }
  }
  return lines
    .map((line) => line.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((line) => (line.length > 120 ? `${line.slice(0, 118)}…` : line));
}

// ---- 通用 IM 平台卡片 ----

function PlatformCard({
  platformId,
  platformName,
  platformDesc,
  rpcCall,
  platformRecommended = false,
  // 多账号（issue #78）：instanceId 是服务端唯一键，卡片内所有平台 RPC 都用它定位账号；
  // displayName 用于卡片头部展示；accountIndex/accountCount 用于「账号 N/M」标记。
  instanceId,
  displayName = '',
  accountIndex = 1,
  accountCount = 1,
  highlight = false,
  onAccountRemoved,
  onAccountRenamed,
}) {
  const [platform, setPlatform] = React.useState(null);
  const [err, setErr] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [showHelp, setShowHelp] = React.useState(false);

  // 账号备注名草稿：服务端在 status.config.name 回传已保存的备注名（未设置为空串）；
  // 输入框失焦 / 回车时经 platformSetConfig 保存，空串表示清除备注、回到自动展示名。
  const savedAccountName = typeof platform?.config?.name === 'string' ? platform.config.name : undefined;
  const [nameDraft, setNameDraft] = React.useState('');
  React.useEffect(() => {
    if (savedAccountName !== undefined) setNameDraft(savedAccountName);
  }, [savedAccountName, instanceId]);

  // 「添加账号」后新卡片要滚入可视区并短暂高亮（highlight 由父组件按 instanceId 下发）
  const cardRef = React.useRef(null);
  React.useEffect(() => {
    if (!highlight) return;
    const el = cardRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
    }
  }, [highlight, platform?.instanceId]);

  // 卡片容器：新添账号短暂高亮（品牌色描边），便于在账号列表里定位
  const cardStyle = highlight
    ? {
        ...s.card,
        border: '1px solid var(--dsw-alias-brand-primary,#4f6ef7)',
        boxShadow: '0 0 0 1px var(--dsw-alias-brand-primary,#4f6ef7)',
      }
    : s.card;

  // 高级设置本地草稿
  const [cfgDraft, setCfgDraft] = React.useState(null);
  React.useEffect(() => {
    if (platform?.config && !cfgDraft) {
      setCfgDraft({
        digestIntervalSec:  String(platform.config.digestIntervalSec  ?? 300),
        approvalTimeoutSec: String(platform.config.approvalTimeoutSec ?? 600),
        maxMessageChars:    String((platform.config.maxMessageChars >= 500 ? platform.config.maxMessageChars : null) ?? (platformId === 'telegram' ? 4096 : 2000)),
        sendChunkDelayMs:   String(platform.config.sendChunkDelayMs   ?? 1500),
        groupAutoApprove:   Boolean(platform.config.groupAutoApprove),
        alwaysNotifyAsk:    platform.config.alwaysNotifyAsk === true,
        changesDigest:      platform.config.changesDigest !== false,
        steerMode:          Boolean(platform.config.steerMode),
        // issue #77：少这一项时勾选框恒为未勾选（功能实际是开的），无法从 UI 看出真实状态
        showActivity:       platform.config.showActivity === true,
        streamReply:        platform.config.streamReply !== false,
        appId: platform.config.appId ?? '',
        // Secret 不由后端回传；空值表示沿用已保存密钥
        appSecret: '',
        domain: platform.config.domain ?? 'feishu',
        botToken: '',
        proxy: platform.config.proxy ?? '',
        // 会话级配置：留空 = 使用 DSH 默认值
        agentPreset: platform.config.agentPreset ?? '',
        cwd: platform.config.cwd ?? '',
        agentProvider: platform.config.agentProvider ?? '',
        agentModel: platform.config.agentModel ?? '',
      });
    }
  }, [platform?.config, platformId]);

  // 本机可用的 DSH agent preset（旧版本 DSH 返回 available:false → 退化为手填）
  const [presetOptions, setPresetOptions] = React.useState(null);
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await rpcCall(BRIDGE_ENDPOINTS.listAgentPresets, {});
        if (!cancelled && r?.ok) setPresetOptions(r.value ?? { available: false, presets: [] });
      } catch { /* 读取失败保持手填 */ }
    })();
    return () => { cancelled = true; };
  }, [rpcCall]);

  const loadInFlightRef = React.useRef(false);
  const seqRef = React.useRef(0);
  const load = React.useCallback(async (quiet = false) => {
    if (loadInFlightRef.current) return;
    loadInFlightRef.current = true;
    const currentSeq = ++seqRef.current;
    try {
      // 用通用端点读取平台状态（不执行登录操作，只获取状态）
      const r = await rpcCall(BRIDGE_ENDPOINTS.listPlatforms, {});
      if (currentSeq !== seqRef.current) return; // 丢弃过时响应
      if (!r?.ok) throw new Error(r?.error?.message ?? 'RPC failed');
      const allPlatforms = r.value ?? {};
      // 多账号：listPlatforms 以 instanceId 为键；旧服务端键仍是 platformId（= 迁移账号的
      // instanceId），两种情况下按 instanceId 精确取本卡片对应的那一个账号。
      setPlatform(allPlatforms[instanceId] ?? null);
      if (!quiet) setErr(null);
    } catch (e) {
      if (currentSeq === seqRef.current && !quiet) setErr(e.message);
    } finally {
      loadInFlightRef.current = false;
    }
  }, [rpcCall, instanceId]);

  // 轮询：登录中（qr/scaned）快速刷新，其余放慢
  React.useEffect(() => {
    load();
    const activeLogin = platform?.login && (platform.login.phase === 'qr' || platform.login.phase === 'scaned');
    const interval = activeLogin ? 1500 : 3000;
    const t = setInterval(() => load(true), interval);
    return () => clearInterval(t);
  }, [load, platform?.login?.phase]);

  const act = React.useCallback(async (endpoint, payload) => {
    setBusy(true);
    try {
      // 多账号：所有平台操作统一按 instanceId 定位账号（服务端兼容回退 platformId）
      const r = await rpcCall(endpoint, { instanceId, ...payload });
      if (!r?.ok) throw new Error(r?.error?.message ?? 'RPC failed');
      setPlatform(r.value);
      setErr(null);
      await load(true);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }, [rpcCall, load, instanceId]);

  const onLogin = React.useCallback(() => act(BRIDGE_ENDPOINTS.platformLogin, {}), [act]);
  // 飞书一键创建应用：官方 registerApp 扫码流程（返回后由轮询刷新二维码与结果）
  const onRegisterApp = React.useCallback(() => act(BRIDGE_ENDPOINTS.platformLogin, { qrType: 'register' }), [act]);
  // QQ 扫码绑定机器人：官方 @tencent-connect/qqbot-connector 流程
  // （手机 QQ 扫码后由开放平台回传 AppID/AppSecret，无需手工填）
  const onBindQqBot = React.useCallback(() => act(BRIDGE_ENDPOINTS.platformLogin, { qrType: 'bind' }), [act]);
  // 重新生成二维码：飞书作废旧设备码 / QQ 中止当前绑定任务并换新码
  const onRefreshQr = React.useCallback(
    () => act(BRIDGE_ENDPOINTS.platformLogin, { qrType: platformId === 'qq' ? 'bind' : 'register', refresh: true }),
    [act, platformId],
  );
  const onStop  = React.useCallback(() => act(BRIDGE_ENDPOINTS.platformStop, {}), [act]);
  // 断开后重连：凭证仍在（configured）时直接用已存凭证重启网关，无需重新扫码；
  // 只有解绑后（无凭证）才走扫码/绑定流程
  const onReconnect = React.useCallback(() => {
    if (platform?.configured) return act(BRIDGE_ENDPOINTS.platformStart, {});
    return act(BRIDGE_ENDPOINTS.platformLogin, {});
  }, [act, platform?.configured]);

  // 保存备注名（失焦 / 回车触发，不增加额外按钮点击）：只写本账号的 name 字段
  const saveAccountName = React.useCallback(async () => {
    const next = nameDraft.trim();
    if (next === (savedAccountName ?? '').trim()) return;
    await act(BRIDGE_ENDPOINTS.platformSetConfig, { name: next });
    onAccountRenamed?.(instanceId);
  }, [act, nameDraft, savedAccountName, onAccountRenamed, instanceId]);

  // 移除账号（高危）：二次确认后按 instanceId 删除该账号的配置与会话归属；
  // 只删该插件账号，不动 DSH 会话本身。最后一个账号也允许移除（类型回到空状态）。
  const removeAccount = React.useCallback(async () => {
    if (busy) return;
    const label = displayName || platformName;
    // displayName 可能是服务端合成的中文展示名（如「飞书 2」）：英文界面下先过本地化
    // 词典再嵌入确认文案；用户自定义备注名不在词典中，原样展示。
    if (!window.confirm(localeT('确认移除账号「${name}」？将停止该账号并删除其配置与会话归属；DSH 会话本身不会被删除。', { name: localeT(label) }))) return;
    setBusy(true);
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.platformRemoveAccount, { instanceId });
      if (!r?.ok) throw new Error(r?.error?.message ?? '移除账号失败');
      setErr(null);
      onAccountRemoved?.(instanceId);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }, [busy, displayName, platformName, rpcCall, instanceId, onAccountRemoved]);

  // 白名单管理
  const [newId, setNewId] = React.useState('');
  const addAllow = React.useCallback(async () => {
    const id = newId.trim();
    if (!id) return;
    const list = [...(platform?.allowFrom ?? []), id];
    setBusy(true);
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.platformSetAllowFrom, { instanceId, allowFrom: list });
      if (!r?.ok) throw new Error(r?.error?.message ?? '添加白名单失败');
      setPlatform(r.value);
      setNewId('');
      setErr(null);
      await load(true);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }, [rpcCall, instanceId, newId, platform?.allowFrom, load]);
  const removeAllow = React.useCallback(async (id) => {
    const list = (platform?.allowFrom ?? []).filter((x) => x !== id);
    await act(BRIDGE_ENDPOINTS.platformSetAllowFrom, { allowFrom: list });
  }, [act, platform?.allowFrom]);
  const handleNewId = React.useCallback((e) => setNewId(e.target.value), []);

  // 密码明文/密文切换
  const [showSecret, setShowSecret] = React.useState(false);

  // 恢复推荐默认值
  const resetDefaults = React.useCallback(() => {
    setCfgDraft((d) => ({
      ...d,
      digestIntervalSec: '300',
      approvalTimeoutSec: '600',
      maxMessageChars: platformId === 'telegram' ? '4096' : '2000',
      sendChunkDelayMs: '1500',
    }));
  }, [platformId]);

  // 高级设置保存
  const saveConfig = React.useCallback(async () => {
    if (!cfgDraft) return;
    // 非法数字输入回落到当前配置值/默认值，避免 NaN 发到服务端且使 cfgDirty 永真
    const num = (v, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const payload = {
      digestIntervalSec:  num(cfgDraft.digestIntervalSec,  platform?.config?.digestIntervalSec  ?? 300),
      approvalTimeoutSec: num(cfgDraft.approvalTimeoutSec, platform?.config?.approvalTimeoutSec ?? 600),
      maxMessageChars:    num(cfgDraft.maxMessageChars,    platform?.config?.maxMessageChars    ?? 2000),
      sendChunkDelayMs:   num(cfgDraft.sendChunkDelayMs,   platform?.config?.sendChunkDelayMs   ?? 1500),
      // 会话级配置：空串表示清除该设置、回落 DSH 默认值
      agentPreset:   (cfgDraft.agentPreset ?? '').trim(),
      cwd:           (cfgDraft.cwd ?? '').trim(),
      agentProvider: (cfgDraft.agentProvider ?? '').trim(),
      agentModel:    (cfgDraft.agentModel ?? '').trim(),
    };
    // QQ / 飞书 / Telegram 平台额外携带凭证
    if (platformId === 'qq') {
      payload.appId = cfgDraft.appId.trim();
      // QQ 对接改为官方 SDK 后字段名统一为 appSecret（与飞书一致）
      payload.appSecret = cfgDraft.appSecret.trim();
    } else if (platformId === 'feishu') {
      payload.appId = cfgDraft.appId.trim();
      payload.appSecret = cfgDraft.appSecret.trim();
      payload.domain = cfgDraft.domain || 'feishu';
    } else if (platformId === 'telegram') {
      payload.botToken = cfgDraft.botToken.trim();
      payload.proxy = cfgDraft.proxy.trim();
    }
    await act(BRIDGE_ENDPOINTS.platformSetConfig, payload);
  }, [act, cfgDraft, platformId]);
  const cfgDirty = cfgDraft && platform?.config && (
    Number(cfgDraft.digestIntervalSec)  !== platform.config.digestIntervalSec  ||
    Number(cfgDraft.approvalTimeoutSec) !== platform.config.approvalTimeoutSec ||
    Number(cfgDraft.maxMessageChars)    !== platform.config.maxMessageChars    ||
    Number(cfgDraft.sendChunkDelayMs)   !== platform.config.sendChunkDelayMs   ||
    (cfgDraft.agentPreset ?? '')   !== (platform.config.agentPreset ?? '')     ||
    (cfgDraft.cwd ?? '')           !== (platform.config.cwd ?? '')             ||
    (cfgDraft.agentProvider ?? '') !== (platform.config.agentProvider ?? '')   ||
    (cfgDraft.agentModel ?? '')    !== (platform.config.agentModel ?? '')      ||
    (platformId === 'qq' && (
      cfgDraft.appId !== (platform.config.appId ?? '') ||
      cfgDraft.appSecret !== (platform.config.appSecret ?? '')
    )) ||
    (platformId === 'feishu' && (
      cfgDraft.appId !== (platform.config.appId ?? '') ||
      cfgDraft.appSecret !== (platform.config.appSecret ?? '')
    )) ||
    (platformId === 'telegram' && (
      cfgDraft.botToken !== '' ||
      cfgDraft.proxy !== (platform.config.proxy ?? '')
    ))
  );

  if (!platform && !err) {
    return h('div', { style: cardStyle, ref: cardRef },
      h('div', { style: s.label }, displayName || platformName),
      h('div', { style: { ...s.muted, marginTop: 6 } }, '加载中…'),
    );
  }

  const connected = isPlatformStatusActive(platform?.status);
  const login = platform?.login ?? {};
  const showQr = login.phase === 'qr' || login.phase === 'scaned';
  const statusLabel = platform?.status === 'connected' ? '已连接'
    : platform?.status === 'starting' ? '连接中…'
    : platform?.status === 'reconnecting' ? '重连中…'
    : platform?.status === 'paused' ? '暂停（会话过期）'
    : platform?.status === 'error' ? '错误'
    : '未连接';

  return h('div', { style: cardStyle, ref: cardRef },
    // 卡片头部：account displayName（用户备注名或「平台名 + 序号」）+ 状态 + 移除账号
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 } },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { ...s.label, display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
          platformId === 'wechat' && h(Icons.wechat, { style: { color: '#07C160', width: 20, height: 20 } }),
          platformId === 'qq' && h(Icons.qq, { style: { color: '#12B7F5', width: 20, height: 20 } }),
          platformId === 'feishu' && h(Icons.feishu, { style: { color: '#00D6B9', width: 20, height: 20 } }),
          platformId === 'telegram' && h(Icons.telegram, { style: { color: '#24A1DE', width: 20, height: 20 } }),
          displayName || platformName,
          accountCount > 1 && h('span', {
            style: {
              fontSize: 10, lineHeight: '16px', padding: '0 6px', borderRadius: 8,
              border: '1px solid var(--dsw-alias-border-l2,#d1d5db)',
              color: 'var(--dsw-alias-label-tertiary,#6b7280)',
              background: 'var(--dsw-alias-bg-layer-1,#fff)',
              fontWeight: 500, flexShrink: 0,
            },
          }, localeT('账号 ${index}/${total}', { index: accountIndex, total: accountCount })),
          platformRecommended && accountIndex === 1 && h('span', {
            style: {
              fontSize: 10, lineHeight: '16px', padding: '0 6px', borderRadius: 8,
              border: '1px solid var(--dsw-alias-brand-primary,#4f6ef7)',
              color: 'var(--dsw-alias-brand-primary,#4f6ef7)',
              background: 'var(--dsw-alias-state-info-bg,#eff6ff)',
              fontWeight: 600, flexShrink: 0,
            },
          }, '推荐'),
        ),
        h('div', { style: { ...s.muted, marginTop: 2 } }, platformDesc),
      ),
      h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 } },
        h(StatusTag, { status: platform?.status, running: connected }),
        h('button', {
          style: {
            ...s.btnGhost,
            color: 'var(--dsw-alias-label-primary, #0f1115)',
            borderColor: 'var(--dsw-alias-state-error-primary,#dc2626)',
            height: 28,
            padding: '0 10px',
            fontSize: 12,
            opacity: busy ? 0.5 : 1,
          },
          disabled: busy,
          onClick: removeAccount,
          title: localeT('停止该账号并删除其配置与会话归属（不会删除 DSH 会话本身）'),
        }, '移除账号'),
      ),
    ),

    // 账号备注名：失焦 / 回车保存（走 platformSetConfig 的 name 字段）。
    // 单账号时也展示（用于给账号起个可读名字），不引入额外点击步骤。
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' } },
      h('input', {
        style: { ...s.input, flex: '1 1 220px', minWidth: 0 },
        placeholder: localeT('备注名（可选，用于区分同平台多个账号）'),
        value: nameDraft,
        onChange: (e) => setNameDraft(e.target.value),
        onBlur: () => { void saveAccountName(); },
        onKeyDown: (e) => { if (e.key === 'Enter') e.currentTarget.blur(); },
        disabled: busy,
      }),
    ),

    // 快捷入口：使用说明 / 开放平台 / 命令速查
    h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
      platformId === 'wechat' && h('a', {
        href: 'https://github.com/wenbin-wb/dsh-bridge/blob/main/docs/wechat-usage.md',
        target: '_blank', rel: 'noopener noreferrer',
        style: s.btnGhost,
      }, '📖 微信使用说明'),
      platformId === 'qq' && h('a', {
        href: 'https://github.com/wenbin-wb/dsh-bridge/blob/main/docs/qq-usage.md',
        target: '_blank', rel: 'noopener noreferrer',
        style: s.btnGhost,
      }, '📖 QQ 使用说明'),
      platformId === 'qq' && h('a', {
        href: 'https://bot.q.qq.com/wiki/develop/api-v2/',
        target: '_blank', rel: 'noopener noreferrer',
        style: s.btnGhost,
      }, '🌐 QQ 开放平台'),
      platformId === 'feishu' && h('a', {
        href: 'https://github.com/wenbin-wb/dsh-bridge/blob/main/docs/feishu-usage.md',
        target: '_blank', rel: 'noopener noreferrer',
        style: s.btnGhost,
      }, '📖 飞书使用说明'),
      platformId === 'feishu' && h('a', {
        href: 'https://open.feishu.cn/app',
        target: '_blank', rel: 'noopener noreferrer',
        style: s.btnGhost,
      }, '🌐 飞书开放平台'),
      platformId === 'telegram' && h('a', {
        href: 'https://github.com/wenbin-wb/dsh-bridge/blob/main/docs/telegram-usage.md',
        target: '_blank', rel: 'noopener noreferrer',
        style: s.btnGhost,
      }, '📖 Telegram 使用说明'),
      platformId === 'telegram' && h('a', {
        href: 'https://t.me/BotFather',
        target: '_blank', rel: 'noopener noreferrer',
        style: s.btnGhost,
      }, '🌐 @BotFather 申请 Bot'),
      h('button', {
        style: s.btnGhost,
        onClick: () => setShowHelp(v => !v),
      }, showHelp ? '收起命令' : '命令列表'),
    ),

    // 命令速查
    showHelp && h('div', { style: { ...s.block, fontSize: 12, lineHeight: 1.8, fontFamily: 'monospace' } },
      h('div', null, '/new <提示词> — 新建会话并开始（当前工作区）'),
      h('div', null, '/new <提示词> @N — 在指定工作区新建会话'),
      h('div', null, '/sessions（或 /list）— 列出会话（按工作区分组，带标题）'),
      h('div', null, '/use N（或 /resume N）— 切换到会话 N'),
      h('div', null, '/workspaces — 列出所有可用工作区'),
      h('div', null, '/end — 结束当前会话（回到无活动会话状态）'),
      h('div', null, '/stop — 停止当前任务'),
      h('div', null, '/status — 查看 Agent 状态与会话摘要'),
      h('div', null, '/yes 或 /no（或 1/2）— 回应权限审批请求'),
      h('div', null, '/help — 显示完整命令帮助'),
    ),

    err && h('div', { style: { ...s.warn, marginTop: 10 } }, err),

    // 已配置：结构化状态看板 + 白名单
    platform?.configured && h('div', { style: s.block },
      // 结构化状态卡片看板
      h('div', {
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
          gap: 8,
          marginBottom: 12,
        },
      },
        h('div', {
          style: {
            background: 'var(--dsw-alias-bg-layer-1,#fff)',
            border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
            borderRadius: 8,
            padding: '8px 12px',
          },
        },
          h('div', { style: { ...s.muted, fontSize: 11 } }, '连接状态'),
          h('div', { style: { ...s.label, fontSize: 13, marginTop: 2, display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', {
              style: {
                width: 6, height: 6, borderRadius: '50%',
                background: connected ? 'var(--dsw-alias-state-success-primary,#10b981)' : 'var(--dsw-alias-label-tertiary,#9ca3af)',
              },
            }),
            statusLabel,
          ),
        ),
        platform.accountId && h('div', {
          style: {
            background: 'var(--dsw-alias-bg-layer-1,#fff)',
            border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
            borderRadius: 8,
            padding: '8px 12px',
          },
        },
          h('div', { style: { ...s.muted, fontSize: 11 } }, '登录账号'),
          h('div', { style: { ...s.code, fontSize: 12, marginTop: 2, fontWeight: 500 } }, platform.accountId),
        ),
        platform.sessionId && h('div', {
          style: {
            background: 'var(--dsw-alias-bg-layer-1,#fff)',
            border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
            borderRadius: 8,
            padding: '8px 12px',
          },
        },
          h('div', { style: { ...s.muted, fontSize: 11 } }, '活动会话'),
          h('div', { style: { ...s.code, fontSize: 12, marginTop: 2 } }, platform.sessionId),
        ),
      ),
      h('div', { style: { ...s.muted, fontSize: 12, marginTop: 8, lineHeight: 1.6 } },
        localeT('白名单 (已授权 ${count} 个账号/群):', { count: platform.allowFrom?.length || 0 })
      ),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 } },
        (platform.allowFrom?.length
          ? platform.allowFrom.map((id) =>
              h('span', { key: id, style: { ...s.tag, background: 'var(--dsw-alias-bg-layer-2,#f3f4f6)', color: 'var(--dsw-alias-label-primary,currentColor)', gap: 6 } },
                h('span', { style: { fontSize: 12, wordBreak: 'break-all' } }, id),
                h('button', {
                  style: { cursor: 'pointer', border: 'none', background: 'none', color: 'var(--dsw-alias-label-primary, #0f1115)', fontSize: 12, padding: 0 },
                  onClick: () => removeAllow(id), title: '移出白名单',
                }, '×'),
              )
            )
          : h('div', { style: { ...s.muted, fontSize: 12 } },
              platformId === 'wechat'
                ? '(空 — 扫码后首个发消息的微信用户将自动加入)'
                : '(空 — 首个发消息的用户将自动加入)'
            )),
      ),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' } },
        h('input', {
          style: { ...s.input, flex: 1 },
          placeholder: platformId === 'wechat' ? '添加允许的微信 ID（如 xxx@im.wechat），按 Enter 添加' : '添加允许的用户/群 ID，按 Enter 添加',
          value: newId,
          onChange: handleNewId,
          onKeyDown: (e) => { if (e.key === 'Enter' && newId.trim() && !busy) addAllow(); },
        }),
        h('button', {
          style: { ...s.btnGhost, whiteSpace: 'nowrap', opacity: (newId.trim() && !busy) ? 1 : 0.5 },
          onClick: addAllow, disabled: busy || !newId.trim(),
        }, '添加'),
      ),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
        platform.status !== 'connected' && platform.status !== 'starting' &&
          h('button', { style: s.btnPri, onClick: onReconnect, disabled: busy, title: platform?.configured ? '使用已保存的凭证直接恢复连接，无需重新扫码' : '首次使用需扫码绑定' }, platform?.configured ? '重新连接' : '连接'),
        (platform.status === 'connected' || platform.status === 'starting') &&
          h('button', { style: s.btnGhost, onClick: onStop, disabled: busy, title: '停止接收消息；凭证保留，可随时"重新连接"恢复' }, '断开'),
        h('button', {
          style: { ...s.btnGhost, color: 'var(--dsw-alias-label-primary, #0f1115)', borderColor: 'var(--dsw-alias-state-error-primary,#dc2626)', opacity: busy ? 0.5 : 1 },
          disabled: busy,
          onClick: () => { if (window.confirm(localeT('确认解绑？这将清除保存的凭证。'))) act(BRIDGE_ENDPOINTS.platformUnbind, {}); },
          title: '清除登录凭证，下次需重新配置',
        }, '解绑账号'),
      ),
      // 群聊自动授权开关（仅支持群聊的平台）：关闭时新群首次 @机器人 不会自动加白
      platformId !== 'wechat' && h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, fontSize: 12, cursor: 'pointer', width: 'fit-content', color: 'var(--dsw-alias-label-secondary,#6b7280)' },
        title: '开启后，白名单之外的新群首次 @机器人 即自动授权入白名单；关闭（默认）时新群必须先在此手动添加',
      },
        h('input', {
          type: 'checkbox',
          checked: Boolean(cfgDraft?.groupAutoApprove),
          disabled: busy,
          onChange: (e) => {
            const checked = e.target.checked;
            setCfgDraft(d => ({ ...(d ?? {}), groupAutoApprove: checked }));
            act(BRIDGE_ENDPOINTS.platformSetConfig, { groupAutoApprove: checked });
          },
        }),
        h('span', null, '群聊自动授权（新群首次 @机器人 自动加入白名单，默认关闭）'),
      ),
      // 始终接收提问（issue #112）：默认关闭 = 保持"谁发起推给谁"；
      // 开启后，PC 上发起、或重启后恢复的轮次，提问也会推到白名单内的 IM 对话。
      h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, fontSize: 12, cursor: 'pointer', width: 'fit-content', color: 'var(--dsw-alias-label-secondary,#6b7280)' },
        title: '开启后，即使本轮是在电脑端发起（或 DSH 重启后恢复的轮次），Agent 的提问也会推送到这里；关闭（默认）时只在 IM 发起的轮次推送。推送目标始终限于上方白名单内的对话。',
      },
        h('input', {
          type: 'checkbox',
          checked: Boolean(cfgDraft?.alwaysNotifyAsk),
          disabled: busy,
          onChange: (e) => {
            const checked = e.target.checked;
            setCfgDraft(d => ({ ...(d ?? {}), alwaysNotifyAsk: checked }));
            act(BRIDGE_ENDPOINTS.platformSetConfig, { alwaysNotifyAsk: checked });
          },
        }),
        h('span', null, '始终接收提问（电脑端发起的轮次也推送，默认关闭）'),
      ),
      // 本轮改动摘要开关：默认开启（IM 侧也能看到"这轮改了哪些文件"）
      h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, fontSize: 12, cursor: 'pointer', width: 'fit-content', color: 'var(--dsw-alias-label-secondary,#6b7280)' },
        title: '开启后，每轮结束会把"改了哪些文件（+增/-删）"播报到当前会话；/diff 可导出 .patch 补丁',
      },
        h('input', {
          type: 'checkbox',
          checked: cfgDraft?.changesDigest !== false,
          disabled: busy,
          onChange: (e) => {
            const checked = e.target.checked;
            setCfgDraft(d => ({ ...(d ?? {}), changesDigest: checked }));
            act(BRIDGE_ENDPOINTS.platformSetConfig, { changesDigest: checked });
          },
        }),
        h('span', null, '本轮改动摘要（每轮播报改动文件清单，默认开启）'),
      ),
      // 实时插话开关：默认关闭（保持既有排队行为，开启后 Agent 忙碌时发消息可在下一步生效）
      // 语义注意：DSH 的 steer 是「下一步边界注入」，不会中止正在执行的步骤/工具调用；
      // 文案不得写成「打断」，否则长工具调用期间插话无效会被当成 bug（同 issue #77 的信任教训）。
      h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, fontSize: 12, cursor: 'pointer', width: 'fit-content', color: 'var(--dsw-alias-label-secondary,#6b7280)' },
        title: '开启后，Agent 执行任务期间发消息会插话注入到当前轮次的下一步（不打断正在运行的工具调用）；关闭后排队等待当前任务完成后处理',
      },
        h('input', {
          type: 'checkbox',
          checked: Boolean(cfgDraft?.steerMode),
          disabled: busy,
          onChange: (e) => {
            const checked = e.target.checked;
            setCfgDraft(d => ({ ...(d ?? {}), steerMode: checked }));
            act(BRIDGE_ENDPOINTS.platformSetConfig, { steerMode: checked });
          },
        }),
        h('span', null, '实时插话模式（Agent 忙碌时发消息可在下一步生效，默认关闭）'),
      ),
      // 单聊流式输出开关：仅 QQ 支持（平台只对 C2C 开放 stream_messages；群聊始终为普通 Markdown）。
      // 默认开启：回复逐字在同一条消息里长出来；关闭后整轮结束后一次性发送。
      platformId === 'qq' && h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, fontSize: 12, cursor: 'pointer', width: 'fit-content', color: 'var(--dsw-alias-label-secondary,#6b7280)' },
        title: '开启后单聊回复以流式消息逐段输出（同一条消息原地变长）；关闭后等一轮结束再一次性发送。群聊平台不支持流式，始终一次性发送。',
      },
        h('input', {
          type: 'checkbox',
          checked: cfgDraft?.streamReply !== false,
          disabled: busy,
          onChange: (e) => {
            const checked = e.target.checked;
            setCfgDraft(d => ({ ...(d ?? {}), streamReply: checked }));
            act(BRIDGE_ENDPOINTS.platformSetConfig, { streamReply: checked });
          },
        }),
        h('span', null, '单聊流式输出（逐段显示，默认开启；群聊不支持）'),
      ),
      // 实时活动状态开关：仅"卡片可原地更新"的平台支持（飞书 / Telegram）。
      // 用户反馈（2026-10-17）希望"能自己关掉、不要这个状态"，故提供显式开关。
      (platformId === 'feishu' || platformId === 'telegram') && h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, fontSize: 12, cursor: 'pointer', width: 'fit-content', color: 'var(--dsw-alias-label-secondary,#6b7280)' },
        title: '开启后 Agent 干活时卡片顶部会实时显示当前动作（如「正在运行命令」）；关闭后不再显示',
      },
        h('input', {
          type: 'checkbox',
          checked: cfgDraft?.showActivity === true,
          disabled: busy,
          onChange: (e) => {
            const checked = e.target.checked;
            setCfgDraft(d => ({ ...(d ?? {}), showActivity: checked }));
            act(BRIDGE_ENDPOINTS.platformSetConfig, { showActivity: checked });
          },
        }),
        h('span', null, '实时活动状态（卡片顶部显示「正在运行命令」等，默认关闭）'),
      ),
      // 高级设置：会话级配置（工作区 / Agent 预设 / 模型路由）+ 会话节奏参数
      h('div', { style: { marginTop: 12 } },
        h('button', {
          style: s.btnGhost,
          onClick: () => setShowAdvanced(v => !v),
        }, showAdvanced ? '收起高级设置' : '⚙️ 高级设置'),
        showAdvanced && h('div', { style: { ...s.block, marginTop: 8, display: 'flex', flexDirection: 'column', gap: 10 } },
          h('div', { style: { ...s.muted, fontSize: 12, lineHeight: 1.6 } },
            '以下设置按平台保存，只影响该平台通过 Bot 新建的会话（留空 = 使用 DSH 默认值）。'),
          // Agent 预设：决定远程会话挂载哪些工具/技能
          h('div', null,
            h('div', { style: { ...s.muted, marginBottom: 4 } }, 'Agent 预设 — 决定远程会话可用的工具与技能，留空用 DSH 默认预设'),
            h('input', {
              style: { ...s.input, width: '100%' },
              list: 'dsh-bridge-agent-presets',
              placeholder: presetOptions?.default ? localeT('留空 = DSH 默认（${name}）', { name: presetOptions.default }) : '留空 = DSH 默认预设',
              value: cfgDraft?.agentPreset ?? '',
              onChange: (e) => setCfgDraft(d => ({ ...d, agentPreset: e.target.value })),
            }),
            h('datalist', { id: 'dsh-bridge-agent-presets' },
              (presetOptions?.presets ?? []).map((p) =>
                h('option', { key: p.id, value: p.id }, p.name && p.name !== p.id ? p.name : null)),
            ),
            h('div', { style: { ...s.muted, fontSize: 11, marginTop: 4 } },
              presetOptions == null
                ? '正在读取本机可用预设…'
                : presetOptions.available
                  ? localeT('本机可用：${list}', {
                    list: (presetOptions.presets ?? []).map((p) => p.id).join(' / ') || localeT('（无）'),
                  })
                  : '当前 DSH 版本未提供预设列表，请手动填写预设名'),
          ),
          // 工作区
          h('div', null,
            h('div', { style: { ...s.muted, marginBottom: 4 } }, '工作区目录 — 该平台 /new 新建会话的默认目录，留空用首个已注册工作区'),
            h('input', {
              style: { ...s.input, width: '100%' },
              placeholder: '绝对路径，例如 /home/me/project 或 D:\\project',
              value: cfgDraft?.cwd ?? '',
              onChange: (e) => setCfgDraft(d => ({ ...d, cwd: e.target.value })),
            }),
          ),
          // 模型路由
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 } },
            h('div', null,
              h('div', { style: { ...s.muted, marginBottom: 4 } }, '模型提供方（可选）'),
              h('input', {
                style: { ...s.input, width: '100%' },
                placeholder: '留空 = DSH 默认',
                value: cfgDraft?.agentProvider ?? '',
                onChange: (e) => setCfgDraft(d => ({ ...d, agentProvider: e.target.value })),
              }),
            ),
            h('div', null,
              h('div', { style: { ...s.muted, marginBottom: 4 } }, '模型（可选）'),
              h('input', {
                style: { ...s.input, width: '100%' },
                placeholder: '留空 = DSH 默认',
                value: cfgDraft?.agentModel ?? '',
                onChange: (e) => setCfgDraft(d => ({ ...d, agentModel: e.target.value })),
              }),
            ),
          ),
          // 会话节奏参数
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },
            [
              ['digestIntervalSec', '进度摘要间隔（秒）'],
              ['approvalTimeoutSec', '审批超时（秒）'],
              ['maxMessageChars', '单条消息上限（字符）'],
              ['sendChunkDelayMs', '分块发送间隔（毫秒）'],
            ].map(([key, label]) =>
              h('div', { key },
                h('div', { style: { ...s.muted, marginBottom: 4 } }, label),
                h('input', {
                  style: { ...s.input, width: '100%' },
                  inputMode: 'numeric',
                  value: cfgDraft?.[key] ?? '',
                  onChange: (e) => setCfgDraft(d => ({ ...d, [key]: e.target.value })),
                }),
              )),
          ),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('button', {
              style: { ...s.btnPri, opacity: (busy || !cfgDirty) ? 0.5 : 1 },
              onClick: saveConfig,
              disabled: busy || !cfgDirty,
            }, busy ? '保存中…' : '保存高级设置'),
            h('button', {
              style: { ...s.btnGhost },
              onClick: resetDefaults,
              disabled: busy,
            }, '恢复推荐节奏参数'),
          ),
        ),
      ),
      // 飞书 / Telegram 扫码直达对话引导卡片
      (platformId === 'feishu' || platformId === 'telegram') && platform.botQr && h('div', {
        style: {
          marginTop: 12,
          padding: 12,
          background: 'var(--dsw-alias-bg-layer-1,#ffffff)',
          border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
          borderRadius: 8,
          display: 'flex',
          gap: 14,
          alignItems: 'center',
          flexWrap: 'wrap',
        },
      },
        h('img', { src: platform.botQr, alt: localeT('${name} Bot QR', { name: localeT(platformName) }), style: { width: 110, height: 110, borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', padding: 4, background: '#fff' } }),
        h('div', { style: { flex: 1, minWidth: 160 } },
          h('div', { style: { ...s.label, fontSize: 13, fontWeight: 600 } }, localeT('📱 手机 ${name} 扫码直达对话', { name: localeT(platformName) })),
          h('div', { style: { ...s.muted, fontSize: 12, marginTop: 4, lineHeight: 1.5 } },
            localeT('用 ${name} 扫描左侧二维码，立即打开与 Bot 对话；发送首条消息自动完成白名单授权。', { name: localeT(platformName) })
          ),
          platform.botLink && h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
            h('a', {
              href: platform.botLink,
              target: '_blank',
              rel: 'noopener noreferrer',
              style: { ...s.btnGhost, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 10px', fontSize: 12 },
            }, localeT('在 ${name} 客户端打开 ↗', { name: localeT(platformName) })),
          ),
        ),
      ),
    ),

    // 未配置 / 登录中：表单（QQ / 飞书 / Telegram）或二维码（微信）
    (!platform?.configured || showQr) && h('div', { style: s.block },
      !platform?.configured && !showQr && h('div', { style: { ...s.muted, marginBottom: 8 } },
        '未配置凭证 — 请先完成下方配置。'),
      showQr && login.qr
        ? h('div', null,
            h('img', { src: login.qr, alt: 'login QR', style: s.qr }),
            h('div', { style: { ...s.muted, marginTop: 4 } },
              login.phase === 'scaned'
                ? '已扫码，请在手机上确认…'
                : (platformId === 'wechat'
                    ? '请使用微信扫码登录（ClawBot）'
                    : platformId === 'feishu'
                      ? '请用飞书扫码创建应用（二维码 10 分钟内有效）'
                      : platformId === 'qq'
                        ? '请用手机 QQ 扫码绑定机器人（二维码过期会自动刷新）'
                        : '请扫码登录')
            ),
            login.error && h('div', { style: { ...s.muted, marginTop: 4, color: 'var(--dsw-alias-label-primary, #0f1115)' } }, login.error),
            (platformId === 'feishu' || platformId === 'qq') && h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h('button', {
                style: { ...s.btnGhost, opacity: busy ? 0.5 : 1 },
                onClick: onRefreshQr,
                disabled: busy,
                title: '作废当前二维码并重新生成（旧码立即失效）',
              }, busy ? '生成中…' : '🔄 重新生成二维码'),
              h('span', { style: { ...s.muted, fontSize: 12 } }, '扫不出来或已过期时可点此换新码'),
            ),
          )
        : (platformId === 'qq' || platformId === 'feishu' || platformId === 'telegram')
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 } },
              (platformId === 'feishu' || platformId === 'qq') && h('div', {
                style: {
                  background: 'var(--dsw-alias-bg-layer-1,#ffffff)',
                  border: '1px dashed var(--dsw-alias-border-l2,#e5e7eb)',
                  borderRadius: 6,
                  padding: '10px',
                  fontSize: 12,
                  lineHeight: 1.5,
                },
              },
                h('div', { style: { ...s.label, marginBottom: 4 } },
                  platformId === 'qq' ? '📱 扫码绑定 QQ 机器人（推荐）' : '📱 一键创建飞书应用（推荐）'),
                h('div', { style: { ...s.muted, marginBottom: 8 } },
                  platformId === 'qq'
                    ? '点击后用手机 QQ 扫码：由 QQ 开放平台官方接口直接回传机器人的 AppID 与 AppSecret，无需手工复制粘贴。'
                    : '点击后用飞书扫码：自动创建机器人应用并预置所需权限、事件订阅与卡片回调，无需进开发者后台手工配置。'),
                h('button', {
                  style: { ...s.btnPri, opacity: busy ? 0.5 : 1 },
                  onClick: platformId === 'qq' ? onBindQqBot : onRegisterApp,
                  disabled: busy,
                  title: platformId === 'qq' ? '使用手机 QQ 扫码绑定机器人并自动填入凭证' : '使用飞书扫码创建应用并自动填入凭证',
                }, busy ? '处理中…' : (platformId === 'qq' ? '扫码绑定机器人' : '扫码一键创建应用')),
                platformId === 'qq'
                  ? h('div', { style: { ...s.muted, marginTop: 8, fontSize: 11 } },
                      '已创建过机器人？',
                      '在下方手动填入 AppID 与 AppSecret，或 ',
                      h('a', {
                        href: 'https://q.qq.com/',
                        target: '_blank', rel: 'noopener noreferrer', style: s.btnLink,
                      }, '前往 QQ 开放平台'),
                      ' 创建后填入。')
                  : h('div', { style: { ...s.muted, marginTop: 8, fontSize: 11 } },
                      '已有应用？在下方手动填入 App ID 与 App Secret，或 ',
                      h('a', {
                        href: 'https://open.feishu.cn/app',
                        target: '_blank', rel: 'noopener noreferrer', style: s.btnLink,
                      }, '前往飞书开放平台'),
                      ' 创建后填入。'),
              ),
              platformId === 'telegram'
                ? h(React.Fragment, null,
                    h('div', null,
                      h('div', { style: { ...s.muted, marginBottom: 4 } }, 'Bot Token — Telegram @BotFather 下发的机器人 Token'),
                      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                        h('input', {
                          style: { ...s.input, flex: 1 },
                          type: showSecret ? 'text' : 'password',
                          placeholder: '请输入 Telegram Bot Token (如 123456789:ABCdef...)',
                          value: cfgDraft?.botToken ?? '',
                          onChange: (e) => setCfgDraft(d => ({ ...d, botToken: e.target.value })),
                        }),
                        h('button', {
                          style: { ...s.btnGhost, height: 32, padding: '0 10px', fontSize: 13, flexShrink: 0 },
                          onClick: () => setShowSecret(v => !v),
                          type: 'button',
                          title: showSecret ? '隐藏密钥' : '显示明文',
                        }, showSecret ? '🙈 隐藏' : '👁️ 显示'),
                      ),
                    ),
                    h('div', null,
                      h('div', { style: { ...s.muted, marginBottom: 4 } }, '网络代理 (可选) — 支持国内 HTTP / HTTPS 代理'),
                      h('input', {
                        style: { ...s.input, width: '100%' },
                        placeholder: '可选，例如 http://127.0.0.1:7890（为空则直连或读取环境变量）',
                        value: cfgDraft?.proxy ?? '',
                        onChange: (e) => setCfgDraft(d => ({ ...d, proxy: e.target.value })),
                      }),
                    ),
                  )
                : h(React.Fragment, null,
                    h('div', null,
                      h('div', { style: { ...s.muted, marginBottom: 4 } },
                        platformId === 'qq' ? 'AppID — QQ 开放平台机器人应用 ID' : 'App ID — 飞书开放平台自建应用 ID (cli_xxx)'
                      ),
                      h('input', {
                        style: { ...s.input, width: '100%' },
                        placeholder: platformId === 'qq' ? '请输入 AppID' : '请输入 App ID (如 cli_a1b2c3d4...)',
                        value: cfgDraft?.appId ?? '',
                        onChange: (e) => setCfgDraft(d => ({ ...d, appId: e.target.value })),
                      }),
                    ),
                    h('div', null,
                      h('div', { style: { ...s.muted, marginBottom: 4 } },
                        platformId === 'qq' ? 'AppSecret — QQ 开放平台机器人密钥' : 'App Secret — 飞书开放平台应用密钥'
                      ),
                      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                        h('input', {
                          style: { ...s.input, flex: 1 },
                          type: showSecret ? 'text' : 'password',
                          placeholder: platformId === 'qq' ? '请输入 AppSecret（扫码绑定时自动填入）' : '请输入 App Secret',
                          value: platformId === 'qq' ? (cfgDraft?.appSecret ?? '') : (cfgDraft?.appSecret ?? ''),
                          onChange: (e) => setCfgDraft(d => ({ ...d, appSecret: e.target.value })),
                        }),
                        h('button', {
                          style: { ...s.btnGhost, height: 32, padding: '0 10px', fontSize: 13, flexShrink: 0 },
                          onClick: () => setShowSecret(v => !v),
                          type: 'button',
                          title: showSecret ? '隐藏密钥' : '显示明文',
                        }, showSecret ? '🙈 隐藏' : '👁️ 显示'),
                      ),
                    ),
                  ),
              h('div', null,
                h('a', {
                  href: platformId === 'qq'
                    ? 'https://bot.q.qq.com/wiki/develop/api-v2/'
                    : platformId === 'feishu'
                      ? 'https://open.feishu.cn/app'
                      : 'https://t.me/BotFather',
                  target: '_blank', rel: 'noopener noreferrer',
                  style: s.btnLink,
                }, platformId === 'qq' ? '📖 QQ 机器人开发文档' : '📖 前往飞书开放平台创建企业自建应用'),
              ),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                h('button', {
                  style: { ...s.btnPri, opacity: busy ? 0.5 : 1 },
                  onClick: saveConfig,
                  disabled: busy || (platformId === 'telegram'
                    ? !cfgDraft?.botToken?.trim()
                    : (!cfgDraft?.appId?.trim() || !cfgDraft?.appSecret?.trim())),
                }, busy ? '保存中…' : '保存并连接'),
                login.phase === 'error' && h('div', { style: { ...s.muted, fontSize: 12 } }, login.error ?? '连接失败'),
              ),
            )
          : h('div', { style: { display: 'flex', gap: 8, marginTop: 4, flexWrap: 'wrap', alignItems: 'center' } },
              h('button', {
                style: { ...s.btnPri, opacity: busy ? 0.5 : 1 },
                onClick: onLogin, disabled: busy,
              }, busy ? '处理中…' : '扫码登录'),
              login.phase === 'error' && h('div', { style: { ...s.muted, fontSize: 12 } }, login.error ?? '登录失败'),
            ),
    ),

    h('div', { style: s.block },
      h('div', { style: { ...s.tip, fontSize: 12 } },
        platformId === 'wechat'
          ? '说明: 扫码成功后，向该微信 Bot 发送第一条消息即自动完成白名单授权。仅白名单内的微信用户能驱动 agent，其他人消息会被忽略。使用专用微信号，避免影响主号。'
          : platformId === 'qq'
            ? '说明: 推荐用手机 QQ 扫码一键绑定机器人；也可手动填入 AppID 与 AppSecret 后保存即自动连接（底层走腾讯官方 QQ 机器人 SDK）。用户向 Bot 发送第一条消息即自动完成白名单授权。仅白名单内的 QQ 用户能驱动 agent，其他人消息会被忽略。'
            : '说明: 登录成功后，发送第一条消息即自动完成白名单授权。仅白名单内的用户能驱动 agent，其他人消息会被忽略。'
      ),
    ),
  );
}

// 宿主系统运行监控看板
function SystemMetricsWidget({ metrics }) {
  if (!metrics) return null;
  const memUsedPercent = metrics.memory?.usedPercent ?? 0;
  const memUsedGb = (metrics.memory?.usedBytes / (1024 ** 3)).toFixed(1);
  const memTotalGb = (metrics.memory?.totalBytes / (1024 ** 3)).toFixed(1);
  const heapMb = Math.round((metrics.memory?.processHeapUsed || 0) / (1024 ** 2));
  // macOS 上 lib 侧用 vm_stat 按「活动监视器」口径取内存；取数失败会回退到
  // total-free 的粗略口径（可能仍是 99%，容易误导），必须显式告知用户
  // （issue #104，memory.source 由 lib/platform/system-metrics.js 提供）。
  const memoryFallbackHint = (
    metrics.os?.platform === 'darwin' && metrics.memory?.source === 'os-fallback'
  )
    ? localeT('（vm_stat 取数失败，已回退粗略口径，可能与活动监视器差异较大）')
    : '';

  const formatUptime = (sec = 0) => {
    const days = Math.floor(sec / 86400);
    const hrs = Math.floor((sec % 86400) / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    if (days > 0) return localeT('${days}天 ${hrs}小时 ${mins}分', { days, hrs, mins });
    if (hrs > 0) return localeT('${hrs}小时 ${mins}分', { hrs, mins });
    return localeT('${mins}分钟', { mins, count: mins });
  };

  const progressColor = memUsedPercent > 85 ? '#dc2626' : memUsedPercent > 70 ? '#d97706' : '#059669';

  return h('div', {
    style: {
      ...s.card,
      marginBottom: 16,
    },
  },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 6 } },
      h('div', { style: { ...s.label, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 } },
        '📊 宿主系统与运行看板'
      ),
      h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary, #6b7280)' } },
        `Node ${metrics.os?.nodeVersion || ''} · ${metrics.os?.platform || ''} ${metrics.os?.arch || ''}`
      ),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 12, marginBottom: 12 } },
      h('div', null,
        h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #9ca3af)', fontSize: 11, marginBottom: 2 } }, 'CPU 核心与型号'),
        h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary, currentColor)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }, title: metrics.cpu?.model },
          localeT('${cores} 核心 (${model})', {
            cores: metrics.cpu?.cores || 0,
            count: metrics.cpu?.cores || 0,
            model: (metrics.cpu?.model || '').split('@')[0].trim(),
          })
        ),
      ),
      h('div', null,
        h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #9ca3af)', fontSize: 11, marginBottom: 2 } }, 'DSH 运行时间 (Uptime)'),
        h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary, #0f1115)' } },
          formatUptime(metrics.uptime?.processSec)
        ),
      ),
      h('div', null,
        h('div', { style: { color: 'var(--dsw-alias-label-tertiary, #9ca3af)', fontSize: 11, marginBottom: 2 } }, 'Node 进程堆内存'),
        h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary, currentColor)' } },
          `${heapMb} MB`
        ),
      ),
    ),
    h('div', null,
      h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--dsw-alias-label-secondary, #6b7280)', marginBottom: 4 } },
        h('span', null, localeT('系统内存占用: ${used} GB / ${total} GB', { used: memUsedGb, total: memTotalGb })),
        h('span', { style: { fontWeight: 600, color: progressColor } }, `${memUsedPercent}%`),
      ),
      h('div', {
        style: {
          width: '100%', height: 6, background: 'var(--dsw-alias-border-l2, #e5e7eb)', borderRadius: 999, overflow: 'hidden',
        },
      },
        h('div', {
          style: {
            width: `${memUsedPercent}%`, height: '100%', background: progressColor, borderRadius: 999, transition: 'width .3s ease',
          },
        }),
      ),
      memoryFallbackHint
        ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, #9ca3af)', marginTop: 4 } }, memoryFallbackHint)
        : null,
    ),
  );
}

// 网络连通性诊断小工具
function NetworkDiagnosticWidget({ rpcCall }) {
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState(null);

  const runDiagnose = React.useCallback(async () => {
    setRunning(true);
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.diagnoseNetwork, {});
      if (r?.ok) setResult(r.value);
    } catch (e) {
      setResult({ overall: 'warning', results: [{ item: 'err', name: '诊断请求异常', status: 'fail', detail: e.message }] });
    } finally {
      setRunning(false);
    }
  }, [rpcCall]);

  return h('div', { style: { ...s.card, marginBottom: 16 } },
    h('div', { style: { marginBottom: 10 } },
      h('div', { style: { ...s.label, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 } },
        '🔍 网络连通性一键诊断'
      ),
      h('div', { style: { ...s.muted, marginTop: 3 } },
        '一键检测本地反向代理端口、局域网 IPv4、Cloudflare Anycast 延迟以及国内 npmmirror 镜像源连通性。'
      ),
    ),

    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: result ? 12 : 0 } },
      h('button', {
        type: 'button',
        style: { ...s.btnPri, height: 32, fontSize: 12, padding: '0 14px' },
        onClick: runDiagnose,
        disabled: running,
      },
        running ? '正在探测连通性…' : result ? '🔄 重新诊断网络' : '🔍 开始一键诊断'
      ),
      result && h('span', {
        style: {
          fontSize: 12,
          color: 'var(--dsw-alias-label-primary, #0f1115)',
          fontWeight: 600,
        },
      }, result.overall === 'healthy' ? '✓ 所有网络探测项正常' : '▲ 检测到部分延迟较高或异常'),
    ),

    running && !result && h('div', {
      style: {
        marginTop: 10, padding: '10px 14px', borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-2, #f9fafb)',
        display: 'flex', alignItems: 'center', gap: 8, color: 'var(--dsw-alias-brand-primary, #4f6ef7)',
        fontSize: 12,
      },
    },
      h('span', { style: { animation: 'spin 1s linear infinite', display: 'inline-flex' } }, h(Icons.refresh)),
      '正在执行网络端口与云端节点连通性探测…'
    ),

    result?.results && h('div', {
      style: {
        display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10,
        paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l2, #e5e7eb)',
      },
    },
      result.results.map((item, idx) => {
        const isPass = item.status === 'pass';
        const isWarn = item.status === 'warn';
        return h('div', {
          key: idx,
          style: {
            display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8,
            padding: '8px 10px', borderRadius: 6,
            background: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.7))',
            border: `1px solid ${isPass ? 'var(--dsw-alias-state-success-border, #a7f3d0)' : isWarn ? 'var(--dsw-alias-state-warn-border, #fde68a)' : 'var(--dsw-alias-state-error-border, #fecaca)'}`,
            boxSizing: 'border-box',
          },
        },
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary, currentColor)', marginBottom: 2 } },
              isPass ? '✓ ' : isWarn ? '▲ ' : '✕ ',
              item.name
            ),
            h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, item.detail),
          ),
          item.latencyMs != null && h('span', {
            style: {
              fontSize: 11, fontWeight: 600, flexShrink: 0,
              color: 'var(--dsw-alias-label-primary, #0f1115)',
            },
          }, `${item.latencyMs}ms`),
        );
      })
    )
  );
}

// 全局配置备份与恢复小卡片
function BackupRestoreWidget({ rpcCall, onUpdate }) {
  const [exporting, setExporting] = React.useState(false);
  const [importing, setImporting] = React.useState(false);
  const [msg, setMsg] = React.useState(null);
  const fileInputRef = React.useRef(null);

  const handleExport = async () => {
    setExporting(true);
    setMsg(null);
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.exportBackup, {});
      if (r?.ok && r.value) {
        const jsonStr = JSON.stringify(r.value, null, 2);
        const blob = new Blob([jsonStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const now = new Date();
        const dateStr = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}`;
        a.href = url;
        a.download = `dsh-bridge-backup-${dateStr}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        setMsg({ ok: true, text: '✓ 备份文件已成功导出并下载到本地！' });
      } else {
        setMsg({ ok: false, text: r?.error?.message || '导出备份失败' });
      }
    } catch (e) {
      setMsg({ ok: false, text: e.message || '导出异常' });
    } finally {
      setExporting(false);
    }
  };

  const handleFileChange = async (e) => {
    const file = e.target?.files?.[0];
    if (!file) return;
    setImporting(true);
    setMsg(null);
    try {
      const text = await file.text();
      const backup = JSON.parse(text);
      const r = await rpcCall(BRIDGE_ENDPOINTS.importBackup, { backup });
      if (r?.ok) {
        setMsg({ ok: true, text: '✓ 配置已成功导入并刷新生效！' });
        onUpdate?.(r.value?.status);
      } else {
        setMsg({ ok: false, text: r?.error?.message || '导入配置失败' });
      }
    } catch (err) {
      setMsg({ ok: false, text: localeT('导入解析失败: ${reason}', { reason: localeT(err.message) }) });
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return h('div', { style: { ...s.card, marginBottom: 16 } },
    h('div', { style: { marginBottom: 10 } },
      h('div', { style: { ...s.label, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 } },
        '🗄️ 全局配置备份与恢复'
      ),
      h('div', { style: { ...s.muted, marginTop: 3 } },
        '支持一键导出或导入恢复本插件所有配置（包含各 IM 平台凭证、授权白名单、公网隧道与安全认证规则）。'
      ),
    ),
    h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
      h('button', {
        type: 'button',
        style: { ...s.btnPri, height: 32, fontSize: 12, padding: '0 14px' },
        onClick: handleExport,
        disabled: exporting || importing,
      }, exporting ? '正在导出…' : '📥 导出配置备份 (.json)'),
      h('button', {
        type: 'button',
        style: { ...s.btnGhost, height: 32, fontSize: 12, padding: '0 14px' },
        onClick: () => fileInputRef.current?.click(),
        disabled: exporting || importing,
      }, importing ? '正在导入…' : '📤 导入配置恢复'),
      h('input', {
        type: 'file',
        ref: fileInputRef,
        accept: '.json',
        style: { display: 'none' },
        onChange: handleFileChange,
      }),
    ),
    msg && h('div', {
      style: {
        marginTop: 10, padding: '6px 12px', borderRadius: 6, fontSize: 12,
        background: msg.ok ? 'var(--dsw-alias-state-success-bg,#ecfdf5)' : 'var(--dsw-alias-state-error-bg,#fef2f2)',
        color: 'var(--dsw-alias-label-primary, #0f1115)',
      },
    }, msg.text),
  );
}

// 运维 Tab 内的手动重启 DSH 服务小卡片
// 重启 + 健康轮询公共逻辑：定时器保存在 ref 中，组件卸载即清理。
// 修复点：原先两处复制粘贴的 setInterval 不随组件卸载清理，用户切走 Tab 后
// 轮询仍会继续运行，并在服务恢复时无条件执行 window.location.reload()。

/**
 * 把「正在运行的任务」格式化成二次确认文案。
 * 返回 null 表示没有任务在跑，调用方无需确认。
 * @param {{sessions?:Array, subagentSessions?:Array, pendingApprovals?:Array, total?:number}} work
 */
function formatActiveWorkWarning(work) {
  if (!work || !work.total) return null;
  const lines = [];
  if (work.sessions?.length) {
    lines.push(localeT('• 进行中的会话 ${count} 个：', { count: work.sessions.length }));
    for (const s of work.sessions.slice(0, 5)) {
      const detail = s.tools > 0
        ? localeT('${count} 次工具调用', { count: s.tools }) + (s.lastTool ? localeT('（最近：${tool}）', { tool: s.lastTool }) : '')
        : localeT('思考中');
      lines.push(localeT('    - ${title}（第 ${turn} 轮，${detail}）', { title: localeT(s.title), turn: s.turn, detail }));
    }
    if (work.sessions.length > 5) lines.push(localeT('    …等共 ${count} 个', { count: work.sessions.length }));
  }
  if (work.subagentSessions?.length) {
    lines.push(localeT('• 进行中的子代理/agent 任务 ${count} 个：', { count: work.subagentSessions.length }));
    for (const s of work.subagentSessions.slice(0, 5)) {
      const detail = s.tools > 0 ? localeT('${count} 次工具调用', { count: s.tools }) : localeT('思考中');
      lines.push(localeT('    - ${title}（第 ${turn} 轮，${detail}）', { title: localeT(s.title), turn: s.turn, detail }));
    }
    if (work.subagentSessions.length > 5) lines.push(localeT('    …等共 ${count} 个', { count: work.subagentSessions.length }));
  }
  if (work.pendingApprovals?.length) {
    lines.push(localeT('• 待审批请求 ${count} 个：', { count: work.pendingApprovals.length }));
    for (const a of work.pendingApprovals.slice(0, 5)) {
      lines.push(localeT('    - [${platform}] ${summary}', { platform: a.platform, summary: localeT(a.summary) }));
    }
    if (work.pendingApprovals.length > 5) lines.push(localeT('    …等共 ${count} 个', { count: work.pendingApprovals.length }));
  }
  return localeT('⚠️ 检测到有任务正在运行，重启会中断它们：\n\n${list}\n\n中断后可能需要重新发起。确定要继续重启吗？', { list: lines.join('\n') });
}

function useDshRestart({ rpcCall, maxAttempts = 30, texts = {} } = {}) {
  const T = {
    restarting: '正在向 DSH 服务发送重启指令…',
    reconnecting: 'DSH 服务正在重启中，正在自动重新连接…',
    success: '🎉 重启成功！已重新建立连接，正在刷新页面…',
    timeout: '重连等待超时，请手动刷新页面。',
    ...texts,
  };
  const [restarting, setRestarting] = React.useState(false);
  const [status, setStatus] = React.useState(null);
  const pollRef = React.useRef(null);
  const reloadRef = React.useRef(null);

  React.useEffect(() => () => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (reloadRef.current) clearTimeout(reloadRef.current);
  }, []);

  const startRestart = React.useCallback(async () => {
    setRestarting(true);
    setStatus({ phase: 'restarting', text: T.restarting });
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.restartDsh, {});
      // 有任务在跑：宿主不会重启，而是把现场回给面板，由这里弹二次确认。
      // 确认后带 confirm:true 再请求一次（宿主才真正执行重启）。
      if (r && r.ok === false && r.error?.code === 'busy') {
        const warning = formatActiveWorkWarning(r.error?.details?.activeWork);
        if (!window.confirm(warning || localeT('当前有任务正在运行，重启会中断它们。确定继续吗？'))) {
          setStatus(null);
          setRestarting(false);
          return;
        }
        const r2 = await rpcCall(BRIDGE_ENDPOINTS.restartDsh, { confirm: true });
        if (r2 && r2.ok === false) {
          setStatus({ phase: 'timeout', text: localeT('${label}：${reason}', { label: localeT(T.timeout), reason: localeT(r2.error?.message) || localeT('未知原因') }) });
          setRestarting(false);
          return;
        }
      } else if (r && r.ok === false) {
        // 宿主已明确告知"没能安排重启"（例如 systemd 调用失败、助手都派生不出来）：
        // 这时绝不能再假装"正在重连"——直接报错并停下，否则用户只会看到永远转圈。
        setStatus({ phase: 'timeout', text: localeT('${label}：${reason}', { label: localeT(T.timeout), reason: localeT(r.error?.message || r.error) || localeT('未知原因') }) });
        setRestarting(false);
        return;
      }
    } catch {
      // 服务可能瞬间关闭导致连接断开，忽略；下面的轮询会判断是否真的起来了
    }

    setStatus({ phase: 'reconnecting', text: T.reconnecting });
    await new Promise(r => setTimeout(r, 2000));

    let attempts = 0;
    pollRef.current = setInterval(async () => {
      attempts++;
      try {
        const r = await rpcCall(BRIDGE_ENDPOINTS.checkVersion, {});
        if (r?.ok) {
          clearInterval(pollRef.current);
          pollRef.current = null;
          setStatus({ phase: 'success', text: T.success });
          reloadRef.current = setTimeout(() => { window.location.reload(); }, 1000);
          return;
        }
      } catch {
        // 仍在启动中，继续等待
      }

      if (attempts >= maxAttempts) {
        clearInterval(pollRef.current);
        pollRef.current = null;
        setStatus({ phase: 'timeout', text: T.timeout });
        setRestarting(false);
      }
    }, 1000);
  }, [rpcCall, maxAttempts]);

  const resetStatus = React.useCallback(() => setStatus(null), []);

  return { restarting, status, startRestart, resetStatus };
}

function RestartDshCard({ rpcCall }) {
  const { restarting, status, startRestart: handleRestart } = useDshRestart({ rpcCall });

  return h('div', { style: { ...s.card, marginBottom: 16 } },
    h('div', { style: { marginBottom: 10 } },
      h('div', { style: { ...s.label, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 } },
        '🔄 DSH 服务平滑重启'
      ),
      h('div', { style: { ...s.muted, marginTop: 3 } },
        '优雅退出并重新拉起当前 DSH 进程与所有插件服务，前端将在几秒后自动探测重连并刷新页面。'
      ),
    ),
    !restarting && !status && h('button', {
      type: 'button',
      style: { ...s.btnGhost, height: 32, fontSize: 12, padding: '0 14px' },
      onClick: handleRestart,
    }, '🔄 立即重启 DSH 服务'),
    (restarting || status) && h('div', {
      style: {
        display: 'flex', alignItems: 'center', gap: 8, fontSize: 12,
        color: 'var(--dsw-alias-label-primary, #0f1115)',
        fontWeight: 500,
      },
    },
      status?.phase !== 'success' && status?.phase !== 'timeout' && h('span', {
        style: { animation: 'spin 1s linear infinite', display: 'inline-flex' },
      }, h(Icons.refresh)),
      status?.text || '正在调度…',
    ),
  );
}

// 运维 Tab 内的页面改写层开关卡片（设置面板可见开关；宿主 mobileUi:false 优先）
function PageTweaksCard({ status, rpcCall }) {
  const [pending, setPending] = React.useState(false);
  const [err, setErr] = React.useState(null);
  const effective = status?.mobileUi ?? true;
  const hostAllows = status?.mobileUiHost ?? true;
  const toggle = async () => {
    setPending(true);
    setErr(null);
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.uiUpdateConfig, { pageTweaks: !effective });
      if (!r?.ok) throw new Error(r?.error?.message ?? '保存失败');
      // 本地即时生效：与服务端注入/自动探测同优先级链，刷新后 apply() 直接读取
      try { window.localStorage?.setItem('dsh_bridge:feature:pageTweaks', r.value.effective ? '1' : '0'); } catch {}
      window.location.reload();
    } catch (e) {
      setErr(e?.message ?? String(e));
    } finally {
      setPending(false);
    }
  };
  return h('div', { style: { ...s.card, marginBottom: 16 } },
    h('div', { style: { marginBottom: 10 } },
      h('div', { style: { ...s.label, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 } },
        '📱 移动端页面改写层'
      ),
      h('div', { style: { ...s.muted, marginTop: 3 } },
        localeT('控制手机端顶栏、全局移动样式、输入框折叠等页面改写。关闭后仅保留远程访问/隧道/机器人功能，刷新页面生效。')
        + (!hostAllows ? localeT('当前宿主已全局关闭此层（mobileUi:false），此处不可开启。') : '')
      ),
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
      h('button', {
        type: 'button',
        disabled: pending || !hostAllows,
        onClick: toggle,
        style: { ...(effective ? s.btnGhost : s.btnPri), height: 32, fontSize: 12, padding: '0 14px', opacity: (pending || !hostAllows) ? 0.5 : 1 },
      }, pending ? '保存中…' : (effective ? '关闭页面改写' : (hostAllows ? '开启页面改写' : '宿主已关闭'))),
      h('span', { style: { ...s.muted, fontSize: 12 } },
        localeT('当前：${state}', { state: effective ? localeT('开启') : localeT('关闭') })),
    ),
    err && h('div', { style: { marginTop: 8, fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)' } }, localeT('保存失败：${reason}', { reason: localeT(err) })),
  );
}

// 运维 Tab 内的远程工作区管理卡片
function RemoteWorkspaceCard({ rpcCall }) {
  const [workspaces, setWorkspaces] = React.useState([]);
  const [loading, setLoading] = React.useState(false);

  const load = React.useCallback(async () => {
    if (!rpcCall) return;
    setLoading(true);
    try {
      const res = await rpcCall(BRIDGE_ENDPOINTS.listWorkspaces, {});
      const list = res?.value || res;
      if (Array.isArray(list)) setWorkspaces(list);
      else if (list?.workspaces && Array.isArray(list.workspaces)) setWorkspaces(list.workspaces);
    } catch {}
    finally { setLoading(false); }
  }, [rpcCall]);

  React.useEffect(() => {
    load();
  }, [load]);

  return h('div', { style: { ...s.card, marginBottom: 16 } },
    h('div', {
      style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, flexWrap: 'wrap', gap: 8 },
    },
      h('div', null,
        h('div', { style: { ...s.label, fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 } },
          '🗂️ 远程工作区管理 (目录浏览器)'
        ),
        h('div', { style: { ...s.muted, marginTop: 3 } },
          '在移动端或远程设备上可视点选电脑上的文件夹或直接输入路径添加至 DSH。'
        ),
      ),
      h('button', {
        type: 'button',
        style: { ...s.btnPri, height: 32, fontSize: 12, padding: '0 14px' },
        onClick: () => {
          if (typeof window.__dshOpenRemoteWorkspaceModal === 'function') {
            window.__dshOpenRemoteWorkspaceModal();
          }
        },
      }, '+ 远程添加工作区'),
    ),
    workspaces.length > 0 ? h('div', {
      style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 },
    },
      workspaces.map((ws, i) => h('div', {
        key: ws.path || i,
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '7px 12px',
          background: 'var(--dsw-alias-bg-layer-1,#ffffff)',
          border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
          borderRadius: 8,
          fontSize: 12,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' } },
          h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-brand-primary,#4f6ef7)', flexShrink: 0 } }, `@${i + 1} ${ws.title || ''}`),
          h('span', { style: { ...s.code, color: 'var(--dsw-alias-label-tertiary,#6b7280)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, ws.path),
        ),
      )),
    ) : h('div', {
      style: { ...s.muted, marginTop: 6, padding: '10px 14px', background: 'var(--dsw-alias-bg-layer-1,#ffffff)', border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', borderRadius: 8, textAlign: 'center' },
    }, loading ? '正在读取工作区列表…' : '暂无已注册工作区，点击右上角「+ 远程添加工作区」即可浏览添加。'),
  );
}

// 手动升级命令行：展示命令 + 一键复制
function UpgradeCommandRow({ cmd }) {
  const [copied, copy] = useCopy();
  return h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
    h('code', {
      style: { ...s.code, flex: '1 1 auto', fontSize: 12, lineHeight: 1.5, wordBreak: 'break-all' },
    }, cmd),
    h('button', {
      style: { ...s.btnGhost, height: 26, padding: '0 10px', fontSize: 11, flex: '0 0 auto' },
      onClick: () => copy(cmd),
    }, copied ? '✓ 已复制' : '复制'),
  );
}

// 版本检查 + 一键升级 + GitHub/反馈入口
function VersionBanner({ rpcCall }) {
  const [info, setInfo] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const [upgrading, setUpgrading] = React.useState(false);
  const [upgradeResult, setUpgradeResult] = React.useState(null);
  const [showManual, setShowManual] = React.useState(false);
  const [dismissRestart, setDismissRestart] = React.useState(false);
  const { restarting, status: restartStatus, startRestart: handleRestart, resetStatus: resetRestartStatus } = useDshRestart({
    rpcCall,
    texts: {
      restarting: '正在调度 DSH 服务重启…',
      success: '🎉 重启成功！已自动加载最新版本。正在刷新页面…',
    },
  });

  const check = React.useCallback(async () => {
    setLoading(true);
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.checkVersion, {});
      if (r?.ok) setInfo(r.value);
    } catch {
      // 版本检查失败：保留现有 info，不打断面板
    } finally {
      setLoading(false);
    }
  }, [rpcCall]);

  React.useEffect(() => { check(); }, [check]);

  const hasUpdate = info?.latest && info?.current && !info.error && semverGt(info.latest, info.current);
  const isLatest = info?.latest && info?.current && !info.error && !semverGt(info.latest, info.current);
  // 更新提示条目的归一化结果（见 formatReleaseNotes：去掉【vX】前缀、拆句、限条数与长度）
  const releaseNoteLines = formatReleaseNotes(info?.releaseNotes);
  // DSH 宿主更新状态：有线上新版 + 当前版本可比较
  const dshHasUpdate = !!(info?.dshLatest && info?.dshVersion && !info.error && semverGt(info.dshLatest, info.dshVersion));

  const handleUpgrade = React.useCallback(async () => {
    if (!info?.latest || upgrading) return;
    setUpgrading(true);
    setUpgradeResult(null);
    setDismissRestart(false);
    resetRestartStatus();
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.upgradePlugin, { version: info.latest });
      if (r?.ok && r.value?.ok) {
        setUpgradeResult({ ok: true, message: localeT('已成功升级到 v${version}！', { version: info.latest }) });
      } else {
        setUpgradeResult({ ok: false, message: r?.value?.error || r?.error?.message || '升级失败' });
        setShowManual(true);
      }
    } catch (e) {
      setUpgradeResult({ ok: false, message: e.message || '升级请求失败' });
      setShowManual(true);
    } finally {
      setUpgrading(false);
    }
  }, [info?.latest, upgrading, rpcCall]);

  // DSH 宿主一键升级：仅当服务端判定可自动升级（npm 全局安装）时按钮才会出现
  const [dshUpgrading, setDshUpgrading] = React.useState(false);
  const [dshUpgradeResult, setDshUpgradeResult] = React.useState(null);
  const handleUpgradeDsh = React.useCallback(async () => {
    if (!info?.dshLatest || dshUpgrading) return;
    setDshUpgrading(true);
    setDshUpgradeResult(null);
    setDismissRestart(false);
    resetRestartStatus();
    try {
      const r = await rpcCall(BRIDGE_ENDPOINTS.upgradeDsh, { version: info.dshLatest });
      if (r?.ok && r.value?.ok) {
        setDshUpgradeResult({ ok: true, message: localeT('DSH 已成功升级到 v${version}！', { version: info.dshLatest }) });
      } else {
        const msg = r?.value?.error || r?.error?.message || '升级失败';
        setDshUpgradeResult({ ok: false, message: msg, manual: true });
      }
    } catch (e) {
      setDshUpgradeResult({ ok: false, message: e.message || '升级请求失败', manual: true });
    } finally {
      setDshUpgrading(false);
    }
  }, [info?.dshLatest, dshUpgrading, rpcCall]);

  const links = h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
    h('a', {
      href: GITHUB_URL, target: '_blank', rel: 'noreferrer', style: s.btnLink,
    }, h(Icons.github), 'GitHub'),
    h('a', {
      href: RELEASES_URL, target: '_blank', rel: 'noreferrer', style: s.btnLink,
    }, '更新日志'),
    h('a', {
      href: ISSUES_URL, target: '_blank', rel: 'noreferrer', style: s.btnLink,
    }, '反馈 Issue'),
  );

  return h('div', { style: { marginBottom: 16 } },
    // 顶部状态行：版本徽标 + 刷新按钮 + 链接组
    h('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 8,
      },
    },
      // 左组：版本徽标 + DSH 版本 + 检查更新。
      // flexWrap + minWidth:0 是必需的：此前只写 display:flex，左组既不能收缩也不能换行，
      // 会把整行顶到 305px；手机设置页内容列只有 277px，溢出部分被
      // overflow-x:hidden 静默裁掉（「检查更新」按钮被切一半）。
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
        // 版本状态徽标
        h('span', {
          style: {
            ...s.tag,
            background: hasUpdate
              ? 'var(--dsw-alias-state-info-bg,#eff6ff)'
              : isLatest
                ? 'var(--dsw-alias-state-success-bg,#ecfdf5)'
                : 'var(--dsw-alias-bg-layer-2,#f3f4f6)',
            color: hasUpdate || isLatest
              ? 'var(--dsw-alias-label-primary, #0f1115)'
              : 'var(--dsw-alias-label-secondary,#6b7280)',
            padding: '3px 10px',
            fontSize: 12,
            fontWeight: 500,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
          },
        },
          loading
            ? h('span', {
                style: { display: 'inline-flex', alignItems: 'center' },
              }, h(Icons.refresh))
            : isLatest
              ? h(Icons.check)
              : null,
          info ? `v${info.current}` : '版本检查中…',
          isLatest && h('span', { style: { opacity: 0.85, fontSize: 11, fontWeight: 400 } }, '· 已是最新'),
          hasUpdate && h('span', { style: { fontWeight: 600, fontSize: 11 } }, `➔ v${info.latest}`),
          info?.error && h('span', { style: { color: 'var(--dsw-alias-label-primary, #0f1115)', fontSize: 11 } }, '(网络超时)'),
        ),
        // DSH 宿主版本标签（有新版时黄色高亮）
        info?.dshVersion && h('span', {
          style: {
            ...s.tag,
            background: dshHasUpdate
              ? 'var(--dsw-alias-state-warn-bg,#fffbeb)'
              : 'var(--dsw-alias-bg-layer-2,#f3f4f6)',
            color: dshHasUpdate
              ? 'var(--dsw-alias-label-primary, #0f1115)'
              : 'var(--dsw-alias-label-tertiary,#6b7280)',
            padding: '3px 10px',
            fontSize: 12,
            fontWeight: 500,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
          },
          title: dshHasUpdate ? localeT('发现 DSH 新版本 v${version}', { version: info.dshLatest }) : undefined,
        },
          h('span', { style: { opacity: 0.75, fontSize: 11, fontWeight: 400 } }, 'DSH'),
          `v${info.dshVersion}`,
          dshHasUpdate && h('span', { style: { fontWeight: 600, fontSize: 11 } }, `➔ v${info.dshLatest}`),
        ),
        // 刷新检查按钮
        h('button', {
          style: {
            ...s.btnGhost,
            height: 24,
            padding: '0 8px',
            fontSize: 11,
            opacity: loading ? 0.5 : 1,
            gap: 4,
            // 按钮是 inline-flex，文字会成为匿名 flex 项；被挤窄时会把「检查更新」
            // 折成两行。nowrap + flexShrink:0 保证它整体换行（由父级 flexWrap 负责）。
            whiteSpace: 'nowrap',
            flexShrink: 0,
          },
          onClick: check,
          disabled: loading || upgrading || restarting,
          title: '重新检查 npm 线上版本',
        },
          h(Icons.refresh),
          loading ? '检查中…' : '检查更新',
        ),
      ),
      links,
    ),

    // 发现新版本高亮卡片（支持一键直接升级）
    hasUpdate && h('div', {
      style: {
        ...s.card,
        background: 'var(--dsw-alias-state-info-bg,#eff6ff)',
        border: '1px solid var(--dsw-alias-state-info-border,#bfdbfe)',
        padding: '14px 16px',
        marginTop: 10,
        marginBottom: 0,
      },
    },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12 } },
        h('span', { style: { fontSize: 22 } }, '🚀'),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 } },
            h('div', {
              style: {
                fontSize: 13,
                fontWeight: 600,
                color: 'var(--dsw-alias-label-primary, #0f1115)',
              },
            }, localeT('发现新版本 v${latest}（当前 v${current}）', { latest: info.latest, current: info.current })),
            h('button', {
              style: {
                ...s.btnPri,
                height: 28,
                fontSize: 12,
                padding: '0 14px',
                background: upgradeResult?.ok
                  ? '#047857'
                  : 'var(--dsw-alias-brand-primary,#4f6ef7)',
                color: upgradeResult?.ok
                  ? '#ffffff'
                  : 'var(--dsw-alias-label-primary-foreground, #fff)',
                opacity: (upgrading || restarting) ? 0.6 : 1,
              },
              onClick: handleUpgrade,
              disabled: upgrading || restarting || upgradeResult?.ok,
            },
              upgrading
                ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                    h('span', { style: { animation: 'spin 1s linear infinite', display: 'inline-flex' } }, h(Icons.refresh)),
                    '正在自动升级…',
                  )
                : upgradeResult?.ok
                  ? '✓ 升级完成'
                  : localeT('一键升级到 v${version}', { version: info.latest })
            ),
          ),

          // 简短更新内容 / Release Notes 亮点展示（issue #79 后续：旧格式一坨长文 → 归一成要点列表）
          releaseNoteLines.length > 0 && h('div', {
            style: {
              fontSize: 12,
              color: 'var(--dsw-alias-label-primary, #374151)',
              background: 'var(--dsw-alias-bg-layer-2, rgba(255, 255, 255, 0.85))',
              border: '1px solid var(--dsw-alias-state-info-border, rgba(191, 219, 254, 0.8))',
              borderRadius: 8,
              padding: '8px 12px',
              marginBottom: 10,
              lineHeight: 1.6,
            },
          },
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary, #0f1115)', marginBottom: 4 } }, '✨ 更新亮点：'),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
              releaseNoteLines.map((line, index) => h('div', {
                key: index,
                style: { display: 'flex', gap: 6, alignItems: 'flex-start' },
              },
                h('span', { style: { flexShrink: 0, color: 'var(--dsw-alias-brand-primary,#4f6ef7)', lineHeight: '18px' } }, '•'),
                h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, line),
              )),
            ),
          ),

          // 升级成功后：引导重启 DSH 操作卡片
          upgradeResult?.ok && !dismissRestart && h('div', {
            style: {
              background: 'var(--dsw-alias-bg-layer-2, rgba(255, 255, 255, 0.95))',
              border: '1px solid var(--dsw-alias-state-success-border, #a7f3d0)',
              borderRadius: 8,
              padding: '12px 14px',
              marginBottom: 10,
            },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
              h('span', { style: { fontSize: 16 } }, '✨'),
              h('span', {
                style: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary, #0f1115)' },
              }, localeT('已成功升级到 v${version}！需要重启 DSH 服务使新版本生效', { version: info.latest })),
            ),
            !restarting && !restartStatus && h('div', {
              style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
            },
              h('button', {
                style: {
                  ...s.btnPri,
                  height: 30,
                  fontSize: 12,
                  padding: '0 14px',
                  background: '#047857',
                  color: '#ffffff',
                },
                onClick: handleRestart,
              }, '🔄 立即重启 DSH 服务'),
              h('button', {
                style: {
                  ...s.btnGhost,
                  height: 30,
                  fontSize: 12,
                  padding: '0 12px',
                },
                onClick: () => setDismissRestart(true),
              }, '稍后手动重启'),
            ),
            (restarting || restartStatus) && h('div', {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12,
                color: 'var(--dsw-alias-label-primary, #0f1115)',
                fontWeight: 500,
              },
            },
              restartStatus?.phase !== 'success' && restartStatus?.phase !== 'timeout' && h('span', {
                style: { animation: 'spin 1s linear infinite', display: 'inline-flex' },
              }, h(Icons.refresh)),
              restartStatus?.text || '正在处理…',
            ),
          ),

          // 失败提示
          upgradeResult && !upgradeResult.ok && h('div', {
            style: {
              background: 'var(--dsw-alias-state-error-bg,#fef2f2)',
              border: '1px solid var(--dsw-alias-state-error-border,#fecaca)',
              color: 'var(--dsw-alias-label-primary, #0f1115)',
              padding: '8px 12px',
              borderRadius: 6,
              fontSize: 12,
              marginBottom: 8,
              lineHeight: 1.5,
            },
          }, upgradeResult.message),

          h('div', { style: { marginTop: 4 } },
            h('button', {
              style: { ...s.btnLink, fontSize: 11, color: 'var(--dsw-alias-label-secondary,#6b7280)' },
              onClick: () => setShowManual(v => !v),
            }, showManual ? '▴ 折叠手动命令行' : '▾ 查看手动升级命令 (如需)'),
          ),

          showManual && h('div', {
            style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 },
          },
            upgradeCommands(info.latest).map(({ id, cmd }) =>
              h(UpgradeCommandRow, { key: id, cmd })
            ),
          ),
        ),
      ),
    ),

      // ── DSH 宿主有新版本时的提示 / 一键升级卡片 ──
      dshHasUpdate && h('div', {
        style: {
          ...s.card,
          background: 'var(--dsw-alias-state-warn-bg,#fffbeb)',
          border: '1px solid var(--dsw-alias-state-warn-border,#fde68a)',
          padding: '14px 16px',
          marginTop: 10,
          marginBottom: 0,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12 } },
          h('span', { style: { fontSize: 22 } }, '🛠️'),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 } },
              h('div', {
                style: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary, #0f1115)' },
              }, localeT('DSH 有新版本 v${latest}（当前 v${current}）', { latest: info.dshLatest, current: info.dshVersion })),
              info?.dshUpgradable
                ? h('button', {
                    style: {
                      ...s.btnPri,
                      height: 28,
                      fontSize: 12,
                      padding: '0 14px',
                      background: dshUpgradeResult?.ok
                        ? '#047857'
                        : 'var(--dsw-alias-brand-primary,#4f6ef7)',
                      color: dshUpgradeResult?.ok
                        ? '#ffffff'
                        : 'var(--dsw-alias-label-primary-foreground, #fff)',
                      opacity: (dshUpgrading || restarting) ? 0.6 : 1,
                    },
                    onClick: handleUpgradeDsh,
                    disabled: dshUpgrading || restarting || dshUpgradeResult?.ok,
                  },
                  dshUpgrading
                    ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
                        h('span', { style: { animation: 'spin 1s linear infinite', display: 'inline-flex' } }, h(Icons.refresh)),
                        '正在升级 DSH…',
                      )
                    : dshUpgradeResult?.ok
                      ? '✓ DSH 升级完成'
                      : localeT('一键升级 DSH 到 v${version}', { version: info.dshLatest }),
                )
                : h('a', {
                    href: GITHUB_URL, target: '_blank', rel: 'noreferrer',
                    style: { ...s.btnLink, fontSize: 12, fontWeight: 600 },
                  }, '查看官方升级方式 ↗'),
            ),
            h('div', {
              style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary,#6b7280)', lineHeight: 1.6 },
            },
              info?.dshUpgradable
                ? '升级 DSH 命令行工具后需重启 DSH 服务生效。'
                : (info?.dshUpgradeReason || '当前 DSH 非 npm 全局安装，无法一键自动升级，请按官方渠道手动更新。'),
            ),
            dshUpgradeResult && h('div', {
              style: {
                marginTop: 10,
                fontSize: 12,
                lineHeight: 1.6,
                color: 'var(--dsw-alias-label-primary, #0f1115)',
              },
            }, dshUpgradeResult.message),
            dshUpgradeResult?.ok && !dismissRestart && h('div', {
              style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 },
            },
              h('button', {
                style: { ...s.btnPri, height: 30, fontSize: 12, padding: '0 14px', background: '#047857', color: '#ffffff' },
                onClick: handleRestart,
              }, '🔄 立即重启 DSH 服务'),
              h('button', {
                style: { ...s.btnGhost, height: 30, fontSize: 12, padding: '0 12px' },
                onClick: () => setDismissRestart(true),
              }, '稍后手动重启'),
            ),
            (restarting || restartStatus) && h('div', {
              style: {
                display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginTop: 8,
                color: 'var(--dsw-alias-label-primary, #0f1115)',
                fontWeight: 500,
              },
            },
              restartStatus?.phase !== 'success' && restartStatus?.phase !== 'timeout' && h('span', {
                style: { animation: 'spin 1s linear infinite', display: 'inline-flex' },
              }, h(Icons.refresh)),
              restartStatus?.text || '正在处理…',
            ),
          ),
        ),
      ),
  );
}

// ---- Tab Bar ----

const TABS = [
  { id: 'lan',      label: '局域网',    icon: Icons.lan },
  { id: 'tunnel',   label: '公网隧道',  icon: Icons.tunnel },
  { id: 'im',       label: 'IM 机器人', icon: Icons.bot },
  { id: 'security', label: '安全认证',  icon: Icons.security },
  { id: 'ops',      label: '运维监控',  icon: Icons.ops },
];

// Tab 条在窄屏是横向可滑动的（5 个分类在手机内容列里放不下），但滚动条被
// mobile-styles.js 整段隐藏（.dsh-tabbar-container），末尾分类又恰好被切断，
// 用户既看不到"还有更多"、也不知道能横滑 —— 主观上就是"页面看不到"。
// 这里补两件事：按可滚动方向做边缘渐隐提示；切换时把当前项滚进可视区。
function TabBar({ active, onChange, dots }) {
  const scrollRef = React.useRef(null);
  const [edges, setEdges] = React.useState({ left: false, right: false });

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const update = () => {
      const max = el.scrollWidth - el.clientWidth;
      const left = el.scrollLeft > 1;
      const right = max > 1 && el.scrollLeft < max - 1;
      setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(update);
      observer.observe(el);
    }
    return () => {
      el.removeEventListener('scroll', update);
      if (observer) observer.disconnect();
    };
  }, []);

  // 当前分类可能在可视区之外（例如从状态点跳进某个 Tab），切换后主动滚入
  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const target = el.querySelector('[data-dsh-tab-active="true"]');
    if (!target) return;
    const elRect = el.getBoundingClientRect();
    const tabRect = target.getBoundingClientRect();
    if (tabRect.left < elRect.left) el.scrollLeft -= (elRect.left - tabRect.left) + 8;
    else if (tabRect.right > elRect.right) el.scrollLeft += (tabRect.right - elRect.right) + 8;
  }, [active]);

  const maskStops = [];
  if (edges.left) maskStops.push('transparent 0px', '#000 20px');
  else maskStops.push('#000 0px');
  if (edges.right) maskStops.push('#000 calc(100% - 20px)', 'transparent 100%');
  else maskStops.push('#000 100%');
  const maskImage = `linear-gradient(to right, ${maskStops.join(', ')})`;

  return h('div', {
    ref: scrollRef,
    className: 'dsh-tabbar-container',
    style: {
      display: 'flex', gap: 4, marginBottom: 20,
      borderBottom: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
      overflowX: 'auto', WebkitOverflowScrolling: 'touch',
      maxWidth: '100%', flexWrap: 'nowrap',
      scrollbarWidth: 'none',
      msOverflowStyle: 'none',
      WebkitMaskImage: maskImage,
      maskImage,
    },
  },
    TABS.map(({ id, label, icon: TabIcon }) => {
      const isActive = active === id;
      const hasDot   = dots?.[id];
      return h('button', {
        key: id,
        'data-dsh-tab-active': isActive ? 'true' : undefined,
        onClick: () => onChange(id),
        style: {
          font: 'inherit', cursor: 'pointer', border: 'none', background: 'none',
          padding: '8px 14px', fontSize: 13, fontWeight: isActive ? 600 : 400,
          color: isActive
            ? 'var(--dsw-alias-brand-primary,#4f6ef7)'
            : 'var(--dsw-alias-label-secondary,#6b7280)',
          borderBottom: isActive
            ? '2px solid var(--dsw-alias-brand-primary,#4f6ef7)'
            : '2px solid transparent',
          marginBottom: -1,
          display: 'inline-flex', alignItems: 'center', gap: 6,
          transition: 'color .15s, border-color .15s',
          whiteSpace: 'nowrap', flexShrink: 0,
        },
      },
        TabIcon && h(TabIcon, {
          style: {
            color: isActive ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : 'var(--dsw-alias-label-tertiary,#9ca3af)',
            width: 16, height: 16, flexShrink: 0,
          },
        }),
        label,
        hasDot && h('span', {
          style: {
            width: 6, height: 6, borderRadius: '50%',
            background: 'var(--dsw-alias-state-success-primary,#10b981)',
            flexShrink: 0,
          },
        }),
      );
    }),
  );
}

// ---- 主面板 ----

function BridgePanel({ rpcCall, preferredTab }) {
  const [status, setStatus]       = React.useState(null);
  const [err, setErr]             = React.useState(null);
  const [activeTab, setActiveTab] = React.useState(preferredTab || 'lan');
  React.useEffect(() => {
    if (preferredTab) setActiveTab(preferredTab);
  }, [preferredTab]);
  // 平台列表和连接状态
  const [platforms, setPlatforms] = React.useState(null);
  // #55：平台清单查询失败必须与“真·不支持”区分展示，不再把失败画成“即将支持”
  const [platformsError, setPlatformsError] = React.useState(null);
  const [platformsSeq, setPlatformsSeq] = React.useState(0);
  // 默认选中飞书（面板顺序第一、接入门槛最低：扫码一键创建）
  const [selectedPlatform, setSelectedPlatform] = React.useState('feishu');
  // 多账号（issue #78）：添加账号请求状态 / 错误（服务端错误原样展示）、
  // 以及「刚添加的账号」高亮定位（新卡片滚入可视区并短暂描边）。
  const [addingAccount, setAddingAccount] = React.useState(false);
  const [accountsError, setAccountsError] = React.useState(null);
  const [recentAccountId, setRecentAccountId] = React.useState(null);
  React.useEffect(() => {
    if (!recentAccountId) return;
    const t = setTimeout(() => setRecentAccountId(null), 4000);
    return () => clearTimeout(t);
  }, [recentAccountId]);
  // 切换平台类型时清掉上一个类型的添加错误，避免串台展示
  React.useEffect(() => { setAccountsError(null); }, [selectedPlatform]);

  // 隧道页"主入口"地址复制反馈
  const [copiedUrl, setCopiedUrl] = React.useState('');
  const copyEntryUrl = React.useCallback((url) => {
    const done = () => {
      setCopiedUrl(url);
      setTimeout(() => setCopiedUrl(''), 2000);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(url).then(done).catch(() => done());
    } else {
      done();
    }
  }, []);

  // 远程设备管理权限解锁状态
  const isLocalhost = typeof window === 'undefined' || (
    !window.location.hostname ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '::1' ||
    window.location.hostname === '' ||
    window.location.protocol === 'file:' ||
    window.location.protocol === 'vscode-webview:' ||
    window.location.protocol === 'app:' ||
    // 官方 Desktop 使用 dsh-app://app/；漏判会使 IM 轮询在首次请求前被暂停。
    (window.location.protocol === 'dsh-app:' && window.location.hostname === 'app') ||
    window.location.hostname.endsWith('.local')
  );
  const [adminUnlocked, setAdminUnlocked] = React.useState(false);
  const [unlockPassword, setUnlockPassword] = React.useState('');
  const [unlockErr, setUnlockErr]         = React.useState(null);
  // issue #76：本机访问却拿不到管理令牌（桌面窗口 dsh-app://app 的跨源限制等）时，
  // 必须给用户一条明确出路，而不是让管理类操作静默失败。
  const [tokenHint, setTokenHint]         = React.useState(false);
  const [unlocking, setUnlocking]         = React.useState(false);
  const [showForgotGuide, setShowForgotGuide] = React.useState(false);
  const [showUnlockModal, setShowUnlockModal] = React.useState(false);

  // 本机物理访问自动静默获取 adminToken，免输密码直通管理（复用 unlock-manager 的共享获取逻辑）
  const fetchLoopbackToken = React.useCallback(async () => {
    if (!isLocalhost) return null;
    const token = await fetchLoopbackTokenOnce();
    if (token) {
      setAdminUnlocked(true);
    }
    return token;
  }, [isLocalhost]);

  React.useEffect(() => {
    if (isLocalhost && !adminUnlocked) {
      fetchLoopbackToken();
    }
  }, [isLocalhost, adminUnlocked, fetchLoopbackToken]);

  // 访问会话失效统一处理：清解锁状态 + 整页重载回绿色登录页。
  // 背景：DSH 重启 / session 过期后旧 cookie 失效，所有 RPC 被代理以 HTTP 401 拦截。
  // 若停留在管理锁屏只会无限循环（authAdminUnlock 豁免可解锁成功，但解锁后 getStatus 依旧
  // 401 → 面板又把锁重置回 true）。reload 后代理无有效 cookie 会直接渲染绿色登录页，
  // 用户重新输入访问密码即可拿到新会话。
  const handleAccessSessionExpired = React.useCallback(() => {
    setAdminUnlocked(false);
    clearAdminToken();
    const reloaded = reloadToLoginPage();
    if (!reloaded) {
      // 已重载过一次仍未恢复：放弃自动重载（防死循环），提示用户手动刷新
      setErr('访问会话已失效，请刷新页面重新登录');
    }
  }, []);

  const authRpcCall = React.useCallback(async (endpoint, payload = {}, signal) => {
    let token = getAdminToken();
    if (isLocalhost && !token) {
      token = await fetchLoopbackToken();
      // 本机却拿不到令牌：桌面窗口/自定义协议的跨源限制（issue #76）或端点不可达。
      // 记下来给出一条可操作的提示，避免"点了没反应"；后续成功拿到令牌时自动收起。
      if (!token) setTokenHint(true);
      else setTokenHint(false);
    }
    const enriched = {
      ...payload,
      ...(token ? { adminToken: token } : {}),
      ...(isLocalhost ? { isLocalhost: true } : {}),
    };
    let res;
    try {
      res = await rpcCall(endpoint, enriched, signal);
    } catch (e) {
      // 访问会话失效（HTTP 401）：不再困在管理锁屏，整页重载回绿色登录页重新获取访问 token
      if (isAccessSessionFailure(e)) {
        handleAccessSessionExpired();
      }
      throw e;
    }
    if (res?.ok === false) {
      const msg = res?.error?.message || '';
      if (msg.includes('管理员权限') || msg.includes('管理密码解锁')) {
        // 统一走 unlock-manager：暂存操作（解锁后自动重放）
        queuePendingOperation(async () => {
          let fresh = getAdminToken();
          if (!fresh && isLocalhost) fresh = await fetchLoopbackToken();
          if (!fresh) return;
          const retry = await rpcCall(endpoint, { ...payload, adminToken: fresh, ...(isLocalhost ? { isLocalhost: true } : {}) }, signal);
          if (retry?.ok) { setStatus(retry.value); setErr(null); }
        });
        // 主面板用 React 弹窗解锁（不走 manager 的通用通知，避免双弹窗）
        setUnlockErr(msg);
        setShowUnlockModal(true);
      }
    }
    return res;
  }, [rpcCall, isLocalhost, fetchLoopbackToken, handleAccessSessionExpired]);

  const handleUnlockAdmin = React.useCallback(async (e) => {
    e?.preventDefault?.();
    setUnlocking(true);
    setUnlockErr(null);
    const res = await unlockAdmin(rpcCall, unlockPassword);
    if (res.ok) {
      setAdminUnlocked(true);
      setUnlockPassword('');
      setShowUnlockModal(false);
      setErr(null);
    } else {
      setUnlockErr(res.error);
    }
    setUnlocking(false);
  }, [rpcCall, unlockPassword]);

  const handleLockAdmin = React.useCallback(async () => {
    try {
      const t = getAdminToken();
      if (t) {
        await rpcCall(BRIDGE_ENDPOINTS.authAdminLock, { adminToken: t });
      }
    } catch {}
    clearAdminToken();
    setAdminUnlocked(false);
  }, [rpcCall]);

  // 访问会话失效统一处理：清解锁状态 + 整页重载回绿色登录页。
  // 不轮询重试：reload 后代理无有效 cookie 会直接渲染登录页，用户重新登录即可。
  const loadInFlightRef = React.useRef(false);
  const loadSeqRef = React.useRef(0);
  const load = React.useCallback(async (quiet = false) => {
    if (loadInFlightRef.current) return;
    loadInFlightRef.current = true;
    const currentSeq = ++loadSeqRef.current;
    try {
      const r = await authRpcCall(BRIDGE_ENDPOINTS.getStatus, {});
      if (currentSeq !== loadSeqRef.current) return;
      if (!r?.ok) throw new Error(r?.error?.message ?? 'RPC failed');
      setStatus(r.value);
      if (!quiet) setErr(null);
      // 访问会话有效：清除重载标记，允许后续会话失效时再次自动回登录页
      clearAccessExpiredFlag();
    } catch (e) {
      if (currentSeq === loadSeqRef.current) {
        // 访问会话失效（HTTP 401）：整页重载回绿色登录页重新登录，不再困在管理锁屏
        if (isAccessSessionFailure(e)) {
          handleAccessSessionExpired();
        } else {
          setErr(e.message);
        }
      }
    } finally {
      loadInFlightRef.current = false;
    }
  }, [authRpcCall, handleAccessSessionExpired]);

  // 独立轮询所有平台状态（Tab 未选中时也能更新），带 in-flight 锁与序列号防乱序
  const pollPlatformsSeqRef = React.useRef(0);
  React.useEffect(() => {
    let alive = true;
    let inFlight = false;
    const poll = async () => {
      if (inFlight || !alive) return;
      inFlight = true;
      const currentSeq = ++pollPlatformsSeqRef.current;
      try {
        const r = await authRpcCall(BRIDGE_ENDPOINTS.listPlatforms, {});
        if (!alive || currentSeq !== pollPlatformsSeqRef.current) return;
        if (r?.ok) {
          setPlatforms(r.value ?? {});
          setPlatformsError(null);
        } else {
          // #55：查询失败（桌面宿主注入回归等）必须可见，不得渲染成“即将支持”
          const msg = r?.error?.message ?? r?.message ?? 'listPlatforms 查询失败';
          setPlatformsError(msg);
          try { console.warn('[dsh-bridge] listPlatforms failed:', msg); } catch {}
        }
      } catch (e) {
        if (alive && currentSeq === pollPlatformsSeqRef.current) {
          const msg = e?.message ?? String(e);
          setPlatformsError(msg);
          try { console.warn('[dsh-bridge] listPlatforms RPC error:', msg); } catch {}
        }
      }
      finally {
        inFlight = false;
      }
    };
    // 上锁（adminUnlocked=false）且远程时：锁定屏不需要轮询，暂停发请求避免 401 风暴
    if (!adminUnlocked && !isLocalhost) return;
    poll();
    const t = setInterval(poll, 4000);
    return () => { alive = false; clearInterval(t); };
  }, [authRpcCall, adminUnlocked, isLocalhost, platformsSeq]);

  React.useEffect(() => {
    // 远程上锁时：加载一次（拿到 auth 判断锁定/显示锁屏），但不轮询（避免 401 风暴）
    load();
    if (!adminUnlocked && !isLocalhost) return;
    const t = setInterval(() => load(true), 3000);
    return () => clearInterval(t);
  }, [load, adminUnlocked, isLocalhost]);

  // issue #75：隧道高危操作（服务端 requireConfigured）在"从未设置任何密码"时会被拒绝；
  // 这里与服务端同源地提前判断，点击时立即给出可读原因，而不是只写顶部横幅。
  const tunnelGate = needsTunnelPassword(status?.auth);

  // ---- 多账号（issue #78）：添加 / 移除账号后的列表刷新与定位 ----
  // 刷新由 listPlatforms 轮询 effect 承担：platformsSeq 变化会立即重跑一次轮询。
  const refreshPlatforms = React.useCallback(() => setPlatformsSeq((seq) => seq + 1), []);
  const addPlatformAccount = React.useCallback(async () => {
    if (addingAccount) return;
    setAddingAccount(true);
    setAccountsError(null);
    try {
      const r = await authRpcCall(BRIDGE_ENDPOINTS.platformAddAccount, { platformId: selectedPlatform });
      if (!r?.ok) throw new Error(r?.error?.message ?? '添加账号失败');
      const addedInstanceId = r.value?.instanceId ?? null;
      refreshPlatforms();
      // 新账号追加在列表末尾：高亮并滚入可视区，凭证为空由卡片展示「未配置凭证」
      if (addedInstanceId) setRecentAccountId(addedInstanceId);
    } catch (e) {
      setAccountsError(e.message);
    } finally {
      setAddingAccount(false);
    }
  }, [addingAccount, authRpcCall, selectedPlatform, refreshPlatforms]);

  // 移除成功后先在本地列表删掉该账号（卡片立即消失），随后轮询以服务端结果为准
  const removePlatformAccountLocally = React.useCallback((removedInstanceId) => {
    setPlatforms((prev) => {
      if (!prev) return prev;
      const next = { ...prev };
      if (Object.hasOwn(next, removedInstanceId)) delete next[removedInstanceId];
      for (const [key, value] of Object.entries(next)) {
        if (value && value.instanceId === removedInstanceId) delete next[key];
      }
      return next;
    });
    refreshPlatforms();
  }, [refreshPlatforms]);

  const act = React.useCallback(async (endpoint, payload) => {
    try {
      const r = await authRpcCall(endpoint, payload ?? {});
      if (!r?.ok) throw new Error(r?.error?.message ?? 'RPC failed');
      setStatus(r.value);
      setErr(null);
    } catch (e) {
      setErr(e.message);
    }
  }, [authRpcCall]);

  const onStartCloudflared = React.useCallback(() => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.startCloudflared);
  }, [act, tunnelGate]);
  const onStopCloudflared  = React.useCallback(() => act(BRIDGE_ENDPOINTS.stopCloudflared), [act]);
  const onResetCloudflared = React.useCallback(() => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.stopCloudflared).then(() => act(BRIDGE_ENDPOINTS.startCloudflared));
  }, [act, tunnelGate]);
  const onToggleCloudflaredAutoStart = React.useCallback((autoStart) => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.setTunnelAutoStart, { tunnel: 'cloudflared', autoStart });
  }, [act, tunnelGate]);
  // patch 直通（token/hostname/protocol/edgeIpVersion/region；未出现的字段服务端保留现值）
  const saveCloudflaredConfig = React.useCallback((patch) => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.saveCloudflaredConfig, patch || {});
  }, [act, tunnelGate]);

  const onSelectLanIp = React.useCallback((ip) => act(BRIDGE_ENDPOINTS.setLanIp, { ip }), [act]);

  const onStartCustom = React.useCallback(() => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.startCustomTunnel);
  }, [act, tunnelGate]);
  const onStopCustom  = React.useCallback(() => act(BRIDGE_ENDPOINTS.stopCustomTunnel), [act]);
  const onToggleCustomAutoStart = React.useCallback((autoStart) => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.setTunnelAutoStart, { tunnel: 'customTunnel', autoStart });
  }, [act, tunnelGate]);
  const saveConfig = React.useCallback((serverUrl, accessToken) => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.saveCustomTunnelConfig, { serverUrl, accessToken });
  }, [act, tunnelGate]);

  const saveCustomOrigins = React.useCallback((text) => {
    const origins = String(text ?? '').split('\n');
    return act(BRIDGE_ENDPOINTS.saveCustomOrigins, { origins });
  }, [act]);

  const saveExternalTunnel = React.useCallback((url) => {
    if (tunnelGate) { setErr(TUNNEL_PASSWORD_TEXT); return; }
    return act(BRIDGE_ENDPOINTS.saveExternalTunnel, { url });
  }, [act, tunnelGate]);

  const navSecurity = React.useCallback(() => setActiveTab('security'), []);

  // issue #83（纵深防御）：传给 CloudflareConfigForm 的 network 必须引用稳定。
  // 原实现 `network: cf && { protocol: ..., edgeIpVersion: ..., region: ... }` 在每次渲染
  // 都新建对象字面量；而面板每 3s load(true) → setStatus → 重渲染，于是「引用每 tick 变一次」。
  // 子组件 effect 已改为只依赖三个标量字段（主修复，直接断掉覆盖输入的链路）；这里再把父侧
  // 引用稳定住，避免将来任何以 network 为依赖的 effect 又踩同一个坑。
  // 依赖取三个标量字段而不是 cf 对象：凭据/运行态对象整体换新引用时不该重算。
  const cfNetwork = React.useMemo(() => ({
    protocol: status?.cloudflared?.protocol || '',
    edgeIpVersion: status?.cloudflared?.edgeIpVersion || '',
    region: status?.cloudflared?.region || '',
  }), [
    status?.cloudflared?.protocol,
    status?.cloudflared?.edgeIpVersion,
    status?.cloudflared?.region,
  ]);

  if (!status && !err) {
    return h('div', {
      style: { padding: 32, color: 'var(--dsw-alias-label-tertiary,#9ca3af)', fontSize: 13 },
    }, '加载中…');
  }

  const ct = status?.customTunnel;

  // Tab 状态点：从各自数据源计算
  const imConnected = platforms && Object.values(platforms).some(p => 
    p.status === 'connected' || p.status === 'starting' || p.status === 'reconnecting'
  );
  const dots = {
    lan:      !!(status?.proxy?.running),
    tunnel:   !!(status?.cloudflared?.running || ct?.running),
    im:       !!imConnected,
    security: !!(status?.auth?.enabled),
  };

  // Tab 内容
  let tabContent;
  if (activeTab === 'lan') {
    tabContent = h(TunnelCard, {
      title: '局域网访问',
      desc: '同一 Wi-Fi 下的设备可直接扫码访问',
      data: { running: status?.proxy?.running, url: status?.lan?.url, qr: status?.lan?.qr },
      auth: status?.auth,
      onNavigateSecurity: navSecurity,
    },
      h(LanNetworkSelector, {
        lan: status?.lan,
        onSelectIp: onSelectLanIp,
      })
    );
  } else if (activeTab === 'tunnel') {
    const ext = status?.externalTunnel;
    const cf = status?.cloudflared;

    // 计算"当前主入口"：优先自建隧道（固定地址）> Cloudflare > 外部登记。
    // running（含重连中）即入列——重连时 url 可能暂时为空，但应让用户看到状态。
    const cfDesc = cf?.tokenConfigured ? '固定域名模式' : '免登录临时域名';
    const entries = [
      ct && ct.running && {
        key: 'custom', title: '自建隧道', desc: 'VPS 自建 · 固定地址',
        url: ct.url || null, qr: ct.qr, running: true,
        phase: ct.state && ct.state.phase, stateDetail: ct.state && ct.state.detail,
        autoStart: ct.autoStart, onToggleAutoStart: onToggleCustomAutoStart,
        onStart: onStartCustom, onStop: onStopCustom,
      },
      cf && cf.running && {
        key: 'cloudflared', title: 'Cloudflare 隧道', desc: cfDesc,
        url: cf.url || null, qr: cf.qr, running: true,
        phase: cf.state && cf.state.phase, stateDetail: cf.state && cf.state.detail,
        autoStart: cf.autoStart, onToggleAutoStart: onToggleCloudflaredAutoStart,
        onStart: onStartCloudflared, onStop: onStopCloudflared,
        onReset: onResetCloudflared,
      },
      ext && ext.configured && ext.url && {
        key: 'external', title: '外部已部署隧道', desc: '自行部署登记',
        url: ext.url, qr: ext.qr, running: true,
      },
    ].filter(Boolean);
    const primary = entries[0] || null;
    const otherCount = primary ? entries.length - 1 : entries.length;

    tabContent = h(React.Fragment, null,
      tunnelGate && h(TunnelPasswordNotice, { onNavigateSecurity: navSecurity }),
      h(TunnelEntryCard, {
        entry: primary,
        onCopy: copyEntryUrl,
        copied: Boolean(copiedUrl && primary && copiedUrl === primary.url),
        autoStart: primary ? primary.autoStart : undefined,
        onToggleAutoStart: primary ? primary.onToggleAutoStart : undefined,
        onStart: primary ? primary.onStart : (cf ? onStartCloudflared : null),
        onStop: primary ? primary.onStop : undefined,
        onReset: primary ? primary.onReset : undefined,
      }),
      otherCount > 0 && h('div', {
        style: { ...s.muted, fontSize: 11, marginBottom: 8, textAlign: 'center' },
      }, localeT('另有 ${count} 个隧道入口在运行，可在下方「隧道配置」中查看与管理', { count: otherCount })),

      h(TunnelConfigGroup, null,
        h(TunnelCard, {
          title: 'Cloudflare 隧道',
          desc: cf && cf.tokenConfigured
            ? '固定域名模式（Token 运行 · 重启 URL 保持不变）'
            : '一键获取公网地址（免登录临时随机域名）',
          data: {
            running: cf && cf.running,
            url: cf && cf.url,
            qr: cf && cf.qr,
            state: cf && cf.state,
          },
          autoStart: cf && cf.autoStart,
          onToggleAutoStart: onToggleCloudflaredAutoStart,
          auth: status && status.auth,
          onNavigateSecurity: navSecurity,
          onStart: onStartCloudflared,
          onStop:  onStopCloudflared,
          onReset: (cf && cf.running) ? onResetCloudflared : null,
        },
          h(CloudflareDiagnostics, {
            dataPlane: cf && cf.dataPlane,
            binary: cf && cf.binary,
            foreignRunner: cf && cf.foreignRunner,
          }),
          h(CloudflareConfigForm, {
            token: (cf && cf.token) || '',
            hostname: (cf && cf.hostname) || '',
            // issue #83：用 useMemo 稳定后的引用，禁止在此处再写字面量对象
            network: cf ? cfNetwork : undefined,
            onSave: saveCloudflaredConfig,
          }),
        ),
        h(TunnelCard, {
          title: '自建隧道',
          desc: '连接自己部署的隧道服务器，获得固定域名',
          data: {
            configured: ct && ct.configured,
            running: ct && ct.running,
            url: ct && ct.url,
            qr: ct && ct.qr,
            state: ct && ct.state,
          },
          autoStart: ct && ct.autoStart,
          onToggleAutoStart: onToggleCustomAutoStart,
          auth: status && status.auth,
          onNavigateSecurity: navSecurity,
          onStart: onStartCustom,
          onStop:  onStopCustom,
        },
          h(CustomTunnelGuide),
          h(CustomTunnelConfigForm, {
            serverUrl: (ct && ct.serverUrl) || '',
            accessToken: (ct && ct.accessToken) || '',
            onSave: saveConfig,
          }),
        ),
        h(ExternalTunnelCard, {
          ext,
          onSave: saveExternalTunnel,
        }),
        h(CustomOriginsCard, {
          origins: status?.customOrigins,
          onSave: saveCustomOrigins,
        }),
      ),
    );
  } else if (activeTab === 'security') {
    tabContent = h(AccessAuthCard, {
      auth: status?.auth,
      rpcCall: authRpcCall,
      onUpdate: () => load(true),
    });
  } else if (activeTab === 'ops') {
    tabContent = h(React.Fragment, null,
      h(SystemMetricsWidget, { metrics: status?.system }),
      h(PageTweaksCard, { status, rpcCall: authRpcCall }),
      h(RemoteWorkspaceCard, { rpcCall: authRpcCall }),
      h(NetworkDiagnosticWidget, { rpcCall: authRpcCall }),
      h(BackupRestoreWidget, {
        rpcCall: authRpcCall,
        onUpdate: () => load(true),
      }),
      h(RestartDshCard, { rpcCall: authRpcCall }),
    );
  } else if (activeTab === 'im') {
    // 平台类型列表保持静态四项（顺序即面板顺序：QQ 置顶——扫码一键绑定、底层官方 SDK、
    // 私聊/群聊/按钮能力最完整；飞书次之）。一个类型下可以有多个账号实例（issue #78），实例列表
    // 来自 listPlatforms 的实时轮询；0 账号是合法状态（删光后显示空状态 +「＋ 添加账号」）。
    const IM_PLATFORMS = [
      { id: 'qq',       label: 'QQ',       icon: Icons.qq,       brandColor: '#12B7F5', desc: '扫码一键绑定 · 官方 SDK · 私聊/群聊/按钮', recommended: true },
      { id: 'feishu',   label: '飞书',     icon: Icons.feishu,   brandColor: '#00D6B9', desc: '扫码一键创建 · 斜杠指令 · 文档评论' },
      { id: 'wechat',   label: '微信',     icon: Icons.wechat,   brandColor: '#07C160', desc: 'ClawBot 扫码直连 · 无需公网' },
      { id: 'telegram', label: 'Telegram', icon: Icons.telegram, brandColor: '#24A1DE', desc: '官方 Bot API' },
    ];
    /** 「推荐」小标签（品牌色描边胶囊） */
    const RecommendedTag = () => h('span', {
      style: {
        fontSize: 10,
        lineHeight: '16px',
        padding: '0 6px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-brand-primary,#4f6ef7)',
        color: 'var(--dsw-alias-brand-primary,#4f6ef7)',
        background: 'var(--dsw-alias-state-info-bg,#eff6ff)',
        fontWeight: 600,
        flexShrink: 0,
      },
    }, '推荐');

    const platformsLoaded = platforms !== null && !platformsError;
    const selectedMeta = IM_PLATFORMS.find((p) => p.id === selectedPlatform);
    const selectedLabel = selectedMeta?.label ?? selectedPlatform;
    const accounts = platformAccountsOf(platforms, selectedPlatform);
    const atAccountLimit = accounts.length >= PLATFORM_ACCOUNT_LIMIT;
    const renderAddAccountButton = ({ primary = false } = {}) => h('button', {
      style: { ...(primary ? s.btnPri : s.btnGhost), opacity: (addingAccount || atAccountLimit) ? 0.5 : 1, whiteSpace: 'nowrap' },
      onClick: addPlatformAccount,
      disabled: addingAccount || atAccountLimit,
      title: atAccountLimit
        ? localeT('每个平台最多 ${limit} 个账号', { limit: PLATFORM_ACCOUNT_LIMIT })
        : localeT('添加一个新账号（同一平台可接入多个账号）'),
    }, addingAccount ? '添加中…' : '＋ 添加账号');

    tabContent = h('div', null,
      // #55：清单查询失败时显错 + 重试，不再静默画成“即将支持”
      platformsError && h('div', {
        style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, padding: '10px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-state-danger-primary,#f87171)', background: 'var(--dsw-alias-state-danger-bg,#fef2f2)', fontSize: 12 },
      },
        h('span', { style: { flex: 1 } }, localeT('平台清单加载失败：${reason}', { reason: localeT(platformsError) })),
        h('button', {
          onClick: () => { setPlatformsError(null); setPlatformsSeq((s) => s + 1); },
          style: { cursor: 'pointer', borderRadius: 6, padding: '4px 12px' },
        }, '重试'),
      ),
      // 平台类型选择器：四个类型恒可点击（0 账号也必须能进入空状态添加第一个账号；
      // 不能按「至少一个实例」置灰，否则删光账号后永远回不来）。点击后进入该类型账号列表。
      h('div', {
        style: { display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap' },
      },
        IM_PLATFORMS.map(({ id, label, icon: IconComponent, brandColor, desc, recommended }) => {
          // 可用性只用于展示（有账号 / 未连接 / 未添加账号），不作为进入 Tab 的前置条件
          const typeAccounts = platformAccountsOf(platforms, id);
          const active = typeAccounts.some(({ status }) => isPlatformStatusActive(status?.status));
          return h('div', {
            key: id,
            style: {
              flex: '1 1 135px',
              border: `1px solid ${selectedPlatform === id ? 'var(--dsw-alias-brand-primary,#4f6ef7)' : active ? 'var(--dsw-alias-state-success-primary,#10b981)' : 'var(--dsw-alias-border-l2,#e5e7eb)'}`,
              borderRadius: 10,
              padding: '12px 14px',
              cursor: 'pointer',
              background: selectedPlatform === id ? 'var(--dsw-alias-state-info-bg,#eff6ff)' : active ? 'var(--dsw-alias-state-success-bg,#ecfdf5)' : 'var(--dsw-alias-bg-layer-2,#f9fafb)',
              boxShadow: selectedPlatform === id ? '0 0 0 1px var(--dsw-alias-brand-primary,#4f6ef7)' : 'none',
              transition: 'all 0.15s ease',
            },
            onClick: () => setSelectedPlatform(id),
          },
            h('div', { style: { ...s.label, fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
              h('span', { style: { display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 } },
                IconComponent && h(IconComponent, { style: { color: brandColor, width: 18, height: 18, flexShrink: 0 } }),
                label,
                recommended && h(RecommendedTag),
              ),
              active && h('span', {
                style: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-state-success-primary,#10b981)', flexShrink: 0 },
              }),
              platformsError && h('span', {
                style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary,#9ca3af)', fontWeight: 400 },
              }, '数据缺失'),
              !platformsError && platforms === null && h('span', {
                style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary,#9ca3af)', fontWeight: 400 },
              }, '加载中…'),
              !platformsError && platformsLoaded && typeAccounts.length === 0 && h('span', {
                style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary,#9ca3af)', fontWeight: 400 },
              }, '未添加账号'),
              !active && !platformsError && platformsLoaded && typeAccounts.length > 0 && h('span', {
                style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary,#6b7280)', fontWeight: 400 },
              }, '未连接'),
            ),
            h('div', { style: { ...s.muted, marginTop: 4, fontSize: 11 } }, desc),
            typeAccounts.length > 1 && h('div', {
              style: { marginTop: 6, fontSize: 11, color: 'var(--dsw-alias-brand-primary,#4f6ef7)', fontWeight: 500 },
            }, localeT('${count} 个账号', { count: typeAccounts.length })),
          );
        }),
      ),
      // 选中类型的账号列表：每个账号一张完整卡片；0 账号显示空状态
      platformsLoaded && h('div', null,
        accounts.length > 0 && h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 10, flexWrap: 'wrap' } },
          h('div', { style: { ...s.muted } }, localeT('账号列表（${count} 个）', { count: accounts.length })),
          renderAddAccountButton(),
        ),
        // 服务端错误（添加失败 / 上限 / 查重等）原样展示，不吞
        accountsError && h('div', { style: { ...s.err, marginBottom: 12 } }, accountsError),
        atAccountLimit && h('div', { style: { ...s.muted, marginBottom: 10 } },
          localeT('已达单平台账号上限（最多 ${limit} 个）', { limit: PLATFORM_ACCOUNT_LIMIT })),
        accounts.length === 0
          ? h('div', {
              style: { ...s.card, textAlign: 'center', padding: '28px 20px' },
            },
              h('div', { style: { fontSize: 30, lineHeight: '38px', marginBottom: 8 } }, '➕'),
              h('div', { style: { ...s.label, fontSize: 14, fontWeight: 600 } },
                localeT('还没有添加「${name}」账号', { name: localeT(selectedLabel) })),
              h('div', { style: { ...s.muted, marginTop: 6, marginBottom: 14, lineHeight: 1.6 } },
                localeT('添加账号后可填写该账号的凭证并独立连接；同一平台支持同时接入多个账号，凭证、白名单与会话归属互不影响。')),
              renderAddAccountButton({ primary: true }),
            )
          : accounts.map(({ instanceId, status }, index) => h(PlatformCard, {
              // key 用 instanceId：切换类型 / 账号增删时保证每张卡片状态跟随账号，不串号
              key: instanceId,
              instanceId,
              displayName: accountDisplayName(status, selectedLabel, index + 1),
              accountIndex: index + 1,
              accountCount: accounts.length,
              highlight: recentAccountId === instanceId,
              platformRecommended: selectedMeta?.recommended === true,
              platformId: selectedPlatform,
              platformName: selectedLabel,
              platformDesc: selectedMeta?.desc ?? '',
              rpcCall: authRpcCall,
              onAccountRemoved: removePlatformAccountLocally,
              onAccountRenamed: refreshPlatforms,
            })),
      ),
      // 清单还没回来时给个明确的加载态（不是“数据缺失”）
      platforms === null && !platformsError && h('div', { style: { ...s.muted, padding: '12px 2px' } }, '加载中…'),
    );
  }

  const auth = status?.auth;
  const policy = auth?.adminPolicy ?? 'password_unlock';
  // 系统是否已配置任何密码（访客访问密码 或 独立管理密码）。
  const hasAnyPassword = !!(auth?.hasPassword || auth?.hasAdminPassword);
  // 解锁密码类型：有独立管理密码 → 用管理密码；否则（只有访问密码/都没有）
  // 服务端以 adminPasswordHash || passwordHash 兜底，实际校验的是访问密码。
  // UI 需如实告诉用户该输哪个密码，避免"哪来的管理密码"的困惑。
  const unlockUsesAdmin = !!auth?.hasAdminPassword;
  const unlockPwdKind = unlockUsesAdmin ? localeT('管理密码') : localeT('访问密码');
  const unlockPwdHint = unlockUsesAdmin
    ? localeT('请输入后台管理密码解锁管理权限。')
    : localeT('当前未设置独立管理密码，输入您的访问密码即可解锁。');
  // 锁屏条件：远程 + 管理保护开启（adminProtection）+ 未解锁 + 非宽松策略。
  // 不依赖 auth.enabled：即使访问认证关闭，管理保护仍独立生效，上锁后必须显示锁屏。
  // local_only 也锁定（显示"仅限本机管理"专属锁屏）。
  // 关键修正：仅当系统【已配置密码】时才需要输入密码解锁——全新安装（无任何密码）时
  // 服务端没有可校验的哈希，任何输入都会被放行（宽松降级），此时展示"输入管理密码"
  // 锁屏只会误导用户输一个假密码；应直接放行进入面板并提示先设置密码。
  // local_only 例外：无论是否已设密码，远程一律禁止管理（策略语义高于空密码豁免）。
  const isLocked = !isLocalhost && auth?.adminProtection !== false
    && policy !== 'open' && !adminUnlocked
    && (policy === 'local_only' || hasAnyPassword);

  // 远程设备被锁定：全局展示锁定页面，阻断所有 Tab 的查看与操作
  if (isLocked) {
    return h('div', { style: { maxWidth: 620 } },
      policy === 'local_only' ? (
        h('div', {
          style: { ...s.card, textAlign: 'center', padding: '36px 20px', marginTop: 10 },
        },
          h('div', { style: { fontSize: 40, marginBottom: 12 } }, '🛡️'),
          h('div', { style: { ...s.label, fontSize: 16, fontWeight: 600, marginBottom: 8 } }, '管理控制台已锁定（仅限电脑本机管理）'),
          h('div', { style: { ...s.muted, maxWidth: 420, margin: '0 auto', lineHeight: 1.6, fontSize: 13 } },
            '当前设备通过远程局域网或公网接入。已开启「仅限电脑本机管理」最高安全策略，远程设备禁止查看与修改任何网络与机器人配置。如需管理请在电脑本机（127.0.0.1）上操作。'
          ),
          h('div', { style: { marginTop: 20 } },
            h('button', {
              type: 'button',
              style: { ...s.btnLink, fontSize: 12, color: 'var(--dsw-alias-label-secondary,#6b7280)' },
              onClick: () => setShowForgotGuide(v => !v),
            }, '❓ 远程如何救急解除锁定？'),
          ),
          showForgotGuide && h('div', {
            style: {
              marginTop: 14, padding: '12px 14px', borderRadius: 8, fontSize: 12, lineHeight: 1.6,
              background: 'var(--dsw-alias-bg-layer-2,#f3f4f6)', border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
              color: 'var(--dsw-alias-label-secondary,#4b5563)', textAlign: 'left', maxWidth: 420, margin: '14px auto 0',
            },
          },
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary,currentColor)', marginBottom: 4 } }, '🛟 救急解除锁定指引：'),
            h('div', null, '1. ', h('strong', null, '电脑本机直连修改'), '：直接在运行本程序的电脑本机打开本控制台（127.0.0.1 享有物理免锁特权），可随时修改策略或清除密码。'),
            h('div', { style: { marginTop: 4 } }, '2. ', h('strong', null, '服务器 / 无头环境'), '：救急重置步骤参见 GitHub README 的「三重容灾保命体系」章节。'),
          ),
        )
      ) : (
        h('div', {
          style: { ...s.card, maxWidth: 440, margin: '20px auto', padding: '32px 24px' },
        },
          h('div', { style: { textAlign: 'center', marginBottom: 20 } },
            h('div', { style: { fontSize: 40, marginBottom: 10 } }, '🔒'),
            h('div', { style: { ...s.label, fontSize: 16, fontWeight: 600 } }, '管理控制台已锁定'),
            // 醒目提示该输入哪种密码
            h('div', { style: { marginTop: 10, display: 'flex', justifyContent: 'center' } },
              unlockUsesAdmin ? (
                h('span', {
                  style: {
                    display: 'inline-flex', alignItems: 'center', gap: 5,
                    padding: '4px 12px', borderRadius: 999, fontSize: 12, fontWeight: 600,
                    background: 'var(--dsw-alias-state-info-bg,#eff6ff)',
                    color: 'var(--dsw-alias-label-primary, #0f1115)',
                    border: '1px solid var(--dsw-alias-state-info-border,#bfdbfe)',
                  },
                }, '🔑 使用管理密码解锁')
              ) : (
                h('span', {
                  style: {
                    display: 'inline-flex', alignItems: 'center', gap: 5,
                    padding: '4px 12px', borderRadius: 999, fontSize: 12, fontWeight: 600,
                    background: 'var(--dsw-alias-state-success-bg,#ecfdf5)',
                    color: 'var(--dsw-alias-label-primary, #0f1115)',
                    border: '1px solid var(--dsw-alias-state-success-border,#a7f3d0)',
                  },
                }, '🔐 使用访问密码解锁')
              ),
            ),
            h('div', { style: { ...s.muted, fontSize: 12, marginTop: 10, lineHeight: 1.6 } },
              localeT('当前设备为远程访问。为保护您的网络与平台配置安全，${hint}', { hint: unlockPwdHint })
            ),
          ),
          h('form', {
            onSubmit: handleUnlockAdmin,
            style: { display: 'flex', flexDirection: 'column', gap: 12 },
          },
            h('input', {
              type: 'password',
              style: s.input,
              placeholder: localeT('输入${kind}', { kind: unlockPwdKind }),
              value: unlockPassword,
              onChange: (e) => setUnlockPassword(e.target.value),
              autoFocus: true,
            }),
            unlockErr && h('div', {
              style: { fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)' },
            }, unlockErr),
            h('button', {
              type: 'submit',
              style: { ...s.btnPri, width: '100%', justifyContent: 'center', height: 36, background: '#4560ea', color: '#ffffff' },
              disabled: unlocking,
            }, unlocking ? '验证中…' : '解锁管理权限'),
          ),
          h('div', { style: { marginTop: 16, textAlign: 'center' } },
            h('button', {
              type: 'button',
              style: { ...s.btnLink, fontSize: 12, color: 'var(--dsw-alias-label-secondary,#6b7280)' },
              onClick: () => setShowForgotGuide(v => !v),
            }, localeT('❓ 忘记${kind}？', { kind: unlockPwdKind })),
          ),
          showForgotGuide && h('div', {
            style: {
              marginTop: 12, padding: '12px 14px', borderRadius: 8, fontSize: 12, lineHeight: 1.6,
              background: 'var(--dsw-alias-bg-layer-2,#f3f4f6)', border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
              color: 'var(--dsw-alias-label-secondary,#4b5563)', textAlign: 'left',
            },
          },
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary,currentColor)', marginBottom: 4 } }, localeT('🛟 找回与重置${kind}指引：', { kind: unlockPwdKind })),
            h('div', null, '1. ', h('strong', null, '电脑本机直连修改'), '：直接在运行本程序的电脑本机打开本控制台（127.0.0.1 享有物理免锁特权），可随时修改或清除密码。'),
            h('div', { style: { marginTop: 4 } }, '2. ', h('strong', null, '服务器 / 无头环境'), '：救急重置步骤参见 GitHub README 的「三重容灾保命体系」章节。'),
          ),
        )
      )
    );
  }

  const isInterceptionErr = err && (err.includes('管理员权限') || err.includes('管理密码解锁'));
  const consoleUrl = `http://127.0.0.1:${status?.proxy?.port || 3082}`;

  return h('div', { style: { maxWidth: 620, position: 'relative' } },
    // issue #76：桌面窗口（dsh-app://app）无法跨源领取 adminToken 时的明确出路提示
    tokenHint && h('div', {
      style: {
        ...s.card,
        background: 'var(--dsw-alias-state-warn-bg,#fffbeb)',
        border: '1px solid var(--dsw-alias-state-warn-border,#fde68a)',
        color: 'var(--dsw-alias-label-primary, #0f1115)',
        fontSize: 12, lineHeight: 1.6, marginBottom: 16,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8,
      },
    },
      h('span', { style: { flex: '1 1 auto' } },
        // 措辞中性化：isLocalhost 还覆盖 file: / vscode-webview: / *.local 等场景，
        // 不一定都是"桌面窗口跨源限制"（复核建议 F3）。
        localeT('本机访问未能自动获取管理令牌（可能是桌面窗口/自定义协议的跨源限制）。请改用电脑浏览器打开 ${url} 进行管理类操作。', { url: consoleUrl })),
      h('a', {
        href: consoleUrl, target: '_blank', rel: 'noreferrer',
        style: { ...s.btnGhost, height: 26, fontSize: 12, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', flexShrink: 0 },
      }, localeT('打开控制台 ↗')),
      h('button', {
        type: 'button',
        style: { ...s.btnGhost, height: 26, fontSize: 12, flexShrink: 0 },
        onClick: () => setTokenHint(false),
      }, localeT('知道了')),
    ),
    // 错误横幅（如果是权限拦截，直接提供醒目的输入密码解锁按钮）
    err && h('div', {
      style: {
        ...s.card,
        background: 'var(--dsw-alias-state-error-bg,#fef2f2)',
        color: 'var(--dsw-alias-label-primary, #0f1115)',
        fontSize: 13,
        marginBottom: 16,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 10,
      },
    },
      h('span', { style: { flex: '1 1 auto' } }, err),
      isInterceptionErr && h('button', {
        type: 'button',
        style: { ...s.btnPri, background: '#dc2626', color: '#ffffff', height: 26, fontSize: 12, padding: '0 10px', flexShrink: 0 },
        onClick: () => {
          setUnlockErr(err);
          setShowUnlockModal(true);
        },
      }, localeT('🔑 立即输入${kind}解锁', { kind: unlockPwdKind })),
    ),

    // 管理员解锁状态提示条
    !isLocalhost && adminUnlocked && h('div', {
      style: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '8px 14px', background: 'var(--dsw-alias-state-info-bg,#eff6ff)',
        border: '1px solid var(--dsw-alias-brand-primary,#4f6ef7)', borderRadius: 8,
        marginBottom: 14, fontSize: 12, color: 'var(--dsw-alias-brand-primary,#4f6ef7)',
      },
    },
      h('span', null, '🔓 管理员权限已解锁（当前临时会话有效）'),
      h('button', {
        style: { ...s.btnGhost, height: 24, fontSize: 11, padding: '0 8px' },
        onClick: handleLockAdmin,
      }, '🔒 重新锁定后台'),
    ),

    // 未解锁时的顶部引导条：未设密码 → 提示先设密码；已设密码 → 提示解锁
    !isLocalhost && !adminUnlocked && auth?.enabled && policy !== 'open' && h('div', {
      style: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '8px 14px', background: 'var(--dsw-alias-state-warn-bg,#fffbeb)',
        border: '1px solid var(--dsw-alias-state-warn-border,#fde68a)', borderRadius: 8,
        marginBottom: 14, fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)',
      },
    },
      h('span', null,
        hasAnyPassword
          ? '🔒 后台管理权限未解锁（修改敏感配置需先解锁）'
          : '⚠️ 尚未设置任何访问密码 / 管理密码，远程访客可免密进入！'
      ),
      hasAnyPassword ? h('button', {
        type: 'button',
        style: { ...s.btnPri, ...s.btnWarn, height: 24, fontSize: 11, padding: '0 10px' },
        onClick: () => setShowUnlockModal(true),
      }, '🔑 解锁管理权限') : h('button', {
        type: 'button',
        style: { ...s.btnPri, ...s.btnWarn, height: 24, fontSize: 11, padding: '0 10px' },
        onClick: () => setActiveTab('security'),
      }, '🔐 立即设置密码'),
    ),

    h(VersionBanner, { rpcCall: authRpcCall }),

    h(TabBar, { active: activeTab, onChange: setActiveTab, dots }),

    tabContent,

    // 全局交互式解锁弹窗 Modal
    showUnlockModal && h('div', {
      style: {
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 99999,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      },
      onClick: (e) => { if (e.target === e.currentTarget) setShowUnlockModal(false); },
    },
      h('div', {
        style: {
          background: 'var(--dsw-alias-bg-layer-1,#ffffff)', borderRadius: 14,
          padding: '24px 24px', maxWidth: 420, width: '100%',
          boxShadow: '0 20px 25px -5px rgba(0,0,0,0.2)', border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)',
        },
      },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 } },
          h('div', { style: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary,currentColor)', display: 'flex', alignItems: 'center', gap: 8 } },
            '🔒 解锁后台管理权限'
          ),
          h('button', {
            type: 'button',
            style: { border: 'none', background: 'none', cursor: 'pointer', fontSize: 18, color: 'var(--dsw-alias-label-tertiary,#9ca3af)', padding: 0 },
            onClick: () => setShowUnlockModal(false),
          }, '✕'),
        ),
        h('div', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary,#4b5563)', marginBottom: 16, lineHeight: 1.5 } },
          unlockUsesAdmin
            ? '当前操作需要后台管理员权限。为保护您的网络配置与机器人平台安全，请输入管理密码解锁：'
            : '当前操作需要后台管理权限。未设置独立管理密码，输入您的访问密码即可解锁：'
        ),
        h('form', {
          onSubmit: handleUnlockAdmin,
          style: { display: 'flex', flexDirection: 'column', gap: 12 },
        },
          h('input', {
            type: 'password',
            style: s.input,
            placeholder: localeT('输入${kind}', { kind: unlockPwdKind }),
            value: unlockPassword,
            onChange: (e) => setUnlockPassword(e.target.value),
            autoFocus: true,
          }),
          unlockErr && h('div', {
            style: { fontSize: 12, color: 'var(--dsw-alias-label-primary, #0f1115)' },
          }, unlockErr),
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 } },
            h('button', {
              type: 'button',
              style: s.btnGhost,
              onClick: () => setShowUnlockModal(false),
            }, '取消'),
            h('button', {
              type: 'submit',
              style: { ...s.btnPri, background: '#4560ea', color: '#fff' },
              disabled: unlocking || !unlockPassword,
            }, unlocking ? '验证中…' : '立即解锁'),
          ),
        ),
        h('div', { style: { marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l2,#f3f4f6)', fontSize: 11, color: 'var(--dsw-alias-label-tertiary,#9ca3af)', textAlign: 'center', lineHeight: 1.5 } },
          '💡 提示：若未单独配置管理密码，请输入初次设置的访问密码；电脑本机（127.0.0.1）访问享有免密管理特权。'
        ),
      ),
    ),
  );
}

// ---- 移动端自适应与触控交互增强 ----

// 主题令牌补齐：与移动端样式**无关**，必须无条件注入。
// （原深色补丁写在 MOBILE_STYLES_CSS 里，injectMobileStyles() 在 __TAURI__ /
//   __DSH_DESKTOP__ / 外部响应式插件存在时直接 return，深色适配会被一起让掉。）
function injectThemeTokens() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('dsh-bridge-theme-tokens')) return;
  const style = document.createElement('style');
  style.id = 'dsh-bridge-theme-tokens';
  // 归属标记（Issue #24）：与 injectMobileStyles 同款，避免宿主 claimStyles 认领无主
  // 样式并在 HMR 重载时误删。
  style.dataset.plugin = '@wenbin_wb/dsh-bridge';
  style.dataset.pluginCss = '@wenbin_wb/dsh-bridge/theme-tokens';
  style.textContent = THEME_TOKENS_CSS;
  document.head.appendChild(style);
}

function injectMobileStyles() {
  if (typeof document === 'undefined') return;
  if (shouldYieldMobileStyles()) return;

  // 宿主 CSS-module 前缀在此刻渲染进 CSS（见 client/host-families.js）：
  // 探测优先 → 已核实基线兜底 → 都拿不到则用永不匹配的哨兵，绝不放任
  // `[class*="overlay"]` 这种退化选择器误伤无关组件。
  const css = hostFamiliesCss || renderMobileStyles(MOBILE_STYLES_CSS, hostFamilies);
  let style = document.getElementById('dsh-bridge-mobile-styles');
  if (!style) {
    style = document.createElement('style');
    style.id = 'dsh-bridge-mobile-styles';
    // 归属标记（Issue #24）：本样式由 apply() 运行时创建，晚于宿主的 claimStyles
    // 物化阶段——若不声明归属，宿主会把无主 <style> 认领给其它插件，HMR 重载时
    // 误删整张样式表，导致移动端导航条在桌面端泄漏（≡/新会话/⊕ 元素）
    style.dataset.plugin = '@wenbin_wb/dsh-bridge';
    style.dataset.pluginCss = '@wenbin_wb/dsh-bridge/mobile-styles';
    document.head.appendChild(style);
  }
  // 幂等：节点复用，只在文本真的不同时才写（前缀变化 / 首挂 / 被外部改过）
  if (style.textContent !== css) style.textContent = css;
}

// ---- 宿主类名前缀的运行时解析与自检（Issue #72） ----
//
// 宿主每次大版本都会重算 CSS-module 短哈希（0.1.x 的 VOzbGW_* → 0.2.0 的 wCInkW_* 等）。
// 早期把这些哈希硬编码进选择器，导致桌面版上「样式已注入却一个元素都匹配不到」的静默失效。
// 这里统一在运行时解析前缀，并在无法解析时给出**显式**降级信号，便于事后定位。
let hostFamilies = {};
let hostFamiliesSignature = '';
let hostFamiliesCss = '';
let hostFamiliesWarned = '';

/** 生成「当前宿主前缀 + 本地名」的选择器（在事件回调里现算，故设置弹窗挂载后自动可用）。 */
function familySelector(slot, local) {
  return `[class*="${hostFamilies[slot] || ABSENT_FAMILY}_${local}"]`;
}

/** Workbench 面板选择器（含宿主旧版 workbenchPanel/workbench_panel 裸名兜底）。 */
function workbenchPanelSelector({ openOnly = false } = {}) {
  const suffix = openOnly ? ':not([class*="panelHidden"])' : '';
  return [
    `div${familySelector('WB', 'panel')}${suffix}`,
    `div[class*="workbench_panel"]${suffix}`,
    `div[class*="workbenchPanel"]${suffix}`,
  ].join(', ');
}

function publishHostFamilies(result) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (!root) return;
  try {
    // 值相同就不写：setAttribute 即便写入相同的值也会产生一条 attribute 变更记录，
    // 页面上其它观察 documentElement 的 MutationObserver（宿主的、其它插件的）都会被
    // 无谓唤醒一次；而本插件自己的 watcher 已用 attributeFilter:['class'] 收窄，不靠这里。
    const next = {
      'data-dshbr-families': JSON.stringify(result.families),
      // 每个槽位的取值来源也一并公开：单看前缀无法判断"这是探测到的、还是按基线假设的"，
      // 而后者正是需要盯住的静默面（独立验收要求把 unverified 显性化）。
      'data-dshbr-family-sources': JSON.stringify(result.sources),
      'data-dshbr-compat': result.compat ?? (result.degraded ? 'degraded' : 'ok'),
    };
    for (const [name, value] of Object.entries(next)) {
      if (root.getAttribute(name) !== value) root.setAttribute(name, value);
    }
  } catch { /* 属性写入失败不影响样式正确性 */ }
}

function refreshHostFamilies() {
  if (typeof document === 'undefined') return null;
  const result = resolveHostFamilies(document);
  publishHostFamilies(result);
  const sig = familiesSignature(result.families);
  if (sig !== hostFamiliesSignature) {
    hostFamiliesSignature = sig;
    hostFamilies = result.families;
    hostFamiliesCss = renderMobileStyles(MOBILE_STYLES_CSS, hostFamilies);
  }
  // 每次解析后都确保样式表在：宿主 HMR 可能把它删掉（Issue #24），而"族签名没变"
  // 并不代表"表还在"——把补挂挂在签名比较之外，才真的能自愈。
  // （独立验收实测：写在 else 分支里时，删表后抖动 5 次也不会补回。）
  injectMobileStyles();
  // 显式告警：设置弹窗已挂在页面上却解析不出可用前缀 = 过去那种「静默失效」状态。
  // 告警键带上降级状态，避免"同签名下 degraded 反复翻转却只报一次"。
  const warnKey = `${sig}|degraded=${result.degraded}`;
  if (result.degraded && hostFamiliesWarned !== warnKey) {
    hostFamiliesWarned = warnKey;
    try {
      console.warn(
        '[dsh-bridge] 无法解析宿主设置弹窗的 CSS-module 前缀，移动端设置页样式将不生效。'
        + ` 已解析=${JSON.stringify(result.families)} 来源=${JSON.stringify(result.sources)}`,
      );
    } catch { /* 无 console 的环境忽略 */ }
  } else if (!result.degraded && (result.unverified?.length || result.missing?.length)) {
    // partial：主链路可用，但这些槽位的规则可能空转（不误伤）。用 debug 通道留痕，
    // 不打扰普通用户，同时让"静默面"在开发者工具里可见。
    hostFamiliesWarned = warnKey;
    try {
      console.debug(
        '[dsh-bridge] 部分宿主前缀按基线假设（对应规则可能不生效）：'
        + ` 未验证=${JSON.stringify(result.unverified ?? [])} 缺失=${JSON.stringify(result.missing ?? [])}`
        + ` 来源=${JSON.stringify(result.sources)}`,
      );
    } catch { /* 无 console 的环境忽略 */ }
  }
  return result;
}

// 设置中心两级钻取的交互层（配合 mobile-styles.js 6.2 的 <=480px 规则）。
//
// 为什么需要 JS：宿主的设置弹窗（@deepseek-ai/dsh-client-ui-settings-general）只有
// 桌面布局，nav 与 content 是 panel 下的兄弟节点、由 React 按 activeId 渲染，
// 没有任何"列表页/详情页"状态，也没有暴露给插件的 slot。
//
// 为什么用「委托点击 + 打 data 属性」而不是注入返回按钮：
// panel 内部整棵树由 React 管理，往里插 DOM 会在 React 卸载/重渲染时触发
// removeChild 失配。故不插入任何节点，只给 panel 打一个属性；详情页的返回入口
// 复用宿主已有的标题行（CSS 把 navList 收起、给 navTitle 加 ‹ 箭头并显示 pointer），
// 因此本函数对宿主 DOM 只做「读 + 打属性」，不改变结构。
function setupSettingsDrilldown() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const root = document.documentElement;
  // 幂等位刻意放在最前：它先于 matchMedia 守卫，故首次 apply() 时若 matchMedia 不可用，
  // 本会话内就不再尝试启用钻取。方向是 fail-safe —— 退回 88px 图标轨道、内容完整可达
  // （CSS 6.2 整段惰性），不会变成死列表。独立验收已确认该方向无风险。
  if (root.dataset[DRILLDOWN_GATE_FLAG] === '1') return;
  root.dataset[DRILLDOWN_GATE_FLAG] = '1';

  // 断点谓词与 CSS 开关必须同源：两者都用这一个 MediaQueryList 实例。
  // 若让 CSS 走 `@media (max-width:480px)`、而 JS 各自去问 matchMedia，一旦
  // matchMedia 缺失或对该查询返回 false（polyfill/环境差异），就会出现
  // 「监听器装上了但恒不匹配 → 回调永远空转，而开关照常打开」的死列表。
  // 因此 matchMedia 不可用时不启用钻取，直接退回 88px 轨道。
  if (typeof window.matchMedia !== 'function') return;
  let narrowQuery;
  try {
    narrowQuery = window.matchMedia(`(max-width: ${SETTINGS_DRILLDOWN_MAX_WIDTH}px)`);
  } catch {
    return;
  }
  if (!narrowQuery) return;
  const isNarrow = () => narrowQuery.matches === true;

  const onDocumentClick = (event) => {
    if (!isNarrow()) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;

    const panel = target.closest(`div${familySelector('SETTINGS', 'panel')}`);
    if (!panel) return;
    const nav = panel.querySelector(`nav${familySelector('SETTINGS', 'nav')}`);
    // 详情页的标题并非 nav 的子节点（实测 nav 在 y=63、navTitle 在 y=19，两者是不同子树），
    // 只判断 nav.contains(target) 会让「点大字标题返回」失效——这正是手机上最常见的点法。
    const titleHit = Boolean(target.closest(`div${familySelector('SETTINGS', 'navTitle')}`));
    if (!nav && !titleHit) return;
    if (nav && !nav.contains(target) && !titleHit) return;

    // 点分类行 → 进入详情页（宿主自身的 onClick 负责切换 activeId，这里不拦截）
    if (nav && target.closest(`button${familySelector('SETTINGS', 'navCell')}`)) {
      panel.setAttribute(SETTINGS_VIEW_ATTR, SETTINGS_VIEW_DETAIL);
      if (nav.scrollTop) nav.scrollTop = 0;
      return;
    }

    // 详情页里点折叠后的标题行 → 返回分类列表
    if (panel.getAttribute(SETTINGS_VIEW_ATTR) === SETTINGS_VIEW_DETAIL) {
      panel.removeAttribute(SETTINGS_VIEW_ATTR);
    }
  };

  const syncGate = () => {
    if (narrowQuery.matches === true) root.setAttribute(DRILLDOWN_GATE_ATTR, DRILLDOWN_GATE_READY);
    else root.removeAttribute(DRILLDOWN_GATE_ATTR);
  };

  try {
    document.addEventListener('click', onDocumentClick, false);
  } catch {
    // 装不上监听器就不要打开开关：CSS 6.2 保持惰性，<=480px 退回 767 块的 88px 图标轨道
    return;
  }

  // 断点变化（转屏/窗口缩放）时让开关跟随，避免开关与实际匹配状态漂移
  try {
    if (typeof narrowQuery.addEventListener === 'function') narrowQuery.addEventListener('change', syncGate);
    else if (typeof narrowQuery.addListener === 'function') narrowQuery.addListener(syncGate);
  } catch { /* 订阅失败不影响正确性：下面的 syncGate() 仍会按当前 matches 设一次 */ }

  // 监听器装好之后才同步 CSS 开关（见 mobile-styles.js 6.2 块的安全说明）
  syncGate();
}

// ---- 移动端抽屉：插件状态与宿主抽屉状态的双写同步（issue #105）----
//
// 背景：本插件自绘了一个 body 级抽屉（body.dsh-drawer-open）；而宿主 0.2.x 在
// <768px 下**自己也实现了抽屉**（AppFrame 带 data-sidebar-drawer；打开时
// data-sidebar-collapsed 缺席，并渲染一层 pointer-events:auto 的 drawerMask）。
//
// 插件的打开路径（顶栏汉堡 / 左缘右滑）会顺带点宿主的「打开侧边栏」按钮，让两套
// 状态一起打开；但**所有关闭路径此前只删自己的 class、从不收起宿主抽屉**。于是
// 宿主抽屉连同它的遮罩留在打开态：插件遮罩消失后，宿主的 drawerMask 正好盖在
// 内容区上，用户的下一次点击被它吃掉（它只会把宿主抽屉关掉）——体感就是
// 「抽屉第一次点击被吞、要点第二次」，人也因此退不回会话界面（issue #105 现象 A）。
//
// 因此打开/关闭统一走 setMobileDrawerOpen()：先按宿主的**稳定属性**读出真实状态
// （0.2.x: frame 的 data-sidebar-drawer / data-sidebar-collapsed），只在两套状态
// 不一致时才点宿主 toggle，避免把宿主状态又切反。
//
// 旧宿主（0.1.x）没有 data-sidebar-drawer：readHostMobileDrawerOpen() 返回 null，
// 此时保持历史语义——**打开**时点宿主的展开入口（data 属性 → 中英文 aria-label →
// 宿主前缀 family 选择器，后者是左缘右滑在改造前使用的兜底），**关闭**时只删插件
// class、不碰宿主（旧宿主本来就没有需要收起的宿主抽屉）。
const MOBILE_DRAWER_CLASS = 'dsh-drawer-open';

/** 宿主移动端抽屉是否打开；宿主没有自己的抽屉（0.1.x）时返回 null。 */
function readHostMobileDrawerOpen() {
  if (typeof document === 'undefined') return null;
  const frame = document.querySelector('[data-sidebar-drawer]');
  if (!frame) return null;
  return !frame.hasAttribute('data-sidebar-collapsed');
}

/**
 * 点宿主自己的侧边栏 toggle。
 * 优先用 0.2.x 的稳定 data 属性（data-sidebar-toggle / data-sidebar-opener）；
 * 旧宿主没有这两个属性，退回中英文 aria-label（与改动前的选择器完全一致）。
 */
function clickHostSidebarToggle() {
  if (typeof document === 'undefined') return false;
  let buttons;
  try {
    buttons = [...document.querySelectorAll('button[data-sidebar-toggle], button[data-sidebar-opener]')];
  } catch {
    buttons = [];
  }
  if (buttons.length > 0) {
    // 关闭态下 sidebar 自身处于 inert 子树（宿主 drawer 语义），优先点不在 inert 里的
    // 那个（打开时是 leadingSeat 的 opener）；programmatic click 对 inert 也可用，
    // 这里只是选更符合宿主预期的入口。
    const target = buttons.find((b) => b.closest('[inert]') === null) || buttons[0];
    target.click();
    return true;
  }
  // 旧宿主没有 data 属性：先找「打开侧边栏」，再找「收起侧边栏」。
  // 两个选择器各自保持独立字面量：它们同时是面板 i18n 守卫里登记的内部匹配串
  // （合并成一条新串会被判成"未登记的中文 UI 文案"）。
  const legacy = document.querySelector(
    'button[aria-label*="打开侧边栏"], button[title*="打开侧边栏"], button[aria-label*="Open sidebar"], button[title*="Open sidebar"]',
  ) || document.querySelector(
    'button[aria-label*="收起侧边栏"], button[title*="收起侧边栏"], button[aria-label*="Collapse sidebar"], button[title*="Collapse sidebar"]',
  );
  if (legacy) {
    legacy.click();
    return true;
  }
  // 最后一层兜底：宿主前缀 family 选择器（改造前「左缘右滑」用的就是这一条）。
  // 有些旧宿主只给按钮加 CSS-module class、不带中文/英文 aria-label，少了这层会让
  // 抽屉滑出但会话列表没挂载（侧边栏空白）。family 未解析时 querySelector 会抛错，
  // 必须吞掉——这是兜底路径，不能反过来影响调用方。
  try {
    const familyToggle = document.querySelector(
      `div${familySelector('SIDEBAR', 'collapsed')} button${familySelector('SIDEBAR', 'toggle')}`,
    );
    if (familyToggle) {
      familyToggle.click();
      return true;
    }
  } catch { /* family 未解析：无兜底可点，交由调用方继续（不抛错） */ }
  return false;
}

/**
 * 打开/关闭移动端抽屉，并让宿主抽屉状态跟随。
 * 只在移动端调用（各调用点本身已有 innerWidth <= MOBILE_MAX_WIDTH 守卫）。
 */
const HOST_DRAWER_SYNC_GUARD_MS = 150;
let lastHostSyncAt = 0;
let lastHostSyncOpen = null;

function setMobileDrawerOpen(open) {
  if (typeof document === 'undefined' || !document.body) return;
  const body = document.body;
  if (open) body.classList.add(MOBILE_DRAWER_CLASS);
  else body.classList.remove(MOBILE_DRAWER_CLASS);
  const hostOpen = readHostMobileDrawerOpen();
  if (hostOpen === null) {
    // 旧宿主：保持历史行为——只在打开时点宿主的展开按钮（宿主没有抽屉可收）。
    if (open) clickHostSidebarToggle();
    return;
  }
  if (hostOpen === open) return;
  // 同一次交互里可能被连续调用两次「关闭」（例如抽屉内点新建会话：捕获阶段先关一次，
  // 宿主 startSession 又触发 sessions 订阅再关一次）。若宿主异步提交抽屉状态，
  // 第二次读到的仍是旧值 → 会再点一次 toggle，把刚收起的抽屉又切回打开。
  // 因此对「同一意图、极短时间内的重复请求」只执行一次宿主同步。
  const now = Date.now();
  if (lastHostSyncOpen === open && now - lastHostSyncAt < HOST_DRAWER_SYNC_GUARD_MS) return;
  lastHostSyncAt = now;
  lastHostSyncOpen = open;
  clickHostSidebarToggle();
}

function toggleMobileDrawer() {
  if (typeof document === 'undefined' || !document.body) return;
  setMobileDrawerOpen(!document.body.classList.contains(MOBILE_DRAWER_CLASS));
}

/**
 * 收起移动端右侧 / Workbench 面板，回到对话。
 * 新建会话（顶栏 + 或抽屉入口）与切换会话都走这里：否则面板会留在打开态，
 * 其顶部右侧的关闭控件与自绘顶栏的 (+) 挤在同一片区域，用户点不到退出控件
 * （issue #105 现象 B 的直接触发条件）。
 */
function hideOpenMobilePanels() {
  if (typeof document === 'undefined') return;
  if (document.body) document.body.classList.remove('dsh-workbench-open');
  document.querySelectorAll(workbenchPanelSelector({ openOnly: true }))
    .forEach((p) => p.classList.add('dsh-bridge-panelHidden'));
}

// ---- 自绘顶栏的「抽屉按钮」让位宿主（issue #105 后续，用户截图确认：两个图标叠在一起）----
// 宿主 0.2.x 在 <768px 抽屉模式下，左上角 leadingSeat（top:11px / left:12px）已经渲染了
// 自己的侧边栏 opener；插件自绘顶栏的汉堡在 left:16px —— 两个图标直接重合成一团。
// 规则：宿主自带就**保留 DSH 的**、隐藏插件自绘的那个（用 visibility 保留占位，
// 中间标题与右侧 (+) 的布局不会因此偏移）。
const HEADER_YIELD_ATTR = 'data-dsh-yield-host-drawer';
let headerYieldSyncPending = false;

/** 立即同步一次：按宿主是否自带抽屉触发器，决定自绘汉堡是否让位。 */
function syncMobileHeaderDrawerTrigger() {
  if (typeof document === 'undefined') return;
  const header = document.querySelector('.dsh-mobile-app-header');
  if (!header) return;
  if (shouldYieldMobileDrawerTrigger(detectHostMobileDrawerTrigger())) {
    if (!header.hasAttribute(HEADER_YIELD_ATTR)) header.setAttribute(HEADER_YIELD_ATTR, '');
  } else if (header.hasAttribute(HEADER_YIELD_ATTR)) {
    header.removeAttribute(HEADER_YIELD_ATTR);
  }
}

/**
 * 合并触发同步：宿主 React 可能晚于插件挂载（或窗口从桌面切到移动端才渲染抽屉模式），
 * 单次判断会漏。合并成一次宏任务，避免聊天流式渲染期间每个 DOM 变更都跑一遍查询。
 */
function scheduleMobileHeaderDrawerTriggerSync() {
  if (headerYieldSyncPending || typeof setTimeout !== 'function') return;
  headerYieldSyncPending = true;
  setTimeout(() => {
    headerYieldSyncPending = false;
    syncMobileHeaderDrawerTrigger();
  }, 100);
}

function setupMobileExperience(rpcCall, ctx) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  injectMobileStyles();
  if (shouldYieldMobileHeader()) return;

  // 1. 创建顶部 DeepSeek App 风格导航条 (Header: 左侧双横线，中间当前会话标题，右侧(+))
  let header = document.querySelector('.dsh-mobile-app-header');
  let titleEl = document.querySelector('.dsh-mobile-header-title');
  if (!header) {
    header = document.createElement('header');
    header.className = 'dsh-mobile-app-header';

    // 左侧双横线菜单按钮 (DeepSeek App 原生图标)：联动展开 DSH 原生侧边栏会话列表
    const leftBtn = document.createElement('button');
    leftBtn.className = 'dsh-header-menu-btn';
    leftBtn.title = localeT('menu.open');
    leftBtn.innerHTML = `
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
        <line x1="3" y1="8" x2="21" y2="8"></line>
        <line x1="3" y1="15" x2="14" y2="15"></line>
      </svg>
    `;
    leftBtn.onclick = (e) => {
      e.stopPropagation();
      // 打开/关闭都走统一入口：宿主 0.2.x 自带抽屉，两套状态必须同步（issue #105）。
      toggleMobileDrawer();
    };

    // 中间动态会话标题 (居中展示当前会话名称，点击可快速切回对话流)
    titleEl = document.createElement('div');
    titleEl.className = 'dsh-mobile-header-title';
    titleEl.innerText = localeT('title.fallback');
    titleEl.onclick = () => {
      const openPanels = document.querySelectorAll(workbenchPanelSelector({ openOnly: true }));
      openPanels.forEach((p) => p.classList.add('dsh-bridge-panelHidden'));
    };

    // 右侧 (+) 新建会话按钮 (DeepSeek App 圆形加号风格)
    const rightBtn = document.createElement('button');
    rightBtn.className = 'dsh-header-new-btn';
    rightBtn.title = localeT('menu.newSession');
    rightBtn.innerHTML = `
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="9.5"></circle>
        <line x1="12" y1="8" x2="12" y2="16"></line>
        <line x1="8" y1="12" x2="16" y2="12"></line>
      </svg>
    `;
    rightBtn.onclick = () => {
      // 先收起抽屉与面板再新建会话：否则面板/抽屉的关闭控件会和顶栏 (+) 一起留在
      // 顶部右侧，用户点不到退出入口（issue #105 现象 B）。
      setMobileDrawerOpen(false);
      hideOpenMobilePanels();
      // 宿主新建会话按钮文案随语言切换：中文「新建会话」/ 英文 "New session"（两者都要匹配，否则英文界面下 (+) 失效）
      const dshNewBtn = document.querySelector('button[aria-label="新建会话"], button[aria-label="New session"]');
      if (dshNewBtn) dshNewBtn.click();
    };

    header.appendChild(leftBtn);
    header.appendChild(titleEl);
    header.appendChild(rightBtn);
    document.body.appendChild(header);

    // 宿主 0.2.x 自带抽屉触发器时，插件汉堡立即让位（并用延迟再判一次：
    // 宿主 React 可能晚于插件挂载，首帧判不出 [data-sidebar-drawer]）。
    syncMobileHeaderDrawerTrigger();
    scheduleMobileHeaderDrawerTriggerSync();
  }

  // 绑定会话标题实时同步 (切换会话或收到首条回复自动更新)
  //
  // 标题来源优先取宿主「会话层级」面包屑（PC 顶栏同源）：宿主自己维护当前会话标题，
  // 随会话切换实时更新，0.1.7 的 sessions.list 快照没有 current 字段（旧方案取不到 → 
  // 顶栏永远显示「新会话」）。crumbs 的 nav 带稳定 aria-label（中英双语），最后一级
  // crumb 就是当前会话标题；空会话时无 crumbs，回退「新会话」。
  const MOBILE_TITLE_FALLBACK_TEXT = () => localeT('title.fallback');
  // 取宿主会话层级面包屑的「当前会话标题」。稳定锚点是 nav 的 aria-label（中英双语）；
  // 标题是最后一个 crumbSeg 里的「crumb（当前段）」，不是 nav 里任意最后一个 span——
  // 子 agent 会话会把末级 crumb 换成 dropdown（内含计数 span），取最后一个 span 会拿到
  // 计数文本。crumb 本身是 span/button 且带 crumbCurrent 类；取不到则回退空串。
  const readHostSessionTitle = () => {
    if (typeof document === 'undefined') return '';
    const nav = document.querySelector('nav[aria-label="Session hierarchy"], nav[aria-label="会话层级"]');
    if (!nav) return '';
    const segs = [...nav.querySelectorAll('[class*="crumbSeg"]')];
    const lastSeg = segs[segs.length - 1];
    const lastCrumb = lastSeg
      ? lastSeg.querySelector('[class*="crumbCurrent"]') || lastSeg.querySelector('span, button')
      : null;
    if (!lastCrumb) return '';
    const text = ((lastCrumb.getAttribute?.('aria-label') || lastCrumb.textContent) || '').trim();
    // 非标题节点（如子 agent 计数 "2 items"/"2 项"）不应被当作标题
    if (!text || /^\d+\s+(item|items|项|个)/i.test(text)) return '';
    return text;
  };
  const setTitleText = (next) => {
    if (titleEl.textContent === next) return; // 写前比对：避免每帧重写触发 observer 自循环
    titleEl.innerText = next;
  };
  const syncMobileTitle = () => {
    if (!titleEl) titleEl = document.querySelector('.dsh-mobile-header-title');
    if (!titleEl) return;
    // 1) 宿主当前会话标题（最准确，随切换实时更新）
    const hostTitle = readHostSessionTitle();
    if (hostTitle) {
      setTitleText(hostTitle);
      return;
    }
    // 2) 兜底：从 sessions.list 快照尝试（旧宿主可能有 current；新宿主空会话时回退）
    const snap = ctx?.sessions?.list?.getSnapshot?.();
    if (!snap) return;
    const cur = snap.current ? snap.byId?.[snap.current] : null;
    if (!cur || cur.blank) {
      setTitleText(MOBILE_TITLE_FALLBACK_TEXT());
    } else {
      setTitleText(cur.displayTitle || cur.title || MOBILE_TITLE_FALLBACK_TEXT());
    }
  };

  syncMobileTitle();
  if (typeof ctx?.sessions?.list?.subscribe === 'function') {
    ctx.sessions.list.subscribe(syncMobileTitle);
  }
  // 宿主会话层级面包屑是 React 渲染，切换会话/标题变化未必走 ctx.sessions.list 通知；
  // 补一个 MutationObserver 守护顶栏标题始终与宿主当前会话一致。
  if (typeof MutationObserver !== 'undefined') {
    let mobileTitleRaf = 0;
    const mobileTitleObserver = new MutationObserver(() => {
      if (mobileTitleRaf) return;
      mobileTitleRaf = requestAnimationFrame(() => {
        mobileTitleRaf = 0;
        syncMobileTitle();
      });
    });
    mobileTitleObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  if (typeof ctx?.sessions?.active?.subscribe === 'function') {
    ctx.sessions.active.subscribe(() => {
      // 切换会话后收起抽屉：必须连宿主抽屉一起收（只删插件 class 会留下宿主遮罩，
      // 吃掉下一次点击，见 setMobileDrawerOpen 注释）。
      if (document.body.classList.contains(MOBILE_DRAWER_CLASS)) {
        setMobileDrawerOpen(false);
      }
      // 仅在移动端切换会话时自动收起右侧面板回到对话（PC端绝不干扰）
      if (typeof window !== 'undefined' && window.innerWidth <= MOBILE_MAX_WIDTH) {
        hideOpenMobilePanels();
      }
    });
  }

  // 1.1 移动端右侧边栏 / Workbench 面板管理：仅在移动端（<= 767px）挂载“返回对话”收起按钮，PC端保持纯净
  const ensurePanelCloseButton = () => {
    if (typeof window === 'undefined') return;
    if (window.innerWidth > MOBILE_MAX_WIDTH) {
      document.querySelectorAll('.dsh-mobile-panel-close-btn').forEach(btn => btn.remove());
      return;
    }
    const panels = document.querySelectorAll(workbenchPanelSelector({ openOnly: true }));
    panels.forEach((p) => {
      const bar = p.querySelector(`div[class*="tabBar"], div${familySelector('WB', 'tabBar')}`);
      if (bar && !bar.querySelector('.dsh-mobile-panel-close-btn')) {
        const btn = document.createElement('button');
        btn.className = 'dsh-mobile-panel-close-btn';
        btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg><span>${localeT('panel.backToChat')}</span>`;
        btn.onclick = (e) => {
          e.stopPropagation();
          document.body.classList.remove('dsh-workbench-open');
          p.classList.add('dsh-bridge-panelHidden');
          const collapseBtn = document.querySelector('button[class*="toggleButton"][aria-label*="收起"], button[class*="toggleButton"][aria-label*="Collapse"]');
          if (collapseBtn) collapseBtn.click();
        };
        bar.appendChild(btn);
      }
    });
  };

  // 1.1.1 移动端宿主浮层统一退出通道。宿主这两处浮层都是**桌面语义的 popover**：自身不含
  // 任何关闭控件，只靠"点面板外空白 / 鼠标移出 / Esc"收起。手机上没有 hover，而"点外面"
  // 这条唯一退路未必够得着 —— 智能体团队浮层高度上限 680px 已接近整屏（实测 360×803 时
  // 只剩上 92 / 下 32 / 左右各 16px 空白）；子智能体下拉虽由宿主自留 140px，但在矮屏 +
  // 多子智能体时（实测 360×560 + 12 个子智能体 = 328×420，下方只剩 49px）同样会被浏览器
  // 地址栏/底部导航条吃掉。故这里按**稳定 DOM 钩子**统一注入一个常驻的「✕ 收起」按钮。
  //
  // 关闭动作走宿主**自己的**收起路径（都注册在 document 上，与本插件的 DOM 注入解耦）：
  //   ① 在 body 上派发一次冒泡 pointerdown —— 与"手指点了浮层外的空白"完全等价
  //      （团队浮层的 useDismissOnOutsidePointer、子智能体下拉的 closeOutside 都只看
  //       target 是否落在浮层/触发器内，且都没有 isTrusted 校验）；
  //   ② 兜底再派发一次 Esc（团队浮层注册的是 document 级 keydown，这条对它有效；
  //      子智能体下拉的 Esc 是 React onKeyDown，document 上的合成事件到不了它，但①已足够）。
  // 刻意不触碰 React 内部状态：宿主换实现时这里最多失效（由浏览器验收兜住），不会把
  // 浮层状态改坏。
  //
  // 选择器都取宿主**非哈希**的结构/属性特征，宿主重算 CSS-module 哈希不受影响：
  //   · 团队浮层：[data-team-panel]（宿主自带属性）
  //   · 子智能体下拉：body 直挂的 portal 菜单 + 其直接子级 role=tree（宿主没有属性钩子）。
  //     实测该选择器同时只命中它一个；侧边栏那棵 role=tree 的会话树在 sidebar 内，不误伤。
  const MOBILE_POPOVERS = [
    {
      key: 'team',
      selector: '[data-team-panel]',
      hostClass: 'dsh-bridge-team-panel',
    },
    {
      key: 'subagent',
      selector: 'body > div[class*="_menu"]:has(> div[role="tree"])',
      hostClass: 'dsh-bridge-subagent-menu',
    },
  ];
  const POPOVER_CLOSE_CLASS = 'dsh-mobile-popover-close-btn';
  const POPOVER_KEY_ATTR = 'data-dshbr-popover';

  // ⚠️ 死循环红线：Chromium 里 classList.add()/remove() **即使 class 属性值不变**（token 已
  // 存在 / 本来就没有）也会写出 class 属性并产生一条 attributes 变更记录（本次实测
  // add 已有 token → 1 条记录；remove 不存在的 token → 也是 1 条）。而本函数就跑在监听
  // class 的 MutationObserver 回调里，无条件 add/remove 会变成"回调→变更→回调"的微任务
  // 死循环，直接把渲染进程卡死（实测：打开浮层后页面 15s 无任何响应、CDP 调用全部超时）。
  // 故所有 class 开关都必须先判存在再动。
  const setPopoverHostClass = (el, cls, on) => {
    if (on === el.classList.contains(cls)) return;
    if (on) el.classList.add(cls);
    else el.classList.remove(cls);
  };

  /** 按宿主的"点外面"语义收起当前浮层（target 必须是浮层外的节点，故派发在 body 上）。 */
  const closeMobilePopover = (node) => {
    if (node === undefined || !node.isConnected) return;
    const PointerCtor = typeof window.PointerEvent === 'function' ? window.PointerEvent : window.MouseEvent;
    document.body.dispatchEvent(new PointerCtor('pointerdown', { bubbles: true, cancelable: true }));
    // React 的状态更新是异步的：同步读到"浮层还在"属正常，故下一帧再判定是否要兜底。
    const fallbackToEscape = () => {
      if (node.isConnected) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fallbackToEscape);
    else setTimeout(fallbackToEscape, 0);
  };

  /** 查一处浮层；选择器不被老引擎支持（如 :has() 需要 Chromium 105+）时返回空集。
   *  绝不能把异常抛出去：本函数与其它浮层的补齐在同一个观察器回调里，一次 SyntaxError
   *  会把"同一批里的其它浮层"一起带崩（团队浮层也会跟着没按钮）。
   *  但也不能静默吞掉：不支持 = 该处浮层永远没有退出按钮，必须留一条可观测的告警
   *  （同一选择器只告警一次，避免观察器高频回调刷屏）。 */
  const popoverSelectorWarned = new Set();
  const popoverNodes = (selector) => {
    try {
      return document.querySelectorAll(selector);
    } catch (reason) {
      if (!popoverSelectorWarned.has(selector)) {
        popoverSelectorWarned.add(selector);
        try {
          console.warn(`[dsh-bridge] 浮层选择器不被当前浏览器支持，该处浮层不会注入收起按钮：${selector}`, reason);
        } catch { /* 控制台不可用时不影响主流程 */ }
      }
      return [];
    }
  };

  const ensureMobilePopoverCloseButtons = () => {
    if (typeof window === 'undefined') return;
    const mobile = window.innerWidth <= MOBILE_MAX_WIDTH;
    if (!mobile) {
      // 桌面端保持宿主原样：撤掉按钮与让位类（含宿主换钩子后可能残留的按钮）
      document.querySelectorAll(`.${POPOVER_CLOSE_CLASS}`).forEach(btn => btn.remove());
      MOBILE_POPOVERS.forEach((popover) => {
        popoverNodes(popover.selector)
          .forEach(node => setPopoverHostClass(node, popover.hostClass, false));
      });
      return;
    }
    MOBILE_POPOVERS.forEach((popover) => {
      popoverNodes(popover.selector).forEach((node) => {
        setPopoverHostClass(node, popover.hostClass, true);
        const collapseLabel = localeT('popover.collapse');
        const existing = node.querySelector(`.${POPOVER_CLOSE_CLASS}`);
        if (existing !== null) {
          // 已注入过：语言切换后文案要跟上（按钮是本插件注入的，宿主重渲染不会更新它）。
          // 写前比对，避免每轮观察器回调都产生一次 DOM 变更。
          const text = existing.querySelector('span');
          if (text !== null && text.textContent !== collapseLabel) text.textContent = collapseLabel;
          if (existing.getAttribute('aria-label') !== collapseLabel) existing.setAttribute('aria-label', collapseLabel);
          return;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = POPOVER_CLOSE_CLASS;
        btn.setAttribute(POPOVER_KEY_ATTR, popover.key);
        btn.setAttribute('aria-label', collapseLabel);
        // 图标是固定字符串；可见文案走 textContent —— 即使将来词典来源变化，也不会把
        // 文案拼进 innerHTML 变成注入点。
        btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
        const label = document.createElement('span');
        label.textContent = collapseLabel;
        btn.appendChild(label);
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          closeMobilePopover(node);
        });
        // 追加到末尾而不是前置：浮层是 position:fixed 的定位祖先，按钮绝对定位到右上角，
        // 追加可以避免干扰 React 在同一个容器里插入自己的子节点（团队浮层只认自己的
        // div.body，子智能体下拉只认自己的 div.menuBody）。
        node.appendChild(btn);
      });
    });
  };

  // 三处浮层补齐挂在同一个观察器/尺寸回调上：浮层出现、被重建、宽窄屏切换都能收敛
  //（各 ensure 都是幂等的，自己造成的 DOM 变更不会再产生新的变更）。
  const syncMobilePanelAffordances = () => {
    ensurePanelCloseButton();
    ensureMobilePopoverCloseButtons();
  };

  const panelObserver = new MutationObserver(syncMobilePanelAffordances);
  panelObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  // 语言切换：宿主把 active 语言同步到 <html lang>（LocaleFace.syncDocumentLanguage），
  // 而 documentElement 不在 body 子树里。单独挂一个只盯 lang 的观察，让已注入按钮的文案
  // 在语言切换时**事件驱动**地跟上，而不是碰运气等下一次 class 变更（独立验收实测：
  // 只改 lang 且无其它被观察变更时，文案会滞后）。
  panelObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  window.addEventListener('resize', syncMobilePanelAffordances);

  // 移动端点击面板/工作区触发按钮时，自动激活 dsh-workbench-open
  // （宿主文案随语言切换：中文「面板/工作区」/ 英文 "Panel/workspace" —— 注意英文实际是
  // 小写 "Add workspace"、"Choose workspace" 与大写 "Workspace actions for …"，两者都要覆盖；
  // CSS 属性子串匹配区分大小写，不能只写一种）
  document.addEventListener('click', (e) => {
    if (typeof window === 'undefined' || window.innerWidth > MOBILE_MAX_WIDTH) return;
    const trigger = e.target.closest('button[aria-label*="面板"], button[aria-label*="工作区"], button[aria-label*="workspace"], button[aria-label*="Workspace"], div[class*="toggleCluster"] button, button[class*="subagent"], div[class*="headerActions"] button, div[class*="titleRow"] button');
    if (trigger && !trigger.classList.contains('dsh-mobile-panel-close-btn') && !trigger.classList.contains('dsh-header-menu-btn') && !trigger.classList.contains('dsh-header-new-btn')) {
      document.body.classList.add('dsh-workbench-open');
    }
  }, true);

  // 移动端点击 DSH 自带的收起侧边栏图标时，自动收起抽屉
  // （文案随宿主界面语言切换：中文「收起侧边栏」/ 英文 "Collapse sidebar"，两者都要匹配）
  //
  // 这里**只删插件自己的 class，不能走 setMobileDrawerOpen(false)**：本监听器是
  // document 上的捕获阶段，宿主自己的 onClick 还没执行、它的抽屉状态还没更新；
  // 此刻再点一次宿主 toggle 会把宿主刚收起的抽屉又切回打开（双 toggle）。
  document.addEventListener('click', (e) => {
    if (typeof window === 'undefined' || window.innerWidth > MOBILE_MAX_WIDTH) return;
    const toggle = e.target.closest('button[aria-label*="收起侧边栏"], button[title*="收起侧边栏"], button[aria-label*="Collapse sidebar"], button[title*="Collapse sidebar"]');
    if (toggle) {
      document.body.classList.remove(MOBILE_DRAWER_CLASS);
    }
  }, true);

  // 2. 创建背景遮罩（用于抽屉侧边栏）
  let backdrop = document.querySelector('.dsh-mobile-backdrop');
  if (!backdrop) {
    backdrop = document.createElement('div');
    backdrop.className = 'dsh-mobile-backdrop';
    backdrop.addEventListener('click', () => {
      setMobileDrawerOpen(false);
    });
    document.body.appendChild(backdrop);
  }

  // 2.1 反向同步：宿主自己打开/关闭抽屉时（Esc、宿主自身入口、转屏），把插件状态拉齐。
  // 只同步 class、**不再回点宿主 toggle**：这里的输入就是宿主状态本身，再点一次会把
  // 它切反。两个方向都收敛后，才不会出现「宿主抽屉开着、插件遮罩已消失」的中间态
  // ——那正是 issue #105 里下一次点击被宿主遮罩吃掉的原因。
  if (typeof MutationObserver !== 'undefined') {
    const syncDrawerClassFromHost = () => {
      const hostOpen = readHostMobileDrawerOpen();
      if (hostOpen === null) return;
      const pluginOpen = document.body.classList.contains(MOBILE_DRAWER_CLASS);
      if (hostOpen === pluginOpen) return;
      if (hostOpen) document.body.classList.add(MOBILE_DRAWER_CLASS);
      else document.body.classList.remove(MOBILE_DRAWER_CLASS);
    };
    const hostDrawerObserver = new MutationObserver(() => {
      syncDrawerClassFromHost();
      // 宿主抽屉模式（leadingSeat opener）出现/消失时，自绘汉堡同步让位或恢复。
      // 合并到宏任务里：聊天流式渲染期间 childList 变更很密，不能每次都对全文档查询。
      scheduleMobileHeaderDrawerTriggerSync();
    });
    try {
      hostDrawerObserver.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-sidebar-drawer', 'data-sidebar-collapsed'],
      });
    } catch { /* 老引擎不支持 attributeFilter 时忽略：正向同步（setMobileDrawerOpen）仍生效 */ }
  }

  // 3. 点击遮罩收起抽屉，或点击抽屉内的会话项自动收起抽屉
  let lastLongPressTime = 0;

  document.addEventListener('click', (e) => {
    if (!document.body.classList.contains(MOBILE_DRAWER_CLASS)) return;

    // 如果刚发生过长按（<= 600ms），拦截所有触发的后续 click
    if (Date.now() - lastLongPressTime < 600) {
      e.stopPropagation();
      e.preventDefault();
      return;
    }

    // 如果点击的是弹出层、菜单、下拉框、模态对话框内部，绝不收起抽屉
    if (e.target.closest('div[class*="portal"], div[class*="_portal"], div[role="menu"], div[role="dialog"], div[class*="popup"], div[class*="dropdown"], div[class*="overlay"]')) {
      return;
    }

    const sidebar = document.querySelector('div[class*="_sidebarCol"]');
    if (sidebar && sidebar.contains(e.target)) {
      // 如果点击的是搜索框、输入框、选择器等
      if (e.target.closest('input, select, textarea, div[class*="searchInput"]')) {
        return;
      }

      // 如果点击的是操作按钮、图标按钮（如三点菜单、添加工作区、视图选项、设置）
      const btn = e.target.closest('button, [role="button"]');
      if (btn) {
        const label = btn.getAttribute('aria-label') || btn.innerText || '';
        // 视图选项、添加工作区、操作菜单、设置、折叠切换等保留在抽屉内操作
        if (
          label.includes('操作') ||
          label.includes('视图') ||
          label.includes('添加') ||
          label.includes('搜索') ||
          label.includes('设置') ||
          btn.matches('button[class*="toggle"], button[class*="trigger"], button[class*="iconButton"], button[class*="searchButton"]')
        ) {
          return;
        }

        // 如果点击的是新建会话按钮，开始新会话并收起抽屉。
        // 必须连宿主抽屉一起收（只删插件 class 会留下宿主遮罩挡住下一次点击），
        // 并把右侧面板一并收起——否则面板的关闭控件会和顶栏 (+) 挤在顶部右侧
        // （issue #105 现象 B：从抽屉入口新建会话后退不回会话界面）。
        if (label.includes('新会话') || btn.matches('button[class*="newSession"]')) {
          setMobileDrawerOpen(false);
          hideOpenMobilePanels();
          return;
        }
      }

      // 点击会话项后平滑收起抽屉。
      // 注意：不能匹配 div[role="treeitem"] —— DSH 的 workspace 分组行（projectRow）
      // 同样带 role="treeitem"，会误伤"点击分组名展开/收起"的手势（issue #31）。
      // 会话行已被 div[class*="sessionRow"] 覆盖；搜索结果行是 <button>，不匹配 div。
      const sessionRow = e.target.closest('a, div[class*="sessionRow"]');
      if (sessionRow) {
        setTimeout(() => {
          if (document.body.classList.contains(MOBILE_DRAWER_CLASS)) {
            // 宿主若已在切会话时自己收起抽屉，readHostMobileDrawerOpen() 会返回 false，
            // 这里不会再点一次宿主 toggle（避免把抽屉又切回打开）。
            setMobileDrawerOpen(false);
          }
        }, 80);
      }
    }
    // 点遮罩关闭抽屉由遮罩自己的 click 监听器负责（见上面 backdrop 的绑定）。
    // 这里刻意不再补一条 else-if：捕获阶段先点一次宿主 toggle、目标阶段又点一次，
    // 在宿主状态异步提交的时机下会变成双 toggle（收起后又被切回打开）。
  }, true);

  // 4. 移动端抽屉长按（Long Press >= 380ms）呼出操作菜单，以及左右滑动手势
  let longPressTimer = null;
  let touchStartX = 0;
  let touchStartY = 0;

  window.addEventListener('touchstart', (e) => {
    if (e.touches && e.touches.length > 0) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }

    if (!document.body.classList.contains(MOBILE_DRAWER_CLASS)) return;

    const sidebar = document.querySelector('div[class*="_sidebarCol"]');
    if (!sidebar || !sidebar.contains(e.target)) return;

    // 长按会话项呼出操作菜单。同样不能匹配 div[role="treeitem"]（分组行同标签，issue #31）。
    const sessionRow = e.target.closest('div[class*="sessionRow"]');
    if (!sessionRow) return;

    longPressTimer = setTimeout(() => {
      lastLongPressTime = Date.now();
      try {
        if (navigator.vibrate) navigator.vibrate(40);
      } catch (_) {}

      // 寻找该会话项内的三点操作按钮并触发点击（宿主文案：中文「操作」/ 英文 "Session actions"）
      const actionBtn = sessionRow.querySelector('button[aria-label*="操作"], button[aria-label*="Session actions"], button[class*="iconButton"], button');
      if (actionBtn) {
        actionBtn.click();
      }
    }, 380);
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (longPressTimer && e.touches && e.touches.length > 0) {
      const moveX = Math.abs(e.touches[0].clientX - touchStartX);
      const moveY = Math.abs(e.touches[0].clientY - touchStartY);
      if (moveX > 10 || moveY > 10) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    }
  }, { passive: true });

  window.addEventListener('touchend', (e) => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }

    if (!e.changedTouches || e.changedTouches.length === 0) return;
    const deltaX = e.changedTouches[0].clientX - touchStartX;
    const deltaY = e.changedTouches[0].clientY - touchStartY;

    if (Math.abs(deltaX) > 60 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
      if (deltaX > 0 && touchStartX <= 35) {
        // 左缘右滑打开：插件状态与宿主抽屉一起打开（与顶栏汉堡同一入口）。
        setMobileDrawerOpen(true);
      } else if (deltaX < 0 && document.body.classList.contains(MOBILE_DRAWER_CLASS)) {
        setMobileDrawerOpen(false);
      }
    }
  }, { passive: true });

  // 5. 拦截原生的「添加工作区 / 打开文件夹」操作，在远程与移动端无缝弹出网页版目录选择器（本机电脑保持原生对话框）
  document.addEventListener('click', (e) => {
    if (isLocalEnvironment()) return; // 本机电脑环境不拦截，使用系统原生文件夹对话框
    const btn = e.target.closest('button, [role="button"], a');
    if (!btn) return;
    if (btn.closest('#dsh-remote-workspace-modal')) return;

    const label = (
      btn.getAttribute('aria-label') ||
      btn.innerText ||
      btn.title ||
      ''
    ).trim();

    const isAddWorkspace = (
      label === '添加工作区' ||
      label === '新建工作区' ||
      label === '打开工作区' ||
      label === '打开文件夹' ||
      label === 'Add Workspace' ||
      label === 'Open Folder' ||
      label.includes('添加工作区') ||
      label.includes('打开工作区') ||
      label.includes('打开文件夹') ||
      btn.matches('button[aria-label*="工作区"][aria-label*="添加"], button[aria-label*="工作区"][aria-label*="打开"], button[aria-label*="Workspace"][aria-label*="add"], button[aria-label*="Workspace"][aria-label*="open"], button[aria-label*="Add workspace"], button[aria-label*="Open workspace"]')
    );

    if (isAddWorkspace) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      if (typeof window.__dshOpenRemoteWorkspaceModal === 'function') {
        window.__dshOpenRemoteWorkspaceModal();
      }
    }
  }, true);
}

// 辅助函数：HTML 转义
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---- 全局网页端远程工作区目录选择弹窗 (树形层级浏览 + 面包屑导航 + 一键添加与切换) ----

function showRemoteWorkspaceDialog(rpcCall, onWorkspaceAdded, clientCtx, onPicked, onCancel) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const existing = document.getElementById('dsh-remote-workspace-modal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'dsh-remote-workspace-modal';
  overlay.style.cssText = `
    position: fixed;
    inset: 0;
    z-index: 100000;
    background: rgba(0, 0, 0, 0.65);
    backdrop-filter: blur(5px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    box-sizing: border-box;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: var(--dsw-alias-label-primary, #111827);
  `;

  const modal = document.createElement('div');
  modal.className = 'dsh-ws-dialog-card';

  let currentPath = '';
  let parentPath = null;
  let breadcrumbs = [];
  let entries = [];
  let roots = [];
  let drives = [];
  let workspaces = [];
  let filterQuery = '';
  let showManualInput = false;
  let isLoading = false;
  let isSubmitting = false;
  let statusMessage = null;
  let isErrorMessage = false;
  let needUnlock = false;          // 需要管理密码解锁（远程场景）
  let unlockable = true;           // 当前策略是否允许远程解锁（local_only 为 false）
  let unlockInput = '';
  let unlockErr = null;
  let unlocking = false;

  function closeModal() {
    document.removeEventListener('keydown', handleKeydown);
    overlay.style.opacity = '0';
    overlay.style.transition = 'opacity 0.15s ease';
    setTimeout(() => overlay.remove(), 150);
    if (typeof onCancel === 'function') {
      try {
        onCancel();
      } catch (e) {}
    }
  }

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal();
  });

  const handleKeydown = (e) => {
    if (e.key === 'Escape') {
      closeModal();
    }
  };
  document.addEventListener('keydown', handleKeydown);

  function render() {
    const filteredEntries = (entries || []).filter(e => {
      if (!filterQuery.trim()) return true;
      return e.name.toLowerCase().includes(filterQuery.trim().toLowerCase());
    });

    modal.innerHTML = `
      <!-- mobile drag handle -->
      <div class="dsh-ws-drag-handle" style="width: 36px; height: 4px; background: var(--dsw-alias-border-l2, #d1d5db); border-radius: 2px; margin: 8px auto 0 auto; display: none;"></div>

      <!-- modal header -->
      <div style="padding: 12px 16px; border-bottom: 1px solid var(--dsw-alias-border-l2, #e5e7eb); display: flex; align-items: center; justify-content: space-between; flex-shrink: 0; background: var(--dsw-alias-bg-layer-2, #f9fafb);">
        <div style="display: flex; align-items: center; gap: 8px; overflow: hidden;">
          <span style="font-size: 20px; flex-shrink: 0;">🗂️</span>
          <div style="overflow: hidden;">
            <div style="font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary, #111827); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${localeT('选择电脑工作区')}</div>
            <div style="font-size: 11px; color: var(--dsw-alias-label-tertiary, #6b7280); margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${localeT('点击进入文件夹，或点击「+ 选为工作区」直接添加并切换')}</div>
          </div>
        </div>
        <button id="dsh-ws-close-btn" style="border: none; background: none; font-size: 18px; cursor: pointer; color: var(--dsw-alias-label-tertiary, #9ca3af); padding: 4px 8px; border-radius: 6px; line-height: 1; flex-shrink: 0;">✕</button>
      </div>

      <!-- admin unlock block (remote access needs the admin password; hidden under local_only) -->
      ${needUnlock && unlockable ? `
        <div style="padding: 14px 16px; background: var(--dsw-alias-state-warn-bg, #fffbeb); border-bottom: 1px solid var(--dsw-alias-state-warn-border, #fde68a); flex-shrink: 0;">
          <div style="font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary, #0f1115); margin-bottom: 6px;">${localeT('🔒 此操作需要管理员权限')}</div>
          <div style="font-size: 11px; color: var(--dsw-alias-label-secondary, #6b7280); margin-bottom: 8px; line-height: 1.5;">${localeT('远程访问时浏览/添加工作区需输入后台管理密码解锁（与访问密码不同）。')}</div>
          <form id="dsh-ws-unlock-form" style="display: flex; gap: 8px;">
            <input id="dsh-ws-unlock-input" type="password" placeholder="${localeT('请输入后台管理密码')}" value="${escapeHtml(unlockInput)}"
              style="flex: 1; font: inherit; font-size: 13px; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, #d1d5db); background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, currentColor); outline: none; box-sizing: border-box;" />
            <button type="submit" style="border: none; background: var(--dsw-static-blue-600, #4f6ef7); color: #fff; border-radius: 8px; padding: 0 14px; font-size: 12px; font-weight: 600; cursor: pointer; flex-shrink: 0;" ${unlocking ? 'disabled' : ''}>${unlocking ? localeT('解锁中…') : localeT('解锁')}</button>
          </form>
          ${unlockErr ? `<div style="font-size: 11px; color: var(--dsw-alias-label-primary, #0f1115); margin-top: 6px;">${escapeHtml(unlockErr)}</div>` : ''}
        </div>
      ` : ''}

      <div style="padding: 12px 16px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 10px;">
        <!-- status banner -->
        ${statusMessage ? `
          <div style="padding: 8px 12px; border-radius: 8px; font-size: 12px; line-height: 1.5; font-weight: 500; display: flex; align-items: center; gap: 8px; ${isErrorMessage ? 'background: var(--dsw-alias-state-error-bg, #fef2f2); border: 1px solid var(--dsw-alias-state-error-border, #fecaca); color: var(--dsw-alias-label-primary, #0f1115);' : 'background: var(--dsw-alias-state-success-bg, #ecfdf5); border: 1px solid var(--dsw-alias-state-success-border, #a7f3d0); color: var(--dsw-alias-label-primary, #0f1115);'}">
            <span>${isErrorMessage ? '⚠️' : '🎉'}</span>
            <span>${escapeHtml(statusMessage)}</span>
          </div>
        ` : ''}

        <!-- quick access + drives strip -->
        <div class="dsh-ws-chips-scroll">
          ${(drives || []).map(d => {
            const isActive = currentPath.startsWith(d.path) || currentPath === d.path;
            return `
              <button class="dsh-ws-quick-btn" data-path="${escapeHtml(d.path)}" style="border: 1px solid ${isActive ? 'var(--dsw-static-blue-600, #4f6ef7)' : 'var(--dsw-alias-border-l2, #d1d5db)'}; background: ${isActive ? 'var(--dsw-static-blue-600, #4f6ef7)' : 'var(--dsw-alias-bg-layer-2, #f9fafb)'}; color: ${isActive ? '#fff' : 'var(--dsw-alias-label-primary, #111827)'}; border-radius: 14px; padding: 4px 10px; font-size: 11px; cursor: pointer; font-weight: 500; flex-shrink: 0; transition: all 0.1s;">
                💾 ${escapeHtml(localeT(d.name))}
              </button>
            `;
          }).join('')}
          <span style="color: var(--dsw-alias-border-l2, #d1d5db); margin: 0 1px; flex-shrink: 0;">|</span>
          ${(roots || []).map(r => {
            const isActive = currentPath === r.path;
            return `
              <button class="dsh-ws-quick-btn" data-path="${escapeHtml(r.path)}" style="border: 1px solid ${isActive ? 'var(--dsw-alias-brand-primary, #4f6ef7)' : 'var(--dsw-alias-border-l2, #d1d5db)'}; background: ${isActive ? 'var(--dsw-alias-state-info-bg, #eff6ff)' : 'var(--dsw-alias-bg-layer-2, #f9fafb)'}; color: ${isActive ? 'var(--dsw-alias-brand-primary, #4f6ef7)' : 'var(--dsw-alias-label-secondary, #374151)'}; border-radius: 14px; padding: 4px 10px; font-size: 11px; cursor: pointer; font-weight: 500; flex-shrink: 0;">
                ${escapeHtml(localeT(r.name))}
              </button>
            `;
          }).join('')}
        </div>

        <!-- breadcrumbs -->
        <div style="background: var(--dsw-alias-bg-layer-3, #f3f4f6); border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 10px; padding: 6px 10px; display: flex; align-items: center; justify-content: space-between; gap: 6px;">
          <div class="dsh-ws-chips-scroll" style="flex: 1;">
            <span style="font-size: 12px; margin-right: 2px; flex-shrink: 0;">📂</span>
            ${(breadcrumbs || []).map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return `
                <button class="dsh-ws-crumb-btn" data-path="${escapeHtml(crumb.path)}" style="border: none; background: ${isLast ? 'var(--dsw-alias-bg-layer-1, #fff)' : 'transparent'}; color: ${isLast ? 'var(--dsw-alias-brand-primary, #4f6ef7)' : 'var(--dsw-alias-label-secondary, #4b5563)'}; font-family: ui-monospace, Menlo, monospace; font-size: 11px; font-weight: ${isLast ? '700' : '500'}; padding: 3px 6px; border-radius: 4px; cursor: pointer; text-decoration: ${isLast ? 'none' : 'underline'}; text-underline-offset: 2px; flex-shrink: 0; box-shadow: ${isLast ? '0 1px 2px rgba(0,0,0,0.06)' : 'none'};">
                  ${escapeHtml(crumb.name)}
                </button>
                ${!isLast ? `<span style="color: var(--dsw-alias-label-tertiary, #9ca3af); font-size: 11px; font-weight: 600; flex-shrink: 0;">/</span>` : ''}
              `;
            }).join('')}
          </div>

          <div style="display: flex; align-items: center; gap: 4px; flex-shrink: 0;">
            ${parentPath ? `
              <button id="dsh-ws-up-btn" data-path="${escapeHtml(parentPath)}" title="${localeT('返回上一级')}" style="border: 1px solid var(--dsw-alias-border-l2, #d1d5db); background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #111827); padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 2px;">
                ${localeT('⬆️ 上级')}
              </button>
            ` : ''}
            <button id="dsh-ws-refresh-btn" title="${localeT('刷新目录')}" style="border: 1px solid var(--dsw-alias-border-l2, #d1d5db); background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #111827); padding: 3px 6px; border-radius: 6px; font-size: 11px; cursor: pointer;">
              🔄
            </button>
          </div>
        </div>

        <!-- current directory action card -->
        <div style="background: var(--dsw-alias-state-info-bg, #eff6ff); border: 1px solid var(--dsw-alias-state-info-border, #bfdbfe); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px;">
            <span style="font-size: 11px; font-weight: 600; color: var(--dsw-alias-brand-primary, #2563eb); flex-shrink: 0;">${localeT('当前目录:')}</span>
            <span style="font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: var(--dsw-alias-label-primary, var(--dsw-alias-brand-primary, #1e3a8a)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; text-align: right; font-weight: 600;">${escapeHtml(currentPath)}</span>
          </div>
          <button id="dsh-ws-add-current-btn" style="border: none; background: var(--dsw-static-blue-600, #2563eb); color: #fff; height: 36px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; box-shadow: 0 2px 4px rgba(37,99,235,0.25); transition: opacity 0.1s;" ${isSubmitting ? 'disabled' : ''}>
            ${isSubmitting ? localeT('正在添加并切换…') : localeT('👉 设为当前工作区并进入')}
          </button>
        </div>

        <!-- subfolder list + filter -->
        <div style="border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; background: var(--dsw-alias-bg-layer-1, #fff);">
          <!-- live filter box -->
          <div style="padding: 7px 10px; background: var(--dsw-alias-bg-layer-2, #f9fafb); border-bottom: 1px solid var(--dsw-alias-border-l2, #e5e7eb); display: flex; align-items: center; justify-content: space-between; gap: 6px;">
            <div style="display: flex; align-items: center; gap: 6px; flex: 1;">
              <span style="font-size: 11px; color: var(--dsw-alias-label-tertiary, #9ca3af);">🔍</span>
              <input id="dsh-ws-filter-input" type="text" value="${escapeHtml(filterQuery)}" placeholder="${localeT('过滤子文件夹…')}" style="border: none; background: transparent; font-size: 12px; width: 100%; color: var(--dsw-alias-label-primary, #111827); outline: none;" />
            </div>
            <span style="font-size: 10px; color: var(--dsw-alias-label-tertiary, #6b7280); flex-shrink: 0;">
              ${localeT('${count} 个文件夹', { count: filteredEntries.length })}
            </span>
          </div>

          <!-- subfolder list (comfortable tap targets) -->
          <div style="max-height: 240px; min-height: 120px; overflow-y: auto; padding: 2px 0;">
            ${isLoading ? `
              <div style="padding: 32px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-tertiary, #6b7280); display: flex; flex-direction: column; align-items: center; gap: 6px;">
                <span style="font-size: 20px;">⏳</span>
                <span>${localeT('正在读取目录内容…')}</span>
              </div>
            ` : filteredEntries.length === 0 ? `
              <div style="padding: 26px 16px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-tertiary, #6b7280); display: flex; flex-direction: column; align-items: center; gap: 4px;">
                <span style="font-size: 22px;">📁</span>
                <span>${filterQuery ? localeT('未找到匹配的子文件夹') : localeT('当前文件夹下没有更多子文件夹')}</span>
                <span style="font-size: 11px; color: var(--dsw-alias-label-tertiary, #9ca3af);">${localeT('（直接点击上方蓝色按钮即可进入当前目录）')}</span>
              </div>
            ` : filteredEntries.map(e => `
              <div class="dsh-ws-entry-row" data-path="${escapeHtml(e.path)}" style="display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; border-bottom: 1px solid var(--dsw-alias-border-l2, #f3f4f6); cursor: pointer; font-size: 12px; transition: background 0.1s; min-height: 40px;">
                <div class="dsh-ws-drill-btn" data-path="${escapeHtml(e.path)}" style="display: flex; align-items: center; gap: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; padding: 2px 0;">
                  <span style="font-size: 16px; flex-shrink: 0;">📁</span>
                  <span style="font-family: ui-monospace, Menlo, monospace; font-weight: 500; color: var(--dsw-alias-label-primary, #111827); overflow: hidden; text-overflow: ellipsis;">${escapeHtml(e.name)}</span>
                  <span style="color: var(--dsw-alias-label-tertiary, #9ca3af); font-size: 12px; margin-left: 2px; flex-shrink: 0;">›</span>
                </div>
                <button class="dsh-ws-pick-entry-btn" data-path="${escapeHtml(e.path)}" title="${localeT('直接添加此子文件夹为工作区并进入')}" style="border: 1px solid var(--dsw-alias-state-success-border, #a7f3d0); background: var(--dsw-alias-state-success-bg, #ecfdf5); color: var(--dsw-alias-label-primary, #0f1115); padding: 4px 10px; border-radius: 12px; font-size: 11px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; margin-left: 8px; white-space: nowrap; transition: all 0.1s;">
                  ${localeT('+ 选为工作区')}
                </button>
              </div>
            `).join('')}
          </div>
        </div>

        <!-- manual path input (collapsible) -->
        <div>
          <div style="display: flex; align-items: center; justify-content: space-between;">
            <button id="dsh-ws-toggle-manual" style="border: none; background: none; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 11px; cursor: pointer; padding: 2px 0; text-decoration: underline;">
              ${showManualInput ? localeT('▼ 收起绝对路径手动输入') : localeT('▶ 手动粘贴/输入绝对路径')}
            </button>
          </div>
          ${showManualInput ? `
            <div style="margin-top: 6px; display: flex; gap: 6px;">
              <input id="dsh-ws-manual-input" type="text" value="${escapeHtml(currentPath)}" placeholder="${localeT('输入电脑绝对路径，例如 C:\\Projects\\my-app')}" style="flex: 1; font-family: ui-monospace, Menlo, monospace; font-size: 11px; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2, #d1d5db); background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #111827); outline: none;" />
              <button id="dsh-ws-manual-jump-btn" style="border: 1px solid var(--dsw-alias-border-l2, #d1d5db); background: var(--dsw-alias-bg-layer-2, #f9fafb); color: var(--dsw-alias-label-primary, #111827); padding: 0 10px; border-radius: 8px; font-size: 11px; cursor: pointer; white-space: nowrap;">
                ${localeT('前往')}
              </button>
              <button id="dsh-ws-manual-add-btn" style="border: none; background: var(--dsw-static-blue-600, #4f6ef7); color: #fff; padding: 0 12px; border-radius: 8px; font-size: 11px; font-weight: 500; cursor: pointer; white-space: nowrap;">
                ${localeT('添加并进入')}
              </button>
            </div>
          ` : ''}
        </div>

        <!-- registered workspaces (one-click switch) -->
        ${(workspaces && workspaces.length > 0) ? `
          <div style="padding-top: 2px;">
            <div style="font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-tertiary, #6b7280); margin-bottom: 4px;">${localeT('已注册工作区 (${count} 个，点击直接切换)：', { count: workspaces.length })}</div>
            <div style="display: flex; flex-direction: column; gap: 4px; max-height: 80px; overflow-y: auto;">
              ${workspaces.map((w, i) => `
                <div class="dsh-ws-registered-row" data-ws-id="${escapeHtml(w.id || '')}" data-ws-path="${escapeHtml(w.path)}" style="display: flex; align-items: center; justify-content: space-between; background: var(--dsw-alias-bg-layer-2, #f9fafb); border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 6px; padding: 4px 8px; font-size: 11px; cursor: pointer; transition: background 0.1s;">
                  <div style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1;">
                    <span style="font-weight: 600; color: var(--dsw-alias-brand-primary, #4f6ef7);">@${i + 1} ${escapeHtml(w.title || '')}</span>
                    <span style="color: var(--dsw-alias-label-tertiary, #6b7280); margin-left: 6px; font-family: ui-monospace, Menlo, monospace; font-size: 10px;">${escapeHtml(w.path)}</span>
                  </div>
                  <button class="dsh-ws-switch-btn" data-ws-id="${escapeHtml(w.id || '')}" data-ws-path="${escapeHtml(w.path)}" style="border: 1px solid var(--dsw-alias-brand-primary, #4f6ef7); background: var(--dsw-alias-state-info-bg, #eff6ff); color: var(--dsw-alias-brand-primary, #4f6ef7); padding: 2px 8px; border-radius: 6px; font-size: 10px; font-weight: 600; cursor: pointer; flex-shrink: 0; margin-left: 6px; white-space: nowrap;">
                    ${localeT('进入 ➔')}
                  </button>
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}
      </div>

      <!-- modal footer -->
      <div style="padding: 8px 16px; border-top: 1px solid var(--dsw-alias-border-l2, #e5e7eb); display: flex; align-items: center; justify-content: space-between; background: var(--dsw-alias-bg-layer-2, #f9fafb); flex-shrink: 0;">
        <span style="font-size: 10px; color: var(--dsw-alias-label-tertiary, #6b7280);">
          ${localeT('💡 点击文件夹可逐级进入')}
        </span>
        <button id="dsh-ws-cancel-btn" style="border: 1px solid var(--dsw-alias-border-l2, #d1d5db); background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #111827); padding: 5px 14px; border-radius: 8px; font-size: 12px; cursor: pointer; font-weight: 500;">${localeT('关闭')}</button>
      </div>
    `;

    // 绑定事件处理器
    modal.querySelector('#dsh-ws-close-btn')?.addEventListener('click', closeModal);
    modal.querySelector('#dsh-ws-cancel-btn')?.addEventListener('click', closeModal);

    // 管理权限解锁表单
    const unlockForm = modal.querySelector('#dsh-ws-unlock-form');
    if (unlockForm) {
      unlockForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (unlocking) return;
        const input = modal.querySelector('#dsh-ws-unlock-input');
        const pwd = input?.value || '';
        if (!pwd) return;
        unlocking = true;
        unlockErr = null;
        render();
        const res = await unlockAdmin(rpcCall, pwd);
        if (res.ok) {
          needUnlock = false;
          unlockInput = '';
          statusMessage = null;
          isErrorMessage = false;
          // 解锁成功：重新加载目录
          await loadDirectory(currentPath);
        } else {
          unlockErr = localeT(res.error) || localeT('解锁失败');
        }
        unlocking = false;
        render();
      });
    }

    // 面包屑点击
    modal.querySelectorAll('.dsh-ws-crumb-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-path');
        if (p) loadDirectory(p);
      });
    });

    // 快捷盘符与常用目录点击
    modal.querySelectorAll('.dsh-ws-quick-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-path');
        if (p) loadDirectory(p);
      });
    });

    // 返回上一级与刷新
    modal.querySelector('#dsh-ws-up-btn')?.addEventListener('click', (e) => {
      const p = e.currentTarget.getAttribute('data-path');
      if (p) loadDirectory(p);
    });
    modal.querySelector('#dsh-ws-refresh-btn')?.addEventListener('click', () => {
      loadDirectory(currentPath);
    });

    // 添加当前目录为工作区
    modal.querySelector('#dsh-ws-add-current-btn')?.addEventListener('click', () => {
      doSubmit(currentPath);
    });

    // 过滤输入框
    const filterInput = modal.querySelector('#dsh-ws-filter-input');
    if (filterInput) {
      filterInput.addEventListener('input', (e) => {
        filterQuery = e.target.value;
        render();
        const nextInput = modal.querySelector('#dsh-ws-filter-input');
        if (nextInput) {
          nextInput.focus();
          nextInput.selectionStart = nextInput.selectionEnd = nextInput.value.length;
        }
      });
    }

    // 深入文件夹
    modal.querySelectorAll('.dsh-ws-drill-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const p = btn.getAttribute('data-path');
        if (p) loadDirectory(p);
      });
    });

    // 列表项点击（整行进入文件夹）
    modal.querySelectorAll('.dsh-ws-entry-row').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.dsh-ws-pick-entry-btn')) return;
        const p = row.getAttribute('data-path');
        if (p) loadDirectory(p);
      });
    });

    // 快捷选为工作区按钮
    modal.querySelectorAll('.dsh-ws-pick-entry-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const p = btn.getAttribute('data-path');
        if (p) doSubmit(p);
      });
    });

    // 已注册工作区切换按钮与整行点击
    modal.querySelectorAll('.dsh-ws-registered-row, .dsh-ws-switch-btn').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const wsId = el.getAttribute('data-ws-id');
        const wsPath = el.getAttribute('data-ws-path');
        if (wsId || wsPath) {
          switchToWorkspace(wsId, wsPath);
        }
      });
    });

    // 手动输入折叠切换
    modal.querySelector('#dsh-ws-toggle-manual')?.addEventListener('click', () => {
      showManualInput = !showManualInput;
      render();
    });

    // 手动前往与添加
    const manualInput = modal.querySelector('#dsh-ws-manual-input');
    modal.querySelector('#dsh-ws-manual-jump-btn')?.addEventListener('click', () => {
      if (manualInput && manualInput.value.trim()) {
        loadDirectory(manualInput.value.trim());
      }
    });
    modal.querySelector('#dsh-ws-manual-add-btn')?.addEventListener('click', () => {
      if (manualInput && manualInput.value.trim()) {
        doSubmit(manualInput.value.trim());
      }
    });
    if (manualInput) {
      manualInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          doSubmit(manualInput.value.trim());
        }
      });
    }
  }

  async function authRpc(endpoint, payload = {}) {
    let token = getAdminToken();
    // 本机（回环）场景：优先用 loopback-token 端点拿一个新鲜的 adminToken。
    // 不信任 sessionStorage 里的旧 token——DSH 重启后 adminSessions 清空，旧 token 失效。
    if (isLocalEnvironment()) {
      token = await fetchLoopbackTokenOnce();
    }
    const enriched = {
      ...payload,
      ...(token ? { adminToken: token } : {}),
      ...(isLocalEnvironment() ? { isLocalhost: true } : {}),
    };
    const res = await rpcCall(endpoint, enriched).catch((e) => {
      // 访问会话失效（HTTP 401）：目录选择器同样需要回到登录页重新获取访问 token
      if (isAccessSessionFailure(e)) {
        clearAdminToken();
        reloadToLoginPage();
      }
      throw e;
    });
    if (res?.ok === false) {
      const msg = res?.error?.message || '';
      // 本机场景：token 可能已失效（如 DSH 重启），重取 loopback token 后重试一次
      if (isLocalEnvironment() && (msg.includes('管理员权限') || msg.includes('管理密码解锁'))) {
        const fresh = await fetchLoopbackTokenOnce(true);
        if (fresh) {
          return rpcCall(endpoint, { ...payload, adminToken: fresh, isLocalhost: true });
        }
      }
      // 远程场景：需要管理密码解锁 → 清 token + 弹内嵌解锁 UI
      if (msg.includes('管理员权限') || msg.includes('管理密码解锁')) {
        clearAdminToken();
        // 返回失败但标记需要解锁，让调用方（loadDirectory）显示解锁框
        const err = new Error('need-unlock');
        err.needUnlock = true;
        err.message = msg;
        // local_only：远程无法解锁（unlockAdmin 拒绝），标记为不可解锁
        err.unlockable = !msg.includes('仅限电脑本机管理');
        throw err;
      }
    }
    return res;
  }

  async function switchToWorkspace(wsId, wsPath) {
    if (isSubmitting) return;
    isSubmitting = true;
    try {
      statusMessage = localeT('正在切换工作区…');
      isErrorMessage = false;
      render();

      if (typeof onPicked === 'function' && wsPath) {
        try {
          onPicked(wsPath);
        } catch (e) {}
      }

      let switched = false;
      if (clientCtx?.workspaces?.startSession && wsId) {
        try {
          clientCtx.workspaces.startSession(wsId);
          switched = true;
        } catch (e) {
          console.warn('[dsh-bridge] startSession failed:', e);
        }
      }

      if (!switched && wsPath) {
        try {
          if (clientCtx?.workspaces?.create) {
            const ws = await clientCtx.workspaces.create({ path: wsPath });
            if (ws?.workspaceId && clientCtx?.workspaces?.startSession) {
              clientCtx.workspaces.startSession(ws.workspaceId);
              switched = true;
            }
          }
          if (!switched) {
            const raw = await authRpc(BRIDGE_ENDPOINTS.addRemoteWorkspace, { path: wsPath });
            const res = raw?.value || raw;
            if (res?.workspaceId && clientCtx?.workspaces?.startSession) {
              try {
                clientCtx.workspaces.startSession(res.workspaceId);
                switched = true;
              } catch (e) {}
            }
            if (!switched && res?.sessionId && clientCtx?.sessions?.open) {
              try {
                // 最后手段：直接打开会话。成功后无需再置位 switched ——
                // 此后不再有基于 switched 的分支（CodeQL js/useless-assignment-to-local）。
                clientCtx.sessions.open(res.sessionId);
              } catch (e) {}
            }
          }
        } catch (e) {}
      }

      statusMessage = localeT('✓ 已切换至工作区！');
      render();
      setTimeout(() => {
        closeModal();
        setMobileDrawerOpen(false);
      }, 400);
    } finally {
      // 与 doSubmit 对称：本函数此前只置位、从不复位，导致点过一次「已注册工作区」后，
      // 同一弹窗实例的 isSubmitting 永久为 true，loadDirectory/doSubmit 的守卫
      // 让整个弹窗彻底无响应（点目录、点添加都没反应）。用 finally 兜住所有路径，
      // 包括 render() 抛错以及将来新增的提前 return。
      isSubmitting = false;
    }
  }

  async function loadDirectory(targetPath) {
    if (isSubmitting) return;
    if (!rpcCall) return;
    isLoading = true;
    filterQuery = '';
    statusMessage = null;
    isErrorMessage = false;
    render();

    try {
      const raw = await authRpc(BRIDGE_ENDPOINTS.listRemoteDirectories, { path: targetPath });
      const res = raw?.value || raw;
      if (res) {
        currentPath = res.currentPath || targetPath || '';
        parentPath = res.parentPath || null;
        breadcrumbs = res.breadcrumbs || [];
        entries = res.entries || [];
        roots = res.roots || [];
        drives = res.drives || [];
        workspaces = res.workspaces || [];
        if (res.error) {
          // error 可能是字符串（服务端 ok:false 的 message）或对象（{code,message}），统一转字符串
          statusMessage = typeof res.error === 'string' ? localeT(res.error) : (localeT(res.error?.message) || localeT('读取目录失败'));
          isErrorMessage = true;
        }
      }
    } catch (err) {
      // 需要管理权限：显示内嵌解锁块（不当作普通错误）
      if (err?.needUnlock) {
        needUnlock = true;
        unlockErr = null;
        statusMessage = null;
        isErrorMessage = false;
        // local_only 策略：远程无法解锁，只提示不弹密码框
        unlockable = err.unlockable !== false;
        if (!unlockable) {
          statusMessage = localeT(err.message) || localeT('当前策略仅限电脑本机管理，远程无法解锁');
          isErrorMessage = true;
        }
      } else {
        statusMessage = localeT(err.message) || localeT('读取目录失败');
        isErrorMessage = true;
      }
    } finally {
      isLoading = false;
      render();
    }
  }

  async function doSubmit(pathToRegister) {
    if (isSubmitting) return;
    const p = (pathToRegister || currentPath || '').trim();
    if (!p) {
      statusMessage = localeT('请输入或选择工作区路径');
      isErrorMessage = true;
      render();
      return;
    }
    if (!rpcCall) return;

    isSubmitting = true;
    statusMessage = null;
    isErrorMessage = false;
    render();

    try {
      // 1. 先通过 clientCtx.workspaces.create 注册本地客户端快照
      let clientWs = null;
      if (clientCtx?.workspaces?.create) {
        try {
          clientWs = await clientCtx.workspaces.create({ path: p });
        } catch (e) {
          console.warn('[dsh-bridge] clientCtx.workspaces.create failed:', e);
        }
      }

      // 2. 调用服务端 RPC 进行持久化与 session 绑定
      const raw = await authRpc(BRIDGE_ENDPOINTS.addRemoteWorkspace, { path: p });
      const res = raw?.value || raw;
      if (res && res.ok) {
        statusMessage = localeT('✓ 工作区「${name}」已选定，正在切换…', { name: res.title || p });
        isErrorMessage = false;
        workspaces = res.workspaces || [];
        render();

        const targetWorkspaceId = clientWs?.workspaceId || res.workspaceId;

        // 如果是通过 Hero / DirectoryFlow 流程打开的，通知 Flow
        if (typeof onPicked === 'function') {
          try {
            onPicked(p);
          } catch (e) {}
        }

        // 切换至新工作区并创建会话
        let switched = false;
        if (clientCtx?.workspaces?.startSession && targetWorkspaceId) {
          try {
            clientCtx.workspaces.startSession(targetWorkspaceId);
            switched = true;
          } catch (e) {
            console.warn('[dsh-bridge] startSession failed:', e);
          }
        }
        
        if (!switched && clientCtx?.sessions?.open && res.sessionId) {
          try {
            // 最后手段：直接打开会话。此后不再读取 switched
            // （CodeQL js/useless-assignment-to-local），故不再置位。
            clientCtx.sessions.open(res.sessionId);
          } catch (e) {
            console.warn('[dsh-bridge] sessions.open failed:', e);
          }
        }

        if (typeof onWorkspaceAdded === 'function') {
          onWorkspaceAdded(res);
        }

        setTimeout(() => {
          closeModal();
          setMobileDrawerOpen(false);
        }, 500);
      } else {
        statusMessage = localeT(res?.error) || localeT(raw?.error) || localeT('添加工作区失败');
        isErrorMessage = true;
        render();
      }
    } catch (err) {
      // 需要管理权限：显示内嵌解锁块（local_only 策略下仅提示）
      if (err?.needUnlock) {
        needUnlock = true;
        unlockable = err.unlockable !== false;
        unlockErr = null;
        statusMessage = null;
        isErrorMessage = false;
        if (!unlockable) {
          statusMessage = localeT(err.message) || localeT('当前策略仅限电脑本机管理，远程无法解锁');
          isErrorMessage = true;
        }
      } else {
        statusMessage = localeT(err.message) || localeT('添加工作区异常');
        isErrorMessage = true;
      }
      render();
    } finally {
      isSubmitting = false;
    }
  }

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  // 初次加载目录
  loadDirectory('');
}

// ---- DSH 原生 Slot 目录选择器适配组件 ----

function RemoteDirectoryFlow(props) {
  const { open, pick } = props;
  const outcome = React.useRef(props);
  outcome.current = props;
  const armed = React.useRef(false);

  const openRemoteModal = () => {
    if (typeof window.__dshOpenRemoteWorkspaceModal === 'function') {
      window.__dshOpenRemoteWorkspaceModal(
        (res) => {
          if (res?.path && outcome.current?.onPicked) {
            outcome.current.onPicked(res.path);
          }
        },
        (chosenPath) => {
          if (chosenPath && outcome.current?.onPicked) {
            outcome.current.onPicked(chosenPath);
          }
        },
        () => {
          if (outcome.current?.onCancel) {
            outcome.current.onCancel();
          }
        }
      );
    } else if (outcome.current?.onCancel) {
      outcome.current.onCancel();
    }
  };

  React.useEffect(() => {
    if (!open) {
      armed.current = false;
      return;
    }
    if (armed.current) return;
    armed.current = true;

    // 1. 本机电脑或 Electron 环境：尝试唤起原生文件夹选择对话框
    const isNativeHost = typeof window !== 'undefined' && (window.electron || window.__DSH_NATIVE_HOST__);
    if (isNativeHost || isLocalEnvironment()) {
      const pickFn = typeof pick === 'function' ? pick : (typeof window.__dshClientCtx?.workspaces?.pickDirectory === 'function' ? () => window.__dshClientCtx.workspaces.pickDirectory() : null);
      if (pickFn) {
        try {
          const promise = pickFn();
          if (promise && typeof promise.then === 'function') {
            promise.then((chosenPath) => {
              if (chosenPath === null) {
                if (outcome.current?.onCancel) outcome.current.onCancel();
              } else if (chosenPath) {
                if (outcome.current?.onPicked) outcome.current.onPicked(chosenPath);
              }
            }).catch(() => {
              // 原生选择器在纯网页模式下报 needs the native capability，平滑降级至远程目录树选择器
              openRemoteModal();
            });
            return;
          }
        } catch {
          openRemoteModal();
          return;
        }
      }
    }

    // 2. 远程或移动端访问（手机或局域网跨设备/公网）：呼出网页版远程目录树形选择器！
    openRemoteModal();
  }, [open, pick]);

  return null;
}

// ---- 插件入口 ----

// iOS Safari 键盘弹起时输入框上下跳动适配。
//
// 根因（实测 2026-09）：聊天输入区容器（宿主 wSkVaW_composerSeat）为
// position:sticky; bottom:0，其滚动容器高度由 100% 链决定。iOS 键盘弹起时
// visual viewport 收缩，sticky 基准随视口变化 + iOS 反复 scroll 调整 → 每敲一字跳动。
//
// 通用解法（不依赖宿主类名）：键盘弹起瞬间找到焦点输入框所属的滚动容器，
// 把它当前高度用 px 固定（避免随视口继续收缩/重排），键盘收起后还原；
// 并顺带做一次精确 scrollIntoView，阻止 iOS 二次乱滚。
function setupIosKeyboardAdapter() {
  if (typeof window === 'undefined' || !window.visualViewport) return;
  if (!/iPhone|iPad|iPod/.test(navigator.userAgent || '')) return;

  const vv = window.visualViewport;
  const isEditable = (el) => el && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT');
  let keyboardOpen = false;
  let pinnedEl = null;   // 被固定高度的滚动容器
  let pinnedH = null;    // 原始 height（还原用）
  let pinnedInline = null;

  const findScrollContainer = (el) => {
    let n = el;
    while (n && n !== document.body) {
      const cs = getComputedStyle(n);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && n.scrollHeight > n.clientHeight) {
        return n;
      }
      n = n.parentElement;
    }
    return null;
  };

  vv.addEventListener('resize', () => {
    const ratio = vv.height / window.innerHeight;
    const nowOpen = ratio < 0.75;
    if (nowOpen === keyboardOpen) return;
    keyboardOpen = nowOpen;
    const el = document.activeElement;

    if (nowOpen) {
      // 键盘弹起：固定滚动容器高度，防随视口继续收缩导致 sticky 输入框跳动
      const scroller = isEditable(el) ? findScrollContainer(el) : null;
      if (scroller) {
        pinnedEl = scroller;
        pinnedInline = scroller.style.height || '';
        pinnedH = scroller.getBoundingClientRect().height;
        scroller.style.height = `${Math.round(pinnedH)}px`;
      }
      requestAnimationFrame(() => {
        if (isEditable(el)) {
          try { el.scrollIntoView({ block: 'nearest' }); } catch { /* 忽略 */ }
        }
      });
    } else {
      // 键盘收起：还原滚动容器高度，让布局回到正常
      if (pinnedEl) {
        pinnedEl.style.height = pinnedInline;
        pinnedEl = null; pinnedH = null; pinnedInline = null;
      }
    }
  });
}

// 移动端输入框折叠/展开（body.dsh-composer-collapsed）。
// 底部输入区（composer）占用 ~116px，顶部菜单 + header 又占 ~120px，屏幕有限时
// 中间消息可视区很小。折叠后 composer 隐藏、消息 viewArea 自动伸展全高，阅读区显著增大。
// 折叠态记忆到 localStorage（dsh-composer-fold），跨会话保持用户偏好。
function setupComposerCollapse() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
  if (window.innerWidth > MOBILE_MAX_WIDTH) return; // 仅移动端
  if (shouldYieldComposerCollapse()) return;
  const LS_KEY = 'dsh-composer-fold';

  let bar = null;          // 折叠态底部"点击输入"细条
  let busy = false;        // 防重入锁（observer 由我们自己改动触发时跳过）
  let lastHadSeat = null;  // 上次检测是否有输入区（避免重复处理）

  // 折叠按钮：注入到聊天头部工具栏（headerUtilities）的 Session 下载按钮旁，
  // 与 DSH 原生按钮同规格（28px 圆形），视觉与原生一致。返回 null 表示工具栏未就绪。
  const getFoldBtn = () => {
    const existing = document.querySelector('.dsh-header-fold-btn');
    if (existing) return existing;
    const utils = document.querySelector(`div${familySelector('CONV', 'headerUtilities')}, div[class*="headerUtilities"]`);
    const logBtn = document.querySelector(`button${familySelector('LOG', 'sessionLogButton')}, button[class*="sessionLogButton"]`);
    if (!utils) return null;
    const btn = document.createElement('button');
    btn.className = 'dsh-header-fold-btn';
    btn.setAttribute('aria-label', `${localeT('composer.expand')} / ${localeT('composer.collapse')}`);
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="18" x2="21" y2="18"></line><polyline points="6 9 12 15 18 9"></polyline></svg>';
    // 插到 session 下载按钮左侧（紧邻原生工具钮）
    if (logBtn && logBtn.parentElement === utils) utils.insertBefore(btn, logBtn);
    else utils.appendChild(btn);
    return btn;
  };
  const isCollapsed = () => document.body.classList.contains('dsh-composer-collapsed');
  const readPref = () => { try { return localStorage.getItem(LS_KEY) === '1'; } catch { return false; } };

  const ensureBar = () => {
    if (bar && document.body.contains(bar)) return bar;
    const seat = document.querySelector('div[class*="composerSeat"]');
    const scrollBody = seat ? seat.parentElement : null;
    if (!scrollBody) return null;
    bar = document.createElement('div');
    bar.className = 'dsh-composer-collapsed-bar';
    bar.textContent = localeT('composer.placeholder');
    scrollBody.insertBefore(bar, seat);
    bar.addEventListener('click', () => setCollapsed(false));
    return bar;
  };
  const removeBar = () => { if (bar) { try { bar.remove(); } catch {} bar = null; } };

  // 折叠态切换：改 class + 记忆 + 图标 + 细条显隐
  const setCollapsed = (collapsed) => {
    if (busy) return;
    busy = true;
    try {
      if (isCollapsed() !== collapsed) {
        document.body.classList.toggle('dsh-composer-collapsed', collapsed);
        try { localStorage.setItem(LS_KEY, collapsed ? '1' : '0'); } catch {}
        updateButton(collapsed);
      }
      if (collapsed) ensureBar(); else removeBar();
    } finally { busy = false; }
  };

  // 更新顶部折叠钮图标（仅内容变化时写入，避免无谓 DOM 抖动）
  const updateButton = (collapsed) => {
    const btn = getFoldBtn();
    if (!btn) return;
    btn.title = collapsed ? localeT('composer.expand') : localeT('composer.collapse');
    const icon = collapsed
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="20" height="12" rx="2"></rect><line x1="6" y1="10" x2="6.01" y2="10"></line><line x1="10" y1="10" x2="10.01" y2="10"></line><line x1="14" y1="10" x2="14.01" y2="10"></line><line x1="6" y1="14" x2="10" y2="14"></line><line x1="14" y1="14" x2="18" y2="14"></line></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="18" x2="21" y2="18"></line><polyline points="6 9 12 15 18 9"></polyline></svg>';
    const existing = btn.querySelector('svg');
    if (!existing || existing.outerHTML !== icon) btn.innerHTML = icon;
  };

  // 有输入区（对话页）：确保按钮可用 + 按记忆恢复折叠态
  const handleSeatPresent = () => {
    const btn = getFoldBtn();
    if (!btn) return false;
    btn.style.display = 'inline-flex';
    if (!btn._dshFoldWired) {
      btn._dshFoldWired = true;
      btn.onclick = (e) => { e.stopPropagation(); setCollapsed(!isCollapsed()); };
    }
    document.body.classList.add('dsh-composer-active');
    const want = readPref();
    if (want !== isCollapsed()) {
      setCollapsed(want);
    } else {
      updateButton(isCollapsed());
    }
    return true;
  };

  // 无输入区：隐藏折叠钮与细条（保留记忆）
  const handleSeatAbsent = () => {
    const btn = getFoldBtn();
    if (btn) { btn.style.display = 'none'; }
    document.body.classList.remove('dsh-composer-active');
    removeBar();
  };

  // 单次检测（observer 回调 / 初始）。
  // 仅当"是否有输入区"或"折叠钮是否已注入"发生变化时才全量处理，
  // 避免消息流式输出等高频 DOM 变化下 observer 反复执行注入/状态恢复。
  // busy 锁 + 注入幂等共同防止自触发循环。
  const onComposerChange = () => {
    const hasSeat = !!document.querySelector('div[class*="composerSeat"]');
    const hasBtn = !!document.querySelector('.dsh-header-fold-btn');
    if (busy) return;
    if (hasSeat === lastHadSeat && hasSeat === hasBtn) return; // 状态与注入都没变：忽略
    busy = true;
    try {
      if (hasSeat) {
        lastHadSeat = handleSeatPresent(); // 内部幂等；工具栏未就绪返回 false，等下次再试
      } else {
        handleSeatAbsent();
        lastHadSeat = false;
      }
    } finally { busy = false; }
  };

  // observer：断开→处理→重连，杜绝"处理里改 DOM 再触发自己"的死循环
  const observer = new MutationObserver(() => {
    observer.disconnect();
    try { onComposerChange(); } finally { observer.observe(document.body, { childList: true, subtree: true }); }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onComposerChange(); // 初始检查
}


// ---- 设置页导航图标（官方插槽，issue #106）----
//
// DSH 0.2.2 起设置外壳把每行图标渲染进 settings.section.icon 插槽
// （kind: list, scope: root, inline: true），并按行 id 取用注册项：
//   renderSlot('settings.section.icon', { size: 16, active }, { only: row.id, fallback: navIcon(row.id) })
// 插件用 id: 'dsh-bridge'（与 settings.section 的行 id 一致）注册自己的图标组件后，
// 宿主不再画齿轮 fallback。旧版 DSH（0.1.x / 0.2.0）没有该槽位，inject 不会触发，
// 继续走 client/settings-nav-icon.js 的 CSS 兜底。
//
// 两套方案由 markSettingsNavIconSlotActive() 互斥：组件提交时置位，CSS 兜底整体
// 退出，避免 0.2.2 上出现「宿主图标 + 兜底图标」两个图标（issue #106 的根因）。
const NAV_ICON_DEFAULT_SIZE = 16;

function SettingsNavIconSlot({ size = NAV_ICON_DEFAULT_SIZE } = {}) {
  // 提交后（绘制前）同步置位「插槽已接管」：layout effect 在 DOM 变更后、MutationObserver
  // 微任务和首帧绘制之前执行，既不会让兜底标记重新打上，也不会出现一帧双图标闪烁。
  // 放在 layout effect 而不是渲染期，渲染被丢弃/组件抛错时不会误关兜底。
  React.useLayoutEffect(() => {
    markSettingsNavIconSlotActive();
  }, []);
  const px = Number(size) > 0 ? Number(size) : NAV_ICON_DEFAULT_SIZE;
  // active 由宿主按钮的激活态样式控制颜色（图标 stroke 用 currentColor），无需单独区分。
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    width: px,
    height: px,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, REMOTE_NAV_ICON_SHAPES.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })));
}


function apply(ctx) {
  window.__dshClientCtx = ctx;
  // 主题令牌优先：后续任何渲染都要能取到告警面/边框的深色值（与移动端让位无关）
  injectThemeTokens();
  // 国际化：创建翻译器（跟随 DSH 主体语言，读 <html lang>；有 locale 服务则顺带注册
  // 词典，拿不到/被门控也不抛错）。注：locale 服务不能声明进 inject——动态插件声明
  // 会导致激活等待（宿主 env 无该服务，entry did not activate）。
  const intl = createTranslator(ctx);
  localeT = (key, vars) => intl.t(key, vars);
  // 包级别 opt-in（issue #56 §4）：整层页面改写在此统一让位。关闭时跳过钻取/
  // 导航图标/iOS 键盘适配/折叠按钮/移动体验等全部页面侧改动；RPC、翻译、
  // 工作区弹窗与目录 Slot（远程功能面）不受影响。判定来源：URL >
  // window.__DSH_BRIDGE_CONFIG__（宿主/服务端注入，mobileUi:false 即关）>
  // 运行时反射 > localStorage > 第三方层标记/自动探测。
  const pageTweaksOn = !shouldYieldAllPageTweaks();
  // 宿主类名前缀解析必须最早做：下面的钻取/导航图标/移动体验全都要用它现算选择器。
  // 首次解析发生在设置弹窗挂载之前（此时用的是已核实基线），弹窗一挂上就被
  // watchHostFamilies 重新探测并就地重渲染 CSS（见 refreshHostFamilies）。
  if (pageTweaksOn) {
    refreshHostFamilies();
    const stopWatchingFamilies = watchHostFamilies(() => refreshHostFamilies());
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => stopWatchingFamilies, 'dsh-bridge: host family watcher');
    }
  }
  // 放在最前：交互层先就绪，后续任何初始化抛异常都不会留下「CSS 生效但监听器缺失」
  // 的状态（CSS 6.2 块另有 <html> 就绪开关双重兜底）。
  if (pageTweaksOn) {
    setupSettingsDrilldown();
  }
  // 设置页左侧导航栏图标定制：将原生通用齿轮替换为远程访问专属图标
  if (pageTweaksOn) {
    const navIconFamilies = () => hostFamilies;
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => registerSettingsNavIcon(() => localeT('远程访问'), navIconFamilies), 'dsh-bridge: settings nav icon');
    } else {
      registerSettingsNavIcon(() => localeT('远程访问'), navIconFamilies);
    }
    // DSH 0.2.2+ 官方图标插槽：注册插件自己的图标组件（旧版无该槽位时 inject 不触发，
    // 安全降级到上面的 CSS 兜底）。id 必须与 settings.section 的注册 id 一致，
    // 宿主按 renderSlot(..., { only: row.id }) 取用；顺序与上方 CSS 兜底互斥，
    // 见 SettingsNavIconSlot 与 markSettingsNavIconSlotActive() 的注释（issue #106）。
    //
    // 防御性 try/catch（issue #106 复核补充）：仓库历史里多次因为「在旧宿主上访问
    // 未声明的能力」把整个插件打成 park/崩溃（见 client/picker-yield.js 的注释）。
    // 旧版 DSH 若把未知槽位当错误抛出，这里必须**退回上面的 CSS 兜底**，绝不能
    // 让 apply() 抛错——代价只是图标仍由兜底绘制，而不是整个远程访问面板消失。
    try {
      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register(
          { name: 'settings.section.icon', id: 'dsh-bridge', order: 10 },
          SettingsNavIconSlot,
        ),
      );
    } catch {
      // 旧版 DSH 没有该槽位：不注册任何东西，继续走上面的 CSS 兜底。
    }
  }
  const rpcCall = (endpoint, payload, signal) =>
    ctx.connection.rpc.call(BRIDGE_RPC_CHANNEL, endpoint, payload, signal);

  window.__dshOpenRemoteWorkspaceModal = (onAdded, onPickDirect, onCancel) =>
    showRemoteWorkspaceDialog(rpcCall, onAdded, ctx, onPickDirect, onCancel);

  if (pageTweaksOn) {
    setupIosKeyboardAdapter();
    setupComposerCollapse();

    setupMobileExperience(rpcCall, ctx);
  }

  const injected = () => ({ pick: () => ctx.workspaces?.pickDirectory?.() });

  // 注册至 DSH 原生目录选择 Slot（priority: -10 覆盖原生 Electron 选择器，在远程/移动网页端生效）
  //
  // 但 DSH 0.1.5 起自带官方目录选择器（@deepseek-ai/dsh-host-directory-picker-auto
  // 按宿主能力分发 native / browse），且注册到完全相同的两个 Slot。DSH 的 slots 是
  // shadow 语义（动态注册的插件天然覆盖内置实现，详见 client/picker-yield.js），
  // 因此本机 + 官方 picker 可用时必须「不注册」才能让位 —— 用低优先级注册是无效的，
  // 否则本机 127.0.0.1 点「添加工作区」弹的是插件的远程抽屉（issue #28 第 2 条）。
  // 旧版 DSH（无官方 picker）与远程/移动访问继续由插件接管，后者保留管理密码解锁
  // 与 local_only 目录策略（换成官方 picker 会绕过插件的访问限制）。
  ctx.slots.inject('conversation.hero.workspace.directoryFlow', () =>
    ctx.slots.inject('sidebar.workspaces.directoryFlow', function* () {
      if (shouldYieldToOfficialPicker({
        local: isLocalEnvironment(),
        officialPicker: hasOfficialDirectoryPicker(ctx),
      })) return;

      yield ctx.slots.register(
        {
          name: 'conversation.hero.workspace.directoryFlow',
          priority: -10,
          inject: injected,
        },
        RemoteDirectoryFlow,
      );
      yield ctx.slots.register(
        {
          name: 'sidebar.workspaces.directoryFlow',
          priority: -10,
          inject: injected,
        },
        RemoteDirectoryFlow,
      );
    }),
  );

  // 设置页条目动态门控与可见性管理 (Issue #51)
  let settingsVisible = true;
  let sectionRegistration = null;

  const ensureSectionRegistered = () => {
    if (!settingsVisible || sectionRegistration) return;
    try {
      sectionRegistration = ctx.slots.register(
        {
          name: 'settings.section',
          id: 'dsh-bridge',
          order: 10,
          label: () => localeT('远程访问'),
          inject: () => ({ rpcCall }),
        },
        BridgePanel,
      );
    } catch {}
  };

  const ensureSectionUnregistered = () => {
    if (!sectionRegistration) return;
    try {
      if (typeof sectionRegistration === 'function') {
        sectionRegistration();
      } else if (typeof sectionRegistration.dispose === 'function') {
        sectionRegistration.dispose();
      }
    } catch {}
    sectionRegistration = null;
  };

  const sectionGate = {
    visible: () => settingsVisible,
    setVisible: (visible) => {
      const next = !!visible;
      if (settingsVisible === next) return;
      settingsVisible = next;
      if (next) {
        ensureSectionRegistered();
      } else {
        ensureSectionUnregistered();
      }
    },
  };

  ctx.slots.inject('settings.section', () => {
    if (settingsVisible) {
      ensureSectionRegistered();
    }
  });

  // 暴露客户端反射控制面 (Issue #51)
  const bridgeControl = {
    version: 1,
    /** 把插件自己的面板交给宿主渲染（返回 React element） */
    render: (props = {}) => {
      return h(BridgePanel, {
        rpcCall,
        preferredTab: props.preferredTab,
        ...props,
      });
    },
    /** 宿主收编面板后，撤下设置页那条重复入口 */
    setSettingsVisible: (visible) => sectionGate.setVisible(visible),
    settingsVisible: () => sectionGate.visible(),
    /** 运行时动态特性开关配置 (Issue #52) */
    configureFeatures: (flags) => setRuntimeFeatureOverrides(flags),
    getFeatures: () => getRuntimeFeatureOverrides(),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide('dsh-bridge', bridgeControl);
  }
}

export { name, inject, apply };
