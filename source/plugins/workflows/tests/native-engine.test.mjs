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
  f.write('out','v2')
  await f.stage('develop','submit',{paths:['out']})
  assert.equal(f.last().context.feedback,'补充边界')
  await f.stage('review','pass')
  await f.stage('accept','pass')
  const result=await f.stage('dispatcher','report')
  assert.equal(result.phase,'completed')
  assert.equal(result.stages[0].tasks[0].revision,2)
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
  f.driver.inspect=async()=>({status:'unknown'})
  t.mock.timers.tick(10001)
  assert.equal((await f.tick()).phase,'blocked')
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

test('returned evidence survives a restart, a revised candidate and a second task without leaking across scopes',async t=>{
  const f=await fixture(t,{text:'A1 A2 B1'})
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
  await f.stage('review','return',{text:'x'.repeat(7900),reason:'y'.repeat(3900)})
  f.write('out','v2')
  await f.stage('develop','submit',{paths:['out']})
  const prior=f.last().context.returnHistory
  assert.equal(prior.items[0].truncated,true)
  assert.ok(JSON.stringify(prior).length<8192)
  await f.stage('review','pass')
  await f.stage('accept','pass')
  await f.stage('dispatcher','report')
  assert.equal(f.last().context.returnHistory,undefined)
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
