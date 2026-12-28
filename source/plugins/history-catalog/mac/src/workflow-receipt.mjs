import { createHash } from 'node:crypto'
import { readCheckpoint } from './cross-snapshot.mjs'
import { isCommandId } from './codex-commands.mjs'

const digest=text=>createHash('sha256').update(text).digest('hex')
const valid=value=>typeof value==='string' && value.length>0 && value.length<=512
function requireProof(ok){if(!ok)throw Error('Workflow evidence unavailable')}

// Both the native stream and the persisted DSH call must identify the same
// restricted builtin. Never persist command text, paths or result content.
export function readDigest({toolName,callId,input}){
  if(toolName!=='dsh_plan_readonly.read_only_command'||!isCommandId(callId)||typeof input!=='string'||input.length>4096)return
  try{
    const args=JSON.parse(input),command=args.command
    if(Object.keys(args).length===1&&typeof command==='string'&&command.length<=512&&/^cat [A-Za-z0-9_./][A-Za-z0-9_./-]*$/u.test(command)&&
       command.slice(4).split('/').every(s=>s&&s!=='.'&&s!=='..'))return digest(command)
  }catch{}
}

async function checkpoint(persistence,event,scope,signal){
  let selected,sandbox,started=false,user=false,end,answer
  const calls=new Map()
  const stopProof={feed({seq,type,data}){
    if(seq<event.dshStartSeq){
      if(type==='model/selection')selected=data
      if(type==='sandbox/mode')sandbox=data.mode
      return
    }
    if(seq===event.dshStartSeq){
      requireProof(!started&&type==='turn/start'&&data.turn===event.dshTurn&&
        selected?.provider==='codingns-cli-'+event.adapterId&&selected.model===event.model&&
        (!event.openTools||sandbox==='read-only'))
      started=true
      return
    }
    requireProof(started&&end===undefined&&!['turn/start','model/selection','sandbox/mode','permission/preset','plan/mode'].includes(type))
    if(type==='user/message'&&!data.source?.form){
      requireProof(!user&&data.role==='user'&&data.source?.kind==='user'&&data.id===event.dshMessageId&&data.source.rpcId===event.rpcId)
      user=true
    }
    if(type==='tool/call'&&event.status==='unknown'){
      requireProof(user&&data.turn===event.dshTurn&&isCommandId(data.callId)&&!calls.has(data.callId)&&calls.size<8192)
      if(data.callId===event.openRead?.callId)
        requireProof(readDigest({toolName:data.name,callId:data.callId,input:data.arguments})===event.openRead.commandHash)
      calls.set(data.callId,data.name)
    }
    if(type==='assistant/message'){
      const {message:m}=data
      if(m?.source?.provider===selected.provider){
        requireProof(user&&data.turn===event.dshTurn&&m.source.model===event.model&&m.role==='assistant')
        answer=m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n').trim()
      }
    }
    if(type==='turn/end'){
      requireProof(user&&data.turn===event.dshTurn&&data.reason?.kind==='completed')
      end=seq
    }
  }}
  const page=await readCheckpoint(persistence,event.taskId,scope.workspacePath,{signal,follow:true,stopProof})
  requireProof(end===page.cursor&&page.turnStart===event.dshStartSeq&&page.terminal==='completed'&&
    !page.running&&!page.queued&&!page.openTools&&answer!==undefined)
  if(event.status==='unknown')requireProof(answer&&(!event.openTools||calls.has(event.openRead.callId)))
  return {cursor:end,calls,answer}
}

// Internal Host service only. No send, replay, account changes, session wakeup
// or synthetic tool/result. The workflow owner separately validates the
// dispatch, candidate, report, stop flags and version via its synchronous gate.
export function workflowReconciler({authorize,targetFor,source,provider,getService,hasActivity,store,
  persistence,live,waiting,switching}){
  return async function reconcileWorkflow(id,ref,signal){
    const pending={pending:true}
    if(switching.has(id)||live.has(id)||waiting.has(id))return pending
    switching.add(id)
    try{
      const event=store.receipt(id,{latest:true})
      requireProof(event?.taskId===id&&event.role==='main'&&event.localOnly===true&&event.epoch===0&&
        event.authoritative===true&&event.accepted===true&&event.dispatched===true&&!event.conflict&&!event.stoppingAt&&
        valid(event.requestId)&&valid(event.nativeSessionId)&&valid(event.rpcId)&&valid(event.dshMessageId)&&
        Number.isSafeInteger(event.dshTurn)&&Number.isSafeInteger(event.dshStartSeq)&&
        ['codex','antigravity'].includes(event.adapterId)&&['rpcId','dshMessageId','dshTurn','dshStartSeq','adapterId','model']
          .every(k=>event[k]===ref[k]))
      const codex=event.adapterId==='codex',unknown=event.status==='unknown'
      const completedAt=unknown?event.lastObservedAt:event.completedAt
      requireProof(Number.isSafeInteger(event.startedAt)&&Number.isSafeInteger(completedAt)&&
        completedAt>=event.startedAt&&completedAt<=Date.now()&&(!codex||valid(event.nativeTurnId)))
      if(unknown){
        requireProof(codex&&event.phase==='uncertain'&&(!event.nativeOutcome||event.nativeOutcome==='completed'))
        if(event.openTools)requireProof(ref.readOnly===true&&event.nativeOutcome==='completed'&&event.openTools===1&&
          isCommandId(event.openRead?.callId)&&/^[0-9a-f]{64}$/u.test(event.openRead.commandHash))
        else requireProof((event.openTools??0)===0&&!event.openRead)
      }else requireProof(event.status==='completed'&&event.phase==='completed'&&event.nativeOutcome==='completed'&&
        (event.openTools??0)===0&&!event.openRead)

      const cli=provider(),agent=getService('agents').get(id)
      function guard(cursor){
        signal?.throwIfAborted()
        const gate=ref.check()
        requireProof((gate===true||gate===undefined)&&agent&&agent===getService('agents').get(id)&&agent.status==='idle'&&
          (cursor===undefined||agent.session.seq===cursor+1)&&agent.inbox.nextTurn.length===0&&agent.inbox.nextStep.length===0&&
          !getService('typertGateway').getPendingRemoteEvents().some(e=>String(e.agentId)===id)&&
          provider()===cli&&cli.nativeReceipts===true&&cli.busy(id)===false&&!live.has(id)&&!waiting.has(id)&&
          !store.current(id)&&!store.transition(id))
        const selected=cli.inspect(id)
        requireProof(selected.adapterId===event.adapterId&&selected.modelId===event.model&&
          selected.providerSessionId===event.nativeSessionId&&(!ref.effort||selected.effortId===ref.effort))
      }
      guard()
      const scope=await authorize(id)
      requireProof(!scope.origin.entryKey&&!store.pendingSide(scope)&&!await hasActivity(id))
      const target=await targetFor(scope,event.adapterId)
      requireProof(target.nativeSessionId===event.nativeSessionId&&target.cwd===event.executionRoot&&
        target.workspaceId===event.workspaceId&&target.hostId===event.hostId&&target.model===event.model&&
        (!event.accountScope||event.accountScope===target.accountScope)&&(!event.storeId||event.storeId===target.storeId))
      const view=await checkpoint(persistence,event,scope,signal)
      guard(view.cursor)
      const adapter=source(event.adapterId)
      if(codex){
        const verified=await adapter.verifyContinuation({nativeId:event.nativeSessionId,cwd:target.cwd,
          accountScope:target.accountScope,confirmTurn:event.nativeTurnId,
          ...(unknown?{confirmWorkflow:{event,view,effort:target.effortId}}:{})})
        requireProof(verified?.mode==='continue'&&verified.confirmed?.id===event.nativeTurnId&&
          verified.confirmed.status==='completed'&&(!unknown||verified.confirmed.workflow===true))
      }else requireProof(await adapter.confirmWorkflow(target,event,view.answer.length===0))
      const fresh=await authorize(id)
      requireProof(fresh.project===scope.project&&fresh.epoch===0&&!fresh.origin.entryKey&&fresh.cwd===target.cwd&&
        fresh.route.nativeSessionId===event.nativeSessionId&&fresh.route.effortId===target.effortId&&!await hasActivity(id))
      guard(view.cursor)
      let read
      if(event.openTools){
        const {callId,commandHash}=event.openRead
        const proof=cli.verifyReadTool({sessionId:id,nativeSessionId:event.nativeSessionId,nativeTurnId:event.nativeTurnId,
          rpcId:event.rpcId,dshTurn:event.dshTurn,callId,commandHash,startedAt:event.startedAt,completedAt,cwd:target.cwd})
        requireProof(proof?.stopped===true&&proof.callId===callId&&proof.commandHash===commandHash&&
          /^[0-9a-f]{64}$/u.test(proof.proofHash))
        read={callId,commandHash,proofHash:proof.proofHash,stopped:true,outcome:'unknown'}
      }
      // No await between this last candidate/version check and compare-and-set.
      guard(view.cursor)
      store.confirmWorkflow(event,unknown?{observedAt:Date.now(),originalDigest:digest(JSON.stringify(event)),
        originalOpenTools:event.openTools??0,read}:null)
      return {pending:false,status:'completed'}
    }catch{return pending}
    finally{switching.delete(id)}
  }
}
