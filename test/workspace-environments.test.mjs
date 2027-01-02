// 回归用例：issue #149（DSH 0.4 工作区路径迁移到 environments）。
// 必须覆盖宿主真实的 Environments 服务形状：状态在内部表中，记录只能通过
// 原型方法 .get(id) 取得，不能把测试夹具写成 environments[id] 的普通对象。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRegisteredWorkspaces } from '../lib/platform/dsh-storage.js'
import { listSessions, listWorkspaces } from '../lib/platform/session-catalog.js'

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

class Environments {
  constructor(records) {
    this.host = records
  }

  get(id) {
    const record = this.host.get(id)
    return record === undefined ? undefined : { id, resources: record.resources }
  }
}

const dirEnv = (path) => ({
  resources: [{ kind: 'dir', path }],
  createdAt: 10,
  updatedAt: 20,
})

test('issue #149：通过 DSH 0.4 Environments.get(id) 服务解析路径、归组并恢复真实标题', async () => {
  const environments = new Environments(new Map([
    ['env-1', dirEnv('/work/project')],
  ]))
  assert.equal(Object.hasOwn(environments, 'env-1'), false)
  const ctx = {
    workspaceRegistry: {
      archivedSessionIds: [],
      environments,
      list: async () => [{
        id: 'ws-1',
        title: '项目工作区',
        defaultEnvironmentId: 'env-1',
        sessionIds: ['s1', 's2'],
      }],
    },
    sessionProjCache: {
      s1: { rows: { title: { val: '缓存里的活跃标题' } } },
      s2: { rows: { title: { val: '缓存里的冷会话标题' } } },
    },
    sessions: {
      list: () => [{ id: 's1', header: { createdAt: 7, cwd: '/work/project' }, seq: 3 }],
    },
    sessionPersistence: {
      list: async () => [{ header: { id: 's2', createdAt: 42, cwd: '/work/project' } }],
      load: async () => { throw new Error('已有缓存标题时不应回退读取会话日志') },
    },
  }

  const workspaces = await getRegisteredWorkspaces(ctx)
  assert.deepEqual(workspaces, [{
    id: 'ws-1',
    path: '/work/project',
    title: '项目工作区',
    sessionIds: ['s1', 's2'],
  }])

  const node = { ctx, activeSessionId: null }
  assert.deepEqual(await listWorkspaces(node), [{ title: '项目工作区', path: '/work/project' }])
  const sessions = await listSessions(node)
  assert.deepEqual(
    sessions.map((s) => [s.id, s.cwd, s.workspaceTitle, s.title]),
    [
      ['s1', '/work/project', '项目工作区', '缓存里的活跃标题'],
      ['s2', '/work/project', '项目工作区', '缓存里的冷会话标题'],
    ],
  )
})

test('issue #149：兼容普通对象 / Map 环境表，以及 workspace 上展开的 environment(s)', async () => {
  const ctx = {
    workspaceRegistry: {
      archivedSessionIds: [],
      list: async () => [
        {
          id: 'ws-object',
          title: '直接环境',
          environment: dirEnv('/work/direct'),
          sessionIds: [],
        },
        {
          id: 'ws-inline-map',
          title: '内联映射',
          defaultEnvironmentId: 'e-map',
          environments: { 'e-map': dirEnv('/work/mapped') },
          sessionIds: [],
        },
        {
          id: 'ws-service',
          title: 'Map 服务',
          defaultEnvironmentId: 'env-map',
          sessionIds: [],
        },
      ],
      environments: new Map([
        ['ext', dirEnv('/work/external')],
        ['env-map', dirEnv('/work/map-service')],
      ]),
    },
  }
  const workspaces = await getRegisteredWorkspaces(ctx)
  assert.deepEqual(
    workspaces.map((w) => [w.id, w.path, w.title]),
    [
      ['ws-object', '/work/direct', '直接环境'],
      ['ws-inline-map', '/work/mapped', '内联映射'],
      ['ws-service', '/work/map-service', 'Map 服务'],
    ],
  )
})

test('issue #149：无内存 registry 时，从 workspace.json 的 tables.environments 解析路径', async () => {
  await withDshHome(async (home, root) => {
    const project = join(root, 'project')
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
          'env-file': dirEnv(project),
        },
      },
    }))

    assert.deepEqual(await getRegisteredWorkspaces({}), [{
      id: 'ws-file',
      path: project,
      title: '文件工作区',
      sessionIds: ['f1'],
    }])
    assert.deepEqual(await listWorkspaces({ ctx: {} }), [{ title: '文件工作区', path: project }])
  })
})

test('issue #149：旧结构 workspace.path 保持优先，不受新 environment 字段影响', async () => {
  const ctx = {
    workspaceRegistry: {
      archivedSessionIds: [],
      environments: { 'env-new': dirEnv('/work/new') },
      list: async () => [{
        id: 'ws-old',
        path: '/work/legacy',
        title: '旧工作区',
        defaultEnvironmentId: 'env-new',
        sessionIds: ['old1'],
      }],
    },
  }
  assert.deepEqual(await getRegisteredWorkspaces(ctx), [{
    id: 'ws-old',
    path: '/work/legacy',
    title: '旧工作区',
    sessionIds: ['old1'],
  }])
})

test('issue #149：确实没有工作区时，降级分支仍从投影缓存恢复活跃/冷会话标题', async () => {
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
      load: async () => { throw new Error('已有缓存标题时不应回退读取会话日志') },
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
