import {itemSource,historyEvent} from './history-projection.mjs'
import { createHash } from 'node:crypto'

const pageSize = 256
const maxPages = 2048
const maxMessages = 100
const transportLimit = 48_000
const historicalPlaceholder = /^\[(?:历史工具记录|历史系统消息|原生内容缺失|历史附件)\]/u

// Default to human-visible conversation text only. Stream deltas, system prompts,
// thought blocks and raw tool events never enter the export projection.
function visibleMessage(event, turn, follow, meta, omitted) {
  const { type, data } = event
  const message = type === 'user/message' ? data
    : type === 'assistant/message' && data?.turn === turn ? data.message : null
  if (!message || message.source?.form || !Number.isSafeInteger(turn) || !['user', 'assistant'].includes(message.role)
    || !Array.isArray(message.content)) return null
  const text = message.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n').trim()
  const identity=itemSource(meta,message,text)
  if (!identity.share || !text || (historicalPlaceholder.test(text)&&message.role!=='user')) {
    omitted[identity.origin]=(omitted[identity.origin]||0)+1
    return null
  }
  if (follow) return { seq: event.seq, turn, role: message.role, text }
  return { seq: event.seq, turn, role: message.role, text: text.slice(0, 4_000), truncated: text.length > 4_000 }
}

export function bookmark({seq,turn,role,text}) {
  return {seq, digest:createHash('sha256').update(JSON.stringify([seq,turn,role,text])).digest('hex')}
}

export async function readCheckpoint(persistence, sessionId, cwd, { signal, before, selected, follow = false, pins=[], stopProof, legacyReceipt } = {}) {
  const handle = await persistence.open(sessionId, 'read', { signal })
  try {
    if (handle.header.id !== sessionId || handle.header.cwd !== cwd) throw new Error('Session scope changed')
    const messages = []
    // Legacy main receipts stored only a count. Recover exact IDs from the
    // correlated DSH turn, ignoring synthetic cancellation tool/results.
    let legacyIds, matchedUser=false
    const retained = new Map(pins.map(row=>[row.seq,row.digest]))
    const pinned = []
    // Only result counts, never tool names, arguments, output or attachments.
    const toolSummary = {returned:0, failed:0}
    const tools = new Set(), approvals = new Set()
    const inbox = {'next-turn': 0, 'next-step': 0}
    let chars = 0
    const omitted={}
    let meta
    let turn, turnStart, cursor = 0, hidden = 0, terminal = null
    for (let page = 0; page < maxPages; page++) {
      signal?.throwIfAborted()
      const { events } = await handle.read(page * pageSize, pageSize, { signal })
      for (const event of events) {
        if (!Number.isSafeInteger(event.seq)) throw new Error('Invalid event sequence')
        cursor = event.seq
        stopProof?.feed(event)
        const prior=meta
        meta=event.type===historyEvent+'/item'?event.data:undefined
        if (follow) {
          const data = event.data ?? {}
          if (event.type === 'tool/call') tools.add(data.callId)
          if (event.type === 'tool/result') {
            tools.delete(data.message?.source?.callId ?? data.message?.toolCallId)
            toolSummary.returned++
            if (data.message?.isError || data.isError || data.error) toolSummary.failed++
          }
          if (event.type === 'approval/asked') approvals.add(data.id)
          if (event.type === 'approval/decided') approvals.delete(data.id)
          if (event.type === 'agent/inbox/spliced' && Object.hasOwn(inbox,data.target)) {
            inbox[data.target] += (data.inserted?.length ?? 0) - (data.removedCount ?? 0)
          }
        }
        if (event.type === 'turn/start') {
          turnStart = cursor
          turn = event.data?.turn
          if (legacyReceipt) {
            matchedUser=false
            legacyIds=turnStart===legacyReceipt.dshStartSeq && turn===legacyReceipt.dshTurn ? [] : null
          }
          terminal = null
        }
        if (legacyIds && turn!==undefined) {
          if (event.type==='user/message') {
            if (matchedUser || !legacyReceipt.dshMessageId || event.data?.id!==legacyReceipt.dshMessageId) legacyIds=null
            else matchedUser=true
          }
          if (event.type==='tool/call') {
            if (!matchedUser || event.data?.turn!==turn || event.data.name!=='bash' || legacyIds.length>=100) legacyIds=null
            else legacyIds.push(event.data.callId)
          }
        }
        if (event.type === 'turn/end' && turn === event.data?.turn) {
          terminal = event.data.reason?.kind
          turn = undefined
        }
        if (before !== undefined && cursor >= before || selected && !selected.has(cursor)) continue
        const visible = visibleMessage(event, turn, follow, prior, omitted)
        if (!visible) continue
        if (follow && retained.has(cursor)) {
          if (bookmark(visible).digest !== retained.get(cursor)) throw Error('Pinned text changed')
          pinned.push(visible)
        }
        messages.push(visible)
        if (follow) {
          // Keep a bounded suffix without the old preview's 100-row and
          // 4,000-character cuts. No earlier text could fit the CLI transport.
          chars += visible.text.length
          while (chars - messages[0].text.length >= transportLimit) {
            chars -= messages.shift().text.length
            hidden++
          }
        } else if (messages.length > maxMessages) {
          messages.shift()
          hidden++
        }
      }
      if (events.length < pageSize) {
        if (follow && pinned.length !== pins.length) throw Error('Pinned text unavailable')
        return { messages, cursor, hidden, omitted, turnStart, ...(legacyIds && matchedUser ? {legacyIds} : {}), running: turn !== undefined, terminal,
          ...(follow ? {queued:Object.values(inbox).some(n=>n!==0),openTools:Boolean(tools.size || approvals.size),
            pinned, toolSummary:{...toolSummary, unresolved:tools.size}} : {}) }
      }
    }
    throw new Error('Session too long')
  } finally {
    await handle.close()
  }
}

export function shareCheckpoint(checkpoint, selected) {
  if (!Array.isArray(selected) || !selected.length || selected.length > maxMessages
    || selected.some(seq => !Number.isSafeInteger(seq) || seq < 0)) throw new Error('Invalid selection')
  const chosen = new Set(selected)
  const messages = checkpoint.messages.filter(message => chosen.has(message.seq))
  if (chosen.size !== messages.length) throw new Error('Selection unavailable')
  const snapshot = JSON.stringify({ cursor: checkpoint.cursor, messages })
  if (snapshot.length > 48_000) throw new Error('Selection too long')
  return snapshot
}

// Keep the two conversations separate. In particular, callers building a
// handoff snapshot should pass no side context. Never estimate exact tokens:
// when supplied, use the advertised window conservatively as a UTF-8 byte
// ceiling after reserving space for the answer, question and wrapper.
export function followSnapshot(checkpoint, pairs = [], { contextWindow, question = '', questionBytes } = {}) {
  const limited = Number.isSafeInteger(contextWindow) && contextWindow > 0
  const bytes = value => Buffer.byteLength(JSON.stringify(JSON.stringify(value)))
  const availableBytes = limited ? contextWindow - 4096 - 512 - (questionBytes ?? bytes(question)) : Infinity
  if (availableBytes < 256) throw Error('No visible context fits')
  // Codingns measures JavaScript string length. A model's remaining window
  // independently bounds escaped UTF-8 bytes. Charge the tighter share.
  const cost = value => {
    const json = JSON.stringify(value)
    return Math.max(json.length, Math.ceil(bytes(value) * transportLimit / availableBytes))
  }
  const pinned = checkpoint.pinned ?? []
  const reserved = new Set(pinned.map(row=>row.seq))
  const frame = { cursor: checkpoint.cursor, messages: [...pinned], sideChat: [] }
  if (reserved.size) frame.pinned = [...reserved]
  if (checkpoint.toolSummary?.returned || checkpoint.toolSummary?.unresolved) frame.toolSummary = checkpoint.toolSummary
  const budget = transportLimit - cost(frame)
  if (budget < 256 || !checkpoint.messages.length) throw new Error('No visible context fits')
  const messages = checkpoint.messages.filter(m=>!reserved.has(m.seq)).reverse()
  const separator = Math.max(1,Math.ceil(transportLimit / availableBytes))
  const mainCost = messages.reduce((n, m) => n + cost(m) + separator, 0)
  let spare = budget - Math.min(mainCost, Math.floor(budget * 2 / 3))
  let truncated = Boolean(checkpoint.hidden)

  // At a boundary retain the most recent tail, never a broken surrogate or
  // invalid JSON escape. The UI reports any omitted rows or shortened text.
  function fit(row, field, limit) {
    const text = row[field]
    let low = 0, high = Math.min(text.length, limit), best
    while (low <= high) {
      const n = Math.floor((high + low) / 2)
      let suffix = text.slice(text.length - n)
      if (/^[\uDC00-\uDFFF]/u.test(suffix)) suffix = suffix.slice(1)
      const candidate = { ...row, [field]: suffix, truncated: true }
      if (cost(candidate) + separator <= limit) {
        if (suffix) best = candidate
        low = n + 1
      } else high = n - 1
    }
    return best
  }
  function take(items, output, field, remaining) {
    for (const row of items) {
      const size = cost(row) + separator
      if (size > remaining) {
        truncated = true
        const shortened = fit(row, field, remaining)
        if (shortened) {
          output.push(shortened)
          remaining -= cost(shortened) + separator
        }
        break
      }
      output.push(row)
      remaining -= size
    }
    output.reverse()
    return remaining
  }
  const sideCost = spare - take(pairs, frame.sideChat, 'answer', spare)
  take(messages, frame.messages, 'text', budget - sideCost)
  frame.messages.sort((a,b)=>a.seq-b.seq)
  if (!frame.messages.length || messages.length && frame.messages.length===reserved.size) throw new Error('No visible context fits')
  const snapshot = JSON.stringify(frame)
  if (snapshot.length > transportLimit || bytes(frame)>availableBytes) throw new Error('Context exceeds target capacity')
  return { snapshot, truncated, frame, budget:{
    omitted:checkpoint.omitted??{}, omittedMessages:(checkpoint.hidden||0)+messages.length+reserved.size-frame.messages.length,
    omittedSide:pairs.length-frame.sideChat.length, characters:snapshot.length, limit:transportLimit,
    bytes:bytes(frame), availableBytes:limited ? availableBytes : null} }
}
