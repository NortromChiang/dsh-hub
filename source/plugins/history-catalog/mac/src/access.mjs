import {classifyHistory,historyLabel} from './history-projection.mjs'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { validSearch } from './search.mjs'

export const API_PATH = '/api/dsh-history-catalog'
const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]'])
const importActions = new Set(['preview', 'import', 'status', 'rollback'])
const maxBatchSize = 25

export function localConnectionOnly(connection, webServer) {
  return connection.allowsRemoteAuthorities === false && loopbackHosts.has(webServer.host)
}

function reply(status, payload) {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
}

function wireString(value, limit = 512) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value)
}

export async function authorizedWorkspace(project, getWorkspace) {
  if (project.disabled) return null
  const workspace = getWorkspace(project.workspaceId)
  if (!workspace || workspace.id !== project.workspaceId || !isAbsolute(workspace.path)) return null

  const canonical = await realpath(workspace.path).catch(() => null)
  if (canonical !== workspace.path) return null
  for (const root of project.roots) {
    if (await realpath(root).catch(() => null) === canonical) return workspace
  }
  return null
}

/** Serves only behind DSH Connection's authenticated owner-only exact Fetch route. */
export function createCatalogRoute({ review, journal, history, submissions, plans, catalog, importer, sidechat, crossProvider, projects, getWorkspace, isLocal, search }) {
  const projectById = new Map(projects.map((project) => [project.projectId, project]))
  return async function route(request) {
    if (!isLocal()) return reply(403, { error: 'local-only' })
    if (request.method !== 'POST') return reply(405, { error: 'method-not-allowed' })
    if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return reply(415, { error: 'json-required' })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'invalid-request' })

    try {
      request.signal.throwIfAborted()
      if(body.action==='hub-git'&&review){
        try{return reply(200,await review.request(body,request.signal))}
        catch(error){
          if(/^git-[a-z-]+$/.test(error?.code))return reply(409,{code:error.code,message:error.message})
          return reply(403,{error:'git-unavailable'})
        }
      }
      if(journal&&['task-state','task-event'].includes(body.action)) return reply(200,await journal.request(body))
      if(journal&&body.action==='hub-pulses')return reply(200,await journal.pulses(await plans(body)))
      if (body.action==='hub-history' && history) return reply(200,await history(body,request.signal))
      if (body.action==='hub-submit' && submissions) return reply(200,await submissions.request(body,request.signal))
      if (plans && ['hub-pulses','plan-review'].includes(body.action)) return reply(200,await plans(body))
      if (body.action === 'projects') {
        const available = []
        for (const project of projects) {
          const workspace = await authorizedWorkspace(project, getWorkspace)
          if (workspace) available.push({ projectId: project.projectId, title: workspace.title })
        }
        return reply(200, { projects: available, ...(importer ? { importEnabled: true } : {}) })
      }

      if (body.action === 'cross-targets') {
        if (!wireString(body.projectId) || !projectById.has(body.projectId) || !crossProvider) {
          return reply(403, { error: 'workspace-unavailable' })
        }
        return reply(200, await crossProvider.request(body, request.signal))
      }
      if (['cross-preview', 'cross-side', 'cross-clear', 'cross-ask', 'cross-handoff', 'cross-recheck', 'cross-state', 'cross-schedule', 'cross-cancel', 'cross-stop',
        'cross-editor', 'cross-context', 'cross-pin', 'cross-resolve-side'].includes(body.action)) {
        if (!wireString(body.sessionId) || !crossProvider) return reply(403, { error: 'workspace-unavailable' })
        const result = await crossProvider.request(body, request.signal)
        return reply(200, result)
      }
      if (body.action === 'side-capability' || body.action === 'side-ask') {
        if (!wireString(body.sessionId)) return reply(400, { error: 'invalid-session' })
        const scope = sidechat?.scope(body.sessionId)
        const project = scope && projectById.get(scope.projectId)
        const isAuthorized = async () => {
          if (!isLocal() || !project || !await authorizedWorkspace(project, getWorkspace)) return false
          const current = sidechat.scope(body.sessionId)
          return current?.projectId === scope.projectId && current.entryKey === scope.entryKey
        }
        if (body.action === 'side-capability') return reply(200, {
          available: await isAuthorized() || Boolean(crossProvider?.supports(body.sessionId)),
        })
        if (!await isAuthorized()) return reply(403, { error: 'workspace-unavailable' })
        const question = typeof body.question === 'string' ? body.question.trim() : ''
        if (!question || question.length > 4_000 || question.includes('\u0000')) return reply(400, { error: 'invalid-question' })
        const result = await sidechat.ask({ sessionId: body.sessionId, scope, question, isAuthorized, signal: request.signal })
        return await isAuthorized() ? reply(200, result) : reply(403, { error: 'workspace-unavailable' })
      }

      if (body.action === 'search' && search) {
        if (!validSearch(body)) return reply(400,{error:'invalid-request'})
        const project = projectById.get(body.projectId)
        const current = async () => {
          if (!project || body.workspaceId !== project.workspaceId || !isLocal()) return
          const ws = await authorizedWorkspace(project, getWorkspace)
          if (ws && body.keys.every(key => !/^session-/iu.test(key) || ws.sessionIds?.includes(key))) return ws
        }
        const workspace = await current()
        if (!workspace) return reply(403,{error:'workspace-unavailable'})
        const cwd = workspace.path
        const result = await search(body,workspace,request.signal)
        return (await current())?.path === cwd ? reply(200,result) : reply(403,{error:'workspace-unavailable'})
      }
      const importAction = importActions.has(body.action)
      if (body.action !== 'list' && body.action !== 'read' && !(importAction && importer)) {
        return reply(400, { error: 'invalid-action' })
      }
      if (!wireString(body.projectId)) return reply(400, { error: 'invalid-project' })
      const project = projectById.get(body.projectId)
      if (!project || !await authorizedWorkspace(project, getWorkspace)) return reply(403, { error: 'workspace-unavailable' })

      if (importAction) {
        const scope = { projectId: project.projectId, signal: request.signal }
        const { entryKey, entryKeys } = body
        let result
        if (body.action === 'preview' || body.action === 'rollback') {
          if (!wireString(entryKey, 4096)) return reply(400, { error: 'invalid-history-request' })
          result = await importer[body.action]({ ...scope, entryKey })
        } else {
          if (!Array.isArray(entryKeys) || entryKeys.length === 0 || entryKeys.length > maxBatchSize
            || entryKeys.some(key => !wireString(key, 4096))) return reply(400, { error: 'invalid-history-request' })
          const action = body.action === 'import' ? 'importBatch' : 'status'
          result = await importer[action]({ ...scope, entryKeys: [...new Set(entryKeys)] })
        }
        return await authorizedWorkspace(project, getWorkspace)
          ? reply(200, result)
          : reply(403, { error: 'workspace-unavailable' })
      }

      const { cursor, limit = 20 } = body
      if (cursor != null && !wireString(cursor, 16384)) return reply(400, { error: 'invalid-cursor' })
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) return reply(400, { error: 'invalid-limit' })
      const page = { projectId: project.projectId, cursor: cursor ?? undefined, limit, signal: request.signal }
      if (body.action === 'list') {
        const partial = !cursor && body.refresh === true ? await catalog.refresh() : false
        if (body.finder === true) page.finder = true
        const result = await catalog.projectPage(page)
        if (partial) result.refreshPartial = true
        return await authorizedWorkspace(project, getWorkspace)
          ? reply(200, result)
          : reply(403, { error: 'workspace-unavailable' })
      }

      const { entryKey, kind, turnId } = body
      if (!wireString(entryKey, 4096) || (kind !== 'turns' && kind !== 'items') || (turnId != null && !wireString(turnId))) {
        return reply(400, { error: 'invalid-history-request' })
      }
      const result = await catalog.readProjectPage({ ...page, entryKey, kind, turnId: turnId ?? undefined })
      if(kind==='items'&&Array.isArray(result.items)){
        result.items=result.items.map(row=>{
          const item=row.item??row
          const role=item.type==='userMessage'?'user':item.type==='agentMessage'?'assistant':item.role
          const type=['attachment','localImage','imageView'].includes(item.type)?'attachment':
            ['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall','webSearch','historicalTool','approval','permission'].includes(item.type)?'tool':'text'
          const text=item.text??(Array.isArray(item.content)?item.content.map(x=>x.text??'').join(''):'')
          const origin=classifyHistory({role,type,text,source:item.source,imported:true})
          return {...row,historyLabel:historyLabel[origin]}
        })
      }
      return await authorizedWorkspace(project, getWorkspace)
        ? reply(200, result)
        : reply(403, { error: 'workspace-unavailable' })
    } catch {
      // Native errors can contain local paths, IDs and content. Keep them on the Host.
      return reply(409, { error: 'history-unavailable' })
    }
  }
}
