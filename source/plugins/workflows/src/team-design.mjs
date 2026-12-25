import {check} from './plan.mjs'
import {planLimit} from './collaboration-tool.mjs'
import {dispatchById,inactive,mail,refreshTaskStatus,taskById,text} from './team-plan.mjs'

// A design lives on a dispatch. The plan submitted by a worker is a proposal
// until that same native turn ends. Only a later turn can implement a decision.
export const inPlan=d=>!!d?.design&&d.design.state!=='approved'
export const planPending=d=>!!(d?.submission||d?.redesign)
export const readOnlyTurn=d=>d.readOnly||inPlan(d)
export const currentPlan=d=>d?.design?.versions.at(-1)
export function designInfo(d){
  if(!d?.design)return
  const last=currentPlan(d)
  return {state:d.design.state,revision:last?.revision,decision:last?.decision,
    reason:last?.reason,change:d.design.change,awaitingNativeEnd:planPending(d)}
}
function mayDecide(r){
  check(r.mode==='architect'&&r.authority.coordinatorWrites,'技术方案需由已获授权的总师定夺')
}
export function startDesign(r,d){
  mayDecide(r)
  check(!d.readOnly&&!d.check&&!d.commit&&!d.repairOf&&!d.reviewOf,'受控设计仅适用于普通写入派工')
  d.design={state:'draft',versions:[]}
}
function awaiting(r,data){
  mayDecide(r)
  const d=dispatchById(r,data.dispatch)
  const proposal=currentPlan(d)
  check(d?.phase==='waiting'&&d.design?.state==='approval'&&d.question&&
    proposal?.revision===data.revision&&proposal.message===d.question&&!proposal.decision,'方案版本不存在、过期或未进入审批')
  return d
}
export function attachReview(r,d,data){
  const original=awaiting(r,{dispatch:data.reviewOf,revision:data.revision})
  check(original.task===d.task&&d.readOnly&&d.independent&&!d.check&&!d.commit&&!d.repairOf,
    '独立评议必须在同一目标使用新的只读角色')
  d.reviewOf=original.id
  d.revision=data.revision
  d.reviewPlan=currentPlan(original).plan
}
export function propose(d,entry,data){
  check(inPlan(d)&&entry.plan===true&&entry.write===false,'仅能在本次只读原生 Plan 中提交方案')
  const revision=d.design.versions.length+1
  const {plan}=data
  check(typeof plan==='string'&&plan.trim()&&plan.isWellFormed()&&!plan.includes('\0'),'请在 plan 传入非空、完整的 Markdown 方案')
  check(plan.length<=planLimit,'设计方案长度 '+plan.length+'，上限 '+planLimit+' 个 UTF-16 单元。请精简后整版重交，本次未接收')
  d.submission={revision,plan,request:entry.id}
  return {dispatch:d.id,revision,awaitingNativeEnd:true}
}

// The ledger and workbench retain complete immutable versions. Large tool
// responses advertise exact revision reads instead of a truncated proposal.
export function designResult(design){
  if(!design||JSON.stringify(design.versions).length<=64000)return design
  return {...design,versions:design.versions.map(({plan,...v})=>({...v,planLength:plan.length})),
    readPlan:'用 read_result 传入 dispatch、revision 和 offset，按 next 读取全文，直到 next 为 null'}
}
export function readPlanPage(d,{revision,offset=0,limit=8000}){
  const plan=d.reviewOf?(revision===d.revision?d.reviewPlan:undefined):
    d.design?.versions.find(v=>v.revision===revision)?.plan
  check(typeof plan==='string'&&Number.isSafeInteger(revision),'无法读取这个方案版本')
  check(Number.isSafeInteger(offset)&&offset>=0&&offset<plan.length&&
    Number.isSafeInteger(limit)&&limit>=2&&limit<=8000&&!/[\uDC00-\uDFFF]/u.test(plan[offset]),
    '请使用方案返回的 next 作为 offset，limit 范围 2 至 8000')
  let end=Math.min(offset+limit,plan.length)
  if(/[\uD800-\uDBFF]/u.test(plan[end-1]))end--
  return {dispatch:d.id,revision,plan:plan.slice(offset,end),offset,total:plan.length,next:end<plan.length?end:null}
}
export function requestPlan(d,entry,data){
  check((d.design?.state==='approved'||d.approvedDesign)&&entry.plan===false&&entry.write&&!d.commit,'仅可在已批准方案的实施回合中重新请示设计')
  d.design??={state:'approved',versions:[],continuedFrom:d.approvedDesign}
  d.redesign={text:text(data.text,'设计变更依据',8000),request:entry.id}
  return {dispatch:d.id,awaitingNativeEnd:true}
}
export function finishDesignTurn(r,d,t,now){
  if(d.redesign){
    d.design.change=d.redesign
    delete d.redesign
    d.design.state='revising'
    d.phase='queued'
    mail(r,'redesign',r.owner,d.sessionId,'回到原生 Plan，依据变更重新提案并等待总师批准。'+d.design.change.text,{dispatch:d.id})
    return true
  }
  if(!d.submission)return false
  const next=d.submission
  delete d.submission
  d.design.versions.push(next)
  next.at=now
  if(r.messages.some(m=>m.dispatch===d.id&&m.kind==='note'&&m.state==='pending')){
    next.superseded=true
    d.design.state='revising'
    d.phase='queued'
    return true
  }
  const notice='方案第 '+next.revision+' 版待审。请用 read_result 核对全文，可独立评议，使用 decide_plan 批准或退回。'
  const q=mail(r,'plan',d.sessionId,r.owner,notice,{dispatch:d.id})
  q.revision=next.revision
  next.message=d.question=q.id
  d.design.state='approval'
  d.phase='waiting'
  t.status='waiting'
  return true
}
export function decidePlan(r,data){
  const d=awaiting(r,data)
  const v=currentPlan(d)
  check(['approve','revise'].includes(data.decision)&&Object.keys(data).every(k=>
    ['dispatch','revision','decision','reason','key'].includes(k)),'只可批准或退回技术方案，不能改变执行权限')
  const reviews=r.dispatches.filter(x=>x.reviewOf===d.id&&x.revision===v.revision)
  check(reviews.every(inactive),'该版仍在独立评议')
  if(data.decision==='approve')check(reviews.every(x=>x.phase==='completed'),'存在尚未成功的独立评议')
  const q=r.messages.find(m=>m.id===v.message&&m.kind==='plan'&&m.to===r.owner)
  check(q&&!q.answeredBy&&q.revision===v.revision,'方案已答复或消息不符')
  const approved=data.decision==='approve'
  const reason=text(data.reason,'方案裁决依据',12000)
  const answer=mail(r,'plan_decision',r.owner,d.sessionId,
    '第 '+v.revision+' 版'+(approved?'已批准，按本版实施，重大调整须重新请示。':'退回修改，继续只读设计并重新提交。')+reason,
    {dispatch:d.id,question:q.id})
  q.state='answered'
  q.answeredBy=answer.id
  Object.assign(v,{decision:data.decision,reason,decidedAt:Date.now(),reviews:reviews.map(x=>x.id)})
  d.design.state=approved?'approved':'revising'
  delete d.design.change
  d.phase='queued'
  d.question=null
  refreshTaskStatus(r,taskById(r,d.task))
  return {dispatch:d.id,revision:v.revision,decision:v.decision,queued:true}
}
