import { credentialFixture } from './fixtures/url-credentials.ts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { AntigravityDriver } from '../data/build/dist/host/cli-adapters/antigravity-driver.js'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { antigravitySubscriptionEnvironment, codexSubscriptionEnvironment } from '../data/build/dist/host/cli-adapters/subscription-launch.js'
import { LanAccessDshProxy, createNodeLanAccessDshRuntime } from '../data/build/dist/host/lan-access-dsh.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import type { CodingNsCliTurnInput } from '../data/build/dist/shared/contracts/cli-adapter.js'
import { DEFAULT_CODINGNS_SETTINGS } from '../data/build/dist/shared/contracts/config.js'

type Reply = { result: unknown } | { error: { code: number; message: string } }
type Request = { id: number; method: string; params?: unknown }

function simulatedProcess(respond: (request: Request) => Reply) {
  const calls: Request[] = []
  const launches: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = []
  const spawn = ((_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    launches.push({ args, env: options.env })
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const process = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr, kill() {
        queueMicrotask(() => {
          process.emit('exit', null, 'SIGTERM')
          process.emit('close', null, 'SIGTERM')
        })
        return true
      },
    })
    stdin.on('data', (data: Buffer) => {
      for (const line of data.toString('utf8').trim().split('\n')) {
        const request = JSON.parse(line) as Request
        if (request.id === undefined) continue
        calls.push(request)
        queueMicrotask(() => stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...respond(request) }) + '\n'))
      }
    })
    return process
  }) as never
  return { calls, launches, spawn }
}

const baseTurn = {
  sessionId: 'a0-offline-sample',
  messages: [],
  prompt: 'A0 offline sample',
  permission: { sandboxMode: 'read-only' as const, approvalPolicy: 'ask' as const },
}

test('the two subscription CLIs select independent proxies without changing the host environment', () => {
  const host = {
    HTTP_PROXY: 'http://127.0.0.1:9999',
    http_proxy: 'http://127.0.0.1:9998',
    ALL_PROXY: 'socks5://127.0.0.1:9997',
    NO_PROXY: '*',
    CODINGNS_CODEX_PROXY: 'http://127.0.0.1:18001',
    CODINGNS_ANTIGRAVITY_PROXY: 'http://127.0.0.1:18002',
  }
  const codex = codexSubscriptionEnvironment(host, '/fixture/codex')
  const agy = antigravitySubscriptionEnvironment(host)
  for (const [environment, proxy] of [[codex, host.CODINGNS_CODEX_PROXY], [agy, host.CODINGNS_ANTIGRAVITY_PROXY]] as const) {
    for (const key of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY']) assert.equal(environment[key], proxy)
    assert.equal(environment.ALL_PROXY, undefined)
    assert.equal(environment.NO_PROXY, 'localhost,127.0.0.1,::1')
    assert.equal(environment.no_proxy, environment.NO_PROXY)
  }
  assert.equal(host.NO_PROXY, '*')
  assert.equal(host.HTTP_PROXY, 'http://127.0.0.1:9999')
  assert.throws(() => antigravitySubscriptionEnvironment({ CODINGNS_ANTIGRAVITY_PROXY: credentialFixture('http://127.0.0.1', 'user', 'password') }), /without credentials/u)
})

test('Codex subscription rejects API key and unknown authentication before thread or model requests', async () => {
  for (const account of [{ type: 'apiKey' }, null]) {
    const { calls, launches, spawn } = simulatedProcess(request => ({
      result: request.method === 'account/read' ? { account, requiresOpenaiAuth: true } : {},
    }))
    const driver = new CodexAppServerDriver({ subscriptionOnly: true, spawn })
    Object.assign(driver, { cachedBinary: 'fixture-codex' })
    try {
      const turn = driver.executeTurn({ ...baseTurn, runtimeEnv: {
        OPENAI_API_KEY: 'fixture-only', OPENAI_BASE_URL: 'https://gateway.invalid',
        CODEX_ACCESS_TOKEN: 'fixture-only', HTTPS_PROXY: 'http://127.0.0.1:1234',
      } })
      await assert.rejects(turn[Symbol.asyncIterator]().next(), /订阅账户无法确认/u)
      assert.deepEqual(calls.map(call => call.method), ['initialize', 'account/read'])
      assert.deepEqual(calls[1]?.params, { refreshToken: false })
      const launch = launches[0]!
      assert.ok(launch.args.includes('model_provider="openai"'))
      assert.ok(launch.args.includes('openai_base_url="https://chatgpt.com/backend-api/codex"'))
      assert.ok(launch.args.includes('chatgpt_base_url="https://chatgpt.com/backend-api/"'))
      assert.equal(launch.env.OPENAI_API_KEY, undefined)
      assert.equal(launch.env.OPENAI_BASE_URL, undefined)
      assert.equal(launch.env.CODEX_ACCESS_TOKEN, undefined)
      assert.equal(launch.env.HTTPS_PROXY, 'http://127.0.0.1:1234')
    } finally {
      driver.dispose()
    }
  }
})

test('Codex subscription rejects a prior gateway-bound thread before resuming or prompting', async () => {
  const { calls, spawn } = simulatedProcess(request => ({
    result: request.method === 'account/read'
      ? { account: { type: 'chatgpt' }, requiresOpenaiAuth: true }
      : request.method === 'thread/read' ? { thread: { modelProvider: 'relay' } } : {},
  }))
  const driver = new CodexAppServerDriver({ subscriptionOnly: true, spawn })
  Object.assign(driver, { cachedBinary: 'fixture-codex' })
  try {
    const turn = driver.executeTurn({ ...baseTurn, providerSessionId: 'fixture-relay-thread' })
    await assert.rejects(turn[Symbol.asyncIterator]().next(), /旧会话的订阅路线无法确认/u)
    assert.deepEqual(calls.map(call => call.method), ['initialize', 'account/read', 'thread/read'])
  } finally {
    driver.dispose()
  }
})

test('AGY subscription uses cached account auth and stops an unauthenticated request without opening login', async () => {
  const { calls, launches, spawn } = simulatedProcess(request => request.method === 'session/new'
    ? { error: { code: -32000, message: 'Authentication required' } }
    : { result: {} })
  const driver = new AntigravityDriver({ subscriptionOnly: true, spawn })
  Object.assign(driver, { cachedBinary: 'fixture-agy' })
  Object.assign((driver as unknown as { acp: object }).acp, { cachedBinary: 'fixture-agy' })
  try {
    const turn = driver.executeTurn({ ...baseTurn, runtimeEnv: {
      GEMINI_API_KEY: 'fixture-only', GOOGLE_GEMINI_BASE_URL: 'https://gateway.invalid',
      AGY_ADC_AUTH: 'true', HTTPS_PROXY: 'http://127.0.0.1:1234',
    } })
    await assert.rejects(turn[Symbol.asyncIterator]().next(), /登录 Google 账号后再试/u)
    assert.deepEqual(calls.map(call => call.method), ['initialize', 'session/new'])
    const launch = launches[0]!
    assert.deepEqual(launch.args.slice(-2), ['acp', '--sandbox'])
    assert.deepEqual(JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]!).permissions.deny,
      ['write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)', 'download_url(*)'])
    assert.equal(launch.env.GEMINI_API_KEY, undefined)
    assert.equal(launch.env.GOOGLE_GEMINI_BASE_URL, undefined)
    assert.equal(launch.env.AGY_ADC_AUTH, undefined)
    assert.equal(launch.env.HTTPS_PROXY, 'http://127.0.0.1:1234')
  } finally {
    driver.dispose()
  }
})

test('pilot CLI omits gateway RPCs and rejects subscription reset and installation actions', async () => {
  const fetch = globalThis.fetch
  const rpc = new CodingNsRpcTable()
  const config = {
    ...DEFAULT_CODINGNS_SETTINGS,
    modules: { magpieManagement: true },
    subagentBridge: { enabled: true, maxConcurrentSubagents: 8 },
  }
  const features = new FeatureRegistry({ rpc, settings: { get: () => config, watch: () => () => undefined } } as never)
  features.register(createCliAdaptersFeature({ subscriptionOnly: true, registry: new CodingNsCliAdapterRegistry([]) }))
  await features.start('cliAdapters')
  try {
    assert.equal(globalThis.fetch, fetch)
    assert.equal(rpc.resolve('magpie/management/detection'), null)
    for (const name of ['cli/subscription/reset', 'cli/management/start']) {
      const handle = rpc.resolve(name)!
      await assert.rejects(async () => handle.handler(handle.action, {}), { code: 'CODINGNS_PILOT_ACTION_DISABLED' })
    }
  } finally {
    await features.disable('cliAdapters')
  }
})

test('subscription dispatch requires matching native and adapter permissions for full access', async () => {
  const fullAccess = {
    nativeApprovalMode: 'full-access',
    sandboxMode: 'danger-full-access',
    approvalPolicy: 'never',
  } as const
  const manual = {
    nativeApprovalMode: 'manual',
    sandboxMode: 'workspace-write',
    approvalPolicy: 'ask',
  } as const
  const readOnly = {
    nativeApprovalMode: 'read-only',
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
  } as const
  const defaults = {
    adapterId: 'codex',
    nativeApprovalMode: 'full-access',
    preset: 'danger-full-access',
    sandboxMode: 'danger-full-access',
    approvalPolicy: 'never',
    plan: false as boolean | undefined,
  } as const
  const cases = [
    { name: 'both permissions match', ...defaults, expected: fullAccess },
    { name: 'adapter selection is inherited', ...defaults, nativeApprovalMode: 'inherit', expected: manual },
    { name: 'native preset differs', ...defaults, preset: 'custom', expected: manual },
    { name: 'native sandbox is restricted', ...defaults, sandboxMode: 'workspace-write', expected: manual },
    { name: 'native approval policy is interactive', ...defaults, approvalPolicy: 'ask', expected: manual },
    { name: 'Plan is active', ...defaults, plan: true, expected: readOnly },
    { name: 'Plan state is unavailable', ...defaults, plan: undefined, expected: manual },
    { name: 'host read-only overrides a remembered Codex grant', ...defaults, sandboxMode: 'read-only', expected: readOnly },
    { name: 'host read-only overrides Codex manual', ...defaults, nativeApprovalMode: 'manual', preset: 'read-only', sandboxMode: 'read-only', expected: readOnly },
    { name: 'both permissions match for AGY', ...defaults, adapterId: 'antigravity', expected: fullAccess },
    { name: 'AGY Plan stays guarded', ...defaults, adapterId: 'antigravity', plan: true, expected: readOnly },
    { name: 'host read-only overrides a remembered AGY grant', ...defaults, adapterId: 'antigravity', sandboxMode: 'read-only', expected: readOnly },
    { name: 'AGY read-only is enforced outside Plan', ...defaults, adapterId: 'antigravity', nativeApprovalMode: 'read-only', expected: readOnly },
    { name: 'manual AGY must not modify a broader host preset', ...defaults, adapterId: 'antigravity', nativeApprovalMode: 'manual', expected: manual },
    { name: 'AGY execution needs a matching DSH preset', ...defaults, adapterId: 'antigravity', preset: 'workspace-write', expected: manual },
  ] as const

  for (const sample of cases) {
    const sessionId = 'a0-dispatch-permission'
    const session = {
      id: sessionId,
      header: { cwd: '/workspace/project' },
      ...(sample.plan === undefined ? {} : {
        snapshotEvents: () => [{ type: 'plan/mode', data: { active: sample.plan } }],
      }),
    }
    const agent = { id: sessionId, session }
    const presetWrites: string[] = []
    const dshContext = { get(name: string) {
      if (name === 'agents') return { get: (id: string) => id === sessionId ? agent : undefined }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: sample.sandboxMode }) }
      if (name === 'approval') return { overrideOf: () => sample.approvalPolicy }
      if (name === 'permissionPresets') return { current: () => sample.preset, set: (_session: unknown, preset: string) => presetWrites.push(preset) }
      return undefined
    } }
    const calls: CodingNsCliTurnInput[] = []
    const registry = new CodingNsCliAdapterRegistry([{
      descriptor: { id: sample.adapterId, name: sample.adapterId },
      async detect() { return { installed: true, version: 'fixture', command: 'fixture' } },
      async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
      async *executeTurn(input) {
        calls.push(input)
        yield { type: 'finish', reason: 'stop' }
      },
    }])
    const rpc = new CodingNsRpcTable()
    let stream: ((input: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
    const features = new FeatureRegistry({
      rpc,
      dshContext: dshContext as never,
      events: {
        on(name, listener) {
          if (name === 'llm/stream') stream = listener
          return () => {}
        },
      },
    })
    features.register(createCliAdaptersFeature({ subscriptionOnly: true, registry }))
    await features.start('cliAdapters')
    try {
      const obsoleteMode = sample.adapterId === 'codex' ? 'full-access-confirm' : 'accept-edits'
      await assert.rejects(async () => rpc.resolve('cli/session/set')!.handler('session/set', {
        sessionId,
        adapterId: sample.adapterId,
        nativeApprovalMode: obsoleteMode,
      }), { code: 'CODINGNS_CLI_INVALID_SESSION' })
      await rpc.resolve('cli/session/set')!.handler('session/set', {
        sessionId,
        adapterId: sample.adapterId,
        nativeApprovalMode: sample.nativeApprovalMode,
      })
      assert.ok(stream)
      for await (const _ of stream({ sessionId, messages: [{ role: 'user', content: 'Permission dispatch probe' }] },
        async function* () { assert.fail('Expected the selected adapter to receive the turn') })) {}
      assert.equal(calls.length, 1, sample.name)
      const { nativeApprovalMode, sandboxMode, approvalPolicy } = calls[0]!.permission ?? {}
      assert.deepEqual({ nativeApprovalMode, sandboxMode, approvalPolicy }, sample.expected, sample.name)
      assert.deepEqual(presetWrites, [], sample.name)
    } finally {
      await features.disable('cliAdapters')
    }
  }
})

test('optional LAN listener uses loopback with an omitted bind address', async () => {
  assert.equal(DEFAULT_CODINGNS_SETTINGS.lanAccessDsh.autoStart, false)
  const proxy = new LanAccessDshProxy(createNodeLanAccessDshRuntime(13080))
  try {
    const snapshot = await proxy.start({ listenPort: 0 })
    assert.equal(snapshot.listenHost, '127.0.0.1')
    assert.equal(snapshot.state, 'listening')
    assert.ok((snapshot.actualListenPort ?? 0) > 0)
  } finally {
    await proxy.close()
  }
})
