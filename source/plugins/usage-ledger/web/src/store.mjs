import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { replayLedger } from './ledger.mjs'

const collections = ['events', 'quotas', 'tasks', 'sourceCoverage']
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}
const digestOf = json => createHash('sha256').update(json).digest('hex')

function ownerOnly(value, kind) {
  if (!value[kind]() || value.uid !== process.getuid?.() || (value.mode & 0o077) !== 0) {
    throw new Error('Usage ledger state requires a private local path')
  }
}

export function readPrivateJson(path) {
  if (!isAbsolute(path)) throw new Error('Usage ledger input path must be absolute')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    ownerOnly(info, 'isFile')
    if (info.size > 32 * 1024 * 1024) throw new Error('Usage ledger input is too large')
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally { closeSync(fd) }
}

export function openUsageLedger(directory) {
  if (!isAbsolute(directory)) throw new Error('Usage ledger directory must be absolute')
  ownerOnly(lstatSync(directory), 'isDirectory')
  const path = join(directory, 'events.sqlite')
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    const info = fstatSync(fd)
    ownerOnly(info, 'isFile')
    if (info.nlink !== 1) throw new Error('Usage ledger database must have one link')
  } finally { closeSync(fd) }
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS observations (
      collection TEXT NOT NULL, digest TEXT NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY (collection,digest)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS superseded (
      digest TEXT PRIMARY KEY
    ) STRICT;`)
  const insert = db.prepare('INSERT OR IGNORE INTO observations VALUES (?,?,?)')
  const retire = db.prepare('INSERT OR IGNORE INTO superseded VALUES (?)')
  const rows = db.prepare(`SELECT collection, json FROM observations
    WHERE collection != 'events' OR digest NOT IN (SELECT digest FROM superseded)
    ORDER BY collection, digest`)

  function sourceEvents() {
    const bundle = Object.fromEntries(collections.map(name => [name, []]))
    for (const row of rows.iterate()) bundle[row.collection].push(JSON.parse(row.json))
    return bundle
  }

  return {
    ingest(bundle, { validate = false, superseded = [] } = {}) {
      if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('Usage ledger batch is invalid')
      for (const name of collections) {
        if (bundle[name] !== undefined && (!Array.isArray(bundle[name]) || bundle[name].length > 100_000)) {
          throw new Error(`Usage ledger collection ${name} is invalid`)
        }
      }
      const staged = collections.flatMap(name => (bundle[name] ?? []).map(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Usage ledger row ${name} is invalid`)
        const json = JSON.stringify(canonical(row))
        if (Buffer.byteLength(json) > 32_000) throw new Error('Usage ledger row is too large')
        return { name, json, digest: digestOf(json) }
      }))
      // A Codex notification can repeat the prior turn's last usage while
      // its cumulative counter is unchanged. Keep the original evidence,
      // suppressing only the exact former rows for this same native turn.
      const retained = new Set(staged.filter(row => row.name === 'events').map(row => row.digest))
      const obsolete = superseded.map(row => {
        if (row.vendor !== 'openai' || !row.eventId?.startsWith('cross:')
            || !bundle.events?.some(next => ['hostId', 'workspaceId', 'taskId', 'segmentId', 'accountId',
              'sourceScope', 'nativeSessionId', 'nativeTurnId', 'vendor'].every(k => next[k] && next[k] === row[k]))) {
          throw new TypeError('Mismatched usage correction')
        }
        return digestOf(JSON.stringify(canonical(row)))
      }).filter(digest => !retained.has(digest))
      db.exec('BEGIN IMMEDIATE')
      try {
        let inserted = 0
        for (const { name, json, digest } of staged) inserted += Number(insert.run(name, digest, json).changes)
        let corrected = 0
        for (const digest of obsolete) corrected += Number(retire.run(digest).changes)
        if (validate && (inserted || corrected)) replayLedger(sourceEvents())
        db.exec('COMMIT')
        return { inserted, repeated: staged.length - inserted }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    sourceEvents,
    report: () => replayLedger(sourceEvents()),
    close: () => db.close(),
  }
}
