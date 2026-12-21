import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { antigravityPlanContinuation, createAntigravityPlanIsolation, publishAntigravityPlanLinks } from '../src/host/cli-adapters/antigravity-plan-isolation.js'
import type { CodingNsAgentEvent, CodingNsCliTurnInput } from '../src/shared/contracts/cli-adapter.js'

test('Plan isolation uses private DSH data and removes only the disposable directory', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plan-isolation-test-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const first = await createAntigravityPlanIsolation()
    const second = await createAntigravityPlanIsolation()
    assert.notEqual(first.geminiDir, second.geminiDir)
    assert.equal(lstatSync(first.geminiDir).mode & 0o077, 0)
    assert.equal(existsSync(join(first.geminiDir, 'config', 'mcp_config.json')), false)
    for (const name of ['antigravity', 'antigravity-cli', 'jetski-standalone-oauth-token']) {
      const path = join(first.geminiDir, name)
      if (existsSync(path)) assert.equal(lstatSync(path).isSymbolicLink(), true)
    }
    await first.dispose()
    assert.equal(existsSync(first.geminiDir), false)
    assert.equal(existsSync(second.geminiDir), true)
    await second.dispose()
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan isolation refuses an existing symlink as its private root', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plan-isolation-test-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const target = join(root, 'other')
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, join(root, 'codingns-plan-isolation'))
    await assert.rejects(createAntigravityPlanIsolation(), /私有目录/u)
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan isolates the shared skill manifest from user configuration', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plan-shared-skills-'))
  const userHome = join(root, 'user')
  const dshHome = join(root, 'dsh')
  const userConfig = join(userHome, '.gemini', 'config')
  const legacySkills = join(userConfig, 'skills')
  const sharedSkills = join(userHome, '.agents', 'skills')
  const previousHome = process.env.HOME
  const previousDsh = process.env.DSH_HOME
  process.env.HOME = userHome
  process.env.DSH_HOME = dshHome
  try {
    mkdirSync(dshHome)
    mkdirSync(legacySkills, { recursive: true })
    writeFileSync(join(userConfig, 'skills.json'), '{"entries":[{"path":"unrelated"}]}')
    writeFileSync(join(userConfig, 'mcp_config.json'), '{}')
    const legacy = await createAntigravityPlanIsolation()
    const legacyConfig = join(legacy.geminiDir, 'config')
    assert.equal(readlinkSync(join(legacyConfig, 'skills')), legacySkills)
    assert.equal(existsSync(join(legacyConfig, 'skills.json')), false)

    mkdirSync(sharedSkills, { recursive: true })
    const transition = await createAntigravityPlanIsolation()
    const transitionConfig = join(transition.geminiDir, 'config')
    assert.equal(readlinkSync(join(transitionConfig, 'skills')), legacySkills)
    assert.deepEqual(JSON.parse(readFileSync(join(transitionConfig, 'skills.json'), 'utf8')),
      { entries: [{ path: sharedSkills }] })

    rmSync(legacySkills, { recursive: true })
    const migrated = await createAntigravityPlanIsolation()
    const migratedConfig = join(migrated.geminiDir, 'config')
    const manifest = join(migratedConfig, 'skills.json')
    assert.equal(existsSync(join(migratedConfig, 'skills')), false)
    assert.equal(existsSync(join(migratedConfig, 'mcp_config.json')), false)
    assert.equal(lstatSync(manifest).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), { entries: [{ path: sharedSkills }] })
    await migrated.dispose()
    assert.equal(existsSync(migrated.geminiDir), false)
    assert.equal(existsSync(sharedSkills), true)
    assert.equal(existsSync(transitionConfig), true)
    await transition.dispose()
    await legacy.dispose()
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDsh
    rmSync(root, { recursive: true, force: true })
  }
})

test('Plan output links to its persistent native artifact after isolation cleanup', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plan-link-test-'))
  try {
    const id = '00000000-0000-4000-8000-000000000700'
    const other = '00000000-0000-4000-8000-000000000701'
    const geminiDir = join(root, 'isolated home')
    const history = join(root, 'antigravity-cli')
    const privateStore = join(geminiDir, 'antigravity-cli')
    const artifact = (dir: string, sessionId = id) => join(dir, 'brain', sessionId, 'implementation_plan.md')
    mkdirSync(geminiDir)
    mkdirSync(join(history, 'brain', id), { recursive: true })
    symlinkSync(history, privateStore)
    writeFileSync(artifact(history), '# plan marker\n')
    const isolation = { geminiDir, async dispose() { rmSync(geminiDir, { recursive: true, force: true }) } }
    const alias = pathToFileURL(artifact(privateStore)).href
    const stable = pathToFileURL(artifact(history)).href
    const original = `Open [implementation_plan.md](${alias}).`
    const wanted = `Open [implementation_plan.md](${stable}).`
    const binding = { type: 'session-binding', providerSessionId: id } as const
    const stream = async function* (...events: CodingNsAgentEvent[]) { yield* events }
    const textOf = async (events: AsyncIterable<CodingNsAgentEvent>): Promise<string> => {
      let text = ''
      for await (const event of publishAntigravityPlanLinks(events, isolation)) {
        if (event.type === 'text-delta' || event.type === 'text-snapshot') text += event.text
      }
      return text
    }
    for (let split = 0; split <= original.length; split++) {
      assert.equal(await textOf(stream(binding,
        { type: 'text-delta', text: original.slice(0, split) },
        { type: 'text-delta', text: original.slice(split) })), wanted, `chunk split at ${split}`)
    }
    const unrelated = `[other](${pathToFileURL(artifact(privateStore, other)).href}) [metadata](${alias}.metadata.json)`
    const raw = `[absolute](<${artifact(privateStore)}>)`
    const published = await textOf(stream(binding, { type: 'text-snapshot', text: `${original} ${unrelated} ${raw}` }))
    assert.equal(published, `${wanted} ${unrelated} [absolute](<${artifact(history)}>)`)
    assert.equal(await textOf(stream({ type: 'text-snapshot', text: original })), original)
    await isolation.dispose()
    assert.equal(existsSync(fileURLToPath(alias)), false)
    assert.equal(readFileSync(fileURLToPath(stable), 'utf8'), '# plan marker\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Execution resolves only a canonical plan from the preceding assistant reply and same native session', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plan-handoff-'))
  try {
    const id = '00000000-0000-4000-8000-000000000700'
    const directory = join(root, 'brain', id)
    const file = join(directory, 'implementation_plan.md')
    mkdirSync(directory, { recursive: true })
    writeFileSync(file, '# plan\n')
    const plan = `[plan](${pathToFileURL(file).href})`
    const input: CodingNsCliTurnInput = { sessionId: 'dsh', providerSessionId: id, plan: false, prompt: '请执行', messages: [
      { role: 'assistant', content: [{ type: 'text', text: plan }] }, { role: 'user', content: '请执行' },
    ] }
    assert.deepEqual(await antigravityPlanContinuation(input, root), { directory, file })
    for (const other of [
      { ...input, plan: true }, { ...input, plan: undefined }, { ...input, sideSnapshot: true as const },
      { ...input, providerSessionId: '00000000-0000-4000-8000-000000000701' },
      { ...input, messages: [...input.messages, { role: 'assistant' as const, content: '已执行' }] },
      { ...input, messages: [{ role: 'user' as const, content: plan }] },
      { ...input, messages: [{ role: 'assistant' as const, content: `[file](${pathToFileURL(file).href}.metadata.json)` }] },
    ]) assert.equal(await antigravityPlanContinuation(other, root), undefined)
    rmSync(file)
    assert.equal(await antigravityPlanContinuation(input, root), undefined)
    const otherFile = join(root, 'outside-plan.md')
    writeFileSync(otherFile, '# unrelated\n')
    symlinkSync(otherFile, file)
    assert.equal(await antigravityPlanContinuation(input, root), undefined)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Custom native feedback plans publish across text splits and resume only within their own artifact directory', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-custom-plan-'))
  try {
    const id = '00000000-0000-4000-8000-000000000700'
    const otherId = '00000000-0000-4000-8000-000000000701'
    const name = 'remove_xh3_matmul_cascade_primitive_op_plan.md'
    const geminiDir = join(root, 'isolated home')
    const store = join(root, 'antigravity-cli')
    const directory = join(store, 'brain', id)
    const alias = join(geminiDir, 'antigravity-cli', 'brain', id)
    const file = join(directory, name)
    const feedback = JSON.stringify({ userFacing: true, requestFeedback: true })
    mkdirSync(geminiDir)
    mkdirSync(directory, { recursive: true })
    symlinkSync(store, join(geminiDir, 'antigravity-cli'))
    writeFileSync(file, '# proposal\n')
    writeFileSync(`${file}.metadata.json`, feedback)
    writeFileSync(join(directory, 'walkthrough.md'), '# result\n')
    writeFileSync(join(directory, 'walkthrough.md.metadata.json'), JSON.stringify({ userFacing: true, requestFeedback: false }))
    symlinkSync(file, join(directory, 'linked_plan.md'))
    writeFileSync(join(directory, 'linked_plan.md.metadata.json'), feedback)
    writeFileSync(join(directory, 'symlink_feedback.md'), '# unrelated\n')
    symlinkSync(`${file}.metadata.json`, join(directory, 'symlink_feedback.md.metadata.json'))
    const isolation = { geminiDir, async dispose() { rmSync(geminiDir, { recursive: true, force: true }) } }
    const fromUrl = pathToFileURL(join(alias, name)).href
    const toUrl = pathToFileURL(file).href
    const original = `计划见 [${name}](${fromUrl})。`
    const expected = `计划见 [${name}](${toUrl})。`
    const binding = { type: 'session-binding', providerSessionId: id } as const
    const textOf = async (...events: CodingNsAgentEvent[]): Promise<string> => {
      const stream = async function* () { yield binding; yield* events }
      let text = ''
      for await (const event of publishAntigravityPlanLinks(stream(), isolation)) {
        if (event.type === 'text-delta' || event.type === 'text-snapshot') text += event.text
      }
      return text
    }
    for (const spelling of [original, `计划见 [${name}](./${name})。`, `计划见 [${name}](<${join(alias, name)}>)。`]) {
      const target = spelling.includes('](<') ? `计划见 [${name}](<${file}>)。` : expected
      for (let split = 0; split <= spelling.length; split++) {
        assert.equal(await textOf({ type: 'text-delta', text: spelling.slice(0, split) },
          { type: 'reasoning-delta', text: 'Thinking' }, { type: 'text-delta', text: spelling.slice(split) }), target, `chunk split at ${split}`)
      }
    }
    const invalid = [
      `[plan](${fromUrl}.metadata.json)`, `[relative](../${name})`, `[nested](manifests/${name})`,
      `[encoded](${fromUrl.replace(name, `%2e%2e%2f${name}`)})`, `[another](${fromUrl.replace(id, otherId)})`,
      `[website](https://example.invalid/${name})`, '[walkthrough](walkthrough.md)',
      '[symlink](linked_plan.md)', '[symlink sidecar](symlink_feedback.md)',
    ].join(' ')
    assert.equal(await textOf({ type: 'text-snapshot', text: invalid }), invalid)

    await isolation.dispose()
    assert.equal(readFileSync(file, 'utf8'), '# proposal\n')
    const input: CodingNsCliTurnInput = { sessionId: 'dsh', providerSessionId: id, plan: false, prompt: '请执行', messages: [
      { role: 'assistant', content: expected }, { role: 'user', content: '请执行' },
    ] }
    assert.deepEqual(await antigravityPlanContinuation(input, store), { file, directory })
    const walkthrough = `[result](${pathToFileURL(join(directory, 'walkthrough.md')).href})`
    assert.equal(await antigravityPlanContinuation({ ...input, messages: [{ role: 'assistant', content: walkthrough }] }, store), undefined)
    const second = join(directory, 'other_plan.md')
    writeFileSync(second, '# competing plan\n')
    writeFileSync(`${second}.metadata.json`, feedback)
    const ambiguous = `${expected} [another plan](${pathToFileURL(second).href})`
    assert.equal(await antigravityPlanContinuation({ ...input, messages: [{ role: 'assistant', content: ambiguous }] }, store), undefined)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
