import {randomUUID} from 'node:crypto'
import {check,defaultDraft,roleRequests} from './plan.mjs'
import {validBranchName} from './project.mjs'
import {resolveSkill} from './skills.mjs'
import {pending} from './team-journal.mjs'

export const freshId=()=>randomUUID()
export function text(value,label,limit=8000){
  check(typeof value==='string'&&value.trim()&&value.length<=limit&&!value.includes('\0'),label+'为空或过长')
  return value.trim()
}
export function identity(value){
  check(typeof value==='string'&&/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u.test(value)&&
    !['constructor','prototype'].includes(value),'标识需要 1 至 80 个文字、数字、点、横线或下划线')
  return value
}
export function binding(value){
  check(value&&['agy','codex','deepseek'].includes(value.provider)&&
    typeof value.model==='string'&&/^[a-z0-9][a-z0-9. _-]{0,126}$/iu.test(value.model)&&
    typeof value.effort==='string'&&/^[a-z][a-z0-9-]{0,23}$/iu.test(value.effort),'请指定有效的订阅、模型与档位')
  return {provider:value.provider,model:value.model,effort:value.effort}
}
export const inactive=d=>['completed','failed','cancelled'].includes(d.phase)
export const dispatchById=(r,id)=>r.dispatches.find(d=>d.id===id)
export function taskById(r,id){
  const task=r.tasks.find(t=>t.id===id)
  check(task,'未知任务')
  return task
}

export function explicitMode(input,fallback='architect'){
  const line=input.trimStart().replace(/^\/workflow(?:\s+|$)/iu,'')
  return /^(?:调度员?|dispatcher)(?:模式|\b|\s|[，,。])/iu.test(line)?'dispatcher':
    /^(?:总师|architect)(?:模式|\b|\s|[，,。])/iu.test(line)?'architect':fallback
}

// Only a direct user instruction can arm the local patch capability. Task
// wording, IDs, stage order and arbitrary extensions are interpreted by Skills.
export function deliveryGrant(input){
  if(/(?:禁止|不得|不要|不允许|不用|无需|不可|别|仅建议|不执行|do not|don't|never)[^。\n]{0,30}(?:提交|commit)|[?？]/iu.test(input))return null
  // Consume the whole token before validation. An unsupported suffix must
  // never turn permission for some other branch into permission for a prefix.
  const command=/(?:提交|\bcommit\b)(?:\s*(?:patch\b|补丁))?(?:\s*(?:到|至|to\b))?\s*(?:本地|local\b)\s*/giu
  let granted=null
  for(const directive of input.matchAll(command)){
    const tail=input.slice(directive.index+directive[0].length)
    const token=/^[^\s，。、；：！？（）()!,;]+/u.exec(tail)?.[0]
    if(!token||/^\s*(?:或|or\b)/iu.test(tail.slice(token.length)))return null
    let branch=token.replace(/\.$/u,'')
    const close={'`':'`','"':'"','“':'”',"'":"'"}[branch[0]]
    if(close&&branch.endsWith(close))branch=branch.slice(1,-1)
    if(!validBranchName(branch)||(granted&&granted!==branch))return null
    granted=branch
  }
  return granted
}
export function round({owner,workspaceId,mode,text:input,round=1,skills,selection,roles={},authority,previous,stopAfter}){
  const role=resolveSkill(skills,'coordinators',mode)
  const explicit=roleRequests(input)
  check(explicit,'请明确每个角色选择的模型与思考档位')
  const presets=defaultDraft().roles
  for(const [k,v] of Object.entries(roles))presets[identity(k)]=binding(v)
  for(const [k,v] of Object.entries(explicit))presets[k]=binding(v)
  const grant=authority.write?deliveryGrant(input):null
  // A narrow explicit all-task instruction is a floor. Optional and per-task
  // choices are made via the skill and task/dispatch options.
  const requirePlan=mode==='architect'&&/(?:每个|每项|各个|所有)任务(?:的开发者)?(?:都|均)?(?:必须|须|需要|要求)先(?:进入|使用|开启)(?:原生)?\s*\/?plan\s*模式/iu.test(input)
  return {id:freshId(),owner,workspaceId,mode,round,skills,text:text(input,'用户指令',64000),
    version:0,phase:'running',createdAt:Date.now(),previous,selection:binding(selection),
    authority:{write:!!authority.write,full:authority.full===true,delivery:grant,coordinatorWrites:role.access==='write'&&!!authority.write},
    requirePlan,roles:presets,overrides:Object.keys(explicit),stopAfter:stopAfter||'',workflow:null,plan:input.match(/(?:[\w.-]+\/)+[\w.-]+\.md\b/u)?.[0],
    tasks:[],dispatches:[],messages:[],decisions:[],outbox:[],requests:[],patches:[]}
}
export function workerBinding(r,role,requested){
  const preset=r.roles[role.preset]??r.selection
  if(!requested)return binding(preset)
  const defined=binding(requested)
  if(r.overrides.includes(role.preset)){
    const key=x=>[x.provider,x.model.toLowerCase().replace(/[ _-]/gu,''),x.effort].join('/')
    check(key(defined)===key(preset),'不得替换用户指定的模型或档位')
  }
  return defined
}
export function taskSpec(data){
  const id=identity(data.id)
  check(data.plan===undefined||typeof data.plan==='boolean','plan 需要布尔值')
  const deps=data.dependsOn??[]
  check(Array.isArray(deps)&&new Set(deps).size===deps.length&&deps.length<128,'依赖项无效')
  return {id,title:text(data.title??id,'任务标题',240),group:data.group?text(data.group,'组名',80):'',
    dependsOn:deps.map(identity),scope:data.scope?text(data.scope,'范围'):undefined,status:'pending',revision:0,
    checks:[],counted:data.counted!==false,...(data.plan?{plan:true}:{})}
}
export function verifyGraph(r) {
  const seen=new Set(),path=new Set()
  check(r.tasks.length<=256&&new Set(r.tasks.map(t=>t.id)).size===r.tasks.length,'任务重复或数量过多')
  function visit(t){
    if(seen.has(t.id))return
    check(!path.has(t.id),'任务依赖形成循环')
    path.add(t.id)
    for(const id of t.dependsOn)visit(taskById(r,id))
    path.delete(t.id)
    seen.add(t.id)
  }
  for(const t of r.tasks)visit(t)
}
export const applicable=(r,t)=>r.skills.workflows[r.workflow].checks.filter(c=>
  c.level==='task'||(t.group&&r.tasks.findLast(x=>x.group===t.group&&x.counted)===t))
export const cleared=(t,rule)=>['passed','released','repaired'].includes(t.checks.findLast(c=>c.rule===rule.id)?.state)
export const readyChecks=(r,t)=>applicable(r,t).every(rule=>cleared(t,rule))
export const checkFor=(r,d)=>taskById(r,d.task).checks.find(c=>c.dispatch===d.id)
// A ruling and the task label belong to the same journal revision. A separate
// reader may still be active, or may report after the ruling.
export function refreshTaskStatus(r,t){
  if(t.checks.some(c=>c.state==='returned'))t.status='decision'
  else if(t.checks.some(c=>c.state==='repair-required'))t.status='repair-required'
  else if(t.checks.some(c=>c.state==='recheck-required'))t.status='recheck-required'
  else{
    const active=r.dispatches.filter(d=>d.task===t.id&&!inactive(d))
    t.status=!active.length?'reported':active.some(d=>d.phase==='waiting')?'waiting':'running'
  }
}
export function workReady(r,t){
  check(t.status!=='completed'&&t.dependsOn.every(id=>taskById(r,id).status==='completed'),'任务已完成或前置任务尚未结束')
  if(r.delivery)check(r.tasks.find(x=>x.status!=='completed')===t,'逐任务提交时请先交付当前任务')
}
export function safeToFinish(r){
  check(r.tasks.every(t=>t.status==='completed')&&r.dispatches.every(inactive),'尚有未完成任务或协作者')
  check(!r.messages.some(m=>['waiting','pending','claimed'].includes(m.state))&&
    !r.outbox.some(o=>o.sessionId!==r.owner&&pending(o)),'还有待处理消息或投递')
  check(!r.authority.delivery||(r.delivery&&r.tasks.length>0&&r.patches.length===r.tasks.length),'本地提交与目标数不符')
}

export function makeDelivery(r,{id=freshId(),kind,sessionId='',dispatchId,prompt,binding,phase='queued',messages=[],attachments}){
  const item={id,kind,sessionId,dispatchId,phase,prompt,binding,at:Date.now(),messages,attachments}
  check(!r.outbox.some(o=>o.id===id),'重复投递')
  r.outbox.push(item)
  return item
}
export function mail(r,kind,from,to,body,{wake=true,question,dispatch}={}){
  const entry={id:freshId(),kind,from,to,text:text(body,'消息',64000),dispatch,question,at:Date.now(),
    state:wake?'pending':'delivered'}
  r.messages.push(entry)
  return entry
}
