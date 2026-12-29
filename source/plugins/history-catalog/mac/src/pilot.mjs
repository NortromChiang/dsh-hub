import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { createAgySource } from './agy.mjs'
import { createCatalog, unavailableSource } from './catalog.mjs'
import { openCodexSource } from './codex.mjs'

const alias = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,119}$/i.test(value)
const workspaceId = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)

async function readConfig(configPath, sizeLimit = 16_384) {
  if (typeof configPath !== 'string' || !isAbsolute(configPath)) throw new Error('History configuration unavailable')
  const directory = await lstat(dirname(configPath))
  const uid = process.getuid()
  if (directory.uid !== uid || !directory.isDirectory() || (directory.mode & 0o077)) {
    throw new Error('History configuration directory must be private to its OS owner')
  }
  const file = await open(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077) || info.size > sizeLimit) {
      throw new Error('History configuration file must be private to its OS owner')
    }
    return JSON.parse(await file.readFile('utf8'))
  } finally { await file.close() }
}

function lazyCodex(options, hint) {
  let start
  let adapter
  async function connected() {
    start ??= openCodexSource(options).then(value => { adapter = value; return value })
    try { return await start } catch (error) {
      start = undefined
      throw error
    }
  }
  return {
    hint, initialTasks: ['active', 'archived'],
    get capabilities() {
      return adapter?.capabilities ?? {
        modelInference: false, archived: true, attached: true, turns: true, items: true, attachments: false,
      }
    },
    async identity() {
      const native = await connected()
      try { return await native.identity() } catch (error) {
        if (adapter === native) {
          start = undefined
          adapter = undefined
          await native.close()
        }
        throw error
      }
    },
    async listPage(...input) { return (await connected()).listPage(...input) },
    async readPage(...input) { return (await connected()).readPage(...input) },
    async counterReader(...input) { return (await connected()).counterReader(...input) },
    async verifyContinuation(...input) { return (await connected()).verifyContinuation(...input) },
    async close() { await start?.then(native => native.close(), () => undefined) },
  }
}

/** Desktop pilot configuration stays on the owning machine and is never accepted over HTTP. */
export async function createConfiguredCatalog(configPath, taskLookup) {
  // Bound the private document size instead of imposing a project count.
  const config = await readConfig(configPath, 1_048_576)
  const { hostId, version, projects, sources, enableImport } = config
  if (version !== 1 || !alias(hostId) || !Array.isArray(projects)
      || !Array.isArray(sources) || sources.length > 3
      || new Set(sources.map(source => source.kind)).size !== sources.length) throw new Error('Invalid history pilot configuration')

  const allowed = []
  for (const project of projects) {
    if (!alias(project.projectId) || !workspaceId(project.workspaceId)
        || !Array.isArray(project.roots) || project.roots.length !== 1 || !isAbsolute(project.roots[0])
        || (project.aliases !== undefined && (!Array.isArray(project.aliases)
          || project.aliases.length > 32 || project.aliases.some(path => !isAbsolute(path))))) {
      throw new Error('Invalid history pilot project')
    }
    // A temporarily missing sibling must not disable other projects. Keep the
    // original boundary reserved, so its history cannot move to a parent.
    const root = project.roots[0]
    const canonical = await realpath(root).catch(() => null)
    if (!canonical || canonical !== root || !(await lstat(root).catch(() => null))?.isDirectory()) {
      allowed.push({ ...project, hostId, disabled: true })
      continue
    }
    allowed.push({ ...project, hostId, roots: [root] })
  }
  if (new Set(allowed.map(project => project.workspaceId)).size !== allowed.length) throw new Error('Duplicate history workspace')

  const nativeSources = []
  for (const source of sources) {
    const { id, kind, command, cwd, pageSize, codexHome, proxy, ownershipProofs } = source
    if (!alias(id)) throw new Error('Invalid history source alias')
    if (kind === 'agy-app-other') {
      nativeSources.push({ id, adapter: unavailableSource({
        vendor: 'agy', hostId, storeId: 'app-other', origin: 'app-other', reason: 'official-readonly-inventory-unavailable',
      }) })
      continue
    }
    if (!['codex', 'agy'].includes(kind) || typeof command !== 'string' || !isAbsolute(command)
        || typeof cwd !== 'string' || !isAbsolute(cwd)
        || (kind === 'codex' && (typeof codexHome !== 'string' || !isAbsolute(codexHome)))) {
      throw new Error('Invalid history source configuration')
    }
    const env = { ...process.env }
    const proxyKey = kind === 'codex' ? 'CODINGNS_CODEX_PROXY' : 'CODINGNS_ANTIGRAVITY_PROXY'
    const route = env[proxyKey]?.trim()
    if (proxy !== undefined) {
      const url = URL.parse(proxy)
      if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
          || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('Invalid local history proxy')
      }
      if (route && URL.parse(route)?.origin !== url.origin) throw new Error('Conflicting history proxy route')
      env[proxyKey] = url.origin
    } else {
      if (route && route !== 'direct') throw new Error('Conflicting direct history route')
      delete env[proxyKey]
    }
    const hint = { vendor: kind, hostId, origin: kind === 'codex' ? 'codex-local' : 'cli' }
    const adapter = kind === 'codex'
      ? lazyCodex({ hostId, command, cwd, pageSize, codexHome, env }, hint)
      : createAgySource({ hostId, command, cwd, env,
        ...(enableImport === true && ownershipProofs ? {
          ownershipProofs, proofTempDir: dirname(configPath), cloneLogDirectory: dirname(dirname(configPath)),
        } : {}),
      })
    if (kind === 'agy') adapter.hint = hint
    // A desktop with only remote projects must never inventory the local account.
    if (allowed.length) nativeSources.push({ id, adapter })
  }
  const folder = dirname(configPath)
  let usageEvidence = []
  if (enableImport === true && config.useHistoricalUsageEvidence === true) {
    const evidence = await readConfig(join(folder, 'usage-evidence.json'))
    if (evidence.version !== 1 || !Array.isArray(evidence.events)) throw new Error('History usage receipt unavailable')
    usageEvidence = evidence.events
  }
  const catalog = createCatalog({ statePath: join(folder, 'catalog.sqlite'), sources: nativeSources, projects: allowed, taskLookup })
  return {
    catalog,
    sources: nativeSources,
    projects: allowed,
    ...(enableImport === true ? { importStatePath: join(folder, 'imports.sqlite'), usageEvidence } : {}),
    async close() {
      try { await Promise.all(nativeSources.map(({ adapter }) => adapter.close?.())) }
      finally { catalog.close() }
    },
  }
}
