/**
 * Read-only rc.4 durable inbox check. Run on the Host against the explicit
 * sessions directory, before stop and after reopen. No file names or prompts
 * are printed. In addition check the live Host, side runs, schedules, automatic
 * dispatch receipts and holding the launch lock. Never truncate/replay a log.
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const sha = value => createHash('sha256').update(value).digest('hex')
const valid = ok => { if (!ok) throw Error('unverified session data') }
const identity = value => {
  valid(typeof value === 'string' && value !== '')
  return value
}
const int = n => Number.isSafeInteger(n) && n >= 0
const targets = ['next-turn', 'next-step']

// Equivalent to dsh-agent-loop inboxProjectionDefinition, stateVersion=3.
// A splice without outcome transfers input to a tentative step. It is NOT
// proof of acceptance by the model; even a turn opener can precede a crash.
function readLog(path, raw, id) {
  const bytes = path.endsWith('.zstd') ? zstdDecompressSync(raw) : raw
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  valid(text.endsWith('\n'))
  const lines = text.slice(0, -1).split('\n')
  const header = JSON.parse(lines[0])
  valid(header.type === 'session' && header.id === id && header.version === 4)
  const queue = { 'next-turn': [], 'next-step': [] }
  let pending = [], interrupted = [], canceled = 0
  const turns = new Set(), steps = new Set(), approvals = new Set(), jobs = new Set(), tools = new Set()
  for (let i = 1; i < lines.length; i++) {
    const { type, data, seq } = JSON.parse(lines[i])
    valid(seq === i - 1 && typeof type === 'string' && data !== undefined)
    switch (type) {
      case 'agent/inbox/spliced': {
        const { target, start, removedCount = 0, inserted, outcome } = data
        valid(targets.includes(target) && int(start) && int(removedCount) &&
          start + removedCount <= queue[target].length && Array.isArray(inserted) &&
          (outcome === undefined || outcome === 'canceled'))
        const removed = queue[target].splice(start, removedCount, ...inserted)
        const ids = targets.flatMap(key => queue[key].map(m => identity(m.id)))
        valid(new Set(ids).size === ids.length)
        if (outcome !== 'canceled') {
          pending.push(...removed)
        } else {
          const discarded = new Set(removed.map(m => m.id))
          for (const m of inserted) discarded.delete(m.id)
          canceled += discarded.size
          pending = pending.filter(m => !discarded.has(m.id))
          interrupted = interrupted.filter(m => !discarded.has(m.id))
        }
        break
      }
      case 'turn/start':
        valid(int(data.turn))
        turns.add(data.turn)
        break
      case 'turn/end':
        valid(int(data.turn))
        turns.delete(data.turn)
        interrupted = data.reason.kind === 'interrupted' ? pending : []
        pending = []
        break
      case 'step/start':
        valid(int(data.turn) && int(data.step))
        steps.add(data.turn + ':' + data.step)
        pending = []
        break
      case 'step/end':
        steps.delete(data.turn + ':' + data.step)
        break
      case 'session/end-seed':
        if (data.inherited === true) { pending = []; interrupted = [] }
        break
      case 'approval/asked': approvals.add(identity(data.id)); break
      case 'approval/decided': approvals.delete(identity(data.id)); break
      case 'job/registered': jobs.add(identity(data.jobId)); break
      case 'job/settled': jobs.delete(identity(data.jobId)); break
      case 'tool/call': tools.add(identity(data.callId)); break
      case 'tool/result': tools.delete(identity(data.message?.source?.callId)); break
    }
  }
  const all = targets.flatMap(k => queue[k])
  const queued = new Set(all.map(m => m.id))
  const claimed = new Set([...pending, ...interrupted].map(m => m.id).filter(key => !queued.has(key)))
  return {
    cursor: lines.length - 2, queue, pending, interrupted,
    counts: {
      queued: all.length, nextTurn: queue['next-turn'].length, nextStep: queue['next-step'].length,
      scheduledContext: queue['next-step'].filter(m => m.source?.kind === 'schedule').length,
      claimed: claimed.size, pendingClaims: pending.length, interruptedClaims: interrupted.length,
      canceled, active: turns.size, steps: steps.size, approvals: approvals.size, jobs: jobs.size, tools: tools.size,
    },
  }
}

function paths(root) {
  const found = []
  for (const folder of readdirSync(root, { recursive: false })) {
    const dir = join(root, folder)
    const st = lstatSync(dir)
    valid(!st.isSymbolicLink())
    if (!st.isDirectory()) continue
    for (const id of readdirSync(dir)) {
      const path = join(dir, id)
      const entry = lstatSync(path)
      valid(!entry.isSymbolicLink())
      if (!entry.isDirectory()) continue
      const logs = readdirSync(path).filter(name => /^session\..*jsonl/.test(name))
      if (!logs.length) continue // an owned but unmaterialized session may have only a lock
      valid(logs.length === 1 && /^session\.v4\.jsonl(?:\.zstd)?$/.test(logs[0]))
      found.push(join(folder, id, logs[0]))
    }
  }
  return found.sort()
}
function audit(root) {
  valid(root && isAbsolute(root) && realpathSync(root) === resolve(root))
  const files = paths(root)
  valid(files.length)
  const ids = new Set(), contents = [], queues = [], cuts = [], stable = []
  const result = { files: files.length, locations: 0, unknown: 0 }
  for (const name of files) {
    const path = join(root, name), id = name.split('/')[1]
    const stat = lstatSync(path, { bigint: true })
    valid(stat.isFile() && stat.uid === BigInt(process.getuid()) && !ids.has(id))
    ids.add(id)
    const raw = readFileSync(path)
    const { cursor, queue, pending, interrupted, counts } = readLog(path, raw, id)
    contents.push([name, sha(raw)])
    if (counts.queued || counts.claimed) result.locations++
    for (const [key, value] of Object.entries(counts)) result[key] = (result[key] ?? 0) + value
    // Stable across innocuous trailing seed seals. Acknowledgement requires
    // separate examination of any changed raw digest, even with this match.
    queues.push([id, sha(JSON.stringify({ queue, pending, interrupted }))])
    cuts.push([id, cursor, ...targets.map(k => queue[k].map(m => m.id))])
    stable.push([path, stat])
  }
  valid(JSON.stringify(paths(root)) === JSON.stringify(files))
  for (const [path, stat] of stable) {
    const now = lstatSync(path, { bigint: true })
    valid(['dev','ino','size','mtimeNs','ctimeNs'].every(key => stat[key] === now[key]))
  }
  cuts.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return { ...result, filesDigest: sha(JSON.stringify(contents)), queueDigest: sha(JSON.stringify(queues)),
    cutDigest: sha(JSON.stringify(cuts)),
    clear: !['queued', 'claimed', 'active', 'steps', 'approvals', 'jobs', 'tools'].some(k => result[k] > 0) }
}

let report
try {
  valid(process.argv.length === 3)
  report = audit(process.argv[2])
} catch {
  report = { clear: false, unknown: 1, reason: 'queue-audit-incomplete' }
}
console.log(JSON.stringify(report))
if (!report.clear) process.exitCode = 1
