// client/client.js 是入库产物。此前只有 CI（ubuntu + node 22）会在构建后
// 用 git diff 校验同步性，本地 npm test 只有在恰好改到某条文本断言时才报错。
// 这会让“改了源码忘了打包”在本地漏过，因此把完整同步性检查并入 npm test。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildClientBundle } from '../client/build.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test(
  'client/client.js 与 client/index.js 的构建结果逐字一致',
  { skip: process.platform === 'win32' && 'CI 已在 ubuntu 上比对，Windows 跳过字节级比对' },
  async () => {
    const expected = readFileSync(resolve(repoRoot, 'client/client.js'), 'utf8')
    const actual = await buildClientBundle({ minify: false })
    assert.equal(
      actual,
      expected,
      'client/client.js 不是最新构建产物；请运行 npm run build:client 后重新提交',
    )
  },
)
