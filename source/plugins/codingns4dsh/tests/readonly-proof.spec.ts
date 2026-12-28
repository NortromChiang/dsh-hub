import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { CodexAppServerDriver } from '../src/host/cli-adapters/codex-driver.js'
import { createReadTrace, trackReadHelper, verifyReadTool } from '../src/host/cli-bridge/readonly-proof.js'

const command = 'cat docs/notes.md'
const item = { type: 'mcpToolCall', server: 'dsh_plan_readonly', tool: 'read_only_command',
  id: 'exec-00000000-0000-0000-0000-000000000001', arguments: { command }, status: 'inProgress' }
const digest = (s: string) => createHash('sha256').update(s).digest('hex')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'read-proof-'))
  const previous = process.env.CODINGNS_AUTOMATIC_TURN_DB
  process.env.CODINGNS_AUTOMATIC_TURN_DB = join(root, 'automatic.sqlite')
  t.after(() => {
    if (previous === undefined) delete process.env.CODINGNS_AUTOMATIC_TURN_DB
    else process.env.CODINGNS_AUTOMATIC_TURN_DB = previous
    rmSync(root, { recursive: true, force: true })
  })
  const input = {
    sessionId: 'test-session', cwd: join(root, 'workspace'), messages: [], prompt: '', plan: false,
    permission: { nativeApprovalMode: 'read-only', sandboxMode: 'read-only', approvalPolicy: 'never' },
    dispatchContext: { dshTurn: 5, rpcId: 'test-dispatch' },
    workflowServer: { entry: '/test/src/collaboration-stdio.mjs', port: 12001, token: 'test', id: 'grant' },
    onNativeReceipt: () => {},
  }
  mkdirSync(input.cwd)
  const query = { ...input.dispatchContext, sessionId: input.sessionId, cwd: input.cwd, callId: item.id, commandHash: digest(command),
    nativeSessionId: 'thread', nativeTurnId: 'turn', startedAt: Date.now(), completedAt: Date.now() + 60000 }
  return { root, input, query }
}

test('Codex and the limited MCP persist a single missing read after handoff, without recording the file or output', async t => {
  const { root, input, query } = fixture(t)
  const driver: any = new CodexAppServerDriver({ subscriptionOnly: true })
  let env
  const session: any = { threadId: '', planReadonly: true, skills: new Map(), performance: { beginTurn() {} }, rpc: {
    async request(method, params, options) {
      if (method === 'config/read') return { config: {} }
      if (method === 'thread/start') {
        env = params.config.mcp_servers.dsh_plan_readonly.env
        return { thread: { id: 'thread', modelProvider: 'openai' } }
      }
      if (method === 'turn/start') {
        options.onDispatch()
        return { turn: { id: 'turn' } }
      }
      throw new Error(method)
    },
  } }
  await driver.prepareTurnThread(session, input)
  await driver.startTurn(session, input)
  const path = env.CODINGNS_PLAN_TRACE
  assert.ok(path)
  const evidence = session.nativeEvidence
  const params = { threadId: 'thread', turnId: 'turn', item }
  evidence.observe({ method: 'item/started', params })
  evidence.observe({ method: 'item/completed', params: { ...params, turnId: 'other' } })
  // Compile the real service in isolation, replacing only the Linux helper
  // with a harmless executable that runs on both macOS and Linux.
  for (const name of ['plan-readonly-entry', 'readonly-proof']) {
    const source = readFileSync('src/host/cli-bridge/' + name + '.ts', 'utf8')
    writeFileSync(join(root, name + '.js'), ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText)
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  mkdirSync(join(root, 'plan-sandbox'))
  symlinkSync('/bin/echo', join(root, 'plan-sandbox/dsh-plan-cat'))
  const child = spawnSync(process.execPath, [join(root, 'plan-readonly-entry.js')], { env,
    input: JSON.stringify({ id: 44, method: 'tools/call', params: { name: item.tool, arguments: item.arguments } }) + '\n',
    encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stderr)
  assert.match(JSON.parse(child.stdout).result.content[0].text, /notes\.md/u)
  assert.equal(verifyReadTool(query), null)
  evidence.observe({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } })
  driver.dispose()
  const raw = readFileSync(path, 'utf8')
  assert.doesNotMatch(raw, /test-session|test-dispatch|notes\.md|exec-00000000|test-grant/u)
  assert.deepEqual(verifyReadTool(query), { stopped: true, callId: item.id, commandHash: query.commandHash, proofHash: digest(raw) })
  for (const diff of [{ sessionId: 'other' }, { cwd: '/' }, { nativeSessionId: 'other' }, { nativeTurnId: 'other' },
    { callId: 'other' }, { rpcId: 'other' }, { dshTurn: 6 }, { commandHash: digest('cat other') },
    { startedAt: query.completedAt }, { completedAt: query.startedAt - 1 }]) assert.equal(verifyReadTool({ ...query, ...diff }), null)
  for (const bad of [raw.slice(0, -1), raw + '{}\n', raw.replace('"close"', '"spawn"'), raw.replace('"pid":', '"pid":-'), raw.replace('"code":0', '"code":1')]) {
    writeFileSync(path, bad)
    assert.equal(verifyReadTool(query), null)
  }
  writeFileSync(path, raw)
  chmodSync(path, 0o644)
  assert.equal(verifyReadTool(query), null)
  chmodSync(path, 0o600)
  renameSync(path, path + '.original')
  symlinkSync(path + '.original', path)
  assert.equal(verifyReadTool(query), null)
})

test('one retry cannot close another call, all helpers must exit, and a late close cannot repair a sealed log', t => {
  const { input, query } = fixture(t)
  for (const [index, mode] of ['missing', 'running', 'unrelated', 'closed', 'duplicate', 'unconfirmed', 'signal'].entries()) {
    const dispatch = { ...input.dispatchContext, dshTurn: index + 1 }
    const trace = createReadTrace({ ...input, dispatchContext: dispatch })!
    assert.ok(trace)
    trace.observe('item/started', item)
    const retry = { ...item, id: 'exec-retry' }
    trace.observe('item/started', { ...retry, arguments: JSON.stringify(retry.arguments) })
    trace.observe('item/completed', retry)
    const first = mode === 'missing' ? undefined : trackReadHelper(trace.path, command, 23)
    if (mode === 'signal') first!(null, 'SIGKILL')
    else if (mode === 'unconfirmed') first!(null, null)
    else if (mode !== 'running') first?.(0, null)
    if (mode === 'duplicate') first!(0, null)
    if (mode === 'unrelated') trackReadHelper(trace.path, undefined, 25)
    trackReadHelper(trace.path, command, 24)!(0, null)
    trace.finish('thread', 'turn', 'completed')
    const check = () => verifyReadTool({ ...query, ...dispatch })
    assert.equal(!!check(), mode === 'closed' || mode === 'signal', mode)
    if (mode === 'running') { first!(0, null); assert.equal(check(), null) }
  }
})

test('wrong permissions, bindings, commands, terminal outcomes and multiple gaps fail closed', t => {
  const { input, query } = fixture(t)
  for (const diff of [{ workflowServer: undefined }, { sideSnapshot: true }, { plan: true }, { dispatchContext: {} },
    { onNativeReceipt: undefined }, { permission: {} }, { cwd: '/' }]) assert.equal(createReadTrace({ ...input, ...diff }), undefined)
  for (const [index, mode] of ['ambiguous', 'cancel', 'error', 'different-id', 'other', 'duplicate', 'closed', 'shell', 'escape', 'orphan', 'conflict'].entries()) {
    const dispatch = { ...input.dispatchContext, dshTurn: index + 1 }
    const current = { ...input, dispatchContext: dispatch }
    const trace = createReadTrace(current)!
    assert.equal(trace.bind(current), trace)
    assert.equal(trace.bind(current), undefined)
    const commandText = mode === 'shell' ? 'cat x && cat y' : mode === 'escape' ? 'cat ../x' : command
    trace.observe('item/started', { ...item, arguments: { command: commandText },
      ...(mode === 'different-id' ? { callId: 'other' } : {}), ...(mode === 'other' ? { server: 'other' } : {}) })
    if (mode === 'orphan') trace.observe('item/completed', { ...item, id: 'unknown' })
    if (mode === 'conflict') trace.observe('item/completed', item, 'different')
    if (mode === 'ambiguous') trace.observe('item/started', { ...item, id: 'another' })
    if (mode === 'duplicate') trace.observe('item/started', item)
    if (mode === 'closed') trace.observe('item/completed', item)
    trackReadHelper(trace.path, commandText, 21)?.(0, null)
    trace.finish('thread', 'turn', ['cancel', 'error'].includes(mode) ? mode : 'completed')
    assert.equal(verifyReadTool({ ...query, ...dispatch, commandHash: digest(commandText) }), null, mode)
  }
})
