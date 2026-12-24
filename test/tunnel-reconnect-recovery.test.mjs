// issue #144：重连耗尽后残留的 CustomTunnelClient 不应阻止用户重新开启自建隧道。
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { BridgeService } from '../lib/index.js';
import { CustomTunnelClient } from '../lib/tunnel-client.mjs';

/** 轮询等待条件成立；超时抛出带标签的错误，便于定位卡在哪一步。 */
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

function createService(serverUrl) {
  return new BridgeService({
    dshPort: 3080,
    proxyPort: 3082,
    customTunnelConfig: { serverUrl, accessToken: 'test-token', autoStart: true },
    onPersist: async () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  });
}

test('[#144] startCustomTunnel replaces a residual error client and reconnects', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });
  const port = wss.address().port;
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'ready', publicUrl: `http://127.0.0.1:${port}` }));
  });

  const service = createService(`ws://127.0.0.1:${port}/connect`);
  let disconnected = 0;
  service.customTunnel = {
    connected: false,
    disconnect() { disconnected += 1; },
  };
  service.customTunnelState = { phase: 'error', detail: 'socket hang up' };

  try {
    await service.startCustomTunnel();
    assert.equal(disconnected, 1, 'stale client must be disconnected before rebuilding');
    assert.equal(service.customTunnelState.phase, 'ready');
    assert.equal(service.customTunnel?.connected, true);
  } finally {
    await service.stopCustomTunnel();
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
});

test('[#144] startCustomTunnel still rejects while an existing client is connected', async () => {
  const service = createService('ws://127.0.0.1:1/connect');
  service.customTunnel = { connected: true, disconnect() {} };
  service.customTunnelState = { phase: 'ready', detail: 'Tunnel established' };

  await assert.rejects(service.startCustomTunnel(), /自建隧道已在运行/);
});

// 上面的用例用手搓 stub client 只覆盖了 service 侧判定；这里走**真实的**
// CustomTunnelClient 重连耗尽路径，锁住 issue #144「次要问题」：
// 终态 detail 必须是「重连耗尽」，不能被最后一次 connect() 的底层错误覆盖。
test('[#144] 真实重连耗尽：终态 detail 保留"重连耗尽"而非底层 socket 错误', async () => {
  const states = [];
  // 指向一个必然连不上的端口：握手失败 → ws 'error'（reject）→ 'close'（同步排重连）
  const client = new CustomTunnelClient({
    serverUrl: 'ws://127.0.0.1:1/connect',
    accessToken: 'test-token',
    localPort: 3082,
    onStateChange: (state) => states.push(state),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    reconnectDelayMs: 1,
  });

  // 首次 connect 必然失败（这是重连链的起点）；其 catch 里不允许覆盖终态
  await client.connect().catch(() => {});

  // 等后台重连链走完 5 次退避（初始退避 1ms → 1/2/4/8/16ms，总量级毫秒级）
  await waitFor(() => client.reconnectExhausted === true, 5000, '重连应以耗尽状态收尾');
  // 'close' 的同步 _setState 先于 catch 微任务；等一轮微任务再断言终态
  await new Promise((resolve) => setImmediate(resolve));

  const last = states.at(-1);
  assert.equal(client.reconnectAttempts, 5, '应记满 5 次重连尝试');
  assert.equal(last.phase, 'error');
  assert.match(last.detail, /Failed to reconnect after 5 attempts/, '终态必须是重连耗尽文案');
  assert.doesNotMatch(last.detail, /socket hang up/, '不得退化成底层 socket 错误');

  client.disconnect();
});
