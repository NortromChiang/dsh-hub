import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { injectDshWebTransportOwnership } from '../data/build/dist/host/index-injection.js'

/** 启动页在文档里执行脚本行；这里用 vm 复现页面侧的赋值结果。 */
function runScripts(table: readonly unknown[], sandbox: Record<string, unknown>): void {
  for (const entry of table) {
    if (typeof entry !== 'object' || entry === null) continue
    if ((entry as { kind?: unknown }).kind !== 'script') continue
    runInNewContext(String((entry as { text?: unknown }).text), sandbox)
  }
}

function transportRows(table: readonly unknown[]): unknown[] {
  return table.filter((entry) => typeof entry === 'object' && entry !== null && (entry as { name?: unknown }).name === '__DSH_TRANSPORT__')
}

test('没有既有 Transport 时用脚本行声明 Host 所有权，不追加同名全局', () => {
  const table: unknown[] = []

  injectDshWebTransportOwnership(table)

  assert.deepEqual(transportRows(table), [], '不得追加 __DSH_TRANSPORT__ 全局行')
  const sandbox: Record<string, unknown> = {}
  runScripts(table, sandbox)
  assert.equal((sandbox.__DSH_TRANSPORT__ as { ownsHost?: unknown } | undefined)?.ownsHost, true)
  assert.deepEqual(Object.keys(sandbox.__DSH_TRANSPORT__ as object), ['ownsHost', 'fetch', 'reconnect', 'close', 'streamBaseUrl', 'rpc', 'openStream', 'loadBundle'])
  assert.equal(typeof (sandbox.__CODINGNS4DSH_PREBOOT_SHIM__ as { getState: () => string }).getState, 'function')
})

test('表里已有 __DSH_TRANSPORT__ 全局行时仍然注入 preboot shim', () => {
  const table: unknown[] = [{ kind: 'global', name: '__DSH_TRANSPORT__', value: { ownsHost: true } }]

  injectDshWebTransportOwnership(table)

  const shimRows = table.filter((entry) => typeof (entry as { text?: unknown }).text === 'string' && String((entry as { text: string }).text).includes('__CODINGNS4DSH_PREBOOT_SHIM__'))
  assert.equal(shimRows.length, 1, '有同名全局行时必须照样注入 shim，否则页面只会显示 not-installed')
  // 再跑一次不能重复注入同一个 shim 行。
  injectDshWebTransportOwnership(table)
  const again = table.filter((entry) => typeof (entry as { text?: unknown }).text === 'string' && String((entry as { text: string }).text).includes('__CODINGNS4DSH_PREBOOT_SHIM__'))
  assert.equal(again.length, 1)
})

test('Desktop Transport 保留 streamBaseUrl 并补充 Host 所有权', () => {
  const desktopTransport = {
    fetch: () => Promise.resolve(new Response()),
    streamBaseUrl: 'dsh-app://app',
  }
  const table: unknown[] = [{ kind: 'global', name: '__DSH_TRANSPORT__', value: desktopTransport }]

  injectDshWebTransportOwnership(table)

  assert.equal((table[0] as { value: { streamBaseUrl?: unknown; ownsHost?: unknown } }).value.streamBaseUrl, 'dsh-app://app')
  assert.equal((table[0] as { value: { ownsHost?: unknown } }).value.ownsHost, true)

  const sandbox: Record<string, unknown> = { __DSH_TRANSPORT__: { fetch: desktopTransport.fetch, streamBaseUrl: 'dsh-app://app' } }
  runScripts(table, sandbox)
  const merged = sandbox.__DSH_TRANSPORT__ as { fetch?: unknown; streamBaseUrl?: unknown; ownsHost?: unknown }
  // fetch 被 shim 包装后不再是同一个函数引用，但必须仍然委派到原实现。
  assert.equal(typeof merged.fetch, 'function')
  assert.equal(merged.streamBaseUrl, 'dsh-app://app')
  assert.equal(merged.ownsHost, true)
})

test('Desktop 壳存在且尚未登记 Transport 时由 shim 提供 facade，但不伪造基址', () => {
  const table: unknown[] = []

  injectDshWebTransportOwnership(table)

  const sandbox: Record<string, unknown> = { dshDesktopBoot: {} }
  runScripts(table, sandbox)
  const transport = sandbox.__DSH_TRANSPORT__ as { ownsHost?: unknown; streamBaseUrl?: unknown } | undefined
  assert.equal(transport?.ownsHost, true)
  // 所有权脚本不创建全局行，Shim 用访问器保证 DSH 拿到 facade；Desktop 之后赋值再补 streamBaseUrl。
  assert.equal(transport?.streamBaseUrl, undefined)
  assert.equal((sandbox.__CODINGNS4DSH_PREBOOT_SHIM__ as { getMode: () => string }).getMode(), 'desktop')
})

test('未知 Transport 形状不被覆盖', () => {
  const table: unknown[] = [{ name: '__DSH_TRANSPORT__', value: 'desktop-managed' }]

  injectDshWebTransportOwnership(table)

  assert.deepEqual(table[0], { name: '__DSH_TRANSPORT__', value: 'desktop-managed' })

  const sandbox: Record<string, unknown> = { __DSH_TRANSPORT__: 'desktop-managed' }
  runScripts(table, sandbox)
  assert.equal(sandbox.__DSH_TRANSPORT__, 'desktop-managed')
})
