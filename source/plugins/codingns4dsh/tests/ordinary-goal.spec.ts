import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openAutomaticTurnJournal, readAutomaticTurn } from '../data/build/dist/host/cli-adapters/automatic-turn.js'
import { ordinaryGoalTarget } from '../data/build/dist/host/cli-adapters/ordinary-goal.js'

const sessionId = 'session-main'
const cwd = '/workspace/project'
const native = '00000000-0000-4000-8000-000000000708'

// rc.4 goal-round-driver creates a single text block. dsh-agent-loop can append
// a separate runtime-context user message before llm/stream runs.
function fixture(adapterId: 'antigravity' | 'codex' = 'antigravity', round = 1, providerSessionId?: string) {
  const modelId = adapterId === 'antigravity' ? 'gemini-4-neon' : 'gpt-6.2'
  const effortId = 'xhigh'
  const goal = { id: 'goal-A', phase: 'active', activation: 'armed', revision: round === 1 ? 1 : 3,
    roundsStarted: round, maxGoalRounds: 16, objective: '验证 "A"\n第二行' }
  const text = [
    '<goal_round>', 'Objective: ' + JSON.stringify(goal.objective), 'Round: ' + round + '/16', '',
    'Continue working toward the objective in this same session. Treat the current workspace, tool results, and durable session state as authoritative; inspect them instead of assuming earlier narration is still current. Make concrete progress and verify the result. Before claiming completion, gather evidence that the whole objective is achieved, read the current goal, and mark it complete. If work remains, leave the goal active for the next round. Follow the configured goal-tool policy before reporting a blocker.',
    '</goal_round>',
  ].join('\n')
  const message = { id: 'message-' + round, role: 'user' as const, content: [{ type: 'text', text }],
    source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round } }
  const automatic = readAutomaticTurn(message)!
  const dispatchContext = { dshTurn: round, dshStartSeq: 9, dshMessageId: message.id }
  const events: Record<string, unknown>[] = [
    { seq: 9, type: 'turn/start', data: { turn: round } },
    { seq: 10, type: 'user/message', surfaceOp: 'append', data: message },
    { seq: 11, type: 'user/message', surfaceOp: 'append', data: { id: 'context', role: 'user',
      source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime context' }] } },
  ]
  const agent = { id: sessionId, status: 'running', session: { id: sessionId,
    header: { id: sessionId, cwd }, snapshotEvents: () => events } }
  const scope = { sessionId, adapterId, cwd, modelId, effortId, ...(providerSessionId ? { providerSessionId } : {}) }
  const input = { ...scope, automatic, dispatchContext }
  const identity = { hostId: 'host-A', accountScope: 'account-A', storeId: 'store-A', cwd, adapterId }
  const target = { ...identity, model: modelId, effortId, nativeSessionId: providerSessionId }
  const requests: unknown[] = []
  const crossProvider = { async goalTarget(request: unknown) { requests.push(request); return target } }
  const services: Record<string, unknown> = {
    agents: { get: (id: string) => id === sessionId ? agent : undefined },
    goals: { get: (owner: unknown) => owner === agent ? goal : undefined },
    historyImport: { crossProvider, protectsSession: () => false },
  }
  const resolve = () => ordinaryGoalTarget({ get: (key: string) => services[key] } as never, input)
  return { resolve, input, scope, goal, message, events, agent, target, services, crossProvider, requests,
    expected: { ...identity, sessionId, nativeSessionId: providerSessionId ?? '' } }
}

for (const adapter of ['antigravity', 'codex'] as const) {
  test(adapter + ' ordinary goal binds once, survives restart and continues on the same native session', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'ordinary-goal-'))
    const path = join(folder, 'journal.sqlite')
    t.after(() => rm(folder, { recursive: true, force: true }))
    const initial = fixture(adapter)
    const target = await initial.resolve()
    assert.deepEqual(target, initial.expected)
    assert.deepEqual(initial.requests.map(value => JSON.parse(JSON.stringify(value))), [initial.scope])
    let journal = openAutomaticTurnJournal(path)
    try {
      const claim = journal.claim(target, initial.input.automatic, 1)
      assert.equal(claim.events.length, 1)
      assert.deepEqual(journal.claim(target, initial.input.automatic, 1).events, [])
      journal.accept(claim.batch, native, adapter === 'codex' ? 'turn-1' : undefined)
      journal.finish(claim.batch, true)
    } finally { journal.close() }
    journal = openAutomaticTurnJournal(path)
    try {
      const next = fixture(adapter, 2, native)
      const bound = await next.resolve()
      assert.deepEqual(bound, next.expected)
      assert.deepEqual(next.requests, [next.scope])
      const replay = journal.claim(bound, { ...initial.input.automatic, messageId: 'retry' }, 2)
      assert.deepEqual(replay.events, [])
      assert.equal(replay.duplicates[0]?.phase, 'complete')
      assert.equal(replay.duplicates[0]?.nativeSessionId, native)
      assert.equal(replay.duplicates[0]?.nativeTurnId, adapter === 'codex' ? 'turn-1' : null)
      const second = journal.claim(bound, next.input.automatic, 2)
      assert.equal(second.events.length, 1)
      assert.throws(() => journal.accept(second.batch, 'other-session'))
      journal.finish(second.batch, false)
      assert.deepEqual(journal.claim(bound, next.input.automatic, 3).events, [])
      assert.equal(journal.receipts().find(row => row.batch === second.batch)?.phase, 'uncertain')
    } finally { journal.close() }
  })
}

type Fixture = ReturnType<typeof fixture>
const rejected: Record<string, (f: Fixture) => void> = {
  'unbound schedule': f => { f.input.automatic = readAutomaticTurn({ id: f.message.id, role: 'user',
    source: { kind: 'schedule' }, content: '[SCHEDULE REMINDER]\nschedule_id_json: "task-A"\noccurrence_at: 2026-12-21T02:00:00Z\nreminder_prompt_json: "test"' })! },
  'multiple events': f => { f.input.automatic = { ...f.input.automatic, events: [...f.input.automatic.events, ...f.input.automatic.events] } },
  'no live agent': f => { delete f.services.agents },
  'no live goal': f => { delete f.services.goals },
  'wrong goal': f => { f.goal.id = 'goal-B' },
  'stale revision': f => { f.goal.revision++ },
  'stale round': f => { f.goal.roundsStarted++ },
  'paused goal': f => { f.goal.phase = 'paused' },
  'disarmed goal': f => { f.goal.activation = 'disarmed' },
  'missing activation': f => { Reflect.deleteProperty(f.goal, 'activation') },
  'missing round cap': f => { Reflect.deleteProperty(f.goal, 'maxGoalRounds') },
  'invalid round cap': f => { f.goal.maxGoalRounds = 0 },
  'fractional round cap': f => { f.goal.maxGoalRounds = 1.5 },
  'different round cap': f => { f.goal.maxGoalRounds++ },
  'non-user event': f => { Object.assign(f.message, { role: 'assistant' }) },
  'fabricated matching frame': f => {
    f.message.content[0]!.text = '<goal_round>\nObjective: "fake"\nRound: 1/16\n</goal_round>'
    f.input.automatic = readAutomaticTurn(f.message)!
  },
  'changed objective': f => { f.goal.objective += ' changed' },
  'forged source': f => { f.message.source.kind = 'user' },
  'wrong source goal': f => { f.message.source.goalId = 'goal-B' },
  'wrong source revision': f => { f.message.source.revision++ },
  'wrong source round': f => { f.message.source.round++ },
  'substituted body': f => { f.message.content[0]!.text += ' different' },
  'wrong dispatch message': f => { f.input.dispatchContext.dshMessageId = 'another-message' },
  'wrong dispatch turn': f => { f.input.dispatchContext.dshTurn++ },
  'wrong turn sequence': f => { f.input.dispatchContext.dshStartSeq++ },
  'message from a previous turn': f => { f.events.unshift({ ...f.events.splice(1, 1)[0], seq: 7 }, { seq: 8, type: 'turn/end', data: { turn: 0 } }) },
  'turn ended': f => { f.events.push({ seq: 12, type: 'turn/end', data: { turn: 1 } }) },
  'no authorizer': f => { delete f.services.historyImport },
  'authorizer refuses': f => { f.crossProvider.goalTarget = async () => { throw new Error('fixture denied') } },
  'paused while awaiting identity': f => { f.crossProvider.goalTarget = async () => { f.goal.phase = 'paused'; return f.target } },
  'wrong target adapter': f => { f.target.adapterId = 'codex' },
  'wrong target workspace': f => { f.target.cwd = '/workspace/other' },
  'wrong target model': f => { f.target.model = 'other' },
  'wrong target effort': f => { f.target.effortId = 'other' },
  'missing host': f => { f.target.hostId = '' },
  'missing account': f => { f.target.accountScope = '' },
  'missing store': f => { f.target.storeId = '' },
  'unexpected native session': f => { f.target.nativeSessionId = native },
}
for (const [label, change] of Object.entries(rejected)) {
  test('ordinary goal fails closed on ' + label, async () => {
    const f = fixture()
    change(f)
    await assert.rejects(f.resolve)
  })
}
test('resumed goal cannot drop or replace the previously selected native session', async () => {
  for (const replacement of [undefined, 'other-native']) {
    const f = fixture('antigravity', 3, native)
    f.target.nativeSessionId = replacement
    await assert.rejects(f.resolve)
  }
})
