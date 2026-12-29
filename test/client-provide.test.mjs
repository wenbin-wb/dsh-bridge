// 回归测试（Issue #51）：client 侧宿主接入与控制面暴露
//
// 覆盖：
//   1. 行为断言：ctx.provide('dsh-bridge', bridgeControl) 契约发布
//   2. render(props) element 构造与 preferredTab 透传
//   3. setSettingsVisible 动态可见性门控与注销/重新注册
//   4. 老宿主（无 ctx.provide）平稳向下兼容
//   5. 结构与产物同步断言（client/index.js 与 client/client.js）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 准备轻量浏览器与 React mock 环境以支持模块导入与组件构造
global.React = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...props, children: children.length === 1 ? children[0] : children },
  }),
  memo: (fn) => fn,
  useState: (val) => [val, () => {}],
  useCallback: (fn) => fn,
  // issue #83：BridgePanel 用 React.useMemo 稳定 network 引用，替身必须提供（惰性求值一次）
  useMemo: (fn) => fn(),
  useEffect: () => {},
  useRef: () => ({ current: null }),
};
global.window = {
  location: { search: '', hostname: '127.0.0.1' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  innerWidth: 1024,
  __DSH_DESKTOP__: true, // 模拟桌面端宿主（如 Tauri / DSH Desktop）
};
global.MutationObserver = class {
  observe() {}
  disconnect() {}
};
global.document = {
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {}, dataset: {} }),
  head: { appendChild: () => {} },
  body: { appendChild: () => {}, classList: { contains: () => false, add: () => {}, remove: () => {} } },
  documentElement: { setAttribute: () => {}, removeAttribute: () => {}, dataset: {} },
  addEventListener: () => {},
};

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const indexSource = readFileSync(resolve(repoRoot, 'client/index.js'), 'utf8');
const bundle = readFileSync(resolve(repoRoot, 'client/client.js'), 'utf8');
const unescapedBundle = bundle.replace(
  /\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g,
  (_, u, x) => String.fromCharCode(parseInt(u ?? x, 16)),
);

const { apply } = await import('../client/index.js');

test('IM 平台首次轮询：Desktop 与回环可加载，未解锁远程页面仍暂停', async () => {
  const originalEffect = global.React.useEffect;
  const originalFetch = global.fetch;
  const originalLocation = window.location;
  try {
    global.fetch = async () => ({ ok: true, json: async () => ({ ok: true, adminToken: 'test-only' }) });
    for (const [url, shouldPoll] of [
      ['dsh-app://app/', true],
      ['http://127.0.0.1:3082/', true],
      ['https://remote.example/', false],
      ['dsh-app://untrusted/', false],
    ]) {
      window.location = new URL(url);
      const effects = [];
      global.React.useEffect = (effect) => effects.push(effect);
      const ctx = createMockCtx();
      const endpoints = [];
      ctx.connection.rpc.call = async (_channel, endpoint) => {
        endpoints.push(endpoint);
        return { ok: true, value: {} };
      };
      apply(ctx);
      effects.length = 0;
      const panel = ctx._getProvided()['dsh-bridge'].render({ preferredTab: 'bot' });
      panel.type(panel.props);
      const cleanups = effects.map(effect => effect()).filter(fn => typeof fn === 'function');
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(endpoints.includes('listPlatforms'), shouldPoll, url);
      } finally {
        cleanups.forEach(cleanup => cleanup());
      }
    }
  } finally {
    global.React.useEffect = originalEffect;
    global.fetch = originalFetch;
    window.location = originalLocation;
  }
});

function createMockCtx() {
  const provided = {};
  const registeredSlots = [];
  const injectedSlots = [];
  let unregisterCount = 0;

  const ctx = {
    connection: {
      rpc: {
        call: (channel, endpoint, payload) => Promise.resolve({ ok: true, endpoint, payload }),
      },
    },
    slots: {
      inject: (name, callback) => {
        injectedSlots.push({ name, callback });
        // 模拟 slot 触发
        callback();
      },
      register: (descriptor, component) => {
        const item = { descriptor, component, active: true };
        registeredSlots.push(item);
        return () => {
          item.active = false;
          unregisterCount++;
        };
      },
    },
    provide: (name, service) => {
      provided[name] = service;
    },
    _getProvided: () => provided,
    _getRegisteredSlots: () => registeredSlots,
    _getUnregisterCount: () => unregisterCount,
  };

  return ctx;
}

// ---------- 1. 行为断言：反射服务契约 ----------

test('apply(ctx) 发布 dsh-bridge 控制面服务', () => {
  const ctx = createMockCtx();
  apply(ctx);

  const service = ctx._getProvided()['dsh-bridge'];
  assert.ok(service, '必须通过 ctx.provide 发布 dsh-bridge 服务');
  assert.equal(service.version, 1, '服务版本必须为 1');
  assert.equal(typeof service.render, 'function', '必须提供 render() 方法');
  assert.equal(typeof service.setSettingsVisible, 'function', '必须提供 setSettingsVisible()');
  assert.equal(typeof service.settingsVisible, 'function', '必须提供 settingsVisible()');
});

// ---------- 2. 行为断言：render(props) 现构造与 preferredTab 透传 ----------

test('render() 现构造 React element 并正确透传 props 和 preferredTab', () => {
  const ctx = createMockCtx();
  apply(ctx);
  const service = ctx._getProvided()['dsh-bridge'];

  const element1 = service.render({ preferredTab: 'tunnel', customHeader: 'hello' });
  assert.ok(element1, 'render 必须返回 React element');
  assert.equal(typeof element1.type, 'function', 'element type 必须是 BridgePanel 组件');
  assert.equal(element1.props.preferredTab, 'tunnel', '必须透传 preferredTab');
  assert.equal(element1.props.customHeader, 'hello', '必须透传外部自定义 props');
  assert.equal(typeof element1.props.rpcCall, 'function', '必须自动注入内部构造的 rpcCall');

  const element2 = service.render({ preferredTab: 'bot' });
  assert.equal(element2.props.preferredTab, 'bot');
  assert.notEqual(element1, element2, '每次调用必须现构造 element，不可缓存');
});

// ---------- 3. 行为断言：设置页可见性门控 ----------

test('setSettingsVisible(false) 撤下设置页条目，setSettingsVisible(true) 重新注册', () => {
  const ctx = createMockCtx();
  apply(ctx);
  const service = ctx._getProvided()['dsh-bridge'];

  assert.equal(service.settingsVisible(), true, '默认设置页条目可见');
  const initialSlots = ctx._getRegisteredSlots().filter((s) => s.descriptor.name === 'settings.section');
  assert.equal(initialSlots.length, 1, '初始应注册设置页 slot');
  assert.equal(initialSlots[0].active, true);

  // 宿主调用撤下
  service.setSettingsVisible(false);
  assert.equal(service.settingsVisible(), false);
  assert.equal(initialSlots[0].active, false, '应触发注销函数释放 slot');
  assert.equal(ctx._getUnregisterCount(), 1);

  // 宿主恢复显示
  service.setSettingsVisible(true);
  assert.equal(service.settingsVisible(), true);
  const updatedSlots = ctx._getRegisteredSlots().filter((s) => s.descriptor.name === 'settings.section');
  assert.equal(updatedSlots.length, 2, '恢复显示后应重新注册');
  assert.equal(updatedSlots[1].active, true);
});

// ---------- 4. 行为断言：老宿主兼容性 ----------

test('老宿主没有 ctx.provide 时：平稳降级不抛错', () => {
  const ctx = createMockCtx();
  delete ctx.provide; // 模拟旧版 Cordis

  assert.doesNotThrow(() => {
    apply(ctx);
  }, '没有 ctx.provide 绝不能抛出异常');
});

// ---------- 5. 结构与产物断言 ----------

test('client/index.js 源码包含控制面发布与 BridgePanel preferredTab 支持', () => {
  assert.match(indexSource, /ctx\.provide\(\s*['"]dsh-bridge['"]/);
  assert.match(indexSource, /function\s+BridgePanel\s*\(\s*\{[^}]*preferredTab/);
  assert.match(indexSource, /setSettingsVisible/);
  assert.match(indexSource, /settingsVisible/);
});

test('client/client.js 打包产物必须同步包含宿主控制面', () => {
  assert.match(unescapedBundle, /dsh-bridge/);
  assert.match(unescapedBundle, /preferredTab/);
  assert.match(unescapedBundle, /setSettingsVisible/);
});

test('打包产物与源码同步：两处 dsh-app 本机判定都必须进产物', () => {
  // 背景（PR #61）：DSH Desktop 用 dsh-app://app/ 加载面板。BridgePanel 的 isLocalhost
  // 与模块级 isLocalEnvironment() 都必须识别该来源；两者不同步会让同一页面在两处
  // 本机判定上得到相反结论。产物是提交进仓库的（client/client.js），只改源码忘记
  // npm run build:client 时线上仍是旧判定——本用例专门拦这种情况。
  const sourceConditions = indexSource.match(/["']dsh-app:["']\s*&&\s*[A-Za-z_$][\w.$]*\s*===\s*["']app["']/g) || [];
  const bundleConditions = unescapedBundle.match(/["']dsh-app:["']\s*&&\s*[A-Za-z_$][\w.$]*\s*===\s*["']app["']/g) || [];

  assert.equal(sourceConditions.length, 2, `client/index.js 应含 2 处 dsh-app 判定（isLocalEnvironment 与 BridgePanel），实际 ${sourceConditions.length}`);
  assert.equal(
    bundleConditions.length, sourceConditions.length,
    `产物里的 dsh-app 判定数量与源码不一致（源码 ${sourceConditions.length} / 产物 ${bundleConditions.length}），请运行 npm run build:client`,
  );
  assert.match(
    unescapedBundle,
    /["']dsh-app:["']\s*&&\s*[\w.$]*host\s*===\s*["']app["']/,
    '产物缺少 isLocalEnvironment 的 dsh-app 判定，请运行 npm run build:client',
  );
  assert.match(
    unescapedBundle,
    /["']dsh-app:["']\s*&&\s*window\.location\.hostname\s*===\s*["']app["']/,
    '产物缺少 BridgePanel isLocalhost 的 dsh-app 判定，请运行 npm run build:client',
  );
});

// ---------- 6. 宿主按钮文案匹配（中英双语，见 PR #48 后侧边栏空白回归） ----------
//
// 宿主按钮 aria-label 随界面语言切换：中文「打开侧边栏 / 收起侧边栏 / 操作 / 新建会话」，
// 英文 "Open sidebar / Collapse sidebar / Session actions / New session"（0.1.7 起按浏览器语言渲染）。
// 只按中文匹配会在英文界面下漏取宿主按钮：抽屉滑出但会话列表不挂载 → 侧边栏空白。
// 下面是全部宿主按钮匹配点；展开/收起/操作三类用 `[\s\S]*` 跨子句核对中英成对，
// 其余（收起面板 Collapse、工作区 workspace、Add/Open workspace、新建会话 New session）
// 以精确子串分别断言。产物同步断言（第 5 节）同样覆盖这些英文变体。

test('客户端国际化：locales.mjs 存在且中英键一致', () => {
  const localesSrc = readFileSync(resolve(repoRoot, 'client/locales.mjs'), 'utf8');
  assert.match(localesSrc, /export const zh = \{/, '应有中文词典');
  assert.match(localesSrc, /export const en = \{/, '应有英文词典');
  // 语言判定必须读 <html lang>（宿主把 active 语言同步在那里）。
  // 注意写法容错：真实宿主、Node 测试替身与残缺 document 都要能过，
  // 因此这里只断言「读了 documentElement 的 lang 属性」，不锁死具体表达式。
  assert.match(localesSrc, /getAttribute\(\s*['"]lang['"]\s*\)/, '应按 <html lang> 跟随 DSH 主体语言');
  // 中英键集合应一致（缺翻译立刻暴露）
  const zhKeys = [...localesSrc.matchAll(/^ {2}['"]([^'"]+)['"]:/gm)].map((m) => m[1]);
  const enBlock = localesSrc.slice(localesSrc.indexOf('export const en'));
  const enKeys = [...enBlock.matchAll(/^ {2}['"]([^'"]+)['"]:/gm)].map((m) => m[1]);
  assert.deepEqual(new Set(zhKeys), new Set(enKeys), 'zh/en 词典键集合必须一致');
  assert.ok(zhKeys.length >= 20, '应有足够的 UI 文案键');
});

test('插件管理页本地化：locale/*.json 存在且 exports 暴露', () => {
  const en = JSON.parse(readFileSync(resolve(repoRoot, 'locale/en.json'), 'utf8'));
  const zh = JSON.parse(readFileSync(resolve(repoRoot, 'locale/zh.json'), 'utf8'));
  assert.ok(en.meta?.title && en.meta?.description, 'locale/en.json 应有 meta.title/description');
  assert.ok(zh.meta?.title && zh.meta?.description, 'locale/zh.json 应有 meta.title/description');
  assert.deepEqual(new Set(Object.keys(en.meta)), new Set(Object.keys(zh.meta)), '中英 meta 字段应一致');
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./locale/*'], './locale/*', 'exports 必须暴露 ./locale/*（否则管理页永远显示包名）');
  assert.ok(pkg.files.includes('locale'), 'files 白名单必须含 locale（否则 npm publish 不带上）');
});
