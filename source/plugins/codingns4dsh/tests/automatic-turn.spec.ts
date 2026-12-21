import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { automaticPrompt, openAutomaticTurnJournal, readAutomaticTurn } from '../data/build/dist/host/cli-adapters/automatic-turn.js'
import type { CodingNsHistoryBinding } from '../src/shared/contracts/cli-adapter.ts'

const binding: CodingNsHistoryBinding = {
  sessionId: 'dsh-session', projectId: 'project', workspaceId: 'workspace', cwd: '/fixture',
  adapterId: 'codex', nativeSessionId: 'native', accountScope: 'account', hostId: 'host',
  storeId: 'store', sourceId: 'source', entryKey: 'entry', model: 'model',
}
const first = '2026-12-12T05:00:00.000Z'
const second = '2026-12-12T05:01:00.000Z'
const reminder = (time: string, id = 'task-a', prompt = 'planned text') => [
  '[SCHEDULE REMINDER]', 'Official DSH framing', 'schedule_id_json: ' + JSON.stringify(id),
  'occurrence_at: ' + time, 'reminder_prompt_json: ' + JSON.stringify(prompt),
].join('\n')

test('reads only trusted schedule and Goal sources and preserves genuine body', () => {
  const content = [{ type: 'text', text: reminder(first, 'task-a', 'fresh\nplanned text') }]
  assert.equal(readAutomaticTurn({ id: 'message1', role: 'user', source: { kind: 'user' }, content }), undefined)
  assert.equal(readAutomaticTurn({ id: 'notice', role: 'user', source: { kind: 'schedule' }, content:
    '[SCHEDULE CHANGE]\nA timer rule was edited.' }), undefined)
  const scheduled = readAutomaticTurn({ id: 'message1', role: 'user', source: { kind: 'schedule' }, content })!
  assert.equal(automaticPrompt(scheduled.events), 'fresh\nplanned text')
  assert.deepEqual(scheduled.events, [{ kind: 'schedule', id: 'task-a', occurrence: first, prompt: 'fresh\nplanned text' }])
  assert.throws(() => readAutomaticTurn({ id: 'message2', role: 'user', source: { kind: 'schedule' }, content: 'unrelated text' }), /来源/)
  const goal = readAutomaticTurn({ id: 'message2', role: 'user',
    source: { kind: 'goal', goalId: 'goal-a', revision: 2, round: 3 } as never, content: 'next goal prompt' })!
  assert.deepEqual(goal.events, [{ kind: 'goal', id: 'goal-a', occurrence: '3', prompt: 'next goal prompt', revision: 2 }])
  assert.match(automaticPrompt(goal.events), /\[\[DSH_GOAL_COMPLETE\]\]/u)
})

test('a new DSH message ID cannot resend the same due occurrence, even after uncertain native acceptance', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'automatic-turn-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const path = join(folder, 'receipt.sqlite')
  const input = readAutomaticTurn({ id: 'message1', role: 'user', source: { kind: 'schedule' }, content: reminder(first) })!
  let journal = openAutomaticTurnJournal(path)
  const original = journal.claim(binding, input, 8)
  assert.equal(original.events.length, 1)
  assert.throws(() => journal.accept(original.batch, 'other-native', 'wrong-turn'), /不匹配/)
  journal.accept(original.batch, binding.nativeSessionId, 'turn-1')
  journal.finish(original.batch, false)
  journal.close()

  journal = openAutomaticTurnJournal(path)
  t.after(() => journal.close())
  const duplicate = journal.claim(binding, { ...input, messageId: 'retry-with-new-id' }, 9)
  assert.deepEqual(duplicate.events, [])
  assert.equal(duplicate.duplicates[0]!.nativeTurnId, 'turn-1')
  assert.equal(duplicate.duplicates[0]!.dshTurn, 8)
  assert.equal(duplicate.duplicates[0]!.phase, 'uncertain')
  const switched = { ...binding, adapterId: 'antigravity' as const, nativeSessionId: '' }
  assert.equal(journal.claim(switched, input, 9).events.length, 0)
  journal.observed(duplicate.duplicates[0]!.batch, 'turn-1')
  assert.equal(journal.receipts()[0]!.phase, 'observed')
  const batch = readAutomaticTurn({ id: 'batch', role: 'user', source: { kind: 'schedule' }, content:
    '[SCHEDULE REMINDER BATCH]\nOfficial DSH framing\nreminders_json: ' + JSON.stringify([
      { schedule_id: 'task-a', occurrence_at: first, reminder_prompt: 'already sent' },
      { schedule_id: 'task-a', occurrence_at: second, reminder_prompt: 'new recurrence' },
    ]) })!
  const next = journal.claim(binding, batch, 10)
  assert.equal(automaticPrompt(next.events), 'new recurrence')
  assert.equal(next.duplicates.length, 1)
  journal.finish(next.batch, true)
  assert.equal(journal.receipts().find(row => row.batch === next.batch)?.phase, 'uncertain')
  assert.equal(journal.claim({ ...binding, hostId: 'another-host' }, input, null).events.length, 1)
})
