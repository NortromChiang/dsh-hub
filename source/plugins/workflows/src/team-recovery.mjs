// Only an observed terminal DSH turn can enter verification. The original
// unknown lease prevents another request from taking over its session.
import {check} from './plan.mjs'
import {branchHead,checkCandidate,verifyPatch} from './project.mjs'

export const unconfirmed='NATIVE_RECEIPT_UNCONFIRMED'
export const checking=o=>o.phase==='unknown'&&o.verification?.state==='checking'
export const interval=attempt=>[10000,20000,40000,60000][attempt]??120000
export const deadline=15*60*1000

export function startCheck(o,now) {
  delete o.input
  o.phase='unknown'
  o.reason=unconfirmed
  o.verification={state:'checking',started:now,attempts:0,next:now,until:now+deadline}
}
export function pendingCheck(run,o,now,reason,manual=false,attempted=true) {
  const v=o.verification
  if(attempted)v.attempts++
  if(!manual&&now<v.until){
    v.next=Math.min(v.until,now+interval(v.attempts))
    return
  }
  v.state='manual'
  delete v.next
  o.reason=reason
  if(run.phase==='running'){
    run.phase='blocked'
    run.reason=reason
  }
}
export function checkFiles(root,r,d) {
  if(!r.delivery||!d)return
  const {branch,head}=r.delivery
  if(d.commit){
    if(d.proof){
      const patch=verifyPatch(root,d.commit,d.proof.commit)
      check(!d.proposed||d.proposed.patch?.commit===patch.commit,'提交回执已变化')
    }else checkCandidate(root,d.commit)
    return
  }
  check(branchHead(root,branch)===head,'当前分支或候选父提交已变化')
  const candidate=d.readOnly?d.candidate:d.proposed?.candidate
  if(candidate){
    check(candidate.branch===branch&&candidate.head===head,'候选身份不一致')
    checkCandidate(root,candidate)
  }else if(d.readOnly&&d.check)throw Error('缺少独立检查的候选')
}
