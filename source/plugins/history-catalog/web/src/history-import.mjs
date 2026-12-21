import { createHash, randomUUID } from 'node:crypto'
import { openPrivateHistoryStore } from './catalog.mjs'
import { collectHistory } from './history-transcript.mjs'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const startId = 'session-'
const safeToken = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,100}$/i.test(value)
const knownModes = new Set(['continue', 'readonly', 'unavailable'])

function storedKey(record) {
  return hash([record.vendor, record.hostId, record.storeId, record.origin, record.accountScope, record.nativeId])
}

function cloneKey(record) {
  if (!record.clonedFrom) return null
  return hash([record.vendor, record.hostId, record.storeId, record.accountScope, record.clonedFrom.origin, record.clonedFrom.nativeId])
}

function dshId(key) {
  return startId + [key.slice(0, 8), key.slice(8, 12), '5' + key.slice(13, 16),
    'b' + key.slice(17, 20), key.slice(20, 32)].join('-')
}

function linkFor(resolved, sessionId, readiness = {}) {
  const { record, project } = resolved
  return {
    sessionId, projectId: project.projectId, workspaceId: project.workspaceId, cwd: project.cwd,
    adapterId: record.vendor === 'codex' ? 'codex' : 'antigravity',
    nativeSessionId: record.nativeId, accountScope: record.accountScope,
    hostId: record.hostId, storeId: record.storeId, sourceId: record.sourceId, entryKey: record.entryKey,
    ...(readiness.model ? { model: readiness.model } : {}),
  }
}

function sameLink(left, right) {
  return !!left && Object.entries(right).every(([key, value]) => key === 'model' || left[key] === value)
}

function alive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code !== 'ESRCH' }
}

function observations(transcript) {
  const all = transcript.turns.flatMap(turn => turn.items)
  return {
    turns: transcript.turns.length, nativeItems: transcript.nativeItems, pieces: all.length,
    text: all.filter(item => item.type === 'text').length,
    tools: all.filter(item => item.type === 'tool').length,
    attachments: all.filter(item => item.type === 'attachment').length,
    hasLimitations: Boolean(transcript.limitation || all.some(item => item.type !== 'text')),
  }
}

function matchedUsage(evidence, record, transcript) {
  const turns = new Set(transcript.turns.map(turn => turn.id))
  const items = new Set(transcript.turns.flatMap(turn => turn.items.map(item => item.id)))
  const vendor = record.vendor === 'codex' ? 'openai' : 'google'
  const result = new Map()
  for (const item of evidence) {
    const nativeClaim = typeof item?.nativeTurnId === 'string'
      ? turns.has(item.nativeTurnId)
      : Number.isSafeInteger(item?.nativeStepIndex) && items.has('agy-step-' + item.nativeStepIndex)
    if (item?.nativeSessionId !== record.nativeId || item.vendor !== vendor || !nativeClaim
        || typeof item.dedupeKey !== 'string' || !/^[a-f0-9]{64}$/i.test(item.dedupeKey)
        || !Number.isFinite(Date.parse(item.timestampUtc))) continue
    result.set(item.dedupeKey, { ...item, historicalImport: true })
  }
  return [...result.values()]
}

function sanitizeReadiness(value) {
  if (!value || !knownModes.has(value.mode)) return { mode: 'unavailable', reason: 'source-unavailable' }
  return { mode: value.mode, ...(safeToken(value.reason) ? { reason: value.reason } : {}),
    ...(safeToken(value.model) ? { model: value.model } : {}) }
}

function serializableRecord(record) {
  const { nativeId, title, createdAt, updatedAt, archived, parentId, vendor, hostId, storeId, sourceId, origin, accountScope, clonedFrom } = record
  return { nativeId, title, createdAt, updatedAt, archived, parentId, vendor, hostId, storeId, sourceId, origin, accountScope, clonedFrom }
}

/** The journal owns stable IDs and receipts; the writer reconciles each external effect by that ID. */
export function createHistoryImporter({ statePath, catalog, writer, binding, usageEvidence = [] }) {
  const db = openPrivateHistoryStore(statePath)
  db.exec(`
    CREATE TABLE IF NOT EXISTS history_imports (
      import_key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL,
      entry_key TEXT NOT NULL, workspace_id TEXT NOT NULL, cwd TEXT NOT NULL,
      phase TEXT NOT NULL, created_at TEXT NOT NULL, provenance TEXT NOT NULL,
      seed TEXT, observations TEXT, owner_pid INTEGER, owner_token TEXT,
      UNIQUE (project_id, entry_key)
    );
    CREATE TABLE IF NOT EXISTS imported_usage (
      dedupe_key TEXT PRIMARY KEY, import_key TEXT NOT NULL REFERENCES history_imports(import_key),
      evidence TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS history_app_copies (
      source_key TEXT PRIMARY KEY, import_key TEXT NOT NULL UNIQUE REFERENCES history_imports(import_key)
    );
  `)
  const byKey = db.prepare('SELECT * FROM history_imports WHERE import_key = ?')
  const byEntry = db.prepare('SELECT * FROM history_imports WHERE project_id = ? AND entry_key = ?')
  const bySession = db.prepare('SELECT * FROM history_imports WHERE session_id = ?')
  const seedReady = db.prepare("UPDATE history_imports SET phase = 'prepared', seed = ?, observations = ? WHERE import_key = ? AND owner_token = ?")
  const insertUsage = db.prepare('INSERT OR IGNORE INTO imported_usage VALUES (?, ?, ?)')
  const registeredCopy = db.prepare('SELECT import_key FROM history_app_copies WHERE source_key = ?')
  const reserveCopy = db.prepare('INSERT OR IGNORE INTO history_app_copies VALUES (?, ?)')
  const persistPhase = db.prepare('UPDATE history_imports SET phase = ? WHERE import_key = ? AND owner_token = ?')
  const finish = db.prepare("UPDATE history_imports SET phase = 'ready', seed = NULL WHERE import_key = ? AND owner_token = ?")
  const held = db.prepare('UPDATE history_imports SET owner_pid = ?, owner_token = ? WHERE import_key = ?')
  const released = db.prepare('UPDATE history_imports SET owner_pid = NULL, owner_token = NULL WHERE import_key = ? AND owner_token = ?')
  const reserve = db.prepare(`
    INSERT INTO history_imports (import_key, session_id, project_id, entry_key, workspace_id, cwd, phase, created_at, provenance)
    VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
    ON CONFLICT (import_key) DO NOTHING
  `)

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  async function resolve(projectId, entryKey) {
    try {
      const candidate = await catalog.resolveImport({ projectId, entryKey })
      if (!candidate.record.accountScope || candidate.record.entryKey !== entryKey || !candidate.project.workspaceId
        || candidate.project.projectId !== projectId) throw new Error()
      return candidate
    } catch { return null }
  }

  async function readiness(candidate, checkOwnership = false) {
    try {
      if (candidate.record.archived === true) return { mode: 'readonly', reason: 'native-archived' }
      // A preview may predate a handoff or a sidechat receipt. Do not create
      // another editable thread for a native ID now owned by a DSH task.
      if (checkOwnership && candidate.taskOwner?.()) return { mode: 'readonly', reason: 'native-already-owned' }
      const result = sanitizeReadiness(await candidate.checkContinuation())
      if (result.mode === 'continue' && !result.model) return { mode: 'readonly', reason: 'native-model-unverified' }
      return result
    } catch { return { mode: 'unavailable', reason: 'native-source-unavailable' } }
  }

  function sameDestination(row, candidate) {
    return row && row.project_id === candidate.project.projectId && row.entry_key === candidate.record.entryKey
      && row.workspace_id === candidate.project.workspaceId && row.cwd === candidate.project.cwd
      && row.import_key === storedKey(candidate.record)
      && JSON.stringify(JSON.parse(row.provenance).clonedFrom ?? null) === JSON.stringify(candidate.record.clonedFrom ?? null)
  }

  async function linked(row, candidate) {
    if (row.phase !== 'ready') return false
    const state = await writer.inspect({ workspaceId: row.workspace_id, sessionId: row.session_id })
    return state.exists === true && state.attached === true
      && sameLink(await binding.inspect(row.session_id), linkFor(candidate, row.session_id))
  }

  async function inspect(projectId, entryKey) {
    const candidate = await resolve(projectId, entryKey)
    if (!candidate) return { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'history-entry-unavailable' }
    const row = byEntry.get(projectId, entryKey)
    if (row && !sameDestination(row, candidate)) {
      return { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'history-scope-changed' }
    }
    const current = await readiness(candidate, row?.phase !== 'ready')
    if (current.mode !== 'continue') return { entryKey, status: current.mode, ...current }
    const appCopy = Boolean(candidate.record.clonedFrom)
    if (!row) {
      const priorCopy = appCopy && registeredCopy.get(cloneKey(candidate.record))
      return priorCopy ? { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'app-source-already-linked' }
        : { entryKey, status: 'new', mode: current.mode, appCopy }
    }
    if (row.phase === 'detached') return { entryKey, status: 'detached', mode: current.mode }
    if (await linked(row, candidate)) {
      return { entryKey, status: 'ready', mode: current.mode, sessionId: row.session_id, appCopy }
    }
    return { entryKey, status: 'pending', mode: current.mode }
  }

  function claim(key, prepare) {
    return transaction(() => {
      if (prepare && prepare() === false) return { conflict: true }
      const row = byKey.get(key)
      if (!row || (row.owner_pid && alive(row.owner_pid))) return null
      const token = randomUUID()
      held.run(process.pid, token, key)
      return { row, token }
    })
  }

  async function importEntry({ projectId, entryKey, signal }) {
    const candidate = await resolve(projectId, entryKey)
    if (!candidate) return { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'history-entry-unavailable' }
    const previous = byEntry.get(projectId, entryKey)
    const current = await readiness(candidate, previous?.phase !== 'ready')
    if (current.mode !== 'continue') return { ...current, entryKey, status: current.mode }
    const { project, record } = candidate
    const key = storedKey(record)
    const original = cloneKey(record)
    const appCopy = Boolean(original)
    const id = dshId(key)
    if (previous && !sameDestination(previous, candidate)) {
      return { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'history-scope-changed' }
    }
    if (sameDestination(previous, candidate) && await linked(previous, candidate)) {
      return { entryKey, status: 'existing', mode: 'continue', sessionId: previous.session_id, appCopy }
    }
    const claimResult = claim(key, () => {
      const priorCopy = original && registeredCopy.get(original)
      if (priorCopy && priorCopy.import_key !== key) return false
      reserve.run(key, id, projectId, entryKey, project.workspaceId, project.cwd,
        record.createdAt ?? record.updatedAt ?? new Date().toISOString(), JSON.stringify(serializableRecord(record)))
      if (original) reserveCopy.run(original, key)
    })
    if (!claimResult) return { entryKey, status: 'pending', mode: 'continue', reason: 'import-in-progress' }
    if (claimResult.conflict) return { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'app-source-already-linked' }
    const { row, token } = claimResult
    try {
      if (!sameDestination(row, candidate)) return { entryKey, status: 'unavailable', reason: 'history-destination-changed' }
      signal?.throwIfAborted()
      // Recover a completed seed from the journal or from the deterministic native DSH session ID.
      if (['reserved', 'prepared', 'seeded'].includes(row.phase)) {
        let events
        if (row.seed) {
          events = JSON.parse(row.seed)
        } else {
          const transcript = await collectHistory(candidate.readPage, { signal })
          if (!transcript.turns.some(turn => turn.items.some(item => item.type === 'text'))) {
            return { entryKey, status: 'readonly', mode: 'readonly', reason: 'native-transcript-incomplete' }
          }
          events = writer.makeSeed({ record, transcript, continuation: current })
          if (!Array.isArray(events) || !events.length) throw new Error('History seed unavailable')
          transaction(() => {
            seedReady.run(JSON.stringify(events), JSON.stringify(observations(transcript)), key, token)
            for (const item of matchedUsage(usageEvidence, record, transcript)) insertUsage.run(item.dedupeKey, key, JSON.stringify(item))
          })
        }
        await writer.ensureSeed({ sessionId: id, cwd: project.cwd, createdAt: row.created_at, events, signal })
        persistPhase.run('seeded', key, token)
      } else if (!(await writer.inspect({ workspaceId: row.workspace_id, sessionId: id })).exists) {
        return { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'dsh-history-session-missing' }
      }
      const fresh = await resolve(projectId, entryKey)
      if (!fresh || !sameDestination(row, fresh)) throw new Error('History source changed')
      const recheck = await readiness(fresh, true)
      if (recheck.mode !== 'continue') return { ...recheck, entryKey, status: recheck.mode }
      signal?.throwIfAborted()
      // Keep the session protected before membership is visible. The receipt is committed after attachment.
      const link = linkFor(fresh, id, recheck)
      await binding.bind(link)
      await writer.ensureAttached({ workspaceId: project.workspaceId, sessionId: id })
      const attached = await writer.inspect({ workspaceId: project.workspaceId, sessionId: id })
      if (!attached.exists || !attached.attached || !sameLink(await binding.inspect(id), link)) {
        throw new Error('History attachment is unverified')
      }
      finish.run(key, token)
      return { entryKey, status: 'imported', mode: 'continue', sessionId: id, appCopy }
    } catch {
      return { entryKey, status: 'failed', mode: 'continue', reason: 'retry-import' }
    } finally { released.run(key, token) }
  }

  async function preview({ projectId, entryKey }) {
    try { return await inspect(projectId, entryKey) }
    catch { return { entryKey, status: 'unavailable', mode: 'unavailable', reason: 'history-entry-unavailable' } }
  }

  return {
    preview,
    async importBatch({ projectId, entryKeys, signal }) {
      if (!Array.isArray(entryKeys) || entryKeys.length < 1 || entryKeys.length > 25) throw new Error('Invalid import batch')
      const results = []
      for (const entryKey of new Set(entryKeys)) {
        signal?.throwIfAborted()
        try { results.push(await importEntry({ projectId, entryKey, signal })) }
        catch { results.push({ entryKey, status: 'failed', mode: 'continue', reason: 'retry-import' }) }
      }
      return { results }
    },
    async status({ projectId, entryKeys }) {
      const results = []
      for (const entryKey of new Set(entryKeys)) results.push(await preview({ projectId, entryKey }))
      return { results }
    },
    async rollback({ projectId, entryKey }) {
      const row = byEntry.get(projectId, entryKey)
      if (!row) return { entryKey, status: 'unavailable', reason: 'history-entry-unavailable' }
      const key = row.import_key
      const lock = claim(key)
      if (!lock) return { entryKey, status: 'pending', reason: 'import-in-progress' }
      try {
        // Preserve imported seed and every native turn. Only remove DSH membership and the continuation link.
        if (row.phase === 'reserved' || row.phase === 'prepared') return { entryKey, status: 'pending', reason: 'import-incomplete' }
        persistPhase.run('detached', key, lock.token)
        await binding.unbind({ sessionId: row.session_id, entryKey })
        await writer.detach({ workspaceId: row.workspace_id, sessionId: row.session_id })
        return { entryKey, status: 'detached' }
      } catch { return { entryKey, status: 'failed', reason: 'retry-rollback' } }
      finally { released.run(key, lock.token) }
    },
    protectsSession(sessionId) { return typeof sessionId === 'string' && Boolean(bySession.get(sessionId)) },
    sideScope(sessionId) {
      const row = bySession.get(sessionId)
      return row?.phase === 'ready' && !(row.owner_pid && alive(row.owner_pid))
        ? { projectId: row.project_id, entryKey: row.entry_key } : null
    },
    async resolveBoundSource({ projectId, entryKey }) {
      const row = byEntry.get(projectId, entryKey)
      if (!row || row.phase !== 'ready' || (row.owner_pid && alive(row.owner_pid))) return null
      const candidate = await resolve(projectId, entryKey)
      if (!candidate || !sameDestination(row, candidate) || !await linked(row, candidate)) return null
      const bindingNow = await binding.inspect(row.session_id)
      if (!sameLink(bindingNow, linkFor(candidate, row.session_id))) return null
      const current = bySession.get(row.session_id)
      if (current?.phase !== 'ready' || (current.owner_pid && alive(current.owner_pid))) return null
      return { link: bindingNow, readPage: candidate.readPage }
    },
    async verifyContinuation(link) {
      if (!link?.sessionId) return false
      const row = bySession.get(link.sessionId)
      if (!row || row.phase !== 'ready' || (row.owner_pid && alive(row.owner_pid))) return false
      const candidate = await resolve(row.project_id, row.entry_key)
      if (!candidate || !sameDestination(row, candidate) || !sameLink(link, linkFor(candidate, row.session_id))) return false
      const current = await readiness(candidate)
      return current.mode === 'continue' && current.model === link.model && await linked(row, candidate)
    },
    receipts() {
      const rows = db.prepare('SELECT import_key, session_id, project_id, entry_key, workspace_id, phase, provenance, observations FROM history_imports').all()
      const usage = db.prepare("SELECT evidence FROM imported_usage JOIN history_imports USING (import_key) WHERE phase = 'ready'")
        .all().map(row => JSON.parse(row.evidence))
      return { imports: rows.map(row => ({
        ...row, provenance: JSON.parse(row.provenance), observations: row.observations && JSON.parse(row.observations),
      })), usage }
    },
    close() { db.close() },
  }
}
