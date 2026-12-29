import {codexWorkflow,desktopAbort} from './stop-proof.mjs'
import { commandExits } from './codex-commands.mjs'
import { candidateVersion, checkHistory } from './compatibility.mjs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { createZstdDecompress } from 'node:zlib'
import { startReadonlyRpc } from './readonly-rpc.mjs'
import { codexCounterReader } from './codex-counters.mjs'

export const CODEX_HISTORY_VERSION = '0.177.0-alpha.2.1'
const verifiedCodexProtocols = {
  darwin: { versions: [CODEX_HISTORY_VERSION, '0.177.1', '0.177.4', '0.178.0-alpha.5'], platformOs: 'macos' },
  linux: { versions: ['0.177.1', '0.178.0'], platformOs: 'linux' },
}

// Fast path for CLI builds already exercised on this OS.
export function verifiedCodexVersion(platform, banner) {
  return verifiedCodexProtocols[platform]?.versions?.find(candidate => banner === `codex-cli ${candidate}`)
}

const runFile = promisify(execFile)
const nativeIds = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const sourceKinds = [
  'cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview',
  'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown',
]
const allowedMethods = [
  'initialize', 'initialized', 'account/read', 'thread/list', 'thread/turns/list', 'thread/items/list', 'config/read',
]
const initialTasks = Object.freeze(['active', 'archived'])
const attachmentLimitation = '附件只显示历史条目中保存的信息。'

function opaqueId(...value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function workspacePath(path) {
  return text(path) && isAbsolute(path) ? normalize(path).replace(/\/$/, '') || '/' : undefined
}

function timestamp(seconds) {
  if (!Number.isSafeInteger(seconds)) return undefined
  const date = new Date(seconds * 1_000)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

function parsePage(response) {
  if (!Array.isArray(response?.data) || (response.nextCursor != null && !text(response.nextCursor))) {
    throw new Error('Codex returned an invalid history page')
  }
  return { data: response.data, nextCursor: response.nextCursor ?? null }
}

function parseTask(task) {
  const [lane, parent, ...rest] = task.split(':')
  if (rest.length || !initialTasks.includes(lane) || (parent !== undefined && !nativeIds.test(parent))) {
    throw new Error('Invalid Codex history scan task')
  }
  return { archived: lane === 'archived', parent }
}

function sourceKind(value) {
  if (typeof value === 'string' && sourceKinds.includes(value)) return value
  if (value?.subAgent !== undefined) return 'subAgent'
  if (value?.custom !== undefined) return 'custom'
  return 'unknown'
}

function contained(root, candidate) {
  const child = relative(root, candidate)
  return child && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
}

async function readHeader(file, compressed) {
  const limit = 4 * 1024 * 1024
  const input = file.createReadStream({ autoClose: false, highWaterMark: 16 * 1024, end: limit + 64 * 1024 })
  const decompressed = compressed ? createZstdDecompress({ chunkSize: 16 * 1024 }) : null
  if (decompressed) {
    input.on('error', error => decompressed.destroy(error))
    input.pipe(decompressed)
  }
  try {
    const parts = []
    let size = 0
    for await (const chunk of decompressed ?? input) {
      const newline = chunk.indexOf(0x0a)
      size += newline === -1 ? chunk.length : newline
      if (size > limit) return null
      if (newline !== -1) {
        parts.push(chunk.subarray(0, newline))
        return JSON.parse(Buffer.concat(parts).toString('utf8'))
      }
      parts.push(chunk)
    }
    return null
  } finally {
    input.destroy()
    decompressed?.destroy()
  }
}

export async function readCodexThreadCreator(codexHome, uid, row, evidence = false) {
  const path = text(row.path)
  const name = path && basename(path)
  if (!path || !isAbsolute(path) || !name.startsWith('rollout-') || !name.includes(row.id) || !/\.jsonl(?:\.zst)?$/.test(name)) {
    return null
  }
  const roots = [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]
  if (!roots.some(root => contained(root, path))) return null
  let file
  try {
    let candidate = path
    let canonical
    try {
      canonical = await realpath(candidate)
    } catch (error) {
      // The official index can reference the original path after the rollout was compressed.
      if (error?.code !== 'ENOENT' || !candidate.endsWith('.jsonl')) return null
      candidate += '.zst'
      canonical = await realpath(candidate)
    }
    if (!roots.some(root => contained(root, canonical)) || basename(canonical) !== basename(candidate)) return null
    file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.uid !== uid) return null
    const header = await readHeader(file, canonical.endsWith('.zst'))
    if (header?.type !== 'session_meta' || header.payload?.id !== row.id) return null
    const { account_scoped: scoped, creator_user_id: userId, creator_account_id: workspaceId } = header.payload
    return { scoped, userId: text(userId), workspaceId: text(workspaceId),
      ...(evidence?.desktop && canonical.endsWith('.jsonl') && header.payload.cwd===row.cwd &&
          scoped===true && text(userId) && text(workspaceId) && evidence.current?.userId===userId &&
          evidence.current.workspaceId===workspaceId
        ? { desktopAbort:await desktopAbort(canonical,info,row.id,evidence.turnId,evidence.desktop) } : {}),
      ...(evidence?.workflow && canonical.endsWith('.jsonl') && header.payload.cwd===row.cwd &&
          scoped===true && text(userId) && text(workspaceId) && evidence.current?.userId===userId &&
          evidence.current.workspaceId===workspaceId
        ? { workflow:await codexWorkflow(canonical,info,evidence.workflow) } : {}),
      ...(evidence?.commands && canonical.endsWith('.jsonl') && header.payload.cwd===row.cwd &&
          scoped===true && text(userId) && text(workspaceId) && evidence.current?.userId===userId &&
          evidence.current.workspaceId===workspaceId
        ? { lastExit: await commandExits(canonical,info,{threadId:row.id,cwd:row.cwd,turnId:evidence.turnId,
          ids:evidence.commands,reported:evidence.reported}) } : {}),
      ...(evidence===true && canonical.endsWith('.jsonl') ? { counters: codexCounterReader(canonical, info) } : {}) }
  } catch {
    return null
  } finally {
    await file?.close()
  }
}

/** Driver over the verified local protocol. No preview, raw path, or creator data goes into the catalog. */
// Only the existing, endpoint-free Responses profile is eligible. A matching
// display name or provider ID alone cannot prove that the route is unchanged.
export function verifiedLongStream(config) {
  const item = config?.model_providers?.['openai-long-stream']
  const keys = ['name', 'wire_api', 'requires_openai_auth', 'supports_websockets',
    'supports_standalone_web_search', 'stream_idle_timeout_ms']
  return item?.wire_api === 'responses' && item.requires_openai_auth === true
    && item.stream_idle_timeout_ms === 900000 && item.supports_websockets === true
    && Object.entries(item).every(([key, value]) => value == null || keys.includes(key))
}

export function createCodexSource({ rpc, hostId, storeId, readThreadCreator, pageSize = 100, version = CODEX_HISTORY_VERSION, allowLongStream = false }) {
  if (!text(hostId) || !text(storeId) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error('Invalid Codex history source configuration')
  }
  let expectedScope

  async function account() {
    const result = await rpc.request('account/read', { refreshToken: false })
    const userId = text(result?.userId)
    const workspaceId = text(result?.workspaceRouting?.chatgptAccountId)
    const accountScope = result?.account?.type === 'chatgpt' && result.requiresOpenaiAuth === true && userId && workspaceId
      ? opaqueId('codex:chatgpt', userId, workspaceId) : null
    if (expectedScope === undefined && accountScope) expectedScope = accountScope
    if (expectedScope !== undefined && accountScope !== expectedScope) {
      throw new Error('Codex account changed during history access')
    }
    return { accountScope, userId, workspaceId }
  }

  async function requireAccount() {
    const current = await account()
    if (!current.accountScope) throw new Error('Codex account identity unavailable')
    return current
  }

  async function classify(row, current) {
    const creator = await readThreadCreator(row)
    if (!creator) return { accountScope: null, restriction: 'codex-creator-metadata-unavailable' }
    if ((creator.userId && creator.userId !== current.userId) || (creator.workspaceId && creator.workspaceId !== current.workspaceId)) {
      return { accountScope: null, restriction: 'codex-different-account' }
    }
    // currentAccountOnly includes legacy, unowned threads. Confirm both creator IDs before using a direct read.
    if (creator.scoped !== true || !creator.userId || !creator.workspaceId) return { accountScope: null }
    return { accountScope: current.accountScope }
  }

  async function query(task, cursor, includedThreadIds) {
    const params = {
      currentAccountOnly: true,
      useStateDbOnly: true,
      modelProviders: [],
      sourceKinds,
      archived: task.archived,
      limit: includedThreadIds ? 1 : pageSize,
      ...(task.parent ? { attachedToThreadId: task.parent } : {}),
      ...(cursor != null ? { cursor } : {}),
      ...(includedThreadIds ? { includedThreadIds } : {}),
    }
    const page = parsePage(await rpc.request('thread/list', params))
    for (const row of page.data) {
      if (!nativeIds.test(text(row?.id) ?? '') || row.ephemeral === true
        || (task.parent && row.attachedToThreadId !== task.parent)
        || (includedThreadIds && row.id !== includedThreadIds[0])) {
        throw new Error('Codex returned an out-of-scope metadata row')
      }
    }
    return page
  }

  async function verifyThread(entry, current) {
    if (!nativeIds.test(text(entry?.nativeId) ?? '') || entry.accountScope !== current.accountScope || entry.restriction) {
      throw new Error('Codex thread account scope unavailable')
    }
    const parent = entry.attachedToThreadId ?? (entry.kind === 'attached' ? entry.parentId : undefined)
    const { data: candidates } = await query({ archived: entry.archived === true, parent }, null, [entry.nativeId])
    const expectedCwd = workspacePath(entry.cwd)
    if (candidates.length !== 1 || !expectedCwd || workspacePath(candidates[0].cwd) !== expectedCwd
      || (await classify(candidates[0], current)).accountScope !== current.accountScope) {
      throw new Error('Codex thread cannot be reverified for this account')
    }
    await requireAccount()
    return candidates[0]
  }

  return {
    capabilities: Object.freeze({
      version,
      accountFilter: true,
      indexedMetadataOnly: true,
      accountProof: 'rollout-creator-ids',
      archived: true,
      attached: true,
      sourceKinds: [...sourceKinds],
      turns: true,
      items: true,
      attachments: false,
    }),
    initialTasks,
    async identity() {
      const { accountScope } = await account()
      return { vendor: 'codex', hostId, storeId, accountScope, origin: 'codex-local' }
    },
    async counterReader(entry) {
      const current = await requireAccount()
      const row = await verifyThread(entry, current)
      const owner = await readThreadCreator(row, true)
      if (!owner?.scoped || owner.userId !== current.userId || owner.workspaceId !== current.workspaceId) return null
      return owner.counters
    },
    async listPage(taskName, cursor) {
      const task = parseTask(taskName)
      const current = await requireAccount()
      const { data, nextCursor } = await query(task, cursor)
      const tasks = new Set()
      const records = await Promise.all(data.map(async row => {
        const ownership = await classify(row, current)
        const record = { nativeId: row.id, archived: task.archived, ...ownership }
        // A legacy row without current ownership evidence may be inventoried without its private metadata.
        if (!ownership.restriction) {
          for (const lane of initialTasks) tasks.add(`${lane}:${row.id}`)
        }
        if (!ownership.accountScope) return record
        const attachedToThreadId = text(row.attachedToThreadId)
        return {
          ...record,
          title: text(row.name),
          ...(text(row.gitInfo?.branch) ? {branch:row.gitInfo.branch} : {}),
          cwd: workspacePath(row.cwd),
          parentId: attachedToThreadId ?? text(row.parentThreadId),
          attachedToThreadId,
          kind: attachedToThreadId ? 'attached' : sourceKind(row.source),
          createdAt: timestamp(row.createdAt),
          updatedAt: timestamp(row.updatedAt),
        }
      }))
      await requireAccount()
      return { records, nextCursor, tasks: [...tasks] }
    },
    async verifyContinuation(entry) {
      if (entry?.archived) return { mode: 'readonly', reason: 'codex-archived' }
      if (entry?.kind === 'subAgent' || entry?.parentId && entry.kind !== 'attached') {
        return { mode: 'readonly', reason: 'codex-agent-child' }
      }
      try {
        const current = await requireAccount()
        const thread = await verifyThread(entry, current)
        if (thread.modelProvider !== 'openai') {
          const permitted = allowLongStream && thread.modelProvider === 'openai-long-stream'
            && verifiedLongStream((await rpc.request('config/read', { cwd: entry.cwd, includeLayers: false }))?.config)
          if (!permitted) return { mode: 'readonly', reason: 'codex-provider-mismatch' }
        }
        if (!['idle', 'notLoaded'].includes(thread.status?.type) || thread.canAcceptDirectInput === false) {
          return { mode: 'readonly', reason: 'codex-thread-busy' }
        }
        const { data } = parsePage(await rpc.request('thread/turns/list', {
          threadId: entry.nativeId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
        }))
        await requireAccount()
        if (data.length > 1 || data.some(turn => !['completed', 'interrupted', 'failed'].includes(turn.status))) {
          return { mode: 'readonly', reason: 'codex-thread-busy' }
        }
        if (entry.confirmTurn !== undefined) {
          const [turn] = data
          if (!text(entry.confirmTurn) || turn?.id !== entry.confirmTurn) {
            return { mode: 'readonly', reason: 'codex-unconfirmed-turn' }
          }
          let desktopAbort, lastExit, workflow
          if (entry.confirmWorkflow!==undefined) {
            if (turn.status!=='completed') return {mode:'readonly',reason:'codex-unconfirmed-turn'}
            const owner=await readThreadCreator(thread,{current,workflow:entry.confirmWorkflow})
            if (owner?.workflow!==true || (await requireAccount()).accountScope!==current.accountScope)
              return {mode:'readonly',reason:'codex-unconfirmed-turn'}
            workflow=true
          }
          if(entry.confirmDesktop!==undefined){
            if(turn.status!=='interrupted'||!text(entry.confirmDesktop))return {mode:'readonly',reason:'codex-unconfirmed-turn'}
            const owner=await readThreadCreator(thread,{current,turnId:turn.id,desktop:entry.confirmDesktop})
            await requireAccount()
            if(owner?.desktopAbort!==entry.confirmDesktop)return {mode:'readonly',reason:'codex-unconfirmed-turn'}
            desktopAbort=owner.desktopAbort
          }
          if (entry.confirmCommands!==undefined) {
            if (turn.status!=='interrupted') return {mode:'readonly',reason:'codex-unconfirmed-turn'}
            const owner=await readThreadCreator(thread,{current,turnId:turn.id,commands:entry.confirmCommands,
              reported:entry.reportedExits})
            await requireAccount()
            if (owner?.scoped!==true || owner.userId!==current.userId || owner.workspaceId!==current.workspaceId ||
                !owner.lastExit) return {mode:'readonly',reason:'codex-unconfirmed-turn'}
            lastExit=owner.lastExit
          }
          return { mode: 'continue', confirmed: {
            ...(workflow ? {workflow} : {}),
            ...(desktopAbort ? {desktopAbort} : {}), ...(lastExit ? {lastExit} : {}), id: turn.id, status: turn.status, completedAt: timestamp(turn.completedAt),
          } }
        }
        return { mode: 'continue', model: text(thread.model) }
      } catch {
        return { mode: 'unavailable', reason: 'codex-identity-unverified' }
      }
    },
    async readPage(entry, { kind, turnId, cursor, limit = 25 } = {}) {
      const current = await requireAccount()
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (kind !== 'turns' && kind !== 'items')) {
        throw new Error('Invalid Codex transcript request')
      }
      if ((cursor != null && !text(cursor)) || (turnId !== undefined && (kind !== 'items' || !text(turnId)))) {
        throw new Error('Invalid Codex transcript pagination')
      }
      // Direct IDs are not scoped by the server. Check the current login before and after each body page.
      const thread = await verifyThread(entry, current)
      const params = { threadId: entry.nativeId, limit, sortDirection: 'asc' }
      if (cursor != null) params.cursor = cursor
      if (kind === 'turns') params.itemsView = 'notLoaded'
      if (turnId !== undefined) params.turnId = turnId
      let response
      try {
        response = await rpc.request(`thread/${kind}/list`, params)
      } catch (error) {
        if (error?.code !== -32601) throw error
        await requireAccount()
        const limitation = kind === 'items' ? '此会话的原生存档未提供条目分页，仅可查轮次。'
          : '此会话的原生存档未提供轮次分页。'
        return { items: [], nextCursor: null, limitation }
      }
      await requireAccount()
      const { data, nextCursor } = parsePage(response)
      const items = kind === 'turns' ? data.map(({ id, itemsView, status, startedAt, completedAt, durationMs }) => ({
        id, items: [], itemsView, status, startedAt, completedAt, durationMs,
      })) : data
      // A successful empty item page is valid, even when turn metadata exists.
      // Keep unsupported pagination distinct from a page with no attachments.
      return { items, nextCursor, ...(kind === 'items' && items.length ? { limitation: attachmentLimitation } : {}),
        ...(text(thread.gitInfo?.branch) ? {branch:thread.gitInfo.branch} : {}) }
    },
    close: () => rpc.close(),
  }
}

function launchEnvironment(environment, codexHome) {
  const env = { HOME: homedir(), CODEX_HOME: codexHome }
  for (const key of ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
    if (text(environment[key])) env[key] = environment[key]
  }
  const proxy = text(environment.CODINGNS_CODEX_PROXY)
  if (proxy === 'disabled') throw new Error('History route is disabled')
  if (proxy && proxy !== 'direct') {
    const url = URL.parse(proxy)
    if (!url || url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Invalid Codex history proxy')
    }
    env.HTTP_PROXY = env.HTTPS_PROXY = url.origin
    env.http_proxy = env.https_proxy = url.origin
    env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1'
  }
  return env
}

/** Open a provider child only when the configured CLI and local data store match the verified baseline. */
export async function openCodexSource({ command, codexHome, hostId, cwd, pageSize, env = process.env }) {
  if (!isAbsolute(command ?? '') || !isAbsolute(codexHome ?? '') || !isAbsolute(cwd ?? '') || !text(hostId)) {
    throw new Error('Codex history source requires absolute paths and a host ID')
  }
  const protocol = verifiedCodexProtocols[process.platform]
  if (!protocol) throw new Error('Codex history protocol has not been verified on this platform')
  const home = await realpath(codexHome).catch(() => null)
  const owner = home && await stat(home).catch(() => null)
  const uid = process.getuid?.()
  if (!owner?.isDirectory() || uid === undefined || owner.uid !== uid) {
    throw new Error('Codex history store is unavailable to the current OS user')
  }
  const childEnv = launchEnvironment(env, home)
  let version
  try {
    const { stdout } = await runFile(command, ['--version'], { cwd, env: childEnv, timeout: 10_000, maxBuffer: 8_192 })
    version = stdout.trim()
  } catch {
    throw new Error('Codex CLI version unavailable')
  }
  const pinned = verifiedCodexVersion(process.platform, version)
  const detected = pinned ?? candidateVersion(process.platform, version)
  if (!detected) {
    throw new Error('Codex history protocol has not been verified for this CLI version')
  }
  const rpc = startReadonlyRpc({
    command, cwd, env: childEnv, allowedMethods,
    args: ['app-server', '-c', 'model_provider="openai"', '-c', 'analytics.enabled=false'],
  })
  try {
    const setup = await rpc.request('initialize', {
      clientInfo: { name: 'dsh_history_catalog', version: '0.1.0' },
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    })
    if (setup?.codexHome !== home || setup.platformOs !== protocol.platformOs) {
      throw new Error('Codex app-server reported an unexpected history store')
    }
    rpc.notify('initialized')
    const source = createCodexSource({
      rpc, hostId, pageSize, version: detected,
      allowLongStream: env.DSH_CODEX_LONG_STREAM === '1',
      storeId: opaqueId('codex:local-store', uid, home),
      readThreadCreator: (row, evidence) => readCodexThreadCreator(home, uid, row, evidence),
    })
    if (!pinned) await checkHistory(source, { requireRecord: true })
    return source
  } catch (error) {
    await rpc.close()
    throw error
  }
}
