import {classifyHistory} from './history-projection.mjs'
const text = (value, max = 256 * 1024) => typeof value === 'string' && value.length ? value.slice(0, max) : undefined
const typesWithToolHistory = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
  'webSearch', 'imageGeneration', 'contextCompaction', 'approval', 'permission', 'historicalTool',
])

function time(value) {
  const millis = typeof value === 'number' ? value * (value < 1e12 ? 1000 : 1) : Date.parse(value)
  return Number.isFinite(millis) && Math.abs(millis) <= 8.64e15 ? new Date(millis).toISOString() : null
}

function readableTool(item) {
  const result = item.aggregatedOutput ?? item.output ?? item.result ?? item.error
  const detail = typeof result === 'string' ? result : result == null ? undefined : JSON.stringify(result)
  return [text(item.command, 4096), text(item.status, 120), text(detail, 24_000), text(item.limitation, 120)]
    .filter(Boolean).join('\n')
}

function transform(item, fallbackTime) {
  if (!item || !text(item.id, 256)) return []
  const common = { id: item.id, nativeKind: text(item.type, 120), createdAt: time(item.createdAt ?? item.timestamp) ?? fallbackTime }
  const type = item.type
  if (type === 'userMessage' && Array.isArray(item.content)) {
    const entries = item.content.map((content, index) => {
      const base = { ...common, id: common.id + '/' + index, role: 'user' }
      return content?.type === 'text' && text(content.text)
        ? { ...base, type: 'text', text: text(content.text) }
        : { ...base, type: 'attachment', detail: '历史附件或引用，原始内容未读取。' }
    })
    return entries.length ? entries : [{ ...common, type: 'unavailable', role: 'user', detail: '该历史用户条目无可读取的正文。' }]
  }
  if ((type === 'userMessage' || type === 'agentMessage') && text(item.text)) {
    return [{ ...common, type: 'text', role: type === 'userMessage' ? 'user' : 'assistant', text: text(item.text) }]
  }
  if (typesWithToolHistory.has(type)) {
    return [{ ...common, type: 'tool', role: 'system', detail: readableTool(item) || '工具详情受限。' }]
  }
  if (type === 'imageView' || type === 'localImage' || type === 'attachment') {
    return [{ ...common, type: 'attachment', role: 'system', detail: '历史附件或引用，原始内容未读取。' }]
  }
  return [{ ...common, type: 'unavailable', role: 'system', detail: text(item.limitation, 120) ?? '该历史条目没有可导入的正文。' }]
}

async function* pages(readPage, request, signal) {
  let cursor
  const seen = new Set()
  for (let i = 0; i < 20_000; i++) {
    signal?.throwIfAborted()
    const page = await readPage({ ...request, cursor, limit: 30 })
    if (!Array.isArray(page?.items)) throw new Error('Native history page unavailable')
    yield page
    if (!page.nextCursor) return
    cursor = page.nextCursor
    if (seen.has(cursor)) throw new Error('Repeated native history cursor')
    seen.add(cursor)
  }
  throw new Error('Native history exceeded pagination limit')
}

// Only a host operator can opt in to the larger bound. Neither the catalog
// record nor the remote request can change the limit.
export function seedLimitBytes() {
  return (process.env.DSH_HISTORY_SEED_MIB === '32' ? 32 : 24) * 1024 * 1024
}

/** Only converts stored data. Commands, outputs, approvals and attachment refs remain inert. */
export async function collectHistory(readPage, { signal, archived = false } = {}) {
  const maxBytes = seedLimitBytes()
  const turns = []
  const seenTurns = new Set()
  const seenItems = new Set()
  const limitations = new Set()
  let bytes = 0
  let nativeItems = 0
  for await (const page of pages(readPage, { kind: 'turns' }, signal)) {
    if (page.limitation) limitations.add(page.limitation)
    for (const native of page.items) {
      if (typeof native?.id !== 'string' || !native.id || seenTurns.has(native.id)) throw new Error('Native turn is missing or duplicated')
      seenTurns.add(native.id)
      const createdAt = time(native.startedAt ?? native.createdAt)
      const completedAt = time(native.completedAt)
      const turn = { id: native.id, createdAt, completedAt, status: text(native.status, 120), items: [] }
      if (!archived && (turn.status === 'inProgress' || turn.status === 'running')) throw new Error('Native history is changing')
      for await (const items of pages(readPage, { kind: 'items', turnId: turn.id }, signal)) {
        if (items.limitation) limitations.add(items.limitation)
        for (const value of items.items) {
          if (value?.item && value.turnId !== turn.id) throw new Error('Native item belongs to another turn')
          const item = value?.item ? {
            ...value.item, createdAt: value.item.createdAt ?? value.startedAtMs ?? value.completedAtMs,
          } : value
          if (typeof item?.id !== 'string' || !item.id || seenItems.has(item.id)) throw new Error('Native item is missing or duplicated')
          seenItems.add(item.id)
          nativeItems++
          const converted = transform(item, createdAt)
          for (const result of converted) {
            result.origin=classifyHistory({...result,source:item.source,imported:true})
            result.nativeItemId=item.id
            bytes += Buffer.byteLength(JSON.stringify(result))
            if (bytes > maxBytes) throw new Error('Native history exceeds seed limit')
            turn.items.push(result)
          }
        }
      }
      turns.push(turn)
    }
  }
  return { turns, nativeItems, limitation: [...limitations].join(' ') || undefined }
}
