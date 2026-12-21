import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm, stat } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'

const maxLogBytes = 8 * 1024 * 1024
const nativeIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const logNamePattern = /^acp-server-\d{8}_\d{6}-\d+\.log$/u
const cloneLogPattern = /^[a-z0-9][a-z0-9_.-]{0,110}\.log$/u
const authEvent = /^\w\d{4} [\d:. ]+\d+ server_oauth\.go:\d+\] applyAuthResult: email=([^ ,;\u0000-\u001f\u007f]+), authMethod=consumer(?:,|$)/u

function accountInLog(log, nativeId) {
  const accounts = new Set()
  let validCreation = nativeId === undefined
  for (const line of log.split(/\r?\n/u)) {
    const identity = authEvent.exec(line)
    if (identity) accounts.add(identity[1].toLowerCase())
    const created = /^\w\d{4} [\d:. ]+\d+ server\.go:\d+\] Created conversation ([0-9a-f-]+)(?: |$)/u.exec(line)
    if (created?.[1] === nativeId && accounts.size === 1) validCreation = true
  }
  return validCreation && accounts.size === 1 ? [...accounts][0] : null
}

function observedCloneAccount(log, proof) {
  const stamp = new Date(proof.clonedAt)
  const expectedDay = [stamp.getMonth() + 1, stamp.getDate()].map(value => String(value).padStart(2, '0')).join('')
  const expectedTime = [stamp.getHours(), stamp.getMinutes(), stamp.getSeconds()]
    .map(value => String(value).padStart(2, '0')).join(':') + '.' + String(stamp.getMilliseconds()).padStart(3, '0')
  const accounts = new Set()
  let importProcess
  let verified = false
  for (const line of log.split(/\r?\n/u)) {
    const identity = authEvent.exec(line)
    if (identity) accounts.add(identity[1].toLowerCase())
    const event = /^I(\d{4}) ([\d:.]+)\s+(\d+) server\.go:\d+\] (.*)$/u.exec(line)
    if (!event) continue
    const [, day, time, process, message] = event
    if (message === 'Importing conversation ' + proof.appNativeId + ' from antigravity') {
      if (importProcess || accounts.size !== 1) return null
      importProcess = process
    }
    if (message.startsWith('Forked conversation ' + proof.appNativeId + ' -> ')) {
      if (verified || process !== importProcess || day !== expectedDay || !time.startsWith(expectedTime)
        || message !== 'Forked conversation ' + proof.appNativeId + ' -> ' + proof.nativeId) return null
      verified = true
    }
    if (!verified && message.startsWith('Sending user message to conversation ' + proof.nativeId + ' ')) return null
  }
  return verified && accounts.size === 1 ? [...accounts][0] : null
}

async function readOwnLog(file, requirePrivate = false) {
  const uid = process.getuid?.()
  if (uid === undefined || await realpath(file) !== file) throw new Error('AGY account proof is unavailable')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.uid !== uid || info.size > maxLogBytes || (requirePrivate && (info.mode & 0o077) !== 0)) {
      throw new Error('AGY account proof is unavailable')
    }
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== buffer.length) throw new Error('AGY account proof is unavailable')
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

function accountScope(account, hostId, storeId) {
  if (!account) return null
  return 'agy-consumer-' + createHash('sha256')
    .update(JSON.stringify([hostId, storeId, account]))
    .digest('hex')
}

export function createAgyRecovery({ home, hostId, proofs, proofTempDir, cloneLogDirectory, inspect, inventory, resume }) {
  if (!Array.isArray(proofs)) throw new Error('Invalid AGY ownership proofs')
  if (proofs.length === 0) return null
  if (!isAbsolute(proofTempDir ?? '') || proofs.length > 64) throw new Error('Invalid AGY ownership proof directory')
  const claimed = new Map()
  const appIds = new Set()
  for (const proof of proofs) {
    const fromCli = logNamePattern.test(proof?.creationLog ?? '') && proof?.cloneLog === undefined
    const fromApp = proof?.creationLog === undefined && cloneLogPattern.test(proof?.cloneLog ?? '')
      && isAbsolute(cloneLogDirectory ?? '')
      && nativeIdPattern.test(proof?.appNativeId ?? '') && !appIds.has(proof.appNativeId)
      && typeof proof.clonedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(proof.clonedAt)
      && Number.isFinite(Date.parse(proof.clonedAt))
    if (!nativeIdPattern.test(proof?.nativeId ?? '') || (!fromCli && !fromApp)
      || !isAbsolute(proof?.cwd ?? '') || claimed.has(proof.nativeId)) {
      throw new Error('Invalid AGY ownership proof')
    }
    if (fromApp) appIds.add(proof.appNativeId)
    claimed.set(proof.nativeId, proof)
  }

  async function verifiedDirectory(path, forbiddenMode) {
    const uid = process.getuid?.()
    const root = await realpath(path)
    const info = await stat(root)
    if (!info.isDirectory() || info.uid !== uid || (info.mode & forbiddenMode) !== 0) throw new Error('Unsafe AGY ownership proof directory')
    return root
  }

  async function inspectAccount(cursor, storeId) {
    const root = await verifiedDirectory(proofTempDir, 0o022)
    const temporary = await mkdtemp(join(root, '.agy-account-'))
    try {
      const logFile = join(temporary, 'account.log')
      const page = await inspect(cursor, logFile)
      const account = await readOwnLog(logFile).then(log => accountInLog(log), () => null)
      return { ...page, accountScope: accountScope(account, hostId, storeId) }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  async function proveEntry(record, currentScope, storeId) {
    const proof = claimed.get(record.nativeId)
    if (!proof || currentScope === null || !isAbsolute(record.cwd ?? '')) return null
    try {
      const cwd = await realpath(proof.cwd)
      if (await realpath(record.cwd) !== cwd) return null
      let account
      let clonedFrom
      if (proof.cloneLog !== undefined) {
        const log = await readOwnLog(join(await verifiedDirectory(cloneLogDirectory, 0o077), proof.cloneLog), true)
        account = observedCloneAccount(log, proof)
        clonedFrom = { nativeId: proof.appNativeId, origin: 'app-other', clonedAt: proof.clonedAt }
      } else {
        const root = await realpath(join(home, '.gemini', 'antigravity-cli'))
        const log = await readOwnLog(join(root, 'log', proof.creationLog))
        account = accountInLog(log, record.nativeId)
      }
      const sourceScope = accountScope(account, hostId, storeId)
      return sourceScope === currentScope ? { accountScope: sourceScope, cwd, ...(clonedFrom ? { clonedFrom } : {}) } : null
    } catch {
      return null
    }
  }

  async function verifyContinuation(entry, storeId) {
    if (!claimed.has(entry.nativeId) || !entry.accountScope) return { mode: 'readonly', reason: 'agy-owner-unverified' }
    try {
      let cursor = null
      let match
      let currentScope
      const scanned = new Set()
      do {
        if (scanned.has(cursor) || scanned.size >= 1_000) return { mode: 'unavailable', reason: 'agy-inventory-incomplete' }
        scanned.add(cursor)
        const page = await inspectAccount(cursor, storeId)
        if (page.accountScope !== entry.accountScope) return { mode: 'readonly', reason: 'agy-account-changed' }
        currentScope = page.accountScope
        match = page.records.find(record => record.nativeId === entry.nativeId)
        if (match) break
        if (!page.nextCursor || page.nextCursor === cursor) return { mode: 'unavailable', reason: 'agy-session-unavailable' }
        cursor = page.nextCursor
      } while (cursor !== null)
      if (!await proveEntry(match, currentScope, storeId)
        || !isAbsolute(entry.cwd ?? '') || await realpath(match.cwd) !== await realpath(entry.cwd)) {
        return { mode: 'readonly', reason: 'agy-owner-unverified' }
      }
      const status = (await inventory()).get(entry.nativeId)
      if (status === 'active') return { mode: 'readonly', reason: 'agy-session-active' }
      if (status !== 'idle') return { mode: 'unavailable', reason: 'agy-session-unavailable' }
      const model = await resume(match)
      return { mode: 'continue', ...(model === undefined ? {} : { model }) }
    } catch {
      return { mode: 'unavailable', reason: 'agy-verification-unavailable' }
    }
  }

  // For search, reuse only the authenticated transport. Each request still
  // makes an official live list call. No account value is persisted or inferred
  // from a file name. A changed or ambiguous account invalidates the batch.
  function searchProbe(connect) {
    return createSearchProbe({home, hostId, connect,
      directory: () => verifiedDirectory(proofTempDir, 0o022),
    })
  }
  return { inspectAccount, proveEntry, verifyContinuation, searchProbe }
}

// The same set of AGY identity files used by the subscription model picker.
// Only metadata is read. If there is no stable local credential, keep the
// one-shot ACP behavior (for example, when the login is held in a keychain).
async function loginStamp(home) {
  const names = ['antigravity-cli/antigravity-oauth-token', 'antigravity-cli/antigravity-oauth-token-unified',
    'jetski-standalone-oauth-token', 'jetski-standalone-oauth-token-unified', 'config/config.json']
  const files = await Promise.all(names.map(async name => {
    const path = join(home, '.gemini', name)
    const s = await lstat(path, { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!s) return null
    if (!s.isFile() || s.uid !== BigInt(process.getuid()) || (s.mode & 0o022n) || await realpath(path) !== path)
      return false
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
  }))
  return files.includes(false) || !files.slice(0, 4).some(Boolean) ? null : JSON.stringify(files)
}

export function createSearchProbe({home, hostId, connect, directory, idleMs = 30000}) {
  let lease, timer, closed = false, tail = Promise.resolve()
  const serial = run => {
    const current = tail.then(run)
    tail = current.catch(() => {})
    return current
  }
  async function release() {
    clearTimeout(timer)
    const old = lease
    lease = undefined
    if (!old) return
    try { await old.rpc?.close() }
    finally { await rm(old.dir, { recursive: true, force: true }) }
  }
  async function inspect(store) {
    if (closed) throw new Error('AGY search is closed')
    clearTimeout(timer)
    try {
      const stamp = await loginStamp(home)
      if (lease && (!stamp || lease.stamp !== stamp || lease.store !== store || lease.until <= Date.now())) await release()
      if (!lease) {
        const dir = await mkdtemp(join(await directory(), '.agy-search-'))
        lease = { dir, file: join(dir, 'account.log'), store, stamp, until: Date.now() + 120000 }
        lease.rpc = await connect(lease.file)
      }
      await lease.rpc.list()
      const account = accountInLog(await readOwnLog(lease.file))
      const next = await loginStamp(home)
      if (closed || !account || stamp !== next) throw new Error('AGY search identity changed')
      const scope = accountScope(account, hostId, store)
      if (lease.scope && lease.scope !== scope) throw new Error('AGY account changed during search')
      lease.scope = scope
      if (!stamp) await release()
      else {
        const ref = lease
        timer = setTimeout(() => { void serial(() => ref === lease && release()) }, idleMs)
        timer.unref()
      }
      return scope
    } catch (error) { await release(); throw error }
  }
  return {
    inspect: store => serial(() => inspect(store)),
    close() { closed = true; return serial(release) },
  }
}
