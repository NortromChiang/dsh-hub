import test from 'node:test'
import assert from 'node:assert/strict'
import {aggregate} from '../dsh_f1/report.mjs'
const empty=tasks=>({events:[],tasks,sourceCoverage:[]})
const names=['Mac',...Array.from({length:6},(_,i)=>'remote-'+(i+1))]
const rows=names.map((name,stage)=>({
  stage,name,checkedAt:'2026-12-19T01:00:00Z',profiles:{},quotas:[],unavailable:[]}))
const task={id:'session-00000000-0000-4000-8000-000000000001',kind:'main'}
const sampleEvents=[{vendor:'google',billing:'subscription',accountId:'test',sourceScope:'source',source:'agy',origin:'dsh',hostId:'test',nativeSessionId:'one',nativeTurnId:'one',occurredAt:rows[1].checkedAt,quality:'increment',taskId:task.id,model:'test',eventId:'evt',metrics:{total:31}}]
function combine(other) {
  const input=structuredClone(rows)
  input[1].profiles={r1:empty([{...task,label:'主任务 · 00000001'}]),'retired-validation':empty([other])}
  input[1].profiles['retired-validation'].events=sampleEvents
  return aggregate(input,{includeActivity:true},names)
}
test('a redacted R1 receipt and its empty live placeholder describe a single task',()=>{
  assert.equal(combine(task).tasks.length,1)
  assert.equal(combine(task).activity.series.agy.lifetime.tokens,"31")
  assert.throws(()=>combine({...task,kind:'side'}))
  assert.throws(()=>combine({...task,label:'different'}))
  assert.throws(()=>combine({...task,parentId:'different'}))
})
test('Codex weekly estimates a second apart share one live window, other accounts and weeks stay separate',()=>{
  const input=structuredClone(rows)
  input[0].profiles={desktop:{...empty([task]),events:sampleEvents}}
  const add=(index,accountId,resetsAt,remainingPercent)=>input[index].quotas.push({
    vendor:'openai',accountId,groupId:'codex',windowId:'weekly',remainingPercent,resetsAt,
    observedAt:'2026-12-19T01:00:0'+index+'Z'})
  add(0,'A','2026-12-22T00:31:10Z',55)
  add(1,'A','2026-12-22T00:31:09Z',54)
  add(2,'B','2026-12-22T00:31:10Z',60)
  add(3,'A','2026-12-29T00:31:10Z',83)
  const {quotas,rawWindows}=aggregate(input,{},names)
  assert.equal(rawWindows,4)
  assert.equal(quotas.length,3)
  const latest=quotas.find(r=>r.remainingPercent===54)
  assert.deepEqual(latest.hosts,names.slice(0,2))
  assert.equal(latest.resetsAt,'2026-12-22T00:31:09.000Z')
  assert.deepEqual(aggregate(input.toReversed(),{},names).quotas,quotas)
})
