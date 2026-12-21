import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'

function key(input, cached, output, total) {
  if (![input, cached, output, total].every(n => Number.isSafeInteger(n) && n >= 0)
      || cached > input || input + output !== total) return null
  return [input, cached, output, total].join('/')
}

// The RPC "last" field can survive a rate limit update with an unchanged
// session cumulative counter. Equal per-call totals alone are not duplicates.
export function reconcileCodexCounters(text, turnId, usage) {
  if (!turnId || !usage.length) return usage
  const observed = new Map()
  let active = false
  let previous
  for (const line of text.split('\n')) {
    if (!line.includes('"event_msg"')) continue
    let row
    try { row = JSON.parse(line) } catch { return usage }
    if (row.type !== 'event_msg') continue
    const p = row.payload
    if (p?.type === 'task_started') active = p.turn_id === turnId
    if (p?.type === 'task_complete' || p?.type === 'turn_aborted') active = false
    if (p?.type !== 'token_count' || !p.info) continue
    const { last_token_usage: last, total_token_usage: total } = p.info
    if (active && previous && total && last) {
      const id = key(last.input_tokens, last.cached_input_tokens, last.output_tokens, last.total_tokens)
      if (id) {
        const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'total_tokens']
        const match = observed.get(id) ?? { repeated: 0, charged: 0 }
        if (fields.every(k => Number.isSafeInteger(total[k]) && total[k] === previous[k])) {
          match.repeated++
        } else if (fields.every(k => Number.isSafeInteger(total[k]) && total[k] - previous[k] === last[k])) {
          match.charged++
        } else return usage
        observed.set(id, match)
      }
    }
    previous = total
  }
  return usage.flatMap(sample => {
    const id = key(sample.inputTokens, sample.cacheReadTokens, sample.outputTokens, sample.totalTokens)
    const match = observed.get(id)
    if (match?.charged > 0) {
      match.charged--
      return [sample]
    }
    if (match?.repeated > 0) {
      match.repeated--
      return []
    }
    return [sample]
  })
}

// Bind to the same user-owned, creator-verified inode as the session header.
// No log data or file handles are persisted. A missing or rotated live log is
// never a reason to substitute another session's measurements.
export function codexCounterReader(path, verified) {
  return (turnId, usage) => {
    if (!turnId || !usage.length) return usage
    let fd
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const current = fstatSync(fd)
      if (!current.isFile() || current.dev !== verified.dev || current.ino !== verified.ino
          || current.uid !== verified.uid || current.size < verified.size) return usage
      const size = Math.min(2 * 1024 * 1024, current.size)
      const buffer = Buffer.alloc(size)
      if (readSync(fd, buffer, 0, size, current.size - size) !== size) return usage
      const start = current.size > size ? buffer.indexOf(10) + 1 : 0
      const end = buffer.lastIndexOf(10)
      if (end <= start) return usage
      return reconcileCodexCounters(buffer.toString('utf8', start, end), turnId, usage)
    } catch {
      return usage
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
}
