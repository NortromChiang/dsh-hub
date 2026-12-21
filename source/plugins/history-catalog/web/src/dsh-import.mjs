import {itemSource,historyLabel} from './history-projection.mjs'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const provenanceType = 'plugin:local/history-import'
const nativeProvider = 'dsh-history-import'

function epoch(value) {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return Number.isSafeInteger(time) && time >= 0 ? time : undefined
}

function displayTitle(input) {
  if (typeof input !== 'string') return ''
  let title = ''
  for (const character of input.replace(/\s+/gu, ' ').trim()) {
    if (Buffer.byteLength(title + character) > 80) break
    title += character
  }
  return title
}

function stableId(entryKey, seq) {
  return `a3-${createHash('sha256').update(JSON.stringify([entryKey, seq])).digest('hex')}`
}

function historicalEnd(status) {
  if (status==='failed'||status==='error')
    return {kind:'error',error:{code:'UNKNOWN',message:'原生历史轮次执行失败。'}}
  if (['aborted','cancelled','canceled'].includes(status))return {kind:'aborted',reason:{kind:'legacy'}}
  if (status==='interrupted')return {kind:'interrupted'}
  if (status==='blocked')return {kind:'blocked'}
  // Non-executing structural closer for protocols without an end reason.
  // UI/status consumers always read the source status or display 未知.
  return {kind:'completed'}
}
function itemDisplay(item) {
  if (item.type === 'text' && item.role !== 'system') return item.text ?? ''
  const label = item.type === 'tool' ? '历史工具记录' : item.type === 'attachment' ? '历史附件'
    : item.role === 'system' ? '历史系统消息' : '原生内容缺失'
  const fragments = [item.nativeKind, item.text, item.detail].filter(value => value != null && value !== '')
  return `[${label}]${fragments.map(part => `\n${typeof part === 'string' ? part : JSON.stringify(part)}`).join('')}`
}

/** Load through DSH's profile resolver so validation uses the same Session implementation as the Host. */
export async function createDshImportWriter({ persistence, workspaceRegistry }) {
  const { SESSION_FORMAT_VERSION } = await import('@deepseek-ai/dsh-session')
  const { validateSessionLog } = await import('@deepseek-ai/dsh-session-store')
  return createDshWriter({ persistence, workspaceRegistry,
    validate: hostValidator(validateSessionLog), formatVersion: SESSION_FORMAT_VERSION })
}

export function hostValidator(validateSessionLog) {
  if (typeof validateSessionLog !== 'function') throw new Error('DSH session validator unavailable')
  return (sessionId, events, header) => {
    if (!sessionId || sessionId !== header?.id) throw new Error('Session header ID mismatch')
    validateSessionLog(header, events)
  }
}

export function createDshWriter({ persistence, workspaceRegistry, validate, formatVersion }) {
  function makeSeed({ record, transcript, continuation }) {
    const events = []
    let time = epoch(record.createdAt) ?? epoch(transcript.turns[0]?.createdAt) ?? 0
    const add = (type, data, fields = {}) => {
      events.push({ type, seq: events.length, time, data, ...fields })
    }

    const metadata = {
      version: 2, entryKey: record.entryKey,
      archived: Boolean(record.archived), parentId: record.parentId ?? null,
      createdAt: record.createdAt ?? null, updatedAt: record.updatedAt ?? null,
      continuation: typeof continuation === 'string' ? continuation : continuation?.mode ?? null,
      usage: 'historical', limitation: transcript.limitation ?? null,
      ...(record.clonedFrom ? { clonedFrom: record.clonedFrom } : {}),
    }
    add(provenanceType, metadata, { ignorable: true })
    const title = displayTitle(record.title)
    if (title) add('session/title', { title, messageSeqs: [], source: { kind: 'user' } })

    for (const [turnIndex, sourceTurn] of transcript.turns.entries()) {
      const turn = turnIndex + 1
      let step = 1
      time = Math.max(time, epoch(sourceTurn.createdAt) ?? time)
      add('turn/start', { turn })
      add(`${provenanceType}/turn`, {
        turnId: sourceTurn.id, startedAt: sourceTurn.createdAt ?? null,
        completedAt: sourceTurn.completedAt ?? null, status: sourceTurn.status ?? null,
      }, { ignorable: true })
      add('step/start', { turn, step })
      if (turn === 1) {
        const message = { id: stableId(record.entryKey, events.length), role: 'system', content: [], source: { kind: 'system-prompt' } }
        add('system/message', { turn, step, message }, { surfaceOp: 'append' })
      }
      let assistantInStep = false
      for (const item of sourceTurn.items) {
        time = Math.max(time, epoch(item.createdAt) ?? time)
        if (assistantInStep) {
          add('step/end', { turn, step })
          step++
          add('step/start', { turn, step })
          assistantInStep = false
        }
        const {origin,share}=itemSource(item,{role:item.role},item.text)
        const role = origin==='human' ? 'user' : 'assistant'
        const text = share ? itemDisplay(item) : item.type==='text'
          ? '[历史系统消息] '+historyLabel[origin]+'\n'+(item.text??'')
          : itemDisplay({...item,detail:item.type==='tool'?'展开历史记录查看详情':item.detail})
        const id = stableId(record.entryKey, events.length)
        const content = [{ type: 'text', text }]
        // Keep original roles, times and attachment/tool state out of the executable event vocabulary.
        add(`${provenanceType}/item`, {
          turnId: sourceTurn.id, itemId: item.id, nativeItemId:item.nativeItemId??item.id, messageId:id,
          origin,role: item.role, type: item.type,
          createdAt: item.createdAt ?? null, nativeKind: item.nativeKind ?? null,
          detail: item.detail ?? null,
        }, { ignorable: true })
        if (role === 'user') {
          add('user/message', { id, role, content, source: { kind: 'user' } }, { surfaceOp: 'append' })
        } else {
          const message = { id, role, content, source: { kind: 'model', provider: nativeProvider, model: nativeProvider } }
          add('assistant/message', { turn, step, message, stream: [] }, { surfaceOp: 'append' })
          assistantInStep = true
        }
      }
      time = Math.max(time, epoch(sourceTurn.completedAt) ?? time)
      add('step/end', { turn, step })
      add('turn/end', { turn, reason: historicalEnd(sourceTurn.status) })
    }
    validate('dsh-history-import', events, { id: 'dsh-history-import', version: formatVersion, createdAt: events[0].time, isSeeded: false })
    return events
  }

  async function readPrefix(handle, header, events, signal) {
    const stored = handle.header
    if (stored.id !== header.id || stored.version !== header.version || stored.cwd !== header.cwd
      || stored.createdAt !== header.createdAt || stored.isSeeded) throw new Error('History seed header conflicts')
    const { events: prefix } = await handle.read(0, events.length, { signal })
    if (!isDeepStrictEqual(prefix, events.slice(0, prefix.length), { skipPrototype: true })) {
      throw new Error('History seed conflicts with stored prefix')
    }
    return prefix.length
  }

  async function verifySeed(header, events, signal) {
    const persisted = await persistence.open(header.id, 'read', { signal })
    try { return await readPrefix(persisted, header, events, signal) }
    finally { await persisted.close() }
  }

  async function ensureSeed({ sessionId, cwd, createdAt, events, signal }) {
    const timestamp = epoch(createdAt)
    if (timestamp === undefined) throw new Error('History seed timestamp unavailable')
    const header = { id: sessionId, version: formatVersion, cwd, createdAt: timestamp, isSeeded: false }
    validate(sessionId, events, header)
    const exists = Boolean(await persistence.stat(sessionId, { signal }))
    if (exists && await verifySeed(header, events, signal) === events.length) return

    const handle = exists ? await persistence.open(sessionId, 'write', { signal }) : await persistence.create(header, { signal })
    try {
      const count = await readPrefix(handle, header, events, signal)
      if (count < events.length) await handle.append(events.slice(count), { signal })
      await handle.flush({ signal })
    } finally { await handle.close() }
    if (await verifySeed(header, events, signal) !== events.length) throw new Error('History seed did not become durable')
  }

  async function ensureAttached({ workspaceId, sessionId }) {
    const workspace = workspaceRegistry.get(workspaceId)
    if (!workspace || !await persistence.stat(sessionId)) throw new Error('History import target unavailable')
    await workspace.attachSession(sessionId)
    if (!workspaceRegistry.get(workspaceId)?.sessionIds.includes(sessionId)) throw new Error('History workspace attach not visible')
  }

  async function detach({ workspaceId, sessionId }) {
    const workspace = workspaceRegistry.get(workspaceId)
    if (workspace?.sessionIds.includes(sessionId)) await workspace.detachSession(sessionId)
    if (workspaceRegistry.get(workspaceId)?.sessionIds.includes(sessionId)) throw new Error('History workspace detach not visible')
  }

  async function inspect({ workspaceId, sessionId }) {
    const exists = Boolean(await persistence.stat(sessionId))
    return { exists, attached: workspaceRegistry.get(workspaceId)?.sessionIds.includes(sessionId) ?? false }
  }

  return { makeSeed, ensureSeed, ensureAttached, detach, inspect }
}
