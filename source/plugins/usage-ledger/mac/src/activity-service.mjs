import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { activityView, cutover, updateProfile } from './activity.mjs'
import { readPrivateJson } from './store.mjs'

const execute = promisify(execFile)
const accountKey = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function safeRead(path) {
  try { return readPrivateJson(path) } catch { return null }
}

function publish(path, value) {
  const stage = `${path}.${randomUUID()}`
  try {
    writeFileSync(stage, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(stage, path)
  } finally {
    try { unlinkSync(stage) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

function trusted(path, isFile) {
  const info = statSync(path)
  return isAbsolute(path) && realpathSync(path) === path && info.uid === process.getuid()
    && !(info.mode & 0o022) && (isFile ? info.isFile() : info.isDirectory())
}

/** A single refresh per desktop Host, with disk caches private to the current Codex profile. */
export function activityService({ run, readLedger, refreshLedger, load, save, now = () => new Date(), warn = () => {} }) {
  let active
  let profileStale = false
  let provisionalStale = false
  let nextRefresh = -Infinity
  let flight
  let nextLedger = -Infinity
  let ledgerStale = false
  async function updateLedger(manual) {
    if (!refreshLedger || (!manual && +now() < nextLedger)) return
    try {
      await refreshLedger()
      ledgerStale = false
    } catch {
      ledgerStale = true
      warn('Fleet activity unavailable. Keeping the last verified ledger.')
    } finally {
      nextLedger = +now() + (ledgerStale ? 30_000 : 120_000)
    }
  }

  function read() {
    const view = activityView({ ledger: readLedger(), ...active, profileStale, provisionalStale }, now())
    view.coverage.ledgerStale = ledgerStale
    return view
  }

  function remember() {
    try { save(active) } catch { warn('Could not persist Codex activity.') }
  }

  async function sync() {
    let current
    try {
      current = await run('profile')
      if (!accountKey(current?.account)) throw new Error('Profile identity unavailable')
    } catch {
      active = undefined
      profileStale = true
      provisionalStale = true
      warn('Codex activity account could not be verified.')
      return
    }
    if (current.account !== active?.account) {
      const previous = load(current.account)
      active = { account: current.account, profile: previous?.profile, provisional: previous?.provisional }
      provisionalStale = !!active.provisional
    }
    profileStale = current.status === 'unavailable' || current.daily == null || current.lifetimeTokens == null
    active.profile = updateProfile(active.profile, current)
    if (now().toISOString().slice(0, 10) >= cutover) {
      try {
        const next = await run('provisional', '--account', active.account)
        if (next.account !== active.account || !Array.isArray(next.sources)) throw new Error('Wrong usage account')
        if (next.sources.some((source) => source.status !== 'unavailable') || !active.provisional) {
          const prior = new Map(active.provisional?.sources.map((source) => [source.host, source.observedAt]))
          // Keep a failed host's last checked time. The current batch can
          // already include responses that were counted on that host earlier.
          next.sources = next.sources.map((source) => source.status === 'unavailable'
            ? { ...source, observedAt: source.observedAt ?? prior.get(source.host) ?? null } : source)
          active.provisional = next
          provisionalStale = false
        } else {
          provisionalStale = true
        }
      } catch {
        provisionalStale = true
        warn('Codex task activity could not be refreshed.')
      }
    }
    remember()
  }

  return {
    read,
    refresh(manual = false) {
      if (flight) return flight
      if (!manual && +now() < nextRefresh) return read()
      flight = Promise.all([sync(), updateLedger(manual)]).then(read).finally(() => {
        nextRefresh = +now() + 25_000
        flight = undefined
      })
      return flight
    },
  }
}

export function macActivity(directory, warn) {
  if (process.platform !== 'darwin' || basename(directory) !== 'ledger') return null
  const repo = safeRead(join(dirname(directory), 'installation.json'))?.repo
  if (typeof repo !== 'string' || !isAbsolute(repo)) return null
  const script = join(repo, 'dsh-hub/scripts/dsh_f1/codex_activity.py')
  try { if (!trusted(repo, false) || !trusted(script, true)) return null } catch { return null }

  const collector = join(dirname(script), 'sync.py')
  const root = join(repo, '_tmp/dsh-runtime/f1')
  const bundledNode = join(repo, '_tmp/dsh-runtime/node/bin')
  const path = `${bundledNode}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
  const env = { HOME: homedir(), USER: userInfo().username, PATH: path,
    TMPDIR: join(root, 'tmp'), LANG: 'en_US.UTF-8', PYTHONDONTWRITEBYTECODE: '1' }
  const controller = new AbortController()
  const cachePath = (account) => join(directory, `codex-activity-${account}.json`)
  const service = activityService({
    async run(mode, ...args) {
      const { stdout } = await execute('/usr/bin/python3', ['-B', script, mode, ...args], {
        cwd: repo, env, signal: controller.signal, timeout: 35_000, maxBuffer: 4 * 1024 * 1024,
      })
      return JSON.parse(stdout)
    },
    async refreshLedger() {
      if (!trusted(collector, true)) throw new Error('Untrusted collector')
      // The quota action remains manual. sync.py publishes only a complete,
      // deduplicated fleet snapshot and shares the same interprocess lock.
      await execute('/usr/bin/python3', ['-B', collector], {
        cwd: repo, env, signal: controller.signal, timeout: 100_000, maxBuffer: 512 * 1024,
      })
    },
    readLedger: () => safeRead(join(root, 'activity-ledger.json')),
    load: (account) => {
      const data = safeRead(cachePath(account))
      if (data?.account === account && (!data.profile || data.profile.account === account)
          && (!data.provisional || data.provisional.account === account)) return data
      return null
    },
    save: (data) => { if (!controller.signal.aborted) publish(cachePath(data.account), data) },
    warn,
  })
  return { ...service, close: () => controller.abort() }
}
