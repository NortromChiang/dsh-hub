import {readDigest} from './workflow-receipt.mjs'
import {getterId} from './stop-proof.mjs'
import { isCommandId } from './codex-commands.mjs'
import { createHash } from 'node:crypto'

export const planDigest = text => createHash('sha256').update(text.trim()).digest('hex')
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\x00-\x1f\x7f]/u.test(id)
const finalPhase = {completed:'completed',cancel:'cancelled',error:'failed'}
export function phaseOf(event, active) {
  if (event.phase === 'not-dispatched') return event.phase
  if (event.status !== 'unknown') return finalPhase[event.status] ?? event.status
  if (!active || (event.stoppingAt && Date.now() - event.stoppingAt >= 10_000)) return 'uncertain'
  return event.phase ?? 'running'
}
export function dispatchContext(input) {
  const context = input?.dispatchContext ?? {}
  const out = {}
  for (const key of ['dshTurn','dshStartSeq']) if (Number.isSafeInteger(context[key])) out[key]=context[key]
  for (const key of ['dshMessageId','rpcId']) if (validId(context[key])) out[key]=context[key]
  return out
}
export function publicReceipt(event, active) {
  if (!event) return null
  const { requestId, startedAt, completedAt, adapterId, role, openTools }=event
  return {requestId,startedAt,completedAt,adapterId,role,openTools,phase:phaseOf(event,active),
    ...dispatchContext({dispatchContext:event})}
}

// UI finish means that the stream closed, not that the remote process stopped.
// The native driver supplies these facts directly, before DSH projection.
export function execution(event, {signal, expected, forbidden, persist, settle, plan=false}) {
  const tools = new Set()
  const commands = new Set()
  const discovery = new Set()
  const reads = new Map()
  let closed=false, conflict=false, localFinish
  function save() {
    if (!closed) persist(event)
  }
  function stopping() {
    if (closed || event.nativeOutcome || !event.dispatched) return
    event.stoppingAt ??= Date.now()
    event.phase='stopping'
    save()
  }
  signal?.addEventListener('abort',stopping,{once:true})
  function bind(id,turn,replaces) {
    if (!validId(id) || id===forbidden || (expected && expected!==id)
      || (event.nativeSessionId && id!==event.nativeSessionId)
      || (turn && (!validId(turn) || (event.nativeTurnId && event.nativeTurnId!==turn && event.nativeTurnId!==replaces)))) {
      conflict=true
      event.conflict=true
      save()
      throw Error('Native receipt identity changed')
    }
    event.nativeSessionId=id
    if (turn && event.nativeTurnId && turn!==event.nativeTurnId) {
      // An accepted steer may replace the native turn. Terminal evidence
      // from its predecessor is never proof of the successor's outcome.
      reads.clear()
      delete event.openRead
      delete event.nativeOutcome
      delete event.review
    }
    if (turn) event.nativeTurnId=turn
  }
  function accepted(id,turn,replaces) {
    bind(id,turn,replaces)
    event.dispatched=event.accepted=true
    if (!event.stoppingAt) event.phase='accepted'
    save()
  }
  function native(proof) {
    if (!proof || (closed && proof.kind!=='terminal')) return
    event.authoritative=true
    if (proof.kind==='preparing') return save()
    if (proof.kind==='stopping') return stopping()
    if (proof.kind==='dispatching') {
      signal?.throwIfAborted()
      bind(proof.nativeSessionId)
      event.dispatched=true
      event.phase='dispatching'
      return save()
    }
    if (proof.kind==='tool' && event.nativeSessionId===proof.nativeSessionId && event.adapterId==='antigravity')
      return observe({type:'tool-event',status:proof.status,callId:proof.callId})
    if (proof.kind==='accepted') return accepted(proof.nativeSessionId,proof.nativeTurnId,proof.replaces)
    if (!event.accepted || event.nativeSessionId!==proof.nativeSessionId ||
      (event.adapterId==='codex' && (!event.nativeTurnId || event.nativeTurnId!==proof.nativeTurnId))) return
    if (proof.kind==='plan' && plan && Number.isSafeInteger(event.dshStartSeq) && Number.isSafeInteger(event.dshTurn)
      && validId(proof.itemId) && typeof proof.markdown==='string' && proof.markdown.trim() && proof.markdown.length<=262144) {
      if (event.review) event.review={ambiguous:true}
      else event.review={item:proof.itemId,digest:planDigest(proof.markdown),nativeTurnId:proof.nativeTurnId}
      return save()
    }
    if (proof.kind!=='terminal' || !Object.hasOwn(finalPhase,proof.outcome)) return
    if (event.nativeOutcome && event.nativeOutcome!==proof.outcome) conflict=event.conflict=true
    event.nativeOutcome=proof.outcome
    if (closed && event.status==='unknown' && !event.openTools && !conflict) {
      event.status=proof.outcome
      event.phase=finalPhase[event.status]
      // A concurrent read-only reconciliation or a released side slot wins.
      try { settle(event) } catch { /* A terminal row may not be re-opened. */ }
    } else save()
  }
  function observe(chunk) {
    if (closed) return
    if (chunk.type==='session-binding') bind(chunk.providerSessionId)
    else if (chunk.type==='accepted') return accepted(chunk.nativeSessionId,chunk.nativeTurnId)
    else if (chunk.type==='tool-event') {
      event.dispatched=true
      if(event.adapterId==='codex'&&event.localOnly&&event.nativeTurnId&&chunk.callId){
        if(['completed','failed'].includes(chunk.status))reads.delete(chunk.callId)
        else if(['started','running'].includes(chunk.status)){
          const hash=readDigest(chunk)
          if(hash&&(!tools.has(chunk.callId)||reads.get(chunk.callId)===hash))reads.set(chunk.callId,hash)
          else reads.delete(chunk.callId)
        }
      }
      if (chunk.callId && ['completed','failed'].includes(chunk.status)) tools.delete(chunk.callId)
      else if (['started','running'].includes(chunk.status)) tools.add(chunk.callId||null)
      event.openTools=tools.size
      if (event.adapterId==='codex') {
        const getter=getterId(chunk)
        if(getter&&tools.has(getter))discovery.add(getter)
        if(!tools.has(chunk.callId))discovery.delete(chunk.callId)
        const only=tools.size===1&&tools.values().next().value
        if(only&&reads.has(only))event.openRead={callId:only,commandHash:reads.get(only)}
        else delete event.openRead
        if(only&&discovery.has(only))event.desktopGetter=only
        else delete event.desktopGetter
        // Keep only typed item IDs. Null prevents legacy reconstruction
        // from masking a missing ID, a child agent or an unrelated tool.
        if (commands.size<=100) commands.add(isCommandId(chunk.callId)?chunk.callId:null)
        if (event.openTools) event.commandIds=commands.has(null)||commands.size>100?null:[...commands]
        else delete event.commandIds
      }
      if (!event.stoppingAt) event.phase='running'
    } else if (chunk.type==='permission-request'||chunk.type==='question-request') {
      if (!event.stoppingAt) event.phase='waiting-input'
    } else if (chunk.type==='usage') {
      if (!event.localOnly) event.usage.push(chunk)
    } else if (chunk.type==='finish') {
      localFinish = chunk.reason==='stop' ? 'completed' : chunk.reason
      return
    } else if (['text-delta','text-snapshot','reasoning-delta','reasoning-snapshot'].includes(chunk.type)
      && !event.stoppingAt && event.phase!=='running') event.phase='running'
    else return
    save()
  }
  function close(answer) {
    if (closed) return
    closed=true
    signal?.removeEventListener('abort',stopping)
    if (event.authoritative && !event.dispatched && !event.accepted) {
      event.status=signal?.aborted ? 'cancel':'error'
      event.phase='not-dispatched'
    } else if (!event.openTools && !conflict) {
      const outcome=event.authoritative ? event.nativeOutcome : localFinish
      event.status=Object.hasOwn(finalPhase,outcome) ? outcome : 'unknown'
      event.phase=phaseOf(event,false)
    } else event.phase='uncertain'
    if (event.status!=='completed' || event.review?.nativeTurnId!==event.nativeTurnId) delete event.review
    settle(event, event.status==='completed' ? answer : null)
  }
  return {native,accepted,observe,close}
}
