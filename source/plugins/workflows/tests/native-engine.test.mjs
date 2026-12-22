// Integration replay: only the DSH window driver is simulated. Engine, prompt
// contract, SQLite commits and reads of the checkout are the production paths.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {nativeEngine} from '../src/native-engine.mjs'
import {digest} from '../src/plan.mjs'

const actor={workspaceId:'workspace',sessionId:'origin'}
const defaultTask={text:'实现 A1',planPath:'plan.md'}
const receipt=(kind,fields={})=>({status:'completed',text:'已核对本次任务。\n'+
  JSON.stringify({kind,text:kind+' 结论',reason:kind+' 依据',...fields})})
const modelIds={'Gemini Neon':'gemini-4-neon','GPT-6.2 Sol':'gpt-6.2-sol',
  'GPT-6.3 Astra':'gpt-6.3-astra','DeepSeek V4.1 Flash':'deepseek-v4.1-flash'}

async function fixture(t,options={}) {
  const scratch=realpathSync(mkdtempSync(join(tmpdir(),'native-engine-')))
  const root=join(scratch,'checkout'), directory=join(scratch,'journal')
  mkdirSync(root)
  const write=(name,text)=>writeFileSync(join(root,name),text)
  write('plan.md','A1 A2 B1\n')
  const workspace={id:actor.workspaceId,path:root,sessionIds:[actor.sessionId,'other']}
  const created=[],sent=[],cancelled=[],answers=new Map(),latest=new Map(),busy=new Set()
  const driver={
    async preflight(binding){
      return {ok:true,...binding,model:modelIds[binding.model]||binding.model}
    },
    async create(p){
      assert.equal(p.workspaceId,workspace.id)
      const sessionId='session-'+(created.length+1)
      workspace.sessionIds.push(sessionId)
      created.push({...p,sessionId})
      return {sessionId}
    },
    async send(a){
      a.authorize()
      assert.equal(a.previousRequestId,latest.get(a.sessionId)?.requestId??null)
      assert.equal(a.id,a.requestId)
      assert.deepEqual(a.binding,created.find(s=>s.sessionId===a.sessionId).binding)
      const context=JSON.parse(a.prompt.split('\n').find(line=>line.startsWith('{"run":')))
      assert.equal(context.run,a.runId)
      sent.push({...a,context})
      latest.set(a.sessionId,{requestId:a.id,text:a.prompt})
      return {accepted:true}
    },
    async inspect(sessionId,id,binding,prompt){
      const a=sent.find(x=>x.id===id)
      assert.equal(sessionId,a.sessionId)
      assert.equal(prompt,a.prompt)
      assert.deepEqual(binding,a.binding)
      return answers.get(id)??{status:'running'}
    },
    async latest(id){return latest.get(id)??{}},
    async idle(id){return !busy.has(id)},
    async cancel(sessionId,id){cancelled.push({sessionId,id});return {accepted:true}},
  }
  const open=()=>nativeEngine({directory,workspaceId:workspace.id,root,hostId:'host',driver,
    workspace:()=>workspace,auto:false})
  let engine=open()
  t.after(async()=>{await engine.close();rmSync(scratch,{recursive:true,force:true})})
  const rpc=(verb,p={})=>engine.rpc('workflows/'+verb,{...actor,...p})
  const draft={...defaultTask,...options}
  const preview=await rpc('preview',{draft})
  assert.deepEqual(preview.issues,[])
  const start={draft,previewId:preview.previewId}
  const {run}=await rpc('start',start)
  assert.equal(run.phase,'running')
  const runId=run.id
  const get=async()=>(await rpc('get',{runId})).run
  const control=async(command,extra={})=>(await rpc('control',{runId,command,version:(await get()).version,...extra})).run
  const tick=async()=>{await engine.tick(runId);return get()}
  const restart=async()=>{await engine.close();engine=open();engine.recover()}
  const last=()=>sent.at(-1)
  async function dispatch(role){
    const count=sent.length
    const state=await tick()
    assert.equal(sent.length,count+1,state.reason)
    assert.equal(last().role,role)
    return last()
  }
  async function settle(answer){
    const count=sent.length
    answers.set(last().id,answer)
    const state=await tick()
    assert.equal(sent.length,count)
    return state
  }
  const stage=async(role,kind,extra)=>{
    await dispatch(role)
    return settle(receipt(kind,extra))
  }
  const db=()=> {
    const conn=new DatabaseSync(join(directory,'runs.sqlite'),{readOnly:true})
    try {
      return {outbox:conn.prepare('SELECT id,phase FROM outbox WHERE run=? ORDER BY rowid').all(runId),
        log:conn.prepare('SELECT version,event FROM log WHERE run=? ORDER BY version').all(runId).map(row=>JSON.parse(row.event))}
    } finally {conn.close()}
  }
  return {created,sent,cancelled,answers,busy,latest,driver,workspace,runId,root,write,run,rpc,get,
    tick,stage,dispatch,settle,last,restart,db,control,start,health:()=>engine.health()}
}

// Reopen an actual 0.2.3-shaped journal. A new draft cannot opt into old routing.
async function legacyArchitect(t,options={}) {
  const f=await fixture(t,{...options,mode:'architect'})
  const db=new DatabaseSync(join(f.root,'../journal/runs.sqlite'))
  try {
    const run=JSON.parse(db.prepare('SELECT data FROM runs WHERE id=?').get(f.runId).data)
    delete run.reworkPolicy
    run.roleHash='85fd657a3637d91ff0cf5834a815694be1bf1cc94c031b6efb37379199d5d434'
    const contract='63bdc5c53c3cb68c9b965929960282511cbb320962b3cf6a5896d295fa3a3e54'
    run.profileHash=digest([run.hostId,run.workspaceId,f.root,run.roleHash,contract])
    db.prepare('UPDATE runs SET data=? WHERE id=?').run(JSON.stringify(run),run.id)
  } finally {db.close()}
  await f.restart()
  f.run=await f.get()
  assert.equal(f.run.reworkPolicy,undefined)
  return f
}

test('architect dispatch, escalation and two milestones share only the intended task windows',async t=>{
  const f=await fixture(t,{text:'实现 A1 B1',stopAfter:'A'})
  const owner=f.run.ownerSessionId
  assert.notEqual(owner,actor.sessionId)
  assert.equal(f.created[0].binding.model,'gemini-4-neon')
  assert.equal((await f.rpc('start',f.start)).run.id,f.runId)
  assert.equal(f.created.length,1)
  await assert.rejects(f.rpc('get',{runId:f.runId,sessionId:'other'}),/会话/)
  await f.stage('architect','dispatch')
  await f.stage('design','question',{text:'如何划界',recommendation:'按阶段拆分'})
  const design=f.last().sessionId
  const ask=await f.dispatch('architect')
  assert.equal(ask.sessionId,owner)
  assert.equal(ask.context.question.text,'如何划界')
  await f.settle(receipt('answer',{text:'按阶段拆分',reason:'便于逐段验收'}))
  await f.stage('design','plan')
  assert.equal(f.last().context.answer.decision.reason,'便于逐段验收')
  assert.equal(f.last().sessionId,design)
  for(const task of ['A1','B1']){
    if(task==='B1')await f.stage('design','plan')
    const session=f.last().sessionId
    f.write(task+'.txt',task)
    await f.stage('develop','submit',{paths:[task+'.txt']})
    assert.equal(f.last().sessionId,session)
    await f.stage('review','pass')
    assert.notEqual(f.last().sessionId,session)
    assert.equal(f.last().binding.model,'gpt-6.2-sol')
    const result=await f.stage('accept','pass')
    assert.equal(f.last().binding.model,'gpt-6.3-astra')
    assert.equal(f.last().context.stageResults[0].id,task)
    if(task==='A1'){
      assert.equal(result.phase,'paused')
      const calls=f.sent.length
      await f.restart()
      assert.equal((await f.tick()).phase,'paused')
      assert.equal(f.health().active,1)
      assert.equal(f.sent.length,calls)
      await f.control('resume',{sessionId:owner})
    }
  }
  const final=await f.stage('architect','report')
  assert.equal(f.last().sessionId,owner)
  assert.equal(final.phase,'completed')
  assert.equal(final.sessions.length,7)
  assert.equal(final.evidence.length,6)
  assert.deepEqual(final.evidence.at(-1).manifest.map(x=>x.name),['A1.txt','B1.txt'])
  assert.deepEqual(final.stages.map(s=>s.status),['passed','passed'])
  assert.equal(f.health().active,0)
  const {outbox,log}=f.db()
  assert.deepEqual(outbox.map(o=>o.id),f.sent.map(s=>s.id))
  assert.ok(outbox.every(o=>o.phase==='settled'))
  assert.deepEqual(log,final.events)
  assert.equal(log.length,final.version)
})

test('dispatcher leaves decisions with the worker and requires a matching design approval',async t=>{
  const f=await fixture(t,{mode:'dispatcher',requirePlan:true})
  await f.stage('dispatcher','dispatch')
  assert.equal(f.last().context.goal,undefined)
  assert.equal(f.last().binding.model,'deepseek-v4.1-flash')
  await f.stage('design','question',{recommendation:'采用建议项'})
  const waiting=await f.stage('design','plan')
  assert.equal(f.last().context.answer.decision.text,'采用建议项')
  assert.equal(waiting.phase,'waiting')
  assert.equal(waiting.decisions.at(-1).reason,'')
  await assert.rejects(f.control('approve',{requestId:'other'}),/失效/)
  await assert.rejects(f.control('approve',{requestId:waiting.pending.id,sessionId:f.last().sessionId}),/总角色/)
  await f.control('approve',{requestId:waiting.pending.id})
  f.write('out','v1')
  await f.stage('develop','submit',{paths:['out']})
  await f.stage('review','return',{text:'补充边界'})
  await f.dispatch('develop')
  f.write('out','v2')
  await f.settle(receipt('submit',{paths:['out']}))
  assert.equal(f.last().context.feedback,'补充边界')
  await f.stage('accept','pass')
  const result=await f.stage('dispatcher','report')
  assert.equal(result.phase,'completed')
  assert.equal(result.stages[0].tasks[0].revision,2)
  assert.equal(result.events.find(e=>e.text==='A1 已修复、未复审').type,'repaired')
  assert.deepEqual(f.last().context.independentPasses,{review:[],accept:['A']})
  assert.equal(result.evidence.at(-1).manifest[0].sha256,digest('v2'))
  assert.equal(f.sent.filter(a=>a.role==='dispatcher').length,2)
})

test('a durable sent action is inspected after restart, never resubmitted, and a late receipt can be recovered',async t=>{
  const f=await fixture(t)
  const a=await f.dispatch('architect')
  assert.equal(f.db().outbox[0].phase,'sent')
  await f.restart()
  await Promise.all([f.tick(),f.tick(),f.tick()])
  assert.equal(f.sent.length,1)
  assert.equal(f.created.length,1)
  const blocked=await f.settle({status:'interference',code:'OTHER_INPUT'})
  assert.equal(blocked.phase,'blocked')
  await assert.rejects(f.control('authorizeRework',{confirmRework:true,text:'批准返工'}),/退回/)
  assert.equal(f.db().outbox[0].phase,'unknown')
  assert.equal(f.health().active,1)
  assert.equal(f.health().unsettled,1)
  await f.restart()
  assert.equal((await f.tick()).phase,'blocked')
  const confirm={confirm:true,text:'已在原始窗口核实回执'}
  await assert.rejects(f.control('recheck'),/重试说明/)
  f.busy.add(a.sessionId)
  await assert.rejects(f.control('recheck',confirm),/空闲/)
  f.busy.clear()
  f.answers.set(a.id,receipt('dispatch'))
  await f.control('recheck',confirm)
  assert.equal(f.db().outbox[0].phase,'sent')
  const recovered=await f.tick()
  assert.equal(recovered.current.role,'design')
  assert.equal(f.db().outbox[0].phase,'settled')
  assert.equal(f.sent.length,1)
  assert.equal(f.health().unsettled,0)
})

test('dispatch with a lost acknowledgment remains blocked until the owner explicitly closes it',async t=>{
  const f=await fixture(t)
  const send=f.driver.send
  f.driver.send=async a=>{await send(a);throw new Error('ack lost')}
  const blocked=await f.tick()
  assert.equal(blocked.phase,'blocked')
  assert.equal(f.db().outbox[0].phase,'unknown')
  await f.restart()
  await f.tick()
  assert.equal(f.sent.length,1)
  await assert.rejects(f.control('resume'),/未核对/)
  assert.equal((await f.control('cancel')).phase,'cancelled')
  assert.equal(f.db().outbox[0].phase,'closedByOwner')
  assert.equal(f.health().active,0)
  assert.equal(f.health().unsettled,0)
})

test('file hashes are checked before and after review and before milestone acceptance',async t=>{
  for(const when of ['before-review','during-review','before-accept']){
    const f=await fixture(t)
    await f.stage('architect','dispatch')
    await f.stage('design','plan')
    f.write('out','same length A')
    await f.stage('develop','submit',{paths:['out']})
    if(when==='during-review')await f.dispatch('review')
    if(when==='before-accept')await f.stage('review','pass')
    const count=f.sent.length
    f.write('out','same length B')
    const halted=when==='during-review'?await f.settle(receipt('pass')):await f.tick()
    assert.equal(halted.phase,'blocked')
    assert.match(halted.reason,/交付文件已变化/)
    assert.equal(f.sent.length,count)
    assert.equal(halted.stages[0].accept,undefined)
  }
})

test('a changed plan and symlinked artifacts cannot cross the handoff',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  f.write('plan.md','A1 变更范围')
  assert.match((await f.tick()).reason,/原计划内容已变/)
  assert.equal(f.sent.length,1)
  const g=await fixture(t)
  await g.stage('architect','dispatch')
  await g.stage('design','plan')
  symlinkSync('plan.md',join(g.root,'out'))
  const blocked=await g.stage('develop','submit',{paths:['out']})
  assert.equal(blocked.phase,'blocked')
  assert.equal(blocked.evidence.length,0)
})

test('unrelated input in an inactive child pauses new dispatch and requires explicit recheck',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await f.stage('design','plan')
  const child=f.last().sessionId
  f.latest.set(child,{requestId:'outside',text:'继续'})
  assert.equal((await f.tick()).phase,'blocked')
  assert.equal(f.sent.length,2)
  await f.control('recheck',{confirm:true,text:'保留设计，核对原文件后继续'})
  const a=await f.dispatch('develop')
  assert.equal(a.previousRequestId,'outside')
  assert.match(a.context.userInstructions.at(-1),/保留设计/)
})

test('a native input notice follows repeated waits on the same turn without polling writes',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  const design=await f.dispatch('design')
  const sent=await f.get()
  const waiting=await f.settle({status:'waiting'})
  assert.equal(waiting.reason,'设计 窗口需要处理原生审批或输入')
  assert.equal(waiting.version,sent.version+1)
  assert.equal((await f.tick()).version,waiting.version)
  assert.deepEqual(await f.settle({status:'queued'}),waiting)
  await f.restart()
  const resumed=await f.settle({status:'running'})
  assert.equal(resumed.reason,'')
  assert.equal(resumed.phase,'running')
  assert.equal(resumed.version,waiting.version+1)
  assert.equal(resumed.revision,sent.revision)
  assert.equal((await f.tick()).version,resumed.version)
  const again=await f.settle({status:'waiting'})
  assert.equal(again.reason,waiting.reason)
  assert.equal(again.version,resumed.version+1)
  assert.deepEqual(again.events.slice(-3).map(e=>e.type),['input','inputCleared','input'])
  assert.deepEqual({...f.db().outbox.at(-1)},{id:design.id,phase:'sent'})
  const done=await f.settle(receipt('plan'))
  assert.equal(done.reason,'')
  assert.equal(done.current.role,'develop')
  assert.equal(f.sent.length,2)
})

test('a native input notice cannot clear stop or interference warnings',async t=>{
  const f=await fixture(t)
  await f.dispatch('architect')
  await f.settle({status:'waiting'})
  const stopping=await f.control('pause')
  assert.equal(stopping.phase,'stopping')
  assert.match(stopping.reason,/正在核对在途动作/)
  assert.deepEqual(await f.settle({status:'running'}),stopping)
  const blocked=await f.settle({status:'interference',code:'OTHER_INPUT'})
  assert.equal(blocked.phase,'blocked')
  assert.match(blocked.reason,/OTHER_INPUT/)
  assert.deepEqual(await f.settle({status:'running'}),blocked)
})

test('a stop point set during native input reconciliation survives stale polling',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await f.dispatch('design')
  await f.settle({status:'waiting'})
  const latest=f.driver.latest
  f.driver.latest=async id=>{
    f.driver.latest=latest
    await f.control('stopAfter',{target:'A1'})
    return latest(id)
  }
  const changed=await f.settle({status:'running'})
  assert.equal(changed.phase,'running')
  const current=await f.tick()
  assert.equal(current.reason,'')
  assert.equal(current.stopAfter,'A1')
  assert.equal(f.db().outbox.at(-1).phase,'sent')
})

test('stop waits for the matching terminal receipt and rejects an intervening completion',async t=>{
  for (const status of ['cancelled','completed']){
    const f=await fixture(t)
    await f.stage('architect','dispatch')
    const a=await f.dispatch('design')
    f.latest.set(f.run.ownerSessionId,{requestId:'manual',text:'暂停'})
    assert.equal((await f.tick()).phase,'stopping')
    await f.restart()
    await f.tick()
    assert.deepEqual(f.cancelled,[{sessionId:a.sessionId,id:a.id}])
    const stopped=await f.settle(status==='cancelled'?{status}:receipt('plan'))
    assert.equal(stopped.phase,status==='cancelled'?'paused':'blocked')
    assert.equal(stopped.current.role,'design')
    assert.equal(f.sent.length,2)
    if(status==='cancelled'){
      await f.control('resume')
      const retry=await f.dispatch('design')
      assert.notEqual(retry.id,a.id)
      assert.equal(retry.sessionId,a.sessionId)
    }
  }
})

test('terminal stop followed by resume triggers final report', async t=>{
  const f=await fixture(t,{stopAfter:'A'})
  await f.stage('architect','dispatch')
  await f.stage('design','plan')
  f.write('out','ok')
  await f.stage('develop','submit',{paths:['out']})
  await f.stage('review','pass')
  const held=await f.stage('accept','pass')
  assert.equal(held.phase,'paused')
  const resumed=await f.control('resume')
  assert.equal(resumed.phase,'running')
  assert.equal(resumed.current?.role,'architect')
  assert.equal((await f.stage('architect','report')).phase,'completed')
})

test('pausing during task creation records the empty window and resumes without duplicating it',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  const create=f.driver.create
  f.driver.create=async input=>{
    const session=await create(input)
    await f.control('pause')
    return session
  }
  const held=await f.tick()
  assert.equal(held.phase,'paused')
  assert.equal(held.sessions.length,2)
  assert.equal(f.sent.length,1)
  assert.equal(f.health().unsettled,0)
  await f.restart()
  await f.control('resume')
  assert.equal((await f.dispatch('design')).sessionId,held.sessions[1].id)
  assert.equal(f.created.length,2)
})

test('revoking a prepared send never issues the prompt or retries an unconfirmed action automatically',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000})
  const f=await fixture(t)
  const {send,inspect}=f.driver
  let fenced=false
  f.driver.send=async a=>{
    await f.control('pause')
    try{a.authorize()}catch(e){fenced=true;throw e}
    return send(a)
  }
  assert.equal((await f.tick()).phase,'stopping')
  assert.equal(fenced,true)
  assert.equal(f.sent.length,0)
  f.driver.inspect=async()=>({status:'unknown',code:'NATIVE_RECEIPT_UNCONFIRMED',detail:'无法核对本次取消回执'})
  t.mock.timers.tick(10001)
  const stopped=await f.tick()
  assert.equal(stopped.phase,'blocked')
  assert.match(stopped.reason,/禁止自动重发.*NATIVE_RECEIPT_UNCONFIRMED。无法核对本次取消回执/)
  assert.equal(f.db().outbox[0].phase,'unknown')
  await f.restart()
  await f.control('recheck',{confirm:true,text:'已确认没有收到原始任务'})
  Object.assign(f.driver,{send,inspect})
  await f.dispatch('architect')
  assert.equal(f.sent.length,1)
  assert.deepEqual(f.db().outbox.map(o=>o.phase),['closedByOwner','sent'])
  assert.notEqual(f.db().outbox[0].id,f.sent[0].id)
})

test('invalid reply schemas and a missing review basis never create evidence',async t=>{
  const f=await fixture(t)
  await f.dispatch('architect')
  const invalid=await f.settle({status:'completed',text:'直接宣布全部完成'})
  assert.equal(invalid.phase,'blocked')
  assert.equal(invalid.current.role,'architect')
  assert.equal(invalid.evidence.length,0)
  const g=await fixture(t)
  await g.stage('architect','dispatch')
  await g.stage('design','plan')
  g.write('out','v1')
  await g.stage('develop','submit',{paths:['out']})
  const denied=await g.stage('review','pass',{reason:''})
  assert.equal(denied.phase,'blocked')
  assert.equal(denied.evidence.length,1)
  assert.equal(denied.stages[0].tasks[0].review,undefined)
})

test('a denied command environment blocks the same role without accepting or returning the candidate',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await f.stage('design','plan')
  f.write('out','v1')
  await f.stage('develop','submit',{paths:['out']})
  for(const role of ['review','accept']){
    const original=await f.dispatch(role)
    const before=await f.get()
    for(const kind of ['return','pass']){
      const blocked=await f.settle({...receipt(kind,{paths:[],deletedPaths:[]}),executionIssue:'BWRAP_NAMESPACE_DENIED'})
      assert.equal(blocked.phase,'blocked')
      assert.match(blocked.reason,/bwrap.*命名空间/)
      assert.equal(blocked.current.role,role)
      assert.deepEqual(blocked.stages,before.stages)
      assert.deepEqual(blocked.evidence,before.evidence)
      assert.equal(blocked.reworkOffer,undefined)
      assert.equal(f.db().outbox.at(-1).phase,'settled')
      const count=f.sent.length
      await f.restart()
      assert.equal((await f.tick()).phase,'blocked')
      assert.equal(f.sent.length,count)
      await assert.rejects(f.control('recheck',{text:'核对环境'}),/重试说明/)
      await f.control('recheck',{text:'已核对执行环境及候选，重新验证',confirm:true})
      const next=await f.dispatch(role)
      assert.equal(next.sessionId,original.sessionId)
      assert.notEqual(next.id,original.id)
      assert.equal(next.context.returnHistory,undefined)
    }
    await f.settle(receipt('pass'))
  }
  const result=await f.stage('architect','report')
  assert.equal(result.phase,'completed')
  assert.equal(result.evidence.length,3)
  assert.equal(result.stages[0].tasks[0].revision,1)
  assert.equal(f.sent.filter(x=>x.role==='develop').length,1)
})

test('legacy returned evidence survives a restart, a revised candidate and a second task without leaking across scopes',async t=>{
  const f=await legacyArchitect(t,{text:'A1 A2 B1'})
  await f.stage('architect','dispatch')
  await f.stage('design','plan')
  f.write('out','v1')
  const first=await f.stage('develop','submit',{paths:['out']})
  const review=await f.dispatch('review')
  await f.settle(receipt('return',{text:'缺少边界',reason:'零长度时复现'}))
  await f.restart()
  f.write('out','v2')
  const second=await f.stage('develop','submit',{paths:['out']})
  const history=f.last().context.returnHistory
  assert.equal(history.omitted,0)
  assert.equal(history.items.length,1)
  assert.deepEqual(history.items[0],{
    role:'review',stageId:'A',taskId:'A1',revision:1,actionId:review.id,
    snapshotId:first.evidence[0].snapshotId,hash:first.evidence[0].hash,
    text:'缺少边界',reason:'零长度时复现'
  })
  assert.notEqual(history.items[0].hash,second.evidence.at(-1).hash)
  await f.stage('review','question',{text:'是否接受',recommendation:'已修复'})
  await f.stage('architect','answer')
  assert.deepEqual(f.last().context.returnHistory,history)
  await f.stage('review','pass')
  await f.stage('design','plan')
  assert.equal(f.last().context.returnHistory,undefined)
  f.write('other','unchanged')
  await f.stage('develop','submit',{paths:['other']})
  await f.stage('review','pass')
  const accept=await f.dispatch('accept')
  assert.deepEqual(accept.context.returnHistory,history)
  await f.settle(receipt('return',{text:'增加联合测试',reason:'隔离时通过'}))
  await f.stage('design','plan')
  const both=f.last().context.returnHistory.items
  assert.equal(both.length,2)
  assert.equal(both[1].role,'accept')
  assert.equal(both[1].taskId,'')
  assert.equal(both[1].actionId,accept.id)
  assert.equal(both[1].reason,'隔离时通过')
  assert.equal(both[1].hash,(await f.get()).stages[0].tasks[1].candidate.hash)
})

test('dispatcher rework receives every finding in the structured conclusion, without copying surrounding chat',async t=>{
  const f=await fixture(t,{mode:'dispatcher'})
  await f.stage('dispatcher','dispatch')
  await f.stage('design','plan')
  f.write('out','v1')
  await f.stage('develop','submit',{paths:['out']})
  const review=await f.dispatch('review')
  assert.match(review.prompt,/text 列全返工项/)
  const fields={text:'修正格式，补上依赖扫描',reason:'新增文件未检查。用两类 import 语句验证漏报。'}
  const answer=receipt('return',fields)
  answer.text='仅供当前会话查阅\n'+answer.text
  await f.settle(answer)
  const dev=await f.dispatch('develop')
  assert.equal(dev.context.feedback,fields.text)
  assert.equal(dev.context.returnHistory.items[0].reason,fields.reason)
  assert.match(dev.prompt,/未跟踪文件/)
  assert.match(dev.prompt,/returnHistory 的 text 和 reason/)
  assert.doesNotMatch(dev.prompt,/仅供当前会话查阅/)
})

test('long returns have an explicit truncation marker and do not expose technical feedback to dispatchers',async t=>{
  const f=await fixture(t,{mode:'dispatcher'})
  await f.stage('dispatcher','dispatch')
  await f.stage('design','plan')
  f.write('out','v1')
  await f.stage('develop','submit',{paths:['out']})
  const reason='y'.repeat(15990)+'最后一项应复验'
  await f.stage('review','return',{text:'x'.repeat(7900),reason})
  await f.dispatch('develop')
  f.write('out','v2')
  await f.settle(receipt('submit',{paths:['out']}))
  const prior=f.last().context.returnHistory
  assert.equal(prior.items[0].truncated,true)
  assert.ok(JSON.stringify(prior).length<8192)
  assert.deepEqual(f.last().context.latestReturnBasis,{actionId:prior.items[0].actionId,reason})
  await f.stage('accept','pass')
  await f.stage('dispatcher','report')
  assert.equal(f.last().context.returnHistory,undefined)
  assert.equal(f.last().context.latestReturnBasis,undefined)
})

test('the first in-flight design activates only its stage, even before its first reply',async t=>{
  const f=await fixture(t,{text:'A1 B1'})
  await f.stage('architect','dispatch')
  assert.deepEqual((await f.get()).stages.map(s=>s.status),['pending','pending'])
  const design=await f.dispatch('design')
  assert.deepEqual(design.context.order.map(row=>row[2]),['running','pending'])
  await f.restart()
  const pending=await f.get()
  assert.equal(pending.stages[0].tasks[0].status,'design')
  assert.deepEqual(pending.stages.map(s=>s.status),['running','pending'])
  assert.equal(f.sent.length,2)
})

async function exhaustReview(t,repeat=false){
  const f=await legacyArchitect(t)
  await f.stage('architect','dispatch')
  await f.stage('design','plan')
  const rounds=repeat?2:3
  for(let i=1;i<=rounds;i++){
    f.write('out',repeat?'v1':'v'+i)
    await f.stage('develop','submit',{paths:['out']})
    const state=await f.stage('review','return',{text:'补充边界',reason:'零值时复现'})
    assert.equal(state.phase,i===rounds?'blocked':'running')
  }
  return f
}
function grant(run){
  const {target,returnId,snapshotId}=run.reworkOffer
  return {version:run.version,confirmRework:true,target,returnId,snapshotId,text:'按最后退回项复验零值'}
}

test('an owner can authorize one more task revision, never a pass or a fresh automatic budget',async t=>{
  const f=await exhaustReview(t)
  const stopped=await f.get()
  assert.equal(stopped.exhausted,true)
  assert.equal(stopped.reworkOffer.target,'A1')
  assert.equal(stopped.reworkOffer.returnId,f.last().id)
  assert.equal(stopped.reworkOffer.reason,'零值时复现')
  const approval=grant(stopped)
  await f.restart()
  const race=await Promise.allSettled([f.control('authorizeRework',approval),
    f.control('authorizeRework',{...approval,sessionId:stopped.ownerSessionId})])
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1)
  const ready=await f.get()
  assert.equal(ready.phase,'running')
  assert.equal(ready.current.role,'develop')
  assert.equal(ready.stages[0].tasks[0].attempts,3)
  assert.deepEqual(ready.evidence,stopped.evidence)
  assert.equal(ready.calls,stopped.calls)
  await assert.rejects(f.control('authorizeRework',approval),/状态已更新/)
  await f.restart()
  const develop=await f.dispatch('develop')
  assert.equal(develop.context.returnHistory.items.length,3)
  assert.ok(develop.context.userInstructions.at(-1).includes(approval.text))
  f.write('out','v4')
  await f.settle(receipt('submit',{paths:['out']}))
  const again=await f.stage('review','return',{text:'仍未解决'})
  assert.equal(again.phase,'blocked')
  assert.equal(again.exhausted,true)
  assert.equal(again.stages[0].tasks[0].attempts,4)
  await assert.rejects(f.control('authorizeRework',{...approval,version:again.version}),/退回/)
  await f.control('authorizeRework',grant(again))
  await f.dispatch('develop')
  f.write('out','v5')
  await f.settle(receipt('submit',{paths:['out']}))
  await f.stage('review','pass')
  await f.stage('accept','pass')
  const done=await f.stage('architect','report')
  assert.equal(done.phase,'completed')
  assert.equal(done.events.filter(e=>e.type==='authorizeRework').length,2)
  assert.equal(done.evidence.filter(e=>e.role==='review').length,1)
  assert.equal(done.evidence.at(-1).role,'accept')
})

test('one more legacy stage revision must redesign and review every task and pass independent acceptance',async t=>{
  const f=await legacyArchitect(t,{text:'A1 A2'})
  await f.stage('architect','dispatch')
  for(let round=1;round<=5;round++){
    for(const id of ['A1','A2']){
      await f.stage('design','plan')
      assert.equal(f.last().context.task,id)
      await f.dispatch('develop')
      f.write(id,'r'+round)
      await f.settle(receipt('submit',{paths:[id]}))
      if(round===4&&id==='A1'){
        const taskReturn=await f.stage('review','return')
        assert.equal(taskReturn.phase,'running')
        await f.dispatch('develop')
        f.write(id,'corrected')
        await f.settle(receipt('submit',{paths:[id]}))
      }
      await f.stage('review','pass')
    }
    const state=await f.stage('accept',round===5?'pass':'return',{text:'缺少联合测试'})
    if(round<3)assert.equal(state.phase,'running')
    if(round===3||round===4){
      assert.equal(state.phase,'blocked')
      assert.equal(state.reworkOffer.target,'A')
      assert.equal(state.reworkOffer.role,'accept')
      assert.equal(state.reworkOffer.text,'缺少联合测试')
      const granted=await f.control('authorizeRework',{...grant(state),sessionId:state.ownerSessionId})
      assert.equal(granted.stages[0].attempts,round)
      assert.ok(granted.stages[0].tasks.every(t=>t.status==='invalidated'))
      assert.equal(granted.current.taskId,'A1')
    }
  }
  const done=await f.stage('architect','report')
  assert.equal(done.phase,'completed')
  assert.equal(done.stages[0].status,'passed')
  assert.equal(done.evidence.filter(p=>p.role==='review').length,10)
  assert.equal(done.evidence.filter(p=>p.role==='accept').length,1)
})

test('extra rework requires a fresh explicit decision, idle sessions and an unchanged plan and candidate',async t=>{
  const f=await exhaustReview(t,true)
  const blocked=await f.get(), args=grant(blocked), child=f.last().sessionId
  const allow=extra=>f.control('authorizeRework',{...args,...extra})
  await assert.rejects(f.control('resume'),/未核对/)
  await assert.rejects(f.control('recheck',{confirm:true,text:'仅重试'}))
  await assert.rejects(allow({sessionId:child}),/总角色/)
  for(const invalid of [{confirmRework:false,confirm:true},{text:'  '},{text:'x'.repeat(4001)},
    {returnId:'stale'},{snapshotId:'stale'},{target:'A'},{version:blocked.version-1}])
    await assert.rejects(allow(invalid))
  for(const id of [actor.sessionId,...blocked.sessions.map(s=>s.id)]){
    f.busy.add(id)
    await assert.rejects(allow(),/空闲/)
    f.busy.clear()
  }
  const prior=f.latest.get(child)
  f.latest.set(child,{requestId:'outside'})
  await assert.rejects(allow(),/输入/)
  f.latest.set(child,prior)
  f.write('plan.md','A1 A2 B1 changed')
  await assert.rejects(allow(),/原计划内容已变/)
  f.write('plan.md','A1 A2 B1\n')
  f.write('out','v2')
  await assert.rejects(allow(),/交付文件已变化/)
  assert.deepEqual(await f.get(),blocked)
  f.write('out','v1')
  await allow()
  f.write('out','v3')
  assert.match((await f.tick()).reason,/交付文件已变化/)
  assert.equal(f.sent.length,blocked.calls)
})

test('explicit extra rework does not bypass the lifetime dispatch cap',async t=>{
  const f=await exhaustReview(t)
  while(f.sent.length<42){
    const blocked=await f.get()
    await f.control('authorizeRework',grant(blocked))
    await f.dispatch('develop')
    f.write('out','rev '+f.sent.length)
    await f.settle(receipt('submit',{paths:['out']}))
    await f.stage('review','return')
  }
  const blocked=await f.get()
  assert.equal(blocked.calls,42)
  assert.equal(blocked.reworkOffer,undefined)
  await assert.rejects(f.control('authorizeRework',{confirmRework:true,text:'继续'}),/上限/)
  await f.tick()
  assert.equal(f.sent.length,42)
  assert.equal((await f.control('cancel')).phase,'cancelled')
})

test('legacy returns without snapshot metadata require a matching original native reply',async t=>{
  const f=await exhaustReview(t)
  const db=new DatabaseSync(join(f.root,'../journal/runs.sqlite'))
  try{
    const r=JSON.parse(db.prepare('SELECT data FROM runs WHERE id=?').get(f.runId).data)
    const review=r.sessions.find(s=>s.role==='review')
    review.transcript=review.transcript.map(({role,text,at,kind})=>({role,text,at,kind}))
    db.prepare('UPDATE runs SET data=? WHERE id=?').run(JSON.stringify(r),f.runId)
  }finally{db.close()}
  await f.restart()
  const run=await f.get()
  assert.equal(run.reworkOffer.reason,undefined)
  const original=f.answers.get(f.last().id)
  for(const changed of [{status:'unknown'},receipt('pass'),receipt('return',{text:'其他退回'})]){
    f.answers.set(f.last().id,changed)
    await assert.rejects(f.control('authorizeRework',grant(run)),/退回/)
    assert.deepEqual(await f.get(),run)
  }
  f.answers.set(f.last().id,original)
  const granted=await f.control('authorizeRework',grant(run))
  assert.equal(granted.current.role,'develop')
  assert.equal(granted.phase,'running')
})

test('the complete architect dispatch and answer survive restart, later tasks and stage acceptance',async t=>{
  const f=await fixture(t,{text:'A1 A2'})
  const dispatch={text:'约'.repeat(970)+'A2 保留兼容接口',reason:'依'.repeat(800)+'跨任务依据'}
  const answer={text:'裁'.repeat(7996)+'边界条件',reason:'据'.repeat(15996)+'判定依据'}
  const initial=await f.stage('architect','dispatch',dispatch)
  const notes=[['D-01','',dispatch.text,dispatch.reason]]
  await f.restart()
  await f.stage('design','question',{text:'如何兼容？',recommendation:'沿用'})
  assert.deepEqual(f.last().context.decisions,notes)
  await f.stage('architect','answer',answer)
  notes.push(['D-02','A1',answer.text,answer.reason])
  for(const id of ['A1','A2']){
    await f.stage('design','plan')
    assert.deepEqual(f.last().context.decisions,notes)
    f.write(id,id)
    await f.stage('develop','submit',{paths:[id]})
    assert.deepEqual(f.last().context.decisions,notes)
    await f.stage('review','pass')
    assert.deepEqual(f.last().context.decisions,notes)
  }
  assert.deepEqual((await f.dispatch('accept')).context.decisions,notes)
  assert.deepEqual((await f.get()).decisions[0],initial.decisions[0])
})

test('a handoff that cannot fit the required decisions blocks before sending a partial order',async t=>{
  const f=await fixture(t,{text:'A1 '+'文'.repeat(23000)})
  const decision={text:'结'.repeat(8000),reason:'依'.repeat(16000)}
  await f.stage('architect','dispatch',decision)
  for(let i=0;i<3;i++){
    await f.stage('design','question',{text:'如何兼容？',recommendation:'保留'})
    await f.stage('architect','answer',decision)
  }
  const count=f.sent.length
  const held=await f.tick()
  assert.equal(held.phase,'blocked')
  assert.match(held.reason,/交接资料过长/)
  assert.equal(f.sent.length,count)
  assert.equal(held.decisions.length,4)
  for(const d of held.decisions)assert.equal(d.reason,decision.reason)
})

test('a long native submission preserves all 83 files and the tail of its verification through acceptance',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await f.stage('design','plan')
  const dev=await f.dispatch('develop')
  for(const hint of ['text 8000','reason 16000','recommendation 4000','64000','100000','paths','deletedPaths','256','1024'])
    assert.ok(dev.prompt.includes(hint),hint)
  const paths=Array.from({length:83},(_,i)=>'check-'+i+'.txt')
  for(const name of paths)f.write(name,'fixture')
  const text='结'.repeat(1226), reason='证'.repeat(4135-'最后一项通过'.length)+'最后一项通过'
  const submitted=await f.settle(receipt('submit',{text,reason,paths}))
  assert.equal(submitted.phase,'running',submitted.reason)
  assert.equal(submitted.current.role,'review')
  assert.equal(submitted.evidence[0].manifest.length,83)
  assert.ok(submitted.evidence[0].summary.length<=1600)
  assert.match(submitted.evidence[0].summary,/摘要/)
  assert.ok(submitted.evidence[0].fullSummary.endsWith(reason))
  await f.restart()
  const review=await f.dispatch('review')
  assert.ok(review.context.implementation.endsWith(reason))
  assert.equal(review.context.files.length,83)
  await f.settle(receipt('pass',{reason}))
  const accept=await f.dispatch('accept')
  assert.ok(accept.context.stageResults[0].outcome.endsWith(reason))
  assert.ok(accept.context.stageResults[0].review.endsWith(reason))
  await f.settle(receipt('pass',{reason}))
  const done=await f.stage('architect','report')
  assert.equal(done.phase,'completed')
  assert.ok(done.evidence.every(p=>p.fullSummary.endsWith(reason)))
})

test('long multi-task evidence falls back to labeled summaries within the handoff budget',async t=>{
  const f=await fixture(t,{text:'A1 A2 B1',stages:[{id:'S',tasks:['A1','A2','B1']}]})
  const reason='依据'.repeat(7998)+'末项通过',text='完成'.repeat(4000)
  await f.stage('architect','dispatch')
  for(const id of ['A1','A2','B1']){
    await f.stage('design','plan')
    f.write(id,'file')
    await f.stage('develop','submit',{text,reason,paths:[id]})
    await f.stage('review','pass',{text,reason})
  }
  const accept=await f.dispatch('accept')
  assert.ok(accept.prompt.length<=100000)
  assert.equal(accept.context.stageResults.length,3)
  for(const d of accept.context.stageResults){
    assert.match(d.outcome,/末项通过.*摘要/)
    assert.match(d.review,/末项通过.*摘要/)
  }
  assert.ok((await f.get()).evidence.every(p=>p.fullSummary.endsWith(reason)))
})

test('a long reply error explains how to resubmit only the receipt and cannot advance the task',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await f.stage('design','plan')
  f.write('out','fixture')
  const stopped=await f.stage('develop','submit',{reason:'长'.repeat(16001),paths:['out']})
  assert.equal(stopped.phase,'blocked')
  assert.equal(stopped.evidence.length,0)
  assert.match(stopped.reason,/reason.*16001.*16000.*仅补交精简原回执/)
  const text='原文件已核对，仅补交精简原回执，不重复执行'
  await f.control('recheck',{confirm:true,text})
  const next=await f.stage('develop','submit',{reason:'实际验证结果',paths:['out']})
  assert.equal(f.last().context.userInstructions.at(-1),text)
  assert.equal(next.current.role,'review')
})

const requiredItem={id:'R1',text:'原始意见：补齐边界',reason:'原始依据：空输入触发错误',required:true}
const optionalItem={id:'R2',text:'改成全局缓存',reason:'建议跨请求共享',required:false}
const findings=(items=[requiredItem,optionalItem])=>({
  text:'未经筛选的结论',reason:'原始依据：'+'复现'.repeat(250)+'末尾信息',items
})
const adopt={id:'R1',decision:'adopt',reason:'符合验收条件',instruction:'处理空输入并验证'}
const dismiss={id:'R2',decision:'dismiss',reason:'缓存与隔离要求冲突'}
const ruling=(returnId,rulings=[adopt,dismiss])=>({
  text:'总师内部结论',reason:'总师裁决依据',returnId,rulings
})

async function submitTask(f,id='A1'){
  await f.stage('design','plan')
  f.write(id,'original')
  await f.stage('develop','submit',{paths:[id]})
  return f.last().sessionId
}

async function requestRuling(f,gate,items,stop=false){
  const state=await f.stage(gate,'return',findings(items))
  const source=f.last()
  const {stage,task}=source.context
  const group=state.stages.find(s=>s.id===stage)
  const target=task?group.tasks.find(t=>t.id===task):group
  assert.equal(state.phase,stop?'paused':'running',state.reason)
  assert.equal(target.status,'adjudicating')
  assert.equal(target.attempts??0,0)
  assert.equal(target.feedback,undefined)
  assert.deepEqual(state.current,{role:'architect',stageId:'',taskId:''})
  assert.equal(state.adjudication.returnId,source.id)
  assert.equal(state.adjudication.role,gate)
  assert.equal(state.adjudication.stageId,stage)
  assert.equal(state.adjudication.taskId,task)
  assert.deepEqual(state.adjudication.items,items)
  await f.restart()
  if(stop){
    assert.equal((await f.tick()).phase,'paused')
    assert.equal(f.last(),source)
    await f.control('resume')
  }
  const turn=await f.dispatch('architect')
  assert.equal(turn.sessionId,f.run.ownerSessionId)
  assert.equal(turn.context.operation,'adjudicate')
  assert.equal(turn.context.adjudication.returnId,source.id)
  assert.deepEqual(turn.context.adjudication.items,items)
  return source.id
}

test('architect filters each return, pauses at the correct boundary and keeps repair questions in their original sessions',async t=>{
  const f=await fixture(t,{text:'A1 A2',stopAfter:'A1'})
  assert.equal(f.run.reworkPolicy,'architect-once')
  await f.stage('architect','dispatch')
  const first=await submitTask(f)
  for(const gate of ['review','accept']){
    const stage=gate==='accept'
    let developer=first
    if(stage){
      developer=await submitTask(f,'A2')
      await f.stage('review','pass')
      await f.control('stopAfter',{target:'A'})
    }
    const source=await requestRuling(f,gate,[requiredItem,optionalItem],stage)
    const judge=f.last()
    const decision=ruling(source)
    await f.restart()
    const ready=await f.settle(receipt('adjudicate',decision))
    assert.equal(ready.phase,'running',ready.reason)
    assert.equal(ready.current.role,'develop')
    assert.equal(ready.repair.rulingId,judge.id)
    assert.equal(ready.repair.returnId,source)
    const target=stage?ready.stages[0]:ready.stages[0].tasks[0]
    assert.equal(target.attempts,1)
    assert.equal(target.ruling.actionId,judge.id)
    assert.equal(target.ruling.returnId,source)
    assert.deepEqual(target.ruling.rulings,decision.rulings)
    await f.restart()
    await f.stage('develop','question',{text:'是否保留零值？',recommendation:'保留零值'})
    assert.equal(f.last().sessionId,developer)
    await f.stage('architect','answer',{text:'保留零值'})
    assert.equal(f.last().sessionId,f.run.ownerSessionId)
    assert.equal(f.last().context.operation,'answer')
    const repair=await f.dispatch('develop')
    assert.equal(repair.sessionId,developer)
    assert.equal(repair.context.answer.decision.text,'保留零值')
    assert.equal(repair.context.repair.rulingId,judge.id)
    if(stage)assert.deepEqual(repair.context.stageResults.map(t=>t.id),['A1','A2'])
    for(const turn of f.sent.filter(a=>a.role==='develop'&&a.context.repair?.role===gate)){
      assert.match(stage?turn.context.stageFeedback:turn.context.feedback,/处理空输入并验证/)
      assert.equal(turn.context.returnHistory,undefined)
      assert.equal(turn.context.latestReturnBasis,undefined)
    }
    f.write('A1',stage?'integrated':'fixed')
    const result=await f.settle(receipt('submit',{paths:['A1']}))
    const item=stage?result.stages[0]:result.stages[0].tasks[0]
    assert.equal(item.status,'repaired',result.reason)
    assert.equal(item.attempts,1)
    assert.equal(item.repair.rulingId,judge.id)
    assert.equal(item.repair.submissionId,repair.id)
    assert.equal(item[gate],undefined)
    if(!stage){
      assert.equal(result.phase,'paused')
      assert.equal(result.current.taskId,'A2')
      await f.control('resume')
    }
  }
  for(const turn of f.sent.filter(a=>['design','develop'].includes(a.role)))
    assert.doesNotMatch(turn.prompt,/未经筛选|原始意见|原始依据|末尾信息|缓存|跨请求共享|总师内部结论|总师裁决依据/)
  const done=await f.stage('architect','report')
  assert.equal(done.phase,'completed')
  assert.deepEqual(done.stages[0].tasks.map(t=>t.status),['repaired','passed'])
  assert.deepEqual(f.last().context.independentPasses,{review:['A2'],accept:[]})
  assert.deepEqual(f.last().context.repairedWithoutRecheck,['A1','A'])
  assert.equal(f.last().context.stageRepairs[0][0],'A')
  assert.equal(f.sent.filter(a=>a.role==='review').length,2)
  assert.equal(f.sent.filter(a=>a.role==='accept').length,1)
  assert.equal(f.sent.filter(a=>a.context.operation==='adjudicate').length,2)
  assert.ok(f.db().outbox.every(a=>a.phase==='settled'))
})

test('overruled task and stage advance without spending repairs or claiming independent passes',async t=>{
  const f=await fixture(t,{stopAfter:'A1'})
  await f.stage('architect','dispatch')
  await submitTask(f)
  for(const gate of ['review','accept']){
    const source=await requestRuling(f,gate,[optionalItem])
    const actionId=f.last().id
    const state=await f.settle(receipt('adjudicate',ruling(source,[dismiss])))
    const target=gate==='review'?state.stages[0].tasks[0]:state.stages[0]
    assert.equal(target.status,'overruled',state.reason)
    assert.equal(target.ruling.actionId,actionId)
    assert.equal(target.ruling.returnId,source)
    assert.equal(target.attempts??0,0)
    assert.equal(target[gate],undefined)
    assert.equal(target.repair,undefined)
    if(gate==='review'){
      assert.equal(state.phase,'paused')
      assert.equal(state.current.role,'accept')
      await f.control('resume')
    }
  }
  await f.restart()
  const done=await f.stage('architect','report')
  assert.equal(done.phase,'completed')
  assert.deepEqual(f.last().context.overruled,['A1','A'])
  assert.deepEqual(f.last().context.independentPasses,{review:[],accept:[]})
  assert.deepEqual(done.evidence.map(p=>p.role),['develop'])
  assert.equal(f.sent.filter(a=>a.role==='develop').length,1)
})

test('one recovered architect receipt adopts all required items in a single repair',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await submitTask(f)
  const source=await requestRuling(f,'review',[requiredItem,{...optionalItem,required:true}])
  const judge=f.last()
  const decision=ruling(source,[adopt,{...adopt,id:'R2',instruction:'增加并发用例'}])
  const held=await f.settle({status:'interference'})
  assert.equal(held.phase,'blocked')
  await f.restart()
  f.answers.set(judge.id,receipt('adjudicate',decision))
  await f.control('recheck',{confirm:true,text:'核对总师原始回执'})
  const state=await f.tick()
  assert.equal(state.repair.rulingId,judge.id)
  assert.equal(f.sent.filter(a=>a.context.operation==='adjudicate').length,1)
  const repair=await f.dispatch('develop')
  for(const {instruction} of decision.rulings)assert.ok(repair.context.feedback.includes(instruction))
  f.write('A1','fixed')
  await f.settle(receipt('submit',{paths:['A1']}))
  await f.stage('accept','pass')
  const done=await f.stage('architect','report')
  assert.equal(done.phase,'completed')
  assert.equal(done.stages[0].tasks[0].attempts,1)
  assert.equal(f.sent.filter(a=>a.role==='develop').length,2)
  assert.deepEqual(f.last().context.independentPasses,{review:[],accept:['A']})
})

test('architect cannot omit, duplicate, invent or waive required findings, or answer the wrong return',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await submitTask(f)
  const source=await requestRuling(f,'review',[requiredItem,optionalItem])
  const decision=ruling(source)
  for(const fields of [
    {kind:'answer'},{kind:'dispatch'},{returnId:'other'},{rulings:[adopt]},
    {rulings:[adopt,adopt]},{rulings:[adopt,dismiss,{...dismiss,id:'R3'}]},
    {rulings:[{...dismiss,id:'R1'},dismiss]},{rulings:[{...adopt,instruction:' '},dismiss]},
    {rulings:[adopt,{...dismiss,reason:''}]}
  ]){
    const held=await f.settle(receipt('adjudicate',{...decision,...fields}))
    assert.equal(held.phase,'blocked',JSON.stringify(fields))
    assert.equal(held.adjudication.returnId,source)
    assert.equal(held.stages[0].tasks[0].attempts,0)
    assert.equal(held.stages[0].tasks[0].ruling,undefined)
    assert.equal(held.reworkOffer,undefined)
    await f.control('recheck',{confirm:true,text:'请更正本次裁决回执'})
    assert.equal((await f.dispatch('architect')).context.adjudication.returnId,source)
  }
  const valid=await f.settle(receipt('adjudicate',decision))
  assert.equal(valid.stages[0].tasks[0].attempts,1)
  assert.equal(valid.current.role,'develop')
  assert.equal(f.sent.filter(a=>a.role==='develop').length,1)
})

test('architect returns need identifiable findings with explicit requirements',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  await submitTask(f)
  for(const items of [undefined,[],[requiredItem,requiredItem],[{...requiredItem,required:undefined}],
    [{...requiredItem,required:'false'}],[{...requiredItem,reason:' '}]]){
    const held=await f.stage('review','return',{...findings(),items})
    assert.equal(held.phase,'blocked',JSON.stringify(items))
    assert.equal(held.current.role,'review')
    assert.equal(held.stages[0].tasks[0].attempts,0)
    await f.control('recheck',{confirm:true,text:'请补交原评审的结构化意见'})
  }
  assert.equal(f.sent.filter(a=>a.role==='architect').length,1)
  assert.equal(f.sent.filter(a=>a.role==='develop').length,1)
})

for(const gate of ['review','accept'])test('architect '+gate+' binds the candidate through adjudication and repair',async t=>{
  for(const at of ['return','before-ruling','during-ruling','before-repair','unchanged']){
    const f=await fixture(t)
    await f.stage('architect','dispatch')
    await submitTask(f)
    if(gate==='accept')await f.stage('review','pass')
    const source=await f.dispatch(gate)
    if(at==='return')f.write('A1','external')
    let state=await f.settle(receipt('return',findings()))
    if(at==='before-ruling'){
      f.write('A1','external')
      state=await f.tick()
    }else if(at!=='return'){
      await f.dispatch('architect')
      if(at==='during-ruling')f.write('A1','external')
      state=await f.settle(receipt('adjudicate',ruling(source.id)))
      if(at==='before-repair'){
        f.write('A1','external')
        state=await f.tick()
      }else if(at==='unchanged'){
        state=await f.stage('develop','submit',{paths:['A1']})
      }
    }
    assert.equal(state.phase,'blocked',at)
    assert.match(state.reason,at==='unchanged'?/修复/:/交付文件已变化/)
    assert.equal(f.sent.filter(a=>a.role==='develop').length,at==='unchanged'?2:1)
    assert.equal(state.reworkOffer,undefined)
    await f.restart()
    assert.equal((await f.tick()).phase,'blocked')
  }
})

test('dispatcher repairs each return once and preserves distinct evidence, stops and the final report',async t=>{
  const f=await fixture(t,{mode:'dispatcher',text:'A1 A2 B1',stopAfter:'A1'})
  await f.stage('dispatcher','dispatch')
  await f.stage('design','plan')
  f.write('one','broken')
  await f.stage('develop','submit',{paths:['one']})
  const first=f.last()
  await f.stage('review','return',{text:'fix one'})
  const review=f.last()
  await f.restart()
  await f.stage('develop','question',{recommendation:'fix only the failing case'})
  const fix=await f.dispatch('develop')
  assert.equal(fix.sessionId,first.sessionId)
  assert.equal(fix.context.repair.role,'review')
  f.write('one','repaired')
  const paused=await f.settle(receipt('submit',{paths:['one']}))
  assert.equal(paused.phase,'paused')
  assert.equal(paused.current.taskId,'A2')
  const item=paused.stages[0].tasks[0]
  assert.equal(item.attempts,1)
  assert.equal(item.status,'repaired')
  assert.equal(item.review,undefined)
  assert.equal(item.repair.returnId,review.id)
  assert.equal(item.repair.submissionId,fix.id)
  assert.equal(paused.evidence.at(-1).repairRole,'review')
  await f.control('resume')
  await f.stage('design','plan')
  f.write('two','v1')
  await f.stage('develop','submit',{paths:['two']})
  const lastDeveloper=f.last()
  await f.stage('review','pass')
  await f.control('stopAfter',{target:'A'})
  const stop=await f.stage('accept','return',{text:'fix one across stage A'})
  const accept=f.last()
  assert.equal(accept.context.stageResults[0].status,'repaired')
  assert.equal(accept.context.stageResults[0].review,undefined)
  assert.equal(stop.phase,'paused')
  await f.restart()
  await f.control('resume')
  const patch=await f.dispatch('develop')
  assert.equal(patch.context.repair.role,'accept')
  assert.equal(patch.context.stageResults.length,2)
  assert.equal(patch.context.stageFeedback,'fix one across stage A')
  assert.equal(patch.sessionId,lastDeveloper.sessionId)
  f.write('one','integrated')
  const next=await f.settle(receipt('submit',{paths:['one']}))
  assert.equal(next.current.taskId,'B1')
  const stage=next.stages[0]
  assert.equal(stage.status,'repaired')
  assert.equal(stage.attempts,1)
  assert.equal(stage.accept,undefined)
  assert.equal(next.events.at(-1).type,'repaired')
  assert.equal(stage.repair.returnId,accept.id)
  assert.equal(stage.repair.submissionId,patch.id)
  assert.equal(next.evidence.at(-1).repairRole,'accept')
  assert.deepEqual(stage.tasks.map(i=>i.status),['repaired','passed'])
  await f.stage('design','plan')
  f.write('three','v1')
  await f.stage('develop','submit',{paths:['three']})
  await f.stage('review','pass')
  await f.stage('accept','return',{text:'fix final'})
  await f.dispatch('develop')
  f.write('three','fixed final')
  await f.settle(receipt('submit',{paths:['three']}))
  await f.restart()
  const final=await f.stage('dispatcher','report')
  assert.equal(final.phase,'completed')
  assert.match(f.last().context.report,/未复验/)
  assert.deepEqual(f.last().context.independentPasses,{review:['A2','B1'],accept:[]})
  assert.deepEqual(f.last().context.repairedWithoutRecheck,['A1','A','B'])
  assert.deepEqual(f.last().context.stageRepairs.map(([id])=>id),['A','B'])
  assert.match(f.last().context.stageRepairs[1][1],/submit 结论/)
  assert.doesNotMatch(f.last().prompt,/fix one across stage A|fix final/)
  assert.equal(f.last().context.returnHistory,undefined)
  assert.deepEqual(final.stages.map(s=>s.status),['repaired','repaired'])
  for(const [role,n] of Object.entries({design:3,review:3,accept:2,dispatcher:2}))
    assert.equal(f.sent.filter(a=>a.role===role).length,n)
  assert.ok(f.db().outbox.every(x=>x.phase==='settled'))
})

for(const gate of ['review','accept'])test('dispatcher cannot advance a '+gate+' repair with unchanged files',async t=>{
  const f=await fixture(t,{mode:'dispatcher'})
  await f.stage('dispatcher','dispatch')
  await f.stage('design','plan')
  f.write('one','v1')
  await f.stage('develop','submit',{paths:['one']})
  if(gate==='accept')await f.stage('review','pass')
  await f.stage(gate,'return')
  const blocked=await f.stage('develop','submit',{paths:['one']})
  assert.equal(blocked.phase,'blocked')
  assert.match(blocked.reason,/修复/)
  assert.equal(blocked.repair.role,gate)
  assert.equal(blocked.evidence.at(-1).repairRole,undefined)
  await f.restart()
  await f.tick()
  assert.equal(f.db().outbox.length,gate==='accept'?6:5)
})

test('a reviewer cannot modify a submission and then return it to dispatcher development',async t=>{
  const f=await fixture(t,{mode:'dispatcher'})
  await f.stage('dispatcher','dispatch')
  await f.stage('design','plan')
  f.write('one','v1')
  await f.stage('develop','submit',{paths:['one']})
  await f.dispatch('review')
  f.write('one','other')
  const r=await f.settle(receipt('return'))
  assert.equal(r.phase,'blocked')
  assert.equal(r.repair,undefined)
  assert.equal(r.stages[0].tasks[0].attempts,0)
})

test('a change during a stage stop is not credited to the integration repair',async t=>{
  const f=await fixture(t,{mode:'dispatcher',stopAfter:'A'})
  await f.stage('dispatcher','dispatch')
  await f.stage('design','plan')
  f.write('one','v1')
  await f.stage('develop','submit',{paths:['one']})
  await f.stage('review','pass')
  assert.equal((await f.stage('accept','return')).phase,'paused')
  f.write('one','unrelated')
  await f.restart()
  await f.control('resume')
  const blocked=await f.tick()
  assert.equal(blocked.phase,'blocked')
  assert.match(blocked.reason,/交付文件已变化/)
  assert.equal(f.sent.length,5)
})

test('developer escalates midway without submitting, restarting its work or spending a repair',async t=>{
  const f=await fixture(t,{text:'A1 B1'})
  await f.stage('architect','dispatch')
  await f.stage('design','plan',{text:'保持接口兼容'})
  const dev=await f.dispatch('develop')
  f.write('draft','partial')
  const ask=await f.settle(receipt('question',{text:'B1 使用旧字段吗？',reason:'找到两个旧调用方',recommendation:'保留兼容层'}))
  assert.equal(ask.evidence.length,0)
  assert.equal(ask.stages[0].tasks[0].attempts,0)
  await f.restart()
  const judge=await f.dispatch('architect')
  assert.equal(judge.sessionId,f.run.ownerSessionId)
  assert.equal(judge.context.design.text,'保持接口兼容')
  assert.equal(judge.context.question.from.role,'develop')
  assert.equal(judge.context.question.reason,'找到两个旧调用方')
  await f.settle(receipt('answer',{text:'保留旧字段并加回归测试'}))
  const resume=await f.dispatch('develop')
  assert.equal(resume.sessionId,dev.sessionId)
  assert.equal(resume.context.answer.decision.text,'保留旧字段并加回归测试')
  f.write('draft','final')
  await f.settle(receipt('submit',{paths:['draft']}))
  const review=await f.dispatch('review')
  await f.settle(receipt('question',{text:'兼容要求是什么？',recommendation:'保留'}))
  await f.stage('architect','answer',{text:'仅供评审核对兼容要求'})
  assert.equal((await f.dispatch('review')).sessionId,review.sessionId)
  await f.settle(receipt('pass',{text:'评审保密标记'}))
  const accept=await f.dispatch('accept')
  await f.settle(receipt('question',{text:'本阶段需实测吗？',recommendation:'复测'}))
  await f.stage('architect','answer',{text:'仅供验收复测'})
  assert.deepEqual(f.last().context.stageResults[0].paths,['draft'])
  assert.equal((await f.dispatch('accept')).sessionId,accept.sessionId)
  const next=await f.settle(receipt('pass'))
  assert.equal(next.stages[0].tasks[0].attempts,0)
  await f.stage('design','plan')
  assert.doesNotMatch(f.last().prompt,/仅供评审|仅供验收|评审保密标记/)
  assert.doesNotMatch((await f.dispatch('develop')).prompt,/仅供评审|仅供验收|评审保密标记/)
})

test('the same developer receives only the current repair order at a subsequent stage return',async t=>{
  const f=await fixture(t)
  await f.stage('architect','dispatch')
  const dev=await submitTask(f)
  for(const gate of ['review','accept']){
    const source=await requestRuling(f,gate,[requiredItem])
    const instruction=gate==='review'?'先补任务内用例':'只修兼容性'
    await f.settle(receipt('adjudicate',ruling(source,[{...adopt,instruction}])))
    const fix=await f.dispatch('develop')
    assert.equal(fix.sessionId,dev)
    assert.ok(fix.prompt.includes(instruction))
    if(gate==='accept')assert.doesNotMatch(fix.prompt,/先补任务内用例/)
    f.write('A1',gate)
    await f.settle(receipt('submit',{paths:['A1']}))
  }
  const run=await f.stage('architect','report')
  assert.equal(run.phase,'completed')
  assert.equal(run.stages[0].tasks[0].attempts,1)
  assert.equal(run.stages[0].attempts,1)
})

test('an oversized return is held with its sender instead of truncating findings for the architect',async t=>{
  const f=await fixture(t,{text:'A1 '+'文'.repeat(23990)})
  await f.stage('architect','dispatch')
  await f.stage('design','plan',{text:'计'.repeat(7999)})
  f.write('out','sample')
  await f.stage('develop','submit',{text:'实'.repeat(1500),paths:['out']})
  await f.stage('review','question',{text:'需覆盖什么？',recommendation:'正常场景'})
  await f.stage('architect','answer',{text:'场'.repeat(600),reason:'审'.repeat(400)})
  const item={...optionalItem,reason:'长'.repeat(62300)}
  const blocked=await f.stage('review','return',findings([item]))
  assert.equal(blocked.phase,'blocked')
  assert.match(blocked.reason,/精简回执/)
  assert.equal(blocked.current.role,'review')
  assert.equal(blocked.stages[0].tasks[0].attempts,0)
  assert.equal(blocked.adjudication,undefined)
})

test('a separate final review block reaches the architect in full on the original dispatch',async t=>{
  const f=await fixture(t,{text:'A1'})
  await f.stage('architect','dispatch')
  await submitTask(f)
  const review=await f.dispatch('review')
  const items=Array.from({length:13},(_,i)=>({...requiredItem,id:'I'+i,reason:'核验'.repeat(154)+i,required:i<8}))
  const progress='已复核，正在整理。'
  const json=JSON.stringify({kind:'return',...findings(items)})
  await f.restart()
  const state=await f.settle({status:'completed',text:progress+json,finalTextOffset:progress.length})
  assert.equal(state.phase,'running',state.reason)
  assert.equal(state.adjudication.returnId,review.id)
  assert.equal(state.stages[0].tasks[0].attempts??0,0)
  const chief=await f.dispatch('architect')
  assert.deepEqual(chief.context.adjudication.items,items)
  assert.doesNotMatch(chief.prompt,/正在整理/)
  assert.equal(f.sent.filter(a=>a.role==='review').length,1)
})
