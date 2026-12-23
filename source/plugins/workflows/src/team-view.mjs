import {describeSkills} from './skills.mjs'
import {pending} from './team-journal.mjs'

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
    dispatches:r.dispatches.map(({id,task,worker,title,goal,phase,sessionId,binding,readOnly,check,repairOf,
      commit,result,question,reason,createdAt,endedAt})=>({id,task,worker,title,goal,phase,sessionId,binding,
      readOnly,check,repairOf,commit:!!commit,question,reason,createdAt,endedAt,
      result:result&&{summary:result.summary,evidence:result.evidence,verdict:result.verdict,findings:result.findings,
        patch:result.patch?.commit}})),
    messages:r.messages,events:book.events(r.id).slice(-250),
    outbox:r.outbox.filter(pending).map(({id,kind,phase,sessionId,dispatchId,reason,input})=>({id,kind,phase,sessionId,dispatchId,reason,input}))}
}
