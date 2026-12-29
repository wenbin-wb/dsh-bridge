// test/workspace-environments.test.mjs
// 回归用例：issue #149 —— DSH 0.4 把工作区路径从 workspaces 表迁到 environments 表，
// 通过 defaultEnvironmentId 关联。旧实现只认 ws.path，导致 getRegisteredWorkspaces()
// 返回 []，/sessions 全部退化成「未指定工作区」+ 占位标题。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRegisteredWorkspaces } from '../lib/platform/dsh-storage.js'
import { listSessions } from '../lib/platform/session-catalog.js'

async function withDshHome(fn) {
  const prev = process.env.DSH_HOME
  const root = mkdtempSync(join(tmpdir(), 'dsh-ws-env-'))
  const home = join(root, '.dsh')
  mkdirSync(join(home, 'storages'), { recursive: true })
  process.env.DSH_HOME = home
  try {
    return await fn(home, root)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(root, { recursive: true, force: true })
  }
}

const DIR_ENV = {
  resources: [{ kind: 'dir', path: '/work/project' }],
  createdAt: 10,
  updatedAt: 20,
}

test('issue #149：内存 registry 0.4 形状（defaultEnvironmentId + environments）可解析工作区路径', async () => {
  const ctx = {
    workspaceRegistry: {
      archivedSessionIds: [],
      environments: { 'env-1': DIR_ENV },
      list: async () => [{
        id: 'ws-1',
        title: '项目工作区',
        defaultEnvironmentId: 'env-1',
        sessionIds: ['s1', 's2'],
      }],
    },
    sessionProjCache: {
      s1: { rows: { title: { val: '缓存标题1' } } },
      s2: { identity: { createdAt: 123 }, rows: { title: { val: '缓存标题2' } } },
    },
    sessions: { list: () => [] },
    sessionPersistence: {
      list: async () => [],
      load: async () => { throw new Error('标题应直接来自缓存，不应回退 load') },
    },
  }

  const workspaces = await getRegisteredWorkspaces(ctx)
  assert.deepEqual(workspaces, [{
    id: 'ws-1',
    path: '/work/project',
    title: '项目工作区',
    sessionIds: ['s1', 's2'],
  }])

  const sessions = await listSessions({ ctx, activeSessionId: null })
  assert.deepEqual(
    sessions.map((s) => [s.id, s.cwd, s.workspaceTitle, s.title]),
    [
      ['s1', '/work/project', '项目工作区', '缓存标题1'],
      ['s2', '/work/project', '项目工作区', '缓存标题2'],
    ],
  )
})

test('issue #149：内存 registry 在 workspace 上直接展开 environment/environments 时也能解析', async () => {
  const ctx = {
    workspaceRegistry: {
      archivedSessionIds: [],
      list: async () => [
        {
          id: 'ws-direct',
          title: '直接环境',
          environment: { resources: [{ kind: 'dir', path: '/work/direct' }] },
          sessionIds: [],
        },
        {
          id: 'ws-map',
          title: '环境映射',
          defaultEnvironmentId: 'e-map',
          environments: { 'e-map': DIR_ENV },
          sessionIds: [],
        },
      ],
    },
    sessionProjCache: {},
    sessions: { list: () => [] },
    sessionPersistence: { list: async () => [] },
  }

  const workspaces = await getRegisteredWorkspaces(ctx)
  assert.deepEqual(
    workspaces.map((w) => [w.id, w.path, w.title]),
    [
      ['ws-direct', '/work/direct', '直接环境'],
      ['ws-map', '/work/project', '环境映射'],
    ],
  )
})

test('issue #149：workspace.json 0.4 形状通过 tables.environments 解析路径（无内存 registry 时）', async () => {
  await withDshHome(async (home) => {
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      global: { workspaceIds: ['ws-file'] },
      tables: {
        workspaces: {
          'ws-file': {
            title: '文件工作区',
            defaultEnvironmentId: 'env-file',
            sessionIds: ['f1'],
            createdAt: 1,
            updatedAt: 2,
          },
        },
        environments: {
          'env-file': {
            resources: [{ kind: 'dir', path: '/work/from-file' }],
            createdAt: 1,
            updatedAt: 2,
          },
        },
      },
    }))

    const workspaces = await getRegisteredWorkspaces({})
    assert.deepEqual(workspaces, [{
      id: 'ws-file',
      path: '/work/from-file',
      title: '文件工作区',
      sessionIds: ['f1'],
    }])
  })
})

test('issue #149：旧结构（workspace.path）保持兼容，不因兼容 0.4 而回归', async () => {
  const ctx = {
    workspaceRegistry: {
      archivedSessionIds: [],
      list: async () => [{ id: 'ws-old', path: '/work/legacy', title: '旧工作区', sessionIds: ['old1'] }],
    },
    sessionProjCache: {},
    sessions: { list: () => [] },
    sessionPersistence: { list: async () => [] },
  }

  const workspaces = await getRegisteredWorkspaces(ctx)
  assert.deepEqual(workspaces, [{
    id: 'ws-old',
    path: '/work/legacy',
    title: '旧工作区',
    sessionIds: ['old1'],
  }])
})

test('issue #149：降级分支的会话标题使用 sessionProjCache 兜底，不再退化为占位文案', async () => {
  const ctx = {
    workspaceRegistry: { archivedSessionIds: [], list: async () => [] },
    sessionProjCache: {
      live1: { rows: { title: { val: '缓存里的活跃标题' } } },
      cold1: { rows: { title: { val: '缓存里的冷标题' } } },
    },
    sessions: {
      list: () => [{ id: 'live1', header: { createdAt: 7, cwd: '/work/plain' } }],
    },
    sessionPersistence: {
      list: async () => [{ header: { id: 'cold1', createdAt: 42, cwd: '/work/plain' } }],
    },
  }

  const sessions = await listSessions({ ctx, activeSessionId: null })
  assert.deepEqual(
    sessions.map((s) => [s.id, s.title, s.workspaceTitle]),
    [
      ['live1', '缓存里的活跃标题', '未指定工作区'],
      ['cold1', '缓存里的冷标题', '未指定工作区'],
    ],
  )
})