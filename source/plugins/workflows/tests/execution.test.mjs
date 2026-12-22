import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync,chmodSync,mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openEngine} from '../src/engine.mjs'
import {normalize,readPlan} from '../src/plan.mjs'
import {verifySynthetic,syntheticTask} from '../src/smoke.mjs'

function setup(t){
  const root=mkdtempSync(join(tmpdir(),'wf-qa-'))
  const project=join(root,'test')
  mkdirSync(project)
  const profile={root:project,hostId:'mac',workspaceId:'work',execution:'isolated',isolated:true}
  const engine=openEngine({directory:join(root,'db'),profile,auto:false,delay:0})
  t.after(async()=>{
    await engine.close()
    for(const entry of readdirSync(root,{withFileTypes:true,recursive:true})){
      if(entry.isDirectory())chmodSync(join(entry.parentPath,entry.name),0o700)
    }
    rmSync(root,{recursive:true,force:true})
  })
  const rpc=(name,data={})=>engine.rpc('workflows/'+name,{workspaceId:'work',sessionId:'owner',...data})
  const start=async(draft)=>{
    const p=await rpc('preview',{draft})
    assert.equal(p.ready,true,p.issues.join())
    const {run}=await rpc('start',p)
    await assert.rejects(rpc('start',{...p,draft:{...p.draft,text:'other'}}))
    return run
  }
  const finish=async r=>{
    for(let i=0;i<60 && r.phase==='running';i++)r=await engine.tick(r.id)
    return r
  }
  return {project,rpc,profile,start,finish}
}
for(const mode of ['architect','dispatcher'])test(mode+' CSV rejection, zero-column repair and independent acceptance',async t=>{
  const {start,finish,project}=setup(t)
  const r=await finish(await start({mode,text:'CSV 解析与汇总 A1 A2'}))
  assert.equal(r.phase,'completed',r.reason)
  assert.equal(r.sessions.length,6)
  assert.equal(r.stages[0].tasks[0].revision,2)
  assert.equal(r.decisions[1].role,mode==='architect'?'architect':'design')
  assert.equal(!!r.decisions[1].reason,mode==='architect')
  assert.deepEqual(r.evidence.map(p=>p.exitCode),[1,0,0,0,0])
  if(mode==='architect'){
    const task=r.stages[0].tasks[0]
    assert.equal(task.status,'repaired')
    assert.deepEqual(task.ruling.rulings.map(x=>x.decision),['adopt','dismiss'])
    assert.match(task.feedback,/跳过空字段/)
    assert.doesNotMatch(task.feedback,/制表符/)
  }
  assert.match(readFileSync(join(r.evidence.at(-1).path,'csv.mjs'),'utf8'),/filter/)
  assert.equal(r.evidence.every(p=>!p.path.startsWith(project+'/')),true)
})
test('eight tasks stop exactly after A, do not admit B1, resume to completion',async t=>{
  const {start,finish,rpc}=setup(t)
  const r=await finish(await start({text:'路由 A1 A2 A3 | B1 B2 | C1 C2 C3',stopAfter:'A'}))
  assert.equal(r.phase,'paused',r.reason)
  assert.equal(r.current.taskId,'B1')
  assert.ok(r.sessions.every(s=>!s.stageId||s.stageId==='A'))
  const next=await rpc('control',{runId:r.id,version:r.version,command:'resume'})
  const end=await finish(next.run)
  assert.equal(end.phase,'completed',end.reason)
  assert.equal(end.sessions.length,20)
  assert.equal(end.evidence.length,19)
  assert.equal(new Set(end.usage.map(x=>x.actionId)).size,end.calls)
})
test('plan is pinned to project and selected task IDs',t=>{
  const {project}=setup(t)
  writeFileSync(join(project,'work.md'),'## A1\n### A2\n')
  const d=normalize({text:'/workflow 经理模式，用 work.md，执行 A1 A2。'})
  assert.equal(d.mode,'dispatcher')
  assert.equal(d.planPath,'work.md')
  assert.match(readPlan(project,d),/A2/)
  symlinkSync(join(project,'work.md'),join(project,'copy.md'))
  assert.throws(()=>readPlan(project,{...d,planPath:'copy.md'}))
  assert.throws(()=>readPlan(project,{...d,planPath:'../work.md'}))
  assert.throws(()=>readPlan(project,normalize({text:'执行 A11',planPath:'work.md'})))
})
test('subscription acceptance admits the constant fixture only',t=>{
  const {project,profile}=setup(t)
  const p={...profile,execution:'live',mode:'acceptance',sample:'sum-v1',routes:{
    agy:{testModel:'gemini-4-hydrogen',testEffort:'low'},codex:{testModel:'gpt-6.1-terra',testEffort:'low'}}}
  const d=normalize({text:syntheticTask})
  for(const role of Object.values(d.roles)){
    if(role.provider==='deepseek')continue
    role.model=p.routes[role.provider].testModel;role.effort='low'
  }
  verifySynthetic(p,d)
  for(const other of [{text:'user content'},{budgetCents:1},{instructions:['different goal']},{planPath:'private.md'},{mode:'dispatcher'}])
    assert.throws(()=>verifySynthetic(p,{...d,...other}))
  writeFileSync(join(project,'note'),'')
  assert.throws(()=>verifySynthetic(p,d))
})
test('review and acceptance receive the complete versioned delivery and host receipt',async t=>{
  const {start,finish}=setup(t)
  const {message}=await import('../src/flow.mjs')
  const r=await finish(await start({text:'A1 求和'}))
  assert.equal(r.phase,'completed')
  const file={'sum.mjs':readFileSync(join(r.evidence[0].path,'sum.mjs'),'utf8')}
  for (const s of r.sessions.filter(x=>['review','accept'].includes(x.role))){
    r.current=s
    const envelope=JSON.parse(message(r,s,file).split('\n').at(-1))
    assert.equal(envelope.delivery.fileCount,1)
    assert.equal(envelope.delivery.manifest[0].name,'sum.mjs')
    assert.equal(envelope.delivery.complete,true)
    assert.equal(envelope.delivery.check.exitCode,0)
    assert.match(envelope.delivery.check.stdout,/2, 3/)
    assert.ok(!JSON.stringify(envelope).includes(r.evidence[0].path))
    assert.throws(()=>message(r,s,{}))
  }
})
test('separate project and design hashes bind every review to the approved snapshot',async t=>{
  const {start,finish}=setup(t)
  const {message}=await import('../src/flow.mjs')
  const r=await finish(await start({text:'A1 求和'}))
  const s=r.sessions.find(x=>x.role==='accept')
  r.current=s
  const file={'sum.mjs':readFileSync(join(r.evidence[0].path,'sum.mjs'),'utf8')}
  const payload=()=>JSON.parse(message(r,s,file).split('\n').at(-1))
  const envelope=payload()
  const item=envelope.stageResults[0]
  assert.equal(envelope.projectPlanHash,r.planHash)
  assert.notEqual(envelope.projectPlanHash,item.design.hash)
  for(const proof of [item.candidate,item.review]){
    assert.equal(proof.projectPlanHash,envelope.projectPlanHash)
    assert.equal(proof.designHash,item.design.hash)
    assert.equal(proof.designVersion,item.design.version)
    assert.equal(proof.snapshotId,item.candidate.snapshotId)
    assert.equal(proof.planHash,undefined)
  }
  const review=r.evidence[1]
  for(const field of ['designHash','designVersion','snapshotId','projectPlanHash','hash','taskId','stageId','role']){
    const val=review[field]
    review[field]='wrong'
    assert.throws(payload,/绑定/)
    review[field]=val
  }
})

test('only a leading workflow command is stripped from the run title',async()=>{
  const {makeRun}=await import('../src/flow.mjs')
  for (const text of ['/workflow A1 设计','/WORKFLOW A1 设计','/workflow A1 docs/workflow','/workflows A1']) {
    const draft=normalize({text})
    const plan=readPlan('.',draft)
    assert.equal(makeRun({draft,plan}).title,text.replace(/^\/workflow\s+/i,''))
  }
  assert.throws(()=>readPlan('.',normalize({text:'/WORKFLOW',stages:[{id:'A',tasks:['A1']}]})),/缺少任务说明/)
})
