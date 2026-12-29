import {check} from './plan.mjs'
import {unconfirmed,checking,startCheck,pendingCheck,checkFiles} from './team-recovery.mjs'
import {inPlan,readOnlyTurn} from './team-design.mjs'
import {pending,terminal} from './team-journal.mjs'
import {dispatchById,inactive} from './team-plan.mjs'
import {acknowledge,batch,claimable,markUnknown,observedOwnerQuestion,openLease,settle} from './team-mailbox.mjs'

export const itemById=(run,id)=>run.outbox.find(x=>x.id===id)
export const sessionLease=(run,sessionId)=>run?.outbox.find(o=>o.sessionId===sessionId&&openLease(o))
const ending=new Set(['completed','cancelled','failed'])
const issue=e=>String(e.code||e.message||'会话连接异常').slice(0,240)
const visible=r=>r.outbox.filter(openLease).map(o=>({...o,owner:r.owner,runId:r.id}))

// All workspaces get their own runner. A single transactional claim per
// delivery is the only place where this scheduler grants an execution slot.
export function runner({book,workspaceId,root,driver,member,bind,release,delay=1300,auto=true}){
  let stopped=false,timer,current
  const edit=(id,type,fn,detail={})=>book.edit(id,null,{type,...detail},fn)
  const leases=()=>book.live(workspaceId).flatMap(x=>visible(book.read(x.id)))
  function available(r,o) {
    const d=dispatchById(r,o.dispatchId)
    const other=leases().filter(x=>x.id!==o.id)
    if(other.some(x=>x.sessionId&&x.sessionId===o.sessionId))return false
    if(d){
      if(other.filter(x=>x.dispatchId).length>=4)return false
      if(other.some(x=>x.write||!readOnlyTurn(d)))return false
    }
    return true
  }
  function canWrite(r,o) {
    if(o.dispatchId)return !readOnlyTurn(dispatchById(r,o.dispatchId))
    return r.authority.coordinatorWrites&&!leases().some(x=>x.id!==o.id)
  }
  function permitted(o) {
    const r=book.read(o.runId)
    const now=itemById(r,o.id)
    check(!stopped&&r.phase==='running'&&now.phase==='sending'&&now.sessionId===o.sessionId&&
      member(o.sessionId)&&book.binding(o.sessionId)?.runId===r.id,'投递前身份或状态变化')
    if(now.write){
      const owner=driver.authority(r.owner)
      const worker=driver.authority(o.sessionId)
      check(worker.write&&owner.write,'原生写入权限已变更')
      if(now.dispatchId&&worker.full)check(r.authority.full&&owner.full,'主控的审批设置已变更')
    }
  }
  function hold(run,id,error,uncertain=false,draft){
    if(stopped)return
    const now=book.read(run)
    const o=itemById(now,id)
    if(!o||terminal(now)||!pending(o))return
    edit(run,'delivery_issue',r=>{
      const item=itemById(r,id)
      const reason=issue(error)
      if(uncertain)return markUnknown(r,item,reason)
      item.phase=r.phase==='stopping'?'cancelled':'queued'
      item.reason=reason
      if(draft&&item.phase==='queued')item.draft=draft
      const d=dispatchById(r,item.dispatchId)
      if(d&&!inactive(d))d.phase=item.phase
      if(r.phase==='stopping'){
        if(!r.outbox.some(pending))r.phase='cancelled'
      }else if(r.phase==='running'){
        r.phase='blocked'
        r.reason=reason
      }
    },{request:id})
  }
  async function send(id,key){
    let r=book.read(id),o=itemById(r,key)
    if(stopped||o?.phase!=='queued'||o.awaitResume||r.phase!=='running'||!available(r,o))return
    let attempted=false,opening=false,draft
    try{
      const d=dispatchById(r,o.dispatchId)
      if(d&&!o.sessionId){
        const choice=await driver.preflight(o.binding)
        check(choice.ok,choice.code||'模型预检失败')
        const binding={provider:choice.provider,model:choice.model,effort:choice.effort}
        if(stopped)return
        const claimed=edit(id,'open_worker',next=>{
          const item=itemById(next,key)
          if(next.phase!=='running'||item.phase!=='queued'||!available(next,item))return false
          item.phase='opening'
          item.binding=binding
          const job=dispatchById(next,item.dispatchId)
          job.binding=binding
          return true
        },{dispatch:d.id})
        if(!claimed)return
        const group=d.groupTasks?.length?r.tasks.find(t=>t.id===d.task).group:d.task
        const title='工作流 '+r.id.slice(0,6)+' · '+group+' · '+d.title
        const {sessionId}=await driver.create({workspaceId,title,binding,draft:o.draft,opening(){
          const latest=book.read(id)
          check(!stopped&&latest.phase==='running'&&itemById(latest,key)?.phase==='opening'&&
            (!o.draft||member(o.draft.sessionId)&&!book.binding(o.draft.sessionId)),'创建前运行状态或窗口已变化')
          opening=true
        },retainDraft:window=>{draft=window}})
        check(member(sessionId),'新会话尚未加入工作区')
        edit(id,'worker_created',next=>{
          const item=itemById(next,key)
          const job=dispatchById(next,d.id)
          check(item.phase==='opening'&&!book.binding(sessionId),'新窗口已占用')
          delete item.draft
          job.sessionId=item.sessionId=sessionId
          book.bindingFor(next,sessionId,{kind:'worker',dispatch:d.id})
          item.phase=next.phase==='stopping'?'cancelled':'queued'
          if(item.phase==='cancelled'){
            job.phase='cancelled'
            if(!next.outbox.some(pending))next.phase='cancelled'
          }
        },{session:sessionId,dispatch:d.id})
        opening=false
        r=book.read(id)
        o=itemById(r,key)
        if(stopped||r.phase!=='running'||o.phase!=='queued')return
      }
      const session=o.sessionId
      check(member(session),'原会话已移出工作区')
      if(!await driver.idle(session)||stopped)return
      // After a Host restart the journal can outlive both resident agents.
      // Resolve them before reading authority, preparing a worker or binding tools.
      const needsOwner=d&&!d.readOnly
      if(needsOwner){
        check(member(r.owner),'主控会话已移出工作区')
        await driver.attach({workspaceId,path:root,sessionId:r.owner,binding:r.selection})
        if(stopped)return
      }
      await driver.attach({workspaceId,path:root,sessionId:session,binding:o.binding})
      if(!await driver.idle(session,true)||stopped)return
      const live=book.read(id)
      if(live.version!==r.version||live.phase!=='running'||itemById(live,key)?.phase!=='queued'||!available(live,o))return
      check(member(session)&&(!needsOwner||member(r.owner)),'原会话已移出工作区')
      if(d){
        const owner=d.readOnly?null:driver.authority(r.owner)
        check(d.readOnly||owner.write,'主控已收回写入权限')
        driver.prepare(session,d.readOnly,!!(r.authority.full&&owner?.full))
      }
      const before=await driver.latest(session,true)
      if(stopped)return
      const delivery=edit(id,'claim',next=>{
        const entry=itemById(next,key)
        if(next.phase!=='running'||entry.phase!=='queued'||!available(next,entry))return
        const job=dispatchById(next,entry.dispatchId)
        const previous=next.outbox.findLast(x=>x.id!==key&&x.sessionId===session&&x.phase==='settled')
        if(entry.retryOf)check(previous?.id===entry.retryOf&&previous.undelivered&&
          previous.dispatchId===entry.dispatchId&&(!previous.thread||previous.thread===before.thread),
          '请核对原派工的原生会话和未送达回执')
        const expected=dispatchById(next,entry.dispatchId)?.manual??previous?.id??entry.previousRequestId??null
        check((before.requestId??null)===expected,'原会话出现未核对的输入')
        if(job){
          check(!inactive(job)&&job.sessionId===session,'协作者状态已变化')
          job.phase='running'
          delete job.manual
          book.bindingFor(next,session,{kind:'worker',dispatch:job.id})
        }
        if(job?.design||job?.nativeHash){
          entry.plan=inPlan(job)
          entry.nativeHash=job.nativeHash
          check(entry.plan||entry.nativeHash,'同一原生线程尚未核实')
          check(typeof driver.planMatches==='function','本机未提供原生 Plan 协作能力')
        }
        entry.write=canWrite(next,entry)
        entry.phase='sending'
        entry.startedAt=Date.now()
        entry.previousRequestId=expected
        if(before.thread)entry.thread=before.thread
        delete entry.reason
        return {...entry,runId:id}
      },{request:key,session})
      if(!delivery)return
      bind(session)
      await driver.send({sessionId:session,requestId:key,prompt:delivery.prompt,binding:delivery.binding,
        attachments:delivery.attachments,previousRequestId:delivery.previousRequestId,
        plan:delivery.plan,nativeHash:delivery.nativeHash,
        beforePlan:()=>permitted(delivery),
        authorize(){
          permitted(delivery)
          if(delivery.plan!==undefined)check(driver.planMatches(session,delivery.plan,delivery.nativeHash),
            '派工模式或原生会话不符')
          attempted=true
        }})
      edit(id,'accepted',next=>{
        const entry=itemById(next,key)
        if(entry.phase==='sending')entry.phase='sent'
        acknowledge(next,entry)
      },{request:key,session})
    }catch(e){
      // The call may have reached the Host. Only the original request in
      // history can resolve it. Never enqueue a speculative replacement.
      if(!attempted)hold(id,key,e,opening&&!draft,draft)
    }
  }
  const flights=new Map(),lifetime=new AbortController()
  function watch(id,key,explicit=false) {
    if(flights.has(key))return flights.get(key)
    const job=inspect(id,key,explicit).finally(()=>flights.delete(key))
    flights.set(key,job)
    return job
  }
  async function inspect(id,key,explicit) {
    let r=book.read(id),o=itemById(r,key)
    if(!o||!openLease(o)||stopped)return
    if(o.phase==='unknown'&&!explicit&&(!checking(o)||r.phase!=='running'||Date.now()<o.verification.next))return
    if(checking(o)&&!explicit&&Date.now()>=o.verification.until){
      edit(id,'receipt_expired',next=>pendingCheck(next,itemById(next,key),Date.now(),
        '自动核对已超时，请核对原生工具、会话及工作区后重新核对。',true,false),{request:key})
      return
    }
    if(!o.sessionId||o.phase==='opening')return hold(id,key,Error('创建窗口时中断，请核对项目列表'),true)
    const session=o.sessionId,version=r.version,d=dispatchById(r,o.dispatchId)
    const verify=o.phase==='unknown'&&(!!o.verification||o.reason===unconfirmed)
    const guard=()=>{
      if(stopped||!member(session)||!member(r.owner)||book.read(id)?.version!==version||
         book.binding(session)?.runId!==id||book.binding(r.owner)?.runId!==id)return false
      checkFiles(root,r,d)
      return true
    }
    const safeRead=!!(d?.readOnly&&d.proposed&&d.check&&d.candidate?.hash&&r.delivery&&!o.write)
    let result
    try{
      check(member(session),'会话所属项目已变化')
      if(verify)check(guard(),'派工状态已变化')
      const proof=verify?{check:guard,readOnly:safeRead,
        signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(30000)])}:{}
      const observedOwnerPrompt=observedOwnerQuestion(r,o)?o.prompt:undefined
      result=await driver.inspect(session,key,o.binding,o.attachments?.length||o.observed?undefined:o.prompt,
        undefined,{managed:true,explicit,observedOwnerPrompt,thread:o.thread,plan:o.plan,nativeHash:o.nativeHash,...proof})
      if(o.plan!==undefined&&result.status==='completed')check(result.nativeHash&&
        (!o.nativeHash||result.nativeHash===o.nativeHash)&&driver.planMatches(session,o.plan,result.nativeHash),
        '不能核实原生 Plan 或同一执行线程')
      if(verify&&result.verified)check(guard(),'核对期间状态已变化')
    }catch(e){result={status:'unknown',code:issue(e)}}
    if(stopped)return
    r=book.read(id)
    o=itemById(r,key)
    if(!openLease(o)||verify&&r.version!==version)return
    if(result.code==='ADMISSION_BLOCKED'&&result.undelivered&&
      (r.version!==version||book.binding(session)?.runId!==id||!member(session)))return
    if(!verify&&result.retryable&&result.code===unconfirmed&&r.phase==='running'&&
        !o.observed&&!o.attachments?.length&&o.phase!=='unknown'){
      edit(id,'receipt_check',next=>startCheck(itemById(next,key),Date.now()),{request:key,session})
      return
    }
    if(verify&&!(explicit&&!o.verification&&['cancelled','failed'].includes(result.status)&&result.code!=='MISSING_FINAL_ANSWER')){
      // Never promote an empty answer to a delivery. A verified *ended*
      // worker without a handoff reports failure to its original coordinator.
      const empty=result.code==='MISSING_FINAL_ANSWER'&&result.status==='failed'&&d&&
        !d.proposed&&!d.question&&!d.submission&&!d.redesign
      if(!result.verified||!(empty||result.status==='completed'&&!result.executionIssue)){
        const retry=result.retryable||['running','queued','waiting'].includes(result.status)
        const reason=retry?'原生回执仍未确认，请核对工具、原会话及工作区。':
          '无法自动确认原请求，请人工核对。'+(result.code||result.executionIssue||'')
        edit(id,'receipt_wait',next=>{
          const entry=itemById(next,key)
          if(!entry.verification)entry.verification={state:'manual',attempts:0}
          pendingCheck(next,entry,Date.now(),reason,!retry)
        },{request:key,session})
        return
      }
    }
    if(['running','waiting','queued'].includes(result.status)){
      // Native approvals stay in the original window. Expose only the kind,
      // never the question, command arguments or the authority to answer.
      const input=result.status==='waiting'?(['approval','question'].includes(result.input)?result.input:'other'):undefined
      if(o.phase!=='sent'||o.input!==input)edit(id,input?'native_wait':o.input?'native_resume':'reconciled',next=>{
        const entry=itemById(next,key)
        entry.phase='sent'
        if(input)entry.input=input
        else delete entry.input
        acknowledge(next,entry)
      },{request:key,session,status:input})
      if(r.phase==='stopping'&&result.status!=='queued')await driver.cancel(session,key)
      return
    }
    if(!ending.has(result.status)){
      // The event can precede the durable message during first-step claim.
      if(!explicit&&Date.now()-(o.startedAt??o.at)<12000)return
      return hold(id,key,Error(result.detail||result.code||'请核对原生请求及工作区'),true)
    }
    edit(id,'native_end',next=>{
      const entry=itemById(next,key)
      if(!openLease(entry))return
      delete entry.input
      if(verify&&result.verified){
        entry.verification={...entry.verification,state:'verified',completedAt:Date.now(),
          attempts:(entry.verification?.attempts??0)+1,next:undefined}
        delete entry.reason
        next.lastVerification={request:key,session,at:entry.verification.completedAt,
          attempts:entry.verification.attempts,manual:explicit,missingAnswer:result.code==='MISSING_FINAL_ANSWER'}
        if(next.phase==='blocked'&&next.reason===unconfirmed&&!next.outbox.some(x=>x.id!==key&&x.phase==='unknown'))
          next.reason='已核对原生回合，请确认后继续'
      }
      if(entry.kind==='intervention'){
        entry.phase='settled'
        entry.outcome=result.status
        entry.endedAt=Date.now()
        if(next.phase==='stopping'&&!next.outbox.some(pending))next.phase='cancelled'
        return
      }
      if(entry.plan!==undefined&&result.status==='completed'){
        const job=dispatchById(next,entry.dispatchId)
        job.nativeHash=entry.nativeHash=result.nativeHash
        entry.modeVerified=true
      }
      settle(next,entry,result)
      if(result.reconciled&&next.phase==='blocked'&&!next.outbox.some(o=>o.phase==='unknown')){
        next.reason='已核实原模型和同一原生线程的完成回执，请核对后继续'
      }
    },{session,request:key,status:result.status,reconciled:result.reconciled,verified:result.verified})
    release(session)
  }
  async function tick(){
    if(stopped)return
    for(const r of book.live(workspaceId)){
      try{
        const id=r.id
        for(const o of book.read(id).outbox.filter(openLease))await watch(id,o.id)
        const latest=book.read(id)
        if(stopped||latest.phase!=='running'||latest.outbox.some(checking))continue
        const addressees=new Set(latest.messages.filter(m=>claimable(latest,m)).map(m=>m.to))
        for(const session of addressees){
          if(latest.outbox.some(o=>o.sessionId===session&&pending(o)))continue
          if(member(session)&&await driver.idle(session))edit(id,'messages_claimed',run=>batch(run,session),{session})
        }
        for(const o of book.read(id).outbox.filter(o=>o.phase==='queued'))await send(id,o.id)
      }catch(error){
        if(!stopped&&!terminal(book.read(r.id)))edit(r.id,'runner_error',run=>{
          run.phase='blocked'
          run.reason=issue(error)
        })
      }
    }
  }
  function step(){
    if(stopped)return Promise.resolve()
    current??=tick().finally(()=>{current=undefined;schedule(delay)})
    return current
  }
  function schedule(ms=0){
    if(stopped||!auto||current)return
    clearTimeout(timer)
    if(book.live(workspaceId).length)timer=setTimeout(()=>void step().catch(()=>{}),ms)
    timer?.unref()
  }
  return {schedule,step,watch,canWrite,leases,async close(){stopped=true;lifetime.abort();clearTimeout(timer);await Promise.allSettled([current,...flights.values()])}}
}
