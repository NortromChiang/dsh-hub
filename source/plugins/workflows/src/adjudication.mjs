import {readFileSync} from 'node:fs'
import {check,digest} from './plan.mjs'

const rules=JSON.parse(readFileSync(new URL('../skills/workflow-roles/adjudication.json',import.meta.url)))
const policy='architect-once'
const signature=digest([policy,rules,1])
export const mediated=r=>r.mode==='architect'&&r.reworkPolicy===policy
export const singleRepair=r=>mediated(r)||r.mode==='dispatcher'&&r.reworkPolicy==='repair-once'
export const policyFor=mode=>mode==='architect'?policy:'repair-once'
// Old journals and their queued prompts retain their original fingerprints.
export const profileFor=(r,base)=>mediated(r)?digest([base,signature]):base

const nonempty=x=>typeof x==='string'&&!!x.trim()
const gate=role=>role==='review'||role==='accept'
export function validateFindings(result) {
  const {items,reason}=result
  check(nonempty(reason)&&Array.isArray(items)&&items.length>0&&items.length<=64,'退回必须逐项列出意见和依据，最多 64 项')
  const used=new Set()
  return items.map(item=>{
    const {id,text,reason,required}=item??{}
    check(typeof id==='string'&&/^[A-Za-z0-9_-]{1,32}$/.test(id)&&!used.has(id)&&
      nonempty(text)&&nonempty(reason)&&typeof required==='boolean','退回意见编号重复或缺少问题、依据或硬性标记')
    used.add(id)
    return {id,text,reason,required}
  })
}
export function validateRulings(pending,result) {
  const {returnId,rulings,reason}=result
  check(result.kind==='adjudicate'&&returnId===pending.returnId&&nonempty(reason)&&
    Array.isArray(rulings)&&rulings.length===pending.items.length,'总师裁决缺少依据、意见不全或退回编号不符')
  const items=new Map(pending.items.map(x=>[x.id,x]))
  const rows=rulings.map(row=>{
    const {id,decision,reason,instruction}=row??{}
    const item=items.get(id)
    check(item&&nonempty(reason),'裁决编号重复、未知或缺少理由')
    items.delete(id)
    check(decision!=='hold','总师请求核对 '+id+' '+reason.slice(0,180))
    check(decision==='adopt'||decision==='dismiss','未知裁决')
    check(!item.required||decision==='adopt','硬性要求不得驳回')
    if(decision==='dismiss')return {id,decision,reason}
    check(nonempty(instruction),'采纳项缺少修复指令')
    return {id,decision,reason,instruction:instruction.trim()}
  })
  return rows
}
export function repairOrder(rows) {
  return [...new Set(rows.filter(row=>row.decision==='adopt').map(row=>row.instruction))].join('\n')
}
export function checkSource(r,s,t,record,source) {
  const role=t?'review':'accept'
  const session=r.sessions.find(x=>x.role===role&&x.stageId===s.id&&x.taskId===(t?.id||''))
  const entry=session?.transcript.find(x=>x.actionId===record.returnId)
  check(record.role===role&&record.stageId===s.id&&record.taskId===(t?.id||'')&&
    source?.actionId===record.sourceId&&source.hash===record.hash&&source.snapshotId===record.snapshotId&&
    entry?.kind==='return'&&entry.role===role&&entry.snapshotId===record.snapshotId&&entry.hash===record.hash&&
    entry.text===record.textOfReturn&&entry.reason===record.basis&&digest(entry.items)===digest(record.items),
    '总师裁决与原退回回执或交付快照不匹配')
  return entry
}
export function verifyRuling(r,s,t,source,repair){
  const record=(t||s).ruling
  check(mediated(r)&&record?.actionId,'缺少总师裁决记录')
  checkSource(r,s,t,record,source)
  const entry=r.sessions.find(x=>x.role==='architect'&&!x.stageId&&!x.taskId)?.transcript
    .find(x=>x.actionId===record.actionId)
  check(entry?.kind==='adjudicate'&&entry.returnId===record.returnId&&
    entry.text===record.text&&entry.reason===record.reason&&digest(entry.rulings)===digest(record.rulings),'裁决与总师回执不符')
  const order=repairOrder(validateRulings(record,entry))
  if(repair){
    check(order&&order===(t||s).feedback&&repair.rulingId===record.actionId&&
      repair.returnId===record.returnId,'修复与总师指令不匹配')
  }else check(!order&&!((t||s).attempts)&&source.ok,'放行与总师裁决或检查结果不符')
}

// Keep review-only material out of the shared design/development window.
export const worker=r=>mediated(r)&&['design','develop'].includes(r.current.role)
export const feedbackFor=(r,t)=>mediated(r)&&r.repair?.role==='accept'?undefined:t?.feedback
export const decisionsFor=r=>r.decisions.filter(d=>!worker(r)||!gate(d.fromRole)).slice(-32)
export function adjudicationGuide(r,example) {
  if(!mediated(r))return []
  if(r.adjudication){
    Object.assign(example,{kind:'adjudicate',returnId:r.adjudication.returnId,
      rulings:[{id:'R1',decision:'adopt',reason:'依据',instruction:'具体修改和验证方法'}]})
    return [rules.adjudicate]
  }
  if(r.question)return [rules.answer]
  if(worker(r))return [rules.worker]
  if(gate(r.current.role))return [rules.gate,
    '退回格式示例 '+JSON.stringify({kind:'return',text:'退回摘要',reason:'验证依据',
      items:[{id:'R1',text:'问题',reason:'复现和通过条件',required:false}]})]
  return []
}
export function outcomeContext(r) {
  const tasks=r.stages.flatMap(s=>s.tasks)
  const all=[...tasks,...r.stages]
  return {
    independentPasses:{review:tasks.filter(t=>t.status==='passed'&&t.review).map(t=>t.id),
      accept:r.stages.filter(s=>s.status==='passed'&&s.accept).map(s=>s.id)},
    overruled:all.filter(n=>n.status==='overruled').map(n=>n.id),
    repairedWithoutRecheck:all.filter(n=>n.status==='repaired').map(n=>n.id),
    adjudicated:all.filter(n=>n.ruling).map(n=>[n.id,n.ruling.rulings.map(row=>[row.id,row.decision])])
  }
}
