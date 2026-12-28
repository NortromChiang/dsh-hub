import {describeSkills} from './skills.mjs'
import {pending} from './team-journal.mjs'
import {inPlan,planPending} from './team-design.mjs'
import {inactive} from './team-plan.mjs'

function projectDesign(r,d){
  if(!d.design)return
  const {state,versions}=d.design
  const current=r.outbox.findLast(o=>o.dispatchId===d.id)
  const verified=current?.phase==='sent'&&current.plan===inPlan(d)
  let status
  if(!inactive(d)){
    if(d.phase==='waiting')status=state==='approval'?'awaiting-decision':'question'
    else if(current?.phase==='unknown')status='unknown'
    else if(r.phase==='blocked'&&current?.phase==='queued'&&current.reason)status='blocked'
    else if(planPending(d))status='finishing'
    else if(verified)status=state==='approved'?'implementing':state==='revising'?'revising':'designing'
    else status=state==='approved'?'approved':'preparing'
  }
  return {status,state,change:d.design.change?.text,mode:verified?(current.plan?'plan':'implementation'):undefined,
    versions:versions.map(({revision,plan,request,at,decision,reason,reviews,superseded,decidedAt})=>({
      revision,plan,at,decision,reason,reviews,superseded,decidedAt,
      verified:r.outbox.some(o=>o.id===request&&o.plan&&o.modeVerified)}))}
}

function projectWorker(r,d){
  const {id,task,worker,title,goal,phase,sessionId,binding,check,repairOf,commit,result,
    question,reason,createdAt,endedAt,reviewOf,revision,recheckOf}=d
  const design=projectDesign(r,d)
  // Approval alone does not release a running or still queued native Plan.
  const restricted=!!design?.status&&design.status!=='implementing'
  return {id,task,worker,title,goal,phase,sessionId,binding,check,repairOf,commit:!!commit,
    readOnly:d.readOnly||!!d.commit||inPlan(d)||restricted,reviewOf,revision,recheckOf,design,
    question,reason,createdAt,endedAt,result:result&&{summary:result.summary,evidence:result.evidence,
      verdict:result.verdict,findings:result.findings,patch:result.patch?.commit}}
}

export function summary(r){
  return {id:r.id,owner:r.owner,round:r.round,mode:r.mode,text:r.text,phase:r.phase,workflow:r.workflow,
    title:r.skills.coordinators[r.mode].title,version:r.version,createdAt:r.createdAt,updatedAt:r.updatedAt,
    tasks:r.tasks.filter(t=>t.counted).length,done:r.tasks.filter(t=>t.counted&&t.status==='completed').length,
    active:r.dispatches.filter(d=>d.phase==='running').length}
}

// Do not send authority, request keys, raw prompt envelopes, or attachment
// bytes to the workbench. Original assistant messages live in native history.
export function projectRun(book,r) {
  return {...summary(r),selection:r.selection,roles:r.roles,reason:r.reason,summary:r.summary,previous:r.previous,
    plan:r.plan,patches:r.patches,stopAfter:r.stopAfter,decisions:r.decisions,skills:describeSkills(r.skills),
    tasks:r.tasks.map(({candidate,...t})=>({...t,files:candidate?.files,message:candidate?.commitMessage})),
    dispatches:r.dispatches.map(d=>projectWorker(r,d)),limits:r.limits,stopReached:r.stopReached,
    scopeChanges:r.scopeChanges?.map(({at,reason,kept,deferred,stopAfter,limits})=>
      ({at,reason,kept,deferred:deferred.map(t=>t.id),stopAfter,limits})),
    lastVerification:r.lastVerification&&{at:r.lastVerification.at,manual:r.lastVerification.manual,
      attempts:r.lastVerification.attempts,missingAnswer:r.lastVerification.missingAnswer},
    messages:r.messages,events:book.events(r.id).slice(-250),
    outbox:r.outbox.filter(pending).map(({id,kind,phase,sessionId,dispatchId,reason,input,verification:v})=>
      ({id,kind,phase,sessionId,dispatchId,reason,input,verification:v&&{
        state:v.state,attempts:v.attempts,next:v.next,until:v.until}}))}
}
