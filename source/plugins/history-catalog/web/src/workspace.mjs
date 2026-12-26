// Hub projects bind one directory. DSH 0.4 owns it in an environment.
// A missing, shared or expanded environment cannot authorize the old root.
function oneDirectory(environment) {
  const list = environment?.resources
  if (!Array.isArray(list) || list.length !== 1 || list[0]?.kind !== 'dir') return
  const path = list[0].path
  if (typeof path === 'string' && path.startsWith('/') && !path.includes('\0')) return path
}

export function storedDirectory(tables, id) {
  if (!tables?.workspaces || !Object.hasOwn(tables.workspaces, id)) return
  const row = tables.workspaces[id]
  if (!row || typeof row !== 'object') return
  if (!('defaultEnvironmentId' in row)) return row.path
  const key = row.defaultEnvironmentId
  if ('path' in row || typeof key !== 'string' || !key || !tables.environments ||
      !Object.hasOwn(tables.environments, key) ||
      Object.values(tables.workspaces).some(w => w !== row && w?.defaultEnvironmentId === key)) return
  return oneDirectory(tables.environments[key])
}

// Return only the fields used by authorizers. DSH entities have getters and
// registry-owned methods. Never overwrite, spread or retain those entities.
export function registeredWorkspace(registry, id) {
  const row = registry?.get(id)
  if (!row || typeof row !== 'object' || (row.id !== undefined && row.id !== id)) return
  if (!('defaultEnvironmentId' in row)) return row
  const key = row.defaultEnvironmentId
  if (row.id !== id || typeof key !== 'string' || !key) return
  const env = registry.environments?.get?.(key)
  if (env?.id !== key) return
  const path = oneDirectory(env)
  if (!path || ('path' in row && row.path !== path)) return
  return {id, path, title: row.title, sessionIds: row.sessionIds}
}
