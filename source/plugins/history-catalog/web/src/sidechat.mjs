import {itemSource,historyEvent} from './history-projection.mjs'
const eventPage = 256
const maxEventPages = 2_048
const maxTurns = 3
const maxMessages = 8
const maxMessageCharacters = 600

const providers = new Set(['codex', 'antigravity'])
const displayOnly = /^\[(?:历史工具记录|历史系统消息|原生内容缺失|历史附件)\]/u

export function completedTurnSnapshot(events) {
  const turns = []
  let current = null, meta
  for (const event of events) {
    const { type, data } = event
    const prior=meta
    meta=type===historyEvent+'/item'?data:undefined
    if(type===historyEvent+'/turn' && current)current.failed=['failed','error','interrupted','cancelled','canceled','aborted'].includes(data?.status)
    if (type === 'turn/start' && Number.isSafeInteger(data?.turn)) {
      current = { turn: data.turn, messages: [] }
      continue
    }
    if (!current) continue
    if (type === 'turn/end') {
      if (!current.failed && data?.turn === current.turn && data.reason?.kind === 'completed' && current.messages.length) turns.push({turn:current.turn,messages:current.messages})
      current = null
      continue
    }

    const message = type === 'user/message' ? data : type === 'assistant/message' && data?.turn === current.turn ? data.message : null
    if (!message || (message.role !== 'user' && message.role !== 'assistant') || !Array.isArray(message.content)) continue
    const text = message.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n').trim()
    if (!text || !itemSource(prior,message,text).share || (message.role!=='user' && displayOnly.test(text))) continue
    current.messages.push({ role: message.role, text: text.slice(0, maxMessageCharacters) })
    if (current.messages.length > maxMessages) current.messages.splice(1, 1)
  }
  return turns.slice(-maxTurns)
}

async function snapshotOf(persistence, link, signal) {
  const handle = await persistence.open(link.sessionId, 'read', { signal })
  try {
    if (handle.header?.id !== link.sessionId || handle.header?.cwd !== link.cwd) throw new Error('Side chat scope has changed')
    let tail = []
    for (let page = 0; page < maxEventPages; page++) {
      signal?.throwIfAborted()
      const { events } = await handle.read(page * eventPage, eventPage, { signal })
      tail = [...tail, ...events].slice(-eventPage * 2)
      if (events.length < eventPage) return completedTurnSnapshot(tail)
    }
    throw new Error('Side chat snapshot exceeded the read limit')
  } finally {
    await handle.close()
  }
}

/** One read-only snapshot question per visible, still-bound source at a time. */
export function createSnapshotSidechat({ importer, persistence, getProvider }) {
  const active = new Set()
  return {
    scope(sessionId) {
      if (typeof getProvider()?.ask !== 'function') return null
      return importer.sideScope(sessionId)
    },
    async ask({ sessionId, scope, question, signal, isAuthorized }) {
      if (active.has(sessionId)) throw new Error('Side chat is already active')
      active.add(sessionId)
      try {
        const provider = getProvider()
        const bound = await importer.resolveBoundSource(scope)
        const link = bound?.link
        if (typeof provider?.ask !== 'function' || link?.sessionId !== sessionId || !providers.has(link.adapterId)) {
          throw new Error('Side chat scope is unavailable')
        }
        const turns = await snapshotOf(persistence, link, signal)
        if (!turns.length || !await isAuthorized()) throw new Error('Side chat snapshot is unavailable')
        signal?.throwIfAborted()
        const result = await provider.ask({ link, snapshot: JSON.stringify({ turns }), question, signal })
        if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('Side chat response is unavailable')
        return { text: result.text.slice(0, 32_000), turns: turns.length }
      } finally {
        active.delete(sessionId)
      }
    },
  }
}
