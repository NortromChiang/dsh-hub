import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { CodingNsCliSessionStore } from '../data/build/dist/host/cli-adapters/session-store.js'

const cwd = realpathSync(process.cwd())
const fingerprint = (...value: (string | number | undefined)[]) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const link = {
  sessionId: 'session-a3-test', projectId: 'project-test', workspaceId: 'workspace-test', cwd,
  adapterId: 'codex' as const, nativeSessionId: 'native-original',
  accountScope: fingerprint('codex:chatgpt', 'vault-user', 'vault-account'),
  storeId: fingerprint('codex:local-store', process.getuid?.(), cwd),
  hostId: 'host-test', sourceId: 'source-test', entryKey: 'entry-test', model: 'fixture-model',
}
const input = {
  sessionId: link.sessionId, adapterId: link.adapterId, cwd, providerSessionId: link.nativeSessionId,
  messages: [], prompt: 'new fixture prompt',
  permission: { sandboxMode: 'read-only' as const, approvalPolicy: 'never' as const },
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const output = []
  for await (const item of stream) output.push(item)
  return output
}

test('persists one guarded binding, rejects changes and leaves a read-only marker on detach', async t => {
  let durable: any[] = []
  let allow = true
  let launched = 0
  let obsoleteProbes = 0
  let lastInput: any
  const driver = {
    descriptor: { id: 'codex', name: 'Codex' },
    async probeSession() { obsoleteProbes++; return { state: 'missing' } },
    async *executeTurn(input: any) {
      launched++
      lastInput = input
      yield { type: 'session-binding', providerSessionId: input.providerSessionId }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const store = new CodingNsCliSessionStore({ persistence: { async write(records) { durable = structuredClone([...records]) } } })
  const registry = new CodingNsCliAdapterRegistry([driver as never], {}, {
    sessionStore: store,
    verifyHistoryTarget: async link => link.entryKey === 'entry-test',
    historyImport: () => ({
      protectsSession: () => false,
      async verifyContinuation(request) { assert.deepEqual(request, link); return allow },
    }),
  })
  t.after(() => registry.dispose())
  assert.deepEqual(await registry.bindHistorySession(link), link)
  assert.deepEqual(await registry.bindHistorySession(link), link)
  await assert.rejects(registry.bindHistorySession({ ...link, entryKey: 'unverified-seed' }), /原生绑定不可用/)
  assert.deepEqual(durable.map(row => row.historyBinding), [link])
  await assert.rejects(registry.bindHistorySession({ ...link, sessionId: 'another-dsh' }), /原生绑定不可用/)
  assert.throws(() => registry.setSession(link.sessionId, { adapterId: 'dsh' }), /原生绑定不可用/)
  assert.throws(() => registry.setSession(link.sessionId, { adapterId: 'codex', providerSessionId: 'substitute' }), /原生绑定不可用/)
  allow = false
  await assert.rejects(collect(registry.execute(input)), /原生绑定不可用/)
  assert.equal(launched, 0)
  allow = true
  await collect(registry.execute(input))
  assert.equal(launched, 1)
  assert.deepEqual(lastInput.historyBinding, link)
  assert.equal((await registry.listSessions())[0]?.historyBinding, undefined)
  assert.equal(obsoleteProbes, 0)
  assert.equal(await registry.unbindHistorySession(link.sessionId, 'unrelated-entry'), false)
  assert.equal(await registry.unbindHistorySession(link.sessionId, link.entryKey), true)
  assert.equal(registry.inspectHistoryBinding(link.sessionId), null)
  assert.equal(durable[0]?.historyReadOnly, true)
  assert.equal(durable[0]?.providerSessionId, undefined)
  await assert.rejects(collect(registry.execute(input)), /原生绑定不可用/)
  assert.equal(launched, 1)
})

test('a reopened guarded binding requires the A3 source service before native execution', async t => {
  const store = new CodingNsCliSessionStore()
  store.sync([{
    dshSessionId: link.sessionId, adapterId: link.adapterId, providerSessionId: link.nativeSessionId,
    historyBinding: link, status: 'idle', createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z',
  }])
  const driver = {
    descriptor: { id: 'codex', name: 'Codex' },
    async *executeTurn() { assert.fail('unverified provider executed') },
  }
  const registry = new CodingNsCliAdapterRegistry([driver as never], {}, { sessionStore: store })
  t.after(() => registry.dispose())
  assert.deepEqual(registry.inspectHistoryBinding(link.sessionId), link)
  await assert.rejects(collect(registry.execute(input)), /原生绑定不可用/)
})

function fakeCodex({ user = 'vault-user', resumeId = link.nativeSessionId, archived = false, sideId = 'native-side', missingAccount = false,
  planAvailable = true, terminal = 'completed', verified = 'interrupted', lastId = 'new-turn-1', literal = '',
  planChunks = ['Plan'], planFinal = 'Plan details' as string | null, planId = 'plan-item' } = {}) {
  const calls: { method: string; params: Record<string, any> }[] = []
  const launch: string[][] = []
  const permissionReplies: unknown[] = []
  let retired = 0
  const metadata = {
    id: link.nativeSessionId, modelProvider: 'openai', cwd, source: 'appServer',
    status: { type: 'idle' }, canAcceptDirectInput: true, reasoningEffort: 'low',
  }
  const driver = new CodexAppServerDriver({
    subscriptionOnly: true, codexHome: cwd, binaries: ['fake-codex'],
    spawnSync: (() => ({ status: 0, stdout: 'codex 1.0.0', stderr: '' })) as never,
    spawn: ((_command: string, args: string[]) => {
      launch.push(args)
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const send = (message: unknown) => stdout.write(JSON.stringify(message) + '\n')
      const stdin = { write(raw: string) {
        const { id, method, params = {}, result: permissionReply } = JSON.parse(raw)
        if (typeof method !== 'string' && permissionReply !== undefined) {
          permissionReplies.push(permissionReply)
          return
        }
        calls.push({ method, params })
        if (id === undefined) return
        let result: unknown = {}
        switch (method) {
          case 'initialize': result = { codexHome: cwd }; break
          case 'account/read': result = {
            account: missingAccount ? null : { type: 'chatgpt' }, requiresOpenaiAuth: true, userId: user,
            workspaceRouting: { chatgptAccountId: 'vault-account' },
          }; break
          case 'thread/read': result = { thread: metadata }; break
          case 'thread/list': result = { data: archived ? [] : [metadata], nextCursor: null }; break
          case 'thread/resume': result = { thread: { ...metadata, id: resumeId }, model: 'fixture-model' }; break
          case 'thread/start': result = { thread: { ...metadata, id: sideId }, model: 'fixture-model' }; break
          case 'config/read': result = { config: { mcp_servers: { workspace_tools: { enabled: true } } } }; break
          case 'collaborationMode/list': result = { data: planAvailable ? [{ mode: 'plan' },{ mode: 'default' }] : [] }; break
          case 'turn/interrupt': send({id,error:{code:-32603,message:'lost interrupt'}}); return
          case 'thread/turns/list': result = {data:[{id:lastId,status:verified}]}; break
          case 'turn/start': {
            const turnId = `new-turn-${calls.filter(call => call.method === 'turn/start').length}`
            if (params.threadId === sideId) {
              const context = { threadId: sideId, turnId, itemId: 'side-item' }
              send({ id: 'side-approval', method: 'item/fileChange/requestApproval', params: context })
              send({ method: 'item/agentMessage/delta', params: { ...context, delta: 'Side answer' } })
            }
            if (literal) send({method:'item/agentMessage/delta',params:{threadId:params.threadId,turnId,itemId:'plain',delta:literal}})
            else if (params.collaborationMode?.mode === 'plan') {
              const context = { threadId: link.nativeSessionId, turnId, itemId: 'plan-item' }
              send({ id: 'write-approval', method: 'item/fileChange/requestApproval', params: context })
              for (const delta of planChunks) send({ method: 'item/plan/delta', params: { ...context, delta } })
              if (planFinal !== null) send({ method: 'item/completed', params: { ...context, itemId: planId,
                item: { type: 'plan', id: planId, text: planFinal } } })
            }
            result = { turn: { id: turnId, status: terminal } }
            break
          }
          default: assert.fail(`Unexpected Codex history RPC: ${method}`)
        }
        send({ id, result })
      } }
      return { stdin, stdout, stderr, kill() { retired++; stdout.end(); stderr.end(); return true } }
    }) as never,
  })
  return { driver, calls, launch, permissionReplies, get retired() { return retired } }
}

test('only a verified pre-dispatch account failure settles the writer without a native turn', async t => {
  const { calls, driver } = fakeCodex({ missingAccount: true })
  const events: unknown[] = []
  let closed = 0
  const target = { ...link, epoch: 6 }
  const registry = new CodingNsCliAdapterRegistry([driver], {}, {
    historyImport: () => ({
      protectsSession: () => false,
      crossProvider: {
        route: () => target, supports: () => true,
        async begin() {
          return { target, snapshot: 'current summary', observe(e: unknown) { events.push(e) },
            accepted() { assert.fail('unexpected dispatch') }, close() { closed++ } }
        },
      },
    } as never),
  })
  t.after(() => registry.dispose())
  await assert.rejects(collect(registry.execute(input)), /订阅账户无法确认/)
  assert.deepEqual(calls.map(x => x.method), ['initialize', 'initialized', 'account/read'])
  assert.deepEqual(events.splice(0), [{ type: 'finish', reason: 'error' }])
  assert.equal(closed, 1)
  // An untyped transport error with identical wording proves nothing about dispatch.
  driver.executeTurn = async function* () { throw new Error('Codex 订阅账户无法确认') }
  await assert.rejects(collect(registry.execute(input)), /订阅账户无法确认/)
  assert.deepEqual(events, [])
  assert.equal(closed, 2)
})

test('the official driver resumes the exact native thread and sends one prompt after scope checks', async t => {
  const { driver, calls } = fakeCodex()
  t.after(() => driver.dispose())
  await collect(driver.executeTurn({ ...input, historyBinding: link }))
  const resumes = calls.filter(call => call.method === 'thread/resume')
  assert.equal(resumes.length, 1)
  assert.equal(resumes[0]?.params.threadId, link.nativeSessionId)
  assert.equal(resumes[0]?.params.excludeTurns, true)
  const starts = calls.filter(call => call.method === 'turn/start')
  assert.equal(starts.length, 1)
  assert.equal(starts[0]?.params.threadId, link.nativeSessionId)
  assert.equal(starts[0]?.params.effort, 'low')
  assert.deepEqual(starts[0]?.params.input, [{ type: 'text', text: input.prompt }])
  assert.equal(calls.some(call => call.method === 'thread/start' || call.method === 'thread/fork'), false)
})

test('the official driver blocks a different account, an archived or substituted native thread', async t => {
  for (const options of [{ user: 'other' }, { archived: true }, { resumeId: 'wrong-id' }]) {
    const { driver, calls } = fakeCodex(options)
    t.after(() => driver.dispose())
    await assert.rejects(collect(driver.executeTurn({ ...input, historyBinding: link })), /Codex/)
    assert.equal(calls.some(call => call.method === 'turn/start' || call.method === 'thread/start'), false)
  }
})

test('only a matching completed Plan item can close a streamed proposal across RPC boundaries', async () => {
  const body = '# 标题\r\n1. 测试\r\n   </proposed_plan>\r\n2. 暂不部署。'
  const replay = async (planChunks: string[], planFinal: string | null, planId = 'plan-item') => {
    const { driver } = fakeCodex({ planChunks, planFinal, planId })
    try {
      const events = await collect(driver.executeTurn({ ...input, historyBinding: link, modelId: 'fixture-model', plan: true }))
      assert.ok(events.some(e => e.type === 'finish' && e.reason === 'stop'))
      return events.filter(e => e.type === 'text-delta').map(e => e.text)
    } finally { await driver.dispose() }
  }
  for (const chunks of [[body], [...body], [body.slice(0, -10), body.slice(-10)]]) {
    assert.ok(!(await replay(chunks, null)).join('').includes('</proposed_plan>'))
  }
  assert.ok(!(await replay([...body], body.replace('暂不部署', '禁止提交'))).join('').includes('</proposed_plan>'))
  assert.ok(!(await replay([...body], body, 'different-item')).join('').includes('</proposed_plan>'))
  const example = '~~~中文\n' + body + '\n~~~\n3. 禁止覆盖。'
  assert.equal((await replay([...example], example)).join(''), '\n<proposed_plan>\n' + example + '\n</proposed_plan>\n')
  assert.deepEqual(await replay(['一', '二', '三'], '一二三'), ['\n<proposed_plan>\n一', '二', '三', '\n</proposed_plan>\n'])
  assert.deepEqual(await replay([], '完整计划'), ['\n<proposed_plan>\n完整计划\n</proposed_plan>\n'])
})

test('native Plan is read-only before confirmation and Default resumes the same thread', async t => {
  const { driver, calls, launch, permissionReplies } = fakeCodex()
  t.after(() => driver.dispose())
  const accepted: [string, string | undefined][] = []
  const planned = { ...input, historyBinding: link, modelId: 'fixture-model',
    permission: { sandboxMode: 'workspace-write' as const, approvalPolicy: 'ask' as const },
    onNativeTurnAccepted: async (thread: string, turn?: string) => { accepted.push([thread, turn]) },
  }
  const events = await collect(driver.executeTurn({ ...planned, plan: true }))
  assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join('').trim(), '<proposed_plan>\nPlan details\n</proposed_plan>')
  assert.deepEqual(permissionReplies, [{ decision: 'decline' }])

  await collect(driver.executeTurn({ ...planned, plan: false }))
  const resumes = calls.filter(call => call.method === 'thread/resume').map(call => call.params)
  const turns = calls.filter(call => call.method === 'turn/start').map(call => call.params)
  assert.equal(launch.length, 2)
  assert.ok(launch[0]?.includes('sandbox_mode="read-only"'))
  assert.ok(launch[0]?.includes('approval_policy="never"'))
  const disabled = (args: string[], feature: string) => args.some((value, index) => value === '--disable' && args[index + 1] === feature)
  assert.ok(launch.every(args => disabled(args, 'goals')))
  assert.ok(launch[0] && disabled(launch[0], 'hooks') && disabled(launch[0], 'plugins') && disabled(launch[0], 'apps'))
  assert.ok(launch[1] && !disabled(launch[1], 'hooks'))
  assert.deepEqual(resumes.map(value => [value.threadId, value.sandbox, value.approvalPolicy]), [
    [link.nativeSessionId, 'read-only', 'never'], [link.nativeSessionId, 'workspace-write', 'on-request'],
  ])
  assert.deepEqual(resumes[0]?.config, { mcp_servers: { workspace_tools: { enabled: false } } })
  assert.equal(resumes[1]?.config, undefined)
  assert.deepEqual(turns[0]?.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.equal(turns[0]?.approvalPolicy, 'never')
  assert.deepEqual(turns[0]?.collaborationMode, {
    mode: 'plan', settings: { model: 'fixture-model', reasoning_effort: 'low', developer_instructions: null },
  })
  assert.equal(turns[1]?.collaborationMode.mode, 'default')
  assert.equal(turns[1]?.sandboxPolicy.type, 'workspaceWrite')
  assert.deepEqual(accepted, [[link.nativeSessionId, 'new-turn-1'], [link.nativeSessionId, 'new-turn-2']])
})

test('a receipt failure after native acceptance does not launch the prompt again', async t => {
  const { driver, calls } = fakeCodex()
  t.after(() => driver.dispose())
  await assert.rejects(collect(driver.executeTurn({
    ...input,
    historyBinding: link,
    onNativeTurnAccepted: async (thread, turn) => {
      assert.equal(thread, link.nativeSessionId)
      assert.equal(turn, 'new-turn-1')
      throw new Error('fixture receipt unavailable')
    },
  })), /fixture receipt unavailable/)
  assert.equal(calls.filter(call => call.method === 'turn/start').length, 1)
})

const sideInput = {
  ...input, sessionId: 'codingns-side-test', providerSessionId: undefined, sideSnapshot: true,
  historyBinding: link, modelId: link.model,
  permission: { sandboxMode: 'danger-full-access' as const, approvalPolicy: 'ask' as const },
}

test('cross-provider dispatch preserves the imported identity and only carries selected messages', async t => {
  const captured: any[] = []
  const accepted: string[] = []
  let settled = 0
  const target = {
    epoch: 1, adapterId: 'antigravity' as const, cwd, hostId: link.hostId,
    model: 'gemini-example', storeId: 'second-store', accountScope: 'second-owner',
  }
  const destination = {
    descriptor: { id: target.adapterId, name: 'Antigravity' },
    async *executeTurn(input: any) {
      captured.push(input)
      yield { type: 'session-binding', providerSessionId: 'destination' }
      await input.onNativeTurnAccepted('destination')
      yield { type: 'text-delta', text: 'answer' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  let transferred = false
  const registry = new CodingNsCliAdapterRegistry([
    { descriptor: { id: 'codex', name: 'Codex' } } as never, destination as never,
  ], {}, {
    sessionStore: new CodingNsCliSessionStore({ persistence: { async write() {} } }),
    verifyHistoryTarget: async () => true,
    historyImport: () => ({
      protectsSession: () => true, verifyContinuation: async () => true,
      crossProvider: {
        route: () => transferred ? target : null,
        supports: () => true,
        async *streamNative() { assert.fail('unexpected native provider') },
        async begin(request: any) {
          assert.equal(request.epoch, 1)
          return { target, snapshot: 'approved summary', observe() {}, accepted(id: string) { accepted.push(id) }, close() { settled++ } }
        },
      },
    }),
  })
  t.after(() => registry.dispose())
  await registry.bindHistorySession(link)
  transferred = true
  assert.equal(registry.getSession(link.sessionId).adapterId, target.adapterId)
  await assert.rejects(collect(registry.execute(input)), /原生绑定不可用/)
  await assert.rejects(registry.unbindHistorySession(link.sessionId, link.entryKey), /原生绑定不可用/)
  const turn = { ...input, adapterId: target.adapterId, providerSessionId: undefined,
    messages: [{ role: 'user', content: 'private source' }] as never }
  const output = await collect(registry.execute(turn))
  assert.equal(output.at(-1)?.type, 'finish')
  assert.deepEqual(accepted, ['destination'])
  assert.equal(settled, 1)
  assert.deepEqual(captured[0].messages, [])
  assert.equal(captured[0].providerSessionId, undefined)
  assert.equal(captured[0].historyBinding, undefined)
  assert.equal(captured[0].subscriptionTarget.accountScope, target.accountScope)
  assert.match(captured[0].prompt, /approved summary/)
  assert.doesNotMatch(captured[0].prompt, /private source/)
  assert.deepEqual(registry.inspectHistoryBinding(link.sessionId), link)
})

test('Codex snapshot uses a dedicated read-only child and sends only to its new native thread', async t => {
  const fixture = fakeCodex()
  const { driver, calls, launch, permissionReplies } = fixture
  t.after(() => driver.dispose())
  const events = await collect(driver.executeTurn(sideInput))
  const threads = calls.filter(call => call.method.startsWith('thread/'))
  assert.deepEqual(threads.map(thread => thread.method), ['thread/start'])
  assert.deepEqual(threads[0]?.params.config, { mcp_servers: { workspace_tools: { enabled: false } } })
  assert.equal(threads[0]?.params.sandbox, 'read-only')
  assert.equal(threads[0]?.params.approvalPolicy, 'never')
  assert.equal(launch.length, 1)
  const args = launch[0] ?? []
  assert.ok(args.includes('sandbox_mode="read-only"'))
  assert.ok(args.includes('approval_policy="never"'))
  for (const feature of ['goals', 'hooks', 'plugins', 'apps', 'computer_use']) {
    assert.ok(args.some((value, index) => value === '--disable' && args[index + 1] === feature), feature)
  }
  const turns = calls.filter(call => call.method === 'turn/start')
  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.params.threadId, 'native-side')
  assert.deepEqual(turns[0]?.params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  assert.equal(turns[0]?.params.approvalPolicy, 'never')
  assert.equal(turns[0]?.params.collaborationMode, undefined)
  assert.deepEqual(permissionReplies, [{ decision: 'decline' }])
  assert.ok(events.some(event => event.type === 'session-binding' && event.providerSessionId === 'native-side'))
  assert.ok(events.some(event => event.type === 'text-delta' && event.text === 'Side answer'))
  assert.equal(fixture.retired, 1)
})

test('Codex snapshot never submits content after an account mismatch or a reused native ID', async t => {
  for (const options of [{ user: 'other' }, { sideId: link.nativeSessionId }]) {
    const fixture = fakeCodex(options)
    t.after(() => fixture.driver.dispose())
    await assert.rejects(collect(fixture.driver.executeTurn(sideInput)), /Codex/)
    assert.equal(fixture.calls.some(call => call.method === 'turn/start'), false)
    assert.equal(fixture.retired, 1)
  }
})

test('the dedicated Codex snapshot child is retired when the consumer stops before finish', async t => {
  const fixture = fakeCodex()
  t.after(() => fixture.driver.dispose())
  for await (const event of fixture.driver.executeTurn(sideInput)) {
    if (event.type === 'text-delta') break
  }
  assert.equal(fixture.calls.filter(call => call.method === 'turn/start').length, 1)
  assert.equal(fixture.retired, 1)
  await fixture.driver.releaseHistorySession(sideInput.sessionId)
})

test('handoff retires only the exact settled native Codex turn after cancellation', async () => {
  for (const mode of ['settled','different','unknown','pending','changed','closed','next-turn']) {
    const {driver}=fakeCodex()
    const sessions=(driver as any).sessions
    let disposed=false, calls=0
    const session={
      threadId:'thread', turnId:'a', pendingQuestions:new Map(),pendingPermissions:new Map(),
      rpc:{
        async request(method:string,params:any) {
          assert.equal(method,'thread/turns/list')
          assert.equal(params.threadId,'thread')
          assert.equal(params.limit,1)
          calls++
          if(mode==='closed')throw new Error('closed')
          if(mode==='changed')session.turnId='b'
          if(mode==='pending')session.pendingPermissions.set('p',{})
          if(mode==='next-turn')sessions.set('test',{})
          return {data:[{id:mode==='different'?'b':'a',status:mode==='unknown'?'unknown':calls===1&&mode==='settled'?'inProgress':'interrupted'}]}
        },
        async disposeAndWait(){disposed=true},
      },
    }
    sessions.set('test',session)
    try {
      if(mode==='settled'){
        await driver.releaseHistorySession('test')
        assert.equal(calls,2)
        assert.equal(sessions.has('test'),false)
        assert(disposed)
      } else {
        await assert.rejects(driver.releaseHistorySession('test'))
        assert(sessions.has('test'))
        assert.equal(disposed,false)
      }
    } finally {
      sessions.clear()
      await driver.dispose()
    }
  }
})

test('full side turn keeps a new Codex thread and uses the workspace with explicit full access', async t => {
  const { driver, calls, launch } = fakeCodex()
  t.after(() => driver.dispose())
  const full = { nativeApprovalMode: 'full-access', sandboxMode: 'danger-full-access', approvalPolicy: 'never' } as const
  await collect(driver.executeTurn({ ...sideInput, sideFullAccess: true, plan: false, permission: full }))
  const threads = calls.filter(c => c.method.startsWith('thread/'))
  assert.deepEqual(threads.map(c => c.method), ['thread/start'])
  assert.equal(threads[0]?.params.sandbox, 'danger-full-access')
  assert.equal(threads[0]?.params.cwd, cwd)
  assert.ok(launch[0]?.includes('sandbox_mode="danger-full-access"'))
  const turn = calls.find(c => c.method === 'turn/start')?.params
  assert.equal(turn?.threadId, 'native-side')
  assert.deepEqual(turn?.sandboxPolicy, { type: 'dangerFullAccess' })
  assert.equal(turn?.approvalPolicy, 'never')
})

test('a stale side request or mismatched full permission never grants Codex full access', async t => {
  const full = { nativeApprovalMode: 'full-access', sandboxMode: 'danger-full-access', approvalPolicy: 'never' } as const
  for (const partial of [{}, { sideFullAccess: true, permission: { ...full, approvalPolicy: 'ask' } },
    { sideFullAccess: true, plan: undefined }, { sideFullAccess: true, permission: { ...full, nativeApprovalMode: 'manual' } }]) {
    const { driver, calls } = fakeCodex()
    t.after(() => driver.dispose())
    await collect(driver.executeTurn({ ...sideInput, plan: false, permission: full, ...partial } as never))
    assert.equal(calls.find(c => c.method === 'thread/start')?.params.sandbox, 'read-only')
  }
})

test('only the explicit side access selection reaches the driver and never inherits the main thread', async t => {
  const seen: any[] = []
  const driver = {
    descriptor: { id: 'codex', name: 'Codex' },
    async *executeTurn(input: any) {
      seen.push(input)
      yield { type: 'session-binding', providerSessionId: 'independent' }
      yield { type: 'text-delta', text: '正在读取。', messageId: 'note' }
      yield { type: 'tool-event', toolName: 'shell', status: 'completed' }
      yield { type: 'text-delta', text: '### 标', messageId: 'answer' }
      yield { type: 'text-delta', text: '题', messageId: 'answer' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const registry = new CodingNsCliAdapterRegistry([driver as never], {})
  t.after(() => registry.dispose())
  for (const extra of [{}, { fullAccess: true }, { projectRead: true }]) {
    const answer = await registry.askSubscription({ target: { ...link, epoch: 0 }, snapshot: '{}', question: 'check', signal: new AbortController().signal, ...extra })
    assert.equal(answer.text, '正在读取。\n\n### 标题')
  }
  assert.deepEqual(seen.map(i => i.permission.sandboxMode), ['read-only', 'danger-full-access', 'read-only'])
  assert.equal(seen[1].sideFullAccess, true)
  assert.equal(seen[1].plan, false)
  assert.doesNotMatch(seen[1].prompt, /只读侧聊|无需执行工具/)
  assert.ok(seen.every(i => i.sideSnapshot && !i.providerSessionId && i.cwd === cwd))
})

test('a new subscription can use the verified Host full default without restoring stale permissions', async t => {
  const driver = { descriptor: { id: 'codex', name: 'Codex' }, async *executeTurn() {} }
  const registry = new CodingNsCliAdapterRegistry([driver as never], {})
  t.after(() => registry.dispose())
  const main = { subscriptionOnly: true, fullAccessDefault: true }
  assert.equal(registry.setSession('new', {adapterId:'codex'},main).nativeApprovalMode, 'full-access')
  assert.notEqual(registry.setSession('no-default', {adapterId:'codex'},{subscriptionOnly:true}).nativeApprovalMode,'full-access')
  registry.setSession('old', {adapterId:'codex',nativeApprovalMode:'read-only'},main)
  assert.equal(registry.setSession('old', {adapterId:'codex',modelId:'other'},main).nativeApprovalMode,'read-only')
  assert.notEqual(registry.setSession('child', {adapterId:'codex',origin:'subagent'},main).nativeApprovalMode,'full-access')
})

test('cancel before driver entry settles exactly once but a late abort after tool acceptance remains uncertain', async t => {
  for (const phase of ['begin','dispatch','dispatch-failure','tool']) {
    const controller = new AbortController()
    const target = { ...link, epoch: 4 }
    let entered = 0, closed = 0, accepted = 0
    const events: any[] = []
    const registry = new CodingNsCliAdapterRegistry([{
      descriptor: { id:'codex', name:'Codex' },
      async *executeTurn(call: any) {
        entered++
        await call.onNativeTurnAccepted(link.nativeSessionId, 'turn')
        yield { type:'tool-event', callId:'one', status:'started', toolName:'shell' }
        controller.abort()
        throw new Error('lost driver')
      },
    } as never], {}, { historyImport: () => ({
      protectsSession: () => false,
      crossProvider: {
        route: () => target, supports: () => true,
        async begin(opts:any) {
          assert.equal(opts.signal,controller.signal)
          if (phase === 'begin') controller.abort()
          return {target, observe(event:any) { events.push(event) }, accepted(){accepted++}, close(){closed++}}
        },
      },
    } as never) })
    t.after(()=>registry.dispose())
    await assert.rejects(collect(registry.execute({...input,signal:controller.signal},undefined,()=>{
      if (phase === 'dispatch') controller.abort()
      if (phase === 'dispatch-failure') throw Error('invalid preparation')
    })))
    assert.equal(closed,1)
    assert.equal(entered,phase==='tool'?1:0)
    assert.equal(accepted,entered)
    if(phase==='tool') assert.deepEqual(events.map(e=>e.type),['tool-event'])
    else assert.deepEqual(events,[{type:'finish',reason:phase==='dispatch-failure'?'error':'cancel'}])
  }
})

test('side bridge journals identity and lifecycle before an interrupted driver exits and never copies tool content',async t=>{
  for(const mode of ['lost','cancel','error','wrong-id']){
    const evidence:any[]=[]
    const controller=new AbortController()
    const registry=new CodingNsCliAdapterRegistry([{
      descriptor:{id:'codex',name:'Codex'},
      async *executeTurn(call:any) {
        yield {type:'session-binding',providerSessionId:'other'}
        await call.onNativeTurnAccepted(mode==='wrong-id'?link.nativeSessionId:'other','turn')
        assert.equal(evidence.at(-1)?.nativeTurnId,'turn')
        yield {type:'tool-event',status:'started',callId:'edit',toolName:'shell',input:'sensitive-input',output:'sensitive-output'}
        if(mode==='lost')throw Error('disconnected')
        if(mode==='cancel')controller.abort()
        yield {type:'finish',reason:mode}
      },
    } as never],{}, {})
    t.after(()=>registry.dispose())
    await assert.rejects(registry.askSubscription({
      target:{...link,epoch:0},snapshot:'{}',question:'test',signal:controller.signal,
      onSideEvent:e=>{evidence.push(e)},
    }))
    assert.deepEqual(evidence.map(e=>e.type),mode==='wrong-id'?['session-binding']:['session-binding','accepted','tool-event'])
    assert.doesNotMatch(JSON.stringify(evidence),/sensitive|native-original/)
  }
})

test('awaits exact Codex status after failed interrupt and never treats a different turn as cancelled', async t => {
  for (const splitToolSteps of [false,true]) {
    for (const [verified,lastId,expect] of [
      ['interrupted','new-turn-1','cancel'], ['failed','new-turn-1','error'],
      ['completed','new-turn-1','completed'], ['interrupted','older-turn',undefined],
    ] as const) {
      const {driver,calls}=fakeCodex({terminal:'inProgress',verified,lastId})
      t.after(()=>driver.dispose())
      const controller=new AbortController(), evidence:any[]=[]
      await collect(driver.executeTurn({...input,splitToolSteps,historyBinding:link,signal:controller.signal,
        onNativeReceipt(e){evidence.push(e); if(e.kind==='accepted')controller.abort()},
      }))
      assert.equal(calls.filter(c=>c.method==='turn/start').length,1)
      assert.equal(calls.filter(c=>c.method==='turn/interrupt').length,1)
      assert.deepEqual(evidence.filter(e=>e.kind==='terminal').map(e=>e.outcome),expect?[expect]:[])
    }
  }
})
test('native receipt before dispatch, exact native Plan and ordinary agent XML are distinct',async t=>{
  const literal='<proposed_plan>\nonly an example\n</proposed_plan>'
  for(const sample of [{planAvailable:false},{literal},{planFinal:null},{planFinal:'Different'},{}]){
    const {driver,calls}=fakeCodex(sample)
    t.after(()=>driver.dispose())
    const evidence:any[]=[]
    const task=collect(driver.executeTurn({...input,historyBinding:link,modelId:'fixture-model',plan:true,
      onNativeReceipt(e){evidence.push(e)}}))
    if(sample.planAvailable===false) {
      await assert.rejects(task,/计划模式/)
      assert.deepEqual(evidence.map(e=>e.kind),['preparing'])
      assert.ok(!calls.some(c=>c.method==='turn/start'))
    } else {
      await task
      assert.equal(evidence.filter(e=>e.kind==='terminal').length,1)
      assert.deepEqual(evidence.filter(e=>e.kind==='plan').map(e=>e.markdown),Object.keys(sample).length?[]:['Plan details'])
    }
  }
})

test('Codex rechecks a task worktree after preflight before writing turn/start',async t=>{
  const {driver,calls}=fakeCodex({})
  t.after(()=>driver.dispose())
  let checked=0
  const evidence:any[]=[]
  await assert.rejects(collect(driver.executeTurn({...input,historyBinding:link,modelId:'fixture-model',
    verifyExecutionRoot:async()=>{checked++;throw Error('worktree removed')},
    onNativeReceipt(e){evidence.push(e)}})),/worktree removed/)
  assert.equal(checked,1)
  assert.deepEqual(evidence.map(e=>e.kind),['preparing'])
  assert.ok(!calls.some(c=>c.method==='turn/start'))
})

test('compaction revalidates the bound checkout and blocks unresolved writers',async t=>{
  const calls:string[]=[]
  let available=true, busy=false
  const driver={descriptor:{id:'codex',name:'Codex'},
    async compact(value:{cwd:string}){calls.push(value.cwd);return {compacted:true}}}
  const registry=new CodingNsCliAdapterRegistry([driver as never],{},{
    resolveBoundRoot:async id=>{assert.equal(id,input.sessionId); if(!available)throw Error('worktree changed');return '/bound'},
    historyImport:()=>({protectsSession:()=>false,crossProvider:{
      route:()=>null,supports:()=>true,canCompact:()=>!busy,
    }} as never),
  })
  t.after(()=>registry.dispose())
  registry.setSession(input.sessionId,{adapterId:'codex',providerSessionId:'native'})
  const run=()=>registry.compact(input.sessionId,'/original',new AbortController().signal)
  await run()
  busy=true
  await assert.rejects(run(),/尚未确认/)
  busy=false
  available=false
  await assert.rejects(run(),/worktree changed/)
  assert.deepEqual(calls,['/bound'])
})
