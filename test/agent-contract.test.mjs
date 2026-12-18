// 面向智能体的开发规则，凡是能被机器判定的，都在这里固化。
//
// 背景：仓库原有 `.dsh/skills` 文本里混有多条“约定”，其中一些已经过时
// （例如 inject 只允许对象格式、改 Host 必须重启）。可执行的约束留在测试里，
// 文本只保留测试无法表达的判断。这样规则不会随着文档漂移而反向误导实现。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as hostPlugin from '../lib/index.js'
import { BRIDGE_RPC_CHANNEL, BRIDGE_ENDPOINTS } from '../lib/bridge-rpc-constants.js'
import { installBridgeRpc } from '../lib/bridge-rpc.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'))

test('Host 插件导出 name / inject / apply，inject 采用当前 DSH 支持的数组或对象格式', () => {
  assert.equal(typeof hostPlugin.name, 'string')
  assert.ok(hostPlugin.name.length > 0, 'name 不能为空')
  assert.equal(typeof hostPlugin.apply, 'function')

  const { inject } = hostPlugin
  assert.ok(
    Array.isArray(inject) || (inject && typeof inject === 'object'),
    'inject 必须是数组或 { required, optional } 对象（当前 Cordis 两种都支持）',
  )
  const names = Array.isArray(inject)
    ? inject
    : [...(inject.required ?? []), ...(inject.optional ?? [])]
  assert.ok(names.length > 0, 'inject 不能为空')
  for (const name of names) {
    assert.equal(typeof name, 'string', `inject 项必须是字符串：${JSON.stringify(name)}`)
  }
  assert.ok(names.includes('connection'), 'RPC 注册依赖 connection，必须声明在 inject 中')
})

test('package.json 的 DSH bundle / client 清单指向真实文件', () => {
  assert.equal(typeof pkg.dsh?.bundle?.patch, 'string')
  const patchPath = resolve(repoRoot, pkg.dsh.bundle.patch)
  assert.ok(existsSync(patchPath), `dsh.bundle.patch 指向的文件不存在：${pkg.dsh.bundle.patch}`)
  const patch = readFileSync(patchPath, 'utf8')
  assert.ok(patch.includes(pkg.name), 'bundle patch 必须插入本包名对应的插件行')
  assert.ok(Array.isArray(pkg.dsh.client?.inject), 'dsh.client.inject 必须是数组')
  assert.ok(pkg.dsh.client.inject.length > 0, 'dsh.client.inject 不能为空')
})

test('RPC 通道名以 / 开头，端点名表值是唯一非空字符串', () => {
  assert.equal(typeof BRIDGE_RPC_CHANNEL, 'string')
  assert.ok(BRIDGE_RPC_CHANNEL.startsWith('/'), 'RPC 通道名必须以 / 开头')
  const values = Object.values(BRIDGE_ENDPOINTS)
  assert.ok(values.length > 0)
  assert.equal(new Set(values).size, values.length, 'BRIDGE_ENDPOINTS 的值不能重复')
  for (const value of values) {
    assert.equal(typeof value, 'string')
    assert.ok(value.length > 0)
  }
})

test('installBridgeRpc 用共享通道常量注册，并保留 loopback 限制', () => {
  let registered
  const ctx = {
    connection: {
      rpc: {
        handle(channel, handler, options) {
          registered = { channel, handler, options }
          return () => {}
        },
      },
    },
  }
  installBridgeRpc(ctx, {
    service: {},
    authManager: null,
    platformManager: null,
    logger: { info() {}, warn() {}, error() {} },
  })
  assert.ok(registered, 'RPC 通道应完成注册')
  assert.equal(registered.channel, BRIDGE_RPC_CHANNEL)
  assert.equal(registered.channel, '/dsh-bridge')
  assert.deepEqual(registered.options, { authority: 'loopback' })
  assert.equal(typeof registered.handler, 'function')
})

test('服务端 endpoint 分发不得写裸字符串，且引用的端点常量必须存在', () => {
  const source = readFileSync(resolve(repoRoot, 'lib/bridge-rpc.js'), 'utf8')
  const literalCompare = /\bendpoint\s*===?\s*['"`]/.exec(source)
  assert.equal(
    literalCompare,
    null,
    'endpoint 必须与 BRIDGE_ENDPOINTS 常量比较，不能写裸字符串；否则客户端/服务端会漂移',
  )
  const referenced = [...source.matchAll(/BRIDGE_ENDPOINTS\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1])
  const known = new Set(Object.keys(BRIDGE_ENDPOINTS))
  const missing = [...new Set(referenced.filter((name) => !known.has(name)))]
  assert.deepEqual(missing, [], `引用了不存在的端点常量：${missing.join(', ')}`)
})

test('客户端 RPC 调用复用共享端点常量，不写裸字符串', () => {
  const source = readFileSync(resolve(repoRoot, 'client/index.js'), 'utf8')
  assert.match(
    source,
    /from '\.\.\/lib\/bridge-rpc-constants\.js'/,
    '客户端必须从共享常量文件导入通道与端点表',
  )
  const literalCall = /\b(?:rpcCall|authRpcCall)\(\s*['"]|\bconnection\.rpc\.call\(\s*['"]/.exec(source)
  assert.equal(
    literalCall,
    null,
    '客户端 RPC 调用必须使用 BRIDGE_ENDPOINTS 常量，不能写裸字符串',
  )
  const referenced = [...source.matchAll(/BRIDGE_ENDPOINTS\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1])
  const known = new Set(Object.keys(BRIDGE_ENDPOINTS))
  const missing = [...new Set(referenced.filter((name) => !known.has(name)))]
  assert.deepEqual(missing, [], `客户端引用了不存在的端点常量：${missing.join(', ')}`)
})

test('.dsh/skills 下的 Markdown 必须具备 DSH 可发现的 frontmatter', () => {
  const skillsDir = resolve(repoRoot, '.dsh/skills')
  if (!existsSync(skillsDir)) return
  for (const name of readdirSync(skillsDir)) {
    if (!name.endsWith('.md')) continue
    const text = readFileSync(resolve(skillsDir, name), 'utf8')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
    assert.ok(frontmatter, `${name} 缺少 YAML frontmatter，DSH 会静默跳过整个技能`)
    assert.match(frontmatter[1], /^name:\s*[a-z0-9][a-z0-9-]*\s*$/m, `${name} 的 frontmatter.name 必须是 kebab-case`)
    assert.match(frontmatter[1], /^description:\s*\S+/m, `${name} 的 frontmatter.description 不能为空`)
  }
})
