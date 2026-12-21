import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FeatureRegistry } from '../data/build/dist/features/registry.js'
import { GOAL_COMPLETE_LINE, openAutomaticTurnJournal } from '../data/build/dist/host/cli-adapters/automatic-turn.js'
import { createCliAdaptersFeature } from '../data/build/dist/host/cli-adapters/feature.js'
import { CodingNsCliAdapterRegistry } from '../data/build/dist/host/cli-adapters/registry.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import type { CodingNsCliTurnInput } from '../data/build/dist/shared/contracts/cli-adapter.js'

for (const adapterId of ['antigravity', 'codex'] as const) {
  test(adapterId + ' unbound ordinary goal reaches only the selected driver, then continues with the original receipt', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'goal-stream-'))
    const path = join(folder, 'journal.sqlite')
    const previous = process.env.CODINGNS_AUTOMATIC_TURN_DB
    process.env.CODINGNS_AUTOMATIC_TURN_DB = path
    t.after(async () => {
      if (previous === undefined) delete process.env.CODINGNS_AUTOMATIC_TURN_DB
      else process.env.CODINGNS_AUTOMATIC_TURN_DB = previous
      await rm(folder, { recursive: true, force: true })
    })
    const sessionId = 'fixture-session', cwd = '/workspace/project'
    const nativeSessionId = '00000000-0000-4000-8000-000000000708'
    const goal = { id: 'goal-A', revision: 3, objective: 'test', phase: 'active',
      activation: 'armed', roundsStarted: 3, maxGoalRounds: 16 }
    const modelId = adapterId === 'antigravity' ? 'gemini-4-neon' : 'gpt-6.2'
    const scope = { sessionId, adapterId, cwd, modelId, effortId: 'xhigh' }
    const identity = { hostId: 'host-A', accountScope: 'account-A', storeId: 'store-A', cwd, adapterId }
    const events: unknown[] = []
    const agent = { id: sessionId, status: 'running', session: { id: sessionId,
      header: { id: sessionId, cwd }, snapshotEvents: () => events } }
    const calls: CodingNsCliTurnInput[] = []
    const settled: unknown[] = [], trackers: string[] = []
    const historyImport = {
      protectsSession: () => false, hasWorktree: () => false,
      crossProvider: {
        route: () => null, supports: () => true,
        async goalTarget(request: typeof scope & { providerSessionId?: string }) {
          return { ...identity, model: modelId, effortId: scope.effortId, nativeSessionId: request.providerSessionId }
        },
        ordinary() {
          trackers.push('open')
          return { observe() {}, native() {}, close() { trackers.push('close') } }
        },
      },
    }
    const services: Record<string, unknown> = {
      agents: { get: (id: string) => id === sessionId ? agent : undefined },
      goals: { get: (owner: unknown) => owner === agent ? goal : undefined,
        complete(_agent: unknown, ref: unknown) { settled.push(ref) }, block() { settled.push('blocked') } },
      historyImport,
    }
    const registry = new CodingNsCliAdapterRegistry([{
      descriptor: { id: adapterId, name: adapterId },
      async detect() { return { installed: true, version: 'fixture', command: 'fixture' } },
      async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
      async *executeTurn(input) {
        await input.verifyExecutionRoot!()
        calls.push(input)
        const nativeTurnId = adapterId === 'codex' ? 'turn-' + calls.length : undefined
        yield { type: 'session-binding', providerSessionId: nativeSessionId }
        input.onNativeReceipt!({ kind: 'dispatching', nativeSessionId })
        await input.onNativeTurnAccepted!(nativeSessionId, nativeTurnId)
        input.onNativeReceipt!({ kind: 'accepted', nativeSessionId })
        yield { type: 'text-delta', text: calls.length === 1 ? 'working' : 'done\n' + GOAL_COMPLETE_LINE }
        input.onNativeReceipt!({ kind: 'terminal', nativeSessionId, outcome: 'completed' })
        yield { type: 'finish', reason: 'stop' }
      },
    }], {}, { historyImport: () => historyImport as never })
    const rpc = new CodingNsRpcTable()
    let stream: ((input: unknown, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>) | undefined
    const features = new FeatureRegistry({
      rpc, dshContext: { get: (name: string) => services[name] } as never,
      nativeSessions: { get: () => agent.session, subscribe: () => () => {} } as never,
      events: { on(name, listener) { if (name === 'llm/stream') stream = listener; return () => {} } },
    })
    features.register(createCliAdaptersFeature({ subscriptionOnly: true, registry }))
    await features.start('cliAdapters')
    async function run(round: number, schedule = false, plan = false) {
      goal.roundsStarted = round
      const text = schedule
        ? '[SCHEDULE REMINDER]\nschedule_id_json: "task"\noccurrence_at: 2026-12-21T02:00:00Z\nreminder_prompt_json: "test"'
        : '<goal_round>\nObjective: "test"\nRound: ' + round + '/16\n\nContinue working.\n</goal_round>'
      const message = { id: 'msg-' + round, role: 'user', content: [{ type: 'text', text }],
        source: schedule ? { kind: 'schedule' } : { kind: 'goal', goalId: goal.id, revision: goal.revision, round } }
      const runtime = { id: 'context', role: 'user', source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: 'runtime notice' }] }
      events.splice(0, events.length, { seq: 8, type: 'plan/mode', data: { active: plan } },
        { seq: 9, type: 'turn/start', data: { turn: round } },
        { seq: 10, type: 'user/message', surfaceOp: 'append', data: message },
        { seq: 11, type: 'user/message', surfaceOp: 'append', data: runtime })
      const out: unknown[] = []
      for await (const chunk of stream!({ sessionId, messages: [message, runtime] },
        async function* () { assert.fail('Unexpected native DSH provider') })) out.push(chunk)
      return out
    }
    try {
      await rpc.resolve('cli/session/set')!.handler('session/set', {
        sessionId, adapterId, modelId, effortId: scope.effortId, nativeApprovalMode: 'full-access',
      })
      assert.ok(stream)
      await assert.rejects(run(3, true), /自动投递/)
      await assert.rejects(run(3, false, true), /自动投递/)
      assert.equal(calls.length, 0)
      const first = await run(3)
      assert.equal(calls.length, 1, JSON.stringify(first))
      assert.equal(calls[0]?.providerSessionId, undefined)
      assert.equal(calls[0]?.subscriptionTarget?.accountScope, identity.accountScope)
      assert.match(calls[0]!.prompt, /Round: 3\/16/u)
      assert.doesNotMatch(calls[0]!.prompt, /runtime notice/u)
      assert.deepEqual(settled, [])
      assert.equal(registry.getSession(sessionId)?.providerSessionId, nativeSessionId)
      await run(3)
      assert.equal(calls.length, 1)
      // An earlier attempt that never received a proven terminal reply must
      // also suppress a new goal round. An observed receipt can unblock it.
      const prior = openAutomaticTurnJournal(path)
      try {
        const pending = prior.claim({ ...identity, sessionId, nativeSessionId }, {
          messageId: 'previous', events: [{ kind: 'goal', id: 'goal-prior', revision: 1, occurrence: '2', prompt: 'previous' }],
        }, 2)
        prior.accept(pending.batch, nativeSessionId)
        prior.finish(pending.batch, false)
        await assert.rejects(run(4), /尚未核实/)
        assert.equal(calls.length, 1)
        prior.observed(pending.batch)
      } finally { prior.close() }
      const second = await run(4)
      assert.equal(calls.length, 2, JSON.stringify(second))
      assert.equal(calls[1]?.providerSessionId, nativeSessionId)
      assert.deepEqual(settled, [{ id: goal.id, revision: goal.revision }])
      assert.deepEqual(trackers, ['open', 'close', 'open', 'close'])
    } finally { await features.disable('cliAdapters') }
    const journal = openAutomaticTurnJournal(path)
    try {
      const rows = journal.receipts().filter(row => row.phase !== 'observed')
      assert.deepEqual(rows.map(row => row.occurrence).sort(), ['3', '4'])
      assert.ok(rows.every(row => row.phase === 'complete' && row.nativeSessionId === nativeSessionId))
    } finally { journal.close() }
  })
}
