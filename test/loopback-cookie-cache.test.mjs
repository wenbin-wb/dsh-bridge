// issue #140：loopback 会话 cookie 必须缓存复用，不能每请求现签
//
// 背景：DSH 0.3.0-rc.2 起，宿主会为每个不同的 cookie fingerprint 在
// ~/.dsh/.credentials.yaml 的 host-authentication-token/device-credentials-* 记录里
// 追加一条 binding，并整份重写 YAML。代理此前每个请求现签一枚 cookie（issuedAt 逐
// 请求变化 → 签名/fingerprint 都不同），导致账本随请求数线性膨胀、宿主主线程卡在
// YAML 解析上、Web 页面打不开。
//
// 本文件锁住：
//   ① 缓存命中：同一时间窗内多次取 cookie 不重复读凭据文件、返回完全相同的值；
//   ② 提前刷新：临近过期（有效期前 refreshSkew）会重新签发；
//   ③ invalidate：强制重签（401 / secret 轮换后的恢复路径）；
//   ④ ProxyServer 装配级：连续 N 个代理请求注入的是同一枚 cookie（同一 fingerprint）；
//   ⑤ 上游 401 后缓存作废：下一次请求会用新凭据重新签发，不卡死在旧 cookie 上。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createDshLoopbackCookieCache,
  dshAuthCookieNames,
  DSH_AUTH_COOKIE_INJECTION_MAX_AGE_MS,
} from '../lib/auth/dsh-native-cookie.js'
import { ProxyServer } from '../lib/index.js'
import { AuthManager } from '../lib/auth/manager.js'
import { makeSessionsFile } from './helpers.mjs'
import net from 'node:net'

const PORT = 3080
const AUTHORITY = `127.0.0.1:${PORT}`
const SECRET_A = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8').toString('base64url')
const SECRET_B = Buffer.from('fedcba9876543210fedcba9876543210', 'utf8').toString('base64url')

function cookiesYaml(secret) {
  return `records:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${secret}\n`
}

function withDshHome(credentialsYaml) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-cookie-cache-'))
  if (credentialsYaml) writeFileSync(join(dir, '.credentials.yaml'), credentialsYaml)
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  return {
    dir,
    restore() {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 独立复算 cookie 签名，确认它是用指定 secret 签出的 */
function cookieSignatureValid(cookie, secret) {
  const at = cookie.indexOf('=')
  const value = cookie.slice(at + 1)
  const [, body, sig] = value.split('.')
  const expected = createHmac('sha256', Buffer.from(secret, 'base64url')).update(body).digest()
  return Buffer.from(sig, 'base64url').toString('hex') === expected.toString('hex')
}

function cookiePayload(cookie) {
  const at = cookie.indexOf('=')
  const [, body] = cookie.slice(at + 1).split('.')
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
}

function doRequest(options) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(options, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** 发起原始 WS 升级握手，返回状态行；用于验证 WS 路径共用同一缓存 cookie */
function rawUpgrade(port, path = '/ws') {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
      ].join('\r\n') + '\r\n\r\n')
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      reject(new Error('升级握手超时'))
    }, 3000)
    let buf = ''
    socket.on('data', (d) => {
      buf += d.toString('utf8')
      if (!buf.includes('\r\n\r\n') || settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(buf.slice(0, buf.indexOf('\r\n')))
    })
    socket.on('error', () => {})
    socket.once('close', () => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      reject(new Error('升级前连接被关闭'))
    })
  })
}

test('#140 缓存命中：同一时间窗内只读一次凭据文件，返回同一枚 cookie', () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  try {
    let clock = 1_700_000_000_000
    let reads = 0
    const env = {
      readFileSync: (p, enc) => { reads += 1; return readFileSync(p, enc) },
      existsSync: (p) => { try { readFileSync(p); return true } catch { return false } },
    }
    const cache = createDshLoopbackCookieCache({ now: () => clock })

    const first = cache.get(PORT, env)
    const second = cache.get(PORT, env)
    assert.deepEqual(second, first, '缓存命中时 cookie 必须逐字节相同')
    assert.equal(reads, 1, '同一时间窗内只读一次凭据文件')

    // 独立验证：两个候选名共用同一载荷，签名匹配 SECRET_A
    const [official, hostOnly] = dshAuthCookieNames(PORT)
    assert.ok(first[0].startsWith(`${official}=`), '第一枚应为官方口径')
    assert.ok(first[1].startsWith(`${hostOnly}=`), '第二枚应为忽略端口口径')
    assert.equal(cookieSignatureValid(first[0], SECRET_A), true)
    const payload = cookiePayload(first[0])
    assert.equal(payload.authority, AUTHORITY)
    assert.equal(payload.issuedAt, clock - 1000)
    assert.equal(payload.expiresAt, clock - 1000 + DSH_AUTH_COOKIE_INJECTION_MAX_AGE_MS)
  } finally {
    home.restore()
  }
})

test('#140 提前刷新：距过期不足 refreshSkew 时重新签发（避免临界过期 401）', () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  try {
    let clock = 1_700_000_000_000
    const cache = createDshLoopbackCookieCache({ now: () => clock })
    const first = cache.get(PORT)
    const payload = cookiePayload(first[0])

    // 尚未进入刷新窗口：命中缓存
    clock = payload.expiresAt - 6 * 60 * 1000
    assert.deepEqual(cache.get(PORT), first, '距过期 6 分钟时仍应命中缓存')

    // 进入刷新窗口（5 分钟内）：重签
    clock = payload.expiresAt - 4 * 60 * 1000
    const refreshed = cache.get(PORT)
    assert.notDeepEqual(refreshed, first, '进入刷新窗口应重签')
    assert.equal(cookiePayload(refreshed[0]).issuedAt, clock - 1000)
  } finally {
    home.restore()
  }
})

test('#140 invalidate：强制重签，且能读到轮换后的新 secret', () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  try {
    const clock = 1_700_000_000_000
    const cache = createDshLoopbackCookieCache({ now: () => clock })
    const before = cache.get(PORT)
    assert.equal(cookieSignatureValid(before[0], SECRET_A), true)

    // 未 invalidate：仍是旧值
    assert.deepEqual(cache.get(PORT), before)

    // 模拟 DSH 轮换 secret 后上游返回 401 → 作废缓存
    writeFileSync(join(home.dir, '.credentials.yaml'), cookiesYaml(SECRET_B))
    cache.invalidate(PORT)
    const after = cache.get(PORT)
    assert.equal(cookieSignatureValid(after[0], SECRET_B), true, 'invalidate 后必须用新 secret 重签')
    assert.equal(cookieSignatureValid(after[0], SECRET_A), false)
  } finally {
    home.restore()
  }
})

test('#140 无关 401 不作废缓存：密钥未轮换时继续复用同一枚 cookie', () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  try {
    const clock = 1_700_000_000_000
    const cache = createDshLoopbackCookieCache({ now: () => clock })
    const cached = cache.get(PORT)
    const value = cached[0].slice(cached[0].indexOf('=') + 1)

    // 模拟 /connect 匿名路由或业务层返回 401：密钥未变，不应重签
    assert.equal(cache.invalidateIfRejected(PORT, value), false, '密钥未轮换时不得作废缓存')
    assert.deepEqual(cache.get(PORT), cached, '缓存应继续命中，cookie 保持不变')
  } finally {
    home.restore()
  }
})

test('#140 并发旧 cookie 的迟到 401 不误清新缓存', () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  try {
    let clock = 1_700_000_000_000
    const cache = createDshLoopbackCookieCache({ now: () => clock })
    const first = cache.get(PORT)
    const firstValue = first[0].slice(first[0].indexOf('=') + 1)

    // 密钥轮换 + 旧 cookie 的 401：作废并重签
    writeFileSync(join(home.dir, '.credentials.yaml'), cookiesYaml(SECRET_B))
    assert.equal(cache.invalidateIfRejected(PORT, firstValue), true)
    const second = cache.get(PORT)
    const secondValue = second[0].slice(second[0].indexOf('=') + 1)
    assert.notEqual(secondValue, firstValue)

    // 另一个并发请求仍带着旧 cookie，其 401 迟到：不得清掉刚签出的新缓存
    clock += 5000
    assert.equal(cache.invalidateIfRejected(PORT, firstValue), false, '旧 cookie 的迟到 401 必须被忽略')
    assert.deepEqual(cache.get(PORT), second, '新缓存必须保留')
  } finally {
    home.restore()
  }
})

test('#140 401 读密钥按间隔节流：洪泛下不会反复读凭据文件', () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  try {
    let clock = 1_700_000_000_000
    let reads = 0
    const env = { readFileSync: (p, enc) => { reads += 1; return readFileSync(p, enc) } }
    const cache = createDshLoopbackCookieCache({ now: () => clock })
    const cached = cache.get(PORT, env)
    const value = cached[0].slice(cached[0].indexOf('=') + 1)
    const readsAfterMint = reads

    for (let i = 0; i < 20; i++) cache.invalidateIfRejected(PORT, value, env)
    assert.equal(reads, readsAfterMint + 1, '1 秒内多次 401 只应读一次凭据文件')

    clock += 2000
    cache.invalidateIfRejected(PORT, value, env)
    assert.equal(reads, readsAfterMint + 2, '超过间隔后允许再读一次')
  } finally {
    home.restore()
  }
})

test('#140 凭据缺失不缓存空结果：凭据文件出现后下一请求即可恢复', () => {
  const home = withDshHome(null)
  try {
    const cache = createDshLoopbackCookieCache({ now: () => 1_700_000_000_000 })
    assert.deepEqual(cache.get(PORT), [])
    assert.equal(cache.size(), 0, '空结果不得进入缓存')

    writeFileSync(join(home.dir, '.credentials.yaml'), cookiesYaml(SECRET_A))
    const recovered = cache.get(PORT)
    assert.equal(recovered.length, 2, '凭据就绪后应能签出两枚候选 cookie')
    assert.equal(cookieSignatureValid(recovered[0], SECRET_A), true)
  } finally {
    home.restore()
  }
})

test('#140 ProxyServer 装配级：连续多个代理请求注入同一枚 cookie（同一 fingerprint）', async () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  const seen = []
  const backend = createServer((req, res) => {
    seen.push(req.headers.cookie || '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port

  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(), config: { enabled: false } })
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info() {}, warn() {}, error() {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    for (let i = 0; i < 8; i++) {
      const res = await doRequest({ host: '127.0.0.1', port: proxyPort, path: `/api/x${i}`, method: 'GET' })
      assert.equal(res.statusCode, 200)
    }

    const [officialName] = dshAuthCookieNames(backendPort)
    const injectedValues = seen.map((header) => {
      const segment = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${officialName}=`))
      return segment ? segment.slice(officialName.length + 1) : ''
    })
    assert.equal(injectedValues.filter(Boolean).length, 8, '每个请求都应注入 cookie')
    assert.equal(new Set(injectedValues).size, 1, '8 个请求必须共用同一枚 cookie（同一 fingerprint，宿主不再每请求落一条）')
  } finally {
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
    home.restore()
  }
})

test('#140 上游 401 后缓存作废：下一请求重新读取凭据并签发（secret 轮换可自愈）', async () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  const seen = []
  let rejectFirst = true
  const backend = createServer((req, res) => {
    seen.push(req.headers.cookie || '')
    if (rejectFirst) {
      rejectFirst = false
      // 模拟宿主轮换了 secret / 拒绝了旧 cookie
      writeFileSync(join(home.dir, '.credentials.yaml'), cookiesYaml(SECRET_B))
      res.writeHead(401, { 'Content-Type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port

  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(), config: { enabled: false } })
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info() {}, warn() {}, error() {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    const [officialName] = dshAuthCookieNames(backendPort)
    const first = await doRequest({ host: '127.0.0.1', port: proxyPort, path: '/api/a', method: 'GET' })
    assert.equal(first.statusCode, 401)
    const second = await doRequest({ host: '127.0.0.1', port: proxyPort, path: '/api/b', method: 'GET' })
    assert.equal(second.statusCode, 200)

    const valueOf = (header) => {
      const segment = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${officialName}=`))
      return segment ? segment.slice(officialName.length + 1) : ''
    }
    const v1 = valueOf(seen[0])
    const v2 = valueOf(seen[1])
    assert.notEqual(v2, v1, '401 后应作废缓存并重签')
    assert.equal(cookieSignatureValid(v1, SECRET_A), true, '首个请求用旧 secret 签发')
    assert.equal(cookieSignatureValid(v2, SECRET_B), true, '重签必须读到轮换后的新 secret')
  } finally {
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
    home.restore()
  }
})

test('#140 /connect 等无关 401 不得触发重签风暴（修复前会被用来绕过缓存）', async () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  const seen = []
  const backend = createServer((req, res) => {
    seen.push({ path: req.url, cookie: req.headers.cookie || '' })
    if (req.url.startsWith('/connect')) {
      // DSH 的 /connect 是匿名路由：缺 launch token 时同样返回 401，
      // 但与注入的 loopback cookie 无关。
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('dsh web authentication required; reopen the URL printed by dsh web.\n')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port

  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(), config: { enabled: false } })
  const warnings = []
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info() {}, warn: (m) => warnings.push(String(m)), error() {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    // 正常请求与 /connect 401 交替，模拟攻击者反复触发重签
    for (let i = 0; i < 4; i++) {
      const ok = await doRequest({ host: '127.0.0.1', port: proxyPort, path: `/api/x${i}`, method: 'GET' })
      assert.equal(ok.statusCode, 200)
      const bad = await doRequest({ host: '127.0.0.1', port: proxyPort, path: '/connect', method: 'GET' })
      assert.equal(bad.statusCode, 401)
    }

    const [officialName] = dshAuthCookieNames(backendPort)
    const values = seen
      .filter((entry) => entry.path.startsWith('/api/'))
      .map((entry) => {
        const segment = entry.cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${officialName}=`))
        return segment ? segment.slice(officialName.length + 1) : ''
      })
    assert.equal(values.filter(Boolean).length, 4)
    assert.equal(new Set(values).size, 1, '无关 401 不得让正常请求重新签发（否则账本会再次膨胀）')
    assert.equal(
      warnings.filter((m) => m.includes('拒绝了注入的 loopback 会话 cookie')).length,
      0,
      '无关 401 不得打出「loopback cookie 被拒」告警（会占用一次性告警位、误导排障）',
    )
  } finally {
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
    home.restore()
  }
})

test('#140 WebSocket 转发与 HTTP 共用同一枚缓存 cookie', async () => {
  const home = withDshHome(cookiesYaml(SECRET_A))
  const cookies = []
  const backend = createServer((req, res) => {
    cookies.push(req.headers.cookie || '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  backend.on('upgrade', (req, socket) => {
    cookies.push(req.headers.cookie || '')
    socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    socket.destroy()
  })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port

  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(), config: { enabled: false } })
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info() {}, warn() {}, error() {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    await doRequest({ host: '127.0.0.1', port: proxyPort, path: '/api/prime', method: 'GET' })
    for (let i = 0; i < 3; i++) await rawUpgrade(proxyPort, `/ws${i}`)

    const [officialName] = dshAuthCookieNames(backendPort)
    const values = cookies.map((header) => {
      const segment = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${officialName}=`))
      return segment ? segment.slice(officialName.length + 1) : ''
    })
    assert.equal(values.filter(Boolean).length, cookies.length, 'HTTP 与 WS 请求都应注入 cookie')
    assert.equal(new Set(values).size, 1, 'WS 升级必须复用 HTTP 路径签出的同一枚 cookie')
  } finally {
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
    home.restore()
  }
})
