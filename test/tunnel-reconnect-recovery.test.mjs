// issue #144：重连耗尽后残留的 CustomTunnelClient 不应阻止用户重新开启自建隧道。
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { BridgeService } from '../lib/index.js';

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
