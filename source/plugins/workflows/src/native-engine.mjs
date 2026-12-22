import {randomUUID} from 'node:crypto'
import {realpathSync} from 'node:fs'
import {leadService} from './lead-service.mjs'
import {openJournal} from './journal.mjs'
import {nativeContract,nativePrompt,nativeReply,nativeProof,verifyHandOff} from './native-contract.mjs'
import {mediated,profileFor} from './adjudication.mjs'
import {control,advance,makeRun,roleHash,sessionFor,activateStep,step,view as publicRun} from './flow.mjs'
import {normalize,defaultDraft,activeRoles,check,digest,names,readPlan,controlFromText} from './plan.mjs'

const event=(type,text)=>({type,text})
const terminal=r=>['cancelled','completed'].includes(r.phase)
const running=r=>['running','stopping'].includes(r.phase)
const errorText=e=>String(e?.code||e?.message||'会话操作失败').slice(0,320)
const visible=(r,id)=>r.originSessionId===id||r.ownerSessionId===id||r.sessions.some(s=>s.id===id)
const withinLimit=r=>r.calls<Math.min(3000,24+r.stages.flatMap(s=>s.tasks).length*18)

// Only a settled return at the automatic limit can be extended. Keep the counters:
// the next return for this target must stop again, even after a restart.
function reworkOffer(r){
  if(mediated(r)||r.phase!=='blocked'||r.exhausted!==true||r.actionId||r.pending||!withinLimit(r))return
  const [stage,task]=step(r)
  if(!task)return
  const whole=r.current.role==='design'
  if(whole){
    if(stage.status!=='returned'||!(stage.attempts>2)||stage.tasks[0]!==task||
      !stage.tasks.every(t=>t.status==='invalidated'))return
  }else if(r.current.role!=='develop'||task.status!=='returned'||!(task.attempts>=2))return
  const role=whole?'accept':'review', target=whole?stage:task
  const candidate=(whole?stage.tasks.at(-1):task).candidate
  const last=r.usage.at(-1)
  if(!candidate?.snapshotId||candidate.source!=='native'||candidate.projectPlanHash!==r.planHash||
    candidate.snapshotId!==r.evidence.findLast(e=>e.role==='develop')?.snapshotId||
    last?.role!==role||last.status!=='completed')return
  const session=r.sessions.find(s=>s.role===role&&s.stageId===stage.id&&s.taskId===(whole?'':task.id))
  const entry=session?.transcript.at(-1)
  if(entry?.kind!=='return'||entry.text!==target.feedback||session.lastRequestId!==last.actionId||
    (entry.actionId&&entry.actionId!==last.actionId)||(entry.snapshotId&&entry.snapshotId!==candidate.snapshotId)||
    (entry.hash&&entry.hash!==candidate.hash))return
  return {target:target.id,role,returnId:last.actionId,snapshotId:candidate.snapshotId,text:entry.text,reason:entry.reason}
}
function view(r){
  const offer=reworkOffer(r)
  return offer?{...publicRun(r),reworkOffer:offer}:publicRun(r)
}
function block(r,text) {
  r.phase='blocked';r.reason=r.interference=text
  return event('blocked',text)
}
export function nativeEngine({directory,workspaceId,root,hostId,driver,workspace,delay=1450,auto=true}) {
  const profileHash=digest([hostId,workspaceId,root,roleHash,nativeContract])
  const db=openJournal(directory)
  const pending=new Map(),starts=new Map(),timers=new Map(),tokens=new Map()
  let closed=false
  const list=()=>db.list(workspaceId)
  function scope(id) {
    const w=workspace()
    check(w?.id===workspaceId&&w.path===root&&realpathSync(root)===root,'工作区发生变化')
    if(id)check(w.sessionIds.includes(id),'任务已移除，需核对')
  }
  function stable(r){
    scope()
    check(r.profileHash===profileFor(r,profileHash)&&r.roleHash===roleHash&&r.execution==='native','运行环境或协议变化，先核对已有工作')
    check(digest(readPlan(root,r))===r.planHash,'原计划内容已变，已暂停交接')
  }
  const verifyInput=r=>{
    // Before the first repair turn, even a declared path must still match the
    // rejected snapshot. A resumed developer may already have edited it.
    const source=r.adjudication||(r.repair&&!r.repair.started?r.repair:r.reworkSource)
    verifyHandOff(root,source?{...r,current:source}:r)
  }
  async function authorizeRework(r,p){
    check(withinLimit(r),'达到派发上限')
    const offer=reworkOffer(r)
    check(offer&&p.target===offer.target&&p.returnId===offer.returnId&&p.snapshotId===offer.snapshotId,'退回目标或候选已变化，请重新核对')
    check(p.confirmRework===true&&typeof p.text==='string'&&p.text.trim()&&p.text.length<=4000,'请确认额外返工风险并填写补充要求')
    const record=db.load(offer.returnId),a=record?.data
    check(record?.phase==='settled'&&record.receipt?.status==='completed'&&a.runId===r.id&&
      a.id===offer.returnId&&a.role===offer.role&&a.controlVersion===r.revision&&
      r.sessions.some(s=>s.id===a.sessionId&&s.lastRequestId===a.id),'最后退回回执不符')
    // Older transcripts have no snapshot metadata. Re-read the exact native turn,
    // including its original prompt and binding, before accepting an extension.
    const observed=await driver.inspect(a.sessionId,a.id,a.binding,a.prompt,a.ownerState)
    check(observed.status==='completed'&&!observed.interference,'无法核实最后退回回执')
    const answer=nativeReply(a.role,observed.text,observed.finalTextOffset)
    check(answer.kind==='return'&&answer.text===offer.text&&(!offer.reason||offer.reason===answer.reason),'退回结论已变化')
    for(const s of r.sessions){
      scope(s.id)
      check((await driver.latest(s.id))?.requestId===s.lastRequestId,'任务窗口收到新的输入，请核对后结束本次运行')
    }
    for(const id of new Set([r.originSessionId,...r.sessions.map(s=>s.id)])){
      scope(id)
      check(await driver.idle(id),'执行尚未空闲，禁止额外返工')
    }
    scope(p.sessionId)
    check(!closed,'工作流已关闭')
    stable(r)
    const source={role:a.role,stageId:r.current.stageId,taskId:a.role==='review'?r.current.taskId:''}
    verifyHandOff(root,{...r,current:source})
    return safeEdit(r,next=>{
      next.revision++
      next.exhausted=false
      next.phase='running';next.reason='';next.interference=''
      next.reworkSource=source
      const text=(a.role==='review'?'任务 ':'阶段 ')+offer.target+' 额外返工一次，补充要求为 '+p.text.trim()
      next.instructions.push(text)
      return {...event('authorizeRework',text),caller:p.sessionId,target:offer.target,
        returnId:offer.returnId,snapshotId:offer.snapshotId}
    })
  }
  function schedule(r,ms=delay) {
    if(!r||closed||!auto||r.phase==='creating')return
    const chat=leads.forRun(r)?.chat
    if((terminal(r)||r.phase==='blocked')&&(!chat||r.actionId))return
    if(chat?.phase==='unknown'&&!r.actionId)ms=Math.max(10000,ms)
    clearTimeout(timers.get(r.id))
    const timer=setTimeout(()=>{timers.delete(r.id);void tick(r.id)},ms)
    timer.unref?.();timers.set(r.id,timer)
  }
  const peek=id=>db.read(id)
  const safeEdit=(r,fn)=>db.edit(r.id,r.version,fn)
  const finish=(r,tx,phase,receipt)=>{
    if(r.actionId){
      tx.mark(tx.load(r.actionId).phase,phase,receipt)
      r.actionId=null
    }
  }
  async function preflight(input,caller){
    const draft=normalize(input)
    const issues=[],cache=new Map(),actual={}
    let plan=''
    try{scope(caller);plan=readPlan(root,draft)}catch(e){issues.push(errorText(e))}
    for(const role of activeRoles(draft)){
      const b=draft.roles[role],key=digest(b)
      if(b.provider==='api'){issues.push(names[role]+' · 该 API 未证明硬性费用上限，不会改用订阅');continue}
      if(!cache.has(key))cache.set(key,driver.preflight(b))
      const result=await cache.get(key)
      if(!result.ok)issues.push(names[role]+' · '+result.code+' · '+b.model+' '+b.effort)
      else actual[role]=result
    }
    const key=digest([draft,caller,digest(plan),actual,profileHash])
    return {plan,key,draft,actual,ready:!issues.length,issues,execution:'native'}
  }
  const pinned=(r,role)=>({...r.roles[role],model:r.actual[role].model})
  const leads=leadService({db,workspaceId,root,hostId,driver,profileHash,preflight,scope,schedule,view,pinned,open:()=>!closed})
  const createRole=async(r,role)=>{
    const s=sessionFor(r)
    if(s.native)return s
    const title='工作流 '+r.id.slice(0,6)+' · '+[s.taskId||s.stageId,s.title.split(' · ').at(-1)].filter(Boolean).join(' · ')
    const {sessionId}=await driver.create({workspaceId,title,binding:pinned(r,role)})
    scope(sessionId)
    check(!r.sessions.some(v=>v.id===sessionId)&&sessionId!==r.originSessionId,'重复的任务身份')
    Object.assign(s,{id:sessionId,native:true,title})
    return s
  }
  async function start(caller,p,key) {
    check(!leads.current(caller),'请在总角色主输入框安排下一轮任务')
    const previous=db.find(key)
    if(previous){
      const old=peek(previous)
      check(old.originSessionId===caller&&old.draftHash===digest(normalize(p.draft)),'启动请求冲突')
      return {run:view(old)}
    }
    const preview=tokens.get(p.previewId)
    check(preview&&Date.now()-preview.at<600000,'预检已过期')
    const {plan,key:fresh,draft,ready,actual}=await preflight(p.draft,caller)
    check(ready&&fresh===preview.key&&!closed,'预检或项目身份已变化，请重新核对')
    tokens.delete(p.previewId)
    check(!list().some(r=>!terminal(r)),'本项目已有工作流，请先结束或核对原任务')
    check(!leads.current(caller),'请在总角色主输入框安排下一轮任务')
    const initial=makeRun({draft,owner:caller,workspaceId,plan,execution:'native',hostId,profileHash})
    Object.assign(initial,{phase:'creating',originSessionId:caller,actual})
    const r=db.create(initial,key)
    try{
      const s=await createRole(r,r.mode)
      const saved=safeEdit(r,next=>{
        next.ownerSessionId=s.id;next.sessions=[s];next.phase='running'
        return event('owner',s.title+' 已创建')
      })
      schedule(saved,0)
      return {run:view(saved)}
    }catch(e){
      const saved=safeEdit(r,next=>block(next,'总角色创建未确认，请检查左栏任务并结束本次启动。'+errorText(e)))
      return {run:view(saved)}
    }
  }
  async function unexpected(r,all){
    const a=r.actionId&&db.load(r.actionId)?.data
    for(const s of r.sessions){
      if(!s.native||s.id===a?.sessionId||(!all&&s.id!==r.ownerSessionId))continue
      scope(s.id)
      const last=await driver.latest(s.id)
      const isOwner=s.id===r.ownerSessionId
      const expected=isOwner&&r.leadId?leads.forRun(r)?.state.lastRequestId:s.lastRequestId
      if(!last?.requestId||last.requestId===expected)continue
      const command=controlFromText(last.text||'')
      return safeEdit(r,(next,tx)=>{
        const v=next.sessions.find(x=>x.id===s.id)
        v.lastRequestId=last.requestId
        if(isOwner&&['stopAfter','pause','cancel','resume'].includes(command.command)){
          try{return control(next,command,tx)}catch{}
        }
        if(isOwner&&last.text)next.instructions.push(last.text.slice(0,4000))
        const warning=s.title+' 收到工作流外的输入，已停派。核对该窗口、在途动作和文件后再决定是否重试。'
        if(next.actionId){
          const a=tx.load(next.actionId)
          if(a.phase==='sent'){next.phase='stopping';next.revision++;next.afterStop='blocked';next.interference=warning;next.reason=warning;return event('stopping',warning)}
          finish(next,tx,'cancelled')
        }
        return block(next,warning)
      })
    }
    return null
  }
  async function dispatch(r){
    stable(r)
    check(withinLimit(r),'达到派发上限')
    const change=await unexpected(r,true)
    if(change)return change
    const role=r.current.role
    verifyInput(r)
    const s=await createRole(r,role)
    if(closed)return
    const latest=peek(r.id)
    if(latest.version!==r.version){
      // A pause while creating a window must not leave an orphan that can issue a turn.
      if(!latest.sessions.some(x=>x.key===s.key))return safeEdit(latest,next=>{next.sessions.push(s);return event('created',s.title+' 未派工')})
      return latest
    }
    const out=safeEdit(r,(next,tx)=>{
      const actual=next.sessions.find(x=>x.key===s.key)
      if(!actual)next.sessions.push(s)
      activateStep(next)
      const prompt=nativePrompt(next)
      check(prompt.length<=100000,'交接资料过长，请缩小任务范围')
      ;(actual||s).status='active'
      const owner=next.leadId&&s.id===next.ownerSessionId
      const ownerState=owner?leads.forRun(next)?.state:undefined
      check(!owner||ownerState,'主会话绑定已丢失')
      tx.enqueue({sessionId:s.id,role,binding:pinned(r,role),prompt,controlVersion:r.revision,ownerState})
      return event('queued',s.title+' 待派发')
    })
    return send(out)
  }
  async function send(r){
    const {data:a}=db.load(r.actionId)
    if(closed||r.phase!=='running')return
    stable(r);scope(a.sessionId)
    verifyInput(r)
    const sent=safeEdit(r,(next,tx)=>{
      check(next.revision===a.controlVersion,'派工指令过期')
      tx.mark('queued','sent');next.calls++
      if(next.repair)next.repair.started=true
      const s=next.sessions.find(x=>x.id===a.sessionId)
      s.lastRequestId=a.id
      return event('sent',s.title+' · '+names[a.role])
    })
    const stillCurrent=()=>{
      const m=peek(r.id)
      check(!closed&&m.phase==='running'&&m.actionId===a.id&&m.revision===a.controlVersion,'本轮授权已撤回')
      scope(a.sessionId)
      if(m.reworkSource||m.adjudication){stable(m);verifyInput(m)}
      if(r.repair&&!r.repair.started){stable(m);verifyInput(r)}
    }
    await driver.send({...a,requestId:a.id,authorize:stillCurrent,previousRequestId:a.ownerState?a.ownerState.lastRequestId:r.sessions.find(s=>s.id===a.sessionId)?.lastRequestId??null})
    return sent
  }
  async function reconcile(r) {
    const record=db.load(r.actionId),a=record.data
    if(record.phase==='queued')return send(r)
    const receipt=await driver.inspect(a.sessionId,a.id,a.binding,a.prompt,a.ownerState)
    if(closed||r.version!==peek(r.id).version)return
    if(['running','waiting','queued'].includes(receipt.status)){
      if(r.phase==='stopping')await driver.cancel(a.sessionId,a.id)
      else {
        const change=await unexpected(r,false)
        if(change)return change
        const notice=names[a.role]+' 窗口需要处理原生审批或输入'
        const waiting=receipt.status==='waiting'&&!r.reason
        const resumed=receipt.status==='running'&&r.reason===notice
        // A control may have advanced the run while checking other windows.
        if((waiting||resumed)&&!closed&&r.version===peek(r.id).version)return safeEdit(r,next=>{
          next.reason=waiting?notice:''
          return waiting?event('input',notice):event('inputCleared',names[a.role]+' 窗口已继续运行')
        })
      }
      return r
    }
    if(receipt.status==='unknown'&&Date.now()-r.updatedAt<10000)return r
    if(['unknown','interference'].includes(receipt.status)||receipt.interference){
      return safeEdit(r,(next,tx)=>{
        tx.mark('sent','unknown',{status:receipt.status})
        const detail=receipt.code==='NATIVE_RECEIPT_UNCONFIRMED'&&receipt.detail?'。'+receipt.detail:''
        return block(next,names[a.role]+' 回执不明或收到意外操作，禁止自动重发。'+(receipt.code||'')+detail)
      })
    }
    if(a.ownerState)check(receipt.ownerState?.lastRequestId===a.id,'总角色原生回执未确认')
    const stopping=r.phase==='stopping'||r.revision!==a.controlVersion
    let answer,proof,problem
    if(!stopping&&receipt.status==='completed'){
      try{
        stable(r)
        // A terminal model message can accompany a process that never started.
        // Neither a pass nor a return is evidence about the candidate in that case.
        check(receipt.executionIssue!=='BWRAP_NAMESPACE_DENIED',
          names[a.role]+'窗口的命令均未能启动，bwrap 无权创建命名空间。请核对该窗口的执行环境和文件，恢复后重试本步骤。')
        answer=nativeReply(a.role,receipt.text,receipt.finalTextOffset)
        proof=nativeProof(root,r,a,answer)
      }catch(e){problem=errorText(e)}
    }
    return safeEdit(r,(next,tx)=>{
      if(a.ownerState)leads.changeState(next,receipt.ownerState)
      finish(next,tx,'settled',{status:receipt.status,code:receipt.executionIssue||receipt.code})
      delete next.reworkSource
      next.usage.push({actionId:a.id,role:a.role,...a.binding,status:receipt.status})
      const s=next.sessions.find(x=>x.id===a.sessionId)
      s.status='done';next.reason=''
      if(stopping){
        if(next.afterStop==='blocked'||receipt.status!=='cancelled')return block(next,next.interference||'停令后回合已结束，请核对现有结果')
        next.phase=next.afterStop||'paused';next.reason='已核实在途回合停止，继续前请核对工作区'
        return event(next.phase,next.reason)
      }
      if(problem||receipt.status!=='completed')return block(next,problem||names[a.role]+' 回合已中止或失败。'+(receipt.code||receipt.status))
      const copy=structuredClone(next)
      try{
        const result=advance(copy,answer,proof)
        // A too-large handoff must leave the sender in place to shorten its
        // receipt. Never truncate a finding or start a partial repair.
        if(copy.adjudication||(answer.kind==='adjudicate'&&copy.repair))
          check(nativePrompt(copy).length<=100000,'交接资料过长，请原角色精简回执，保留全部意见和依据')
        if(!mediated(copy)&&answer.kind==='return'&&a.role==='accept'){
          const stage=copy.stages.find(x=>x.id===s.stageId)
          stage.feedback=answer.text
        }
        Object.assign(next,copy)
        if(!next.current&&['completed','paused'].includes(next.phase)&&
          (a.role==='accept'||proof?.repairRole==='accept'||r.adjudication?.role==='accept')&&!next.finalSummary){
          next.finalSummary=true
          const repairs=next.stages.some(s=>s.repair||s.tasks.some(t=>t.repair))
          next.report='汇报整个项目结果和各阶段决定，标注验证范围、遗留问题。'+(next.mode==='architect'?'逐项解释关键决定的依据。':'不补充原因。')+
            (mediated(next)?'依据 independentPasses 仅列独立通过的项目。overruled 单列为总师裁定放行，说明采纳和驳回的理由。':'')+
            (repairs?'依据 independentPasses 列明实际通过的评审和验收。逐项注明 repairedWithoutRecheck 中的任务已修复、未复审，阶段已修复、未复验。阶段修复结果以 stageRepairs 为准。':'')
          next.current={role:next.mode,stageId:'',taskId:''}
          if(next.phase==='paused')return result
          next.phase='running';next.reason=''
          return event('report',r.adjudication?.role==='accept'?'总师裁定放行，等待最终总结':
            proof?.repairRole==='accept'?'阶段已修复、未复验，等待最终总结':'阶段已验收，等待最终总结')
        }
        return result
      }catch(e){return block(next,errorText(e))}
    })
  }
  async function transact(id){
    const r=peek(id)
    if(!r||closed)return
    if(!r.actionId&&leads.forRun(r)?.chat)return leads.discuss(r)
    if(terminal(r)||['creating','blocked'].includes(r.phase))return
    try{
      if(!running(r))return await unexpected(r,false)
      return r.actionId?await reconcile(r):await dispatch(r)
    }catch(err){
      const last=peek(id)
      if(last.version!==r.version&&(!last.actionId||last.phase==='stopping'))return
      return safeEdit(last,(next,tx)=>{
        if(next.actionId){
          const rec=tx.load(next.actionId)
          if(rec.phase==='queued')finish(next,tx,'cancelled')
          else if(rec.phase==='sent')tx.mark('sent','unknown')
        }
        return block(next,'已停止派工，请核对任务。'+errorText(err))
      })
    }
  }
  function tick(id) {
    if(pending.has(id))return pending.get(id)
    const job=transact(id).catch(()=>{}).finally(()=>{
      pending.delete(id)
      if(!closed)schedule(peek(id))
    })
    pending.set(id,job);return job
  }
  async function rpc(method,p) {
    const caller=p.sessionId
    scope(caller)
    check(p.workspaceId===workspaceId,'工作区不符')
    if(method==='workflows/lead')return leads.show(caller)
    if(method==='workflows/submit')return leads.submit(p)
    if(method==='workflows/list')return {runs:list().filter(r=>visible(r,caller)).map(view)}
    if(method==='workflows/draft')return {draft:db.draft(workspaceId,caller)||defaultDraft(),execution:'native'}
    if(method==='workflows/saveDraft'){
      const draft=normalize(p.draft);db.save(workspaceId,caller,draft);return {draft}
    }
    if(method==='workflows/preview'){
      const {plan,key,...out}=await preflight(p.draft,caller),previewId=randomUUID()
      if(tokens.size>60)tokens.delete(tokens.keys().next().value)
      if(out.ready)tokens.set(previewId,{at:Date.now(),key})
      return {...out,previewId}
    }
    if(method==='workflows/start'){
      check(typeof p.previewId==='string','需要预检')
      const key=digest([workspaceId,caller,p.previewId])
      if(!starts.has(key))starts.set(key,start(caller,p,key).finally(()=>starts.delete(key)))
      return starts.get(key)
    }
    const r=peek(p.runId)
    check(r&&visible(r,caller),'任务不属于本会话')
    if(method==='workflows/get')return {run:view(r)}
    check(method==='workflows/control'&&[r.ownerSessionId,r.originSessionId].includes(caller),'请回到总角色窗口')
    check(Number.isSafeInteger(p.version)&&p.version===r.version,'状态已更新，请刷新后再试')
    if(r.leadId)check(leads.forRun(r)&&!terminal(r),'历史轮次只能查看，请回到当前总角色会话')
    let updated
    if(p.command==='authorizeRework'){
      updated=await authorizeRework(r,p)
    }else if(p.command==='recheck'||(p.command==='cancel'&&r.phase==='blocked')){
      check(r.phase==='blocked','仅限待核对运行')
      if(p.command==='recheck'){
        check(r.sessions.length&&r.current&&!r.exhausted&&p.confirm===true&&typeof p.text==='string'&&p.text.trim()&&p.text.length<=4000,'核对后请填写重试说明')
        stable(r)
      }
      for(const s of r.sessions){
        check(await driver.idle(s.id),'执行尚未空闲，禁止重试')
        s.lastRequestId=(await driver.latest(s.id))?.requestId
      }
      if(p.command==='recheck'&&r.actionId){
        const {phase,data:a}=db.load(r.actionId)
        if(phase==='unknown'&&r.revision===a.controlVersion){
          const observed=await driver.inspect(a.sessionId,a.id,a.binding,a.prompt,a.ownerState)
          if(observed.status==='completed'&&!observed.interference){
            updated=safeEdit(r,(next,tx)=>{
              tx.mark('unknown','sent')
              next.phase='running';next.reason='';next.interference=''
              return event('reconcile','已匹配原任务终态，沿用原回执。'+p.text)
            })
            schedule(updated,0)
            return {run:view(updated)}
          }
        }
      }
      updated=safeEdit(r,(next,tx)=>{
        finish(next,tx,'closedByOwner')
        next.sessions=r.sessions;next.reason='';next.interference=''
        if(p.command==='cancel'){next.phase='cancelled';return event('cancelled','已核对结束')}
        next.revision++;next.instructions.push(p.text)
        next.phase=next.pending?'waiting':'running'
        if(next.pending)next.pending.revision=next.revision
        return event('recheck',p.text)
      })
    }else{
      if(terminal(r)&&r.phase==='completed'&&p.command==='instruct')check(!list().some(x=>!terminal(x)),'本项目已有运行中的工作流')
      updated=safeEdit(r,(m,tx)=>control(m,p,tx))
    }
    schedule(updated,0)
    return {run:view(updated)}
  }
  return {rpc,tick,admits:leads.admits,health(){
    const all=list()
    return {workspaceId,active:all.filter(x=>!terminal(x)).length,
      unsettled:all.filter(x=>!!x.actionId).length+db.leads().filter(l=>l.chat).length}
  },recover(){
    for(const r of list()){
      if(r.phase==='creating')safeEdit(r,next=>block(next,'上次创建被打断，请检查任务列表并结束本次启动'))
      else schedule(r,1000)
    }
  },async close(){
    closed=true
    for(const t of timers.values())clearTimeout(t)
    await Promise.allSettled([...pending.values(),...starts.values(),...leads.closing()])
    db.close()
  }}
}
