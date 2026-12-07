// issue #128：微信 iLink 请求不得手写 Content-Length
//
// 背景：`lib/wechat/gateway.js` 的 requestHeaders() 曾显式设置
//   'Content-Length': String(Buffer.byteLength(body))
// undici 各版本对此容忍度不一致：Node v24.14.0 / undici 7.21.0 直接抛
// `UND_ERR_INVALID_ARG: invalid content-length header`（TCP 都还没建立），
// Node v22.22.1 / undici 6.23 放行。用户升级 Node 后表现为
// 「微信收发全断、面板卡在重连中，只有重启 DSH 才恢复」。
//
// 本文件锁四件事：
//   ① 请求头里不得出现 Content-Length（交给 fetch 自己算）；
//   ② fetch 失败必须把 error.cause 带进消息，而不是只留一句 `fetch failed`；
//   ③ 自愈：连续 ret=-1 后清空 syncBuf；成功一次即清零计数；
//   ④ restart() 重置 syncBuf（面板「重新连接」不再复用坏游标）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const gatewaySrc = readFileSync(resolve(repoRoot, 'lib/wechat/gateway.js'), 'utf8')

test('#128 requestHeaders 不再手写 Content-Length（交给 undici 自行计算）', () => {
  // 注释里提到该头是允许的（说明为什么不能写），但**代码**里不得出现这个头名
  const codeOnly = gatewaySrc
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
    .join('\n')
  assert.doesNotMatch(codeOnly, /['"]Content-Length['"]\s*:/, '不得在请求头里手写 Content-Length')
  // 反证：必须确实还存在 fetch POST 路径（避免"把头删了顺带把请求也删了"式假修复）
  assert.match(gatewaySrc, /headers:\s*requestHeaders\(token\)/, 'POST 仍应走 requestHeaders')
})

test('#128 fetch 失败必须展开 error.cause，而不是只暴露 "fetch failed"', () => {
  assert.match(gatewaySrc, /function describeFetchError\(/, '需要 describeFetchError 辅助')
  assert.match(gatewaySrc, /cause\.code/, '需读取 cause.code')
  assert.match(gatewaySrc, /wrapped\.cause\s*=\s*cause/, '需保留原始 cause 供上层排查')
  // POST 与 GET 两条路径都要接上
  const uses = gatewaySrc.match(/throw describeFetchError\(/g) ?? []
  assert.ok(uses.length >= 2, `POST/GET 两条路径都应展开 cause（当前 ${uses.length} 处）`)
})

test('#128 必须有 HTTP 状态错误不被误包装（保持 httpStatus 语义）', () => {
  assert.match(gatewaySrc, /if \(error\.httpStatus !== undefined\) return error/,
    'HTTP 状态错误要原样返回，调用方依赖 httpStatus 判定 403 独占锁')
})

test('#128 游标失效自愈：连续 ret=-1 后清空 syncBuf', () => {
  assert.match(gatewaySrc, /const STALE_CURSOR_RET = -1/, '需要具名常量而非裸 -1')
  assert.match(gatewaySrc, /const STALE_CURSOR_RESET_THRESHOLD = \d+/, '阈值需具名')
  assert.match(gatewaySrc, /consecutiveStaleCursor \+= 1/, '需累计连续失效次数')
  assert.match(gatewaySrc, /this\.syncBuf = ''/, '达到阈值后必须清空游标')
  // 成功路径必须清零，否则偶发抖动会累积成误清
  assert.match(gatewaySrc, /consecutiveStaleCursor = 0/, '成功一次即应清零计数')
})

test('#128 restart() 重置 syncBuf：面板「重新连接」不再复用坏游标', () => {
  const restartBody = gatewaySrc.slice(gatewaySrc.indexOf('async restart()'))
  const head = restartBody.slice(0, 900)
  assert.match(head, /this\.syncBuf = ''/, 'restart 必须重置游标，与"新进程 syncBuf=\'\'"语义一致')
})
