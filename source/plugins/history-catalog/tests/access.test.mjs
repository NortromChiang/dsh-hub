import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'history-access-'))
  const configPath = join(root, 'config.json')
  const environment = process.env
  process.env = { ...environment, CODINGNS_CODEX_PROXY: 'disabled', CODINGNS_ANTIGRAVITY_PROXY: 'disabled' }
  t.after(() => {
    process.env = environment
    rmSync(root, { recursive: true, force: true })
  })
  const project = (name) => {
    const path = join(root, name)
    mkdirSync(path)
    return { projectId: name, workspaceId: randomUUID(), roots: [path] }
  }
  const main = project('main')
  const source = kind => ({ kind, id: kind, cwd: main.roots[0], codexHome: root, command: join(root, 'unused') })
  function write(sources, projects = [main]) {
    writeFileSync(configPath, JSON.stringify({ version: 1, hostId: 'fixture', projects, sources }), { mode: 0o600 })
    return configPath
  }
  return { project, source, write }
}

for (const role of ['mac', 'web']) {
  const { createConfiguredCatalog } = await import('../' + role + '/src/pilot.mjs')

  test(role + ' direct history adapters clear inherited routes and reject disabled commands', async t => {
    const { createAgySource } = await import('../' + role + '/src/agy.mjs')
    const { openCodexSource } = await import('../' + role + '/src/codex.mjs')
    const { source } = fixture(t)
    const inherited = { HTTP_PROXY: 'http://127.0.0.1:18101', all_proxy: 'http://localhost:18088' }
    const env = { ...inherited, CODINGNS_ANTIGRAVITY_PROXY: 'direct', CODINGNS_CODEX_PROXY: 'direct' }
    const agy = createAgySource({ ...source('agy'), env, startRpc: async ({ env }) => {
      for (const key of Object.keys(inherited)) assert.equal(env[key], undefined)
      throw new Error('fixture probe')
    } })
    await assert.rejects(agy.listPage('sessions', null), /fixture probe/)
    const codex = { ...source('codex'), hostId: 'fixture', env }
    await assert.rejects(openCodexSource(codex), /CLI version unavailable/)
    env.CODINGNS_ANTIGRAVITY_PROXY = env.CODINGNS_CODEX_PROXY = 'disabled'
    assert.throws(() => createAgySource({ ...source('agy'), env }), /disabled/)
    await assert.rejects(openCodexSource(codex), /disabled/)
  })

  test(role + ' can index native projects without either subscription and leave a remote-only desktop empty', async t => {
    const { project, write } = fixture(t)
    const projects = Array.from({ length: 105 }, (_, i) => project('sample-' + i))
    for (const selected of [projects, []]) {
      const configured = await createConfiguredCatalog(write([], selected))
      try {
        assert.equal(configured.projects.length, selected.length)
        assert.deepEqual(await configured.catalog.scan(), [])
        if (selected.length) {
          assert.deepEqual(await configured.catalog.projectPage({ projectId: 'sample-104' }),
            { entries: [], sources: [], nextCursor: null })
        }
        await assert.rejects(configured.catalog.projectPage({ projectId: 'other' }), /unavailable/)
      } finally { await configured.close() }
    }
    await assert.rejects(createConfiguredCatalog(write([], [projects[0], projects[0]])), /Duplicate/)
  })

  test(role + ' can configure either direct subscription and a legacy proxy pair without starting a CLI', async t => {
    const { source, write } = fixture(t)
    const proxy = 'http://127.0.0.1:18101'
    for (const [key, kind] of [['CODINGNS_CODEX_PROXY', 'codex'], ['CODINGNS_ANTIGRAVITY_PROXY', 'agy']]) {
      const row = source(kind)
      await assert.rejects(createConfiguredCatalog(write([row])), /route/)
      process.env[key] = 'direct'
      await assert.rejects(createConfiguredCatalog(write([{ ...row, proxy }])), /route/)
      await assert.rejects(createConfiguredCatalog(write([row, row])), /Invalid/)
      const configured = await createConfiguredCatalog(write([row]))
      try {
        assert.deepEqual(configured.sources.map(s => s.id), [kind])
        assert.deepEqual((await configured.catalog.projectPage({ projectId: 'main' })).entries, [])
      } finally { await configured.close() }
      const empty = await createConfiguredCatalog(write([row], []))
      try { assert.deepEqual(empty.sources, []) }
      finally { await empty.close() }
      process.env[key] = proxy
      await assert.rejects(createConfiguredCatalog(write([row])), /route/)
      await assert.rejects(createConfiguredCatalog(write([{ ...row, proxy: 'http://localhost:19000' }])), /route/)
      delete process.env[key]
    }
    const pair = [{ ...source('codex'), proxy }, { ...source('agy'), proxy: 'http://127.0.0.1:18102' }]
    const configured = await createConfiguredCatalog(write(pair))
    try { assert.deepEqual(configured.sources.map(s => s.id), ['codex', 'agy']) }
    finally { await configured.close() }
    await assert.rejects(createConfiguredCatalog(write([{ ...source('agy'), proxy: 'http://example.invalid:18101' }])), /proxy/)
  })
}
