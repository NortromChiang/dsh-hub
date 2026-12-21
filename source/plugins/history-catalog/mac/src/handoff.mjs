// A pending transition belongs to the host, never the lifetime of a tab or HTTP request.
// There is no model dispatch here. A successful transition only changes the next writer.
import { transitionGuard } from './transition-guard.mjs'
import { readCheckpoint, followSnapshot } from './cross-snapshot.mjs'

function check(ok) {
  if (!ok) throw new Error('Transfer state requires verification')
}

function sameIdentity(a,b) {
  return ['adapterId','accountScope','storeId','provider','identity','hostId','workspaceId','cwd']
    .every(k => a[k] === b[k])
}

// A failed *terminal* turn (for example, exhausted quota) may be handed
// off, provided the independent receipt, tool, queue and ownership checks pass.
const settled = new Set(['completed','aborted','interrupted','max-tokens','error','failed','blocked'])

function impediment(checkpoint) {
  if (!settled.has(checkpoint.terminal)) return '原会话没有可确认的终态，请检查最后一轮。'
  if (checkpoint.queued) return '原会话仍有未处理的队列消息。'
  if (checkpoint.openTools) return checkpoint.toolSummary?.unresolved
    ? '原会话工具缺少结束回执，请核对工具和进程。' : '原会话还有待处理的审批。'
}
const blocked = reason => ({ status:'blocked', reason })
const waitingFor = reason => ({ status:'waiting', reason })
const verification = '请核对原订阅、接手账号与工作区，撤销交接后再试。'


export function handoffs({ store, getService, hasActivity, persistence, authorize, targetFor, modelsFor,
  choices, provider, waitIdle, switching, waiting, live, mainPendingReason }) {
  const timers = new Map()
  const checking = new Map()
  const lifetime = new AbortController()
  const { signal } = lifetime
  const guard = transitionGuard(getService, id => store.transition(id), hasActivity)
  const agent = id => getService('agents')?.get(id)

  // Stop only the exact live turn seen at selection, without cancelling approvals,
  // another window's queue or a later goal/schedule continuation.
  function turnToken(id) {
    const liveAgent = agent(id)
    if (liveAgent?.status !== 'running' || !liveAgent.session?.snapshotEvents) return null
    const start = liveAgent.session.snapshotEvents().findLast(e=>e.type==='turn/start' || e.type==='turn/end')
    return start?.type === 'turn/start' ? start.seq : null
  }
  function canStop(id,job) {
    const current = agent(id)
    const start = job.intent.turn
    if (!Number.isSafeInteger(start) || job.status !== 'waiting' || !getService('sessionController')?.cancel ||
        current?.status !== 'running' || current.inbox.nextStep.length || current.inbox.nextTurn.length ||
        !current.session?.snapshotEvents) return false
    const events = current.session.snapshotEvents(start)
    if (events[0]?.type !== 'turn/start' || events[0].seq !== start) return false
    const approvals = new Set()
    for (const event of events) {
      if (event.type === 'turn/end' || (event.type === 'turn/start' && event.seq !== start)) return false
      if (event.type === 'approval/asked') approvals.add(event.data.id)
      if (event.type === 'approval/decided') approvals.delete(event.data.id)
    }
    return approvals.size === 0
  }
  function defer(id, ms = 900) {
    if (signal.aborted || timers.has(id)) return
    const timer = setTimeout(() => {
      timers.delete(id)
      void evaluate(id).catch(() => {}) // state is persisted for the next query
    }, ms)
    timer.unref()
    timers.set(id, timer)
  }
  function release(id) {
    clearTimeout(timers.get(id))
    timers.delete(id)
    guard.release(id)
  }
  async function resolve(scope, input) {
    const config = scope.project.crossProvider[input.target]
    check(config && ['codex','antigravity','deepseek'].includes(input.target))
    check(input.target !== scope.route.adapterId)
    if (input.target === 'deepseek') check(provider().supportsNative && getService('crossDeepSeek')?.run)
    const [catalog, source, destination] = await Promise.all([
      modelsFor(input.target, config), targetFor(scope,scope.route.adapterId,true), targetFor(scope,input.target,true),
    ])
    const model = catalog.find(item => item.id === input.model)
    check(model && (input.effortId === undefined || model.efforts.includes(input.effortId)))
    const target = { ...destination, model: model.id, effortId: input.effortId }
    return { source, target, contextWindow: model.contextWindow }
  }
  async function commit(job) {
    const { task:id, epoch, request, intent } = job
    const current = () => !signal.aborted && store.transition(id)?.request === request
    const busy = () => guard.busy(id) || live.has(id) || waiting.has(id) || switching.has(id)
    guard.hold(id)
    if (busy()) {
      const currentAgent = agent(id)
      if (currentAgent?.inbox.nextTurn.length || currentAgent?.inbox.nextStep.length) return waitingFor('正在等待原会话处理队列消息。')
      if (currentAgent?.status === 'idle' && getService('goals')?.get(currentAgent)?.phase === 'active')
        return waitingFor('原会话的目标仍在运行。')
      return 'waiting'
    }
    if (store.hasPending(id)) return blocked(mainPendingReason(store.pending(id)))
    const scope = await authorize(id)
    check(scope.epoch === epoch && intent.projectId === scope.project.projectId)
    const at = () => {
      const settings = store.setting(scope,'pins')
      check(settings.revision === (intent.contextRevision ?? 0))
      return readCheckpoint(persistence,id,scope.workspacePath??scope.cwd,{signal,follow:true,pins:settings.value})
    }
    const before = await at()
    if (before.running) return 'waiting'
    const obstacle = impediment(before)
    if (obstacle) return blocked(obstacle)
    if (!current() || busy()) return 'waiting'
    check(store.change(id,epoch,request,'checking'))
    const { source, target, contextWindow } = await resolve(scope,intent)
    check(sameIdentity(source,intent.source) && sameIdentity(target,intent.destination))
    if (intent.source.nativeSessionId) check(source.nativeSessionId === intent.source.nativeSessionId)
    if (!current() || busy()) return 'waiting'
    switching.add(id)
    try {
      if (!await provider().prepareHandoff(id,target.adapterId)) return waitingFor('正在等待原订阅释放当前会话。')
      if (!current()) return 'waiting'
      if (store.hasPending(id)) return blocked(mainPendingReason(store.pending(id)))
      if (!await waitIdle(scope,source,signal)) return blocked('原订阅尚未确认空闲，请核对原会话的活动。')
      if (!await waitIdle(scope,target,signal)) return blocked('接手订阅尚未确认空闲，请核对接手会话的活动。')
      const fresh = await authorize(id)
      check(fresh.cwd===scope.cwd && fresh.epoch === epoch && fresh.project === scope.project)
      const [from,to] = await Promise.all([targetFor(fresh,source.adapterId,true),targetFor(fresh,target.adapterId,true)])
      check(sameIdentity(from,source) && sameIdentity(to,target) && from.nativeSessionId === source.nativeSessionId
        && to.nativeSessionId === target.nativeSessionId)
      const committed = current() && await guard.exclusive(id, async valid => {
        const latest = await at()
        if (!current() || !valid() || latest.cursor !== before.cursor || latest.running ||
            impediment(latest) || live.has(id) || store.hasPending(id) || provider().busy?.(id)) return false
        check(store.setting(scope,'pins').revision === (intent.contextRevision ?? 0))
        const {snapshot,truncated} = followSnapshot(latest,[],{contextWindow})
        const origin = epoch === 0 ? {...fresh.origin, ...source} : fresh.origin
        const next = {...target, origin, epoch:epoch+1, truncated}
        // Nothing can run between the last lock check, the durable generation CAS
        // and publication to the active DSH model selector.
        store.transfer(id,epoch,request,next,snapshot,true)
        provider().select(id)
        return true
      })
      return committed ? 'committed' : waitingFor('正在等待原会话停止活动，请核对定时投递和其他窗口。')
    } finally { switching.delete(id) }
  }
  function evaluate(id) {
    if (checking.has(id)) return checking.get(id)
    if (signal.aborted) return Promise.resolve()
    const job = store.transition(id)
    if (!job || job.status === 'blocked') return Promise.resolve()
    const operation = commit(job).catch(() => blocked(verification)).then(result => {
      if (signal.aborted) return
      const active = store.transition(id)
      if (!active) return release(id)
      if (active.request !== job.request) return defer(id)
      const status = result.status ?? result
      if (status !== 'committed') store.change(id,job.epoch,job.request,status,result.reason)
      if (status === 'waiting') defer(id)
    }).finally(() => checking.delete(id))
    checking.set(id,operation)
    return operation
  }
  async function state(scope,models) {
    const { sessionId:id, epoch, route } = scope
    const targets = models ? await choices(scope.project,scope,true) : undefined
    const running = agent(id) ? agent(id).status !== 'idle' : (await readCheckpoint(persistence,id,scope.workspacePath??scope.cwd,{signal})).running
    const job = store.transition(id)
    const intent = job?.intent
    if ((store.current(id)?.epoch ?? 0) !== epoch) return state(await authorize(id),models)
    const pending=store.hasPending(id) && !live.has(id)
    return { owner:route.adapterId, model:route.model, epoch, running, pending,
      ...(pending ? {pendingReason:mainPendingReason(store.pending(id))} : {}),
      ...(route.effortId ? {effortId:route.effortId} : {}),
      ...(targets ? {targets} : {}), ...(route.truncated ? {truncated:true} : {}),
      ...(job ? {transition:{requestId:job.request,target:intent.target,model:intent.model,
        ...(intent.effortId ? {effortId:intent.effortId} : {}),...(intent.reason ? {reason:intent.reason} : {}),status:job.status,canStop:canStop(id,job)}} : {}) }
  }
  async function request(scope, body, clientSignal) {
    const { sessionId:id, epoch } = scope
    if (body.action === 'cross-state') return state(scope,body.models === true)
    const {requestId:rid,target,model,effortId} = body
    const job = store.transition(id)
    if (body.action === 'cross-stop') {
      check(epoch === body.epoch && job?.request === rid && job.epoch === epoch && canStop(id,job))
      check(getService('sessionController').cancel({sessionId:id}).accepted)
    } else if (body.action === 'cross-cancel') {
      check(epoch === body.epoch && job?.request === rid && job.epoch === epoch)
      check(store.change(id,epoch,rid,'cancelled'))
      release(id)
    } else if (job) {
      check(job.request === rid && job.epoch === body.epoch && job.intent.target === target &&
        job.intent.model === model && job.intent.effortId === effortId)
    } else if (store.segment(rid)) {
      const prior = store.segment(rid)
      check(prior.epoch === epoch && prior.task === id && epoch === body.epoch+1 &&
        scope.route.adapterId === target && scope.route.model === model)
    } else {
      check(epoch === body.epoch && !waiting.has(id) && !switching.has(id))
      check(!store.hasPending(id) || live.has(id))
      const turn = turnToken(id)
      const {source,target:destination} = await resolve(scope,body)
      clientSignal.throwIfAborted()
      check(!signal.aborted && !waiting.has(id) && !switching.has(id))
      const contextRevision=store.setting(scope,'pins').revision
      store.schedule(id,epoch,rid,{projectId:scope.project.projectId,source,destination,target,model,effortId,turn,contextRevision})
      try { guard.hold(id) } catch (error) {
        store.change(id,epoch,rid,'cancelled')
        throw error
      }
      await evaluate(id)
    }
    return state(await authorize(id),false)
  }
  for (const id of store.recoverable()) {
    guard.hold(id)
    defer(id,1500)
  }
  return {
    request,
    attach(agent) { guard.hold(agent.id,agent) },
    wake(id) { if (store.transition(id)) defer(id,50) },
    close() {
      lifetime.abort()
      for (const id of timers.keys()) release(id)
      guard.close()
    },
  }
}
