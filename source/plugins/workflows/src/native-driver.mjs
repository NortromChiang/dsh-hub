// DSH rc.4 ordinary task windows. Model selection is a Host-local capability
// of the subscription plug-in. Never use selectModel, which updates defaults.
import {createHash} from 'node:crypto'

const adapters = new Map([['agy','antigravity'], ['codex','codex'], ['deepseek','dsh']])
const own = value => typeof value === 'string' && value.trim().length > 0
const must = (condition, code) => {
  if (!condition) throw Object.assign(new Error(code), {code})
}
const modelKey = s => String(s ?? '').toLowerCase().replace(/[ _-]/gu, '')
const parts = message => (message.content ?? []).filter(p => p.type === 'text').map(p => p.text).join('')
const signal = () => new AbortController().signal
const activity = state => !!(state.running || state.pendingInput?.length || state.queue?.length)
const person = m => ['user','retry'].includes(m?.source?.kind)
const display = m => ({requestId:m.source?.rpcId || m.rpcId || m.id, text:parts(m)})
const conflict = code => ({status:'interference', interference:true, code})

function resolveModel(entries, {model,provider}) {
  must(Array.isArray(entries) && own(model), 'MODEL_UNAVAILABLE')
  const valid = entries.filter(m => own(m?.id) && m.id !== 'provider-default' && m.source !== 'magpie')
  const key = modelKey(model)
  const exact = valid.filter(m => m.id === model)
  const matches = exact.length ? exact : valid.filter(m =>
    modelKey(m.id) === key || modelKey(m.name) === key ||
    (provider === 'agy' && key === 'geminineon' && m.id === 'gemini-4-neon'))
  must(matches.length === 1, 'MODEL_UNAVAILABLE')
  return matches[0]
}

function sameBinding(config, route) {
  return config?.adapterId === route.adapterId && config.modelId === route.modelId &&
    config.effortId === route.effortId &&
    (route.adapterId !== 'dsh' || config.providerId === route.providerId)
}

// Keep only pairing metadata and a boolean from the rc.4 bridge. Arguments,
// output and the raw external error must never be copied into a receipt.
function toolEvidence({type,seq,data}) {
  const {turn,step,callId,name,message,error} = data ?? {}
  if (type === 'tool/call') return {turn,step,seq,id:callId,call:true,bash:name === 'bash'}
  const id = message?.toolCallId
  const denied = message?.role === 'tool' && message.isError === true &&
    message.source?.kind === 'tool' && message.source.callId === id &&
    error?.name === 'ExternalToolError' && error.code === 'EXTERNAL_TOOL_FAILED' &&
    own(error.reason) && /^bwrap: No permissions to create a new namespace(?:, likely because |$)/u.test(error.reason)
  return {turn,step,seq,id,denied}
}

function shellDenied({tools,user}, turn, endSeq) {
  if (!Number.isSafeInteger(turn)) return false
  const calls = new Map()
  let bash = 0, denied = 0
  for (const tool of tools) {
    if (tool.turn !== turn || tool.seq <= user.seq || tool.seq >= endSeq) continue
    if (!own(tool.id) || !Number.isSafeInteger(tool.step)) return false
    if (tool.call) {
      if (calls.has(tool.id)) return false
      calls.set(tool.id,tool)
      if (tool.bash) bash++
    } else {
      const call = calls.get(tool.id)
      if (!call || call.step !== tool.step) return false
      calls.set(tool.id,null)
      if (call.bash && tool.denied) denied++
    }
  }
  return bash > 0 && denied === bash
}

// Read a consistent suffix, stopping at the opening of the most recent user
// turn. Context, reasoning, tool results and older answers are never replies.
async function suffix(controller, sessionId, trackShell = false) {
  const token = signal()
  const state = await controller.state({sessionId}, token)
  must(Number.isSafeInteger(state?.cursor) && state.cursor >= -1, 'STATE_UNAVAILABLE')
  const events = [], tools = []
  let before = state.cursor + 1, user
  const view = () => ({state,user,events:events.reverse(),tools:tools.reverse()})
  while (before > 0) {
    const page = await controller.events({address:{kind:'session', sessionId},
      throughSeq:state.cursor, beforeSeq:before, maxMessages:150}, token)
    must(page?.cursor === state.cursor && page.records?.length, 'INCOMPLETE_HISTORY')
    for (let i = page.records.length - 1; i >= 0; i--) {
      const row = page.records[i], e = row.event
      must(row.type === 'event' && e?.seq === --before, 'INCOMPLETE_HISTORY')
      if (e.type === 'user/message' && person(e.data)) user ??= e
      if (['user/message','assistant/message','turn/start','turn/end','model/selection','request/header','agent/inbox/spliced'].includes(e.type)) events.push(e)
      if (trackShell && (e.type === 'tool/call' || e.type === 'tool/result')) tools.push(toolEvidence(e))
      if (user && e.type === 'turn/start') return view()
    }
    must(!!page.hasMore === (before > 0), 'INCOMPLETE_HISTORY')
  }
  return view()
}

function lastInput({state,user,events}) {
  const queued = state.queue?.filter(q => q.placement !== 'context').at(-1)
  if (queued) return display(queued)
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e === user) return display(e.data)
    if (e.type === 'agent/inbox/spliced') {
      const m = e.data.inserted?.findLast(person)
      if (m) return display(m)
    }
  }
  return {}
}

// rc.4 removes the pending message before assembling the first model request.
// Until user/message is recorded, suffix() can still contain the previous turn.
// Only recognize an exact next-turn enqueue/start/claim as in transit. It is
// neither a reply nor sufficient authority to cancel an active turn.
function claimedInput({state,user,events},requestId,prompt) {
  if (!state.running || !own(prompt) || user?.data.source.rpcId === requestId) return false
  const [put,start,take] = events.slice(-3)
  if (put?.type !== 'agent/inbox/spliced' || start?.type !== 'turn/start' ||
      take?.type !== 'agent/inbox/spliced') return false
  const a = put.data, b = take.data
  if (![a,b].every(x => x.target === 'next-turn' && x.start === 0 && x.outcome === undefined) ||
      (a.removedCount ?? 0) !== 0 || a.inserted?.length !== 1 ||
      b.removedCount !== 1 || b.inserted?.length !== 0) return false
  const m = a.inserted[0]
  if (!own(m?.id) || m.role !== 'user' || m.source?.kind !== 'user' || m.source.rpcId !== requestId ||
      m.content?.length !== 1 || m.content[0].type !== 'text' || m.content[0].text !== prompt) return false
  return user ? events.at(-4)?.type === 'turn/end' : events.slice(0,-3).every(e=>e.type === 'model/selection')
}

function classify(view, requestId, route, prompt) {
  const {state, user, events} = view
  const queued = state.queue?.filter(q => q.placement !== 'context') ?? []
  if (queued.some(q => q.rpcId !== requestId) || queued.length > 1) return conflict('OTHER_INPUT')
  if (!queued.length && claimedInput(view,requestId,prompt)) return {status:'queued'}
  const last = lastInput(view)
  if (last.requestId === requestId && prompt !== undefined) {
    const content = (queued[0] ?? user?.data)?.content
    if (last.text !== prompt || (content && (content.length !== 1 || content[0].type !== 'text')))
      return conflict('PROMPT_CHANGED')
  }
  if (queued.length) return {status:'queued'}
  if (last.requestId && last.requestId !== requestId) return conflict('OTHER_INPUT')
  if (!user || user.data.source.rpcId !== requestId) return {status:'unknown'}
  const users = events.filter(e => e.type === 'user/message' && person(e.data))
  if (users.length !== 1 || user.data.source.kind !== 'user') return conflict('OTHER_INPUT')
  const start = events[0]
  if (start?.type !== 'turn/start' || events.some(e => e.type === 'turn/start' && e !== start))
    return conflict('OTHER_TURN')
  const turn = start.data.turn
  let answer, ending, endSeq
  for (const e of events) {
    if (e.seq <= user.seq) continue
    if (e.type === 'model/selection') return conflict('MODEL_CHANGED')
    if (e.type === 'request/header' && route) {
      const config = e.data.header?.config
      if (config?.provider !== route.providerId || config.model !== route.modelId ||
        (route.adapterId === 'dsh' && config.reasoningEffort !== route.effortId)) return conflict('MODEL_MISMATCH')
    }
    if (e.type === 'assistant/message') {
      const {message, interrupted} = e.data
      if (ending || e.data.turn !== turn) return conflict('OTHER_TURN')
      // Codingns4DSH's native-session-bridge records external tool calls as
      // an assistant message tagged with the adapter in both source fields.
      // Never let this record stand in for a final model response.
      if (route && route.adapterId !== 'dsh' && message?.source?.provider === route.adapterId &&
          message.source.model === route.adapterId && message.content?.length &&
          message.content.every(block => block.type === 'tool-call')) {
        answer = undefined
        continue
      }
      if (route && (message?.source?.provider !== route.providerId || message.source.model !== route.modelId))
        return conflict('MODEL_MISMATCH')
      answer = interrupted ? undefined : message
    }
    if (e.type === 'turn/end') {
      if (ending || e.data.turn !== turn) return conflict('OTHER_TURN')
      ending = e.data.reason?.kind || 'invalid'
      endSeq = e.seq
    }
  }
  if (!ending) {
    if (state.pendingInput?.length) return {status:'waiting'}
    return {status:state.running ? 'running' : 'unknown'}
  }
  if (ending === 'aborted' || ending === 'interrupted') return {status:'cancelled'}
  if (ending !== 'completed') return {status:'failed',code:'TURN_' + ending.toUpperCase()}
  if (activity(state)) return {status:'running'}
  const text = answer && parts(answer)
  if (!own(text) || answer.content.some(p => p.type === 'tool-call')) return {status:'failed',code:'MISSING_FINAL_ANSWER'}
  const result = {status:'completed',text}
  if (route?.adapterId === 'codex' && shellDenied(view,turn,endSeq)) result.executionIssue = 'BWRAP_NAMESPACE_DENIED'
  return result
}

export function nativeDriver(ctx, {readIdentity} = {}) {
  const routes = new Map()
  const settling = new Map()
  const get = name => ctx.get(name)
  function services() {
    const ctl = get('sessionController'), registry = get('workspaceRegistry')
    const models = get('codingNsSessionModels'), cli = get('codingNsSidechat')
    must(models?.version === 1 && typeof models.select === 'function' && typeof models.track === 'function', 'SESSION_MODELS_REQUIRED')
    must(typeof cli?.inspect === 'function' && typeof cli.busy === 'function', 'CODINGNS_UNAVAILABLE')
    must(typeof registry?.get === 'function' && typeof get('agents')?.get === 'function' &&
      ['state','events','prompt','create','rename','cancel']
      .every(key => typeof ctl?.[key] === 'function') && typeof ctl.agents?.resolveAgent === 'function',
    'SESSION_CONTROLLER_REQUIRED')
    return {ctl, registry, models, cli}
  }

  async function account(binding) {
    if (binding.provider === 'deepseek') {
      const service = get('deepseekAccount')
      must((await service?.getState())?.status === 'credential-stored', 'SIGNED_OUT')
      let id = (await service.getDeviceIdentity())?.userId
      // rc.4 does not populate userId on a cold Host until the first profile
      // query. Correlate the profile with a fresh Host identity before use.
      if (!id && typeof service.getProfile === 'function') {
        const profile = await service.getProfile({version:'0.3.0-rc.4',locale:'zh-CN',
          timezoneOffsetSeconds:-60 * new Date().getTimezoneOffset()})
        if (profile?.status === 'ready' && profile.value?.id && profile.value.id === (await service.getDeviceIdentity())?.userId)
          id = profile.value.id
      }
      must(id && (!binding.account || createHash('sha256').update('dsh-account:' + String(id)).digest('hex') === binding.account),
        'ACCOUNT_MISMATCH')
    } else if (binding.account) {
      must(typeof readIdentity === 'function', 'IDENTITY_REQUIRED')
      must((await readIdentity(binding.provider))?.account === binding.account, 'ACCOUNT_MISMATCH')
    }
  }

  async function resolve(binding) {
    const {cli} = services()
    const adapterId = adapters.get(binding?.provider)
    must(adapterId, 'PROVIDER_UNAVAILABLE')
    const effortId = binding.effort
    must(own(effortId), 'EFFORT_UNAVAILABLE')
    await account(binding)
    const providerId = adapterId === 'dsh' ? 'deepseek-account' : 'codingns-cli-' + adapterId
    let choice
    if (adapterId === 'dsh') {
      const llm = get('llm')
      must(typeof llm?.listModels === 'function' && typeof llm.resolveCallConfig === 'function', 'LLM_UNAVAILABLE')
      choice = resolveModel(await llm.listModels(providerId), binding)
      const config = await llm.resolveCallConfig({provider:providerId, model:choice.id, reasoningEffort:effortId})
      must(config?.provider === providerId && config.model === choice.id && config.reasoningEffort === effortId,
        'EFFORT_UNAVAILABLE')
    } else {
      const catalog = await cli.models(adapterId)
      must(Array.isArray(catalog?.groups) && !catalog.fallback && !catalog.nativeRefreshPending &&
        !catalog.nativeCatalogState && (adapterId !== 'codex' || catalog.officialSubscription === true), 'LIVE_CATALOG_REQUIRED')
      choice = resolveModel(catalog.groups.flatMap(g => g.models ?? []), binding)
      must(Array.isArray(choice.efforts) && choice.efforts.includes(effortId), 'EFFORT_UNAVAILABLE')
    }
    return {adapterId, providerId, modelId:choice.id, effortId}
  }

  async function preflight(binding) {
    try {
      const route = await resolve(binding)
      return {ok:true,provider:binding.provider,model:route.modelId,effort:route.effortId}
    } catch (error) {
      return {ok:false,code:error?.code || 'PREFLIGHT_FAILED'}
    }
  }

  function workspace(registry, id, path, sessionId) {
    const w = registry.get(id)
    must(own(w?.path) && w.path === path && (!sessionId || (w.sessionIds.includes(sessionId) &&
      !registry.archivedSessionIds.includes(sessionId))), 'WORKSPACE_CHANGED')
  }

  async function verify(sessionId, binding, fresh = false) {
    const {models, cli, ctl, registry} = services()
    const cached = routes.get(sessionId)
    const key = JSON.stringify(binding)
    let route = cached?.route
    if (fresh || !route || cached.key !== key) route = await resolve(binding)
    else await account(binding)
    const found = cached || registry.list().find(w => w.sessionIds.includes(sessionId))
    must(found, 'WORKSPACE_CHANGED')
    const workspaceId = cached?.workspaceId || found.id, path = found.path
    workspace(registry, workspaceId, path, sessionId)
    await models.track(sessionId)
    const {agent} = await ctl.agents.resolveAgent(sessionId)
    must(agent?.id === sessionId && agent.session.header.cwd === path, 'SESSION_UNAVAILABLE')
    const current = agent.model.current()
    must(sameBinding(cli.inspect(sessionId), route) && current?.provider === route.providerId &&
      current.model === route.modelId && (route.adapterId !== 'dsh' || current.reasoningEffort === route.effortId),
    'BINDING_CHANGED')
    routes.set(sessionId,{workspaceId,path,route,key})
    return route
  }

  async function create({workspaceId,title,binding}) {
    const {models, registry, ctl} = services()
    const route = await resolve(binding)
    const path = registry.get(workspaceId)?.path
    workspace(registry, workspaceId, path)
    const {sessionId} = await ctl.create({workspaceId})
    must(own(sessionId), 'CREATE_FAILED')
    const authorize = () => workspace(registry, workspaceId, path, sessionId)
    authorize()
    await ctl.rename({sessionId,title})
    const {adapterId,modelId,effortId} = route
    const saved = await models.select({workspaceId,workspacePath:path,sessionId,adapterId,modelId,effortId}, authorize)
    must(sameBinding(saved, route), 'SELECTION_REJECTED')
    routes.set(sessionId, {workspaceId,path,route,key:JSON.stringify(binding)})
    await verify(sessionId,binding)
    must(!lastInput(await suffix(ctl,sessionId)).requestId, 'OTHER_INPUT')
    return {sessionId}
  }

  async function latest(sessionId) {
    return lastInput(await suffix(services().ctl,sessionId))
  }

  async function idle(sessionId) {
    const {ctl,cli} = services()
    return !activity(await ctl.state({sessionId},signal())) && !cli.busy(sessionId)
  }

  // The CLI can still have open tools after DSH closes the stream. Check the
  // native writer's receipt where installed. A DSH abort on its own is never
  // evidence of a stopped CLI process. Start the grace period at observation,
  // since the workflow may have been running this turn for hours.
  function corroborate(sessionId, requestId, route, view, result) {
    if (!route || route.adapterId === 'dsh' || !['completed','cancelled','failed'].includes(result.status))
      return result
    const cross = get('historyImport')?.crossProvider
    const supported = cross?.supports?.(sessionId)
    const receipt = supported ? cross.receipt(sessionId,{rpcId:requestId}) : null
    const start = view.events[0], different = (a,b) => a != null && a !== b
    if (receipt && (different(receipt.role,'main') || different(receipt.adapterId,route.adapterId) ||
        different(receipt.rpcId,requestId) || different(receipt.dshMessageId,view.user?.data.id) ||
        different(receipt.dshTurn,start.data.turn) || different(receipt.dshStartSeq,start.seq)))
      return conflict('NATIVE_RECEIPT_MISMATCH')
    if ((!receipt && result.status !== 'cancelled') || (receipt && !receipt.openTools &&
        (receipt.phase === result.status || (receipt.phase === 'not-dispatched' && result.status !== 'completed')))) {
      settling.delete(sessionId)
      return result
    }
    let seen = settling.get(sessionId)
    if (seen?.requestId !== requestId) {
      seen = {requestId,at:Date.now()}
      settling.set(sessionId,seen)
    }
    if (Date.now() - seen.at < 10000) return {status:'running'}
    const unknown = {status:'unknown',code:'NATIVE_RECEIPT_UNCONFIRMED'}
    if (!receipt && result.status === 'cancelled') {
      const reason = supported ? '未查到本次请求的原生回执' : '当前会话的原生回执通道不可用'
      unknown.detail = 'DSH 回合已中断，' + reason + '。重试前请核实原生进程和工具已停止，并检查文件变更。'
    }
    return unknown
  }

  async function inspect(sessionId, requestId, binding, prompt) {
    const ids = {sessionId,requestId}
    try {
      const {ctl,cli} = services()
      const route = binding ? await verify(sessionId,binding) : routes.get(sessionId)?.route
      const view = await suffix(ctl,sessionId,route?.adapterId === 'codex')
      const result = classify(view,requestId,route,prompt)
      if (result.status === 'completed') {
        // A new prompt or selection can land while a long page is read.
        // Re-read its suffix on the next poll before accepting an old answer.
        if (cli.busy(sessionId) || get('agents')?.get(sessionId)?.session.seq !== view.state.cursor + 1)
          return {...ids,status:'running'}
        if (route && !sameBinding(cli.inspect(sessionId),route)) return {...ids,...conflict('BINDING_CHANGED')}
      }
      return {...ids,...corroborate(sessionId,requestId,route,view,result)}
    } catch (error) {
      return {...ids,...conflict(error?.code || 'INSPECTION_FAILED')}
    }
  }

  async function send({sessionId,requestId,prompt,binding,authorize,previousRequestId}) {
    must(own(requestId) && own(prompt), 'INVALID_PROMPT')
    const {ctl,cli} = services()
    const route = await verify(sessionId,binding,true)
    const view = await suffix(ctl,sessionId)
    const last = lastInput(view)
    if (last.requestId === requestId) {
      must(last.text === prompt, 'REQUEST_ID_REUSED')
      return {accepted:true}
    }
    must(previousRequestId === undefined || (last.requestId ?? null) === previousRequestId, 'OTHER_INPUT')
    must(!activity(view.state) && !cli.busy(sessionId), 'SESSION_BUSY')
    must(sameBinding(cli.inspect(sessionId),route), 'BINDING_CHANGED')
    must(get('agents')?.get(sessionId)?.session.seq === view.state.cursor + 1, 'SESSION_CHANGED')
    authorize?.()
    const result = await ctl.prompt({sessionId,requestId,mode:'queue',
      content:[{type:'text',text:prompt}],clientTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone},signal())
    must(result?.accepted === true, 'PROMPT_NOT_ACCEPTED')
    return {accepted:true}
  }

  async function cancel(sessionId,requestId) {
    const {ctl} = services()
    const view = await suffix(ctl,sessionId)
    const status = classify(view,requestId,routes.get(sessionId)?.route).status
    const agent = get('agents')?.get(sessionId)
    if (!['running','waiting'].includes(status) || view.events.some(e=>e.type==='turn/end') ||
        view.state.queue?.length || !view.state.running ||
        agent?.status !== 'running' || agent.session.seq !== view.state.cursor + 1) return {accepted:false}
    // No asynchronous boundary between matching the live cursor and cancelling.
    return ctl.cancel({sessionId})
  }
  return {preflight, create, send, inspect, latest, idle, cancel}
}
