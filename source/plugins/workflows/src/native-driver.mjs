import {registeredWorkspace} from './workspace.mjs'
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

function sameModel(current,route) {
  return current?.provider === route.providerId && current.model === route.modelId &&
    (route.adapterId !== 'dsh' || current.reasoningEffort === route.effortId)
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

async function* history(controller, sessionId, cursor, before = cursor + 1) {
  const token = signal()
  while (before > 0) {
    const page = await controller.events({address:{kind:'session', sessionId},
      throughSeq:cursor, beforeSeq:before, maxMessages:150}, token)
    must(page?.cursor === cursor && page.records?.length, 'INCOMPLETE_HISTORY')
    for (let i = page.records.length - 1; i >= 0; i--) {
      const row = page.records[i], e = row.event
      must(row.type === 'event' && e?.seq === --before, 'INCOMPLETE_HISTORY')
      yield e
    }
    must(!!page.hasMore === (before > 0), 'INCOMPLETE_HISTORY')
  }
}

// rc.4 initializes permissions even in untouched windows and can finish
// generating the title after a request has already settled.
const titles = new Set(['session/title','session/title-llm-request'])
const initial = new Set([...titles,'permission/preset','sandbox/mode','approval/policy','model/selection','agent-preset/selected'])

// rc.4 also closes the seed section when restoring an ordinary remote
// session. Only its empty record is administrative. Inheritance is not.
function emptySeedEnd({type,data}) {
  return type === 'session/end-seed' && data !== null && typeof data === 'object' &&
    Object.getPrototypeOf(data) === Object.prototype && !Reflect.ownKeys(data).length
}

// Read a consistent suffix, stopping at the opening of the most recent user
// turn. Context, reasoning, tool results and older answers are never replies.
async function suffix(controller, sessionId, trackShell = false) {
  const state = await controller.state({sessionId}, signal())
  must(Number.isSafeInteger(state?.cursor) && state.cursor >= -1, 'STATE_UNAVAILABLE')
  const events = [], tools = []
  let user, blank = true, lastChange = -1, usedTool = false
  for await (const e of history(controller,sessionId,state.cursor)) {
    if(e.type==='tool/call'||e.type==='tool/result')usedTool=true
    if (emptySeedEnd(e)) continue
    if (!initial.has(e.type)) blank = false
    if (lastChange < 0 && !titles.has(e.type)) lastChange = e.seq
    if (e.type === 'user/message' && person(e.data)) user ??= e
    if (['user/message','assistant/message','turn/start','turn/end','model/selection','request/header','agent/inbox/spliced'].includes(e.type)) events.push(e)
    if (trackShell && (e.type === 'tool/call' || e.type === 'tool/result')) tools.push(toolEvidence(e))
    if (user && e.type === 'turn/start') break
  }
  return {state,user,events:events.reverse(),tools:tools.reverse(),blank,lastChange,usedTool}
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

function admission(event,requestId,prompt) {
  if (event?.type !== 'agent/inbox/spliced') return false
  const a = event.data
  if (a.target !== 'next-turn' || a.start !== 0 || a.outcome !== undefined ||
      (a.removedCount ?? 0) !== 0 || a.inserted?.length !== 1) return false
  const m = a.inserted[0]
  return own(m?.id) && m.role === 'user' && m.source?.kind === 'user' && m.source.rpcId === requestId &&
    m.content?.length === 1 && m.content[0].type === 'text' && m.content[0].text === prompt
}

function checkpoint(expected) {
  must(Number.isSafeInteger(expected?.cursor) && expected.cursor >= -1 &&
    (expected.lastRequestId === null ? expected.nativeHash === null :
      own(expected.lastRequestId) && /^[a-f0-9]{64}$/u.test(expected.nativeHash)), 'OWNER_STATE_CHANGED')
}

// Reconnect the receipt to the saved cursor after a crash. A matching last
// prompt alone could conceal another whole turn between it and the checkpoint.
async function ownerPrefix(ctl,sessionId,view,expected,requestId,prompt) {
  const start = view.events[0].seq
  must(start > expected.cursor && requestId !== expected.lastRequestId, 'OWNER_STATE_CHANGED')
  let found = false, initialized = false
  for await (const e of history(ctl,sessionId,view.state.cursor,start)) {
    if (emptySeedEnd(e)) continue
    if (e.seq > expected.cursor) {
      if (titles.has(e.type)) continue
      // On a restored empty window rc.4 initializes the default preset
      // after queuing the first message, immediately before turn 1.
      if (e.seq === start - 1 && expected.lastRequestId === null &&
          view.events[0].data.turn === 1 && e.type === 'agent-preset/selected' &&
          e.data?.agentPreset === 'standard' && Object.getPrototypeOf(e.data) === Object.prototype &&
          Reflect.ownKeys(e.data).length === 1) {
        initialized = true
        continue
      }
      must(!found && admission(e,requestId,prompt), 'OWNER_STATE_CHANGED')
      found = true
    } else if (expected.lastRequestId === null) {
      must(!initialized || e.type !== 'agent-preset/selected', 'OWNER_STATE_CHANGED')
      must(initial.has(e.type), 'OWNER_NOT_EMPTY')
    } else if (e.type === 'user/message' && person(e.data)) {
      must(found && e.data.source.rpcId === expected.lastRequestId, 'OWNER_STATE_CHANGED')
      return
    }
  }
  must(found && expected.lastRequestId === null, 'OWNER_STATE_CHANGED')
}

// rc.4 removes the pending message before assembling the first model request.
// Until user/message is recorded, suffix() can still contain the previous turn.
// Only recognize an exact next-turn enqueue/start/claim as in transit. It is
// neither a reply nor sufficient authority to cancel an active turn.
function claimedInput({state,user,events},requestId,prompt) {
  if (!state.running || !own(prompt) || user?.data.source.rpcId === requestId) return false
  const [put,start,take] = events.slice(-3)
  if (!admission(put,requestId,prompt) || start?.type !== 'turn/start' ||
      take?.type !== 'agent/inbox/spliced') return false
  const b = take.data
  if (b.target !== 'next-turn' || b.start !== 0 || b.outcome !== undefined ||
      b.removedCount !== 1 || b.inserted?.length !== 0) return false
  return user ? events.at(-4)?.type === 'turn/end' : events.slice(0,-3).every(e=>e.type === 'model/selection')
}

// A Host admission guard can reject after claim, before user/message or
// request/header. Match the exact enqueue/claim and blocked turn only.
function refusedClaim(view,requestId,prompt) {
  const {state,events}=view
  const end=events.at(-1)
  return !activity(state) && end?.type==='turn/end' && end.data.reason?.kind==='blocked' &&
    events.at(-3)?.data.turn===end.data.turn &&
    claimedInput({...view,state:{...state,running:true},events:events.slice(0,-1)},requestId,prompt)
}

function classify(view, requestId, route, prompt) {
  const {state, user, events} = view
  const queued = state.queue?.filter(q => q.placement !== 'context') ?? []
  if (queued.some(q => q.rpcId !== requestId) || queued.length > 1) return conflict('OTHER_INPUT')
  if (refusedClaim(view,requestId,prompt)) return {status:'failed',code:'ADMISSION_BLOCKED'}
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
    if (state.pendingInput?.length) {
      const kinds = state.pendingInput
      return {status:'waiting',input:kinds.includes('approval')?'approval':kinds.includes('question')?'question':'other'}
    }
    return {status:state.running ? 'running' : 'unknown'}
  }
  if (ending === 'aborted' || ending === 'interrupted') return {status:'cancelled'}
  if (ending !== 'completed') return {status:'failed',code:'TURN_' + ending.toUpperCase()}
  if (activity(state)) return {status:'running'}
  const text = answer && parts(answer)
  if (!own(text) || answer.content.some(p => p.type === 'tool-call')) return {status:'failed',code:'MISSING_FINAL_ANSWER'}
  const result = {status:'completed',text}
  // Some providers emit progress and the complete receipt in separate text
  // blocks without a newline. Keep the original string for split JSON and
  // size checks. Only the authenticated final model message defines a boundary.
  const finalBlock = answer.content.at(-1)
  if (route && answer.source?.kind === 'model' && (answer.role === undefined || answer.role === 'assistant') &&
      finalBlock?.type === 'text' && own(finalBlock.text) && finalBlock.text.length < text.length &&
      answer.content.every(p => p.type === 'reasoning' || (p.type === 'text' && typeof p.text === 'string')))
    result.finalTextOffset = text.length - finalBlock.text.length
  if (route?.adapterId === 'codex' && shellDenied(view,turn,endSeq)) result.executionIssue = 'BWRAP_NAMESPACE_DENIED'
  return result
}

// Standard/ptc place the native /plan controller inside the receiving
// agent's isolated preset. A root service may belong to a different preset.
export function planController(ctx,agent){
  if(!agent)return
  const presets=ctx.get('agentPresets')
  const local=presets?.serviceFor?.(agent,'planMode')
  if(local||presets?.composedPreset?.(agent.ctx)!=null)return local
  return agent.ctx?.get?.('planMode')??ctx.get('planMode')
}

export function nativeDriver(ctx, {readIdentity,waitForCatalog=ms=>new Promise(resolve=>setTimeout(resolve,ms))} = {}) {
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
        const profile = await service.getProfile({version:'0.4.0-rc.1',locale:'zh-CN',
          timezoneOffsetSeconds:-60 * new Date().getTimezoneOffset()})
        if (profile?.status === 'ready' && profile.value?.id && profile.value.id === (await service.getDeviceIdentity())?.userId)
          id = profile.value.id
      }
      const hash = id && createHash('sha256').update('dsh-account:' + String(id)).digest('hex')
      must(hash && (!binding.account || hash === binding.account), 'ACCOUNT_MISMATCH')
      return hash
    } else if (binding.account) {
      must(typeof readIdentity === 'function', 'IDENTITY_REQUIRED')
      must((await readIdentity(binding.provider))?.account === binding.account, 'ACCOUNT_MISMATCH')
      return binding.account
    }
  }

  // Codingns retains a failed subscription probe for five seconds. Only
  // repeat the read, never a create, native prompt, or uncertain operation.
  async function liveCatalog(cli,adapterId,binding,initial) {
    let catalog=initial??await cli.models(adapterId)
    for(const delay of [5250,7500]){
      if(!transient(catalog))break
      await waitForCatalog(delay)
      await account(binding)
      catalog=await cli.models(adapterId)
    }
    must(!transient(catalog),'LIVE_CATALOG_TIMEOUT')
    must(Array.isArray(catalog?.groups) && !catalog.fallback && !catalog.nativeRefreshPending &&
      !catalog.nativeCatalogState && (adapterId !== 'codex' || catalog.officialSubscription === true), 'LIVE_CATALOG_REQUIRED')
    if(binding.account)await account(binding)
    return catalog
  }
  function transient(catalog){
    return catalog?.officialSubscription!==false&&
      (['timeout','cached'].includes(catalog?.nativeCatalogState)||
        (!catalog?.nativeCatalogState&&catalog?.nativeRefreshPending===true))
  }

  async function resolve(binding,initial) {
    const {cli} = services()
    const adapterId = adapters.get(binding?.provider)
    must(adapterId, 'PROVIDER_UNAVAILABLE')
    const effortId = binding.effort
    must(own(effortId), 'EFFORT_UNAVAILABLE')
    const accountHash = await account(binding)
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
      const catalog = await liveCatalog(cli,adapterId,binding,initial)
      choice = resolveModel(catalog.groups.flatMap(g => g.models ?? []), binding)
      must(Array.isArray(choice.efforts) && choice.efforts.includes(effortId), 'EFFORT_UNAVAILABLE')
    }
    return {adapterId, providerId, modelId:choice.id, effortId, accountHash}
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
    const w = registeredWorkspace(registry,id)
    must(own(w?.path) && w.path === path && (!sessionId || (w.sessionIds.includes(sessionId) &&
      !registry.archivedSessionIds.includes(sessionId))), 'WORKSPACE_CHANGED')
  }

  // A passive state read can come from history alone. Protect the scoped
  // model before agent/created fires and only resume the registered session.
  async function loadSession(workspaceId,path,sessionId) {
    const {models,ctl,registry} = services()
    workspace(registry,workspaceId,path,sessionId)
    await models.track(sessionId)
    workspace(registry,workspaceId,path,sessionId)
    const {agent} = await ctl.agents.resolveAgent(sessionId)
    workspace(registry,workspaceId,path,sessionId)
    must(agent?.id === sessionId && agent.session?.header?.cwd === path, 'SESSION_UNAVAILABLE')
    return agent
  }

  async function attach({workspaceId,path,sessionId,binding}) {
    await loadSession(workspaceId,path,sessionId)
    const actual = currentSelection(workspaceId,sessionId,path)
    must(actual.provider === binding.provider && actual.model === binding.model &&
      actual.effort === binding.effort, 'BINDING_CHANGED')
  }

  async function verify(sessionId, binding, fresh = false) {
    const {cli, registry} = services()
    const cached = routes.get(sessionId)
    const key = JSON.stringify(binding)
    let route = cached?.route
    if (fresh || !route || cached.key !== key) route = await resolve(binding)
    else route = {...route,accountHash:await account(binding)}
    const found = cached || registry.list().find(w => w.sessionIds.includes(sessionId))
    must(found, 'WORKSPACE_CHANGED')
    const workspaceId = cached?.workspaceId || found.id, path = cached?.path ?? registeredWorkspace(registry,workspaceId)?.path
    const agent = await loadSession(workspaceId,path,sessionId)
    must(sameBinding(cli.inspect(sessionId),route) && sameModel(agent.model.current(),route), 'BINDING_CHANGED')
    routes.set(sessionId,{workspaceId,path,route,key})
    return route
  }

  // Only an existing top-level task in this workspace can become an owner.
  // Repeat the synchronous checks inside model selection and at admission.
  function ownerHere(workspaceId,path,sessionId,view) {
    const {registry,cli} = services()
    workspace(registry,workspaceId,path,sessionId)
    const agent = get('agents').get(sessionId)
    const header = agent?.session?.header
    must(agent?.id === sessionId && header?.cwd === path, 'SESSION_UNAVAILABLE')
    const config = cli.inspect(sessionId)
    const catalog = get('historyImport'), cross = catalog?.crossProvider
    must(!header.origin && !header.parentSession && !header.isSeeded && !header.delegationDepth &&
      config && !config.parentSessionId && !config.teamId && !config.historyBinding && !config.historyReadOnly &&
      !catalog?.protectsSession?.(sessionId) && !catalog?.hasWorktree?.(sessionId) &&
      !cross?.route?.(sessionId) && !cross?.transitioning?.(sessionId), 'OWNER_PROTECTED')
    must(!config.cwd || config.cwd === path, 'WORKSPACE_CHANGED')
    if (view) {
      must(agent.session.seq === view.state.cursor + 1, 'SESSION_CHANGED')
      must(view.state.active && Array.isArray(view.state.queue) && Array.isArray(view.state.pendingInput), 'STATE_UNAVAILABLE')
      must(!activity(view.state) && agent.status !== 'running' && !cli.busy(sessionId) &&
        !cross?.recovery?.()?.[sessionId]?.main, 'SESSION_BUSY')
    }
    return {config,current:agent.model.current()}
  }

  async function loadOwner(workspaceId,sessionId) {
    const {registry,ctl} = services()
    const path = registeredWorkspace(registry,workspaceId)?.path
    must(own(sessionId), 'SESSION_UNAVAILABLE')
    workspace(registry,workspaceId,path,sessionId)
    must((await ctl.agents.resolveAgent(sessionId))?.agent?.id === sessionId, 'SESSION_UNAVAILABLE')
    return path
  }

  async function selection({workspaceId,sessionId}) {
    const path = await loadOwner(workspaceId,sessionId)
    return currentSelection(workspaceId,sessionId,path)
  }

  function currentSelection(workspaceId,sessionId,path=registeredWorkspace(services().registry,workspaceId)?.path) {
    const {config,current} = ownerHere(workspaceId,path,sessionId)
    const provider = [...adapters].find(([,id])=>id === config.adapterId)?.[0]
    must(provider, 'PROVIDER_UNAVAILABLE')
    const native = provider === 'deepseek'
    const model = config.modelId ?? (native && current?.model)
    const effort = config.effortId ?? (native && current?.reasoningEffort)
    must(own(model) && model !== 'provider-default', 'MODEL_UNAVAILABLE')
    must(own(effort), 'EFFORT_UNAVAILABLE')
    const providerId = native ? 'deepseek-account' : 'codingns-cli-' + config.adapterId
    must(current?.model === model && current.provider === providerId &&
      (!native || ((!config.providerId || config.providerId === providerId) && current.reasoningEffort === effort)),
    'BINDING_CHANGED')
    return {provider,model,effort}
  }

  function ownerIdentity(sessionId,route,expected,view,settled=false) {
    const {workspaceId,path} = routes.get(sessionId)
    const {config,current} = ownerHere(workspaceId,path,sessionId,view)
    must(sameBinding(config,route) && sameModel(current,route), 'BINDING_CHANGED')
    if (!expected.nativeHash && !settled) {
      if (view) emptyOwner(view,config)
      return null
    }
    // DeepSeek runs in the DSH session itself. CLI identity is supplied by the
    // session-binding event, persisted by Codingns4DSH before the turn finishes.
    const native = route.adapterId === 'dsh' ? route.accountHash : config.providerSessionId
    must(own(native), 'NATIVE_SESSION_CHANGED')
    const nativeHash = createHash('sha256').update(JSON.stringify([workspaceId,path,sessionId,
      route.adapterId,route.modelId,route.effortId,native])).digest('hex')
    must(!expected.nativeHash || nativeHash === expected.nativeHash, 'NATIVE_SESSION_CHANGED')
    return nativeHash
  }

  function ownerSnapshot(sessionId,view,route,expected,requestId) {
    const lastRequestId = lastInput(view).requestId ?? null
    if (requestId) must(lastRequestId === requestId, 'OWNER_STATE_CHANGED')
    else must(view.lastChange <= expected.cursor && expected.cursor <= view.state.cursor &&
      lastRequestId === expected.lastRequestId, 'OWNER_STATE_CHANGED')
    const nativeHash = ownerIdentity(sessionId,route,expected,view,!!requestId)
    return {cursor:view.state.cursor,lastRequestId,nativeHash}
  }

  function emptyOwner(view,config) {
    must(view.blank && !config.providerSessionId && !config.rawStoreRef, 'OWNER_NOT_EMPTY')
    return {cursor:view.state.cursor,lastRequestId:null,nativeHash:null}
  }

  async function ownerState({workspaceId,sessionId,binding,expected,bind=false,authorize}) {
    const {ctl,models} = services()
    const path = await loadOwner(workspaceId,sessionId)
    if (expected != null) checkpoint(expected)
    if (!expected || (bind && !expected.lastRequestId)) {
      const view = await suffix(ctl,sessionId)
      const check = () => {
        const blank = emptyOwner(view,ownerHere(workspaceId,path,sessionId,view).config)
        if (expected) must(view.lastChange <= expected.cursor && expected.cursor <= blank.cursor, 'OWNER_STATE_CHANGED')
        return blank
      }
      const blank = check()
      if (!bind) return blank
      const route = await resolve(binding)
      const {adapterId,modelId,effortId} = route
      const saved = await models.select({workspaceId,workspacePath:path,sessionId,adapterId,modelId,effortId},
        () => { check(); authorize?.() })
      must(sameBinding(saved,route), 'SELECTION_REJECTED')
      routes.set(sessionId,{workspaceId,path,route,key:JSON.stringify(binding)})
      await verify(sessionId,binding)
      const bound = await suffix(ctl,sessionId)
      return ownerSnapshot(sessionId,bound,route,{...blank,cursor:bound.state.cursor})
    }
    const route = await verify(sessionId,binding)
    must(routes.get(sessionId).workspaceId === workspaceId, 'WORKSPACE_CHANGED')
    return ownerSnapshot(sessionId,await suffix(ctl,sessionId),route,expected)
  }

  async function create({workspaceId,title,binding,opening,draft,retainDraft}) {
    const {models, registry, ctl, cli} = services()
    const route = await resolve(binding)
    const path = registeredWorkspace(registry,workspaceId)?.path
    workspace(registry, workspaceId, path)
    opening?.()
    const {sessionId} = draft??await ctl.create({workspaceId})
    must(own(sessionId), 'CREATE_FAILED')
    const authorize = () => workspace(registry, workspaceId, path, sessionId)
    authorize()
    if(!draft)await ctl.rename({sessionId,title})
    const {adapterId,modelId,effortId} = route
    await loadOwner(workspaceId,sessionId)
    const view=await suffix(ctl,sessionId)
    const cursor=draft?.cursor??view.state.cursor
    const untouched=()=>{
      ownerHere(workspaceId,path,sessionId,view)
      must(view.blank&&view.state.cursor===cursor,'SESSION_CHANGED')
    }
    const select=()=>models.select({workspaceId,workspacePath:path,sessionId,adapterId,modelId,effortId},untouched)
    let saved
    try{
      untouched()
      try{saved=await select()}catch(e){
        // The Host rechecks the catalog before changing the selection. Only
        // retry an explicit pre-selection rejection backed by a timeout.
        if(adapterId==='dsh'||e.code!=='CODINGNS_CLI_MODEL_UNAVAILABLE')throw e
        const probe=await cli.models(adapterId)
        if(!transient(probe))throw e
        const live=await resolve(binding,probe)
        must(live.modelId===modelId&&live.effortId===effortId,'BINDING_CHANGED')
        untouched()
        saved=await select()
      }
    }catch(e){
      if(['CODINGNS_CLI_MODEL_UNAVAILABLE','LIVE_CATALOG_TIMEOUT','LIVE_CATALOG_REQUIRED'].includes(e.code)){
        untouched()
        retainDraft?.({sessionId,cursor})
      }
      throw e
    }
    must(sameBinding(saved, route), 'SELECTION_REJECTED')
    routes.set(sessionId, {workspaceId,path,route,key:JSON.stringify(binding)})
    await verify(sessionId,binding)
    must(!lastInput(await suffix(ctl,sessionId)).requestId, 'OTHER_INPUT')
    return {sessionId}
  }

  async function nameOwner(sessionId,title) {
    const {ctl}=services()
    const view=await suffix(ctl,sessionId)
    if(!view.blank||activity(view.state))return
    for await(const e of history(ctl,sessionId,view.state.cursor)){
      if(e.type==='session/title'&&e.data?.title?.trim())return
    }
    if(get('agents').get(sessionId)?.session.seq===view.state.cursor+1)
      await ctl.rename({sessionId,title})
  }

  async function latest(sessionId,capture=false) {
    const {ctl,cli}=services()
    const last=lastInput(await suffix(ctl,sessionId))
    // Store only a digest of a previously established subscription thread.
    // It is used solely for a later, explicit reconciliation of this request.
    if(capture&&last.requestId&&cli.nativeReceipts===true){
      const config=cli.inspect(sessionId)
      if(own(config?.providerSessionId))last.thread=threadKey(sessionId,config)
    }
    return last
  }
  const threadKey=(id,c)=>createHash('sha256').update(JSON.stringify([id,c.adapterId,c.modelId,
    c.effortId,c.providerSessionId])).digest('hex')

  async function idle(sessionId,live=false) {
    const {ctl,cli} = services()
    const state = await ctl.state({sessionId},signal())
    if (live) {
      must(state.active && Array.isArray(state.queue) && Array.isArray(state.pendingInput), 'STATE_UNAVAILABLE')
      const agent = get('agents').get(sessionId)
      must(agent?.id === sessionId, 'SESSION_UNAVAILABLE')
      if (agent.status === 'running' || agent.session.seq !== state.cursor + 1) return false
    }
    return !activity(state) && !cli.busy(sessionId)
  }

  // The CLI can still have open tools after DSH closes the stream. Check the
  // native writer's receipt where installed. A DSH abort on its own is never
  // evidence of a stopped CLI process. Start the grace period at observation,
  // since the workflow may have been running this turn for hours.
  function corroborate(sessionId, requestId, route, view, result, managed=false) {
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
    // A generic turn error never proves non-delivery. Require a terminal,
    // matching main-channel receipt and a quiet suffix before offering to
    // recover an undelivered notification. Never expose provider error text.
    if(result.code==='TURN_ERROR'&&receipt?.phase==='not-dispatched'&&receipt.role==='main'&&
      receipt.adapterId===route.adapterId&&receipt.rpcId===requestId&&receipt.dshTurn===start.data.turn&&
      receipt.dshStartSeq===start.seq&&(receipt.openTools===0||receipt.openTools===undefined)&&
      !view.usedTool&&!view.events.some(e=>e.type==='assistant/message')&&!activity(view.state)){
      if(get('codingNsSidechat').busy(sessionId)||get('agents').get(sessionId)?.session.seq!==view.state.cursor+1)
        return {status:'running'}
      const error=view.events.at(-1)?.data.reason?.error
      const rejected=route.adapterId==='antigravity'&&error?.code==='PROVIDER_ERROR'&&
        typeof error.message==='string'&&error.message.trimEnd().endsWith('Unknown model ID: '+route.modelId)
      settling.delete(sessionId)
      return {status:'failed',code:rejected?'NATIVE_MODEL_REJECTED':'TURN_NOT_DISPATCHED',undelivered:true}
    }
    if ((!receipt && result.status !== 'cancelled' && !(managed && supported && (result.status==='completed'||result.code==='MISSING_FINAL_ANSWER'))) || (receipt && !receipt.openTools &&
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
    if(managed&&supported&&typeof cross.reconcileWorkflow==='function'&&
        (result.status==='completed'||result.code==='MISSING_FINAL_ANSWER')&&
        (!receipt||['running','accepted','uncertain','completed','dispatching'].includes(receipt.phase)))
      unknown.retryable=true
    if (!receipt && result.status === 'cancelled') {
      const reason = supported ? '未查到本次请求的原生回执' : '当前会话的原生回执通道不可用'
      unknown.detail = 'DSH 回合已中断，' + reason + '。重试前请核实原生进程和工具已停止，并检查文件变更。'
    }
    return unknown
  }

  // A selection is not proof of which model executed the request. A manual
  // check can resolve this one conflict only with matching independent facts.
  function reconcileSelection(sessionId,requestId,route,view,prompt,prior) {
    const {cli}=services()
    const {state,events,user}=view
    if(!prior||!own(prompt)||!route||route.adapterId==='dsh'||cli.nativeReceipts!==true||
      activity(state)||!state.active||!Array.isArray(state.queue)||!Array.isArray(state.pendingInput))return
    const start=events[0]
    const selected=events.filter(e=>e.type==='model/selection'&&e.seq>user.seq)
    const last=selected.at(-1)
    if(!last||!sameModel(last.data,route)||!events.some(e=>e.type==='request/header'&&e.seq>user.seq&&
      e.seq<selected[0].seq)||events.some(e=>e.type==='agent/inbox/spliced'&&e.seq>user.seq))return
    const config=cli.inspect(sessionId)
    if(!own(config?.providerSessionId)||threadKey(sessionId,config)!==prior||!sameBinding(config,route)||
      !sameModel(get('agents')?.get(sessionId)?.model.current(),route))return
    const cross=get('historyImport')?.crossProvider
    if(!cross?.supports?.(sessionId))return
    const receipt=cross.receipt(sessionId,{rpcId:requestId})
    if(receipt?.phase!=='completed'||receipt.openTools!==0||receipt.role!=='main'||!own(receipt.requestId)||
       receipt.adapterId!==route.adapterId||receipt.rpcId!==requestId||receipt.dshMessageId!==user.data.id||
       receipt.dshTurn!==start.data.turn||receipt.dshStartSeq!==start.seq||
       (receipt.nativeSessionId!=null&&receipt.nativeSessionId!==config.providerSessionId)||
       (receipt.model!=null&&receipt.model!==route.modelId))return
    const verified=classify({...view,events:events.filter(e=>e.type!=='model/selection')},requestId,route,prompt)
    if(verified.status==='completed'&&!verified.executionIssue)
      return {...verified,reconciled:{turn:receipt.dshTurn,cursor:state.cursor,changes:selected.length}}
  }

  function planService(sessionId) {
    const agent=get('agents')?.get(sessionId)
    const service=planController(ctx,agent)
    must(agent&&typeof service?.get==='function'&&typeof service.set==='function','NATIVE_PLAN_UNAVAILABLE')
    const state=service.get(agent)
    must(typeof state?.active==='boolean'&&state.pending===undefined,'NATIVE_PLAN_PENDING')
    return {agent,service,active:state.active}
  }

  // Same native service as /plan. Never queue a future switch under an
  // executing worker, and never accept the UI's optimistic mode as evidence.
  function planMatches(sessionId,active,nativeHash) {
    try {
      const route=routes.get(sessionId)?.route
      const actual=planService(sessionId)
      if(actual.active!==active||!route||(!active&&!nativeHash))return false
      if(nativeHash)ownerIdentity(sessionId,route,{nativeHash})
      return true
    } catch { return false }
  }
  function selectPlan(sessionId,route,active,nativeHash){
    const {agent,service,active:before}=planService(sessionId)
    if(route.adapterId!=='dsh')must(services().models.workflowPlan===1,'WORKFLOW_PLAN_ADAPTER_REQUIRED')
    must(typeof active==='boolean'&&(active||nativeHash),'NATIVE_SESSION_CHANGED')
    if(nativeHash)ownerIdentity(sessionId,route,{nativeHash})
    else must(!services().cli.inspect(sessionId)?.providerSessionId,'NATIVE_SESSION_CHANGED')
    if(before!==active){
      must(agent.status!=='running','SESSION_BUSY')
      must(service.set(agent,active)==='committed','NATIVE_PLAN_NOT_COMMITTED')
    }
    must(planMatches(sessionId,active,nativeHash),'NATIVE_PLAN_CHANGED')
  }

  // Re-open only the original terminal request. A missing *answer* on an
  // otherwise completed ACP turn is distinct from an unconfirmed process.
  async function recheck(sessionId,requestId,route,view,result,wf) {
    const {cli}=services(),cross=get('historyImport')?.crossProvider
    const {events,user,state}=view, start=events[0]
    const pending={status:'unknown',code:'NATIVE_RECEIPT_UNCONFIRMED',retryable:true}
    if(!route||route.adapterId==='dsh'||!cross?.supports?.(sessionId)||cli.nativeReceipts!==true||
        typeof cross.reconcileWorkflow!=='function'||!own(user?.data.id)||!state.active||
        !Array.isArray(state.queue)||!Array.isArray(state.pendingInput))return conflict('RECEIPT_VERIFIER_UNAVAILABLE')
    function unchanged(){
      const config=cli.inspect(sessionId),agent=get('agents')?.get(sessionId)
      if(wf.signal?.aborted||!wf.check()||activity(state)||agent?.session.seq!==state.cursor+1||agent.status!=='idle'||
        cli.busy(sessionId)||!sameBinding(config,route)||!own(config.providerSessionId)||
        !sameModel(agent.model.current(),route)||wf.thread&&threadKey(sessionId,config)!==wf.thread||
        wf.plan!==undefined&&!planMatches(sessionId,wf.plan,wf.nativeHash))return false
      return true
    }
    if(!unchanged())return conflict('SESSION_CHANGED')
    const ref={rpcId:requestId,dshTurn:start.data.turn,dshStartSeq:start.seq,dshMessageId:user.data.id,
      adapterId:route.adapterId,model:route.modelId,effort:route.effortId,readOnly:wf.readOnly===true,check:unchanged}
    let answer
    try{answer=await cross.reconcileWorkflow(sessionId,ref,wf.signal)}
    catch{return pending}
    if(!unchanged())return conflict('SESSION_CHANGED')
    if(answer?.pending!==false||answer.status!=='completed')return pending
    const receipt=cross.receipt(sessionId,{rpcId:requestId})
    if(receipt?.phase!=='completed'||receipt.nativeSessionId&&receipt.nativeSessionId!==cli.inspect(sessionId).providerSessionId||
      (receipt.openTools??0)!==0||receipt.role!=='main'||!own(receipt.requestId)||
      ['rpcId','dshTurn','dshStartSeq','dshMessageId','adapterId'].some(k=>receipt[k]!==ref[k]))
      return conflict('NATIVE_RECEIPT_MISMATCH')
    return {...result,verified:true}
  }

  // An observed composer input can be rewritten by translation or include
  // attachments. Use its text only to prove non-delivery, never to verify
  // an answer. A gap in the filtered suffix could hide a step or tool event.
  function refusedOwner(sessionId,requestId,route,view,prompt) {
    if (!route || !own(prompt) || view.state.running!==false || !refusedClaim(view,requestId,prompt)) return false
    const tail=view.events.slice(-5)
    const [previous,put,start]=tail
    if (tail.length!==5 || previous.type!=='turn/end' || !Number.isSafeInteger(start.data.turn) ||
        previous.data.turn!==start.data.turn-1 || tail.some((e,i)=>e.seq!==view.state.cursor-4+i)) return false
    const cross=get('historyImport')?.crossProvider
    if (cross?.supports?.(sessionId)!==true ||
        cross.receipt(sessionId,{rpcId:requestId,dshMessageId:put.data.inserted[0].id})!==null ||
        cross.receipt(sessionId,{dshTurn:start.data.turn})!==null) return false
    const {workspaceId,path}=routes.get(sessionId)
    const {config,current}=ownerHere(workspaceId,path,sessionId,view)
    return get('agents').get(sessionId)?.status==='idle' && sameBinding(config,route) && sameModel(current,route)
  }

  async function inspect(sessionId, requestId, binding, prompt, ownerState, workflow={}) {
    const ids = {sessionId,requestId}
    try {
      const {ctl,cli} = services()
      if (ownerState !== undefined) {
        checkpoint(ownerState)
        must(binding && own(prompt) && requestId !== ownerState.lastRequestId, 'OWNER_STATE_CHANGED')
      }
      const route = binding ? await verify(sessionId,binding) : routes.get(sessionId)?.route
      const view = await suffix(ctl,sessionId,route?.adapterId === 'codex')
      if (ownerState) ownerIdentity(sessionId,route,ownerState)
      let result = classify(view,requestId,route,prompt)
      if (workflow.managed===true && !ownerState && prompt===undefined && result.status==='unknown' &&
          refusedOwner(sessionId,requestId,route,view,workflow.observedOwnerPrompt))
        return {...ids,status:'failed',code:'ADMISSION_BLOCKED',undelivered:true}
      if(workflow.explicit===true&&!ownerState&&result.code==='MODEL_CHANGED')
        result=reconcileSelection(sessionId,requestId,route,view,prompt,workflow.thread)??result
      if (result.status === 'completed') {
        // A new prompt or selection can land while a long page is read.
        // Re-read its suffix on the next poll before accepting an old answer.
        if (cli.busy(sessionId) || get('agents')?.get(sessionId)?.session.seq !== view.state.cursor + 1)
          return {...ids,status:'running'}
        if (route && !sameBinding(cli.inspect(sessionId),route)) return {...ids,...conflict('BINDING_CHANGED')}
      }
      const receipt = workflow.check&&(result.status==='completed'||result.code==='MISSING_FINAL_ANSWER')
        ? await recheck(sessionId,requestId,route,view,result,workflow)
        : corroborate(sessionId,requestId,route,view,result,workflow.managed===true)
      if (ownerState && ['completed','cancelled','failed'].includes(receipt.status)) {
        await ownerPrefix(ctl,sessionId,view,ownerState,requestId,prompt)
        if (cli.busy(sessionId) || get('agents')?.get(sessionId)?.session.seq !== view.state.cursor + 1)
          return {...ids,status:'running'}
        receipt.ownerState = ownerSnapshot(sessionId,view,route,ownerState,requestId)
      }
      if(workflow.plan!==undefined&&receipt.status==='completed'){
        must(planMatches(sessionId,workflow.plan,workflow.nativeHash),'NATIVE_PLAN_CHANGED')
        receipt.nativeHash=ownerIdentity(sessionId,route,{nativeHash:workflow.nativeHash},view,true)
        const cross=get('historyImport')?.crossProvider
        const native=cross?.supports?.(sessionId)?cross.receipt(sessionId,{rpcId:requestId}):null
        if(native?.nativeSessionId)must(native.nativeSessionId===cli.inspect(sessionId)?.providerSessionId,'NATIVE_RECEIPT_MISMATCH')
      }
      return {...ids,...receipt}
    } catch (error) {
      return {...ids,...conflict(error?.code || 'INSPECTION_FAILED')}
    }
  }

  // This is a ceiling on delegated work. The native permission policy keeps
  // applying independently to every actual file or shell operation.
  function authority(sessionId) {
    const {models,cli} = services()
    must(models.workflowTools === 1, 'WORKFLOW_TOOLS_REQUIRED')
    const agent = get('agents').get(sessionId)
    const config = cli.inspect(sessionId)
    must(agent && config,'SESSION_UNAVAILABLE')
    const preset = get('permissionPresets')?.current(agent.session)
    const sandbox = get('sandboxPolicy')?.resolve?.({session:agent.session})?.mode
    const writable = ['workspace-write','danger-full-access'].includes(sandbox) && preset !== 'read-only'
    const approval = get('approval')
    const policy = approval?.overrideOf?.(agent.session) ?? approval?.config?.policy
    const full = preset === 'danger-full-access' && sandbox === preset && policy === 'never' &&
      (config.adapterId === 'dsh' || config.nativeApprovalMode === 'full-access')
    return {write:writable && config.nativeApprovalMode !== 'read-only',preset,full}
  }

  function prepare(sessionId,readOnly,allowFull=false) {
    const session = get('agents').get(sessionId)?.session
    must(session,'SESSION_UNAVAILABLE')
    const presets = get('permissionPresets')
    if (readOnly && presets?.names?.includes('read-only') && presets.current(session) !== 'read-only')
      presets.set(session,'read-only')
    if (readOnly) return
    // Session creation can inherit a more permissive project default than the
    // coordinator. Only reduce that default. Never grant a worker more access.
    const own = authority(sessionId)
    must(own.write,'WORKER_READ_ONLY')
    if (!allowFull && own.preset === 'danger-full-access') {
      must(presets?.names?.includes('workspace-write'),'WORKER_PERMISSION_UNAVAILABLE')
      presets.set(session,'workspace-write')
      const actual = authority(sessionId)
      must(actual.write && actual.preset === 'workspace-write' && !actual.full,'WORKER_PERMISSION_UNAVAILABLE')
    }
  }

  async function send({sessionId,requestId,prompt,binding,authorize,beforePlan,previousRequestId,ownerState,attachments=[],plan,nativeHash}) {
    must(own(requestId) && own(prompt), 'INVALID_PROMPT')
    if (ownerState !== undefined) {
      checkpoint(ownerState)
      must(ownerState.lastRequestId !== requestId &&
        (previousRequestId === undefined || previousRequestId === ownerState.lastRequestId), 'OWNER_STATE_CHANGED')
    }
    const {ctl,cli} = services()
    const route = await verify(sessionId,binding,true)
    const view = await suffix(ctl,sessionId)
    const last = lastInput(view)
    if (last.requestId === requestId) {
      must(last.text === prompt, 'REQUEST_ID_REUSED')
      if (ownerState) ownerIdentity(sessionId,route,ownerState)
      return {accepted:true}
    }
    must(previousRequestId === undefined || (last.requestId ?? null) === previousRequestId, 'OTHER_INPUT')
    must(!activity(view.state) && !cli.busy(sessionId), 'SESSION_BUSY')
    must(sameBinding(cli.inspect(sessionId),route), 'BINDING_CHANGED')
    must(get('agents')?.get(sessionId)?.session.seq === view.state.cursor + 1, 'SESSION_CHANGED')
    if (ownerState) ownerSnapshot(sessionId,view,route,ownerState)
    if(plan!==undefined){
      beforePlan?.()
      selectPlan(sessionId,route,plan,nativeHash)
    }
    authorize?.()
    const result = await ctl.prompt({sessionId,requestId,mode:'queue',
      content:[{type:'text',text:prompt},...attachments],clientTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone},signal())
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
  return {preflight, selection, currentSelection, attach, authority, prepare, planMatches, ownerState, nameOwner, create, send, inspect, latest, idle, cancel}
}
