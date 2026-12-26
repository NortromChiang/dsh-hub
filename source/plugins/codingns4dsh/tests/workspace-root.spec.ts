import assert from 'node:assert/strict'
import test from 'node:test'
import { listWorkspaceRoots, resolveWorkspaceRoot } from '../data/build/dist/host/workspace-root.js'

function context(registry: unknown) {
  return {
    get(name: string) {
      if (name !== 'workspaceRegistry') return undefined
      return registry
    },
  }
}

test('工作区根目录优先用 registry.get，不依赖终端缓存', () => {
  const registry = {
    get(id: string) {
      return id === 'ws-1' ? { id: 'ws-1', path: '/work/repo' } : undefined
    },
    list() {
      throw new Error('PeerHost Git 不能靠 list 抛错时失败')
    },
  }
  assert.equal(resolveWorkspaceRoot(context(registry), 'ws-1'), '/work/repo')
  assert.equal(resolveWorkspaceRoot(context(registry), 'missing'), null)
})

test('DSH Workspace 实体用 id 与 path getter 解析根目录', () => {
  class WorkspaceEntity {
    readonly id = '00000000-0000-4000-8000-000000000709'
    get path() { return '/fixture-users/dev/project' }
  }
  const entity = new WorkspaceEntity()
  const registry = {
    list: () => [entity],
  }
  assert.equal(resolveWorkspaceRoot(context(registry), entity.id), '/fixture-users/dev/project')
  assert.deepEqual(listWorkspaceRoots(context(registry)), ['/fixture-users/dev/project'])
})

test('follow 视图用 workspaceId/key 与 cwd 解析根目录', () => {
  const registry = {
    list: () => [
      { workspaceId: 'view-a', cwd: '/remote/a' },
      { key: 'view-b', directory: '  /remote/b  ' },
    ],
  }
  assert.equal(resolveWorkspaceRoot(context(registry), 'view-a'), '/remote/a')
  assert.equal(resolveWorkspaceRoot(context(registry), 'view-b'), '/remote/b')
})

test('Registry 缺失、get 抛错或路径非字符串时返回不可用', () => {
  assert.equal(resolveWorkspaceRoot({ get: () => undefined }, 'ws'), null)
  assert.equal(resolveWorkspaceRoot({ get() { throw new Error('without inject') } }, 'ws'), null)
  assert.equal(resolveWorkspaceRoot(context({
    get() { throw new Error('get failed') },
    list: () => [{ id: 'ws', path: 12 }],
  }), 'ws'), null)
  assert.deepEqual(listWorkspaceRoots({ get() { throw new Error('without inject') } }), [])
})

test('DSH 0.4 root follows only a matching environment and never a stale fallback', () => {
  const row = { id: 'a', defaultEnvironmentId: 'e' }
  const dir = { kind: 'dir', path: '/project' }
  const env = { id: 'e', resources: [dir] }
  const registry = {
    get: () => row,
    list: () => [{ id: 'a', path: '/stale' }],
    environments: { get: (key: string) => key === 'e' ? env : undefined },
  }
  const ctx = context(registry)
  assert.equal(resolveWorkspaceRoot(ctx, 'a'), '/project')
  assert.equal(resolveWorkspaceRoot(ctx, 'b'), null)
  env.id = 'wrong'
  assert.equal(resolveWorkspaceRoot(ctx, 'a'), null)
  env.id = 'e'
  for (const resources of [[], [dir, dir], [{ ...dir, path: './project' }], [{ ...dir, kind: 'file' }]]) {
    env.resources = resources
    assert.equal(resolveWorkspaceRoot(ctx, 'a'), null)
  }
  env.resources = [dir]
  assert.deepEqual(listWorkspaceRoots(context({ ...registry, list: () => [row] })), ['/project'])
})
