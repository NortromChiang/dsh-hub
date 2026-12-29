import {agyWorkflow,stoppedPlanTranscript} from './stop-proof.mjs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { readAgyCopyTranscript } from './agy-copy-transcript.mjs'
import { createAgyRecovery } from './agy-recovery.mjs'
import { readAgyTranscript } from './agy-transcript.mjs'
import { startReadonlyRpc } from './readonly-rpc.mjs'

const runFile = promisify(execFile)
const cliId = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const uuid = new RegExp('^' + cliId + '$', 'iu')
const cliRow = new RegExp(
  `^\\s*(${cliId})[ \\t]+\\d+(?:\\.\\d+)?[ \\t]*[A-Z]+[ \\t]+\\S+[ \\t]+\\S+[ \\t]+(idle|active)(?:[ \\t]|$)`,
  'iu',
)
const summary = /^Saved conversations:\s+(\d+)(?:[ \t]|$)/u
const emptySummary = /^No saved conversations(?: found)?\.?$/u

export function parseAgyInventory(output) {
  return new Set(inventoryStatuses(output).keys())
}

function inventoryStatuses(output) {
  const ids = new Map()
  let count = null
  let inTable = false
  for (const line of output.split(/\r?\n/u)) {
    const text = line.trim()
    if (!text) {
      inTable = false
      continue
    }
    const declaredCount = summary.exec(text)
    if (declaredCount || emptySummary.test(text)) {
      if (count !== null) throw new Error('Unexpected AGY inventory summary')
      count = declaredCount ? Number(declaredCount[1]) : 0
      continue
    }
    if (/^ID\s+SIZE\s+MODIFIED\s+STATUS\s+TITLE$/u.test(text)) {
      if (count === null || inTable) throw new Error('Unexpected AGY inventory table')
      inTable = true
      continue
    }
    if (!inTable) continue
    const row = cliRow.exec(line)
    if (!row) throw new Error('Unrecognized AGY inventory row')
    const id = row[1].toLowerCase()
    if (ids.has(id)) throw new Error('Duplicate ID in AGY inventory')
    ids.set(id, row[2].toLowerCase())
  }
  if (count !== ids.size) throw new Error('Incomplete AGY inventory')
  return ids
}

function runtimeEnvironment(env) {
  const result = { HOME: homedir(), NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
  for (const key of ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
    if (typeof env[key] === 'string' && env[key].trim()) result[key] = env[key]
  }
  const configuredProxy = env.CODINGNS_ANTIGRAVITY_PROXY?.trim()
  if (configuredProxy === 'disabled') throw new Error('History route is disabled')
  if (configuredProxy && configuredProxy !== 'direct') {
    const proxy = URL.parse(configuredProxy)
    if (proxy?.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(proxy.hostname)
      || proxy.username || proxy.password
      || proxy.pathname !== '/' || proxy.search || proxy.hash) {
      throw new Error('AGY history proxy must be a loopback HTTP origin without credentials')
    }
    Object.assign(result, {
      HTTP_PROXY: proxy.origin, http_proxy: proxy.origin,
      HTTPS_PROXY: proxy.origin, https_proxy: proxy.origin,
      NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    })
  }
  return result
}

async function nativeStoreId(env) {
  const home = env.HOME || homedir()
  const uid = process.getuid?.() ?? userInfo().uid
  try {
    const root = await realpath(join(home, '.gemini', 'antigravity-cli'))
    const rootInfo = await stat(root)
    const store = await realpath(join(root, 'conversations'))
    const info = await stat(store)
    if (store !== join(root, 'conversations') || rootInfo.uid !== uid || info.uid !== uid || !info.isDirectory()) {
      throw new Error()
    }
    return 'agy-store-' + createHash('sha256')
      .update(JSON.stringify([uid, store]))
      .digest('hex')
  } catch {
    throw new Error('AGY conversation store is unavailable for the current OS user')
  }
}

function parseAcpPage(value) {
  if (!Array.isArray(value?.sessions)
    || (value.nextCursor !== undefined && value.nextCursor !== null && typeof value.nextCursor !== 'string')) {
    throw new Error('Unrecognized AGY ACP session list')
  }
  const records = value.sessions.map(row => {
    const sessionId = row?.sessionId
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 || /[\x00-\x1f\x7f]/u.test(sessionId)) {
      throw new Error('Invalid ID in AGY ACP session list')
    }
    const nativeId = uuid.test(sessionId) ? sessionId.toLowerCase() : sessionId
    return {
      nativeId,
      kind: 'cli',
      // AGY provides no record-level account scope. The title can also be a first-prompt preview.
      accountScope: null,
      cwd: typeof row.cwd === 'string' && isAbsolute(row.cwd) ? row.cwd : undefined,
      updatedAt: typeof row.updatedAt === 'string' && Number.isFinite(Date.parse(row.updatedAt)) ? row.updatedAt : undefined,
    }
  })
  return { records, nextCursor: value.nextCursor ?? null }
}

async function runInventory(command, args, options) {
  try {
    const { stdout } = await runFile(command, args, options)
    return stdout
  } catch {
    // Child argv, output, and inherited environment may contain private data.
    throw new Error('Official AGY CLI inventory failed')
  }
}

export function createAgySource({
  command, cwd, logFile, hostId, env = process.env, timeoutMs = 15_000,
  startRpc = startReadonlyRpc, runCli = runInventory, ownershipProofs = [], proofTempDir, cloneLogDirectory,
}) {
  const environment = runtimeEnvironment(env)
  const storeId = () => nativeStoreId(environment)
  const inventory = async () => inventoryStatuses(await runCli(command, ['conversations', 'list', '--limit', '0'], {
    cwd, env: environment, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024,
    encoding: 'utf8', windowsHide: true,
  }))
  const connect = async (method, targetLog) => {
    const args = ['acp', '--sandbox', '--disable-telemetry', '--log-file', targetLog ?? '/dev/null']
    const rpc = await startRpc({
      command, cwd, args, env: environment, timeoutMs,
      allowedMethods: ['initialize', method],
    })
    try {
      const hello = await rpc.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'dsh-history-catalog', version: '0.1.0' },
        clientCapabilities: {},
      })
      const sessionCapabilities = hello?.agentCapabilities?.sessionCapabilities
        ?? hello?.agentCapabilities?.session_capabilities
      const capability = sessionCapabilities?.[method.slice('session/'.length)]
      if (hello?.protocolVersion !== 1 || (capability !== true && (!capability || typeof capability !== 'object'))) {
        throw new Error('AGY ACP does not advertise a compatible ' + method)
      }
      return rpc
    } catch (error) {
      await rpc.close()
      throw error
    }
  }
  const withAcp = async (method, targetLog, operation) => {
    const rpc = await connect(method, targetLog)
    try { return await operation(rpc) } finally { await rpc.close() }
  }
  const inspect = (cursor, output = logFile) => withAcp('session/list', output, async rpc =>
    parseAcpPage(await rpc.request('session/list', cursor === null ? {} : { cursor })))
  const resume = entry => withAcp('session/resume', undefined, async rpc => {
    const result = await rpc.request('session/resume', { sessionId: entry.nativeId, cwd: entry.cwd, mcpServers: [] })
    if (result?.sessionId !== entry.nativeId) throw new Error('AGY did not confirm the requested native session')
    const selected = result.configOptions?.find(option => option.id === 'model')?.currentValue
    return typeof selected === 'string' && /^[a-z0-9_.-]{1,128}$/iu.test(selected) ? selected : undefined
  })
  const recovery = createAgyRecovery({
    home: environment.HOME, hostId, proofs: ownershipProofs, proofTempDir, cloneLogDirectory, inspect, inventory, resume,
  })
  const probe = recovery?.searchProbe(async output => {
    const rpc = await connect('session/list', output)
    return {
      list: async () => parseAcpPage(await rpc.request('session/list', {})),
      close: () => rpc.close(),
    }
  })
  async function verifySearchEntry(entry) {
    if (recovery || entry?.clonedFrom) {
      const proof = recovery && entry?.accountScope
        ? await recovery.proveEntry(entry, entry.accountScope, await storeId())
        : null
      const expected = entry?.clonedFrom
      const actual = proof?.clonedFrom
      if (!proof || proof.cwd !== entry.cwd
        || actual?.nativeId !== expected?.nativeId
        || actual?.origin !== expected?.origin
        || actual?.clonedAt !== expected?.clonedAt) {
        throw new Error('AGY history ownership proof is unavailable or changed')
      }
    }
  }
  const capabilities = {
    inventory: 'session/list',
    audit: 'agy conversations list --limit 0',
    account: recovery ? 'scoped-creation-proof' : 'unverified',
    history: 'local-transcript-if-available',
    attachments: 'unavailable',
  }
  return {
    async searchIdentity() {
      const store = await storeId()
      const accountScope = probe ? await probe.inspect(store) : null
      if (await storeId() !== store) throw new Error('AGY store changed')
      return { vendor: 'agy', hostId, storeId: store, accountScope, origin: 'cli' }
    },
    async close() { await probe?.close() },
    async identity() {
      const store = await storeId()
      const accountScope = recovery ? (await recovery.inspectAccount(null, store)).accountScope : null
      return { vendor: 'agy', hostId, storeId: store, accountScope, origin: 'cli' }
    },
    // An execution segment was created locally by the Host after its account
    // check. Recheck the official ACP listing and live CLI status before reuse.
    async confirmWorkflow(target,event,empty) {
      return target.nativeSessionId===event.nativeSessionId && target.cwd===event.executionRoot &&
        await this.checkSegment(target) && await agyWorkflow(environment.HOME,target,event,empty)
    },
    async confirmPlanExit(target,event,proof) {
      return event.nativeSessionId===target.nativeSessionId && event.executionRoot===target.cwd &&
        await stoppedPlanTranscript(environment.HOME,event,proof) && await this.checkSegment(target)
    },
    async checkSegment({ nativeSessionId, cwd, accountScope, storeId: expectedStore }) {
      if (!recovery || !uuid.test(nativeSessionId) || await storeId() !== expectedStore) return false
      let cursor = null
      const seen = new Set()
      do {
        if (seen.has(cursor)) return false
        seen.add(cursor)
        const page = await recovery.inspectAccount(cursor, expectedStore)
        if (!accountScope || accountScope !== page.accountScope) return false
        const row = page.records.find(record => record.nativeId === nativeSessionId)
        if (row) return isAbsolute(row.cwd ?? '') && await realpath(row.cwd) === cwd && (await inventory()).get(nativeSessionId) === 'idle'
        cursor = page.nextCursor
      } while (cursor)
      return false
    },
    capabilities,
    initialTasks: ['sessions'],
    async listPage(task, cursor) {
      if (task !== 'sessions') throw new Error('Unknown AGY inventory task')
      if (!recovery) return inspect(cursor)
      const store = await storeId()
      const { accountScope, records, nextCursor } = await recovery.inspectAccount(cursor, store)
      const proven = await Promise.all(records.map(async record => {
        const proof = await recovery.proveEntry(record, accountScope, store)
        return proof ? { ...record, ...proof } : record
      }))
      return { records: proven, nextCursor }
    },
    async audit(entries) {
      const cli = await inventory()
      const acp = new Set(entries.map(entry => entry.nativeId))
      const additionalRecords = [...cli.keys()]
        .filter(nativeId => !acp.has(nativeId))
        .map(nativeId => ({ nativeId, kind: 'cli', accountScope: null, restriction: 'absent-from-agy-acp' }))
      const cliOnly = additionalRecords.length
      const acpOnly = [...acp].filter(nativeId => !cli.has(nativeId)).length
      const matched = cliOnly === 0 && acpOnly === 0
      return {
        nativeCount: matched ? cli.size : null,
        cliCount: cli.size,
        acpCount: acp.size,
        unionCount: acp.size + cliOnly,
        cliOnly,
        acpOnly,
        matched,
        additionalRecords,
      }
    },
    verifySearchEntry,
    async readPage(entry, request) {
      const home = environment.HOME
      await verifySearchEntry(entry)
      return entry?.clonedFrom
        ? readAgyCopyTranscript(home, entry, request)
        : readAgyTranscript(home, entry, request)
    },
    async verifyContinuation(entry) {
      if (!recovery) return { mode: 'readonly', reason: 'agy-owner-unverified' }
      try { return await recovery.verifyContinuation(entry, await storeId()) }
      catch { return { mode: 'unavailable', reason: 'agy-verification-unavailable' } }
    },
  }
}
