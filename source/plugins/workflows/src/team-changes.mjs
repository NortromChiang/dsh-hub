import {check} from './plan.mjs'
import {applicable,refreshTaskStatus,taskById,taskSpec,text,verifyGraph} from './team-plan.mjs'

// Never accept a worker's prose, a wake-up or an old round as the source of
// a change. The message and the admitted owner input must agree.
export function changeSource(r){
  const input=r.outbox.findLast(o=>o.sessionId===r.owner&&['owner','user'].includes(o.kind))
  if(!input||!['sent','settled','sending'].includes(input.phase))return
  if(input.kind==='owner')return input.prompt===r.text?input.id:undefined
  const m=r.messages.findLast(m=>m.kind==='user'&&m.from===r.owner&&!m.dispatch)
  if(input.observed&&m?.text===input.prompt)return m.id
}

const frozen=(r,t)=>t.status!=='pending'||t.revision||t.checks.length||t.patch||t.candidate||
  r.dispatches.some(d=>d.task===t.id)
const targetOf=(rule,t)=>rule.level==='task'?t.id:t.group
export const limitOf=(r,t,rule)=>r.limits?.find(x=>x.rule===rule.id&&x.target===targetOf(rule,t))?.repairs??rule.repairs
export const deferred=(r,id)=>r.scopeChanges?.some(c=>c.deferred.some(t=>t.id===id))
export function validateAppend(r,t){
  check(!deferred(r,t.id),'本轮已延期该目标')
  check(!t.group||!r.tasks.some(x=>x.group===t.group&&x.checks.some(c=>c.level==='group')),
    '该组已进入独立检查')
}
function setLimit(r,limit){
  check(limit&&Object.keys(limit).every(k=>['rule','target','repairs'].includes(k))&&
    Number.isInteger(limit.repairs)&&limit.repairs>=0&&limit.repairs<=5,'返工上限需要为 0 到 5 的整数')
  const rule=r.skills.workflows[r.workflow].checks.find(c=>c.id===limit.rule)
  const t=rule&&r.tasks.findLast(t=>targetOf(rule,t)===limit.target&&applicable(r,t).includes(rule))
  check(t&&t.status!=='completed'&&!t.patch&&!r.dispatches.some(d=>d.task===t.id&&d.commit),'没有可调整的检查目标')
  const prior=t.checks.filter(c=>c.rule===rule.id)
  const gate=prior.at(-1)
  const used=prior.filter(c=>r.dispatches.some(d=>d.repairOf===c.dispatch)).length
  check(limit.repairs>=used,'上限不能低于已经派发的返工次数')
  if(gate){
    check(t.checks.at(-1)===gate&&!['passed','released'].includes(gate.state),'该检查已经关闭或后续检查已开始')
    gate.repairsLeft=limit.repairs-used
    if(['repaired','recheck-required'].includes(gate.state)){
      gate.state=gate.repairsLeft?'recheck-required':'repaired'
      refreshTaskStatus(r,t)
    }
  }
  r.limits=r.limits.filter(c=>c.rule!==rule.id||c.target!==limit.target)
  r.limits.push({rule:rule.id,target:limit.target,repairs:limit.repairs})
}

export function stopIndex(r){
  if(!r.stopAfter)return r.tasks.length-1
  const task=r.tasks.findIndex(t=>t.id===r.stopAfter)
  const group=r.tasks.findLastIndex(t=>t.group===r.stopAfter)
  check((task>=0)!==(group>=0),'停点不存在或任务与阶段同名')
  return Math.max(task,group)
}
export function checkStop(r,t){
  if(!r.stopAfter)return
  check(r.tasks.indexOf(t)<=stopIndex(r),'请勿越过用户指定停点')
}
function validateBoundary(r){
  const end=stopIndex(r)
  for(const [i,t] of r.tasks.entries()){
    if(i>end)check(!frozen(r,t),'停点后已有派工或交付')
    else check(t.dependsOn.every(id=>r.tasks.indexOf(taskById(r,id))<=end),'停点之前的任务依赖停点之后的目标')
  }
}
export function reached(r){
  return !!r.stopAfter&&r.tasks.slice(0,stopIndex(r)+1).every(t=>t.status==='completed')
}
function validateCoverage(r,before){
  for(const t of r.tasks){
    if(t.status!=='completed'&&!t.patch&&!r.dispatches.some(d=>d.task===t.id&&d.commit))continue
    check(applicable(r,t).every(rule=>t.checks.some(c=>c.rule===rule.id)),'不能将尚未检查的阶段移到已交付任务')
  }
  for(const d of r.dispatches){
    if(!d.groupTasks)continue
    const t=taskById(r,d.task)
    const ids=r.tasks.filter(x=>x.group===t.group).map(x=>x.id)
    check(ids.length===d.groupTasks.length&&ids.every((x,i)=>d.groupTasks[i]===x),'阶段检查范围已固定')
  }
  if(r.delivery){
    for(const t of r.tasks)check(t.dependsOn.every(id=>r.tasks.indexOf(taskById(r,id))<r.tasks.indexOf(t)),
      '顺序提交需要前置任务排在目标前面')
  }
  check(r.tasks.length>0&&before.every(t=>!frozen(r,t)||r.tasks.includes(t)),'禁止移除已执行或在途目标')
}

// Executed inside one journal edit. Validate the final graph, not an
// intermediate subset. A rejected edit rolls back the whole change.
export function adjustRun(r,data){
  check(r.workflow&&!r.requestFinish,'当前没有可调整的流程')
  check(Object.keys(data).every(k=>['source','version','reason','keep','append','stopAfter','limits','key'].includes(k)),
    '范围调整不能修改权限、模型、角色或分支')
  check(data.version===r.version,'版本已变化，请先 inspect')
  check(data.source&&data.source===changeSource(r)&&!r.scopeChanges?.some(c=>c.source===data.source),'需要最新且未使用的主会话用户指令')
  const reason=text(data.reason,'调整依据',2000)
  const {keep,append=[],limits=[],stopAfter}=data
  check(Array.isArray(append)&&append.length<=256&&Array.isArray(limits)&&limits.length<=256,'调整项格式错误')
  check(keep!==undefined||append.length||limits.length||stopAfter!==undefined,'没有调整项')
  const before=r.tasks,oldStop=r.stopAfter,oldLimits=r.limits??[]
  if(keep!==undefined){
    check(Array.isArray(keep)&&keep.length<=256,'保留目标须为有序数组')
    const kept=before.filter(t=>keep.includes(t.id))
    check(kept.length===keep.length&&kept.every((t,i)=>t.id===keep[i]),'目标重复、未知或顺序变化')
    r.tasks=kept
  }else r.tasks=before.slice()
  const removed=before.filter(t=>!r.tasks.includes(t))
  for(const item of append){
    const next=taskSpec(item)
    validateAppend(r,next)
    check(!before.some(t=>t.id===next.id),'不能替换原有目标')
    r.tasks.push(next)
  }
  verifyGraph(r)
  validateCoverage(r,before)
  if(stopAfter!==undefined)r.stopAfter=stopAfter===''?'':text(stopAfter,'停点',80)
  validateBoundary(r)
  r.limits=oldLimits.filter(l=>r.tasks.some(t=>applicable(r,t).some(rule=>rule.id===l.rule&&targetOf(rule,t)===l.target)))
  const seen=new Set()
  for(const limit of limits){
    const key=JSON.stringify([limit?.rule,limit?.target])
    check(!seen.has(key),'重复调整同一项检查')
    seen.add(key)
    setLimit(r,limit)
  }
  const change={at:Date.now(),fromVersion:r.version,source:data.source,reason,previousStop:oldStop,
    kept:r.tasks.map(t=>t.id),deferred:removed,stopAfter:r.stopAfter,previousLimits:oldLimits,limits:r.limits}
  r.scopeChanges??=[]
  r.scopeChanges.push(change)
  return {version:r.version+1,tasks:change.kept,deferred:removed.map(t=>t.id),stopAfter:r.stopAfter,limits:r.limits}
}

