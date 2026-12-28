import {desktopStopTracker,planExitTracker,closeInterruptedSchedule} from './stop-proof.mjs'
import { workflowReconciler } from './workflow-receipt.mjs'
import { isCommandId } from './codex-commands.mjs'
import { executionRoot } from './worktree-access.mjs'
import { execution, dispatchContext, phaseOf, publicReceipt, planDigest } from './execution.mjs'
import { sideInput, withCliImages } from './side-input.mjs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { authorizedWorkspace } from './access.mjs'
import { readCheckpoint, shareCheckpoint, followSnapshot, bookmark } from './cross-snapshot.mjs'
import { handoffs } from './handoff.mjs'
import { accountIdentity } from './deepseek.mjs'
import { openCrossStore } from './cross-store.mjs'

const vendor = { codex: 'codex', antigravity: 'agy' }
const isCli = id => Object.hasOwn(vendor, id)
const modelName = /^[a-zA-Z0-9._-]{1,128}$/u
const hostStartedBefore = Date.now() - process.uptime()*1000 - 1000
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu

function verify(condition) {
  if (!condition) throw new Error('Cross-provider binding unavailable')
}

export function createCrossProvider({ configured, importer, binding, persistence, getWorkspace, isLocal, getService, hasActivity }) {
  const projects = configured.projects.filter(project => project.crossProvider)
  if (!projects.length) return null
  const store = openCrossStore(join(dirname(configured.importStatePath), 'cross-provider.sqlite'))
  const waiting = new Set()
  const switching = new Set()
  // A driver must durably enter dispatching before writing its request. A
  // preparing row from a dead process therefore proves it never sent one.
  for (const {task,role,request} of store.unresolved()) {
    if (role!=='main' && role!=='side') continue
    const event=store.receipt(task,request)
    if (!event?.authoritative || event.phase!=='preparing' || event.dispatched || event.accepted ||
      !Number.isSafeInteger(event.processId) || event.processId<=0) continue
    try { process.kill(event.processId,0); continue }
    catch (error) { if(error.code!=='ESRCH') continue }
    try {
      store.record({...event,status:'error',phase:'not-dispatched',completedAt:Date.now()},null,true)
    } catch { /* Another Host may already have settled this request. */ }
  }
  const live = new Set()
  const sideLive = new Set()
  const provider = () => getService('codingNsSidechat')
  const source = adapterId => configured.sources.find(item => item.adapter.hint?.vendor === vendor[adapterId])?.adapter

  function projectFor(sessionId) {
    const scope = importer.sideScope(sessionId)
    if (scope) return projects.find(project => project.projectId === scope.projectId)
    if (importer.protectsSession(sessionId)) return null
    return projects.find(project => getWorkspace(project.workspaceId)?.sessionIds.includes(sessionId))
  }

  async function authorize(sessionId) {
    const project = projectFor(sessionId)
    verify(project && isLocal() && provider()?.askSubscription)
    const workspace = await authorizedWorkspace(project, getWorkspace)
    verify(workspace?.sessionIds.includes(sessionId))
    const cwd=await executionRoot(getService,sessionId,workspace.path)
    let origin = await binding.inspect(sessionId)
    if (origin) {
      verify(cwd===workspace.path && origin.sessionId === sessionId && origin.projectId === project.projectId
        && origin.workspaceId === project.workspaceId && origin.cwd === workspace.path && origin.hostId === project.hostId)
      verify(importer.sideScope(sessionId)?.entryKey === origin.entryKey)
    } else {
      verify(!importer.protectsSession(sessionId))
      const current = store.current(sessionId)
      const launched = provider().inspect(sessionId)
      verify(!launched.cwd || launched.cwd === cwd || launched.adapterId==='dsh' && launched.cwd===workspace.path)
      const isDeepSeek = launched.adapterId === 'dsh' && project.crossProvider.deepseek?.provider
        && launched.providerId === project.crossProvider.deepseek.provider
      origin = current?.target.origin ?? {
        adapterId: isDeepSeek ? 'deepseek' : launched.adapterId,
        nativeSessionId: launched.providerSessionId, model: launched.modelId,
        effortId: launched.effortId, projectId: project.projectId,
        ...(isDeepSeek ? { provider: launched.providerId } : {}),
        cwd, hostId: project.hostId, workspaceId: project.workspaceId, sessionId,
      }
      verify((origin.adapterId === 'deepseek' || isCli(origin.adapterId) && origin.nativeSessionId) && origin.cwd === cwd)
    }
    const active = store.current(sessionId)
    const route = active?.target ?? { ...origin, epoch: 0 }
    verify(route.cwd === cwd && route.workspaceId === project.workspaceId && route.hostId === project.hostId)
    verify(project.crossProvider[route.adapterId]?.model && typeof route.model === 'string' && modelName.test(route.model))
    return { project, origin, route, sessionId, epoch: route.epoch, cwd, workspacePath:workspace.path }
  }

  async function targetFor(scope, adapterId, pin = false) {
    const { project, origin, sessionId, epoch, cwd } = scope
    const config = project.crossProvider[adapterId]
    verify(config && typeof config.model === 'string' && modelName.test(config.model))
    const current = scope.route.adapterId === adapterId ? scope.route : undefined
    const base = { adapterId, model: current?.model ?? config.model, epoch, cwd, workspaceId: project.workspaceId, hostId: project.hostId }
    if (adapterId === 'deepseek') {
      verify(['deepseek-account', 'deepseek-official'].includes(config.provider) && config.accountScope && getService('crossDeepSeek')?.ask)
      const prior = current ?? (origin.adapterId === adapterId ? origin : store.prior(sessionId,adapterId))
      if (prior) verify(prior.cwd===cwd)
      if (prior?.accountScope) verify(prior.accountScope === config.accountScope && prior.provider === config.provider)
      const account = config.provider === 'deepseek-account' && getService('deepseekAccount')
      let identity
      if (account && (pin || prior?.identity)) {
        identity = await accountIdentity(account)
        if (prior?.identity) verify(identity === prior.identity)
      } else if (prior?.identity || (pin && config.provider === 'deepseek-account' && getService('agents'))) {
        throw new Error('Account verification unavailable')
      }
      return { ...base, ...(identity ? { identity } : {}), provider: config.provider, accountScope: config.accountScope, storeId: config.provider }
    }
    verify(isCli(adapterId))
    const identity = await source(adapterId).identity()
    verify(identity.accountScope && identity.storeId && identity.hostId === project.hostId)
    const prior = current ?? (origin.adapterId === adapterId ? origin : store.prior(sessionId, adapterId))
    if (prior) verify(prior.cwd===cwd)
    if (prior?.accountScope) verify(identity.accountScope === prior.accountScope && identity.storeId === prior.storeId)
    if (config.accountScope) verify(config.accountScope === identity.accountScope)
    if (prior?.model) verify(modelName.test(prior.model))
    return { ...base, model: prior?.model ?? config.model, accountScope: identity.accountScope, storeId: identity.storeId,
      ...(prior?.effortId ? { effortId: prior.effortId } : !prior?.nativeSessionId && config.effort ? { effortId: config.effort } : {}),
      ...(prior?.nativeSessionId ? { nativeSessionId: prior.nativeSessionId } : {}) }
  }

  // A model choice is local to a side question. Never mutate the main route or
  // pass a client-supplied account, native session, or arbitrary provider to it.
  async function modelsFor(adapterId, config) {
    let entries
    if (isCli(adapterId) && provider()?.models) {
      const catalog = await provider().models(adapterId)
      entries = catalog?.groups?.flatMap(group => group.models ?? []) ?? []
    } else if (adapterId === 'deepseek' && getService('llm')?.listModels) {
      verify(['deepseek-account', 'deepseek-official'].includes(config.provider) && config.accountScope)
      // The account provider intentionally offers no models while signed out.
      // Never fall back to an API-key route or guess a model in that case.
      entries = await getService('llm').listModels(config.provider)
    } else {
      // Older bridge versions can only authorize the configured model.
      entries = [{ id: config.model, efforts: config.effort ? [config.effort] : [] }]
    }
    const models = new Map()
    for (const entry of entries) {
      const id = entry?.id
      if (typeof id !== 'string' || !modelName.test(id) || id === 'provider-default'
        || entry.source === 'magpie' || models.has(id)) continue
      const efforts = Array.isArray(entry.efforts)
        ? entry.efforts.filter(value => typeof value === 'string' && modelName.test(value)) : []
      const label = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id
      const contextWindow = entry.contextWindow
      models.set(id, { id, label, efforts, ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}) })
    }
    return [...models.values()]
  }

  async function choices(project, scope, includeModels) {
    return Promise.all(Object.entries(project.crossProvider)
      .filter(([key, config]) => (isCli(key) || key === 'deepseek' && getService('crossDeepSeek')?.ask)
        && config?.model && modelName.test(config.model))
      .map(async ([adapterId, item]) => {
        const history = scope && (adapterId === scope.origin.adapterId ? scope.origin : store.prior(scope.sessionId, adapterId))
        const target = { adapterId, model: scope?.route?.adapterId === adapterId ? scope.route.model : history?.model ?? item.model,
          effortId: scope?.route?.adapterId === adapterId ? scope.route.effortId : history?.effortId,
          provider: item.provider, fullAccess: isCli(adapterId) || getService('crossDeepSeek')?.canRunSide?.() === true, projectRead: isCli(adapterId) && process.platform === 'linux',
          canTakeOver: isCli(adapterId) || Boolean(provider().supportsNative && getService('crossDeepSeek')?.run) }
        // One unavailable CLI must not block questions to another subscription.
        if (includeModels) {
          target.models = await modelsFor(adapterId, item).catch(() => [])
          if (!target.models.length && adapterId === 'deepseek' && item.provider === 'deepseek-account') {
            try {
              const state = await getService('deepseekAccount')?.getState()
              if (state?.status === 'signed-out') target.signInRequired = true
            } catch { /* No account status is exposed when its service is unavailable. */ }
          }
        }
        return target
      }))
  }

  async function idleTarget(scope, target) {
    if (!target.nativeSessionId) return true
    if (target.adapterId === scope.origin.adapterId && scope.origin.entryKey) {
      return importer.verifyContinuation(scope.origin)
    }
    const adapter = source(target.adapterId)
    if (target.adapterId === 'antigravity') return adapter.checkSegment(target)
    const readiness = await adapter.verifyContinuation({
      nativeId: target.nativeSessionId, cwd: target.cwd, accountScope: target.accountScope,
    })
    return readiness.mode === 'continue'
  }

  // ACP can announce completion slightly before the CLI inventory goes idle.
  // A timeout is never a successful handoff.
  async function waitIdle(scope, target, signal) {
    for (let attempt = 0; ; attempt++) {
      if (await idleTarget(scope, target)) return true
      if (target.adapterId !== 'antigravity' || attempt === 3) return false
      await delay(500, undefined, { signal })
    }
  }

  async function counterReader(target) {
    if (target.adapterId !== 'codex' || !target.nativeSessionId) return null
    try {
      return await source('codex').counterReader?.({
        nativeId: target.nativeSessionId, accountScope: target.accountScope, cwd: target.cwd,
      })
    } catch { return null }
  }

  function corrected(event, reader) {
    if (!reader || !event.nativeTurnId || !event.usage.length) return event
    const usage = reader(event.nativeTurnId, event.usage)
    return usage.length < event.usage.length ? { ...event, supersededUsage: event.usage, usage } : event
  }

  // Existing receipts are immutable. Only an exact counter witness may change
  // their effective usage. The ledger uses supersededUsage for idempotent replay.
  async function reconciledReceipts() {
    const events = store.receipts()
    const readers = new Map()
    const deadline = Date.now() + 5_000
    for (const [index, event] of events.entries()) {
      if (event.role !== 'main' || event.adapterId !== 'codex' || !event.nativeSessionId
          || !event.nativeTurnId || !event.usage.some(sample => !sample.codexPerformance)) continue
      const key = JSON.stringify([event.taskId, event.workspaceId, event.hostId, event.nativeSessionId, event.accountScope, event.storeId])
      if (!readers.has(key)) {
        readers.set(key, null)
        const budget = deadline - Date.now()
        if (budget <= 0) continue
        let timer
        try {
          const read = async () => {
            const scope = await authorize(event.taskId)
            const target = await targetFor(scope, 'codex')
            if (target.nativeSessionId !== event.nativeSessionId || target.workspaceId !== event.workspaceId
              || target.hostId !== event.hostId || target.accountScope !== event.accountScope
              || target.storeId !== event.storeId) return null
            return counterReader(target)
          }
          const timeout = new Promise(resolve => { timer = setTimeout(resolve, budget, null) })
          readers.set(key, await Promise.race([read(), timeout]))
        } catch { continue }
        finally { clearTimeout(timer) }
      }
      events[index] = corrected(event, readers.get(key))
    }
    return events
  }

  function receipt(scope, target, role, requestId) {
    const { workspaceId, hostId, accountScope, storeId, adapterId, model, provider } = target
    return { taskId: scope.sessionId, workspaceId, hostId, requestId, epoch: scope.epoch, role, adapterId, model,
      accountScope, storeId, provider, executionRoot:target.cwd,
      ...(isCli(adapterId)&&getService('codingNsSidechat')?.nativeReceipts===true?{authoritative:true}:{}), startedAt: Date.now(), processId:process.pid, phase:'preparing', usage: [], status: 'unknown' }
  }

  function settle(event, answer, at = Date.now()) {
    if (event.status === 'unknown') event.lastObservedAt = at
    else event.completedAt = at
    store.record(event, answer, true)
    if (event.status === 'unknown' || event.localOnly || event.phase==='not-dispatched') return
    try { getService('crossUsage')?.record(event) }
    catch { /* The durable receipt remains available for ledger replay. */ }
  }

  async function ask(scope, body, target, snapshot, signal, truncated = false) {
    const { question, requestId } = body
    const { permission, images } = sideInput(body, target.adapterId)
    if (!body.follow && (images.length || permission !== 'conversation')) throw Error('Unsupported side input')
    if (permission === 'full-access') {
      verify(body.follow === true && target.cwd === scope.cwd)
      if (target.adapterId === 'deepseek') verify(getService('crossDeepSeek')?.canRunSide?.() === true)
    }
    if (permission === 'question') snapshot = '{}'
    verify(target.cwd === scope.cwd)
    verify(typeof question === 'string' && question.trim() && question.length <= 4000 && !question.includes('\u0000'))
    const event = receipt(scope, target, 'side', requestId)
    const saved = store.setting(scope,'editor')
    if (body.editorRevision !== undefined || saved.revision) {
      verify(saved.revision === body.editorRevision)
      if (saved.value) verify(saved.value.target === target.adapterId && saved.value.model === target.model
        && saved.value.permission === permission && saved.value.effortId === (target.effortId ?? ''))
    }
    const sideRevision = store.start(event, {
      scope, expected: body.sideRevision, editorRevision:saved.revision,
      question: images.length ? '[图片 × ' + images.length + '] ' + question : question, effortId: target.effortId, truncated,
    })
    sideLive.add(requestId)
    const tracker = execution(event,{signal,forbidden:target.nativeSessionId,
      persist:entry=>store.record(entry),settle})
    let nativeEnd
    function onSideEvent(chunk) {
      if (chunk.type==='native-end') {
        verify(target.adapterId === 'deepseek' && event.nativeTurnId && event.nativeTurnId === chunk.nativeTurnId
          && event.nativeSessionId === chunk.nativeSessionId)
        if (['aborted','interrupted'].includes(chunk.reason)) nativeEnd='cancel'
        if (['error','failed','blocked','max-tokens'].includes(chunk.reason)) nativeEnd='error'
        return
      }
      if (chunk.type==='accepted'||chunk.type==='tool-event') nativeEnd=undefined
      tracker.observe(chunk)
    }
    let response
    try {
      signal.throwIfAborted()
      const verifyExecutionRoot=async()=>{
        verify(await executionRoot(getService,scope.sessionId,scope.workspacePath)===target.cwd)
        signal.throwIfAborted()
      }
      await verifyExecutionRoot()
      const input = { target, signal, snapshot, question, requestId, verifyExecutionRoot, fullAccess: permission === 'full-access', parentId: scope.sessionId, provider: target.provider, model: target.model }
      const result = target.adapterId === 'deepseek'
        ? await getService('crossDeepSeek').ask({ ...input, images, effortId: target.effortId, onSideEvent })
        : await withCliImages(images, attachments => provider().askSubscription({
          ...input, attachments, onSideEvent, onNativeReceipt:tracker.native, projectRead: permission === 'project-read',
        }))
      verify(result.nativeSessionId && result.text?.trim() && !event.openTools &&
        (!event.nativeSessionId || event.nativeSessionId === result.nativeSessionId) &&
        (!event.nativeTurnId || !result.nativeTurnId || event.nativeTurnId === result.nativeTurnId))
      event.nativeSessionId = result.nativeSessionId
      event.nativeTurnId = result.nativeTurnId ?? event.nativeTurnId
      event.usage = result.usage ?? event.usage
      verify(!event.authoritative || event.nativeOutcome==='completed')
      tracker.observe({type:'finish',reason:'stop'})
      response = { text: result.text, adapterId: target.adapterId, model: target.model, requestId, sideRevision }
    } catch (error) {
      // A cancelled HTTP stream is not a native stop acknowledgement.
      // Preserve ambiguous requests, including a possibly lost turn/start.
      if (nativeEnd && !event.openTools) tracker.observe({type:'finish',reason:nativeEnd})
      else if (!event.accepted && !event.nativeSessionId && !event.usage.length && !event.dispatched)
        tracker.observe({type:'finish',reason:signal.aborted ? 'cancel':'error'})
      throw error
    } finally {
      try { tracker.close(response?.text) } finally { sideLive.delete(requestId) }
    }
    const fresh = await authorize(scope.sessionId)
    verify(fresh.cwd===scope.cwd && fresh.project === scope.project && store.revision(scope) === sideRevision)
    return response
  }

  async function transfer(scope, body, target, checkpoint, signal) {
    const { sessionId, epoch, origin, cwd, route } = scope
    verify(!store.transition(sessionId) && !waiting.has(sessionId) && !switching.has(sessionId) && target.adapterId !== route.adapterId)
    if (target.adapterId === 'deepseek') verify(getService('crossDeepSeek')?.run && provider().supportsNative)
    // DSH emits turn/start before the CLI finishes its identity checks.
    // Block competing transfers now, but let that turn start and finish
    // on its original owner before taking the exclusive writer lock.
    waiting.add(sessionId)
    try {
      const queued = checkpoint.running
      const turnStart = checkpoint.turnStart
      while (checkpoint.running) {
        await delay(500, undefined, { signal })
        checkpoint = await readCheckpoint(persistence, sessionId, scope.workspacePath, { signal, selected: new Set(body.selected) })
        if (checkpoint.turnStart !== turnStart) return { pending: true }
      }
      if (queued && checkpoint.terminal !== 'completed') return { pending: true }
      switching.add(sessionId)
      if (checkpoint.running || !['completed', 'aborted', 'error', 'max-tokens', 'blocked'].includes(checkpoint.terminal)
        || !await provider().prepareHandoff(sessionId, target.adapterId) || store.hasPending(sessionId)) return { pending: true }
      if (!await waitIdle(scope, route, signal) || !await waitIdle(scope, target, signal)) return { pending: true }
      const fresh = await authorize(sessionId)
      verify(fresh.cwd===scope.cwd && fresh.epoch === epoch && fresh.route.adapterId === route.adapterId)
      const verified = await targetFor(fresh, target.adapterId)
      verify(verified.accountScope === target.accountScope && verified.storeId === target.storeId)
      const latest = await readCheckpoint(persistence, sessionId, scope.workspacePath, { signal, selected: new Set(body.selected) })
      if (latest.running || latest.cursor !== checkpoint.cursor) return { pending: true }
      signal.throwIfAborted()
      const snapshot = shareCheckpoint(latest, body.selected)
      store.transfer(sessionId, epoch, body.requestId, { ...target, origin, epoch: epoch+1 }, snapshot)
      provider().select(sessionId)
      return { owner: target.adapterId, model: target.model, epoch: epoch+1 }
    } finally {
      waiting.delete(sessionId)
      switching.delete(sessionId)
    }
  }

  // A transport close, a synthetic DSH tool/result and an interrupted
  // model turn do not prove a process exit. Only the verified native source
  // can attest to each observed command in the exact last interrupted turn.
  async function codexProof(event,entry,legacyIds) {
    const adapter=source('codex')
    const turnId=event.nativeTurnId
    if(event.role==='main'&&event.desktopGetter&&event.openTools===1&&event.commandIds===null&&
       event.nativeOutcome==='cancel'&&event.stoppingAt&&event.accepted&&event.authoritative&&event.executionRoot===entry.cwd){
      const proof=await adapter.verifyContinuation({...entry,confirmTurn:turnId,confirmDesktop:event.desktopGetter})
      const last=proof?.confirmed
      if(proof?.mode==='continue'&&last?.id===turnId&&last.status==='interrupted'&&last.desktopAbort===event.desktopGetter)
        return {status:'cancel',last}
      return
    }
    let commands
    if (event.openTools) {
      commands=event.commandIds===undefined ? legacyIds : event.commandIds
      if (!event.accepted || !event.authoritative || event.executionRoot!==entry.cwd ||
          !Number.isSafeInteger(event.startedAt) || !Number.isSafeInteger(event.openTools) || event.openTools<1 ||
          (legacyIds && legacyIds.length!==event.openTools) ||
          !Array.isArray(commands) || commands.length>100 || commands.length<event.openTools ||
          commands.some(id=>!isCommandId(id)) || new Set(commands).size!==commands.length) return
    }
    const page=await adapter.readPage(entry,{kind:'items',turnId,limit:100})
    if (page.nextCursor || !page.items?.some(i=>i.item?.type==='userMessage')) return
    const seen=new Map()
    for (const {turnId:id,item} of page.items) {
      if (id!==turnId) return
      if (['userMessage','agentMessage','reasoning','plan'].includes(item?.type)) continue
      if (item?.type!=='commandExecution' || !commands?.includes(item.id) || seen.has(item.id) ||
          !Number.isSafeInteger(item.exitCode) || item.status!==(item.exitCode===0?'completed':'failed')) return
      seen.set(item.id,item.exitCode)
    }
    // thread/items/list may omit a command completed after turn_aborted.
    // Never accept a page alone, even when it reports an exit code.
    const proof=await adapter.verifyContinuation({...entry,confirmTurn:turnId,
      ...(commands ? {confirmCommands:commands,reportedExits:seen} : {})})
    const last=proof?.confirmed
    const status={completed:'completed',failed:'error',interrupted:'cancel'}[last?.status]
    if (proof?.mode!=='continue' || last?.id!==turnId || !status ||
        event.nativeOutcome && event.nativeOutcome!==status) return
    if (commands && (status!=='cancel' || !Number.isSafeInteger(last.lastExit) || last.lastExit<event.startedAt)) return
    return {page,status,last}
  }

  function recovered(event,status,last) {
    if (event.openTools) {
      event.openTools=0
      if(last.lastExit)event.lastCommandExitAt=last.lastExit
      if(last.desktopAbort)delete event.desktopGetter
      delete event.commandIds
    }
    event.status=event.nativeOutcome=status
    event.phase=phaseOf(event,false)
    event.recovered=true
    return Math.max(Date.parse(last.completedAt)||event.completedAt||event.startedAt,last.lastExit||0)
  }

  async function recheck(scope, signal) {
    const { sessionId, epoch, route, cwd } = scope
    const event = store.pending(sessionId)
    if (!event) {
      const remaining=()=>getService('codingNsAutomaticReceipts')?.list?.()
        ?.filter(r=>r.dshSessionId===sessionId&&['uncertain','accepted','sending'].includes(r.phase))??[]
      for(const row of remaining()){
        if(row.phase!=='uncertain'||!Number.isSafeInteger(row.dshTurn))continue
        const original=store.receipt(sessionId,{dshTurn:row.dshTurn})
        if(original?.dshMessageId===row.dshMessageId&&original.hostId===scope.project.hostId&&
            original.workspaceId===scope.project.workspaceId)closeSchedule(original)
      }
      return {pending:remaining().length>0}
    }
    const pending = { pending: true }
    const agy=event.adapterId==='antigravity'&&event.localOnly&&event.authoritative&&event.accepted&&
      event.dispatched&&event.stoppingAt&&!event.nativeOutcome&&(event.openTools??0)===0&&event.executionRoot===cwd&&
      event.dshMessageId&&Number.isSafeInteger(event.dshStartSeq)&&Number.isSafeInteger(event.dshTurn)
    const adapter=event.adapterId
    if (live.has(sessionId) || waiting.has(sessionId) || switching.has(sessionId) || event.epoch !== epoch
        || event.conflict || route.adapterId!==adapter || (!agy&&(adapter!=='codex'||!event.nativeTurnId))
        || !event.nativeSessionId || event.nativeSessionId !== route.nativeSessionId) return pending
    switching.add(sessionId)
    try {
      const stopProof=agy?planExitTracker(event):event.desktopGetter?desktopStopTracker(event):undefined
      const legacyReceipt=event.openTools && event.commandIds===undefined ? event : undefined
      const checkpoint = await readCheckpoint(persistence, sessionId, scope.workspacePath, { signal,legacyReceipt,stopProof })
      if (checkpoint.running || !['aborted', 'completed', 'error'].includes(checkpoint.terminal)
          || (event.openTools && !stopProof && Number.isSafeInteger(event.dshStartSeq) && checkpoint.turnStart!==event.dshStartSeq)
          || (stopProof&&!stopProof.result()) || !await provider().prepareHandoff(sessionId, adapter)) return pending
      const target = await targetFor(scope, adapter)
      if ((!event.localOnly && (event.storeId !== target.storeId || event.accountScope !== target.accountScope
          || event.model !== target.model)) || event.workspaceId !== target.workspaceId
          || event.hostId !== target.hostId || target.nativeSessionId!==event.nativeSessionId || !await idleTarget(scope, target)) return pending
      const entry = { nativeId: target.nativeSessionId, accountScope: target.accountScope, cwd }
      const proof=agy
        ? await source(adapter).confirmPlanExit(target,event,stopProof.result()) &&
          {status:'cancel',last:{completedAt:new Date(event.lastObservedAt).toISOString()}}
        : await codexProof(event,entry,checkpoint.legacyIds)
      if (!proof) return pending
      const {last,status}=proof
      const reader = agy ? null : await counterReader(target)
      const fresh = await authorize(sessionId)
      const after = await readCheckpoint(persistence, sessionId, scope.workspacePath, { signal })
      if (fresh.cwd!==scope.cwd || fresh.epoch !== epoch || fresh.route.nativeSessionId!==event.nativeSessionId ||
          fresh.route.adapterId!==adapter || fresh.project!==scope.project || after.cursor !== checkpoint.cursor || live.has(sessionId) ||
          store.pending(sessionId)?.requestId!==event.requestId) return pending
      signal.throwIfAborted()
      if(!agy)event.usage = corrected(event, reader).usage
      else event.recoveryReason='plan-exit'
      settle(event, undefined, recovered(event,status,last))
      closeSchedule(event)
      return { pending: false, status, planExit:!!agy }
    } finally {
      switching.delete(sessionId)
    }
  }

  function closeSchedule(event){
    if(event?.status!=='cancel'||event.adapterId!=='codex'||event.localOnly)return
    const rows=getService('codingNsAutomaticReceipts')?.list?.()
    if(rows)closeInterruptedSchedule(process.env.CODINGNS_AUTOMATIC_TURN_DB,rows,event)
  }
  // Inspect only the ended writer. Never wake an Agent or promote a steer
  // into a new request. If a native store is unavailable the button stays usable.
  async function afterStop(id,turn,signal){
    const r=store.receipt(id,{dshTurn:turn})
    if(!r||r.role!=='main'||r.dshTurn!==turn||live.has(id)||r.conflict)return
    if(r.status==='cancel')return closeSchedule(r)
    if(r.status!=='unknown'||!r.stoppingAt||!(r.adapterId==='antigravity'||r.desktopGetter))return
    const scope=await authorize(id)
    signal.throwIfAborted()
    if(store.pending(id)?.requestId===r.requestId)await recheck(scope,signal)
  }

  // Side receipts can be checked independently while the main thread runs.
  async function recheckSide(scope,signal) {
    const row=sidePending(scope)
    if(!row)return {pending:false}
    const pending={pending:true}
    if(row.state==='active')return pending
    const event=store.receipt(scope.sessionId,row.requestId)
    if (!event || event.role!=='side' || event.adapterId!=='codex' || event.conflict ||
      !event.nativeTurnId || !event.nativeSessionId || event.nativeSessionId===scope.route.nativeSessionId) return pending
    const target=await targetFor(scope,'codex')
    if (event.accountScope!==target.accountScope || event.storeId!==target.storeId ||
      event.hostId!==target.hostId || event.workspaceId!==target.workspaceId) return pending
    const entry={nativeId:event.nativeSessionId,cwd:scope.cwd,accountScope:target.accountScope}
    const proof=await codexProof(event,entry)
    if (!proof) return pending
    const {page,status,last}=proof
    const reply=page.items.filter(i=>i.item.type==='agentMessage' && (!i.item.phase||i.item.phase==='final_answer'))
      .map(i=>i.item.text).filter(t=>typeof t==='string').join('\n\n')
    if(status==='completed' && (!reply.trim() || reply.length>64000))return pending
    const after=await authorize(scope.sessionId)
    if(after.cwd!==scope.cwd||after.epoch!==scope.epoch||after.project!==scope.project||sidePending(after)?.requestId!==event.requestId)return pending
    signal.throwIfAborted()
    settle(event,status==='completed'?reply:undefined,recovered(event,status,last))
    return {pending:false,status}
  }

  const mainPendingReason = event => event?.openTools ? '主任务工具仍缺少结束回执，请核对进程和文件变化。'+(event.adapterId==='codex'?'命令结束后可再次核对回执。':'')
    : event?.adapterId==='antigravity'&&event.stoppingAt ? '已请求停止。退出 Plan 后可点「核对主回执」，核实只读步骤结束后再发送执行指令。'
    : event?.adapterId !== 'codex' ? '请核对原订阅的执行记录，当前无法自动确认终态。'
    : !event.nativeTurnId || !event.nativeSessionId ? '缺少原生轮次凭据，暂不能自动核对。'
    : '主任务回执待核对。请打开「状态」，选择「核对主回执」。'
  const transitions = handoffs({store, getService, hasActivity, persistence, authorize, targetFor, modelsFor, mainPendingReason,
    choices, provider, waitIdle, switching, waiting, live})

  function sidePending(scope) {
    const row = store.pendingSide(scope)
    if (!row) return
    // A busy process in the same or another Host instance is never releasable.
    // A missing PID on a legacy row proves nothing about external effects.
    let active = sideLive.has(row.request)
    // A restarted process may have been assigned its predecessor's PID.
    if (row.pid && (row.pid!==process.pid || !Number.isSafeInteger(row.startedAt) || row.startedAt>=hostStartedBefore)) {
      try { process.kill(row.pid,0); active=true }
      catch (e) { if (e.code !== 'ESRCH') active=true }
    }
    const event=store.receipt(scope.sessionId,row.request)
    const phase=event&&phaseOf(event,active)
    if (active) return { requestId:row.request, state:'active', phase,
      ...(phase==='uncertain'?{reason:'停止请求已发出，仍未取得原生终态，请稍后核对。'}:{}) }
    const reason = row.openTools ? '工具仍缺少结束回执，请先核对进程和文件变化。'
      : row.accepted ? '原生会话已接收，尚未确认执行结果。' : '未收到最终回执，请先核对原会话。'
    return { requestId:row.request, state:'unknown', phase, reason, releasable:!event?.authoritative }
  }
  function recovery() {
    const rows = Object.create(null)
    for (const {task,role,request} of store.unresolved()) {
      if (!['side','main','handoff'].includes(role) || !projectFor(task)) continue
      const row=rows[task] ??= {}
      if (role==='handoff') {
        row.handoff=request
        const reason=store.transition(task)?.intent.reason
        if(reason)row.handoffReason=reason
      } else if (role==='main') {
        const current=store.pending(task)
        const state=publicReceipt(current,live.has(task))
        if (state) {
          const {phase,role,adapterId,completedAt,openTools,...meta}=state
          Object.assign(row,meta,{mainPhase:phase})
        }
        row.main=live.has(task)&&state?.phase!=='uncertain'?'active':'unknown'
        if(row.main==='unknown')row.mainReason=mainPendingReason(store.pending(task))
      } else {
        const side=sidePending({sessionId:task,project:projectFor(task)})
        const sideEvent=store.receipt(task,request)
        row.sidePhase=sideEvent&&phaseOf(sideEvent,side?.state==='active')
        row.sideRequestId=request
        row.sideStartedAt=sideEvent?.startedAt
        row.side=side?.state ?? 'unknown'
        if(side?.reason)row.sideReason=side.reason
      }
    }
    return rows
  }
  function page(scope,before) {
    return {...store.sidePage(scope,before),sidePending:sidePending(scope),epoch:scope.epoch}
  }
  async function context(scope,body,signal) {
    const {mode,target,model,questionBytes}=body
    const settings=store.setting(scope,'pins')
    const pins=settings.value ?? []
    const revision={contextRevision:settings.revision,pins:pins.map(row=>row.seq)}
    if(mode==='pins'){
      const before=body.before
      verify(before===undefined || Number.isSafeInteger(before) && before>0)
      const cp=await readCheckpoint(persistence,scope.sessionId,scope.workspacePath,{signal,before})
      return {...revision,messages:cp.messages,hidden:cp.hidden}
    }
    verify(mode==='handoff'||mode==='side')
    if(mode==='side' && body.permission==='question')return {frame:{},truncated:false}
    verify(isCli(target)||target==='deepseek')
    const config=scope.project.crossProvider[target]
    verify(config?.model && (mode==='side' || target!==scope.route.adapterId))
    verify(questionBytes===undefined || Number.isSafeInteger(questionBytes) && questionBytes>=0 && questionBytes<=65000)
    const models=await modelsFor(target,config)
    const item=models.find(m=>m.id===model)
    verify(item)
    const cp=await readCheckpoint(persistence,scope.sessionId,scope.workspacePath,{signal,follow:true,pins})
    const fresh=await authorize(scope.sessionId)
    verify(fresh.cwd===scope.cwd && fresh.epoch===scope.epoch && fresh.project===scope.project && store.setting(scope,'pins').revision===settings.revision)
    const {frame,truncated,budget}=followSnapshot(cp,mode==='side'?store.sideContext(scope):[],
      {contextWindow:item.contextWindow,questionBytes:mode==='side'?questionBytes:undefined})
    return {...revision,frame,truncated,budget,running:cp.running}
  }

  async function request(body, signal) {
    const { sessionId, action, selected, requestId } = body
    if (action === 'cross-targets') {
      const project = projects.find(item => item.projectId === body.projectId)
      verify(project && isLocal() && provider()?.askSubscription && await authorizedWorkspace(project, getWorkspace))
      const targets = await choices(project, null, true)
      signal.throwIfAborted()
      return { targets }
    }
    const scope = await authorize(sessionId)
    if (action === 'cross-state') return transitions.request(scope,body,signal)
    if (action === 'cross-side') return page(scope,body.sideBefore)
    if (action === 'cross-context') return context(scope,body,signal)
    if (action === 'cross-preview') {
      const before = Number.isSafeInteger(body.before) ? body.before : undefined
      const checkpoint = await readCheckpoint(persistence, sessionId, scope.workspacePath, { signal, before })
      const targets = await choices(scope.project, scope, body.models === true)
      const last = store.lastSide(scope)
      const editor=store.setting(scope,'editor')
      return { owner: scope.route.adapterId, model: scope.route.model, effortId: scope.route.effortId, epoch: scope.epoch, targets,
        editorRevision:editor.revision,preferences:editor.value,
        ...checkpoint, ...page(scope), pending: store.hasPending(sessionId) && !live.has(sessionId),
        ...(store.hasPending(sessionId) && !live.has(sessionId) ? {pendingReason:mainPendingReason(store.pending(sessionId))} : {}),
        sideAnswer: last?.answer ?? null }
    }
    verify(idPattern.test(requestId))
    if (action==='cross-editor') {
      verify(body.epoch===scope.epoch)
      const {target,model,permission,effortId=''}=body.preferences ?? {}
      verify((isCli(target)||target==='deepseek') && scope.project.crossProvider[target]?.model &&
        typeof model==='string' && modelName.test(model) && typeof effortId==='string' && (!effortId||modelName.test(effortId)))
      verify(permission && sideInput({permission},target).permission===permission)
      signal.throwIfAborted()
      return {editorRevision:store.saveSetting(scope,'editor',body.editorRevision,{target,model,permission,effortId})}
    }
    if (action==='cross-pin') {
      verify(body.epoch===scope.epoch && Array.isArray(body.pins) && body.pins.length<=8 &&
        body.pins.every(n=>Number.isSafeInteger(n) && n>=0) && new Set(body.pins).size===body.pins.length)
      const {messages}=await readCheckpoint(persistence,sessionId,scope.workspacePath,{signal,selected:new Set(body.pins)})
      verify(messages.length===body.pins.length && !messages.some(m=>m.truncated) &&
        messages.reduce((sum,m)=>sum+m.text.length,0)<=8000)
      const fresh=await authorize(sessionId)
      verify(fresh.project===scope.project && fresh.epoch===scope.epoch && !store.transition(sessionId))
      signal.throwIfAborted()
      return {contextRevision:store.saveSetting(scope,'pins',body.contextRevision,messages.map(bookmark))}
    }
    if (action==='cross-resolve-side') {
      const pending=sidePending(scope)
      verify(body.acknowledge===true && body.epoch===scope.epoch && pending?.requestId===requestId && pending.state==='unknown' && pending.releasable)
      signal.throwIfAborted()
      store.quarantine(scope,requestId,body.sideRevision)
      return page(scope)
    }
    if (action === 'cross-schedule' || action === 'cross-cancel' || action === 'cross-stop') return transitions.request(scope,body,signal)
    if (action === 'cross-clear') {
      signal.throwIfAborted()
      return {...store.clearSide(scope, body.sideRevision),sidePending:sidePending(scope),epoch:scope.epoch}
    }
    if (action === 'cross-ask') {
      const revision = store.revision(scope)
      verify(body.sideRevision === undefined || revision === body.sideRevision)
      body = { ...body, sideRevision: revision }
    }
    if (action === 'cross-ask' && body.follow === true) {
      verify(body.epoch === scope.epoch && (isCli(body.target) || body.target === 'deepseek'))
      const config = scope.project.crossProvider[body.target]
      verify(config?.model && typeof body.model === 'string')
      const [models, target] = await Promise.all([
        modelsFor(body.target, config), targetFor(scope, body.target), targetFor(scope, scope.route.adapterId),
      ])
      const model = models.find(item => item.id === body.model)
      verify(model && (body.effortId === undefined || model.efforts.includes(body.effortId)))
      // The menu may have stayed open while the main task was running. Read
      // the actual latest checkpoint after validating the selected subscription.
      const pins = store.setting(scope,'pins')
      const checkpoint = body.permission === 'question' ? null
        : await readCheckpoint(persistence, sessionId, scope.workspacePath, { signal, follow: true, pins:pins.value })
      const fresh = await authorize(sessionId)
      verify(fresh.cwd===scope.cwd && fresh.epoch === scope.epoch && fresh.project === scope.project && store.setting(scope,'pins').revision===pins.revision)
      const { snapshot, truncated } = !checkpoint ? { snapshot: '{}', truncated: false }
        : followSnapshot(checkpoint, store.sideContext(scope), {
        contextWindow: model.contextWindow, question: body.question,
      })
      const result = await ask(scope, body, { ...target, model: model.id, effortId: body.effortId }, snapshot, signal, truncated)
      return { ...result, truncated, effortId: body.effortId }
    }
    if (action === 'cross-recheck') {
      verify(body.epoch === scope.epoch)
      return body.role==='side'?recheckSide(scope,signal):recheck(scope, signal)
    }
    if (action === 'cross-handoff') {
      const prior = store.segment(requestId)
      if (prior) {
        verify(prior.task === sessionId && prior.epoch === scope.epoch && body.target === scope.route.adapterId)
        return { owner: scope.route.adapterId, model: scope.route.model, epoch: scope.epoch }
      }
    }
    verify(body.epoch === scope.epoch && Array.isArray(selected) && selected.length <= 100)
    const [checkpoint, target] = await Promise.all([
      readCheckpoint(persistence, sessionId, scope.workspacePath, { signal, selected: new Set(selected) }),
      targetFor(scope, body.target), targetFor(scope, scope.route.adapterId),
    ])
    const snapshot = shareCheckpoint(checkpoint, selected)
    if (action === 'cross-ask') return ask(scope, body, target, snapshot, signal)
    verify(action === 'cross-handoff')
    return transfer(scope, body, target, checkpoint, signal)
  }

  function mainTracker(event,target,signal,plan,reader) {
    const id=event.taskId
    store.start(event)
    live.add(id)
    return execution(event,{signal, expected:event.localOnly?undefined:target.nativeSessionId,plan,
      persist:entry=>store.record(entry),settle(entry) {
        try {
          entry.usage = corrected(entry,reader).usage
          settle(entry)
        } finally {live.delete(id)}
      },
    })
  }
  // A normal CLI session may receive a Goal before its first native turn.
  // Resolve the same workspace and subscription as a manual turn, without
  // manufacturing an import binding, starting a handoff or changing the model.
  async function goalTarget({sessionId, adapterId, cwd, modelId, effortId, providerSessionId}) {
    const project = projectFor(sessionId)
    verify(project && isLocal() && isCli(adapterId) && typeof modelId === 'string' && modelName.test(modelId))
    async function validate() {
      const ws = await authorizedWorkspace(project, getWorkspace)
      verify(ws?.sessionIds.includes(sessionId) && !await binding.inspect(sessionId)
        && await executionRoot(getService, sessionId, ws.path) === cwd)
      const selected = provider()?.inspect(sessionId)
      verify(projectFor(sessionId) === project && !importer.protectsSession(sessionId) && !importer.sideScope(sessionId)
        && selected?.adapterId === adapterId && selected.modelId === modelId && selected.effortId === effortId
        && selected.providerSessionId === providerSessionId && (!selected.cwd || selected.cwd === cwd)
        && !store.current(sessionId) && !store.transition(sessionId) && !store.hasPending(sessionId)
        && !waiting.has(sessionId) && !switching.has(sessionId) && !live.has(sessionId) && !provider().busy(sessionId))
    }
    await validate()
    const route = {adapterId, cwd, model: modelId, effortId, nativeSessionId: providerSessionId}
    const scope = {project, sessionId, epoch: 0, cwd, route, origin: route}
    const target = {...await targetFor(scope, adapterId), effortId}
    verify(await waitIdle(scope, target))
    await validate()
    return target
  }

  // Ordinary sessions retain their existing native accounting. This admission
  // record protects a writer across DSH steps and restarts, never meters usage.
  function ordinary(input) {
    const {sessionId,adapterId,cwd}=input
    const project=projectFor(sessionId)
    if (!project || !isCli(adapterId) || !isLocal()) return
    const ws=getWorkspace(project.workspaceId)
    verify(ws?.sessionIds?.includes(sessionId))
    if (getService('historyImport')?.hasWorktree?.(sessionId)) {
      return executionRoot(getService,sessionId,ws.path).then(root=>{
        verify(root===cwd && root!==ws.path && getWorkspace(project.workspaceId)?.sessionIds?.includes(sessionId))
        return admit(input,project,root)
      })
    }
    verify(!cwd||ws.path===cwd)
    return admit(input,project,ws.path)
  }
  function admit(input,project,cwd) {
    const {sessionId,adapterId,modelId,signal}=input
    verify(!switching.has(sessionId)
      && !store.current(sessionId) && !live.has(sessionId))
    signal?.throwIfAborted()
    const target={adapterId,cwd,model:modelId,hostId:project.hostId,workspaceId:project.workspaceId}
    const event={...receipt({sessionId,epoch:0},target,'main',randomUUID()),...dispatchContext(input),
      localOnly:true,authoritative:true}
    return mainTracker(event,target,signal,input.plan,null)
  }

  async function begin({ sessionId, epoch, adapterId, cwd, signal, dispatchContext:context, plan }) {
    signal?.throwIfAborted()
    const scope = await authorize(sessionId)
    verify(!switching.has(sessionId) && scope.epoch === epoch && scope.route.adapterId === adapterId && scope.cwd === cwd)
    const target = await targetFor(scope, adapterId, Boolean(scope.route.identity))
    verify(await idleTarget(scope, target))
    const reader = await counterReader(target)
    const event = receipt(scope, target, 'main', randomUUID())
    const segment = store.current(sessionId)
    verify(!switching.has(sessionId) && (segment?.epoch ?? 0) === epoch)
    signal?.throwIfAborted()
    Object.assign(event,dispatchContext({dispatchContext:context}))
    return { target, snapshot: segment?.snapshot, requestId: event.requestId,
      ...mainTracker(event,target,signal,plan,reader) }
  }

  async function* streamNative({ sessionId, options, events, plan }) {
    const target = store.current(sessionId)?.target
    verify(target?.adapterId === 'deepseek' && options.provider === target.provider && options.model === target.model)
    // Native DSH runs one or more model requests per turn. Correlate only
    // messages admitted after this exact turn/start, never a previous prompt
    // or injected context. Usage continues to be settled per request.
    const start=events?.findLast(e=>e.type==='turn/start'||e.type==='turn/end')
    const message=start?.type==='turn/start' && events.findLast(e=>e.type==='user/message' &&
      e.seq>start.seq && ['user','retry','goal','schedule'].includes(e.data?.source?.kind))?.data
    const context=start?.type==='turn/start' ? {dshTurn:start.data.turn,dshStartSeq:start.seq,
      dshMessageId:message?.id,rpcId:message?.source?.rpcId} : undefined
    const operation = await begin({ sessionId, epoch: target.epoch, adapterId: 'deepseek', cwd: target.cwd,
      signal: options.signal, dispatchContext:context })
    try {
      operation.accepted('segment-' + operation.requestId, operation.requestId)
      yield* getService('crossDeepSeek').run({ options, events, plan, ...operation })
    } finally {
      operation.close()
    }
  }

  return {
    request, begin, ordinary, goalTarget, streamNative, recovery, afterStop,
    reconcileWorkflow:workflowReconciler({authorize,targetFor,source,provider,getService,hasActivity,
      store,persistence,live,waiting,switching}),
    canCompact:id=>!store.hasPending(id) && !live.has(id) && !switching.has(id) && !store.transition(id),
    planProof(id,plan,claim) {
      const project=projectFor(id)
      const source=store.planSource(id)
      if (!project || !source?.review?.digest || source.review.ambiguous || source.conflict ||
        source.status!=='completed' || source.nativeOutcome!=='completed' || !source.accepted ||
        source.openTools || source.dshTurn!==plan.turn || source.dshStartSeq!==plan.startSeq ||
        source.workspaceId!==project.workspaceId || source.hostId!==project.hostId ||
        source.executionRoot!==plan.executionRoot ||
        source.review.digest!==planDigest(plan.markdown) || !plan.latest || plan.reopened || plan.ambiguous ||
        source.adapterId!==(plan.reference?'antigravity':'codex') ||
        source.review.nativeTurnId!==source.nativeTurnId || !source.nativeSessionId ||
        source.epoch!==(store.current(id)?.epoch??0) || waiting.has(id) || switching.has(id) || store.transition(id)) return
      const route=store.current(id)?.target
      const choice=route ?? provider()?.inspect(id)
      if (choice?.adapterId!==source.adapterId ||
        (route?.nativeSessionId ?? choice.providerSessionId)!==source.nativeSessionId) return
      if (claim) store.claimPlan(id,plan.hash,source.requestId,source.epoch,claim)
      const existing=store.planClaim(id,plan.hash)
      if (existing && existing.source!==source.requestId) return
      return {claim:existing}
    },
    receipt(id,query) {
      const event=store.receipt(id,query)
      const receipt=publicReceipt(event,live.has(id)||sideLive.has(event?.requestId))
      if(['plan-exit','agy-plan-off-cancelled-read-only-idle-acp-exited'].includes(event?.recoveryReason))return {...receipt,planExit:true}
      if(event?.adapterId!=='deepseek' || event.role!=='main' || event.status==='unknown')return receipt
      // A model can finish by asking DSH to execute a tool. Its request
      // receipt is never proof that the containing turn has ended.
      const session=getService('agents')?.get?.(id)?.session ?? getService('sessions')?.get?.(id)
      const events=session?.snapshotEvents?.()
      const start=events?.findLast(e=>e.seq===event.dshStartSeq && e.type==='turn/start' && e.data?.turn===event.dshTurn)
      const end=start && events.find(e=>e.seq>start.seq && (e.type==='turn/start'||e.type==='turn/end'))
      const kind=end?.type==='turn/end' && end.data.turn===event.dshTurn ? end.data.reason?.kind : undefined
      const phase=kind==='completed'?'completed':kind==='aborted'||kind==='interrupted'?'cancelled':
        ['error','failed','blocked','max-tokens'].includes(kind)?'failed':start&&!end?'running':undefined
      return {...receipt,requestPhase:receipt.phase,phase}
    },
    attach: transitions.attach, wake: transitions.wake,
    transitioning: sessionId => Boolean(store.transition(sessionId)),
    supports: sessionId => Boolean(projectFor(sessionId)),
    route: sessionId => store.current(sessionId)?.target ?? null,
    identityReceipts: () => store.identityReceipts(),
    searchSide(sessionId, projectId, before) {
      const project = projectFor(sessionId)
      verify(project && project.projectId === projectId && isLocal())
      return store.sidePage({project,sessionId},before)
    },
    receipts: () => store.receipts(),
    reconciledReceipts,
    close: () => { transitions.close(); store.close() },
  }
}
