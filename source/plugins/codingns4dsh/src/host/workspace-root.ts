/**
 * Resolve a workspace directory from DSH `workspaceRegistry`.
 *
 * PeerHost Git runs on the target Host without a terminal session, so it cannot
 * use the terminal-filled `workspaceRoots` cache. Lookup must work from the live
 * registry. DSH 0.4 resolves defaultEnvironmentId through environments; older
 * entities expose an id and a path getter. Follow views use
 * `workspaceId` / `key` and `cwd`.
 */

const WORKSPACE_ID_KEYS = ['id', 'workspaceId', 'key'] as const
const WORKSPACE_PATH_KEYS = ['path', 'rootPath', 'cwd', 'directory', 'root'] as const

export interface WorkspaceRootContext {
  get(name: string): unknown
}

interface WorkspaceRegistryLike {
  readonly get?: (id: string) => unknown
  readonly list?: () => unknown
}

export function resolveWorkspaceRoot(ctx: WorkspaceRootContext, workspaceId: string): string | null {
  const id = workspaceId.trim()
  if (id === '') return null
  const registry = readWorkspaceRegistry(ctx)
  if (registry === undefined) return null
  const row = callRegistryGet(registry, id) ?? findListedWorkspace(registry, id)
  const actual = workspaceEntryId(row)
  if (actual !== undefined && actual !== id) return null
  return readWorkspacePath(registry, row)
}

export function listWorkspaceRoots(ctx: WorkspaceRootContext): readonly string[] {
  const registry = readWorkspaceRegistry(ctx)
  if (registry === undefined || typeof registry.list !== 'function') return []
  try {
    const listed = registry.list()
    if (!Array.isArray(listed)) return []
    const roots: string[] = []
    for (const entry of listed) {
      const path = readWorkspacePath(registry, entry)
      if (path !== null) roots.push(path)
    }
    return roots
  } catch {
    return []
  }
}

function readWorkspaceRegistry(ctx: WorkspaceRootContext): WorkspaceRegistryLike | undefined {
  try {
    const value = ctx.get('workspaceRegistry')
    if (value === null || typeof value !== 'object') return undefined
    return value as WorkspaceRegistryLike
  } catch {
    return undefined
  }
}

function callRegistryGet(registry: WorkspaceRegistryLike, workspaceId: string): unknown {
  if (typeof registry.get !== 'function') return undefined
  try {
    return registry.get(workspaceId)
  } catch {
    return undefined
  }
}

function findListedWorkspace(registry: WorkspaceRegistryLike, workspaceId: string): unknown {
  if (typeof registry.list !== 'function') return undefined
  try {
    const listed = registry.list()
    if (!Array.isArray(listed)) return undefined
    return listed.find((candidate) => workspaceEntryId(candidate) === workspaceId)
  } catch {
    return undefined
  }
}

function workspaceEntryId(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  for (const key of WORKSPACE_ID_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

/** Re-read the directory on each check. Never fall back to a stale path for a
 * workspace which names an environment. Hub-owned operations bind one root. */
export function readWorkspacePath(registry: unknown, value: unknown): string | null {
  if (value === null || value === undefined || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if ('defaultEnvironmentId' in record) {
    try {
      const key = record.defaultEnvironmentId
      if (typeof key !== 'string' || key === '' || !workspaceEntryId(value)) return null
      const { environments } = registry as { environments?: { get(id: string): {
        id: string; resources: Array<{ kind: string; path: string }>
      } | undefined } }
      const environment = environments?.get(key)
      if (environment?.id !== key || !Array.isArray(environment.resources) || environment.resources.length !== 1) return null
      const [root] = environment.resources
      if (root?.kind !== 'dir' || typeof root.path !== 'string' || !root.path.startsWith('/') || root.path.includes('\0')) return null
      if ('path' in record && record.path !== root.path) return null
      return root.path
    } catch { return null }
  }
  for (const key of WORKSPACE_PATH_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}
