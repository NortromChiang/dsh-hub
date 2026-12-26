import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { DSH_TESTED_VERSION } from '../src/shared/contracts/version.js'
import { createDshCapabilityRegistry } from '../src/dsh-capabilities/routes.js'
import { createSessionModelSelectionAdapter, type SessionModelSelection } from '../src/dsh-capabilities/host/session-model-selection-adapter.js'
import { createCliAdaptersFeature, type OwnerSessionModelChoice } from '../src/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'
import { CodingNsRpcTable } from '../src/host/rpc-table.js'
import { FeatureRegistry } from '../src/features/registry.js'
import { createCodingNsNativeSessionBridge } from '../src/host/native-session-bridge.js'
import { Context, getTraceable, symbols } from '@deepseek-ai/cordis'

test('external selection capability probes newer hosts and still requires native accessors', () => {
  const context = { sessionController: { agents: { selectionFor() {} } } }
  for (const version of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2']) {
    const profile = createDshCapabilityRegistry(version, 'host', context).getProfile(context)
    assert.equal(profile.capabilities.get('session.external-model-selection')?.status, 'unavailable')
    assert.ok(profile.diagnostics.some(value => value.capability === 'session.external-model-selection' && value.code === 'CAPABILITY_VERSION_UNSUPPORTED'))
  }
  for (const version of ['0.2.1-alpha.3', '0.2.1-alpha.4', '0.2.1-alpha.5', '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.3.0-alpha.1', '1.0.0']) {
    const supported = createDshCapabilityRegistry(version, 'host', context).getProfile(context)
    assert.equal(supported.capabilities.get('session.external-model-selection')?.status, 'ready')
  }
  for (const context of [{}, { sessionController: {} }, { sessionController: { agents: {} } }]) {
    const profile = createDshCapabilityRegistry('0.2.1-alpha.3', 'host', context).getProfile(context)
    assert.equal(profile.capabilities.get('session.external-model-selection')?.status, 'unavailable')
  }
  const rc1Context = { sessionController: { agents: { get() { return { model: { current() {}, select() {} } } } } } }
  assert.equal(createDshCapabilityRegistry('0.2.2-rc.1', 'host', rc1Context).getProfile(rc1Context).capabilities.get('session.external-model-selection')?.status, 'ready')
})

test('the Host-only selector validates native membership and leaves toolbar defaults alone', async () => {
  const context = new Context()
  const id = 'session-00000000-0000-4000-8000-000000000001'
  const path = '/managed/project'
  const workspace = { id: 'approved', defaultEnvironmentId: 'env', sessionIds: [id] }
  const environment = { id: 'env', resources: [{ kind: 'dir', path }] }
  const archivedSessionIds: string[] = []
  const nativeDefault = { provider: 'native', model: 'toolbar-model' }
  let selection = nativeDefault
  let beforeAdmission = () => {}
  const agent = { id, session: { header: { cwd: path } },
    model: { select: (next: SessionModelSelection) => { selection = next } },
    runMaintenance: async (task: () => unknown) => task(),
  }
  context.provide('agents', { get: (sessionId: string) => sessionId === id ? agent : undefined })
  context.provide('agentDefaultModel', { currentSelection: () => nativeDefault,
    saveSelection: () => assert.fail('Owner selection must never change the native default'),
  })
  context.provide('workspaceRegistry', { environments: { get: (key: string) => key === 'env' ? environment : undefined },
    get: (workspaceId: string) => workspaceId === 'approved' ? workspace : undefined, archivedSessionIds })
  context.provide('sessionController', { agents: {
    resolveAgent: async (sessionId: string) => { assert.equal(sessionId, id); return { agent } },
    serializeImageAdmission: async (current: typeof agent, task: () => unknown) => {
      assert.equal(current.id, id)
      beforeAdmission()
      return task()
    },
  } })
  context.provide('llm', {
    listModels: async (provider: string) => { assert.equal(provider, 'deepseek-account'); return [{ id: 'deepseek-chat' }] },
    resolveCallConfig: async (choice: SessionModelSelection) => assert.deepEqual(choice, { provider: 'deepseek-account', model: 'deepseek-chat' }),
  })
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: 'fixture', command: 'fixture' } },
    async listModels() { return { groups: [{ id: 'test', name: 'Test', models: [{ id: 'daily', name: 'Daily', efforts: ['high'] }] }], currentModel: 'daily', currentEffort: null } },
    async *executeTurn() { assert.fail('Selecting a model must not invoke it') },
  }])
  const table = new CodingNsRpcTable()
  const features = new FeatureRegistry({ rpc: table, dshContext: context })
  features.register(createCliAdaptersFeature({ registry, subscriptionOnly: true }))
  await features.start('cliAdapters')
  const service = context.get('codingNsSessionModels') as { select(choice: OwnerSessionModelChoice, authorize?: () => void): Promise<unknown> }
  try {
    const rpc = table.resolve('cli/session/set')!.handler
    await rpc('session/set', { sessionId: 'toolbar-seed', adapterId: 'codex', modelId: 'toolbar-codex' })
    const choice: OwnerSessionModelChoice = { workspaceId: 'approved', workspacePath: path, sessionId: id,
      adapterId: 'codex', modelId: 'daily', effortId: 'high',
    }
    await assert.rejects(service.select({ ...choice, workspaceId: 'wrong' }), { code: 'CODINGNS_CLI_INVALID_SESSION' })
    await assert.rejects(service.select({ ...choice, workspacePath: '/another' }), { code: 'CODINGNS_CLI_INVALID_SESSION' })
    await assert.rejects(service.select({ ...choice, effortId: 'unsupported' }), { code: 'CODINGNS_CLI_MODEL_UNAVAILABLE' })
    archivedSessionIds.push(id)
    await assert.rejects(service.select(choice), { code: 'CODINGNS_CLI_INVALID_SESSION' })
    archivedSessionIds.pop()
    beforeAdmission = () => { environment.resources[0]!.path = '/changed' }
    await assert.rejects(service.select(choice), { code: 'CODINGNS_CLI_INVALID_SESSION' })
    environment.resources[0]!.path = path
    beforeAdmission = () => { workspace.sessionIds = [] }
    await assert.rejects(service.select(choice), { code: 'CODINGNS_CLI_INVALID_SESSION' })
    assert.deepEqual(selection, nativeDefault)
    workspace.sessionIds = [id]
    let authorized = true
    beforeAdmission = () => { authorized = false }
    await assert.rejects(service.select(choice, () => { if (!authorized) throw new Error('Owner authorization changed') }), /Owner authorization changed/u)
    assert.deepEqual(selection, nativeDefault)
    beforeAdmission = () => {}
    assert.deepEqual(await service.select(choice), { adapterId: 'codex', modelId: 'daily', effortId: 'high' })
    assert.deepEqual(selection, { provider: 'codingns-cli-codex', model: 'daily' })
    assert.equal(registry.setSession('next-session', { adapterId: 'codex' }).modelId, 'toolbar-codex')
    assert.deepEqual(await service.select({ workspaceId: 'approved', workspacePath: path, sessionId: id,
      adapterId: 'dsh', modelId: 'deepseek-chat',
    }), { adapterId: 'dsh', modelId: 'deepseek-chat', providerId: 'deepseek-account' })
    assert.deepEqual(selection, { provider: 'deepseek-account', model: 'deepseek-chat' })
    const unknown = table.resolve('cli/owner-session-model')!
    await assert.rejects(async () => unknown.handler(unknown.action, choice), { code: 'CODINGNS_PILOT_ACTION_DISABLED' })
  } finally {
    await features.disable('cliAdapters')
  }
  assert.equal(context.get('codingNsSessionModels'), undefined)
})

test('external selection view preserves native choices, setters, other sessions and disposal', () => {
  const native = { provider: 'native', model: 'text-only', reasoningEffort: 'high' }
  let nativeChoice: SessionModelSelection = native
  class Owner {
    readonly ref = {
      get current() { return nativeChoice },
      set current(value: SessionModelSelection) { nativeChoice = value },
    }
    readonly other = { current: native }
    selectionFor(agent: { id: string }) { return agent.id === 'external' ? this.ref : this.other }
  }
  const owner = new Owner()
  const original = owner.selectionFor
  let route: SessionModelSelection | undefined = { provider: 'grok', model: 'grok-image-model' }
  const dispose = createSessionModelSelectionAdapter({ agents: owner }).install(id => id === 'external' ? route : undefined)
  const external = { id: 'external' }
  assert.deepEqual(owner.selectionFor(external).current, route)
  assert.equal(nativeChoice, native)
  assert.equal(owner.selectionFor({ id: 'other' }), owner.other)
  owner.selectionFor(external).current = { provider: 'native', model: 'updated' }
  assert.deepEqual(nativeChoice, { provider: 'native', model: 'updated' })
  assert.deepEqual(owner.ref.current, route)
  route = { provider: 'grok', model: 'another-model' }
  assert.deepEqual(owner.selectionFor(external).current, route)
  route = undefined
  assert.equal(owner.selectionFor(external), owner.ref)
  dispose()
  dispose()
  assert.equal(owner.selectionFor, original)
  assert.equal(Object.hasOwn(owner, 'selectionFor'), false)
  assert.deepEqual(owner.ref.current, { provider: 'native', model: 'updated' })
})

test('Cordis method proxies release active selection overrides and preserve native data-property writes', () => {
  const ctx = new Context()
  const native = { provider: 'native', model: 'default' }
  const ref = { current: native as SessionModelSelection }
  const descriptor = Object.getOwnPropertyDescriptor(ref, 'current')!
  const owner = { selectionFor(_agent: { id: string }) { return ref } }
  const original = owner.selectionFor
  ctx.provide('sessionController', { agents: owner })
  const adapter = createSessionModelSelectionAdapter(ctx.get('sessionController'))
  const route = { provider: 'codingns-cli-codex', model: 'selected-codex' }
  const dispose = adapter.install(() => route)
  const agent = { id: 'external' }
  try {
    assert.equal(owner.selectionFor(agent), ref)
    assert.deepEqual(ref.current, route)
    ref.current = { provider: 'native', model: 'updated' }
    assert.deepEqual(ref.current, route)
  } finally { dispose(); dispose() }
  assert.equal(owner.selectionFor, original)
  assert.deepEqual(ref.current, { provider: 'native', model: 'updated' })
  assert.deepEqual(Object.getOwnPropertyDescriptor(ref, 'current'), { ...descriptor, value: ref.current })
})

for (const traceable of [false, true]) test(`native route reads avoid resolver recursion with ${traceable ? 'Cordis proxies' : 'plain services'}`, () => {
  const session = { header: { id: 'native-magpie' }, requestHeader: () => undefined }
  const agent = { id: session.header.id, session }
  const native = { provider: 'magpie', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' }
  let reads = 0
  const controller = {
    create: async () => ({ sessionId: agent.id }),
    agents: { selectionFor(_agent: { readonly id: string }) {
      assert.ok(++reads < 10, 'native selection resolution must not recurse')
      return { current: native }
    } },
  }
  if (traceable) {
    Object.defineProperty(controller.agents, symbols.tracker, { value: { property: 'ctx' } })
    controller.agents = getTraceable(new Context(), controller.agents)
    assert.notEqual(controller.agents.selectionFor, controller.agents.selectionFor)
  }
  const descriptor = Object.getOwnPropertyDescriptor(controller.agents, 'selectionFor')
  const services: Record<string, unknown> = {
    sessions: { get: () => session, list: () => [session] },
    agents: { get: () => agent },
    sessionController: controller,
  }
  const bridge = createCodingNsNativeSessionBridge({ get: (key: string) => services[key] } as never)
  const registry = new CodingNsCliAdapterRegistry([], {}, { nativeSessions: bridge })
  let resolutions = 0
  const dispose = createSessionModelSelectionAdapter(controller).install(id => {
    resolutions += 1
    const config = registry.getSession(id)
    return config.adapterId === 'dsh' ? undefined : { provider: config.adapterId, model: config.modelId! }
  })
  try {
    assert.equal(registry.getSession(agent.id).providerId, native.provider)
    assert.equal(reads, 1)
    assert.equal(resolutions, 0, 'a raw native route read must not invoke our external overlay')
    assert.deepEqual(controller.agents.selectionFor(agent).current, native)
    assert.equal(resolutions, 1)
    assert.equal(reads, 3)
  } finally {
    dispose()
    assert.deepEqual(Object.getOwnPropertyDescriptor(controller.agents, 'selectionFor'), descriptor)
  }
})

// Import installed Stage0 libraries into memory only: no launcher, profile,
// persistence, network, server or external CLI is used by this regression.
const runtime = process.env.CODINGNS_STAGE0_RUNTIME_DIR
  ?? join(homedir(), `.local/share/codingns/deepseek-harness/${DSH_TESTED_VERSION}/node_modules/@deepseek-ai`)
const controllerPackage = join(runtime, 'dsh-api-session-controller')
const available = existsSync(join(controllerPackage, 'lib/types/commands.js'))
const version = available ? JSON.parse(readFileSync(join(controllerPackage, 'package.json'), 'utf8')).version : ''

// DSH 0.3 separates the writable data from Session and registers the
// projection service against sessionData before AgentLoop is installed.
const splitSession = version === '0.3.0-rc.1' || version === '0.3.0-rc.4' || version === '0.4.0-rc.1'
const supportedRuntime = available && (version === DSH_TESTED_VERSION || splitSession)
const runtimeModule = (name: string) => import(pathToFileURL(join(runtime, name, 'lib/index.js')).href)

async function nativeModelFixture(id: string, fallback: SessionModelSelection) {
  const [{ Context }, { SessionProjectionRegistry }, { Session }, { AgentModel, AgentRegistry, installModelSelection }, { AgentLoop }, { SystemPrompt }] = await Promise.all([
    'cordis', 'dsh-session-projection', splitSession ? 'dsh-session-store' : 'dsh-session', 'dsh-agent', 'dsh-agent-loop', 'dsh-system-prompt',
  ].map(runtimeModule))
  const ctx = new Context()
  const data = splitSession ? await runtimeModule('dsh-session-data') : undefined
  const service = data && new data.SessionDataService(ctx)
  new SessionProjectionRegistry(ctx)
  new AgentRegistry(ctx)
  const emptyPersona = { get: () => '' }
  new SystemPrompt(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false,
    ...(version === '0.4.0-rc.1' ? { toolOrder: { get: () => null }, includeHarnessIdentity: { get: () => false },
      includeRuntimeContext: { get: () => false } } : {}),
    ...(splitSession ? { personaPrefix: emptyPersona, personaSuffix: emptyPersona } : {}) })
  for (const name of ['sessions', 'llm', 'tools']) ctx.provide(name, {})
  const loop = ctx.plugin(AgentLoop, { ...(!splitSession && { agents: [] }), maxParallelToolCalls: 1 })
  await loop.await()
  const session = splitSession ? await createSession() : new Session(id)
  async function createSession() {
    const { checkSessionLog, buildSessionHeader } = await runtimeModule('dsh-session')
    const log = checkSessionLog(id, buildSessionHeader(id), [], undefined, 'snapshot')
    return Session.fromData(new data.ArraySessionData(log, service), { mode: 'create' })
  }
  const model = new AgentModel(ctx.get('agentLoop').modelProjectionHandle.readerFor(session), session, fallback)
  return { ctx, session, model, installModelSelection, dispose: () => loop.dispose() }
}

test('fresh Grok image prompt passes real DSH admission without changing the native default', { skip: !supportedRuntime }, async () => {
  const [{ ApiSessionAgentController }, { SessionCommandController }] = await Promise.all([
    import(pathToFileURL(join(controllerPackage, 'lib/types/agent.js')).href),
    import(pathToFileURL(join(controllerPackage, 'lib/types/commands.js')).href),
  ])
  const defaultSelection = { provider: 'native', model: 'text-only', reasoningEffort: 'high' }
  const fixture = await nativeModelFixture('fresh-session', defaultSelection)
  const delivered: unknown[] = []
  const checked: Array<{ provider: string; model: string }> = []
  let virtual: { resolveModel(provider: string, model: string): Promise<unknown> } | undefined
  const agent = {
    id: 'fresh-session', ctx: { on: () => () => {} },
    session: fixture.session, model: fixture.model,
    inbox: { nextTurn: [], nextStep: [] },
    followup: (message: unknown) => delivered.push(message),
  }
  const llm = {
    registerAdapter(_providers: string[], adapter: typeof virtual) { virtual = adapter; return () => { virtual = undefined } },
    async resolveModelInfo(provider: string, model: string) {
      checked.push({ provider, model })
      return provider === 'codingns-cli-grok' ? virtual!.resolveModel(provider, model) : { inputModalities: ['text'] }
    },
  }
  const context = {
    effect: fixture.ctx.effect.bind(fixture.ctx),
    typert: { lookups: { configure() {} }, contexts: { configureHost() {} } },
    sessionProjections: { stateOf: () => ({ pending: null }) },
    agentDefaultModel: { currentSelection: () => defaultSelection, saveSelection: () => assert.fail('Must not change the global default') },
    agents: { get: () => agent }, llm,
    attachments: { admitPromptContent: async (content: unknown) => content },
    fileUploads: { bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) },
  }
  const native = new ApiSessionAgentController(context)
  native.resolveAgent = async () => ({ agent })
  const nativeRef = agent.model
  const commands = new SessionCommandController(context, native, '/unused')
  const request = { sessionId: agent.id, requestId: 'image-request', mode: 'followup', content: [{ type: 'image', attachment: { attachmentId: 'image-test', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }] }
  const send = () => commands.prompt(request, { kind: 'user', rpcId: 'image-request' })
  await assert.rejects(send(), /does not support image input/u)
  assert.equal(delivered.length, 0)

  const table = new CodingNsRpcTable()
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'grok', name: 'Grok Build' },
    async detect() { return { installed: true, version: 'fake', command: 'fake' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { assert.fail('Admission must not execute Grok') },
  }])
  const services = { llm, sessionController: { agents: context.agents }, agents: context.agents, agentDefaultModel: context.agentDefaultModel }
  const features = new FeatureRegistry({ rpc: table, dshVersion: version, dshContext: { get: (name: keyof typeof services) => services[name] } as never })
  features.register(createCliAdaptersFeature({ registry }))
  await features.start('cliAdapters')
  try {
    const set = (adapterId: string, modelId?: string) => table.resolve('cli/session/set')!.handler('session/set', { sessionId: agent.id, adapterId, ...(modelId ? { modelId } : {}) })
    await set('grok')
    assert.deepEqual(await send(), { accepted: true })
    assert.deepEqual(checked.at(-1), { provider: 'codingns-cli-grok', model: 'provider-default' })
    await set('grok', 'selected-grok-model')
    assert.deepEqual(await send(), { accepted: true })
    assert.deepEqual(checked.at(-1), { provider: 'codingns-cli-grok', model: 'selected-grok-model' })
    assert.deepEqual(nativeRef.current(), { provider: 'codingns-cli-grok', model: 'selected-grok-model' })
    assert.equal(context.agentDefaultModel.currentSelection(), defaultSelection)
    assert.equal(delivered.length, 2)
    await set('dsh')
    registry.setEnabled('grok', false)
    await assert.rejects(async () => set('grok'), { code: 'CODINGNS_CLI_DISABLED' })
    await assert.rejects(send(), /does not support image input/u)
    registry.setEnabled('grok', true)
    await set('dsh')
    await assert.rejects(send(), /does not support image input/u)
    assert.equal(agent.model, nativeRef)
    assert.deepEqual(nativeRef.current(), defaultSelection)
    await set('grok')
    await set('dsh')
  } finally {
    await features.disable('cliAdapters')
    await fixture.dispose()
  }
  assert.equal(agent.model, nativeRef)
  assert.deepEqual(nativeRef.current(), defaultSelection)
  await assert.rejects(send(), /does not support image input/u)
})

test('retained native selection drives real DSH assembly without repeated model-switch notices', { skip: !supportedRuntime }, async () => {
  const nativeChoice = { provider: 'native', model: 'text-only', reasoningEffort: 'high' }
  const fixture = await nativeModelFixture('external-session', nativeChoice)
  const hooks = new Map<string, (...args: any[]) => Promise<any>>()
  let route: SessionModelSelection = { provider: 'codingns-cli-codex', model: 'selected-codex' }
  let previous = route
  fixture.session.requestHeader = () => ({ config: previous })
  const agent = {
    id: 'external-session',
    ctx: {
      on(name: string, listener: (...args: any[]) => Promise<any>) {
        hooks.set(name, listener)
        return () => hooks.delete(name)
      },
    },
    session: fixture.session, model: fixture.model,
  }
  const retained = agent.model
  const originalCurrent = retained.current
  const removeHook = fixture.installModelSelection(agent.ctx)
  const dispose = createSessionModelSelectionAdapter({ agents: { get: () => agent } }).install(() => route)
  const assemble = () => fixture.ctx.get('systemPrompt').assemble({ agent, modelSelection: retained.current() })
  const preStep = (messages: unknown[]) => hooks.get('agent/pre-step')!({
    agent, messages, signal: new AbortController().signal, step: 1, modelSelection: retained.current(),
  }, async () => ({ kind: 'enter', messages }))
  try {
    retained.select(route)
    for (let turn = 0; turn < 2; turn += 1) {
      const assembly = await assemble()
      assert.deepEqual(assembly.variables, { provider: route.provider, model: route.model })
      const input = [{ role: 'user', source: { kind: 'user' }, content: `Split D:\\video-${turn}.mp4 at 05:00` }]
      const decision = await preStep(input)
      assert.deepEqual(decision.messages, input)
    }
    assert.equal(agent.model, retained)
    route = { provider: 'codingns-cli-codex', model: 'another-codex' }
    retained.select(route)
    assert.deepEqual((await assemble()).variables, { provider: route.provider, model: route.model })
    const input = [{ role: 'user', source: { kind: 'user' }, content: 'Continue with the new model' }]
    const decision = await preStep(input)
    assert.equal(decision.messages.length, 2)
    assert.equal(decision.messages[1].source.kind, 'model-selection')
    assert.match(decision.messages[1].content[0].text, /selected-codex.*another-codex/u)
    previous = route
    const next = await preStep(input)
    assert.deepEqual(next.messages, input)
    assert.deepEqual(retained.current(), route)
    retained.select({ provider: 'native', model: 'updated-native' })
    previous = retained.current()
    assert.deepEqual(previous, { provider: 'native', model: 'updated-native' })
    assert.deepEqual((await assemble()).variables, { provider: previous.provider, model: previous.model })
    assert.deepEqual(nativeChoice, { provider: 'native', model: 'text-only', reasoningEffort: 'high' })
  } finally { dispose(); removeHook(); await fixture.dispose() }
  assert.equal(retained.current, originalCurrent)
})
