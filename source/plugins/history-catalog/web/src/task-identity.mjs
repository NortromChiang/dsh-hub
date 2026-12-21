// Resolve navigation hints only. A match never grants import, continuation,
// or provider access. The private native IDs stay inside the owning Host.
export function projectTaskLookup(project, { workspace, provider, importer, crossProvider, worktreePath }) {
  if (workspace?.id !== project.workspaceId || workspace?.path !== project.roots[0]
      || !Array.isArray(workspace?.sessionIds)) return () => undefined
  const owners = new Set(workspace.sessionIds)
  // Navigation hints are synchronous and never authorize continuation.
  // Suppress pending and archived bindings instead of falling back to main.
  const roots = new Map()
  for (const id of owners) {
    const tree=worktreePath?.(id)
    if (tree===undefined) roots.set(id,workspace.path)
    else if (typeof tree==='string' && tree && tree!==workspace.path) roots.set(id,tree)
  }
  const linked = new Map()
  const imported = new Map()

  function add(sessionId, source, role = 'main', requireProof = true) {
    const {adapterId, nativeSessionId, accountScope, storeId} = source
    const cwd=roots.get(sessionId)
    if (!cwd || !['main','side'].includes(role)
        || !['codex','antigravity'].includes(adapterId) || !nativeSessionId
        || (requireProof && (!accountScope || !storeId))
        || (source.cwd && source.cwd !== cwd) || (source.executionRoot && source.executionRoot!==cwd)
        || (source.sessionId && source.sessionId !== sessionId)
        || (source.projectId && source.projectId !== project.projectId)
        || source.hostId !== project.hostId || source.workspaceId !== workspace.id) return
    const key = adapterId+'|'+nativeSessionId
    if (!linked.has(key)) linked.set(key, [])
    linked.get(key).push({sessionId, role, accountScope, storeId, cwd})
  }

  for (const id of owners) {
    try {
      const scope = importer?.sideScope(id)
      if (roots.get(id)===workspace.path && scope?.projectId === project.projectId) imported.set(scope.entryKey, id)
      const route = crossProvider?.route?.(id)
      if (route) {
        if (route.cwd !== roots.get(id) || route.hostId !== project.hostId || route.workspaceId !== workspace.id) continue
        add(id, route)
        if (route.origin && !importer?.protectsSession(id)) add(id, route.origin, 'main', false)
      } else if (!importer?.protectsSession(id)) {
        // Plain launches have no import row. The authenticated workspace and
        // current adapter registry are the authoritative binding in this case.
        const config = provider?.inspect(id)
        if (config?.providerSessionId) add(id, {
          hostId: project.hostId, workspaceId: workspace.id, ...config, nativeSessionId: config.providerSessionId,
        }, 'main', false)
      }
    } catch { /* An unavailable adapter leaves the original listing intact. */ }
  }
  // A native side thread may outlive an interrupted or quarantined request.
  // Its binding still identifies the owner independently of usage accounting.
  for (const receipt of crossProvider?.identityReceipts?.() ?? crossProvider?.receipts?.() ?? []) {
    if (receipt.role === 'main' || receipt.role === 'side') add(receipt.taskId, receipt, receipt.role)
  }

  return (identity, entry) => {
    const adapterId = identity.vendor === 'codex' && identity.origin === 'codex-local' ? 'codex'
      : identity.vendor === 'agy' && identity.origin === 'cli' ? 'antigravity' : null
    if (!adapterId || identity.hostId !== project.hostId || !identity.accountScope
        || entry.accountScope !== identity.accountScope || !entry.cwd) return
    const session = imported.get(entry.entryKey)
    if (session && entry.cwd===workspace.path) return { taskRole: 'main', ownerSessionId: session }
    const pinned = project.crossProvider?.[adapterId]?.accountScope
    if (pinned && pinned !== identity.accountScope) return
    let result
    for (const link of linked.get(adapterId+'|'+entry.nativeId) ?? []) {
      if (link.cwd!==entry.cwd || (link.accountScope && link.accountScope !== identity.accountScope)
          || (link.storeId && link.storeId !== identity.storeId)) continue
      if (result && (result.ownerSessionId !== link.sessionId || result.taskRole !== link.role)) return
      result = { taskRole: link.role, ownerSessionId: link.sessionId }
    }
    return result
  }
}
