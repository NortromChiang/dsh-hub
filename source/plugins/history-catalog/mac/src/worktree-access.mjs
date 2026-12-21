import { isAbsolute } from 'node:path'

const pause = () => { throw Error('任务的工作树不可用或已变化，请先恢复工作树。') }

// The workspace and durable header always name the original checkout. Never
// endorse a caller's directory just because it is under that checkout.
export async function executionRoot(get, id, original) {
  const service=get('historyImport')
  if (!service?.hasWorktree?.(id)) return original
  if (typeof original!=='string' || !isAbsolute(original)) pause()
  const root=await service.executionRoot(id,original)
  if (typeof root!=='string' || !isAbsolute(root) || root===original || !service.hasWorktree(id)) pause()
  return root
}

export function installWorktreeAccess(ctx) {
  const get=key=>ctx.get(key)
  const managed=id=>get('historyImport')?.hasWorktree?.(id)
  const owner=session=>session.header?.origin==='side' && session.header?.parentSession
    ? session.header.parentSession : session.id
  async function taskRoot(session) {
    const id=owner(session)
    const header=id===session.id?session.header:get('sessions')?.get(id)?.header ?? (await get('sessionPersistence')?.stat(id))?.header
    if (!header || (header.id && header.id!==id)) pause()
    const root=await executionRoot(get,id,header.cwd)
    if (root===header.cwd || (id!==session.id && session.header.cwd!==root)) pause()
    return root
  }
  const projected=(session,root)=>{
    const directory=get('workingDirectory')
    if (!directory || directory.get(session)!==root || directory.host?.(session)) pause()
  }
  const current=async session=>{
    const root=await taskRoot(session)
    projected(session,root)
    return root
  }
  ctx.on('working-directory/access', async ({agent,path,signal},next)=>{
    const session=agent.session
    if (!managed(owner(session))) return next()
    // Native ensure() normally restores a missing checkout to header.cwd.
    // A bound checkout must never delegate that recovery, even for a brief
    // interval during archive or replacement.
    signal?.throwIfAborted()
    if (path===null) {
      const root=await current(session)
      signal?.throwIfAborted()
      return root
    }
    const root=await taskRoot(session)
    if (path!==root) pause()
    const committed=await next()
    if (committed!==root || await current(session)!==root) pause()
    return root
  },{global:true,prepend:true})

  ctx.on('agent/pre-step', async ({agent},next)=>{
    if (!managed(owner(agent.session))) return next()
    try { await current(agent.session) }
    catch { return {kind:'reject'} }
    return next()
  },{global:true,prepend:true})

  // DSH resolves cold file-panel scopes from an optional projection cache
  // whose fallback is the original header. Resolve bound scopes afresh using
  // the same authenticated session ID, without activating a cold agent.
  ctx.inject?.(['typert','workspaceFiles'],scope=>{
    scope.typert.lookups.configure('workspaceFileScope',async id=>{
      const ordinary=await scope.workspaceFiles.scopeOf(id)
      if (!ordinary || !managed(id)) return ordinary
      if (ordinary.sessionId!==id) pause()
      const live=get('sessions')?.get(id)
      const header=live?.header ?? (await get('sessionPersistence')?.stat(id))?.header
      if (!header || header.id!==id) pause()
      const root=live ? await current(live) : await executionRoot(get,id,header.cwd)
      if (root===header.cwd || (live && ordinary.workspaceRoot!==root)) pause()
      return {sessionId:id,workspaceRoot:root}
    })
  })
}
