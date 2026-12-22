// Integration tests use real persistence, queue transitions, process death and
// deterministic local providers. Never pass DSH profile data or credentials.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmodSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openEngine} from '../src/engine.mjs'
import {openJournal} from '../src/journal.mjs'
import {offline} from '../src/isolated.mjs'
import {sessionFor,message} from '../src/flow.mjs'
import {openGuard} from '../guard/index.mjs'

const actor={workspaceId:'test-workspace',sessionId:'owner'}
const draft={text:'求和 A1 | B1'}
function fixture(t) {
  const scratch=mkdtempSync(join(tmpdir(),'engine-recovery-'))
  const directory=join(scratch,'private')
  const root=join(scratch,'checkout')
  mkdirSync(root)
  const profile={isolated:true,root,hostId:'host',workspaceId:actor.workspaceId,execution:'isolated'}
  const instances=new Set()
  function open(options={}) {
    const engine=openEngine({directory,profile,auto:false,delay:0,...options})
    instances.add(engine)
    return engine
  }
  async function close(e) {
    await e.close()
    instances.delete(e)
  }
  t.after(async()=>{
    for(const e of instances) await close(e)
    rmSync(scratch,{recursive:true,force:true})
  })
  return {directory,profile,open,close}
}
const rpc=(e,method,params={})=>e.rpc('workflows/'+method,{...actor,...params})
const get=async(e,id)=>(await rpc(e,'get',{runId:id})).run
const command=async(e,r,command,extra={})=>(await rpc(e,'control',{runId:r.id,version:r.version,command,...extra})).run
async function create(e,value=draft){
  const preview=await rpc(e,'preview',{draft:value})
  assert.deepEqual(preview.issues,[])
  const request={draft:value,previewId:preview.previewId}
  const {run}=await rpc(e,'start',request)
  assert.equal((await rpc(e,'start',request)).run.id,run.id)
  return run
}
const packet=(a,body,extra={})=>({
  id:a.id,runId:a.runId,version:a.version,sessionId:a.binding.sessionId,
  provider:a.binding.provider,effort:a.binding.effort,model:a.binding.model,
  status:'completed',text:JSON.stringify(body),...extra,
})
const success={kind:'dispatch',text:'按确认顺序推进',reason:'范围已确认'}
const synth=custom=>options=>({...offline({...options,delay:0}),...custom})

test('two starts and simultaneous ticks consume one action, stale or foreign commands fail',async t=>{
  const {open}=fixture(t)
  const e=open()
  const {previewId}=await rpc(e,'preview',{draft})
  const launch=()=>rpc(e,'start',{draft,previewId})
  const [{run:a},{run:b}]=await Promise.all([launch(),launch()])
  assert.equal(a.id,b.id)
  await Promise.all([e.tick(a.id),e.tick(a.id),e.tick(a.id)])
  const r=await get(e,a.id)
  assert.equal(r.calls,1)
  assert.equal(r.usage.length,1)
  assert.equal(r.current.role,'design')
  await assert.rejects(command(e,a,'pause'))
  await assert.rejects(rpc(e,'control',{runId:a.id,version:r.version,sessionId:'foreign',command:'cancel'}))
  await assert.rejects(rpc(e,'control',{runId:a.id,version:r.version,sessionId:r.sessions[0].id,command:'pause'}))
  assert.equal((await get(e,a.id)).version,r.version)
})

test('confirmed in-flight cancellation pauses, keeps one receipt, and resumes only when explicitly requested',async t=>{
  const {open,close}=fixture(t)
  const entered=Promise.withResolvers()
  const e=open({providerFactory:synth({async dispatch(a){
    entered.resolve()
    await new Promise(resolve=>a.signal.addEventListener('abort',resolve,{once:true}))
    return packet(a,null,{status:'cancelled'})
  }})})
  const {id}=await create(e)
  const tick=e.tick(id)
  await entered.promise
  const pending=await command(e,await get(e,id),'pause')
  assert.equal(pending.phase,'stopping')
  await assert.rejects(command(e,pending,'resume'))
  await tick
  const paused=await get(e,id)
  assert.equal(paused.phase,'paused')
  assert.equal(paused.usage.length,1)
  assert.equal(paused.usage[0].status,'cancelled')
  await close(e)
  const next=open()
  next.recover()
  await next.tick(id)
  assert.equal((await get(next,id)).calls,1)
  await command(next,paused,'resume')
  await next.tick(id)
  assert.equal((await get(next,id)).current.role,'design')
})

test('plan revisions invalidate stale approvals, including old original request IDs',async t=>{
  const {open}=fixture(t)
  const e=open()
  const {id}=await create(e,{...draft,requirePlan:true})
  await e.tick(id)
  await e.tick(id)
  const first=await get(e,id)
  assert.equal(first.phase,'waiting')
  await command(e,first,'reject',{requestId:first.pending.id,text:'增加负数样例'})
  await e.tick(id)
  const second=await get(e,id)
  assert.equal(second.phase,'waiting')
  assert.notEqual(second.pending.id,first.pending.id)
  assert.notEqual(second.pending.planHash,first.pending.planHash)
  await assert.rejects(command(e,second,'approve',{requestId:first.pending.id}))
  const approved=await command(e,second,'approve',{requestId:second.pending.id})
  assert.equal(approved.phase,'running')
  await assert.rejects(command(e,approved,'approve',{requestId:second.pending.id}))
  assert.equal(approved.current.role,'develop')
})

test('recovery revalidates plan before a persisted queued action may leave the Host',async t=>{
  const {open,close,directory,profile}=fixture(t)
  const file=join(profile.root,'plan.md')
  writeFileSync(file,'A1\nB1\nold content')
  const e=open()
  const {id}=await create(e,{...draft,planPath:'plan.md'})
  await close(e)
  // Emulate a process interruption after enqueue but before the sent commit.
  const db=openJournal(directory)
  const guard=openGuard({directory,hostId:profile.hostId})
  try{
    db.edit(id,undefined,(run,tx)=>{
      const session=sessionFor(run)
      const binding={...run.roles[session.role],role:session.role,hostId:profile.hostId,
        workspaceId:profile.workspaceId,root:profile.root,sessionId:session.id}
      guard.claim({...binding,runId:id})
      tx.enqueue({binding,sessionRole:session.role,controlVersion:run.revision,
        taskId:'',stageId:'',prompt:message(run,session,{})})
      return {type:'queued',text:'before crash'}
    })
  }finally{guard.close();db.close()}
  writeFileSync(file,'A1\nB1\nchanged content')
  let calls=0
  const next=open({providerFactory:synth({dispatch(a){calls++;return packet(a,success)}})})
  next.recover()
  await next.tick(id)
  assert.equal(calls,0)
  assert.equal((await get(next,id)).phase,'blocked')
})

for(const known of [true,false])test('actual process exit after sent commit, '+(known?'reconcile once':'freeze uncertain action'),async t=>{
  const {open,close,directory,profile}=fixture(t)
  const e=open()
  const {id}=await create(e)
  await close(e)
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {openEngine} from ${JSON.stringify(new URL('../src/engine.mjs',import.meta.url).href)}
    const e=openEngine({...JSON.parse(process.argv[1]),auto:false,
      providerFactory:()=>({dispatch:()=>process.exit(17)})})
    await e.tick(process.argv[2])
  `,JSON.stringify({directory,profile}),id],{timeout:10000,env:{TMPDIR:tmpdir()}})
  assert.equal(child.status,17,child.stderr.toString())
  let calls=0,queries=0
  const dispatch=()=>{calls++}
  const reconcile=a=>{queries++;return packet(a,success,{status:known?'completed':'unknown'})}
  const next=open({providerFactory:synth({dispatch,reconcile})})
  next.recover()
  await Promise.all([next.tick(id),next.tick(id)])
  const r=await get(next,id)
  assert.equal(calls,0)
  assert.equal(queries,1)
  assert.equal(r.calls,1)
  if(known){
    assert.equal(r.usage.length,1)
    assert.equal(r.current.role,'design')
  }else{
    assert.equal(r.phase,'blocked')
    assert.equal(r.usage.length,0)
    await next.tick(id)
    assert.equal(calls,0)
    assert.equal(queries,1)
    await assert.rejects(command(next,r,'resume'))
    await command(next,r,'pause').catch(()=>{})
    assert.equal((await get(next,id)).phase,'blocked')
  }
})

test('a completed receipt from a mismatched model cannot advance',async t=>{
  const {open}=fixture(t)
  const e=open({providerFactory:synth({dispatch:a=>packet(a,success,{model:'wrong-model'})})})
  const {id}=await create(e)
  await e.tick(id)
  const r=await get(e,id)
  assert.equal(r.phase,'blocked')
  assert.equal(r.decisions.length,0)
})

test('late development completion after stop cannot be converted to a replay by pause then resume',async t=>{
  const {open}=fixture(t)
  const entered=Promise.withResolvers(), release=Promise.withResolvers()
  let writes=0
  const e=open({providerFactory:options=>{
    const fake=offline({...options,delay:0})
    return {...fake,async dispatch(a,r){
      if(a.binding.role!=='develop')return fake.dispatch(a,r)
      writes++
      entered.resolve()
      await release.promise
      return packet(a,{kind:'submit',text:'stale candidate',files:{}})
    }}
  }})
  const {id}=await create(e)
  await e.tick(id)
  await e.tick(id)
  const inFlight=e.tick(id)
  await entered.promise
  await command(e,await get(e,id),'pause')
  release.resolve()
  await inFlight
  const r=await get(e,id)
  assert.equal(r.phase,'blocked')
  assert.equal(r.evidence.length,0)
  for(const action of ['pause','resume'])await command(e,await get(e,id),action).catch(()=>{})
  assert.equal((await get(e,id)).phase,'blocked')
  await e.tick(id)
  assert.equal(writes,1)
})

test('the isolated driver sees its stage active while design is still in flight',async t=>{
  const {open}=fixture(t)
  const observed=[]
  const engine=open({providerFactory:synth({async dispatch(a,r){
    observed.push(r.stages.map(s=>s.status))
    return packet(a,a.binding.role==='design'?{kind:'plan',text:'design'}:success)
  }})})
  const {id}=await create(engine)
  await engine.tick(id)
  await engine.tick(id)
  assert.deepEqual(observed,[['pending','pending'],['running','pending']])
})

test('an altered isolated stage cannot be released by a pending architect decision',async t=>{
  const {open}=fixture(t)
  const e=open({providerFactory:options=>{
    const normal=offline({...options,delay:0})
    return {...normal,dispatch(a,r){
      const row={text:'可选项',reason:'可读性建议'}
      if(a.binding.role==='accept')return packet(a,{...row,kind:'return',items:[{...row,id:'R1',required:false}]})
      if(r.adjudication){
        const file=join(r.evidence.at(-1).path,'sum.mjs')
        chmodSync(r.evidence.at(-1).path,0o700)
        chmodSync(file,0o600)
        writeFileSync(file,'changed during adjudication')
        return packet(a,{kind:'adjudicate',text:'不采用',reason:'超出本次范围',returnId:r.adjudication.returnId,
          rulings:[{id:'R1',decision:'dismiss',reason:'超出范围'}]})
      }
      return normal.dispatch(a,r)
    }}
  }})
  let r=await create(e,{text:'求和 A1'})
  for(let n=0;n<10&&r.phase==='running';n++)r=await e.tick(r.id)
  assert.equal(r.phase,'blocked')
  assert.match(r.reason,/候选文件已变化/)
  assert.equal(r.stages[0].ruling,undefined)
})
