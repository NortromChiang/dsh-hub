// Keep the role registry outside the scheduler. No transport (including an RPC
// client claiming to be the scheduler) is given the mint or consume functions.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'

const operations = new Set(['dispatch', 'bind', 'cancel', 'answer'])

function requireThat(condition, code) {
  if (!condition) throw Object.assign(new Error('Workflow guard: ' + code), {code})
}

function id(value) {
  requireThat(typeof value === 'string' && value === value.trim() && value.length > 0 &&
    value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value) && value.isWellFormed(), 'INVALID_ID')
  return value
}

function fingerprint(action) {
  // Freeze the exact request shape, including all optional identity, model,
  // version, approval and content fields. Never persist raw prompts or grants.
  const encoded = JSON.stringify(action, (_, value) => {
    if (value === null || ['boolean','string'].includes(typeof value) ||
        (typeof value === 'number' && Number.isFinite(value))) return value
    if (Array.isArray(value)) return value
    requireThat(typeof value === 'object' && [Object.prototype,null].includes(Object.getPrototypeOf(value)), 'INVALID_ACTION')
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
  })
  return createHash('sha256').update(encoded).digest('hex')
}

function openDatabase(directory) {
  requireThat(isAbsolute(id(directory)), 'INVALID_DIRECTORY')
  const dir = join(directory, 'guard')
  const created = mkdirSync(dir, {recursive:true, mode:0o700}) !== undefined
  const parent = lstatSync(dir)
  requireThat(parent.isDirectory() && realpathSync(dir) === dir && parent.uid === process.getuid() &&
    !(parent.mode & 0o077), 'UNSAFE_DIRECTORY')
  const file = join(dir, 'roles.sqlite')
  // A previously initialized directory with a missing file must not
  // spontaneously become a fresh registry after a failed restore.
  const flags = created ? constants.O_CREAT | constants.O_EXCL : 0
  const fd = openSync(file, constants.O_RDWR | flags | constants.O_NOFOLLOW, 0o600)
  try {
    const info = fstatSync(fd)
    requireThat(info.isFile() && info.nlink === 1 && info.uid === process.getuid() &&
      !(info.mode & 0o077), 'UNSAFE_STORE')
    const db = new DatabaseSync(file)
    return {db, created, checkFile() {
      const now = lstatSync(file)
      requireThat(now.dev === info.dev && now.ino === info.ino && now.nlink === 1, 'STORE_REPLACED')
    }}
  } finally { closeSync(fd) }
}

export function openGuard({directory, hostId}) {
  id(hostId)
  const {db, created, checkFile} = openDatabase(directory)
  const grants = new WeakMap()
  let closed = false
  let incarnation
  const one = (sql,...values) => db.prepare(sql).get(...values)
  const write = (sql,...values) => db.prepare(sql).run(...values)

  function atomic(fn) {
    requireThat(!closed, 'GUARD_CLOSED')
    checkFile()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (incarnation !== undefined) {
        const owner = one('SELECT * FROM guard_owner WHERE id = 1')
        requireThat(owner?.host === hostId && owner.instance === incarnation, 'STALE_HOST')
      }
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw e
    }
  }

  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
    incarnation = atomic(() => {
      const version = one('PRAGMA user_version').user_version
      requireThat(created ? version === 0 : version === 1, 'GUARD_VERSION')
      if (version === 0) {
        db.exec(`
          CREATE TABLE guard_owner (id INTEGER PRIMARY KEY CHECK(id=1), host TEXT NOT NULL, instance INTEGER NOT NULL);
          CREATE TABLE runs (run TEXT PRIMARY KEY, workspace TEXT NOT NULL, epoch INTEGER NOT NULL);
          CREATE TABLE roles (session TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs, role TEXT NOT NULL, root TEXT NOT NULL);
          CREATE TABLE addresses (address TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES roles);
          CREATE TABLE actions (
            run TEXT NOT NULL REFERENCES runs, action TEXT NOT NULL, epoch INTEGER NOT NULL,
            fingerprint TEXT NOT NULL, used INTEGER NOT NULL, PRIMARY KEY (run,action)
          );
          PRAGMA user_version=1;
        `)
        write('INSERT INTO guard_owner VALUES (1,?,0)', hostId)
      }
      requireThat(one('SELECT host FROM guard_owner WHERE id=1')?.host === hostId, 'HOST_MISMATCH')
      return one('UPDATE guard_owner SET instance=instance+1 WHERE id=1 RETURNING instance').instance
    })
  } catch (e) { db.close(); throw e }

  const lookup = address => one(`
    SELECT roles.*, runs.workspace, runs.epoch FROM addresses
      JOIN roles USING(session) JOIN runs USING(run) WHERE address=?
  `, id(address))

  function claim({workspaceId,runId,sessionId,role,root}) {
    for (const field of [workspaceId,runId,sessionId,role,root]) id(field)
    requireThat(isAbsolute(root), 'INVALID_ROOT')
    atomic(() => {
      const current = lookup(sessionId)
      if (current) {
        requireThat(current.session === sessionId && current.run === runId && current.role === role &&
          current.root === root && current.workspace === workspaceId, 'CLAIM_CONFLICT')
        return
      }
      write('INSERT OR IGNORE INTO runs VALUES (?,?,0)',runId,workspaceId)
      requireThat(one('SELECT workspace FROM runs WHERE run=?',runId).workspace === workspaceId, 'WORKSPACE_MISMATCH')
      write('INSERT INTO roles VALUES (?,?,?,?)',sessionId,runId,role,root)
      write('INSERT INTO addresses VALUES (?,?)',sessionId,sessionId)
    })
  }

  function bindAlias(sessionId, alias) {
    atomic(() => {
      requireThat(lookup(sessionId)?.session === sessionId, 'UNCLAIMED')
      const owner = lookup(alias)
      if (owner) requireThat(owner.session === sessionId, 'CLAIM_CONFLICT')
      else write('INSERT INTO addresses VALUES (?,?)',alias,sessionId)
    })
  }

  // Applies only to the plugin's own role routes. DSH ordinary sessions never
  // pass this path. A missing or stale registry cannot unlock an old role.
  function authorize(request) {
    const deny = (reason,managed=true) => ({allowed:false, managed, reason})
    try {
      return atomic(() => {
        const owner = lookup(request.sessionId)
        if (!owner) return deny('unclaimed', false)
        if (owner.workspace !== request.workspaceId || (request.runId !== undefined && request.runId !== owner.run)) {
          return deny('wrong-scope')
        }
        if (request.operation !== 'read') return deny('read-only')
        return {allowed:true, managed:true, reason:'read'}
      })
    } catch { return deny('guard-unavailable') }
  }

  function verify(action) {
    const {workspaceId,runId,sessionId,actionId,operation} = action
    id(actionId)
    requireThat(operations.has(operation), 'INVALID_OPERATION')
    const owner = lookup(sessionId)
    requireThat(owner && owner.session === sessionId && owner.workspace === workspaceId &&
      owner.run === runId && (action.hostId === undefined || action.hostId === hostId) &&
      (action.role === undefined || action.role === owner.role) &&
      (action.root === undefined || action.root === owner.root), 'WRONG_TARGET')
    return owner.epoch
  }

  function issue(action) {
    const digest = fingerprint(action)
    const epoch = atomic(() => {
      const current = verify(action)
      write('INSERT OR IGNORE INTO actions VALUES (?,?,?,?,0)',action.runId,action.actionId,current,digest)
      const row = one('SELECT * FROM actions WHERE run=? AND action=?',action.runId,action.actionId)
      requireThat(row.fingerprint === digest, 'ACTION_CONFLICT')
      requireThat(row.epoch === current, 'STALE_ACTION')
      requireThat(row.used === 0, 'ACTION_ALREADY_USED')
      return current
    })
    const token = Object.freeze(Object.create(null))
    grants.set(token, {epoch,digest,expires:performance.now()+30_000})
    return token
  }

  // Call immediately prior to transport dispatch with no intervening await.
  // A consumed action survives crashes. Recovery must reconcile the receipt.
  function consume(grant, action) {
    const permit = grants.get(grant)
    grants.delete(grant)
    requireThat(permit && permit.digest === fingerprint(action), 'INVALID_GRANT')
    return atomic(() => {
      requireThat(performance.now() <= permit.expires, 'GRANT_EXPIRED')
      requireThat(verify(action) === permit.epoch, 'STALE_ACTION')
      const result = write(`UPDATE actions SET used=1
        WHERE run=? AND action=? AND epoch=? AND fingerprint=? AND used=0`,
        action.runId, action.actionId, permit.epoch, permit.digest)
      requireThat(result.changes === 1, 'ACTION_ALREADY_USED')
      return true
    })
  }

  function fence(runId) {
    return atomic(() => {
      const run = one('UPDATE runs SET epoch=epoch+1 WHERE run=? RETURNING epoch',id(runId))
      requireThat(run, 'UNKNOWN_RUN')
      return run.epoch
    })
  }

  function close() {
    if (!closed) { closed = true; db.close() }
  }
  return Object.freeze({claim,bindAlias,authorize,issue,consume,fence,close})
}

// A version string or a client flag cannot unlock role windows. A future
// supported Host needs admission at both enqueue and execution, alias and
// archive protection, and persistent enforcement without the scheduler.
export function inspectHost(ctx) {
  const blockers = [
    'owner-rpc-before-mutation',
    'archive-stop-before-persistence',
    'native-history-and-approval-ownership',
    'independent-guard-through-unload',
  ]
  let available = false
  try { available = Boolean(ctx?.get?.('sessionController')) } catch { /* Host still starting */ }
  if (!available) blockers.unshift('session-controller-unavailable')
  return {mode:'private', independentWindows:false, blockers}
}
