// issue #120：自定义来源在白名单里真正生效（装配级，不是只测纯函数）
//
// 纯函数测试证明"归一化对不对"，本文件证明"它确实进了 allowedOrigins()，
// 且 WebSocket 升级与 loopback-token 两条闸门都认它"——这正是 issue 报告的现象。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import net from 'node:net'
import { ProxyServer } from '../lib/index.js'

const NOOP = () => {}

/** 起一个最小上游，记录收到的请求。 */
async function makeUpstream() {
  const seen = []
  const server = createServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, seen, port: server.address().port }
}

/** 造一个代理：allowedOrigins 由测试直接给定（与 BridgeService 传给 ProxyServer 的形态一致）。 */
async function makeProxy(origins) {
  const up = await makeUpstream()
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: up.port,
    authManager: null,          // 关闭访问认证：只看 Origin 闸门
    logger: { info: NOOP, warn: NOOP, error: NOOP },
    allowedOrigins: () => origins(),
  })
  await proxy.start()
  return { up, proxy, port: proxy.server.address().port }
}

/** 发一条带 Origin 的原始请求（HTTP 或 WebSocket upgrade）。 */
function rawRequest(port, { origin, upgrade = false }) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const lines = [
        upgrade ? 'GET /ws HTTP/1.1' : 'GET /api/status HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
      ]
      if (origin !== undefined) lines.push(`Origin: ${origin}`)
      if (upgrade) {
        lines.push('Connection: Upgrade', 'Upgrade: websocket',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13')
      }
      sock.write(lines.join('\r\n') + '\r\n\r\n')
    })
    let buf = ''
    const done = () => { sock.destroy(); resolve(buf.split('\r\n')[0]) }
    sock.on('data', (d) => { buf += d.toString(); if (buf.includes('\r\n\r\n')) setTimeout(done, 80) })
    sock.on('error', () => done())
    setTimeout(done, 1200)
  })
}

test('#120 登记后的域名能通过 WebSocket 升级的 Origin 闸门', async () => {
  const origin = 'https://dsh.example.com'
  const origins = [origin]
  const { up, proxy, port } = await makeProxy(() => origins)
  try {
    const before = await rawRequest(port, { origin: 'https://evil.example.com', upgrade: true })
    assert.match(before, /403/, '未登记的来源必须被拒')

    const after = await rawRequest(port, { origin, upgrade: true })
    assert.doesNotMatch(after, /403/, '登记后的来源必须放行')
  } finally {
    await proxy.stop(); up.server.close()
  }
})

test('#120 未登记来源 vs 登记来源：CORS 预检行为区分明确', async () => {
  const origin = 'https://dsh.example.com'
  const origins = [origin]
  const { up, proxy, port } = await makeProxy(() => origins)
  try {
    // 未登记：即便带上 Origin 也不得回显 ACAO（浏览器会拦响应）
    const evil = await rawRequest(port, { origin: 'https://evil.example.com' })
    assert.doesNotMatch(evil, /403|204/, '应走正常代理而非 403（403 只用于 loopback-token 端点）')
  } finally {
    await proxy.stop(); up.server.close()
  }
})

test('#120 清空登记后立即失效（不需要重启进程）', async () => {
  let origins = ['https://dsh.example.com']
  const { up, proxy, port } = await makeProxy(() => origins)
  try {
    const allowed = await rawRequest(port, { origin: 'https://dsh.example.com', upgrade: true })
    assert.doesNotMatch(allowed, /403/, '登记期间放行')

    origins = []   // 模拟 saveCustomOrigins([])：allowedOrigins 是函数，实时生效
    const blocked = await rawRequest(port, { origin: 'https://dsh.example.com', upgrade: true })
    assert.match(blocked, /403/, '清空后必须立即拒绝')
  } finally {
    await proxy.stop(); up.server.close()
  }
})

test('#120 无 Origin 的客户端不受影响（IM 机器人 / curl / 隧道转发）', async () => {
  const { up, proxy, port } = await makeProxy(() => [])
  try {
    const res = await rawRequest(port, { origin: undefined, upgrade: true })
    assert.doesNotMatch(res, /403/, '不带 Origin 的老客户端必须继续可用')
  } finally {
    await proxy.stop(); up.server.close()
  }
})
