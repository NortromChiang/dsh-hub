import { createHash } from 'node:crypto'

const hash = (text) => createHash('sha256').update(text).digest('hex')

async function* pages(readPage, query, budget) {
  let cursor
  const seen = new Set()
  do {
    if (budget.remaining-- <= 0) throw new Error('Native reconciliation page limit exceeded')
    const page = await readPage({ ...query, cursor, limit: 40 })
    if (!Array.isArray(page?.items)) throw new Error('Native reconciliation unavailable')
    yield* page.items
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw new Error('Native reconciliation cursor repeated')
    if (cursor) seen.add(cursor)
  } while (cursor)
}

function nativeTime(turn) {
  const stamp = turn.startedAt ?? turn.createdAt
  if (typeof stamp === 'number') return stamp * (Math.abs(stamp) < 1e12 ? 1000 : 1)
  return Date.parse(stamp)
}

function authoredText(value) {
  const item = value.item ?? value
  if (item.type !== 'userMessage') return null
  if (typeof item.text === 'string') return item.text
  if (!Array.isArray(item.content) || item.content.some(part => part?.type !== 'text' || typeof part.text !== 'string')) return null
  return item.content.map(part => part.text).join('\n')
}

function matchesPrompt(text, adapterId, expectedDigest) {
  if (text === null) return false
  if (hash(text) === expectedDigest) return true
  if (adapterId !== 'antigravity') return false
  // AGY ACP persists the prompt inside an envelope with the local clock appended.
  const wrapped = /^<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\.\n<\/ADDITIONAL_METADATA>$/u.exec(text)
  return wrapped?.[0] === text && Number.isFinite(Date.parse(wrapped[2])) && hash(wrapped[1]) === expectedDigest
}

/** Reconcile uncertain automatic scope by known native turn ID or one fresh, exact original prompt. */
export async function reconcileAutomatic(resolved, receipt) {
  const { link, readPage } = resolved ?? {}
  if (!link || typeof readPage !== 'function' || link.sessionId !== receipt?.dshSessionId
      || link.hostId !== receipt.hostId || link.adapterId !== receipt.adapterId
      || link.nativeSessionId !== receipt.nativeSessionId || !Number.isSafeInteger(receipt.startedAt)
      || !['codex','antigravity'].includes(link.adapterId) || !link.nativeSessionId
      || receipt.nativeTurnId != null && (typeof receipt.nativeTurnId !== 'string' || !receipt.nativeTurnId.trim())
      || !/^[a-f0-9]{64}$/u.test(receipt.promptDigest ?? '')) return null
  const budget = { remaining: 60 }
  // One native submission is expected immediately after the journal claim.
  // Allow one second of timestamp rounding and a bounded CLI startup delay.
  // Later recurrences may have identical text, even within the same thread.
  const latestStart = receipt.startedAt + 120_000
  let candidate
  for await (const turn of pages(readPage, { kind: 'turns' }, budget)) {
    if (typeof turn?.id !== 'string' || !turn.id.trim()) return null
    const start = nativeTime(turn)
    if (receipt.nativeTurnId ? receipt.nativeTurnId !== turn.id
      : !Number.isFinite(start) || start < receipt.startedAt - 1000 || start > latestStart) continue
    const ack = turn.status === 'completed'
    // AGY transcripts do not carry an explicit terminal status. Require
    // an actual planner reply after the matching user input in that case.
    const transcript = link.adapterId === 'antigravity' && turn.status === undefined
    let matches = false, replied = false
    for await (const item of pages(readPage, { kind: 'items', turnId: turn.id }, budget)) {
      if (item.turnId !== undefined && item.turnId !== turn.id) return null
      const message = item.item ?? item
      if (matches && message.type === 'agentMessage' && message.text?.trim()) replied = true
      if (!matchesPrompt(authoredText(item), link.adapterId, receipt.promptDigest)) continue
      if (candidate || matches) return null
      matches = true
    }
    if (matches) {
      if (!ack && !(transcript && replied)) return null
      candidate = { nativeTurnId: turn.id }
    }
  }
  return candidate ?? null
}
