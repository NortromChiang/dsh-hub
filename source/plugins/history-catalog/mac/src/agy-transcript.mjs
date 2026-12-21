import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'

const component = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const turnPattern = /^agy:(\d+):(\d+)$/u
const maxLineBytes = 1024 * 1024
const limitation = '仅支持原生文本记录。工具详情和附件受限。'

function fingerprint(info) {
  return createHash('sha256')
    .update([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'))
    .digest('base64url')
}

function unpackCursor(cursor, signature, kind, turnId) {
  if (cursor == null) return null
  try {
    if (typeof cursor !== 'string' || !/^[\w-]{1,512}$/u.test(cursor)) throw new Error()
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!Array.isArray(decoded) || decoded.length !== 4) throw new Error()
    const [version, mode, turn, offset] = decoded
    if (version !== signature || mode !== kind || turn !== turnId
      || !Number.isSafeInteger(offset) || offset < 0) throw new Error()
    return offset
  } catch {
    throw new Error('AGY transcript cursor is invalid or outdated')
  }
}

function parseRecord(line) {
  try {
    const row = JSON.parse(line.toString('utf8'))
    if (typeof row?.type !== 'string' || !Number.isSafeInteger(row.step_index) || row.step_index < 0) throw new Error()
    return row
  } catch {
    throw new Error('Unrecognized AGY transcript record')
  }
}

async function* readLines(handle, start, size) {
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let offset = start
  let pending = Buffer.alloc(0)
  let position = start
  while (position < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(size - position, buffer.length), position)
    if (bytesRead === 0) throw new Error('AGY transcript changed during reading')
    const chunk = Buffer.concat([pending, buffer.subarray(0, bytesRead)])
    position += bytesRead
    let lineStart = 0
    let lineEnd
    while ((lineEnd = chunk.indexOf(10, lineStart)) !== -1) {
      if (lineEnd - lineStart > maxLineBytes) throw new Error('AGY transcript record exceeds the read limit')
      if (lineEnd > lineStart) yield { offset, row: parseRecord(chunk.subarray(lineStart, lineEnd)) }
      offset += lineEnd - lineStart + 1
      lineStart = lineEnd + 1
    }
    pending = chunk.subarray(lineStart)
    if (pending.length > maxLineBytes) throw new Error('AGY transcript record exceeds the read limit')
  }
  if (pending.length !== 0) yield { offset, row: parseRecord(pending) }
}

function timestamp(row) {
  return typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at))
    ? row.created_at : undefined
}

function historyItem(row) {
  const metadata = { id: 'agy-step-' + row.step_index, createdAt: timestamp(row) }
  if (row.type === 'USER_INPUT' && typeof row.content === 'string') {
    return { ...metadata, type: 'userMessage', role: 'user', text: row.content }
  }
  if (row.type === 'PLANNER_RESPONSE' && typeof row.content === 'string') {
    return { ...metadata, type: 'agentMessage', role: 'assistant', text: row.content }
  }
  if (Array.isArray(row.tool_calls) && row.tool_calls.length) {
    return { ...metadata, type: 'historicalTool', limitation: '工具调用详情受限' }
  }
  return { ...metadata, type: 'historicalUnsupported', limitation: '该记录格式暂不可预览' }
}

async function pageFrom(handle, size, signature, request) {
  const { kind, cursor = null, turnId = null, limit = 30 } = request
  if ((kind !== 'turns' && kind !== 'items')
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid AGY transcript request')
  const expectedTurn = kind === 'items' && typeof turnId === 'string' ? turnPattern.exec(turnId) : null
  if (kind === 'items' && !expectedTurn) throw new Error('Invalid AGY transcript turn')
  const turnStart = expectedTurn ? Number(expectedTurn[1]) : 0
  const start = unpackCursor(cursor, signature, kind, turnId) ?? turnStart
  if (!Number.isSafeInteger(turnStart) || start < turnStart || start > size
    || (expectedTurn && turnStart >= size)) throw new Error('Invalid AGY transcript offset')
  if (start > 0) {
    const previous = Buffer.alloc(1)
    if ((await handle.read(previous, 0, 1, start - 1)).bytesRead !== 1 || previous[0] !== 10) {
      throw new Error('Invalid AGY transcript line position')
    }
  }
  const items = []
  let nextCursor = null
  let openedTurn = cursor !== null
  for await (const { offset, row } of readLines(handle, start, size)) {
    const beginsTurn = row.type === 'USER_INPUT'
    if (kind === 'turns' && !beginsTurn) continue
    if (kind === 'items') {
      if (!openedTurn && (!beginsTurn || offset !== turnStart || row.step_index !== Number(expectedTurn[2]))) {
        throw new Error('AGY transcript turn changed')
      }
      if (openedTurn && beginsTurn) break
      openedTurn = true
    }
    if (items.length === limit) {
      nextCursor = Buffer.from(JSON.stringify([signature, kind, turnId, offset])).toString('base64url')
      break
    }
    items.push(kind === 'turns'
      ? { id: 'agy:' + offset + ':' + row.step_index, createdAt: timestamp(row), nativeIndex: row.step_index }
      : historyItem(row))
  }
  return { items, nextCursor, limitation }
}

export async function readAgyTranscript(home, entry, request, origin = 'cli') {
  if (origin !== 'cli' && origin !== 'app-other') throw new Error('Invalid AGY transcript origin')
  if (typeof entry?.nativeId !== 'string' || !component.test(entry.nativeId)) {
    return { items: [], nextCursor: null, limitation: '该会话没有可验证的原生文本文件。' }
  }
  let handle
  try {
    const root = await realpath(join(home, '.gemini', origin === 'cli' ? 'antigravity-cli' : 'antigravity'))
    const uid = process.getuid?.() ?? userInfo().uid
    const rootInfo = await stat(root)
    if (rootInfo.uid !== uid || !rootInfo.isDirectory()) throw new Error('Unverified AGY source root')
    const file = join(root, 'brain', entry.nativeId, '.system_generated', 'logs', 'transcript.jsonl')
    if (await realpath(file) !== file) throw new Error('Unverified AGY transcript path')
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.uid !== BigInt(uid) || info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Unverified AGY transcript file')
    }
    const signature = fingerprint(info)
    const page = await pageFrom(handle, Number(info.size), signature, request)
    if (await realpath(file) !== file || fingerprint(await stat(file, { bigint: true })) !== signature) {
      throw new Error('AGY transcript changed during reading')
    }
    return page
  } catch (error) {
    if (error.code === 'ENOENT' && !handle) {
      return { items: [], nextCursor: null, limitation: '该会话没有本机文本记录。' }
    }
    if (typeof error.code === 'string') throw new Error('AGY transcript is unavailable')
    throw error
  } finally {
    await handle?.close()
  }
}
