import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs'
import { posix, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const parse = JSON.parse
const encode = JSON.stringify
const text = (value, max = 4096) => typeof value === 'string' && value.length > 0 && value.length <= max ? value : null

function boundedInteger(value, fallback, max) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid history page size')
  return value
}

function nativePath(path) {
  if (!text(path) || !posix.isAbsolute(path) || path.includes('\0')) return null
  return posix.normalize(path).replace(/\/$/, '') || '/'
}

function timestamp(value) {
  const millis = typeof value === 'number' ? value * (value < 1e12 ? 1000 : 1) : Date.parse(value)
  return Number.isFinite(millis) && millis >= 0 && millis <= 8.64e15 ? new Date(millis).toISOString() : null
}

function classifyProject(projects, hostId, cwd) {
  if (!cwd) return null
  let bestLength = -1
  let result = null
  for (const project of projects) {
    if (project.hostId !== hostId) continue
    for (const root of project.roots) {
      if (cwd !== root && !cwd.startsWith(root + '/')) continue
      if (root.length > bestLength) {
        bestLength = root.length
        result = project.projectId
      } else if (root.length === bestLength && project.projectId !== result) {
        result = null
      }
    }
  }
  return result
}

function validateIdentity(identity) {
  if (!identity || !['codex', 'agy'].includes(identity.vendor)
      || !text(identity.hostId, 120) || !text(identity.storeId) || !text(identity.origin, 120)
      || (identity.accountScope !== null && !text(identity.accountScope))) {
    throw new Error('History source identity unavailable')
  }
  return identity
}

export function unavailableSource({ vendor, hostId, storeId, origin, reason }) {
  return {
    hint: { vendor, hostId, origin },
    capabilities: { metadata: false, history: false },
    initialTasks: [],
    async identity() { return { vendor, hostId, storeId, origin, accountScope: null } },
    unavailableReason: reason,
  }
}

export function openPrivateHistoryStore(statePath) {
  const directory = lstatSync(dirname(statePath))
  const uid = process.getuid()
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) {
    throw new Error('History storage directory must be private to its OS owner')
  }
  const fd = openSync(statePath, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new Error('History storage file must be private to its OS owner')
    }
  } finally { closeSync(fd) }
  const db = new DatabaseSync(statePath)
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  return db
}

const transient = Symbol('in-memory rescan')
function privateDatabase(statePath) {
  const db = statePath === transient ? new DatabaseSync(':memory:') : openPrivateHistoryStore(statePath)
  const { user_version: version } = db.prepare('PRAGMA user_version').get()
  if (version > 1) { db.close(); throw new Error('Unsupported history catalog version') }
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS history_sources (
      source_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, identity TEXT, progress TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS history_entries (
      source_id TEXT NOT NULL REFERENCES history_sources(source_id) ON DELETE CASCADE,
      entry_key TEXT PRIMARY KEY, native_id TEXT NOT NULL, record TEXT NOT NULL,
      UNIQUE (source_id, native_id)
    );
    PRAGMA user_version = 1;
  `)
  return db
}

function normalizeRecord(raw, identity, sourceId) {
  const nativeId = text(raw?.nativeId, 256)
  if (!nativeId) throw new Error('Invalid native history record')
  const accountScope = text(raw.accountScope)
  const scopeMatches = Boolean(accountScope && accountScope === identity.accountScope)
  const restriction = text(raw.restriction, 120) ?? (accountScope && !scopeMatches ? 'account-mismatch' : null)
  const parentId = text(raw.parentId, 256)
  const cloneSource = raw.clonedFrom
  const clonedFrom = scopeMatches && !restriction && identity.vendor === 'agy' && cloneSource?.origin === 'app-other'
    && text(cloneSource.nativeId, 256) && timestamp(cloneSource.clonedAt)
    ? { origin: 'app-other', nativeId: cloneSource.nativeId, clonedAt: timestamp(cloneSource.clonedAt) } : null
  const entryKey = hash([identity.vendor, identity.hostId, identity.storeId, identity.origin, accountScope, nativeId])
  return {
    entryKey, sourceId, nativeId, accountScope, restriction, parentId, clonedFrom,
    cwd: restriction ? null : nativePath(raw.cwd),
    title: scopeMatches && !restriction ? text(raw.title, 1024) : null,
    ...(scopeMatches && !restriction && text(raw.branch,512) ? {branch:raw.branch} : {}),
    createdAt: timestamp(raw.createdAt), updatedAt: timestamp(raw.updatedAt),
    kind: text(raw.kind, 120), archived: typeof raw.archived === 'boolean' ? raw.archived : null,
  }
}

function mergeRecord(existing, record) {
  if (!existing) return record
  if (existing.accountScope !== record.accountScope
      || (existing.cwd && record.cwd && existing.cwd !== record.cwd)
      || (existing.clonedFrom && record.clonedFrom && encode(existing.clonedFrom) !== encode(record.clonedFrom))
      || (existing.parentId && record.parentId && existing.parentId !== record.parentId)
      || (existing.archived !== null && record.archived !== null && existing.archived !== record.archived)) {
    return { ...existing, restriction: 'metadata-conflict', title: null, cwd: null, branch: null }
  }
  const restriction = record.restriction ?? existing.restriction
  return {
    ...record,
    parentId: record.parentId ?? existing.parentId,
    clonedFrom: record.clonedFrom ?? existing.clonedFrom ?? null,
    title: restriction ? null : record.title ?? existing.title,
    ...(restriction ? {branch:null} : {}),
    cwd: restriction ? null : record.cwd ?? existing.cwd,
    createdAt: record.createdAt ?? existing.createdAt,
    updatedAt: record.updatedAt ?? existing.updatedAt,
    kind: record.kind ?? existing.kind,
    archived: record.archived ?? existing.archived,
    restriction,
  }
}

function newProgress(adapter) {
  return {
    status: 'scanning', pages: 0, observations: 0, audit: null,
    tasks: [...new Set(adapter.initialTasks)].map(task => ({ task, cursor: null, seen: [], done: false })),
  }
}

/** Only this database is written. A page and its checkpoint commit in one transaction. */
export function createCatalog({ statePath, sources, projects, taskLookup }) {
  const projectList = projects.map(project => {
    const roots = [...project.roots, ...(project.aliases ?? [])].map(nativePath)
    if (!text(project.projectId, 120) || !text(project.hostId, 120) || !roots.length
        || roots.some(root => !root || root === '/')) throw new Error('Invalid history project')
    return { ...project, roots }
  })
  const byProject = new Map(projectList.map(project => [project.projectId, project]))
  const bySource = new Map(sources.map(source => [source.id, source]))
  if (byProject.size !== projects.length || bySource.size !== sources.length) throw new Error('Duplicate history configuration')
  const db = privateDatabase(statePath)
  db.prepare('INSERT OR IGNORE INTO catalog_meta VALUES (?, ?)').run('cursorKey', randomBytes(32).toString('hex'))
  const cursorKey = Buffer.from(db.prepare('SELECT value FROM catalog_meta WHERE key = ?').get('cursorKey').value, 'hex')

  const getSource = db.prepare('SELECT revision, identity, progress FROM history_sources WHERE source_id = ?')
  const insertSource = db.prepare('INSERT INTO history_sources VALUES (?, 1, ?, ?)')
  const updateSource = db.prepare('UPDATE history_sources SET revision = revision + 1, identity = ?, progress = ? WHERE source_id = ?')
  const deleteEntries = db.prepare('DELETE FROM history_entries WHERE source_id = ?')
  const listEntries = db.prepare('SELECT record FROM history_entries WHERE source_id = ?')
  const lookupEntry = db.prepare('SELECT record FROM history_entries WHERE entry_key = ?')
  const lookupNative = db.prepare('SELECT record FROM history_entries WHERE source_id = ? AND native_id = ?')
  const upsertEntry = db.prepare(`
    INSERT INTO history_entries VALUES (?, ?, ?, ?)
    ON CONFLICT (source_id, native_id) DO UPDATE SET entry_key = excluded.entry_key, record = excluded.record
  `)

  function readState(id) {
    const row = getSource.get(id)
    return row && { revision: row.revision, identity: row.identity ? parse(row.identity) : null, progress: parse(row.progress) }
  }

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

  function writeState(id, previous, identity, progress, records = [], reset = false) {
    return transaction(() => {
      const current = getSource.get(id)
      if (current?.revision !== previous?.revision) return false
      const serializedIdentity = identity ? encode(identity) : null
      if (current) updateSource.run(serializedIdentity, encode(progress), id)
      else insertSource.run(id, serializedIdentity, encode(progress))
      if (reset) deleteEntries.run(id)
      for (const record of records) {
        const row = lookupNative.get(id, record.nativeId)
        const merged = mergeRecord(row ? parse(row.record) : null, record)
        upsertEntry.run(id, merged.entryKey, merged.nativeId, encode(merged))
      }
      return true
    })
  }

  async function sourceIdentity({ id, adapter }, finder = false) {
    const identity = validateIdentity(await (finder && adapter.searchIdentity ? adapter.searchIdentity() : adapter.identity()))
    for (const field of ['vendor', 'hostId', 'storeId', 'origin']) {
      if (adapter.hint?.[field] && adapter.hint[field] !== identity[field]) throw new Error('Unexpected history source identity')
    }
    return { ...identity, scopeKey: hash([id, identity.vendor, identity.hostId, identity.storeId, identity.origin, identity.accountScope]) }
  }

  function unavailable(source, previous, reason) {
    const progress = previous?.progress ?? newProgress(source.adapter)
    writeState(source.id, previous, previous?.identity ?? null, { ...progress, status: 'unknown', reason })
  }

  function outcome(record, identity) {
    if (record.restriction) return { disposition: 'restricted', reason: record.restriction, projectId: null }
    if (!identity.accountScope || record.accountScope !== identity.accountScope) {
      return { disposition: 'pending', reason: 'account-unverified', projectId: null }
    }
    const projectId = classifyProject(projectList, identity.hostId, record.cwd)
    return projectId
      ? { disposition: 'assigned', reason: null, projectId }
      : { disposition: 'pending', reason: 'workspace-unassigned', projectId: null }
  }

  async function scanSource(source, maxPages, restart) {
    const { id, adapter } = source
    let previous = readState(id)
    if (adapter.unavailableReason) {
      unavailable(source, previous, adapter.unavailableReason)
      return 0
    }
    let identity
    try { identity = await sourceIdentity(source) } catch {
      unavailable(source, previous, 'source-unavailable')
      return 0
    }
    if (previous?.identity?.scopeKey !== identity.scopeKey || (restart && previous?.progress.status === 'complete')) {
      if (!writeState(id, previous, identity, newProgress(adapter), [], true)) return 0
    }
    let consumed = 0
    while (consumed < maxPages) {
      previous = readState(id)
      if (previous.identity?.scopeKey !== identity.scopeKey || previous.progress.status === 'complete') break
      const progress = previous.progress
      const task = progress.tasks.find(candidate => !candidate.done)
      try {
        if (task) {
          const page = await adapter.listPage(task.task, task.cursor, identity)
          if (!Array.isArray(page?.records) || (page.nextCursor !== null && !text(page.nextCursor, 8192))) {
            throw new Error('Invalid native history page')
          }
          const records = page.records.map(record => normalizeRecord(record, identity, id))
          if (page.nextCursor !== null) {
            const marker = hash(page.nextCursor)
            if (task.seen.includes(marker)) throw new Error('Repeated history cursor')
            task.seen.push(marker)
          }
          task.cursor = page.nextCursor
          task.done = task.cursor === null
          const additions = page.tasks ?? []
          if (!Array.isArray(additions) || additions.some(candidate => !text(candidate, 512))) {
            throw new Error('Invalid native history task')
          }
          const known = new Set(progress.tasks.map(candidate => candidate.task))
          for (const candidate of new Set(additions)) {
            if (!known.has(candidate)) progress.tasks.push({ task: candidate, cursor: null, seen: [], done: false })
          }
          progress.pages++
          progress.observations += records.length
          progress.status = 'scanning'
          delete progress.reason
          if (!writeState(id, previous, identity, progress, records)) break
          consumed++
          continue
        }

        const entries = listEntries.all(id).map(row => parse(row.record))
        let additional = []
        if (adapter.audit) {
          const { additionalRecords = [], ...audit } = await adapter.audit(entries)
          additional = additionalRecords.map(record => normalizeRecord(record, identity, id))
          progress.audit = audit
        } else {
          progress.audit = { nativeCount: entries.length, basis: 'native-paginated-union' }
        }
        if ((await sourceIdentity(source)).scopeKey !== identity.scopeKey) {
          unavailable(source, previous, 'source-identity-changed')
          break
        }
        progress.status = 'complete'
        delete progress.reason
        writeState(id, previous, identity, progress, additional)
        break
      } catch {
        // Read previous persisted progress again: the failed page may have changed the in-memory copy.
        const committed = readState(id)
        if (committed?.revision === previous.revision) {
          unavailable(source, committed, task ? 'read-interrupted' : 'reconciliation-unavailable')
        }
        break
      }
    }
    return consumed
  }

  function sourceDescription(source, state) {
    const identity = state?.identity ?? source.adapter.hint
    const progress = state?.progress
    return {
      sourceId: source.id, vendor: identity?.vendor ?? null, origin: identity?.origin ?? null, hostId: identity?.hostId ?? null,
      status: progress?.status ?? 'unknown', reason: progress?.reason ?? (progress ? null : 'not-scanned'),
      capabilities: source.adapter.capabilities ?? {},
    }
  }

  function summarize(source, state) {
    const summary = sourceDescription(source, state)
    const progress = state?.progress
    const entries = summary.status === 'unknown' ? [] : listEntries.all(source.id).map(row => parse(row.record))
    const counts = { assigned: 0, pending: 0, restricted: 0 }
    const reasons = Object.create(null)
    for (const record of entries) {
      const classification = outcome(record, state.identity)
      counts[classification.disposition]++
      if (classification.reason) reasons[classification.reason] = (reasons[classification.reason] ?? 0) + 1
    }
    const nativeCount = summary.status === 'complete' ? progress.audit?.nativeCount ?? null : null
    return {
      ...summary, nativeCount, counts: summary.status === 'unknown' ? null : counts,
      reasons: summary.status === 'unknown' ? null : reasons,
      reconciled: nativeCount !== null && nativeCount === entries.length,
      pages: progress?.pages ?? 0, observations: progress?.observations ?? 0,
      audit: summary.status === 'complete' ? progress.audit : null,
    }
  }

  function sourcesSummary() {
    return sources.map(source => summarize(source, readState(source.id)))
  }

  function signCursor(kind, value) {
    const encoded = Buffer.from(encode([kind, value])).toString('base64url')
    const signature = createHmac('sha256', cursorKey).update(encoded).digest('base64url')
    return `${encoded}.${signature}`
  }

  function verifyCursor(kind, cursor) {
    if (!text(cursor, 16_384)) throw new Error('Invalid history cursor')
    const [payload, signature, extra] = cursor.split('.')
    const received = Buffer.from(signature ?? '', 'base64url')
    const expected = createHmac('sha256', cursorKey).update(payload).digest()
    if (extra !== undefined || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new Error('Invalid history cursor')
    }
    const [type, value] = parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (type !== kind) throw new Error('Invalid history cursor')
    return value
  }

  async function projectSources(project, finder) {
    return Promise.all(sources.map(async source => {
      const state = readState(source.id)
      const description = sourceDescription(source, state)
      if (description.hostId !== project.hostId) return null
      if (!state?.identity || description.status === 'unknown') return { source, description }
      // Never consult or export another project's records. An empty projection
      // carries no account evidence and must not authorize a later body read.
      const assigned = finder ? listEntries.all(source.id).map(row => parse(row.record))
        .filter(record => outcome(record, state.identity).projectId === project.projectId) : null
      if (assigned && !assigned.length) return { source, description, emptyRevision:state.revision }
      let live
      try {
        if (assigned && source.adapter.verifySearchEntry) {
          for (const record of assigned) await source.adapter.verifySearchEntry(record)
        }
        live = await sourceIdentity(source, finder)
      } catch { /* The directory is hidden while the source cannot be verified. */ }
      if (live?.scopeKey !== state.identity.scopeKey || readState(source.id)?.revision !== state.revision) {
        return { source, description: { ...description, status: 'unknown', reason: 'source-identity-unverified' } }
      }
      return { source, state, description, assigned }
    }))
  }

  function projectById(projectId) {
    const project = byProject.get(projectId)
    if (!project || project.disabled) throw new Error('History project unavailable')
    return project
  }

  // A batch lives for a single search request. Verify live account and
  // directory revision once per source, then recheck every emitted record's
  // ownership before releasing the response. Only the internal search path
  // may amortize outer account checks. Each adapter still verifies its own
  // record on every read. No unverified content may be committed or sent.
  function searchBatch(projectId) {
    const project=projectById(projectId)
    const identities=new Map(), used=new Map()
    const ownerOf=taskLookup?.(project)
    return {
      async resolve(entryKey) {
        const row=lookupEntry.get(entryKey)
        const entry=row&&parse(row.record)
        const source=entry&&bySource.get(entry.sourceId)
        const state=source&&readState(source.id)
        if (!state?.identity || state.progress.status==='unknown' || !source.adapter.readPage ||
            outcome(entry,state.identity).projectId!==projectId) throw Error('History entry unavailable')
        if (!identities.has(source.id)) identities.set(source.id,sourceIdentity(source,true))
        const identity=await identities.get(source.id)
        if (identity.scopeKey!==state.identity.scopeKey || readState(source.id)?.revision!==state.revision)
          throw Error('History entry changed')
        const owner=ownerOf?.(identity,entry)
        used.set(entryKey,{entry,source,revision:state.revision,identity,owner})
        return {
          sourceRevision:state.revision,
          record:{...entry,vendor:identity.vendor,origin:identity.origin,storeId:identity.storeId},
          taskOwner:()=>owner, readPage:request=>readProjectPage({...request,projectId,entryKey},used.get(entryKey)),
        }
      },
      async verify() {
        for (const {source,entry} of used.values()) {
          if (source.adapter.verifySearchEntry) await source.adapter.verifySearchEntry(entry)
        }
        const checked=new Map()
        for (const {source,identity} of used.values()) {
          if (checked.has(source.id)) continue
          const live=await sourceIdentity(source,true)
          if (live.scopeKey!==identity.scopeKey) throw Error('History source changed')
          checked.set(source.id,live)
        }
        const identify=taskLookup?.(project)
        for (const {entry,source,revision,identity,owner} of used.values()) {
          const current=identify?.(identity,entry)
          if (readState(source.id)?.revision!==revision ||
              current?.taskRole!==owner?.taskRole || current?.ownerSessionId!==owner?.ownerSessionId)
            throw Error('History ownership changed')
        }
      },
    }
  }

  async function resolveImport({ projectId, entryKey }) {
    const project = projectById(projectId)
    const row = lookupEntry.get(entryKey)
    const entry = row && parse(row.record)
    const source = entry && bySource.get(entry.sourceId)
    const state = source && readState(source.id)
    if (!state?.identity || state.progress.status === 'unknown'
        || outcome(entry, state.identity).projectId !== projectId) throw new Error('History entry unavailable')
    const identity = await sourceIdentity(source)
    if (state.identity.scopeKey !== identity.scopeKey || readState(source.id)?.revision !== state.revision) {
      throw new Error('History entry unavailable')
    }
    return {
      project: { projectId, workspaceId: project.workspaceId, hostId: project.hostId, cwd: project.roots[0] },
      record: { ...entry, vendor: identity.vendor, origin: identity.origin, storeId: identity.storeId, hostId: identity.hostId },
      taskOwner: () => taskLookup?.(project)?.(identity, entry),
      readPage: request => readProjectPage({ ...request, projectId, entryKey }),
      async checkContinuation() {
        if (!source.adapter.verifyContinuation) return { mode: 'readonly', reason: 'source-readonly' }
        const result = await source.adapter.verifyContinuation(entry)
        if ((await sourceIdentity(source)).scopeKey !== identity.scopeKey) throw new Error('History source changed')
        // A historical path can be shown, but cannot be rebound to a different launch directory.
        if (result.mode === 'continue' && entry.cwd !== project.roots[0]) {
          return { mode: 'readonly', reason: 'native-workspace-differs' }
        }
        return result
      },
    }
  }

  async function projectPage({ projectId, cursor, limit, finder = false }) {
    const project = projectById(projectId)
    const pageSize = finder ? 384 : boundedInteger(limit, 25, 100)
    const visible = (await projectSources(project, finder)).filter(Boolean)
    const revision = hash(visible.map(({ source, state, emptyRevision }) => [source.id, state?.revision ?? emptyRevision ?? null]))
    const anchor = cursor ? verifyCursor('directory', cursor) : null
    if (anchor && (anchor.projectId !== projectId || anchor.revision !== revision)) throw new Error('History directory changed')
    const identify = taskLookup?.(project)
    const all = []
    for (const { source, state, assigned: selected, emptyRevision } of visible) {
      if (emptyRevision !== undefined && readState(source.id)?.revision !== emptyRevision) throw new Error('History directory changed')
      if (!state) continue
      if (readState(source.id)?.revision !== state.revision) throw new Error('History directory changed')
      const entries = selected ?? listEntries.all(source.id).map(row => parse(row.record))
        .filter(record => outcome(record, state.identity).projectId === projectId)
      const assigned = new Map(entries.map(record => [record.nativeId, record]))
      for (const entry of assigned.values()) {
        all.push({
          ...identify?.(state.identity, entry),
          entryKey: entry.entryKey, title: entry.title, vendor: state.identity.vendor, origin: state.identity.origin,
          ...(text(entry.branch,512) ? {branch:entry.branch} : {}),
          hostId: state.identity.hostId, accountLabel: '当前账户', archived: entry.archived,
          parentEntryKey: assigned.get(entry.parentId)?.entryKey ?? null,
          createdAt: entry.createdAt, updatedAt: entry.updatedAt, kind: entry.kind,
          appCopy: Boolean(entry.clonedFrom), readable: Boolean(source.adapter.readPage),
          continuable: Boolean(source.adapter.verifyContinuation && !entry.archived && entry.cwd === project.roots[0]),
        })
      }
    }
    all.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.entryKey.localeCompare(b.entryKey))
    const start = anchor ? all.findIndex(entry => entry.entryKey === anchor.entryKey) + 1 : 0
    if (anchor && start === 0) throw new Error('History directory changed')
    const entries = all.slice(start, start + pageSize)
    return {
      entries, sources: visible.map(row => row.description),
      nextCursor: start + pageSize < all.length ? signCursor('directory', { projectId, revision, entryKey: entries.at(-1).entryKey }) : null,
    }
  }

  async function readProjectPage({ projectId, entryKey, kind, turnId, cursor, limit }, batch) {
    projectById(projectId)
    if (!['turns', 'items'].includes(kind) || (turnId !== undefined && (kind !== 'items' || !text(turnId, 256)))) {
      throw new Error('Invalid history read')
    }
    const size = boundedInteger(limit, 20, 50)
    const row = lookupEntry.get(entryKey)
    const entry = row && parse(row.record)
    const source = entry && bySource.get(entry.sourceId)
    const state = source && readState(source.id)
    if (!state?.identity || state.progress.status === 'unknown' || !source.adapter.readPage
        || outcome(entry, state.identity).projectId !== projectId) throw new Error('History entry unavailable')
    const requestKey = hash([projectId, entryKey, kind, turnId ?? null])
    const page = cursor ? verifyCursor('body', cursor) : null
    if (page && (page.requestKey !== requestKey || page.revision !== state.revision)) throw new Error('Invalid history cursor')

    try {
      if (batch && (batch.source !== source || batch.revision !== state.revision || batch.entry.entryKey !== entryKey)) throw new Error()
      if ((batch?.identity ?? await sourceIdentity(source)).scopeKey !== state.identity.scopeKey) throw new Error()
      const result = await source.adapter.readPage(entry, { kind, turnId, cursor: page?.cursor, limit: size })
      if ((batch?.identity ?? await sourceIdentity(source)).scopeKey !== state.identity.scopeKey
          || readState(source.id)?.revision !== state.revision) throw new Error()
      if (!Array.isArray(result?.items) || (result.nextCursor !== null && !text(result.nextCursor, 8192))) throw new Error()
      return {
        items: result.items, limitation: text(result.limitation, 120),
        ...(text(result.branch,512) ? {branch:result.branch} : {}),
        nextCursor: result.nextCursor === null ? null
          : signCursor('body', { requestKey, revision: state.revision, cursor: result.nextCursor }),
      }
    } catch { throw new Error('History page unavailable') }
  }

  // A failed or interrupted refresh must leave the last complete index in place.
  // Scan privately, then publish each successful source with its revision guard.
  let refreshing
  async function refreshAll() {
    const before = sources.map(s => readState(s.id))
    const scratch = createCatalog({ statePath: transient, sources, projects })
    let partial = false
    try {
      await scratch.scan()
      for (const [i, fresh] of scratch.snapshot().sources.entries()) {
        const source = sources[i]
        if (source.adapter.unavailableReason) continue
        if (fresh.status !== 'complete' || !fresh.identity || fresh.identity.scopeKey !==
          (await sourceIdentity(source).catch(() => null))?.scopeKey) {
          partial = true
          continue
        }
        const rows = fresh.records.map(({ disposition, reason, projectId, ...record }) => record)
        if (!writeState(source.id, before[i], fresh.identity, fresh.checkpoint, rows, true)) partial = true
      }
      return partial
    } finally { scratch.close() }
  }

  return {
    refresh() {
      refreshing ??= refreshAll().finally(() => { refreshing = undefined })
      return refreshing
    },
    async scan({ maxPages, restart = false } = {}) {
      let remaining = boundedInteger(maxPages, 10_000, 100_000)
      for (const source of sources) {
        if (remaining <= 0) break
        remaining -= await scanSource(source, remaining, restart)
      }
      return sourcesSummary()
    },
    snapshot() {
      return {
        version: 1,
        sources: sources.map(source => {
          const state = readState(source.id)
          return {
            ...summarize(source, state), identity: state?.identity ?? null, checkpoint: state?.progress ?? null,
            records: state?.identity && state.progress.status !== 'unknown'
              ? listEntries.all(source.id).map(row => parse(row.record)).map(row => ({ ...row, ...outcome(row, state.identity) }))
              : [],
          }
        }),
      }
    },
    sourcesSummary, projectPage, readProjectPage:request=>readProjectPage(request), resolveImport, searchBatch,
    close() { db.close() },
  }
}
