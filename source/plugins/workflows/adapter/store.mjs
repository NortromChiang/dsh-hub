import {DatabaseSync} from 'node:sqlite'
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync} from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {requireCheck} from './policy.mjs'

// Retain receipts across the failure window between the native write and the
// scheduler's outbox commit. A pending row is never permission to send again.
export function openReceipts(directory) {
  requireCheck(isAbsolute(directory), 'ABSOLUTE_PATH_REQUIRED')
  mkdirSync(directory, {recursive:true,mode:0o700})
  const base = lstatSync(directory)
  requireCheck(base.isDirectory() && realpathSync(directory) === directory &&
    base.uid === process.getuid() && !(base.mode & 0o077), 'UNSAFE_ADAPTER_DIRECTORY')
  const path = join(directory, 'receipts.sqlite')
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  let db
  try {
    const stat = fstatSync(fd)
    requireCheck(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() &&
      !(stat.mode & 0o077), 'UNSAFE_RECEIPTS')
    db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL')
    requireCheck(db.prepare('PRAGMA user_version').get().user_version <= 1, 'RECEIPT_SCHEMA_UNKNOWN')
    db.exec(`
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, digest TEXT NOT NULL,
        session TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS working ON deliveries(session)
        WHERE state IN ('preparing','running','accepted','stopping','unknown');
      PRAGMA user_version=1;
    `)
    const read = db.prepare('SELECT * FROM deliveries WHERE id=?')
    const reserve = db.prepare('INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?,?,?)')
    const update = db.prepare('UPDATE deliveries SET state=?,body=? WHERE id=? AND digest=?')
    function check() {
      const current = lstatSync(path)
      requireCheck(current.dev === stat.dev && current.ino === stat.ino && current.nlink === 1 &&
        !(current.mode & 0o077), 'RECEIPTS_REPLACED')
    }
    return {
      get(record) {
        check()
        const row = read.get(record.id)
        if (!row) return
        requireCheck(row.scope === record.runId && row.digest === record.digest, 'ACTION_CONFLICT')
        return JSON.parse(row.body)
      },
      reserve(record) {
        check()
        return reserve.run(record.id, record.runId, record.digest, record.sessionId, record.status,
          JSON.stringify(record)).changes === 1
      },
      save(record) {
        check()
        const done = update.run(record.status, JSON.stringify(record), record.id, record.digest)
        requireCheck(done.changes === 1, 'RECEIPT_UNAVAILABLE')
      },
      close() { db.close() }
    }
  } catch (error) {
    db?.close()
    throw error
  } finally { closeSync(fd) }
}
