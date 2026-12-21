import { createHash, randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CodingNsCliMessage, CodingNsHistoryBinding } from '../../shared/contracts/cli-adapter.js'

export interface AutomaticTurnEvent {
  readonly kind: 'schedule' | 'goal'
  readonly id: string
  readonly occurrence: string
  readonly prompt: string
  readonly revision?: number
}
export interface AutomaticTurnInput {
  readonly messageId: string
  readonly events: readonly AutomaticTurnEvent[]
}
export interface AutomaticTurnReceipt {
  readonly key: string
  readonly batch: string
  readonly dshSessionId: string
  readonly hostId: string
  readonly adapterId: string
  readonly nativeSessionId: string
  readonly dshMessageId: string
  readonly dshTurn: number | null
  readonly eventKind: AutomaticTurnEvent['kind']
  readonly eventId: string
  readonly occurrence: string
  readonly promptDigest: string
  readonly startedAt: number
  readonly phase: 'sending' | 'accepted' | 'complete' | 'uncertain' | 'observed' | 'error' | 'cancel' | 'not-sent'
  readonly nativeTurnId: string | null
}
const key = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
const identity = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/u.test(value)

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
    throw new Error('自动投递仅支持文字正文。')
  }
  return content.map(block => block.text).join('\n')
}

function scheduled(value: Record<string, unknown> | undefined): AutomaticTurnEvent {
  const id = value?.schedule_id
  const stamp = value?.occurrence_at
  const prompt = value?.reminder_prompt
  if (!identity(id) || typeof stamp !== 'string' || !Number.isFinite(Date.parse(stamp))
    || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32_000) throw new Error('定时事件正文或发生时间无效。')
  return { kind: 'schedule', id, occurrence: new Date(stamp).toISOString(), prompt: prompt.trim() }
}

function parseScheduleFrame(body: string): AutomaticTurnEvent[] {
  const lines = body.split('\n')
  const last = lines.at(-1) ?? ''
  if (lines[0] === '[SCHEDULE REMINDER BATCH]' && last.startsWith('reminders_json: ')) {
    const records: unknown = JSON.parse(last.slice('reminders_json: '.length))
    if (!Array.isArray(records) || !records.length || records.length > 32) throw new Error('定时批次无效。')
    const events = records.map(record => scheduled(asObject(record)))
    if (new Set(events.map(event => key([event.id, event.occurrence]))).size !== events.length) throw new Error('定时批次含重复事件。')
    return events
  }
  const schedule = lines.at(-3) ?? ''
  const occurrence = lines.at(-2) ?? ''
  if (lines[0] !== '[SCHEDULE REMINDER]' || !last.startsWith('reminder_prompt_json: ')
      || !schedule.startsWith('schedule_id_json: ') || !occurrence.startsWith('occurrence_at: ')) {
    throw new Error('无法核对本次定时投递的来源。')
  }
  return [scheduled({
    schedule_id: JSON.parse(schedule.slice('schedule_id_json: '.length)),
    occurrence_at: occurrence.slice('occurrence_at: '.length),
    reminder_prompt: JSON.parse(last.slice('reminder_prompt_json: '.length)),
  })]
}

/** Read only the Host's admitted machine source, never text masquerading as a schedule or Goal. */
export function readAutomaticTurn(message: CodingNsCliMessage): AutomaticTurnInput | undefined {
  const source = asObject(message.source)
  if (message.role !== 'user' || (source?.kind !== 'schedule' && source?.kind !== 'goal')) return undefined
  if (!identity(message.id)) throw new Error('自动投递缺少 DSH 消息标识。')
  const prompt = messageText(message.content).trim()
  if (!prompt || prompt.length > 256_000) throw new Error('自动投递正文无效。')
  if (source.kind === 'schedule' && prompt.startsWith('[SCHEDULE CHANGE]\n')) return undefined
  if (source.kind === 'schedule') return { messageId: message.id, events: parseScheduleFrame(prompt) }
  if (!identity(source.goalId) || !Number.isSafeInteger(source.round) || (source.round as number) < 1
      || !Number.isSafeInteger(source.revision)) throw new Error('目标续轮缺少可核对的轮次。')
  return { messageId: message.id, events: [{ kind: 'goal', id: source.goalId, occurrence: String(source.round), prompt,
    revision: source.revision as number }] }
}

export const GOAL_COMPLETE_LINE = '[[DSH_GOAL_COMPLETE]]'

export function automaticPrompt(events: readonly AutomaticTurnEvent[]): string {
  return events.map(event => event.kind === 'goal'
    ? event.prompt + '\n\nDSH controls this Goal. Once the full objective is verified, put '
      + GOAL_COMPLETE_LINE + ' on a line by itself at the very end of your response. DSH then records completion. '
      + 'If the objective is still open, leave out the line. The DSH Goal tools mentioned above are unavailable in this external CLI.'
    : event.prompt).join('\n\n')
}

/** One private durable claim per (binding, schedule occurrence or Goal round). */
export function openAutomaticTurnJournal(path: string) {
  if (!isAbsolute(path)) throw new Error('自动投递账本路径无效。')
  const parent = lstatSync(dirname(path))
  const uid = process.getuid?.()
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0) throw new Error('自动投递目录需由本机用户独占。')
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
      throw new Error('自动投递账本权限无效。')
    }
  } finally { closeSync(fd) }
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS automatic_turns (
      key TEXT PRIMARY KEY, batch TEXT NOT NULL, dshSessionId TEXT NOT NULL,
      hostId TEXT NOT NULL, adapterId TEXT NOT NULL, nativeSessionId TEXT NOT NULL,
      dshMessageId TEXT NOT NULL, dshTurn INTEGER, eventKind TEXT NOT NULL, eventId TEXT NOT NULL,
      occurrence TEXT NOT NULL, promptDigest TEXT NOT NULL, startedAt INTEGER NOT NULL,
      phase TEXT NOT NULL, nativeTurnId TEXT
    );
    CREATE INDEX IF NOT EXISTS automatic_session ON automatic_turns (dshSessionId,eventKind,eventId);
    CREATE INDEX IF NOT EXISTS automatic_batch ON automatic_turns (batch);
    CREATE INDEX IF NOT EXISTS automatic_task_occurrence ON automatic_turns (hostId,dshSessionId,eventKind,eventId,occurrence);
  `)
  const one = db.prepare('SELECT * FROM automatic_turns WHERE key = ?')
  const taskOccurrence = db.prepare('SELECT * FROM automatic_turns WHERE hostId=? AND dshSessionId=? AND eventKind=? AND eventId=? AND occurrence=? LIMIT 1')
  const insert = db.prepare(`INSERT INTO automatic_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sending', NULL)`)
  const accept = db.prepare(`UPDATE automatic_turns SET phase='accepted', nativeTurnId=COALESCE(?,nativeTurnId), nativeSessionId=?
    WHERE batch=? AND (nativeSessionId=? OR nativeSessionId='') AND phase IN ('sending','accepted')`)
  const closeBatch = db.prepare("UPDATE automatic_turns SET phase=CASE WHEN ?=1 AND phase='accepted' THEN 'complete' ELSE 'uncertain' END WHERE batch=? AND phase IN ('sending','accepted')")
  const knownFailure = db.prepare("UPDATE automatic_turns SET phase=? WHERE batch=? AND phase IN ('sending','accepted')")
  const observe = db.prepare(`UPDATE automatic_turns SET phase='observed', nativeTurnId=COALESCE(?,nativeTurnId)
    WHERE batch=? AND phase IN ('sending','accepted','uncertain')`)
  const previous = db.prepare(`SELECT * FROM automatic_turns WHERE dshSessionId=? AND
    (phase IN ('sending','accepted','uncertain') OR (eventKind='goal' AND eventId=? AND nativeSessionId<>''))`)
  const list = db.prepare('SELECT * FROM automatic_turns ORDER BY startedAt, key')

  return {
    claim(binding: Pick<CodingNsHistoryBinding, 'sessionId' | 'hostId' | 'adapterId' | 'storeId' | 'accountScope' | 'nativeSessionId'>,
      input: AutomaticTurnInput, dshTurn: number | null, ordinaryGoal = false) {
      const batch = randomUUID()
      const staged = input.events.map(event => ({
        event, eventKey: key([binding.hostId, binding.adapterId, binding.storeId, binding.accountScope,
          binding.nativeSessionId || binding.sessionId, event.kind, event.id, event.occurrence]),
      }))
      db.exec('BEGIN IMMEDIATE')
      try {
        if (ordinaryGoal) {
          const prior = previous.all(binding.sessionId, input.events[0]!.id) as unknown as AutomaticTurnReceipt[]
          // The first claim uses the DSH id. After acceptance the provider id
          // is persisted, so both forms must attest to the same subscription.
          for (const row of prior) {
            if (['sending', 'accepted', 'uncertain'].includes(row.phase)
              || row.nativeSessionId !== binding.nativeSessionId || row.adapterId !== binding.adapterId
              || row.hostId !== binding.hostId || ![binding.sessionId, binding.nativeSessionId].some(id =>
                key([binding.hostId, binding.adapterId, binding.storeId, binding.accountScope, id,
                  row.eventKind, row.eventId, row.occurrence]) === row.key)) {
              throw new Error('上次目标投递尚未核实或原生会话已变化，请先核对任务状态。')
            }
          }
        }
        const fresh: typeof staged = []
        const duplicates: AutomaticTurnReceipt[] = []
        for (const candidate of staged) {
          const { kind, id, occurrence } = candidate.event
          const row = (one.get(candidate.eventKey) ?? taskOccurrence.get(binding.hostId, binding.sessionId, kind, id, occurrence)) as unknown as AutomaticTurnReceipt | undefined
          if (row) duplicates.push(row)
          else fresh.push(candidate)
        }
        const launch = fresh.map(candidate => candidate.event)
        const startedAt = Date.now()
        const promptDigest = digest(automaticPrompt(launch))
        for (const { event, eventKey } of fresh) {
          insert.run(eventKey, batch, binding.sessionId, binding.hostId, binding.adapterId, binding.nativeSessionId,
            input.messageId, dshTurn, event.kind, event.id, event.occurrence, promptDigest, startedAt)
        }
        db.exec('COMMIT')
        return { batch, events: launch, duplicates }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    accept(batch: string, nativeSessionId: string, nativeTurnId?: string) {
      if (!nativeSessionId || !accept.run(nativeTurnId ?? null, nativeSessionId, batch, nativeSessionId).changes) throw new Error('原生回执与当前投递不匹配。')
    },
    finish(batch: string, completed: boolean, failure?: 'error' | 'cancel' | 'not-sent') {
      if (failure) knownFailure.run(failure,batch)
      else closeBatch.run(completed ? 1 : 0, batch)
    },
    observed(batch: string, nativeTurnId?: string) { observe.run(nativeTurnId ?? null, batch) },
    receipts() { return list.all() as unknown as AutomaticTurnReceipt[] },
    close() { db.close() },
  }
}
