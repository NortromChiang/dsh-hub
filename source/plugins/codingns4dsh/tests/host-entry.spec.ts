import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SUPPORTED_DSH_VERSION } from '../data/build/dist/shared/index.js'
import { apply } from '../data/build/dist/host/index.js'
import { CodingNsConfigSchema } from '../data/build/dist/host/settings.js'

test('published Host entries load without React or React DOM', () => {
  const entries = ['../data/build/dist/index.js', '../data/build/dist/host/index.js']
    .map(entry => new URL(entry, import.meta.url).href)
  const script = `
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (/^react(?:-dom)?(?:\\/|$)/.test(specifier)) {
          throw Object.assign(new Error('Cannot find package ' + specifier), { code: 'ERR_MODULE_NOT_FOUND' })
        }
        return nextResolve(specifier, context)
      },
    })
    for (const entry of ${JSON.stringify(entries)}) {
      const host = await import(entry)
      assert.equal(typeof host.apply, 'function')
      await host.apply()
    }
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8', timeout: 30_000,
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
})

test('Host entry 可以加载并卸载且不创建资源', async () => {
  await assert.doesNotReject(() => apply())
})

async function mountSubscriptionHost(options: { rejectLegacyEvents?: boolean } = {}) {
  const tasks: Promise<unknown>[] = []
  const routes = new Set<string>()
  const disposers: Array<() => void | Promise<void>> = []
  const events = new Map<string, (...args: unknown[]) => void>()
  const effects = new Map<string, () => () => void | Promise<void>>()
  const register = ({ path }: { path: string }) => {
    assert.ok(!routes.has(path), path)
    routes.add(path)
    return () => { routes.delete(path) }
  }
  let reads = 0
  const config = CodingNsConfigSchema({ modules: { cliAdapters: false } } as never)
  const ctx = {
    fiber: { config: { get: () => { reads++; return config.get() } } },
    inject(dependencies: string[], callback: (context: unknown) => Promise<void>) {
      if (!dependencies.includes('settings')) return
      tasks.push(callback({
        fiber: { get config() { throw new Error('child fiber has no settings') } },
        settings: {
          describe: () => [],
          ...(options.rejectLegacyEvents ? { on: () => { throw new Error('legacy events unavailable') } } : {}),
        },
        connection: { fetch: { register } },
        webServer: { register },
        on(name: string, handler: (...args: unknown[]) => void) {
          events.set(name, handler)
          return () => events.delete(name)
        },
        emit() {}, get() { return undefined },
        effect(setup: () => () => void, label: string) { effects.set(label, setup) },
      }))
    },
  }
  const saved = process.env.DSH_RUNTIME_VERSION
  try {
    process.env.DSH_RUNTIME_VERSION = SUPPORTED_DSH_VERSION
    await apply(ctx as unknown as Context)
    await Promise.all(tasks)
  } finally {
    if (saved === undefined) delete process.env.DSH_RUNTIME_VERSION
    else process.env.DSH_RUNTIME_VERSION = saved
  }
  for (const [name, setup] of effects) {
    if (name !== 'codingns4dsh: feature activation') disposers.push(setup())
  }
  return { reads, routes, events, effects, async dispose() { for (const fn of disposers.reverse()) await fn() } }
}

test('Host 装配从入口 Fiber 读取配置，不读取注入子 Fiber 的空配置', async () => {
  const host = await mountSubscriptionHost()
  try {
    assert.ok(host.reads > 0)
    assert.ok(host.effects.has('codingns4dsh: feature activation'))
    const globals: unknown[] = []
    host.events.get('webserver/index-inject')!(globals)
    assert.equal(globals.length, 1)
    assert.ok(host.routes.has('/codingns'))
  } finally { await host.dispose() }
  assert.equal(host.routes.size, 0)
  assert.equal(host.events.has('settings/document-updated'), false)
})

test('an unavailable legacy event source does not prevent Hub RPC registration', async () => {
  const host = await mountSubscriptionHost({ rejectLegacyEvents: true })
  try {
    assert.ok(host.routes.has('/codingns'))
    assert.ok(host.routes.has('/api/codingns/cli/models'))
    assert.ok(host.events.has('settings/document-updated'))
  } finally { await host.dispose() }
  assert.equal(host.routes.size, 0)
})

test('订阅版首次加载和重载均保留原生会话读取与既有包装，不改写历史', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codingns-host-hmr-'))
  const previousVersion = process.env.DSH_RUNTIME_VERSION
  process.env.DSH_RUNTIME_VERSION = SUPPORTED_DSH_VERSION
  try {
    const directory = join(root, '_no-cwd', 'legacy')
    mkdirSync(directory, { recursive: true })
    const log = join(directory, 'session.v3.jsonl')
    const source = [
      { type: 'session', version: 3 },
      { type: 'tool/call', seq: 0, data: { callId: 'one', name: 'read', arguments: '{}', turn: 1, step: 1 } },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n'
    writeFileSync(log, source)
    const original = async (id?: string) => {
      if (id === 'legacy') assert.equal(readFileSync(log, 'utf8'), source)
      return 'opened'
    }
    const persistence = { root, open: original }
    const disposers: Array<() => void> = []
    const tasks: Promise<unknown>[] = []
    const ctx = {
      inject(dependencies: string[], callback: (context: unknown) => Promise<void>) {
        if (!dependencies.includes('sessionPersistence')) return
        tasks.push(callback({
          get: (name: string) => name === 'sessionPersistence' ? persistence : undefined,
          effect(factory: () => () => void) { disposers.push(factory()) },
        }))
      },
    }
    await apply(ctx as unknown as Context)
    await Promise.all(tasks)
    assert.equal(persistence.open, original)
    assert.equal(readFileSync(log, 'utf8'), source, '插件启动不能全量修复历史日志')
    assert.equal(await persistence.open(), 'opened')
    assert.equal(readFileSync(log, 'utf8'), source, '未知 open 参数不能退回全量扫描')
    assert.equal(await persistence.open('legacy'), 'opened')
    for (const dispose of disposers.splice(0).reverse()) dispose()
    assert.equal(persistence.open, original)

    const previousOpen = persistence.open
    const newer = async () => `newer:${await previousOpen()}`
    persistence.open = newer
    await apply(ctx as unknown as Context)
    await Promise.all(tasks)
    for (const dispose of disposers.splice(0).reverse()) dispose()
    assert.equal(persistence.open, newer)
    assert.equal(await persistence.open('legacy'), 'newer:opened')
    assert.equal(readFileSync(log, 'utf8'), source)
  } finally {
    if (previousVersion === undefined) delete process.env.DSH_RUNTIME_VERSION
    else process.env.DSH_RUNTIME_VERSION = previousVersion
    rmSync(root, { recursive: true, force: true })
  }
})
