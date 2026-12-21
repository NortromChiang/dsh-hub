import { readAgyTranscript } from './agy-transcript.mjs'

const origins = new Set(['app-other', 'cli'])

function encode(origin, cursor) {
  return Buffer.from(JSON.stringify([origin, cursor])).toString('base64url')
}

function decode(cursor, origin) {
  if (cursor == null) return [origin, null]
  if (typeof cursor !== 'string' || cursor.length > 2048) throw new Error('Invalid AGY App copy cursor')
  const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  if (!Array.isArray(parsed) || parsed.length !== 2 || !origins.has(parsed[0])
      || (parsed[1] !== null && typeof parsed[1] !== 'string')) throw new Error('Invalid AGY App copy cursor')
  return parsed
}

/** The official copy can persist only new turns in its own text sidecar. Recover the old prefix from its proven App source. */
export async function readAgyCopyTranscript(home, entry, request) {
  const clone = entry?.clonedFrom
  const cloneTime = Date.parse(clone?.clonedAt)
  if (clone?.origin !== 'app-other' || !Number.isFinite(cloneTime)) throw new Error('Unverified AGY App copy')

  const isItem = request.kind === 'items'
  const boundary = isItem && typeof request.turnId === 'string' ? request.turnId.indexOf('/') : -1
  const itemOrigin = boundary > 0 ? request.turnId.slice(0, boundary) : null
  if (isItem && !origins.has(itemOrigin)) throw new Error('Invalid AGY App copy turn')
  const [origin, cursor] = decode(request.cursor, itemOrigin ?? 'app-other')
  if (isItem && origin !== itemOrigin) throw new Error('Invalid AGY App copy cursor')

  const source = origin === 'app-other' ? { nativeId: clone.nativeId } : entry
  const page = await readAgyTranscript(home, source, {
    ...request, cursor, turnId: isItem ? request.turnId.slice(boundary + 1) : undefined,
  }, origin)
  const items = page.items.filter(item => {
    const time = Date.parse(item.createdAt)
    return Number.isFinite(time) && (origin === 'app-other' ? time <= cloneTime : time > cloneTime)
  }).map(item => ({ ...item, id: origin + '/' + item.id }))
  const nextCursor = page.nextCursor ? encode(origin, page.nextCursor)
    : !isItem && origin === 'app-other' ? encode('cli', null) : null
  return { items, nextCursor, limitation: page.limitation }
}
