import {check,digest} from './plan.mjs'
import {describeSkills,resolveSkill} from './skills.mjs'
import {assignment} from './briefing.mjs'
import {baseline,candidate,checkCandidate,readProject,submitPatch,verifyPatch} from './project.mjs'
import {terminal} from './team-journal.mjs'
import {applicable,cleared,checkFor,dispatchById,freshId,identity,inactive,mail,makeDelivery,readyChecks,refreshTaskStatus,
  safeToFinish,taskById,taskSpec,text,verifyGraph,workerBinding,workReady} from './team-plan.mjs'

import {adjustRun,changeSource,checkStop,limitOf,reached,validateAppend} from './team-changes.mjs'
import {attachReview,decidePlan,designInfo,designResult,inPlan,planPending,propose,readOnlyTurn,readPlanPage,requestPlan,startDesign} from './team-design.mjs'

// A commit holds the writer slot while its native tools remain read-only.
const nativeReadOnly=d=>!d||!!d.commit||readOnlyTurn(d)
const see=d=>({id:d.id,task:d.task,worker:d.worker,phase:d.phase,session:d.sessionId,
  binding:d.binding,check:d.check,repairOf:d.repairOf,commit:!!d.commit,result:d.result,
  design:designInfo(d),reviewOf:d.reviewOf,revision:d.revision,recheckOf:d.recheckOf,readOnly:nativeReadOnly(d)})
const progress=t=>({id:t.id,title:t.title,group:t.group,status:t.status,checks:t.checks,
  plan:t.plan,dependsOn:t.dependsOn,revision:t.revision,summary:t.summary,patch:t.patch?.commit})
function readResult(r,data,member){
  const d=dispatchById(r,data.dispatch??member.dispatch)
  check(d,'派工不存在')
  if(member.kind!=='owner'){
    const own=dispatchById(r,member.dispatch)
    check(own && (d.id===own.id || (own.recheckOf===d.id&&own.readOnly&&d.phase==='completed') || (d.phase==='completed'&&d.result?.verdict!=='return'&&
      (own.candidate?.dispatch===d.id || (own.commit?.dispatch===d.id&&own.sessionId===d.sessionId) || own.groupTasks?.includes(d.task)||
        taskById(r,own.task).dependsOn.includes(d.task)))),'无权读取该结果')
  }
  if(data.revision!==undefined){
    if(d.reviewOf)check(member.kind==='owner'||member.dispatch===d.id,'无权读取该评议的方案快照')
    return readPlanPage(d,data)
  }
  return {...see(d),design:designResult(d.design)}
}
function query(r,{action,data},member,root){
  switch(action){
    case 'read_project':{
      // The author may inspect its own verified receipt before native end.
      // Publication to the rest of the team still requires complete + settle.
      const own=member.kind==='worker'&&dispatchById(r,member.dispatch)
      const proof=own?.commit&&own.phase==='running'&&own.sessionId===member.session&&own.proof
      return readProject(root,data,proof?[...r.patches,proof]:r.patches)
    }
    case 'read_result':return readResult(r,data,member)
    case 'list_tasks':return {tasks:r.tasks.map(progress)}
    case 'list_workers':return {workers:r.dispatches.map(d=>({...see(d),result:undefined}))}
    case 'inspect':{
      const lead=member.kind==='owner'
      const d=dispatchById(r,member.dispatch)
      const flow=r.workflow&&r.skills.workflows[r.workflow]
      return {run:r.id,phase:r.phase,round:r.round,actor:lead?r.mode:d?.worker,dispatch:d?.id,
        workflow:flow?.name,instructions:flow?.text,readOnly:lead?!r.authority.coordinatorWrites:nativeReadOnly(d),
        ...(lead?{requirePlan:r.requirePlan,version:r.version,changeSource:changeSource(r),stopAfter:r.stopAfter,limits:r.limits??[],
          deferred:r.scopeChanges?.flatMap(c=>c.deferred.map(t=>t.id)),skills:describeSkills(r.skills),roles:r.roles,delivery:r.delivery||r.authority.delivery,
          tasks:r.tasks.map(progress),workers:r.dispatches.map(x=>({...see(x),result:undefined})),patches:r.patches}:
          {task:d&&progress(taskById(r,d.task)),repair:d?.repair,commit:d?.commit,design:designInfo(d),reviewOf:d?.reviewOf}),
        messages:r.messages.filter(m=>m.to===member.session&&!m.answeredBy).slice(-10)}
    }
  }
}

function resultOf(d,data){
  const value={summary:text(data.summary,'交付摘要',16000)}
  if(data.evidence!==undefined){
    check(Array.isArray(data.evidence)&&data.evidence.length<=128,'evidence 需要为字符串数组')
    value.evidence=data.evidence.map(item=>text(item,'证据',4000))
  }
  if(d.check||data.verdict){
    check(['pass','return'].includes(data.verdict),'独立检查需要 pass 或 return')
    value.verdict=data.verdict
    const findings=data.findings??[]
    check(Array.isArray(findings)&&findings.length<=120&&
      ((data.verdict==='pass'&&!findings.length)||(data.verdict==='return'&&findings.length)),'退回时逐条提交 findings，通过时 findings 为空')
    value.findings=findings.map(f=>({id:identity(f.id),text:text(f.text,'检查意见',6000),hard:f.hard===true}))
    check(new Set(value.findings.map(f=>f.id)).size===findings.length,'意见编号重复')
  }
  return value
}
function decide(r,data){
  const reviewed=dispatchById(r,data.dispatch)
  check(reviewed?.phase==='completed'&&reviewed.result?.verdict==='return','没有可裁决的退回')
  const gate=checkFor(r,reviewed)
  check(gate?.state==='returned','已处理或无效的检查')
  const order=reviewed.result.findings
  const items=r.mode==='dispatcher'?order.map(f=>({id:f.id,adopt:true,reason:'调度原样转交'})):data.items
  check(Array.isArray(items)&&items.length===order.length,'须逐条裁决全部意见')
  const votes=order.map(f=>{
    const item=items.find(x=>x.id===f.id)
    check(typeof item?.adopt==='boolean'&&(item.adopt||!f.hard),'缺少裁决或硬条件未满足')
    return {id:f.id,adopt:item.adopt,reason:text(item.reason,'裁决依据',2000)}
  })
  const accepted=votes.filter(v=>v.adopt)
  const decision={dispatch:reviewed.id,items:votes,accepted:accepted.length,rejected:votes.length-accepted.length}
  r.decisions.push(decision)
  gate.state=accepted.length?'repair-required':'released'
  refreshTaskStatus(r,taskById(r,reviewed.task))
  return {...decision,state:gate.state}
}

function planDispatch(r,data,root){
  const t=taskById(r,data.task)
  workReady(r,t)
  checkStop(r,t)
  const flow=resolveSkill(r.skills,'workflows',r.workflow)
  const role=resolveSkill(r.skills,'workers',data.worker)
  const rule=flow.checks.find(c=>c.worker===role.name)
  // Reuse the concrete selected model ID, including provider-specific aliases.
  // In particular, a repair or a commit must have the same author and thread.
  const prev=rule&&t.checks.findLast(c=>c.rule===rule.id)
  const priorCheck=prev&&dispatchById(r,prev.dispatch)
  const original=(data.commit||data.repairOf)&&dispatchById(r,t.candidate?.dispatch)
  const chosen=workerBinding(r,role,data.binding??priorCheck?.binding??(original?.worker===role.name?original.binding:undefined))
  if(priorCheck)check(digest(chosen)===digest(priorCheck.binding),'复核须沿用原检查模型及档位')
  check(data.plan===undefined||typeof data.plan==='boolean','plan 需要布尔值')
  const readOnly=role.access==='read'||data.readOnly===true
  check(readOnly||r.authority.write,'用户或当前工作区未授权写入')
  check(!r.requestFinish&&!t.patch,'任务已经交付')
  const prior=r.dispatches.filter(d=>d.task===t.id)
  const initial=!readOnly&&!data.commit&&!data.repairOf
  const designing=initial&&(r.requirePlan||t.plan||data.plan)
  check(!data.plan||initial,'不能将独立检查、提交或返工改为设计派工')
  check(!data.reviewOf||!rule&&!data.plan&&!data.repairOf&&!data.commit,'独立评议与交付检查不能混用')
  check(!initial||!prior.some(x=>x.design&&!inactive(x)),'已有未结束的设计派工，请在原窗口继续')
  const active=r.dispatches.filter(d=>!inactive(d)&&d.phase!=='waiting')
  check(active.length<4,'最多同时安排四个协作者')
  check(!active.some(d=>!(readOnly||designing)||!readOnlyTurn(d)),'写入需要独占工作树，请先等待在途任务')
  check(!active.some(d=>d.task===t.id&&d.worker===role.name&&!role.independent),'同一协作者已有任务在途')
  check(!t.checks.some(c=>c.state==='returned'),'请先逐条裁决退回意见')
  const required=t.checks.find(c=>c.state==='repair-required')
  check(!required||data.repairOf===required.dispatch,'只允许派发已采纳的修复项')
  let notice
  const goal=data.repairOf&&data.goal===undefined?'':text(data.goal,'任务说明',16000)
  const d={id:freshId(),task:t.id,worker:role.name,title:role.title,goal,
    binding:chosen,readOnly,phase:'queued',createdAt:Date.now(),independent:role.independent}
  if(designing){
    startDesign(r,d)
    t.plan=true
  }
  if(data.reviewOf)attachReview(r,d,data)
  if(data.commit===true){
    check(r.delivery,'本轮没有逐任务本地提交授权')
    check(t.candidate,'尚无开发者交付的完整候选')
    check(!readOnly&&!data.repairOf&&t.producer===role.name,'请由原开发者单独执行提交派工')
    const gate=applicable(r,t).find(rule=>!cleared(t,rule))
    if(gate){
      const prior=t.checks.findLast(c=>c.rule===gate.id)
      const stage=gate.level==='group'?'阶段 '+t.group:'任务 '+t.id
      const todo=prior?.state==='recheck-required'?'需独立复核':prior?'请先核对在途或退回的检查':'请先派发检查'
      throw Error(stage+' 尚未满足 '+gate.id+'（'+gate.worker+'），'+todo+'。未提交补丁。')
    }
    checkCandidate(root,t.candidate)
    d.commit=t.candidate
    d.goal=['仅可只读核对指定候选，满足提交条件后调用 submit_patch，返回真实提交号。禁止推送、改写历史或附带其他文件。',
      '主控要求仅限本次核验、提交和回执。无法确认或超出授权时先请示，不得提交。',goal].join('\n')
  }else if(data.repairOf){
    const original=dispatchById(r,data.repairOf)
    check(!readOnly&&required?.dispatch===original?.id&&required?.repairsLeft>0&&t.producer===role.name,
      '修复归属无效、执行者不匹配或已达返工上限')
    const decision=r.decisions.find(o=>o.dispatch===original.id)
    const adopted=decision.items.filter(o=>o.adopt)
    d.repairOf=original.id
    d.repair=adopted.map(o=>({...original.result.findings.find(f=>f.id===o.id),reason:o.reason}))
    // Mixed decisions must never forward unfiltered prose. Each adopted
    // finding already has a dedicated reason for scoped instructions.
    d.goal='仅处理本次采纳的修复项。自测后提交完整候选路径和更新后的提交信息。'
    if(goal&&decision.rejected)notice='本次有驳回意见，只传递采纳项及其裁决依据，未转发未分项的 goal。必要时用 send 补充采纳项的核验要求。'
    else if(goal)d.goal+='\n主控补充，仅限上述采纳范围。\n'+goal
    required.repairsLeft--
    required.state='repairing'
    d.candidate=t.candidate
  }else if(rule){
    const checks=applicable(r,t)
    const index=checks.findIndex(c=>c.id===rule.id)
    check(index>=0&&t.producer&&t.candidate,'检查需要已交付的候选和正确的任务或组')
    check(!prev||prev.state==='recheck-required','已有检查结果或检查在途，不能重复复核')
    check(checks.slice(0,index).every(c=>cleared(t,c)),'前一检查尚未处理')
    if(prev){
      check(priorCheck.phase==='completed'&&prev.repair===t.candidate.dispatch&&prev.repairsLeft>0,'复核候选或剩余次数不符')
      d.recheckOf=prev.dispatch
      prev.state='repaired'
      prev.recheck=d.id
    }
    if(rule.level==='group'){
      const group=r.tasks.filter(x=>x.group===t.group)
      check(group.every(x=>x.id===t.id||x.status==='completed'),'组内任务尚未全部交付')
      d.groupTasks=group.map(x=>x.id)
    }
    if(r.delivery)checkCandidate(root,t.candidate)
    d.check=rule.id
    d.candidate=t.candidate
    t.checks.push({rule:rule.id,level:rule.level,dispatch:d.id,state:'running',
      attempt:t.checks.filter(c=>c.rule===rule.id).length+1,repairsLeft:prev?.repairsLeft??limitOf(r,t,rule)})
  }else if(!readOnly){
    check(!t.checks.length,'已有检查，请依据裁决派发修复')
    check(!t.producer||!flow.checks.length,'已形成候选，请先按流程检查')
  }
  if(!role.independent&&data.fresh!==true&&!designing){
    const existing=prior.findLast(prev=>prev.sessionId&&prev.worker===d.worker&&
      prev.phase==='completed'&&prev.readOnly===readOnly&&digest(prev.binding)===digest(d.binding))
    if(existing)d.sessionId=existing.sessionId
  }
  if(original)check(d.sessionId&&d.sessionId===original.sessionId,'提交和返工须回原开发者窗口')
  if(original?.nativeHash)d.nativeHash=original.nativeHash
  if(d.repairOf&&(original?.design||original?.approvedDesign))
    d.approvedDesign=original.design?original.id:original.approvedDesign
  r.dispatches.push(d)
  t.status='running'
  const prompt=assignment(r,d)
  check(prompt.length<=120000,'任务说明过长，请分解目标')
  makeDelivery(r,{kind:'assignment',sessionId:d.sessionId,dispatchId:d.id,prompt,binding:d.binding})
  return {dispatch:d.id,task:t.id,worker:d.worker,queued:true,...(notice?{notice}:{})}
}

function workerAction(r,member,entry,action,data,root){
  const d=dispatchById(r,member.dispatch)
  check(d&&d.id===entry.dispatchId&&d.sessionId===member.session&&d.phase==='running'&&!d.proposed&&!d.question&&!planPending(d),
    '该派工无法再提交结果')
  if(action==='send')return {message:mail(r,'progress',member.session,r.owner,data.text,{wake:false,dispatch:d.id}).id}
  if(action==='ask'||action==='report_blocker'){
    const msg=mail(r,action,member.session,r.owner,data.text,{dispatch:d.id})
    msg.state='waiting'
    d.question=msg.id
    return {question:msg.id,wait:true}
  }
  if(action==='submit_plan')return propose(d,entry,data)
  if(action==='request_plan')return requestPlan(d,entry,data)
  check(!inPlan(d)&&!entry.plan,'设计期间只允许读取、协作请示和 submit_plan')
  if(action==='submit_patch'){
    check(d.commit&&r.authority.delivery===d.commit.branch&&!d.readOnly,'无权提交补丁')
    d.proof=submitPatch(root,d.commit)
    return d.proof
  }
  check(action==='complete','协作者无权执行该操作')
  const result=resultOf(d,data)
  if(d.commit){
    check(d.proof&&data.commit===d.proof.commit,'先用 submit_patch 并回报实际提交号')
    result.patch=verifyPatch(root,d.commit,data.commit)
  }else if(!d.readOnly){
    const files=data.files??[]
    check(Array.isArray(files)&&files.every(f=>typeof f==='string'&&f.length<4096),'files 须为文件路径数组')
    const snap=r.delivery?candidate(root,r.delivery,files,data.commitMessage):
      {files,commitMessage:data.commitMessage?text(data.commitMessage,'提交信息',16000):undefined}
    result.candidate={...snap,dispatch:d.id}
  }else if(d.check&&r.delivery)checkCandidate(root,d.candidate)
  d.proposed=result
  return {received:true,dispatch:d.id,awaitingNativeEnd:true}
}

function verifyDelivery(r,root){
  if(!r.delivery)return
  const now=baseline(root,r.delivery.branch)
  check(now.head===r.delivery.head&&r.patches.every((p,i)=>p.parent===(i?r.patches[i-1].commit:r.delivery.base)),
    '交付后的提交链已变化')
}
function applyStop(r,root){
  if(!reached(r))return
  r.stopReached=true
  if(r.tasks.every(v=>v.status==='completed')){
    safeToFinish(r)
    verifyDelivery(r,root)
    r.requestFinish=true
    return {stopReached:true,closing:true}
  }
  r.phase='paused'
  r.reason='已到达用户指定停点'
  return {stopReached:true}
}
function workerNote(r,d,body){
  check(!d.commit,'提交派工只能提交已确认的候选，不能追加要求')
  const msg=mail(r,'note',r.owner,d.sessionId,body,{dispatch:d.id})
  // A recovery can wait behind the coordinator's own turn. Include notes
  // already available before its first claim, never edit an attempted prompt.
  const recovery=r.outbox.findLast(o=>o.dispatchId===d.id&&o.kind==='recovery'&&o.phase==='queued'&&!o.startedAt&&!o.retryOf)
  if(recovery){
    const line='\n主控补充，仅作原范围内的参考，不扩大授权。\n'+JSON.stringify({id:msg.id,text:msg.text})
    if(recovery.prompt.length+line.length<=120000){
      recovery.prompt+=line
      recovery.messages.push(msg.id)
      Object.assign(msg,{state:'claimed',delivery:recovery.id})
    }
  }
  return msg.id
}

function coordinatorAction(r,action,data,root){
  switch(action){
    case 'adjust_run':{
      const result=adjustRun(r,data)
      if(r.stopReached){
        r.stopReached=false
        r.phase='running'
        r.reason=''
      }
      return {...result,...applyStop(r,root)}
    }
    case 'create_run':{
      check(!r.workflow,'当前轮已建立流程，可追加任务')
      const flow=resolveSkill(r.skills,'workflows',data.workflow)
      r.workflow=flow.name
      if(r.authority.delivery||data.delivery){
        const branch=r.authority.delivery
        check(branch&&(!data.delivery||data.delivery.branch===branch),'需要用户明确授权本地提交和目标分支')
        r.delivery=baseline(root,branch)
      }
      check(!data.tasks||Array.isArray(data.tasks),'tasks 需要数组')
      r.tasks=(data.tasks||[]).map(taskSpec)
      verifyGraph(r)
      return {id:r.id,instructions:flow.text,checks:flow.checks,delivery:r.delivery}
    }
    case 'create_task':{
      check(r.workflow&&!r.requestFinish,'请先创建流程')
      const t=taskSpec(data)
      validateAppend(r,t)
      check(!r.scopeChanges?.length,'已按用户指令限定目标，请使用 adjust_run 追加')
      r.tasks.push(t)
      verifyGraph(r)
      return progress(t)
    }
    case 'update_task':{
      const t=taskById(r,data.task)
      check(!r.dispatches.some(d=>d.task===t.id&&!inactive(d)),'该任务仍在执行')
      if(data.status==='completed'){
        workReady(r,t)
        checkStop(r,t)
        check(readyChecks(r,t)&&(!r.delivery||t.patch),'检查或本地提交尚未完成')
        const evidence=r.dispatches.findLast(d=>d.task===t.id&&d.phase==='completed')
        check(evidence||(r.authority.coordinatorWrites&&data.summary),'没有完成证据')
        t.summary=text(data.summary||t.summary||evidence?.result?.summary,'完成说明',16000)
        t.status='completed'
        return {...progress(t),...applyStop(r,root)}
      }else{
        check(t.status==='pending','只有待执行目标可以更改依赖')
        const spec=taskSpec({...t,...data,id:t.id})
        check(!r.scopeChanges?.length||spec.group===t.group&&spec.counted===t.counted&&
          digest(spec.dependsOn)===digest(t.dependsOn),'已限定目标和依赖，请保持检查范围')
        check(!t.plan||spec.plan,'不能移除已指定的受控设计')
        if(spec.group!==t.group)validateAppend(r,spec)
        Object.assign(t,spec)
        verifyGraph(r)
      }
      return progress(t)
    }
    case 'dispatch':return planDispatch(r,data,root)
    case 'decide_plan':return decidePlan(r,data)
    case 'record_decision':return decide(r,data)
    case 'recover_worker':{
      const d=dispatchById(r,data.dispatch)
      check(d?.phase==='failed'&&d.sessionId&&d.recoveries!==1,'只可对已核实结束的失败派工恢复一次')
      const t=taskById(r,d.task)
      if(d.reviewOf){
        const source=dispatchById(r,d.reviewOf)
        check(source?.design?.state==='approval'&&designInfo(source).revision===d.revision,'该版设计已经关闭')
      }
      check(!t.patch&&!r.dispatches.some(x=>!inactive(x)&&(!d.readOnly||!x.readOnly||x.task===d.task)),
        '请核对已完成交付和在途工作')
      d.phase='queued'
      d.recoveries=1
      d.previousIssue=d.reason
      delete d.reason
      delete d.endedAt
      delete d.proposed
      delete d.submission
      delete d.redesign
      delete d.question
      t.status='running'
      if(d.check)checkFor(r,d).state='running'
      const prompt=['恢复原派工 · '+d.id,'请先核对本窗口已有工作、当前文件和提交，不得重复执行已完成的副作用。',
        inPlan(d)?'继续原生只读 Plan，核对后补交 submit_plan 或请示。':
        '已执行提交时用 submit_patch 核实相同提交。仅补足未完成工作并调用 complete 报告结果。',
        '前次中断原因 '+d.previousIssue].join('\n')
      const recovery=makeDelivery(r,{kind:'recovery',sessionId:d.sessionId,dispatchId:d.id,prompt,binding:d.binding})
      if(data.text===undefined)return {dispatch:d.id,queued:true}
      const message=workerNote(r,d,data.text)
      check(recovery.messages.includes(message),'恢复说明过长，请精简后重试')
      return {dispatch:d.id,queued:true,message}
    }
    case 'reply':{
      const q=r.messages.find(m=>m.id===data.question&&m.to===r.owner)
      const d=dispatchById(r,q?.dispatch)
      check(q&&q.kind!=='plan'&&!q.answeredBy&&d?.question===q.id&&d.phase==='waiting','没有对应的未决问题')
      const answer=mail(r,'reply',r.owner,d.sessionId,data.text,{question:q.id,dispatch:d.id})
      q.answeredBy=answer.id
      q.state='answered'
      d.question=null
      d.phase='queued'
      refreshTaskStatus(r,taskById(r,d.task))
      return {message:answer.id,queued:true}
    }
    case 'send':{
      const d=dispatchById(r,data.dispatch)
      check(d?.sessionId&&!inactive(d)&&!d.question,'请选择尚在执行的协作者，问题请用 reply 答复')
      check(!d.proposed&&!planPending(d),'协作者已上报结果，请先等待本次回复结束')
      return {message:workerNote(r,d,data.text),queued:true}
    }
    case 'finish':{
      safeToFinish(r)
      verifyDelivery(r,root)
      r.summary=text(data.summary,'总结',16000)
      r.requestFinish=true
      return {accepted:true,patches:r.patches}
    }
    default:throw Error('无权执行该协作操作')
  }
}

export function invokeAction(book,root,session,expected,{action,data}) {
  const member=book.binding(session)
  check(member&&member.runId===expected,'工作流身份已过期')
  const run=book.read(expected)
  check(run&&!terminal(run),'当前轮已结束')
  const entry=run.outbox.findLast(item=>item.sessionId===session&&['sending','sent'].includes(item.phase))
  check(entry,'本次原生请求已结束')
  const result=query(run,{action,data},member,root)
  if(result!==undefined){
    // Another result can arrive during the owner's current turn, before its
    // notification is claimed. A direct read of that exact result consumes
    // just that pending notification. Never clear questions or other work.
    if(member.kind==='owner'&&action==='read_result'&&data.revision===undefined&&run.messages.some(m=>
      m.to===session&&m.state==='pending'&&m.kind==='result'&&m.dispatch===data.dispatch)){
      book.edit(expected,run.version,{type:'result_read',session,dispatch:data.dispatch},next=>{
        for(const m of next.messages)if(m.to===session&&m.state==='pending'&&m.kind==='result'&&
          m.dispatch===data.dispatch)Object.assign(m,{state:'delivered',delivery:entry.id})
      })
    }
    if(action==='inspect'&&entry.write!==undefined)result.readOnly=!entry.write||!!dispatchById(run,member.dispatch)?.commit
    return result
  }
  const key=digest([session,entry.id,action,data.key??data])
  const known=run.requests.find(x=>x.key===key)
  if(known){check(known.hash===digest(data),'同一请求标识的参数已变化');return known.value}
  const event={type:action,session,task:data.task??data.id,dispatch:member.dispatch}
  if(action==='decide_plan')Object.assign(event,{decision:data.decision,revision:data.revision})
  return book.edit(expected,run.version,event,r=>{
    check(!r.requestFinish||r.stopReached&&action==='finish'&&member.kind==='owner'&&!r.summary,'已在等待本轮原生回复结束')
    let value
    if(member.kind==='owner'&&['pause','resume','stop'].includes(action)){
      check(action!=='stop','停止需由用户通过工作台操作')
      check(action!=='resume'||!r.stopReached,'已到用户指定停点，请由用户继续')
      check(action==='pause'?r.phase==='running':r.phase==='paused','不能切换到该状态')
      r.phase=action==='pause'?'paused':'running'
      r.reason=action==='pause'?text(data.reason||'等待确认','暂停理由'):''
      value={phase:r.phase}
    }else{
      const moveStop=r.phase==='paused'&&r.stopReached&&member.kind==='owner'&&action==='adjust_run'&&entry.kind==='user'
      check(moveStop||r.phase==='running'||(['paused','blocked'].includes(r.phase)&&member.kind==='worker'&&action!=='submit_patch'),'当前运行已暂停或需要核对')
      value=member.kind==='owner'?coordinatorAction(r,action,data,root):workerAction(r,member,entry,action,data,root)
    }
    if(value.dispatch)event.dispatch=value.dispatch
    if(action==='adjust_run')event.source=data.source
    r.requests.push({key,hash:digest(data),value})
    return value
  })
}
