import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSubscriptionModelCatalog } from '../data/build/dist/host/cli-adapters/subscription-model-catalog.js'
import type { CodingNsCliModelCatalog } from '../data/build/dist/shared/contracts/cli-adapter.js'

function catalog(id: string): CodingNsCliModelCatalog {
  return {
    groups: [{ id: 'group', name: 'Group', models: [{ id, name: id, efforts: ['high'] }] }],
    currentModel: id, currentEffort: 'high', officialSubscription: true, defaultServiceTier: 'priority',
  }
}
const ids = (value: CodingNsCliModelCatalog) => value.groups.flatMap(group => group.models.map(model => model.id))

test('first use offers provider-default immediately, then a restarted host reuses the confirmed catalog', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codingns-subscription-models-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let fingerprint = 'account-a'
  let live = Promise.withResolvers<CodingNsCliModelCatalog>()
  let calls = 0
  const options = { directory, fingerprint: () => fingerprint, load: () => { calls++; return live.promise } }

  const first = createSubscriptionModelCatalog(options)
  const cold = await first.read('codex', true)
  assert.equal(cold.nativeRefreshPending, true)
  assert.equal(cold.fallback, true)
  assert.deepEqual(ids(cold), ['provider-default'])
  const completed = first.read('codex', false)
  assert.equal(calls, 1, 'preview and live reads share the same probe')
  live.resolve(catalog('first'))
  assert.equal((await completed).officialSubscription, true)

  const contents = await readFile(join(directory, 'codex.json'), 'utf8')
  assert.equal(JSON.parse(contents).officialSubscription, undefined)
  assert.equal(JSON.parse(contents).defaultServiceTier, undefined)
  live = Promise.withResolvers()
  const restarted = createSubscriptionModelCatalog(options)
  const warm = await restarted.read('codex', true)
  assert.deepEqual(ids(warm), ['first'])
  assert.equal(warm.nativeRefreshPending, true)
  assert.equal(warm.officialSubscription, undefined)
  const fresh = restarted.read('codex', false)
  live.resolve(catalog('updated'))
  assert.deepEqual(ids(await fresh), ['updated'])

  fingerprint = 'account-b'
  live = Promise.withResolvers()
  const switched = await restarted.read('codex', true)
  assert.deepEqual(ids(switched), ['provider-default'], 'the previous account catalog is never returned')
  const failed = restarted.read('codex', false)
  live.reject(new Error('login required'))
  await assert.rejects(failed, /login required/)
  assert.equal(JSON.parse(await readFile(join(directory, 'codex.json'), 'utf8')).fingerprint, 'account-a')
})

test('snapshot scope follows the profile directory and manual refresh drops the old list', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codingns-model-profiles-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const options = { directory, fingerprint: () => 'same-account', load: async () => catalog('installed') }
  const host = createSubscriptionModelCatalog(options)
  await host.read('antigravity', false)
  const waiting = Promise.withResolvers<CodingNsCliModelCatalog>()
  const isolated = createSubscriptionModelCatalog({ ...options, directory: join(directory, 'isolated'), load: () => waiting.promise })
  assert.deepEqual(ids(await isolated.read('antigravity', true)), ['provider-default'])
  await host.invalidate('antigravity')
  const reloaded = createSubscriptionModelCatalog({ ...options, load: () => waiting.promise })
  assert.deepEqual(ids(await reloaded.read('antigravity', true)), ['provider-default'])
  waiting.resolve({ ...catalog('fallback'), fallback: true })
  await Promise.all([reloaded.read('antigravity', false), isolated.read('antigravity', false)])
})

for (const id of ['antigravity', 'codex'] as const) {
  test(id + ' timeouts use a matching list without extending it or inheriting account privileges', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'catalog-disconnect-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    let fingerprint: string | undefined = 'original'
    const fallback: CodingNsCliModelCatalog = { ...catalog('provider-default'), fallback: true, nativeCatalogState: 'timeout' }
    let live = catalog('available')
    const options = { directory, fingerprint: () => fingerprint, load: async () => live }
    await createSubscriptionModelCatalog(options).read(id, false)
    const path = join(directory, id + '.json')
    const original = await readFile(path, 'utf8')
    live = fallback
    const host = createSubscriptionModelCatalog(options)
    const stale = await host.read(id, false)
    assert.equal(stale.nativeCatalogState, 'cached')
    assert.deepEqual(ids(stale), ['available'])
    assert.deepEqual(stale.groups[0].models[0].efforts, ['high'])
    assert.equal(stale.fallback, true)
    assert.equal(stale.officialSubscription, undefined)
    assert.equal(stale.defaultServiceTier, undefined)
    assert.equal(await readFile(path, 'utf8'), original)
    fingerprint = 'other'
    assert.deepEqual(ids(await host.read(id, false)), ['provider-default'])
    fingerprint = undefined
    assert.deepEqual(ids(await host.read(id, false)), ['provider-default'])
    fingerprint = 'original'
    live = { ...catalog('provider-default'), fallback: true }
    assert.deepEqual(ids(await createSubscriptionModelCatalog(options).read(id, false)), ['provider-default'])
    live = fallback
    const expired = { ...JSON.parse(original), capturedAt: Date.now() - 86_400_001 }
    await writeFile(path, JSON.stringify(expired))
    assert.deepEqual(ids(await createSubscriptionModelCatalog(options).read(id, false)), ['provider-default'])
    await host.invalidate(id)
    assert.deepEqual(ids(await host.read(id, false)), ['provider-default'])
  })
}
