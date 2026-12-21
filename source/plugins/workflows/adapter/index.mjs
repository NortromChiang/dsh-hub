import {codeOf, digest, policy, requireCheck, valid} from './policy.mjs'
import {openReceipts} from './store.mjs'
import {ask, frame} from './transport.mjs'

const pending = ['preparing','running','accepted','stopping']
const fields = ['provider','model','effort','account','workspaceId','root','hostId','sessionId','role']
function copyAction(input) {
  const binding = Object.freeze(Object.fromEntries(fields.map(k => [k,input?.binding?.[k]])))
  const sessionRole = input?.sessionRole ?? input?.binding?.sessionRole ?? (binding.role === 'develop' ? 'design' : binding.role)
  requireCheck(sessionRole === binding.role || (sessionRole === 'design' && binding.role === 'develop'), 'ROLE_MISMATCH')
  const {id,runId,version,controlVersion,stageId,taskId,prompt,snapshot,signal} = input ?? {}
  requireCheck(valid(id) && valid(runId) && valid(binding.sessionId) &&
    Number.isSafeInteger(version) && version >= 0, 'ACTION_INVALID')
  requireCheck(signal === undefined || signal instanceof AbortSignal, 'SIGNAL_INVALID')
  return Object.freeze({id,runId,version,controlVersion,stageId,taskId,sessionRole,binding,prompt,snapshot,signal})
}
function startRecord(action) {
  const {id,runId,version,binding,signal,...body} = action
  const {sessionId,provider,model,effort} = binding
  return {id,runId,version,sessionId,provider,model,effort,protocol:1,
    digest:digest(JSON.stringify({id,runId,version,binding,...body})),status:'preparing'}
}
function blocked(input, code) {
  return {id:input?.id,runId:input?.runId,version:input?.version,
    sessionId:input?.binding?.sessionId,status:'blocked',code}
}

export function createHostAdapter(ctx, options = {}) {
  const {directory,guard,verify} = options
  const capabilities = policy(ctx, options)
  const store = directory && openReceipts(directory)
  const live = new Map(), listeners = new Set()
  let closed = false
  function inspect(provider) {
    const overview = capabilities.inspect(provider)
    if (closed || !store) return {...overview,ok:false,code:closed?'CLOSED':'RECEIPTS_REQUIRED'}
    return overview
  }
  async function preflight(binding) {
    const info = inspect(binding?.provider)
    if (!info.ok) return info
    try {
      const {model,generation} = await capabilities.prepare(Object.freeze({...binding}))
      return {...info,model,generation}
    } catch (error) {
      return {...info,ok:false,code:codeOf(error)}
    }
  }

  function existing(record) {
    const previous = store.get(record)
    if (previous && pending.includes(previous.status) && !live.has(record.id)) {
      return {...previous,status:'unknown',code:'RECOVERY_REQUIRED'}
    }
    return previous
  }

  function notReady() { requireCheck(store && !closed, closed ? 'CLOSED' : 'RECEIPTS_REQUIRED') }
  async function dispatch(input) {
    let action, record, payload
    try {
      notReady()
      action = copyAction(input)
      payload = frame(action)
      record = startRecord(action)
      const old = existing(record)
      if (old) return old
      requireCheck(store.reserve(record), 'SESSION_BUSY')
    } catch (e) { return blocked(input,codeOf(e)) }

    const {binding:b,id,runId,version} = action
    const controller = new AbortController()
    const signal = action.signal ? AbortSignal.any([action.signal,controller.signal]) : controller.signal
    live.set(id, controller)
    const save = (changes = {}) => {
      requireCheck(live.get(id) === controller, 'STALE_RECEIPT')
      Object.assign(record,changes,{updatedAt:Date.now()})
      store.save(record)
      for (const fn of listeners) {
        try { Promise.resolve(fn(structuredClone(record))).catch(()=>{}) } catch { /* observation cannot drive execution */ }
      }
    }
    try {
      signal.throwIfAborted()
      const prepared = await capabilities.prepare(b)
      requireCheck(await verify(action) === true, 'ACTION_REVOKED')
      signal.throwIfAborted()
      const auth = {workspaceId:b.workspaceId,hostId:b.hostId,root:b.root,runId,
        sessionId:b.sessionId,role:action.sessionRole,
        actionId:id,version,digest:record.digest,operation:'dispatch',
        model:prepared.model,generation:prepared.generation}
      const grant = guard.issue(auth)
      save({generation:auth.generation, modelId:auth.model})
      const recheck = async () => {
        await prepared.attestNow()
        requireCheck(await verify(action) === true, 'ACTION_REVOKED')
        signal.throwIfAborted()
      }
      // UX28 emits dispatching synchronously before writing to the CLI.
      // Reject duplicate writes, including implicit retries after a timeout.
      const admit = () => {
        signal.throwIfAborted()
        requireCheck(!record.dispatched && guard.consume(grant,auth) === true, 'NOT_AUTHORIZED')
        save({status:'running',dispatched:true})
      }
      const reply = await ask({action,prepared,payload,signal,receipt:record,save,admit,recheck})
      requireCheck(record.dispatched, 'NO_DISPATCH_RECEIPT')
      save({...reply,status:'completed'})
    } catch (error) {
      const status = !record.dispatched ? (signal.aborted ? 'cancelled' : 'blocked') :
        record.nativeOutcome === 'cancel' ? 'cancelled' : record.nativeOutcome === 'error' ? 'failed' : 'unknown'
      try { save({status,code:codeOf(error)}) }
      catch {
        record.status = 'unknown'
        record.code = 'RECEIPT_WRITE_FAILED'
      }
    } finally {
      live.delete(id)
      if (closed && !live.size) store.close()
    }
    return structuredClone(record)
  }

  async function reconcile(input) {
    try {
      notReady()
      const record = startRecord(copyAction(input))
      return existing(record) ?? {...record,status:'unknown',code:'NO_RECEIPT'}
    } catch (e) { return blocked(input,codeOf(e)) }
  }
  async function cancel(input) {
    try {
      notReady()
      const record = startRecord(copyAction(input))
      const old = existing(record)
      if (!old || !live.has(record.id)) return old ?? {...record,status:'unknown',code:'NO_RECEIPT'}
      // Abort requests ask the owning adapter to stop; only a correlated native
      // terminal is authoritative once a request has been sent.
      live.get(record.id).abort()
      return {...old,status:'stopping'}
    } catch (e) { return blocked(input,codeOf(e)) }
  }
  return Object.freeze({
    inspect,preflight,dispatch,reconcile,cancel,
    async answer(action) { return blocked(action, 'NO_NATIVE_APPROVAL_CHANNEL') },
    observe(fn) {
      requireCheck(!closed && typeof fn === 'function','INVALID_OBSERVER')
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    close() {
      if (closed) return
      closed = true
      listeners.clear()
      for (const ctl of live.values()) ctl.abort()
      if (!live.size) store?.close()
    }
  })
}
