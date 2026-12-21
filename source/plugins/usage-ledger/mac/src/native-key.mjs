const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null

/** Take only normal DSH API assistant settlements. Context and adapter projections use other sources. */
export function nativeKeyEvent(event, scope) {
  const data = event?.data
  const selection = data?.message?.source
  if (event?.type !== 'assistant/message' || selection?.provider !== scope.provider
      || scope.provider.startsWith('codingns-cli-') || !Number.isSafeInteger(event.seq)
      || !Number.isSafeInteger(event.time) || !Number.isSafeInteger(data.turn) || !Number.isSafeInteger(data.step)) return null
  const usage = data.usage ?? {}
  const uncachedInput = count(usage.inputTokens)
  const output = count(usage.outputTokens)
  const cachedInput = count(usage.cacheReadTokens)
  const cacheWriteInput = count(usage.cacheWriteTokens)
  const total = count(usage.totalTokens)
  const reportedInput = total !== null && output !== null && total >= output ? total - output : null
  const input = uncachedInput !== null && cachedInput !== null && cacheWriteInput !== null
    ? uncachedInput + cachedInput + cacheWriteInput : reportedInput
  const date = new Date(event.time)
  if (!Number.isFinite(date.valueOf())) return null
  return {
    eventId: `${scope.sessionId}:assistant:${event.seq}`,
    vendor: scope.vendor, billing: 'key', accountId: scope.accountId, sourceScope: scope.sourceScope, hostId: scope.hostId,
    taskId: scope.taskId, workspaceId: scope.workspaceId,
    nativeSessionId: scope.sessionId, nativeTurnId: String(data.turn), nativeRequestId: `${data.step}:${event.seq}`,
    quality: data.usage ? 'increment' : 'unknown', occurredAt: date.toISOString(), origin: 'dsh',
    model: selection.model, source: 'DSH · API assistant/message',
    metrics: { input, output, uncachedInput, cachedInput, cacheWriteInput, total },
    lowerBounds: { input: uncachedInput, total: uncachedInput !== null && output !== null ? uncachedInput + output : null },
  }
}

export async function readKeySettlements(persistence, scope) {
  const handle = await persistence.open(scope.sessionId, 'read')
  try {
    if (handle.header?.id !== scope.sessionId || handle.header?.cwd !== scope.cwd || handle.header?.isSeeded) {
      throw new Error('Native API source does not match its registered session')
    }
    const events = []
    let cursor = 0
    for (let page = 0; page < 128; page++) {
      const batch = await handle.read(cursor, 512)
      if (!Array.isArray(batch.events)) throw new Error('Invalid native session page')
      for (const observed of batch.events) {
        const row = nativeKeyEvent(observed, scope)
        if (row) events.push(row)
      }
      if (batch.events.length < 512) return events
      const next = batch.events.at(-1).seq + 1
      if (!Number.isSafeInteger(next) || next <= cursor) throw new Error('Native session cursor did not advance')
      cursor = next
    }
    throw new Error('Native session exceeded the configured read limit')
  } finally { await handle.close() }
}
