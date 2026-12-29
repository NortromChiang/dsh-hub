import assert from 'node:assert/strict'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { detectBinary } from '../data/build/dist/host/cli-adapters/binary-detection.js'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { antigravitySubscriptionEnvironment, codexSubscriptionEnvironment } from '../data/build/dist/host/cli-adapters/subscription-launch.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'

const inherited = { HTTP_PROXY: 'http://localhost:18099', HtTpS_PrOxY: 'http://localhost:18099', all_proxy: 'socks5://localhost:10009', NO_PROXY: '*' }
const proxy = 'http://127.0.0.1:18001'
const codex = (env: NodeJS.ProcessEnv) => codexSubscriptionEnvironment(env, '/fixture/provider')
const agy = antigravitySubscriptionEnvironment
const routeKeys = { codex: 'CODINGNS_CODEX_PROXY', antigravity: 'CODINGNS_ANTIGRAVITY_PROXY' }

function withRoutes(t: test.TestContext, codexRoute: string, agyRoute: string) {
  const original = process.env
  process.env = { ...original, ...inherited, [routeKeys.codex]: codexRoute, [routeKeys.antigravity]: agyRoute }
  t.after(() => { process.env = original })
}

test('direct launches clear inherited proxies while legacy unset launches and the other provider remain independent', t => {
  withRoutes(t, '', '')
  for (const [key, launch, otherKey, other] of [
    [routeKeys.codex, codex, routeKeys.antigravity, agy],
    [routeKeys.antigravity, agy, routeKeys.codex, codex],
  ] as const) {
    const env = { ...inherited, [key]: 'direct', [otherKey]: proxy }
    const direct = launch(env)
    for (const name of Object.keys(inherited)) assert.equal(direct[name], undefined)
    assert.equal(other(env).HTTPS_PROXY, proxy)
    assert.equal(launch(inherited).HTTP_PROXY, inherited.HTTP_PROXY)
    assert.equal(env.NO_PROXY, '*')
    assert.throws(() => launch({ [key]: 'disabled' }), /disabled/)
  }
})

test('host route selection is authoritative for a merged turn environment and version probes', async t => {
  withRoutes(t, 'direct', 'disabled')
  assert.equal(codex({ ...inherited, [routeKeys.codex]: proxy }).HTTP_PROXY, undefined)
  assert.throws(() => agy({ [routeKeys.antigravity]: 'direct' }), /disabled/)
  const launches: NodeJS.ProcessEnv[] = []
  const spawnSync = ((_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    launches.push(options.env)
    return { status: 0, stdout: 'agent 1.2.3' }
  }) as never
  for (const adapterId of Object.keys(routeKeys)) {
    const detection = await detectBinary({ adapterId, binaries: ['fixture-cli'], spawnSync })
    assert.equal(detection.installed, adapterId === 'codex')
  }
  assert.equal(launches.length, 1)
  for (const name of Object.keys(inherited)) assert.equal(launches[0]![name], undefined)
})

test('a single configured subscription keeps its own catalog entry', async t => {
  withRoutes(t, 'disabled', 'direct')
  const rpc = new CodingNsRpcTable()
  const features = new FeatureRegistry({ rpc } as never)
  features.register(createCliAdaptersFeature({ subscriptionOnly: true }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))
  const handle = rpc.resolve('cli/catalog')!
  const catalog = await handle.handler(handle.action, {}) as { id: string }[]
  assert.deepEqual(catalog.map(entry => entry.id), ['antigravity'])
})

test('disabled subscriptions are excluded from discovery, model requests and quota probes', async t => {
  withRoutes(t, 'disabled', 'disabled')
  const rpc = new CodingNsRpcTable()
  const features = new FeatureRegistry({ rpc } as never)
  features.register(createCliAdaptersFeature({
    subscriptionOnly: true,
    subscriptions: { read: async () => assert.fail('disabled quota lookup'), reset: async () => assert.fail('reset') },
  }))
  await features.start('cliAdapters')
  t.after(() => features.disable('cliAdapters'))
  const call = async (action: string, payload: object) => {
    const handle = rpc.resolve('cli/' + action)!
    return handle.handler(handle.action, payload)
  }
  assert.deepEqual(await call('catalog', {}), [])
  for (const adapterId of Object.keys(routeKeys)) {
    await assert.rejects(call('models', { adapterId }))
    assert.deepEqual(await call('subscription', { adapterId }), { providerUsage: null, magpie: null })
  }
})
