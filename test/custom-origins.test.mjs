// issue #120：自定义允许来源（自有域名反代访问代理端口）
//
// 背景：用户用 Nginx/Caddy 把自有域名反代到 3082 代理端口时，浏览器的 Origin 不在
// 白名单 → WebSocket 升级 403、loopback-token 端点被拒 → 前端报「DSH 无法连接」。
//
// 本文件锁住六件事：
//   ① 合法域名被归一化为 origin 并进入白名单（WebSocket 与 CORS 两条路径都生效）；
//   ② **裸域名**（无协议）不得被 new URL 的默认 base 补全成可信来源；
//   ③ 非 http(s) 协议、`"null"`、`*` 一律拒绝；
//   ④ 带 path/query 的输入被收敛为纯 origin（避免"来源"变成可被子串误判的字符串）；
//   ⑤ 批量输入：非法项逐条丢弃并回报，合法项保留、去重、保序；
//   ⑥ 落盘恢复同样收敛（config.json 可被手工改写）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeCustomOrigin,
  normalizeCustomOrigins,
  restoreCustomOrigins,
  toHttpOrigin,
} from '../lib/index.js'

test('#120 normalizeCustomOrigin：合法域名归一化为 origin', () => {
  assert.equal(normalizeCustomOrigin('https://dsh.example.com'), 'https://dsh.example.com')
  assert.equal(normalizeCustomOrigin('http://dsh.example.com:8443'), 'http://dsh.example.com:8443')
  // 带路径/查询/锚点的输入一律收敛为纯 origin
  assert.equal(normalizeCustomOrigin('https://dsh.example.com/app/index.html'), 'https://dsh.example.com')
  assert.equal(normalizeCustomOrigin('https://dsh.example.com/?q=1#x'), 'https://dsh.example.com')
  // 首尾空白
  assert.equal(normalizeCustomOrigin('  https://dsh.example.com  '), 'https://dsh.example.com')
})

test('#120 normalizeCustomOrigin：裸域名绝不被默认 base 补全成可信来源', () => {
  // toHttpOrigin 内部是 `new URL(String(value))`（**无 base**），裸域名会抛错返回 undefined；
  // 危险的是"有人给它加个 base"——那会把裸域名补全成合法来源。normalizeCustomOrigin
  // 因此在调用前先做绝对性判定，这里锁住这条防线不依赖 toHttpOrigin 的当前实现。
  assert.equal(toHttpOrigin('example.com'), undefined, '前置：toHttpOrigin 对裸域名返回 undefined')
  assert.equal(normalizeCustomOrigin('example.com'), null, '裸域名必须拒绝')
  assert.equal(normalizeCustomOrigin('dsh.example.com:8443'), null, '裸 host:port 必须拒绝')
  assert.equal(normalizeCustomOrigin('//dsh.example.com'), null, '协议相对 URL 必须拒绝')
})

test('#120 normalizeCustomOrigin：危险与非 http(s) 值一律拒绝', () => {
  for (const bad of [
    'null', '*', 'file:///etc/passwd', 'javascript:alert(1)',
    'data:text/html,x', 'ftp://x.example.com', 'chrome-extension://abc',
    '', '   ',
  ]) {
    assert.equal(normalizeCustomOrigin(bad), null, `${JSON.stringify(bad)} 必须拒绝`)
  }
  assert.equal(normalizeCustomOrigin(null), null)
  assert.equal(normalizeCustomOrigin(undefined), null)
})

test('#120 normalizeCustomOrigins：批量去重、保序、逐条回报被丢弃项', () => {
  const { origins, rejected } = normalizeCustomOrigins(
    'https://a.example.com\nhttps://b.example.com\r\nhttps://a.example.com\nnot-a-url\nftp://c.example.com'
  )
  assert.deepEqual(origins, ['https://a.example.com', 'https://b.example.com'], '去重且保序')
  assert.deepEqual(rejected, ['not-a-url', 'ftp://c.example.com'], '被丢弃项逐条回报')
})

test('#120 normalizeCustomOrigins：接受数组与逗号分隔', () => {
  assert.deepEqual(normalizeCustomOrigins(['https://a.example.com']).origins, ['https://a.example.com'])
  assert.deepEqual(normalizeCustomOrigins('https://a.example.com, https://b.example.com').origins,
    ['https://a.example.com', 'https://b.example.com'])
  assert.deepEqual(normalizeCustomOrigins('').origins, [], '空输入返回空数组而非 null')
  assert.deepEqual(normalizeCustomOrigins(null).origins, [])
})

test('#120 restoreCustomOrigins：落盘恢复同样收敛，且不把"未配置"误报为非法', () => {
  assert.deepEqual(restoreCustomOrigins(['https://a.example.com']), { origins: ['https://a.example.com'], invalid: false })
  assert.deepEqual(restoreCustomOrigins([]), { origins: [], invalid: false }, '空数组合法')
  assert.deepEqual(restoreCustomOrigins(undefined), { origins: [], invalid: false }, '未配置不算非法')
  assert.deepEqual(restoreCustomOrigins(['ftp://x']), { origins: [], invalid: true }, '全被丢弃才算非法')
})
