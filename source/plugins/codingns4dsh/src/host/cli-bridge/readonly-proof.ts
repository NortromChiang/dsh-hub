import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { CodingNsCliTurnInput } from '../../shared/contracts/cli-adapter.js'

const directory = 'codingns-read-receipts'
const maxSize = 4 * 1024 * 1024
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const hash = (value: unknown) => digest(JSON.stringify(value))
const identity = (s: unknown): s is string => typeof s === 'string' && !!s && s.length <= 512 && !/[\x00-\x1f\x7f]/u.test(s)
const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s)
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0

interface Dispatch { sessionId: string; cwd?: string; rpcId?: string; dshTurn?: number }
interface Query extends Dispatch {
  nativeSessionId: string; nativeTurnId: string; callId: string; commandHash: string; startedAt: number; completedAt: number
}

function privateDir(path: string) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || realpathSync(path) !== path)
    throw new Error('Invalid receipt directory')
}

function location(q: Dispatch, create = false) {
  const db = process.env.CODINGNS_AUTOMATIC_TURN_DB?.trim()
  if (!db || !isAbsolute(db) || !q.cwd || !isAbsolute(q.cwd) || !identity(q.sessionId) || !identity(q.rpcId) || !positive(q.dshTurn)) return
  const dir = join(dirname(db), directory)
  privateDir(dirname(db))
  if (create) mkdirSync(dir, { mode: 0o700, recursive: true })
  privateDir(dir)
  const cwd = realpathSync(q.cwd)
  if (dir === cwd || dir.startsWith(cwd + '/') || cwd === '/') return
  return join(dir, hash([q.sessionId, q.cwd, q.rpcId, q.dshTurn]) + '.jsonl')
}

// The Host exclusively creates one file per dispatch. Only the built-in MCP
// receives its path. Helpers get a clean environment and no file descriptor.
function journal(path: string, record?: object, create = false): string {
  if (basename(dirname(path)) !== directory || !/^[a-f0-9]{64}\.jsonl$/u.test(basename(path))) throw new Error('Invalid receipt path')
  privateDir(dirname(path))
  const flags = record ? constants.O_WRONLY | constants.O_APPEND : constants.O_RDONLY
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_EXCL | constants.O_CREAT : 0), 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > maxSize)
      throw new Error('Invalid receipt')
    if (!record) return readFileSync(fd, 'utf8')
    const line = JSON.stringify({ at: Date.now(), ...record }) + '\n'
    if (writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('Incomplete receipt')
    return ''
  } finally { closeSync(fd) }
}

// Sign the exact transcript at the native terminal. The Host retains its
// key outside the workspace. Neither the MCP protocol nor the tool accepts
// caller-supplied receipt records, paths or signatures.
function signature(path: string, transcript: string, binding: string, count: number, at: number, create = false) {
  const key = join(dirname(path), '.host-key')
  const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK
  if (create) {
    try {
      const fd = openSync(key, flags | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      try { writeSync(fd, randomBytes(32)) } finally { closeSync(fd) }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const fd = openSync(key, flags | constants.O_RDONLY)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size !== 32)
      throw new Error('Invalid receipt key')
    return createHmac('sha256', readFileSync(fd)).update(transcript).update(JSON.stringify([binding, count, at])).digest('hex')
  } finally { closeSync(fd) }
}

const generation = randomUUID()
export function trackReadHelper(path: string | undefined, command: string | undefined, pid: number | undefined) {
  if (!path) return
  const key = { generation, invocation: randomUUID(), pid }
  try {
    journal(path, { ...key, kind: 'spawn', commandHash: command ? digest(command) : null })
  } catch { return }
  // Neither a timeout nor kill() proves exit. Only ChildProcess.close does.
  return (code: number | null, signal: NodeJS.Signals | null) => {
    try { journal(path, { ...key, kind: 'close', code, signal }) } catch { /* An open invocation cannot be verified. */ }
  }
}

function pathFor(input: CodingNsCliTurnInput, create = false) {
  if (!input.workflowServer || !input.onNativeReceipt || input.plan || input.sideSnapshot || !input.cwd
      || input.permission?.nativeApprovalMode !== 'read-only' || input.permission.sandboxMode !== 'read-only'
      || input.permission.approvalPolicy !== 'never') return
  return location({ sessionId: input.sessionId, cwd: input.cwd, ...input.dispatchContext }, create)
}

export function createReadTrace(input: CodingNsCliTurnInput) {
  try {
    const path = pathFor(input, true)
    if (!path) return
    journal(path, { kind: 'dispatch', dispatch: basename(path) }, true)
    return new ReadTrace(path)
  } catch { return }
}

class ReadTrace {
  private used = false
  private discarded = false
  private readonly calls = new Map<string, string>()
  private readonly open = new Set<string>()
  constructor(readonly path: string) {}

  bind(input: CodingNsCliTurnInput) {
    if (this.used) return
    this.used = true
    try { if (pathFor(input) === this.path) return this } catch { /* No evidence. */ }
  }

  discard() {
    if (this.discarded) return
    this.discarded = true
    try { unlinkSync(this.path) } catch { /* No terminal record. */ }
  }

  observe(method: string | undefined, item: unknown, itemId?: unknown) {
    if (this.discarded) return
    if (method !== 'item/started' && method !== 'item/completed') return
    if (!item || typeof item !== 'object') return
    const row = item as Record<string, unknown>
    if (row.type !== 'mcpToolCall' || row.server !== 'dsh_plan_readonly' || row.tool !== 'read_only_command') return
    const id = row.id
    if (!identity(id) || [row.callId, row.call_id, row.toolCallId, itemId].some(value => value !== undefined && value !== id)) return this.discard()
    if (method === 'item/completed') {
      if (!this.open.delete(id)) this.discard()
      return
    }
    let args = row.arguments
    if (typeof args === 'string' && args.length <= 4096) {
      try { args = JSON.parse(args) } catch { return this.discard() }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return this.discard()
    const command = (args as Record<string, unknown>).command
    if (this.calls.has(id) || this.calls.size >= 10000) return this.discard()
    this.open.add(id)
    const eligible = typeof command === 'string' && command.length <= 512 && Object.keys(args).length === 1
      && /^cat [A-Za-z0-9_./][A-Za-z0-9_./-]*$/u.test(command) && command.slice(4).split('/').every(part => part && part !== '.' && part !== '..')
    this.calls.set(id, eligible ? digest(command) : '')
  }

  finish(thread: string, turn: string, outcome: string) {
    if (this.discarded) return
    const [id] = this.open
    const commandHash = id && this.calls.get(id)
    if (outcome !== 'completed' || this.open.size !== 1 || !id || !commandHash) return this.discard()
    const count = [...this.calls.values()].filter(value => value === commandHash).length
    try {
      const binding = hash([thread, turn, id, commandHash])
      const at = Date.now()
      const mac = signature(this.path, journal(this.path), binding, count, at, true)
      journal(this.path, { kind: 'terminal', at, binding, count, mac })
    } catch { this.discard() }
  }
}

// MCP request IDs do not correspond to native call IDs. Require a single
// dispatch, a single MCP generation, and a closed set of ALL its children.
// A successful retry cannot attest to an earlier missing invocation.
export function verifyReadTool(q: Query) {
  try {
    const path = location(q)
    if (!path || !identity(q.nativeSessionId) || !identity(q.nativeTurnId) || !identity(q.callId) || !sha(q.commandHash)
        || !positive(q.startedAt) || !positive(q.completedAt)) return null
    const raw = journal(path)
    if (!raw.endsWith('\n')) return null
    const rows = raw.slice(0, -1).split('\n').map(line => JSON.parse(line))
    let previous = q.startedAt
    for (const row of rows) {
      if (!positive(row.at) || row.at < previous || row.at > q.completedAt) return null
      previous = row.at
    }
    const first = rows.shift(), last = rows.pop()
    if (first?.kind !== 'dispatch' || first.dispatch !== basename(path) || last?.kind !== 'terminal'
        || last.binding !== hash([q.nativeSessionId, q.nativeTurnId, q.callId, q.commandHash]) || !positive(last.count)) return null
    const transcript = raw.slice(0, raw.lastIndexOf('\n', raw.length - 2) + 1)
    if (signature(path, transcript, last.binding, last.count, last.at) !== last.mac) return null
    const pending = new Map<string, number>(), seen = new Set<string>()
    const processId = rows[0]?.generation
    let count = 0
    for (const row of rows) {
      if (!identity(processId) || row.generation !== processId || !identity(row.invocation) || !positive(row.pid)) return null
      if (row.kind === 'spawn') {
        if (seen.has(row.invocation) || (row.commandHash !== null && !sha(row.commandHash))) return null
        seen.add(row.invocation)
        pending.set(row.invocation, row.pid)
        if (row.commandHash === q.commandHash) count++
      } else if (row.kind === 'close') {
        if (pending.get(row.invocation) !== row.pid || !(Number.isInteger(row.code) && row.code >= 0 && row.signal === null
            || row.code === null && identity(row.signal) && /^SIG[A-Z0-9]+$/u.test(row.signal))) return null
        pending.delete(row.invocation)
      } else return null
    }
    if (pending.size || count !== last.count) return null
    return { stopped: true, callId: q.callId, commandHash: q.commandHash, proofHash: digest(raw) }
  } catch { return null }
}
