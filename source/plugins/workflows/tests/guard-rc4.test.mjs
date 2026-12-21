// Reproduce the rc.4 admission gap without an installed DSH profile. Run the
// shipped controller methods against in-memory Agents and workspace storage.
// This is a method-level replay, not an end-to-end RPC or CLI smoke test.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const archive = process.env.DSH_WF_RC4_ARCHIVE ||
  fileURLToPath(new URL('../../../installers/rc4-20261217/linux-x64.tgz', import.meta.url))
const digest = '5e0ca30a34548a01a9c8cbb0203a957ffd1d36269a93996251d4c2aecaca2a54'
function section(source, start, end) {
  const left = source.indexOf(start)
  const right = source.indexOf(end, left)
  assert(left >= 0 && right > left, 'unexpected rc.4 archive format')
  return source.slice(left, right)
}

test('rc.4 negative control — a pre-step check alone cannot protect DSH role sessions', {
  skip: existsSync(archive) ? false : 'set DSH_WF_RC4_ARCHIVE to the pinned rc.4 Linux archive',
}, async () => {
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), digest)
  const read = name => execFileSync('tar', [
    '-xOf', archive, 'app/node_modules/@deepseek-ai/dsh-' + name + '/lib/index.js',
  ], {encoding:'utf8'})
  const session = read('api-session-controller')
  const workspace = read('workspace')
  const gateway = read('api-gateway')
  // Resource checks on Remote methods do not protect calls by an owner.
  assert.match(section(gateway, 'async prepareInvocation(request, control)', 'const invocation ='),
    /if \(request.peer.principal.kind !== "owner"\) \{[^]*this.ctx.remoteAccess.decide\(/)
  const {ApiSessionAgentController, SessionCommandController, WorkspaceRegistry} =
    runInNewContext([
      section(session, 'function hasApiSessionSubagentOwner', '//#endregion'),
      section(session, '//#region lib/types/commands.js', '//#endregion'),
      section(workspace, 'var WorkspaceRegistry = class', '//#endregion'),
      '({ApiSessionAgentController, SessionCommandController, WorkspaceRegistry})',
    ].join('\n'), {
      Symbol, Service:class {}, DEFAULT_INDEX_CONCURRENCY:4,
      z:{object:x => x, natural:() => ({min:() => ({default:x => x})})},
      RemoteError:class extends Error {
        constructor(code, message) { super(message); this.code = code }
      },
      SessionLogOffset:x => x, createUserMessage:x => x, remoteErrorOf:e => e,
    })
  const sessionId = 'synthetic-child'
  const events = []
  const agent = {
    id: sessionId, session: { header:{id:sessionId}, seq:0 },
    followup() { events.push('enqueued') }, steer() { events.push('steered') },
    cancel() { events.push('cancelled') },
  }
  const ctx = {
    agents: new Map([[sessionId, agent]]),
    sessions: new Map([[sessionId, agent.session]]),
    attachments:{ admitPromptContent: async x => x },
    fileUploads:{ bindPrompt:() => ({commit(){}, [Symbol.dispose](){}}) },
    get(key) { return this[key] },
    parallel(name) { events.push(name) },
    waterfall() { throw Error('unexpected activity check') },
  }
  const commands = new SessionCommandController(ctx, new ApiSessionAgentController(ctx))
  const submit = mode => commands.prompt({
    sessionId, requestId:'test-' + mode, mode, content:[{type:'text',text:'synthetic'}],
  }, {kind:'user'})
  await submit('queue')
  await submit('steer')
  commands.cancel({sessionId})
  assert.deepEqual(events, ['enqueued','steered','cancelled'])
  // Native child ownership covers some commands but not stop-on-archive.
  agent.session.header.origin = 'subagent'
  await assert.rejects(submit('queue'), {code:'session/agent-busy'})
  assert.throws(() => commands.cancel({sessionId}), {code:'session/agent-busy'})
  events.length = 0
  let state = {archivedSessionIds:[], pinnedSessionIds:[]}
  const registry = Object.assign(Object.create(WorkspaceRegistry.prototype), {
    ctx, enqueueOperation:fn => fn(), requireState:() => state,
    setState(next) { state = next; events.push('archive.persisted') },
  })
  await registry.archiveSession(sessionId, {stopActivity:true})
  assert.equal(state.archivedSessionIds[0], sessionId)
  assert.deepEqual(events, ['archive.persisted','workspace/session-stop','workspace/session-archived'])
})
