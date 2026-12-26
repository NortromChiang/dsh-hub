import {registeredWorkspace} from './workspace.mjs'
import {createReview} from './review.mjs'
import {installWorktreeAccess} from './worktree-access.mjs'
import {taskJournal} from './task-journal.mjs'
import {historyView} from './history-projection.mjs'
import {installQueueGuard} from './queue-guard.mjs'
import {submissionService} from './submissions.mjs'
import { planService } from './plan-review.mjs'
import { isAbsolute } from 'node:path'
import { authorizedWorkspace, API_PATH, createCatalogRoute, localConnectionOnly } from './access.mjs'
import { createDshImportWriter } from './dsh-import.mjs'
import { createConfiguredCatalog } from './pilot.mjs'
import { projectTaskLookup } from './task-identity.mjs'
import { createSnapshotSidechat } from './sidechat.mjs'
import { createCrossProvider } from './cross-provider.mjs'
import { createDeepSeekSidechat } from './deepseek.mjs'
import { createSessionSearch } from './search.mjs'

export const name = '@local/dsh-history-catalog'
export const inject = ['connection', 'webServer', 'workspaceRegistry', 'sessionPersistence', 'agentLoop', 'agents']
const scopeKeys = ['sessionId', 'projectId', 'workspaceId', 'cwd', 'adapterId', 'nativeSessionId',
  'accountScope', 'hostId', 'storeId', 'sourceId', 'entryKey', 'model']

function bindingBridge(ctx) {
  const current = () => ctx.get('codingNsHistoryBinding')
  return {
    inspect: (sessionId) => current()?.inspect(sessionId) ?? null,
    async bind(request) {
      const service = current()
      if (!service) throw new Error('Native session binding unavailable')
      return service.bind(request)
    },
    async unbind(request) {
      const service = current()
      if (!service) throw new Error('Native session binding unavailable')
      return service.unbind(request)
    },
  }
}

function installContinuationGate(ctx, importer, binding, crossProvider) {
  if (crossProvider) {
    ctx.on('agent/created', ({agent}) => { crossProvider.attach(agent) }, {global:true, prepend:true})
    ctx.on('agent/status', ({agent,status}) => {
      if (status === 'idle') crossProvider.wake(agent.id)
    }, {global:true})
  }
  ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
    const sessionId = agent.session.id
    const owner = crossProvider?.route(sessionId)
    if (!owner && !importer.protectsSession(sessionId)) return next()
    const link = owner ?? await binding.inspect(sessionId)
    const expectedProvider = link?.adapterId === 'deepseek' ? link.provider : `codingns-cli-${link?.adapterId}`
    if (!link || modelSelection?.provider !== expectedProvider || (owner && modelSelection.model !== owner.model)) return { kind: 'reject' }
    return next()
  }, { prepend: true })
}

export async function apply(ctx) {
  const configPath = process.env.DSH_HISTORY_CATALOG_CONFIG
  const connection = ctx.connection
  const webServer = ctx.webServer
  const registry = ctx.workspaceRegistry
  const isLocal = () => localConnectionOnly(connection, webServer)
  if (!configPath || !isAbsolute(configPath) || !isLocal()) return

  const queueGuard = installQueueGuard(ctx)
  ctx.provide('dshQueueGuard',queueGuard)
  let configured, importer, crossProvider, submissions, review
  try {
    configured = await createConfiguredCatalog(configPath, project => projectTaskLookup(project, {
      workspace: registeredWorkspace(registry,project.workspaceId), importer, crossProvider, provider: ctx.get('codingNsSidechat'),
      worktreePath:id=>review?.hasWorktree(id) ? review.worktreePath(id) : undefined,
    }))
  } catch {
    ctx.logger.warn('History catalog configuration is unavailable.')
    return
  }
  if (configured.importStatePath) {
    try {
      const { createHistoryImporter } = await import('./history-import.mjs')
      const writer = await createDshImportWriter({ persistence: ctx.sessionPersistence, workspaceRegistry: registry })
      const binding = bindingBridge(ctx)
      importer = await createHistoryImporter({
        statePath: configured.importStatePath, catalog: configured.catalog, writer, binding, usageEvidence: configured.usageEvidence,
      })
      ctx.provide('crossDeepSeek', createDeepSeekSidechat(ctx))
      crossProvider = createCrossProvider({
        configured, importer, binding, persistence: ctx.sessionPersistence,
        isLocal, getWorkspace: id => registeredWorkspace(registry,id), getService: key => ctx.get(key),
        async hasActivity(sessionId) {
          const receipts = ctx.get('codingNsAutomaticReceipts')?.list() ?? []
          if (submissions?.pending().some(s=>s.session===sessionId)) return true
          if (receipts.some(r => r.dshSessionId === sessionId && !['complete','observed','not-sent','error','cancel'].includes(r.phase))) return true
          const activity = await ctx.waterfall('workspace/session-activity',{sessionId},() => Promise.resolve([]))
          return activity.length > 0
        },
      })
      review=createReview({directory:configured.importStatePath+'.reviews',ctx,projects:configured.projects,
        getWorkspace:id=>registeredWorkspace(registry,id),isLocal,crossProvider,importer,submissions:()=>submissions})
      ctx.provide('historyImport', {
        executionRoot:review.executionRoot,hasWorktree:review.hasWorktree,
        crossProvider,
        crossReceipts: () => crossProvider?.receipts() ?? [],
        crossReconciledReceipts: async () => await crossProvider?.reconciledReceipts() ?? [],
        verifyContinuation: (link) => importer.verifyContinuation(link),
        protectsSession: (sessionId) => importer.protectsSession(sessionId),
        async reconcileAutomatic(link, receipt) {
          if (!link?.projectId || !link?.entryKey) return null
          const resolved = await importer.resolveBoundSource({ projectId: link.projectId, entryKey: link.entryKey })
          if (!resolved || scopeKeys.some(key => resolved.link[key] !== link[key])) return null
          const { reconcileAutomatic } = await import('./a4-reconcile.mjs')
          return reconcileAutomatic(resolved, receipt)
        },
      })
      installWorktreeAccess(ctx)
      installContinuationGate(ctx, importer, binding, crossProvider)
    } catch {
      ctx.logger.warn('History import is unavailable.')
    }
  }
  let journal
  const plans = configured.importStatePath && planService(ctx,configured,id=>registeredWorkspace(registry,id),isLocal,
    (id,event)=>journal?.finalize(id,event))
  if(importer && crossProvider){
    submissions=submissionService({
      file:configured.importStatePath+'.submissions.sqlite', projects:configured.projects,
      getWorkspace:id=>registeredWorkspace(registry,id),isLocal,persistence:ctx.sessionPersistence,importer,catalog:configured.catalog,
      prompt:(request,signal)=>ctx.get('sessionController').prompt(request,signal),
      receipt:(id,key)=>crossProvider.receipt?.(id,key),
      verifyReview:input=>review?.verify(input),
      acknowledge:(id,key)=>review?.acknowledged(id,key),
      verifyPlan:async ({sessionId,submissionId,text})=>
        (await plans({action:'plan-review',op:'verify',sessionId,submissionId,text}))?.authorized===true,
      async allowDispatch(id,entryKey) {
        const recovery=crossProvider.recovery()?.[id]
        if (recovery?.main || recovery?.handoff) return false
        if (!entryKey) return true
        if (crossProvider.route(id)) return false
        const source=importer.sideScope(id)
        const resolved=source&&await importer.resolveBoundSource(source)
        return resolved?.link?.entryKey===entryKey && await importer.verifyContinuation(resolved.link)
      }
    })
    journal=taskJournal({file:configured.importStatePath+'.events.sqlite',ctx,projects:configured.projects,
      getWorkspace:id=>registeredWorkspace(registry,id),isLocal,submissions,crossProvider})
    ctx.on('session/event',(session,event)=>{
      if(event)submissions.observe(session.id,event)
    },{global:true})
  }
  const search=createSessionSearch({persistence:ctx.sessionPersistence,catalog:configured.catalog,
    sidePage:crossProvider?.searchSide,indexPath:configured.importStatePath&&configured.importStatePath+'.search.sqlite'})
  const route = createCatalogRoute({
    search,submissions,journal,review,
    history:importer&&historyView({importer,persistence:ctx.sessionPersistence,
      authorize:async id=>{
        const p=configured.projects.find(x=>registeredWorkspace(registry,x.workspaceId)?.sessionIds.includes(id))
        return p&&isLocal()&&authorizedWorkspace(p,w=>registeredWorkspace(registry,w))
      }
    }),
    plans,
    ...configured,
    importer,
    crossProvider,
    sidechat: importer && createSnapshotSidechat({
      importer, persistence: ctx.sessionPersistence, getProvider: () => ctx.get('codingNsSidechat'),
    }),
    getWorkspace: (id) => registeredWorkspace(registry,id),
    isLocal,
  })

  // Exact routes on Connection enforce authentication, trusted Host/Origin and owner principals.
  ctx.effect(() => {
    const active = new Set()
    const unregister = connection.fetch.register({
      path: API_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const pending = route(request)
        active.add(pending)
        try { return await pending }
        finally { active.delete(pending) }
      },
    })
    return async () => {
      await unregister()
      await Promise.allSettled(active)
      search.close?.()
      await review?.close()
      journal?.close()
      submissions?.close()
      try { crossProvider?.close(); await importer?.close?.() }
      finally { await configured.close() }
    }
  }, 'local read-only history catalog')
}
