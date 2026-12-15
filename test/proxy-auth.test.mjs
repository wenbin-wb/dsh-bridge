// test/proxy-auth.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProxyServer } from '../lib/index.js'
import { AuthManager } from '../lib/auth/manager.js'
import { dshAuthCookieNames } from '../lib/auth/dsh-native-cookie.js'
import { makeSessionsFile } from './helpers.mjs'

function doRequest(options, postBody) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(options, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body,
        })
      })
    })
    req.on('error', reject)
    if (postBody) req.write(postBody)
    req.end()
  })
}

test('ProxyServer end-to-end authentication: login, token redirect, and cookie protection', async () => {
  // 1. Mock Backend Server
  const backend = createServer((req, res) => {
    if (req.url === '/api/data') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ secretData: 42 }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><head></head><body><h1>Welcome to DSH</h1></body></html>')
  })

  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port

  // 2. AuthManager with custom password & token
  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(),
    config: {
      enabled: true,
      mode: 'token_and_password',
      secretToken: 'dsh_valid_token_xyz',
      allowLoopback: false, // Force auth check on all connections for testing
    },
  })
  await authManager.setPassword('mypassword')

  // 3. ProxyServer
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    // A. Unauthenticated HTML request -> 401 with DSH Login Page
    const resHtml = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/',
      method: 'GET',
      headers: { Accept: 'text/html' },
    })
    assert.equal(resHtml.statusCode, 401)
    assert.ok(resHtml.body.includes('远程安全访问认证'))
    assert.ok(resHtml.body.includes('DeepSeek Harness'))

    // B. Unauthenticated API request -> 401 JSON
    const resApi = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/api/data',
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
    assert.equal(resApi.statusCode, 401)
    assert.ok(resApi.body.includes('unauthorized'))

    // C. POST /__dsh_bridge__/login with WRONG password -> 401 JSON
    const resWrongLogin = await doRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: '/__dsh_bridge__/login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      JSON.stringify({ password: 'wrong' })
    )
    assert.equal(resWrongLogin.statusCode, 401)
    const wrongData = JSON.parse(resWrongLogin.body)
    assert.equal(wrongData.ok, false)
    assert.ok(wrongData.error)

    // D. POST /__dsh_bridge__/login with CORRECT password -> 200 JSON with Set-Cookie
    const resLogin = await doRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        path: '/__dsh_bridge__/login',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      JSON.stringify({ password: 'mypassword' })
    )
    assert.equal(resLogin.statusCode, 200)
    const loginData = JSON.parse(resLogin.body)
    assert.equal(loginData.ok, true)
    const setCookie = resLogin.headers['set-cookie']?.[0]
    assert.ok(setCookie)
    assert.ok(setCookie.includes('dsh_bridge_auth='))

    // Extract cookie value
    const cookieVal = setCookie.split(';')[0]

    // E. Authenticated request using Cookie -> 200 backend HTML
    const resAuth = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/',
      method: 'GET',
      headers: { Cookie: cookieVal, Accept: 'text/html' },
    })
    assert.equal(resAuth.statusCode, 200)
    assert.ok(resAuth.body.includes('Welcome to DSH'))

    // F. Authenticated API request using Cookie -> 200 backend JSON
    const resAuthApi = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/api/data',
      method: 'GET',
      headers: { Cookie: cookieVal, Accept: 'application/json' },
    })
    assert.equal(resAuthApi.statusCode, 200)
    const data = JSON.parse(resAuthApi.body)
    assert.equal(data.secretData, 42)

    // G. Scan QR code with valid ?auth=token -> 302 Redirect to clean URL + Set-Cookie
    const resToken = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/chat?auth=dsh_valid_token_xyz',
      method: 'GET',
    })
    assert.equal(resToken.statusCode, 302)
    assert.equal(resToken.headers['location'], '/chat')
    const tokenCookie = resToken.headers['set-cookie']?.[0]
    assert.ok(tokenCookie)
    assert.ok(tokenCookie.includes('dsh_bridge_auth='))

    // H. PWA Manifest & App Icon API endpoints
    const resManifest = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/manifest.webmanifest',
      method: 'GET',
    })
    assert.equal(resManifest.statusCode, 200)
    const manifestJson = JSON.parse(resManifest.body)
    assert.equal(manifestJson.name, 'DeepSeek Harness')
    assert.equal(manifestJson.display, 'standalone')

    const resPwaIcon = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/__dsh_bridge__/pwa-icon.svg',
      method: 'GET',
    })
    assert.equal(resPwaIcon.statusCode, 200)
    assert.ok(resPwaIcon.body.includes('<svg'))

    // I. Verified HTML head contains mobile viewport and PWA meta tags
    assert.ok(resAuth.body.includes('viewport-fit=cover'))
    assert.ok(resAuth.body.includes('apple-mobile-web-app-capable'))
    assert.ok(resAuth.body.includes('/manifest.webmanifest'))
  } finally {
    await proxy.stop()
    await new Promise((resolve) => backend.close(resolve))
    authManager.dispose()
  }
})

test('issue #28 regression: DSH native origin (dshPort) can read loopback-token cross-origin', async () => {
  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(),
    config: { enabled: true, mode: 'token_and_password', allowLoopback: true },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: 1, // 不实际转发：loopback-token 端点不触碰后端
    authManager,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    allowedOrigins: () => [
      'http://127.0.0.1:3082', 'http://localhost:3082',
      'http://127.0.0.1:3080', 'http://localhost:3080', // issue #28: DSH 原生端口
    ],
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port
  try {
    // 1. 白名单内的 DSH 原生端口 origin：应拿到 adminToken 且 ACAO 回显该 origin
    const okRes = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/__dsh_bridge__/loopback-token',
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:3080' },
    })
    assert.equal(okRes.statusCode, 200)
    assert.equal(okRes.headers['access-control-allow-origin'], 'http://127.0.0.1:3080')
    const okData = JSON.parse(okRes.body)
    assert.equal(okData.ok, true)
    assert.ok(okData.adminToken)
    assert.equal(authManager.validateAdminSession(okData.adminToken), true)

    // 2. 非白名单 origin：issue #76 复核后改为**硬拒绝**——带 Origin 但未获授权时直接 403，
    //    既不签发令牌也不回显 ACAO（不再只依赖浏览器 CORS 拦截这一实现细节）
    const evilRes = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/__dsh_bridge__/loopback-token',
      method: 'POST',
      headers: { Origin: 'http://evil.example' },
    })
    assert.equal(evilRes.statusCode, 403)
    assert.equal(evilRes.headers['access-control-allow-origin'], undefined)
    assert.equal(evilRes.body.includes('adminToken'), false, '未授权来源不得拿到令牌')
  } finally {
    await proxy.stop()
    authManager.dispose()
  }
})

test('ProxyServer gzip session.list 经局域网/CF 入口也剥离（PR #29 补齐所有远程入口）', async () => {
  const { gzipSync } = await import('node:zlib')

  // Backend 返回 gzip 压缩的 session.list（模拟 DSH 默认 gzip）
  const backend = createServer((req, res) => {
    if (req.url.startsWith('/api/session.list')) {
      const payload = JSON.stringify({
        result: { ok: true, value: { items: [
          { id: 'a', projections: { values: { contextHeaders: 'x'.repeat(64), title: 'keep-title' } } },
        ] } },
      })
      const gz = gzipSync(Buffer.from(payload))
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length,
      })
      res.end(gz)
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><head></head><body>ok</body></html>')
  })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port

  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(), config: { enabled: false } })
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    const res = await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/api/session.list',
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
    assert.equal(res.statusCode, 200)
    // 剥离后 body 为明文 JSON（content-encoding 已清除），且大投影字段被移除
    assert.equal(res.headers['content-encoding'], undefined, '剥离后应清除 gzip 标记')
    const j = JSON.parse(res.body)
    assert.equal(j.result.value.items[0].projections.values.contextHeaders, undefined, 'contextHeaders 应被剥离')
    assert.equal(j.result.value.items[0].projections.values.title, 'keep-title', '不应误删其他字段')
  } finally {
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
  }
})

test('ProxyServer 把隧道地址的 Referer 改写为 loopback（保留路径与查询串），非法 Referer 丢弃', async () => {
  const seen = []
  const backend = createServer((req, res) => {
    seen.push({ url: req.url, referer: req.headers.referer, origin: req.headers.origin })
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
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/api/job.status',
      method: 'GET',
      headers: {
        Origin: 'https://dsh.example.com',
        Referer: 'https://dsh.example.com/plugins/novel?tab=jobs#frag',
      },
    })
    await doRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/api/bad',
      method: 'GET',
      headers: { Referer: 'not a url' },
    })

    const authority = `127.0.0.1:${backendPort}`
    assert.equal(seen[0].origin, `http://${authority}`)
    assert.equal(seen[0].referer, `http://${authority}/plugins/novel?tab=jobs`, 'Referer 的 origin 应改写为 loopback')
    assert.equal(seen[1].referer, undefined, '无法解析的 Referer 应被丢弃')
  } finally {
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
  }
})

// ---------------------------------------------------------------------------
// issue #92：loopback 会话 cookie 的注入细节
//
// 宿主读 cookie 是「同名取第一个」，所以浏览器里残留的同名旧 cookie 会遮住
// 代理注入的新值；另外宿主会拒绝超过 cookieMaxAgeDays 的有效期，注入的 cookie
// 由代理缓存复用（issue #140），没必要签 30 天。这里把两条行为固定下来，同时验证
// 诊断日志只在首次出现时各打一条。
// ---------------------------------------------------------------------------

const LOOPBACK_SECRET = Buffer.alloc(32, 9).toString('base64url')
/** 模拟宿主轮换签名密钥后，旧 loopback cookie 被 401 拒绝 */
const ROTATED_SECRET = Buffer.alloc(32, 11).toString('base64url')

function withDshHome(credentialsYaml) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bridge-home-'))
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

function cookiesYaml(secret) {
  return `records:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${secret}\n`
}

test('注入 loopback cookie 时剔除浏览器残留的同名旧 cookie（issue #92）', async () => {
  const home = withDshHome(cookiesYaml(LOOPBACK_SECRET))
  const seen = []
  const backend = createServer((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie })
    // 第一次 401 模拟「宿主轮换了签名密钥，拒绝我们注入的旧 cookie」
    if (seen.length === 1) writeFileSync(join(home.dir, '.credentials.yaml'), cookiesYaml(ROTATED_SECRET))
    res.writeHead(seen.length === 1 ? 401 : 200, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port
  const [name, hostOnlyName] = dshAuthCookieNames(backendPort)

  const infos = []
  const warnings = []
  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(), config: { enabled: false } })
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info: (m) => infos.push(String(m)), warn: (m) => warnings.push(String(m)), error: () => {} },
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  try {
    const staleCookies = `${name}=stale-official; ${hostOnlyName}=stale-host`
    await doRequest({
      host: '127.0.0.1', port: proxyPort, path: '/api/x', method: 'GET',
      headers: { Cookie: `${staleCookies}; theme=dark` },
    })
    await doRequest({
      host: '127.0.0.1', port: proxyPort, path: '/api/y', method: 'GET',
      headers: { Cookie: `${staleCookies}; theme=dark` },
    })

    const segments = seen[0].cookie.split(';').map((s) => s.trim())
    // 两个候选名各注入一条：含端口（官方）与忽略端口（被本地补丁改过的宿主）
    const official = segments.filter((s) => s.startsWith(`${name}=`))
    const hostOnly = segments.filter((s) => s.startsWith(`${hostOnlyName}=`))
    assert.equal(official.length, 1, '官方口径同名 cookie 只应剩一条（旧的被剔除，新的追加）')
    assert.equal(hostOnly.length, 1, '忽略端口口径同样只应剩一条')
    assert.notEqual(official[0], `${name}=stale-official`, '注入的必须是新签的 cookie')
    assert.notEqual(hostOnly[0], `${hostOnlyName}=stale-host`, '两个名字都要换成新值')
    assert.ok(segments.includes('theme=dark'), '其它 cookie 必须原样保留')
    assert.equal(seen[1].cookie.includes('stale-'), false, '后续请求同样不得带回旧值')

    assert.equal(infos.filter((m) => m.includes('已启用 loopback 会话 cookie 注入')).length, 1, '就绪日志只打一次')
    assert.equal(warnings.filter((m) => m.includes('拒绝了注入的 loopback 会话 cookie')).length, 1, '401 告警只打一次')
    assert.ok(warnings.some((m) => m.includes(name)), '告警需带上 cookie 名，便于对照宿主口径')
  } finally {
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
    home.restore()
  }
})

test('凭据缺失时注入不出来，只告警一次、带上凭据路径，并落到诊断文件（issue #92）', async () => {
  const home = withDshHome(null) // 目录存在，但没有 .credentials.yaml
  const diagnosticsPath = join(home.dir, 'diagnostics.log')
  const backend = createServer((req, res) => { res.writeHead(200); res.end('{}') })
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve))
  const backendPort = backend.address().port

  const warnings = []
  const authManager = new AuthManager({ sessionsFile: makeSessionsFile(), config: { enabled: false } })
  const proxy = new ProxyServer({
    localPort: 0,
    targetPort: backendPort,
    authManager,
    logger: { info: () => {}, warn: (m) => warnings.push(String(m)), error: () => {} },
    diagnosticsLogPath: diagnosticsPath,
  })
  await proxy.start()
  const proxyPort = proxy.server.address().port

  // 诊断同时 echo 到 stderr；这里静音，避免测试输出被预期内的一行污染
  const originalConsoleError = console.error
  console.error = () => {}

  try {
    for (const path of ['/api/a', '/api/b']) {
      await doRequest({ host: '127.0.0.1', port: proxyPort, path, method: 'GET', headers: {} })
    }
    const missing = warnings.filter((m) => m.includes('未能生成 loopback 会话 cookie'))
    assert.equal(missing.length, 1, '缺失告警只打一次')
    assert.ok(missing[0].includes(home.dir), '告警需带上解析到的凭据路径')
    assert.ok(missing[0].includes('secretFound=false'))

    const diagnostics = readFileSync(diagnosticsPath, 'utf8')
    assert.match(diagnostics, /未能生成 loopback 会话 cookie/, '诊断必须落到文件，否则用户捞不到（宿主不落盘 logger.info）')
    assert.equal(diagnostics.trim().split('\n').length, 1, '同一状态只落一行')
  } finally {
    console.error = originalConsoleError
    await proxy.stop()
    authManager.dispose()
    await new Promise((resolve) => backend.close(resolve))
    home.restore()
  }
})
