import test from 'node:test'
import assert from 'node:assert/strict'
import {realpathSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {teamEngine} from '../src/team-engine.mjs'

const selection={provider:'agy',model:'gemini-4-hydrogen',effort:'low'}
const message=(id,text)=>[{source:{kind:'user',rpcId:id},content:[{type:'text',text}]}]
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'engine-')))
  const sessions=new Map([['main',{selection}],['other',{selection}]])
  const sends=[],cancelled=[]
  let engine
  const driver={
    attach:async()=>{},
    selection:async({sessionId})=>sessions.get(sessionId).selection,
    currentSelection:(_,session)=>sessions.get(session).selection,
    authority:s=>({write:driver.revoked!==s}),
    preflight:async binding=>({ok:true,...binding}),prepare(){},nameOwner:async()=>{},
    idle:async session=>!sessions.get(session).busy,
    latest:async session=>({requestId:sessions.get(session).last}),
    async create({binding,title}){
      const sessionId='s'+sessions.size
      sessions.set(sessionId,{selection:binding,title})
      return {sessionId}
    },
    planMatches(session,active,hash){
      const s=sessions.get(session)
      return !driver.badPlan&&s.plan===active&&(!hash||s.thread===hash)
    },
    async send(item){
      const s=sessions.get(item.sessionId)
      if(item.plan!==undefined){
        if(item.nativeHash&&item.nativeHash!==s.thread)throw Error('thread mismatch')
        s.plan=item.plan
      }
      item.authorize()
      if(driver.lost==='before')throw Error('link closed')
      s.thread??='native-'+item.sessionId
      s.last=item.requestId
      s.busy=true
      s.status='running'
      sends.push(item)
      engine.observe(item.sessionId,message(item.requestId,item.prompt))
      if(driver.lost==='after')throw Error('lost acknowledgement')
    },
    async inspect(session,request){
      const s=sessions.get(session)
      return s.last===request?{status:s.status,text:'test result',nativeHash:s.thread}:{status:'unknown'}
    },
    async cancel(session,request){cancelled.push([session,request]);finish(session,'cancelled')}
  }
  const opts={root,workspaceId:'w',hostId:'host',directory:join(root,'journal'),auto:false,driver,
    workspace:()=>({id:'w',path:root,sessionIds:[...sessions.keys()]})}
  engine=teamEngine(opts)
  const rpc=(action,p={},session='main')=>engine.rpc('workflows/'+action,{workspaceId:'w',sessionId:session,...p})
  const run=async(session='main')=>(await rpc('team',{},session)).run
  const step=()=>engine.step()
  const start=(text='总师模式，调查材料',session='main',attachments)=>rpc('activate',{requestId:'one',text,attachments},session)
  const scope=sessionId=>engine.scope({sessionId})
  const call=(action,data={},s='main')=>scope(s).invoke({action,data})
  const control=async(command,extra={})=>{const r=await run();return rpc('control',{version:r.version,runId:r.id,command,...extra})}
  function finish(session='main',status='completed'){Object.assign(sessions.get(session),{busy:false,status})}
  async function direct(session,id,prompt){
    engine.observe(session,message(id,prompt))
    Object.assign(sessions.get(session),{busy:true,status:'running',last:id})
  }
  t.after(async()=>{await engine.close();rmSync(root,{recursive:true,force:true})})
  return {sessions,sends,cancelled,driver,run,step,rpc,start,call,scope,finish,direct,control,
    recover:async()=>{await engine.close();engine=teamEngine(opts);engine.recover()},health:()=>engine.health()}
}
const launch=(h,worker='investigator')=>{
  h.call('create_run',{workflow:'investigation',tasks:[{id:'目标'}]})
  return h.call('dispatch',{task:'目标',worker,goal:'核对文件'}).dispatch
}

test('native activation is idempotent and retains attachments, same-thread plain continuation resets overrides',async t=>{
  const h=fixture(t)
  const attachments=[{type:'file',receiptId:'file'}]
  const prompt='/workflow 总师模式，评审和验证都是 gpt 6.3 astra ultra'
  const a=await h.start(prompt,'main',attachments)
  assert.equal((await h.start(prompt,'main',attachments)).id,a.id)
  await assert.rejects(h.start('second'))
  await h.step()
  assert.equal(h.sends.length,1)
  assert.deepEqual(h.sends[0].attachments,attachments)
  assert.equal(h.scope('main').readOnly,false)
  assert.equal(h.call('inspect').roles.review.model,'GPT-6.3 Astra')
  const first=h.scope('main')
  h.finish()
  await h.step()
  assert.equal((await h.run()).phase,'completed')
  await h.recover()
  await h.direct('main','second','继续，评审保持默认')
  assert.equal(h.call('inspect').roles.review.model,'GPT-6.2 Sol')
  assert.equal((await h.run()).round,2)
  assert.throws(()=>first.invoke({action:'inspect',data:{}}))
  assert.equal(h.sends.length,1)
  h.finish()
  await h.step()
  const r=await h.run()
  await h.rpc('exit',{runId:r.id,version:r.version})
  assert.equal(h.scope('main'),undefined)
  assert.equal(h.health().active,0)
})

test('caller and worker resume exactly once, read-only dispatcher delegates write and remains read-only',async t=>{
  const h=fixture(t)
  await h.start('调度模式，调查后交付')
  await h.step()
  assert.equal(h.scope('main').readOnly,true)
  launch(h,'developer')
  await h.step()
  assert.equal(h.sends.length,1)
  h.finish()
  await h.step()
  const s=h.sends[1].sessionId
  assert.equal(h.scope(s).readOnly,false)
  assert.match(h.sessions.get(s).title,/目标 · 设计开发/u)
  const question=h.call('ask',{text:'需要哪些材料？'},s).question
  h.finish(s)
  await h.step()
  await h.recover()
  await h.step()
  assert.equal(h.sends.length,3)
  h.call('reply',{question,text:'只取样本'})
  h.finish()
  await h.step()
  assert.equal(h.sends[3].sessionId,s)
  h.call('complete',{summary:'处理完毕'},s)
  h.finish(s)
  await h.step()
  h.call('update_task',{task:'目标',status:'completed'})
  h.call('finish',{summary:'done'})
  h.finish()
  await h.step()
  assert.equal((await h.run()).phase,'completed')
  assert.equal(h.health().unsettled,0)
})

test('cold restart restores the original owner and worker before permissions and delivers each wake once',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  launch(h,'developer')
  h.finish()
  await h.step()
  const s=h.sends[1].sessionId
  const {question}=h.call('ask',{text:'需要哪些材料？'},s)
  h.finish(s)
  const cold=new Set(['main',s])
  h.driver.attach=async({workspaceId,sessionId,binding})=>{
    assert.equal(workspaceId,'w')
    assert.deepEqual(binding,h.sessions.get(sessionId).selection)
    cold.delete(sessionId)
  }
  h.driver.authority=id=>{assert.ok(!cold.has(id));return {write:true}}
  h.driver.prepare=id=>assert.ok(!cold.has(id))
  await h.recover()
  await h.step()
  assert.ok(!cold.has('main'))
  h.call('reply',{question,text:'只取样本'})
  h.finish()
  cold.add('main')
  await h.recover()
  await h.step()
  await h.step()
  assert.equal(cold.size,0)
  assert.deepEqual(h.sends.map(x=>x.sessionId),['main',s,'main',s])
  assert.equal(h.sessions.size,3)
})

for(const race of ['pause','busy'])test('cold restart checks '+race+' after loading and before changing permissions',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  launch(h,'developer')
  h.finish()
  const prepared=[]
  let target
  h.driver.prepare=id=>prepared.push(id)
  h.driver.attach=async({sessionId})=>{
    if(sessionId==='main'||target)return
    target=sessionId
    if(race==='pause')await h.control('pause')
    else h.sessions.get(target).busy=true
  }
  await h.recover()
  await h.step()
  assert.ok(target)
  assert.deepEqual(prepared,[])
  assert.equal(h.sends.length,1)
  assert.equal((await h.run()).phase,race==='pause'?'paused':'running')
  if(race==='pause')await h.control('resume')
  else h.sessions.get(target).busy=false
  await h.step()
  assert.deepEqual(prepared,[target])
  assert.equal(h.sends[1].sessionId,target)
})

test('blocked preflight and pre-authorization retain the same request and never replay a wake',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  launch(h)
  h.finish()
  const {preflight,send}=h.driver
  h.driver.preflight=async()=>({ok:false,code:'LIVE_CATALOG_TIMEOUT'})
  await h.step()
  const pending=await h.run()
  assert.equal(pending.reason,'LIVE_CATALOG_TIMEOUT')
  assert.equal(h.sessions.size,2)
  h.driver.preflight=preflight
  await h.control('resume')
  await h.step()
  assert.equal(h.sends[1].requestId,pending.outbox[0].id)
  const worker=h.sends[1].sessionId
  h.call('complete',{summary:'待取回的结论'},worker)
  h.finish(worker)
  h.driver.send=async()=>{throw Error('LIVE_CATALOG_TIMEOUT')}
  await h.recover()
  await h.step()
  const failed=await h.run()
  assert.equal(failed.outbox[0].phase,'queued')
  assert.equal(failed.outbox[0].kind,'wake')
  assert.equal(failed.phase,'blocked')
  h.driver.send=send
  await h.recover()
  await h.control('resume')
  await h.step()
  await h.step()
  assert.equal(h.sends.length,3)
  assert.equal(h.sends[2].requestId,failed.outbox[0].id)
  assert.match(h.sends[2].prompt,/待取回的结论/u)
})

test('a pause prevents opening, and a rejected selection resumes in its first empty window',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  launch(h)
  h.finish()
  const {create}=h.driver
  h.driver.create=async p=>{await h.control('pause');p.opening();return create(p)}
  await h.recover()
  await h.step()
  assert.equal((await h.run()).phase,'paused')
  assert.equal(h.sessions.size,2)
  h.driver.create=async p=>{
    p.opening()
    const {sessionId}=await create(p)
    p.retainDraft({sessionId,cursor:1})
    throw Error('LIVE_CATALOG_TIMEOUT')
  }
  await h.recover()
  await h.control('resume')
  await h.step()
  assert.equal(h.sessions.size,3)
  assert.equal((await h.run()).phase,'blocked')
  h.driver.create=async p=>{p.opening();return p.draft}
  await h.recover()
  await h.control('resume')
  await h.step()
  assert.equal(h.sends.length,2)
  assert.equal(h.sends[1].sessionId,'s2')
  assert.equal(h.sessions.size,3)
})

test('lost acknowledgement, restart, pause and resume preserve the original request',async t=>{
  const h=fixture(t)
  h.driver.lost='after'
  await h.start()
  await h.step()
  launch(h)
  await h.recover()
  await h.control('pause')
  h.finish()
  await h.step()
  assert.equal(h.sends.length,1)
  await h.control('resume')
  await h.step()
  assert.equal(h.sends.length,2)
  const s=h.sends[1].sessionId
  const old=h.scope(s)
  await h.control('stop')
  assert.throws(()=>old.invoke({action:'complete',data:{summary:'too late'}}))
  await h.step()
  await h.step()
  assert.deepEqual(h.cancelled,[[s,h.sends[1].requestId]])
  assert.equal((await h.run()).phase,'cancelled')
  assert.equal(h.health().active,0)
})
test('concurrent independent checks merge notifications and a manual follow-up cannot change a closed result',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  h.call('create_run',{workflow:'independent-review',tasks:[{id:'对照'}]})
  const assign=goal=>h.call('dispatch',{task:'对照',worker:'reviewer',goal})
  assign('第一位')
  assign('第二位')
  h.finish()
  await h.step()
  assert.equal(h.sends.length,3)
  for(const {sessionId:s} of h.sends.slice(1)){
    assert.equal(h.scope(s).readOnly,true)
    h.call('complete',{summary:'pass',verdict:'pass'},s)
    h.finish(s)
  }
  await h.step()
  assert.equal(h.sends.length,4)
  assert.equal(h.call('inspect').messages.length,2)
  const session=h.sends[1].sessionId
  await h.direct(session,'ask','说一下原因')
  assert.equal(h.scope(session).readOnly,true)
  assert.throws(()=>h.call('complete',{summary:'changed'},session))
  assert.ok((await h.run()).events.find(e=>e.type==='user_input'))
})
test('write slot is unique within a workspace and consent is checked before dispatch',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  launch(h,'developer')
  await h.start('请解释','other')
  await h.step()
  assert.equal(h.scope('other').readOnly,true)
  h.finish()
  await h.step()
  assert.equal(h.sends.length,2)
  h.finish('other')
  await h.step()
  await h.step()
  assert.equal(h.sends.length,3)
  h.driver.authority=()=>({write:false})
  assert.throws(()=>h.call('complete',{summary:'forbidden'},h.sends.at(-1).sessionId),/授权/u)
})
test('failure without a tool receipt recovers the original window exactly once',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const dispatch=launch(h,'developer')
  h.finish()
  await h.step()
  const s=h.sends[1].sessionId
  h.finish(s)
  await h.step()
  assert.equal((await h.run()).dispatches[0].phase,'failed')
  h.call('recover_worker',{dispatch})
  h.finish()
  await h.step()
  assert.equal(h.sends.at(-1).sessionId,s)
  h.finish(s)
  await h.step()
  assert.throws(()=>h.call('recover_worker',{dispatch}),/恢复一次/u)
})
test('one recovery delivers the coordinator note and any queued clarification before resuming the original worker',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const dispatch=launch(h,'developer')
  h.finish()
  await h.step()
  const s=h.sends[1].sessionId
  h.finish(s,'cancelled')
  await h.step()
  assert.throws(()=>h.call('recover_worker',{dispatch,text:'  '}))
  const params={dispatch,text:'核对已批准的范围',key:'recover'}
  const resumed=h.call('recover_worker',params)
  assert.deepEqual(h.call('recover_worker',params),resumed)
  const extra=h.call('send',{dispatch,text:'保留原始产物'})
  assert.ok(resumed.message&&extra.message)
  const notes=async()=> (await h.run()).messages.filter(m=>m.kind==='note')
  assert.deepEqual((await notes()).map(m=>m.state),['claimed','claimed'])
  await h.recover()
  h.finish()
  await h.step()
  const call=h.sends.at(-1)
  assert.equal(call.sessionId,s)
  assert.match(call.prompt,/核对已批准的范围.*保留原始产物/su)
  assert.ok((await notes()).every(m=>m.state==='delivered'&&m.delivery===call.requestId))
  h.call('complete',{summary:'已核对且完成'},s)
  h.finish(s)
  await h.step()
  assert.equal(h.sends.filter(o=>o.sessionId===s).length,2)
  assert.equal((await h.run()).dispatches[0].phase,'completed')
})

test('an unanswered explicit delivery never completes and a never-acknowledged call never resends',async t=>{
  const h=fixture(t)
  await h.start('每项提交 patch 到本地 develop')
  await h.step()
  h.finish()
  await h.step()
  assert.equal((await h.run()).phase,'blocked')
  await h.control('stop')
  h.driver.lost='before'
  await h.start('请调查','other')
  await h.step()
  const now=Date.now
  try{
    Date.now=()=>now()+30000
    await h.recover()
    await h.step()
  }finally{Date.now=now}
  const run=await h.run('other')
  assert.equal(run.outbox[0].phase,'unknown')
  await h.step()
  assert.equal(h.sends.length,1)
  await assert.rejects(h.rpc('control',{command:'resume',version:run.version,runId:run.id},'other'))
})

test('native input kind is durable and edge-triggered, without leaking content or re-dispatching',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const original=h.driver.inspect
  // The runner captures the driver when constructed. Recover to attach a new observer.
  let input='approval'
  h.driver.inspect=async (...args)=>input?{status:'waiting',input,text:'PRIVATE_PROMPT'}:original(...args)
  await h.recover()
  await h.step()
  const r=await h.run()
  assert.equal(r.outbox[0].input,'approval')
  assert(!JSON.stringify(r).includes('PRIVATE_PROMPT'))
  await h.step()
  assert.equal((await h.run()).version,r.version)
  input='question'
  await h.step()
  assert.equal((await h.run()).outbox[0].input,'question')
  input=''
  await h.step()
  assert.equal((await h.run()).outbox[0].input,undefined)
  h.finish()
  await h.step()
  assert.equal((await h.run()).phase,'completed')
  assert.equal(h.sends.length,1)
})

test('a delegated reviewer constraint does not forbid development, but a global constraint does',async t=>{
  const h=fixture(t)
  await h.start('开发者写入，评审只读检查文件')
  await h.step()
  assert.doesNotThrow(()=>launch(h,'developer'))
  const other=fixture(t)
  await other.start('全程只读，评审只读检查文件')
  await other.step()
  assert.throws(()=>launch(other,'developer'),/未授权写入/u)
})

test('a queued writer rechecks the owner after dispatch and before starting',async t=>{
  const h=fixture(t)
  let write=true
  h.driver.authority=s=>({write:s==='main'?write:true})
  await h.recover()
  await h.start()
  await h.step()
  launch(h,'developer')
  write=false
  h.finish()
  await h.step()
  assert.equal(h.sends.length,1)
  assert.equal((await h.run()).phase,'blocked')
  assert.match((await h.run()).reason,/收回写入/u)
})

test('only explicit resume restores the exact owner notifications backed by a non-dispatch receipt',async t=>{
  for(const mode of ['ask','result','uncertain']){
    const h=fixture(t)
    await h.start()
    await h.step()
    launch(h)
    h.finish()
    await h.step()
    const worker=h.sends[1].sessionId
    if(mode==='ask')h.call('ask',{text:'请确定交付范围'},worker)
    else h.call('complete',{summary:'待取回的结论'},worker)
    h.finish(worker)
    await h.step()
    const wake=h.sends.at(-1)
    const inspect=h.driver.inspect
    h.driver.inspect=async(s,req)=>req===wake.requestId?{
      status:'failed',code:'NATIVE_MODEL_REJECTED',undelivered:mode!=='uncertain'}:inspect(s,req)
    await h.recover()
    h.finish('main','failed')
    await h.step()
    assert.equal((await h.run()).phase,'blocked')
    await h.recover()
    await h.step()
    assert.equal(h.sends.length,3)
    await h.control('resume')
    await h.step()
    await h.step()
    assert.equal(h.sends.length,4)
    const next=h.sends.at(-1)
    assert.equal(next.sessionId,'main')
    assert.notEqual(next.requestId,wake.requestId)
    assert.equal(next.previousRequestId,wake.requestId)
    assert.equal(next.prompt===wake.prompt,mode!=='uncertain')
    assert.equal((await h.run()).messages.filter(m=>['ask','result'].includes(m.kind)).length,1)
    await assert.rejects(h.control('resume'))
  }
})

test('no reply with only waiting workers shows a blocker and resumes the original question once',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  launch(h,'developer')
  h.finish()
  await h.step()
  const s=h.sends[1].sessionId
  const {question}=h.call('report_blocker',{text:'两个范围冲突，请决定'},s)
  h.finish(s)
  await h.step()
  h.finish()
  await h.step()
  const r=await h.run()
  assert.equal(r.phase,'blocked')
  assert.match(r.reason,/1 条请示/u)
  await h.recover()
  await h.step()
  assert.equal(h.sends.length,3)
  await h.control('resume')
  await h.step()
  assert.ok(h.sends.at(-1).prompt.includes(question))
  h.call('reply',{question,text:'保留原范围'})
  h.finish()
  await h.step()
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.equal((await h.run()).messages.filter(m=>m.kind==='reply').length,1)
  assert.equal(h.sends.length,5)
})

test('a late note reaches the busy worker once, in its original window, before the final result',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const job=launch(h,'developer')
  h.finish()
  await h.step()
  const s=h.sends.at(-1).sessionId
  await h.direct('main','amend','只补充原任务的文件名')
  assert.equal(h.scope('main').readOnly,true)
  const note={dispatch:job,text:'原任务文件请命名为 sample.md'}
  const first=h.call('send',note)
  assert.deepEqual(h.call('send',note),first)
  h.finish()
  await h.step()
  assert.equal(h.sends.length,2)
  h.call('complete',{summary:'初稿',files:['draft.md']},s)
  h.finish(s)
  await h.step()
  const state=await h.run()
  assert.equal(state.dispatches[0].phase,'running')
  assert.equal(state.messages.find(m=>m.id===first.message).state,'delivered')
  assert.equal(state.tasks[0].revision,0)
  assert.equal(state.messages.filter(m=>m.kind==='result').length,0)
  assert.equal(h.sends.length,3)
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.match(h.sends.at(-1).prompt,/sample\.md/u)
  await h.recover()
  await h.step()
  assert.equal(h.sends.length,3)
  h.call('complete',{summary:'终稿',files:['sample.md']},s)
  h.finish(s)
  await h.step()
  assert.equal(h.sends.at(-1).sessionId,'main')
  assert.deepEqual((await h.run()).tasks[0].files,['sample.md'])
  assert.equal((await h.run()).messages.filter(m=>m.kind==='result').length,1)
})

test('a note cannot stand in for an unanswered technical question, even across a restart',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const job=launch(h,'developer')
  h.finish()
  await h.step()
  const s=h.sends.at(-1).sessionId
  await h.direct('main','change','补充证据')
  h.call('send',{dispatch:job,text:'保留输入名称'})
  const q=h.call('ask',{text:'计算用什么单位？'},s)
  h.finish(s)
  h.finish()
  await h.step()
  assert.equal(h.sends.length,3)
  assert.equal(h.sends[2].sessionId,'main')
  assert.equal((await h.run()).dispatches[0].phase,'waiting')
  await h.recover()
  const version=(await h.run()).version
  await h.step()
  assert.equal((await h.run()).version,version)
  h.finish()
  await h.step()
  const blocked=await h.run()
  assert.equal(blocked.phase,'blocked')
  assert.match(blocked.reason,/未决|请示/)
  await h.control('resume')
  await h.step()
  assert.equal(h.sends.at(-1).sessionId,'main')
  h.call('reply',{question:q.question,text:'用秒'})
  assert.equal((await h.run()).tasks[0].status,'running')
  h.finish()
  await h.step()
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.match(h.sends.at(-1).prompt,/用秒/u)
  assert.match(h.sends.at(-1).prompt,/保留输入名称/u)
  h.call('complete',{summary:'已按秒计算'},s)
  h.finish(s)
  await h.step()
  assert.equal((await h.run()).dispatches[0].phase,'completed')
})

test('a paused reader handles two batches of queued notes without premature delivery or loss of long text',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const job=launch(h)
  h.finish()
  await h.step()
  const s=h.sends.at(-1).sessionId
  await h.direct('main','more','同一范围补充样本')
  const bodies=['甲','乙'].map(label=>label.repeat(35000)+'末尾'+label)
  for(const text of bodies)h.call('send',{dispatch:job,text})
  h.finish()
  await h.step()
  await h.control('pause')
  h.call('complete',{summary:'原始样本'},s)
  h.finish(s)
  await h.step()
  assert.equal(h.sends.length,2)
  assert.equal((await h.run()).phase,'paused')
  await h.recover()
  await h.control('resume')
  for(const [i,body] of bodies.entries()){
    await h.step()
    assert.equal(h.sends.length,3+i)
    const sent=h.sends.at(-1)
    assert.equal(sent.sessionId,s)
    assert.ok(sent.prompt.includes(body))
    assert.ok(!sent.prompt.includes(bodies[1-i]))
    assert.equal(h.scope(s).readOnly,true)
    h.call('complete',{summary:'证据'+i},s)
    h.finish(s)
  }
  await h.step()
  const r=await h.run()
  assert.equal(r.messages.filter(m=>m.kind==='note'&&m.state==='delivered').length,2)
  assert.equal(r.messages.filter(m=>m.kind==='result').length,1)
  assert.equal(r.dispatches[0].result.summary,'证据1')
})

test('a reported candidate cannot be silently replaced by a late send',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const id=launch(h)
  h.finish()
  await h.step()
  const s=h.sends.at(-1).sessionId
  h.call('complete',{summary:'已上报'},s)
  await h.direct('main','late','追加证据')
  assert.throws(()=>h.call('send',{dispatch:id,text:'来不及的变更'}),/已上报/u)
  h.finish()
  h.finish(s)
  await h.step()
  assert.equal((await h.run()).dispatches[0].result.summary,'已上报')
  assert.equal(h.sends.at(-1).sessionId,'main')
})

test('a note for one active checker cannot replace a verdict or wake a different checker',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  h.call('create_run',{workflow:'independent-review',tasks:[{id:'审计'}]})
  const give=goal=>h.call('dispatch',{task:'审计',worker:'reviewer',goal}).dispatch
  const a=give('第一部分'),b=give('第二部分')
  h.finish()
  await h.step()
  const [s1,s2]=h.sends.slice(-2).map(x=>x.sessionId)
  await h.direct('main','explain','补充第一份证据')
  h.call('send',{dispatch:a,text:'第一份证据在 one.md'})
  h.finish()
  h.call('complete',{summary:'初版',verdict:'pass'},s1)
  h.call('complete',{summary:'乙完成',verdict:'pass'},s2)
  h.finish(s1)
  h.finish(s2)
  await h.step()
  const r=await h.run()
  assert.equal(r.dispatches.find(x=>x.id===b).result.summary,'乙完成')
  assert.equal(r.dispatches.find(x=>x.id===a).result,undefined)
  assert.deepEqual(h.sends.filter(x=>x.prompt.includes('one.md')).map(x=>x.sessionId),[s1])
  assert.equal(h.sends.filter(x=>x.sessionId===s2).length,1)
  assert.equal(h.scope(s1).readOnly,true)
  h.call('complete',{summary:'甲完成',verdict:'pass'},s1)
  h.finish(s1)
  await h.step()
  assert.equal((await h.run()).dispatches.find(x=>x.id===a).result.summary,'甲完成')
})

test('stopping during a busy assignment also cancels undelivered notes',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  const job=launch(h)
  h.finish()
  await h.step()
  await h.direct('main','more','补充')
  h.call('send',{dispatch:job,text:'不应投递'})
  h.finish()
  await h.control('stop')
  await h.step()
  await h.step()
  const r=await h.run()
  assert.equal(r.phase,'cancelled')
  assert.equal(r.messages.find(x=>x.kind==='note').state,'cancelled')
  assert.equal(h.sends.length,2)
  assert.equal(h.health().unsettled,0)
})

test('owner changes future scope during a live write without cancelling, resending or impersonating the writer',async t=>{
  const h=fixture(t)
  await h.start('总师模式，交付两阶段')
  await h.step()
  h.call('create_run',{workflow:'standard-development',tasks:[{id:'A1',group:'A'},{id:'B1',group:'B',dependsOn:['A1']}]})
  const {dispatch}=h.call('dispatch',{task:'A1',worker:'developer',goal:'撰写材料'})
  h.finish()
  await h.step()
  const {sessionId:s,requestId}=h.sends.at(-1)
  assert.equal(h.scope(s).readOnly,false)
  await h.direct('main','change','先做完 A 阶段，验收有两次返工机会，B 暂缓')
  assert.equal(h.scope('main').readOnly,true)
  const {version,changeSource:source}=h.call('inspect')
  const data={source,version,keep:['A1'],stopAfter:'A',limits:[{rule:'accept',target:'A',repairs:2}],reason:'先只交付 A'}
  assert.throws(()=>h.call('adjust_run',data,s))
  const result=h.call('adjust_run',data)
  assert.deepEqual(result.deferred,['B1'])
  assert.throws(()=>h.call('create_task',{id:'B2'}))
  assert.equal(h.call('inspect').workers[0].id,dispatch)
  h.finish()
  await h.step()
  await h.recover()
  await h.step()
  assert.equal(h.sends.length,2)
  assert.equal(h.sessions.get(s).last,requestId)
  assert.deepEqual(h.cancelled,[])
  h.call('complete',{summary:'候选',files:['report.md']},s)
  h.finish(s)
  await h.step()
  assert.equal(h.sends.length,3)
  assert.equal(h.sends.at(-1).sessionId,'main')
  assert.deepEqual(h.call('inspect').limits,data.limits)
  assert.equal((await h.run()).tasks[0].revision,1)
  assert.equal((await h.run()).messages.filter(m=>m.kind==='result').length,1)
})

test('a newly set stop can already be reached and only a new native owner instruction may move it',async t=>{
  const h=fixture(t)
  await h.start('总师模式，整理材料')
  await h.step()
  h.call('create_run',{workflow:'investigation',tasks:[{id:'start',group:'A'},{id:'next',group:'B'}]})
  h.call('update_task',{task:'start',status:'completed',summary:'主控已整理'})
  function changeStop(stopAfter){
    const {changeSource:source,version}=h.call('inspect')
    return h.call('adjust_run',{version,source,stopAfter,reason:'用户指定停点'})
  }
  assert.equal(changeStop('A').stopReached,true)
  assert.throws(()=>h.call('resume'))
  assert.throws(()=>changeStop('B'))
  h.finish()
  await h.step()
  assert.equal((await h.run()).phase,'paused')
  await h.direct('main','next','将停点向后移动到 B')
  assert.equal(changeStop('B').stopAfter,'B')
  assert.equal(h.call('update_task',{task:'next',status:'completed',summary:'结清'}).closing,true)
  h.finish()
  await h.step()
  assert.equal((await h.run()).phase,'completed')
  assert.equal(h.sends.length,1)
})

async function designFixture(t,option={}){
  const h=fixture(t)
  await h.start(option.prompt||'总师模式，复杂任务请先设计')
  await h.step()
  const task={id:'example',group:'A',plan:option.task===true}
  h.call('create_run',{workflow:option.workflow??'investigation',tasks:[task]})
  const dispatch=h.call('dispatch',{task:task.id,worker:'developer',plan:option.plan??true,goal:'统一接口与扩展'}).dispatch
  h.finish()
  await h.step()
  const s=h.sends.at(-1).sessionId
  const submit=plan=>h.call('submit_plan',{plan},s)
  const decide=(revision,decision='approve',extra={})=>h.call('decide_plan',{dispatch,revision,decision,reason:'范围内技术决定',...extra})
  const end=async session=>{h.finish(session);await h.step()}
  return {...h,s,dispatch,submit,decide,end}
}

test('long Markdown survives revision and restart, peers see only their assigned snapshot',async t=>{
  const h=await designFixture(t)
  const {dispatch,s}=h
  const plan='    code\n'+'界'.repeat(7990)+'🧭'+'\\'.repeat(65000)+'\n'
  const revision='二'.repeat(96000)
  assert.match(h.scope(s).instructions,/96000/)
  for(const bad of [' ','a\0b','\udc01'])assert.throws(()=>h.submit(bad))
  assert.throws(()=>h.submit(revision+'x'),/96001.*96000/u)
  assert.equal(h.submit(plan).revision,1)
  assert.equal(h.submit(plan).revision,1)
  await h.end(s)
  const read=(payload,id='main')=>h.call('read_result',payload,id)
  function whole(id,ref,revision){
    let next=0,body=''
    do {
      const page=read({dispatch:ref,revision,offset:next},id)
      assert.ok(page.plan.length<=8000&&page.plan.isWellFormed())
      body+=page.plan
      next=page.next
      assert.equal(page.offset+page.plan.length,next??page.total)
    }while(next!==null)
    return body
  }
  assert.equal(whole('main',dispatch,1),plan)
  for(const extra of [{revision:2},{revision:1,offset:-1},{revision:1,offset:8000},{revision:1,limit:999999}])
    assert.throws(()=>read({dispatch,...extra}))
  const peer=h.call('dispatch',{task:'example',worker:'design-reviewer',reviewOf:dispatch,revision:1,goal:'评议指定版本'})
  await h.end()
  const reader=h.sends.at(-1).sessionId
  assert.match(h.sends.at(-1).prompt,/reviewPlanRef/u)
  assert.ok(h.sends.at(-1).prompt.length<12000)
  assert.equal(whole(reader,peer.dispatch,1),plan)
  assert.throws(()=>read({dispatch,revision:1},reader))
  assert.throws(()=>read({dispatch:peer.dispatch,revision:2},reader))
  h.call('complete',{summary:'请修订'},reader)
  await h.end(reader)
  h.decide(1,'revise')
  await h.end()
  h.submit(revision)
  await h.end(s)
  await h.recover()
  const versions=read({dispatch}).design.versions
  assert.equal(versions.length,2)
  assert.equal(versions[1].plan,undefined)
  assert.equal(versions[1].planLength,96000)
  assert.equal(whole('main',dispatch,2),revision)
  assert.equal(whole('main',dispatch,1),plan)
  assert.equal((await h.run()).dispatches[0].design.versions[1].plan,revision)
  assert.equal(h.decide(2).decision,'approve')
})

async function rejectBeforeSend(h,proven=true){
  const failed=h.sends.at(-1)
  const inspect=h.driver.inspect
  h.driver.inspect=async(s,id)=>id===failed.requestId?
    {status:'failed',code:'NATIVE_MODEL_REJECTED',undelivered:proven}:inspect(s,id)
  await h.recover()
  h.finish(failed.sessionId,'failed')
  await h.step()
  return failed
}

test('a worker retry keeps the exact Plan assignment, reply or recovery pending until explicit resume',async t=>{
  for(const kind of ['assignment','reply','recovery']){
    const h=await designFixture(t)
    const {s,dispatch}=h
    if(kind==='reply'){
      const {question}=h.call('ask',{text:'使用哪种接口？'},s)
      await h.end(s)
      h.call('reply',{question,text:'接口二'})
      await h.end()
    }else if(kind==='recovery'){
      h.finish(s,'cancelled')
      await h.step()
      h.call('recover_worker',{dispatch,text:'保留之前的设计'})
      await h.end()
    }
    const failed=await rejectBeforeSend(h)
    assert.equal(failed.sessionId,s)
    const count=h.sends.length
    await h.recover()
    await h.step()
    const blocked=await h.run()
    assert.equal(blocked.phase,'blocked',kind+' '+blocked.dispatches[0].phase+' '+blocked.reason)
    assert.equal(blocked.reason,'NATIVE_MODEL_REJECTED')
    assert.equal(blocked.dispatches[0].design.status,'blocked')
    assert.equal(blocked.dispatches[0].phase,'queued')
    assert.equal(blocked.dispatches[0].readOnly,true)
    assert.equal(blocked.outbox.length,1)
    assert.equal(blocked.outbox[0].sessionId,s)
    assert.equal(blocked.messages.filter(m=>m.kind==='failure').length,Number(kind==='recovery'))
    assert.equal(h.sends.length,count)
    await h.control('resume')
    await h.step()
    await h.step()
    const next=h.sends.at(-1)
    assert.equal(h.sends.length,count+1)
    assert.notEqual(next.requestId,failed.requestId)
    assert.equal(next.previousRequestId,failed.requestId)
    assert.equal(next.sessionId,s)
    assert.equal(next.prompt,failed.prompt)
    assert.deepEqual(next.binding,failed.binding)
    assert.equal(h.scope(s).plan,true)
    assert.equal(h.scope(s).readOnly,true)
    assert.equal((await h.run()).dispatches.length,1)
    if(kind!=='assignment'){
      const m=(await h.run()).messages.find(m=>m.kind===(kind==='reply'?'reply':'note'))
      assert.equal(m.delivery,next.requestId)
      assert.equal(m.state,'delivered')
    }
    h.submit('按要求修订')
    await h.end(s)
    h.decide(1)
    await h.end()
    assert.equal(h.sends.at(-1).sessionId,s)
    assert.equal(h.scope(s).readOnly,false)
  }
})

test('failed worker delivery without non-dispatch evidence still requires an owner decision',async t=>{
  const h=await designFixture(t)
  await rejectBeforeSend(h,false)
  const r=await h.run()
  assert.equal(r.dispatches[0].phase,'failed')
  assert.equal(h.sends.at(-1).sessionId,'main')
  assert.equal(r.messages.filter(m=>m.kind==='failure').length,1)
})

test('two independent workers can resume a held assignment and the owner notification together',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  h.call('create_run',{workflow:'independent-review',tasks:[{id:'并行'}]})
  for(const goal of ['检查输入','检查输出'])h.call('dispatch',{task:'并行',worker:'reviewer',goal})
  h.finish()
  await h.step()
  const [,{sessionId:first},second]=h.sends
  h.call('complete',{summary:'输入通过',verdict:'pass'},first)
  h.finish(first)
  await h.step()
  const wake=await rejectBeforeSend(h)
  assert.equal(wake.sessionId,'main')
  const inspect=h.driver.inspect
  h.driver.inspect=async(s,id)=>id===second.requestId?
    {status:'failed',code:'TURN_NOT_DISPATCHED',undelivered:true}:inspect(s,id)
  await h.recover()
  h.finish(second.sessionId,'failed')
  await h.step()
  assert.equal(h.sends.length,4)
  assert.equal((await h.run()).outbox.length,1)
  await h.control('resume')
  await h.step()
  assert.deepEqual(h.sends.slice(4).map(x=>x.prompt).sort(),[wake.prompt,second.prompt].sort())
  assert.deepEqual(h.sends.slice(4).map(x=>x.sessionId).sort(),['main',second.sessionId].sort())
})

test('a rejected implementation stays pinned to its approved window, preceding request and permissions',async t=>{
  for(const change of ['thread','history','access','stop','none']){
    const h=fixture(t)
    const {driver,sessions}=h
    driver.latest=async id=>({requestId:sessions.get(id).last,thread:sessions.get(id).thread})
    await h.recover()
    await h.start('总师模式，先设计')
    await h.step()
    h.call('create_run',{workflow:'investigation',tasks:[{id:'one'}]})
    const {dispatch}=h.call('dispatch',{worker:'developer',task:'one',goal:'一项调整',plan:true})
    h.finish()
    await h.step()
    const s=h.sends.at(-1).sessionId
    h.call('submit_plan',{plan:'调整入口'},s)
    h.finish(s)
    await h.step()
    h.call('decide_plan',{dispatch,revision:1,decision:'approve',reason:'确认方案'})
    h.finish()
    await h.step()
    const failed=await rejectBeforeSend(h)
    assert.equal(failed.plan,false)
    const n=h.sends.length
    await h.direct('main','ordinary','请确认状态')
    h.finish()
    await h.step()
    assert.equal((await h.run()).phase,'blocked')
    assert.equal(h.sends.length,n)
    if(change==='thread')sessions.get(s).thread='other-thread'
    if(change==='history')sessions.get(s).last='new-input'
    if(change==='access')h.driver.revoked='main'
    await h.control(change==='stop'?'stop':'resume')
    await h.step()
    if(change==='none'){
      assert.equal(h.sends.length,n+1)
      assert.equal(h.sends.at(-1).sessionId,s)
      assert.equal(h.sends.at(-1).nativeHash,failed.nativeHash)
      assert.equal(h.scope(s).readOnly,false)
      assert.equal(h.scope(s).plan,false)
    }else{
      assert.equal(h.sends.length,n)
      assert.equal((await h.run()).phase,change==='stop'?'cancelled':'blocked')
    }
  }
})

test('manual input in the worker window retires a held transport retry and its unreceived messages',async t=>{
  const h=await designFixture(t)
  const {s}=h
  const {question}=h.call('ask',{text:'接口？'},s)
  await h.end(s)
  h.call('reply',{question,text:'保留旧接口'})
  await h.end()
  await rejectBeforeSend(h)
  const n=h.sends.length
  await h.direct(s,'intervene','请直接说明情况')
  assert.equal(h.scope(s).readOnly,true)
  const r=await h.run()
  assert.equal(r.messages.find(m=>m.kind==='reply').state,'stale')
  assert.equal(r.outbox.length,1)
  assert.equal(r.outbox[0].id,'intervene')
  await h.end(s)
  await h.control('resume')
  await h.step()
  assert.ok(h.sends.slice(n).every(item=>item.sessionId!==s))
})

test('native Plan, advice, revision, approval, new design and implementation reuse one window and one thread',async t=>{
  const h=await designFixture(t,{prompt:'总师模式，每个任务的开发者必须先进入原生 Plan 模式进行详细设计，评审使用 gpt 6.3 astra ultra',plan:false})
  const {s,dispatch}=h
  assert.notEqual(s,'main')
  const initial=h.scope(s)
  assert.ok(initial.active&&initial.readOnly&&initial.plan)
  assert.match(initial.instructions,/submit_plan/u)
  const live=(await h.run()).dispatches[0]
  assert.equal(live.readOnly,true)
  assert.equal(live.design.status,'designing')
  assert.equal(live.design.mode,'plan')
  assert.match(h.sends.at(-1).prompt,/只读设计/u)
  assert.equal(h.call('inspect',{},s).design.state,'draft')
  for(const op of ['dispatch','complete','request_plan','decide_plan','submit_patch'])
    assert.throws(()=>h.call(op,{summary:'no'},s))
  const {question}=h.call('ask',{text:'是否共用接口？'},s)
  await h.end(s)
  assert.equal(h.sends.at(-1).sessionId,'main')
  assert.throws(()=>h.decide(1))
  h.call('reply',{question,text:'共用上游接口'})
  await h.end()
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.equal(h.scope(s).plan,true)
  const first=h.submit('方案一，共用上游接口')
  assert.deepEqual(h.submit('方案一，共用上游接口'),first)
  assert.throws(()=>h.submit('篡改'))
  assert.equal(h.call('read_result',{dispatch},s).design.versions.length,0)
  assert.equal((await h.run()).messages.some(m=>m.kind==='plan'),false)
  await h.end(s)
  const proposal=h.call('read_result',{dispatch}).design
  assert.equal(proposal.versions[0].plan,'方案一，共用上游接口')
  assert.equal(proposal.state,'approval')
  const pending=(await h.run()).dispatches[0]
  assert.equal(pending.design.status,'awaiting-decision')
  assert.equal(pending.design.versions[0].verified,true)
  assert.ok(!JSON.stringify(pending).includes('nativeHash'))
  const q=proposal.versions[0].message
  assert.throws(()=>h.call('reply',{question:q,text:'批准'}))
  assert.throws(()=>h.decide(2))
  assert.throws(()=>h.decide(1,'approve',{delivery:'other'}))
  assert.throws(()=>h.call('dispatch',{task:'example',worker:'developer',goal:'跳过审批'}))
  const advice={task:'example',worker:'design-reviewer',reviewOf:dispatch,revision:1,goal:'核对接口'}
  for(const data of [{worker:'developer'},{worker:'investigator'},{revision:9}])
    assert.throws(()=>h.call('dispatch',{...advice,...data}))
  const review=h.call('dispatch',advice)
  assert.throws(()=>h.decide(1),/评议/u)
  await h.end()
  const reviewer=h.sends.at(-1).sessionId
  assert.notEqual(s,reviewer)
  assert.ok(h.scope(reviewer).readOnly)
  assert.match(h.sends.at(-1).prompt,/方案一，共用上游接口/u)
  assert.equal(h.sends.at(-1).binding.model,'GPT-6.3 Astra')
  assert.throws(()=>h.call('decide_plan',{dispatch,decision:'approve',revision:1,reason:'no'},reviewer))
  h.call('complete',{summary:'建议补例外情况'},reviewer)
  await h.end(reviewer)
  assert.equal(h.call('read_result',{dispatch:review.dispatch}).result.summary,'建议补例外情况')
  h.decide(1,'revise',{reason:'补充例外情况'})
  await h.end()
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.equal(h.scope(s).plan,true)
  assert.match(h.sends.at(-1).prompt,/补充例外情况/u)
  assert.equal(h.call('inspect',{},s).design.state,'revising')
  assert.equal(h.submit('方案二，增加例外测试').revision,2)
  await h.end(s)
  assert.throws(()=>h.decide(1))
  assert.deepEqual(h.decide(2),h.decide(2))
  assert.equal(h.sessions.get(s).plan,true)
  await h.recover()
  await h.step()
  assert.equal(h.sessions.get(s).plan,true)
  await h.end()
  assert.equal(h.scope(s).plan,false)
  assert.equal(h.scope(s).readOnly,false)
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.equal(h.sends.at(-1).nativeHash,h.sessions.get(s).thread)
  const implementing=(await h.run()).dispatches[0]
  assert.equal(implementing.design.status,'implementing')
  assert.equal(implementing.readOnly,false)
  assert.equal(implementing.design.versions[0].reviews.length,1)
  assert.throws(()=>initial.invoke({action:'inspect',data:{}}))
  assert.throws(()=>h.submit('未经重新请示'))
  h.call('request_plan',{text:'公共接口变更，需要重审'},s)
  assert.throws(()=>h.call('complete',{summary:'提前完成'},s))
  await h.end(s)
  assert.equal(h.scope(s).plan,true)
  assert.match(h.sends.at(-1).prompt,/公共接口变更/u)
  assert.throws(()=>h.call('submit_patch',{},s))
  h.submit('方案三，接口兼容')
  await h.end(s)
  h.decide(3)
  await h.end()
  h.call('complete',{summary:'按方案三完成',files:['file.md']},s)
  await h.end(s)
  const data=h.call('read_result',{dispatch})
  assert.deepEqual(data.design.versions.map(v=>v.decision),['revise','approve','approve'])
  assert.deepEqual(data.design.versions[0].reviews,[review.dispatch])
  assert.deepEqual(h.sends.filter(o=>o.sessionId===s).map(o=>o.plan),[true,true,true,false,true,false])
  const r=await h.run()
  assert.equal(r.tasks[0].revision,1)
  assert.deepEqual(r.tasks[0].checks,[])
  assert.deepEqual(r.decisions,[])
  h.call('update_task',{task:'example',status:'completed'})
  h.call('finish',{summary:'交付'})
  await h.end()
  assert.equal((await h.run()).phase,'completed')
})

test('a Plan note and a failed native receipt cannot be mistaken for an approved proposal',async t=>{
  const h=await designFixture(t,{task:true,plan:false})
  const {s,dispatch}=h
  assert.ok(h.scope(s).plan)
  await h.direct('main','change','补充要求')
  h.call('send',{dispatch,text:'兼容原格式'})
  h.submit('第一版')
  await h.end(s)
  assert.equal((await h.run()).messages.some(m=>m.kind==='plan'),false)
  assert.throws(()=>h.decide(1))
  await h.end()
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.ok(h.scope(s).plan)
  assert.match(h.sends.at(-1).prompt,/兼容原格式/u)
  h.submit('第二版')
  h.finish(s,'failed')
  await h.step()
  assert.equal(h.sends.at(-1).sessionId,'main')
  assert.throws(()=>h.decide(2))
  const v=h.call('read_result',{dispatch}).design.versions
  assert.equal(v.length,1)
  assert.equal(v[0].superseded,true)
  h.call('recover_worker',{dispatch})
  await h.end()
  assert.ok(h.scope(s).plan)
  h.submit('第二版重新确认')
  await h.end(s)
  assert.equal(h.decide(2).queued,true)
})

for(const problem of ['mode','binding','permission'])test('no switch to implementation after '+problem+' drift',async t=>{
  const h=await designFixture(t)
  const {s}=h
  const before=h.sends.length
  if(problem==='mode'){
    const scope=h.scope(s)
    h.sessions.get(s).plan=false
    assert.throws(()=>scope.invoke({action:'submit_plan',data:{plan:'绕过'}}))
    assert.equal(h.scope(s).active,false)
    h.sessions.get(s).plan=true
  }
  h.submit('原方案')
  await h.end(s)
  h.decide(1)
  const queued=(await h.run()).dispatches[0]
  assert.equal(queued.design.status,'approved')
  assert.equal(queued.readOnly,true)
  if(problem==='mode')h.driver.badPlan=true
  if(problem==='binding')h.sessions.get(s).thread='other'
  if(problem==='permission')h.driver.revoked=s
  await h.end()
  const run=await h.run()
  assert.equal(run.phase,'blocked')
  assert.equal(h.sends.length,before+1)
  assert.equal(run.dispatches[0].design.status,'blocked')
  assert.equal(run.dispatches[0].readOnly,true)
  assert.equal(h.scope(s).active,false)
  assert.equal(run.tasks[0].revision,0)
})

test('design changes do not charge task or group repairs and advisory roles cannot replace quality gates',async t=>{
  const h=await designFixture(t,{workflow:'standard-development'})
  const {s,dispatch}=h
  h.submit('方案')
  await h.end(s)
  for(const worker of ['reviewer','acceptor'])
    assert.throws(()=>h.call('dispatch',{task:'example',worker,reviewOf:dispatch,revision:1,goal:'跳过检查'}))
  h.decide(1,'revise')
  await h.end()
  h.submit('方案二')
  await h.end(s)
  h.decide(2)
  await h.end()
  h.call('complete',{summary:'交付'},s)
  await h.end(s)
  const review=h.call('dispatch',{task:'example',worker:'reviewer',goal:'代码检查'})
  await h.end()
  const w=h.sends.at(-1).sessionId
  h.call('complete',{summary:'退回',verdict:'return',findings:[{id:'one',text:'修正'}]},w)
  await h.end(w)
  assert.equal((await h.run()).tasks[0].checks[0].repairsLeft,1)
  h.call('record_decision',{dispatch:review.dispatch,items:[{id:'one',adopt:true,reason:'需要修正'}]})
  h.call('dispatch',{task:'example',worker:'developer',goal:'修复',repairOf:review.dispatch})
  await h.end()
  assert.equal(h.sends.at(-1).sessionId,s)
  assert.equal(h.scope(s).plan,false)
  h.call('complete',{summary:'已修复'},s)
  await h.end(s)
  h.call('dispatch',{task:'example',worker:'acceptor',goal:'阶段检查'})
  assert.deepEqual((await h.run()).tasks[0].checks.map(c=>c.repairsLeft),[0,1])
})

test('a read-only dispatcher cannot approve technical decisions or silently remove required Plan',async t=>{
  const h=fixture(t)
  await h.start('调度模式，调查材料')
  await h.step()
  h.call('create_run',{workflow:'investigation',tasks:[{id:'report',plan:true}]})
  assert.throws(()=>h.call('update_task',{task:'report',plan:false}),/不能移除/u)
  assert.throws(()=>h.call('dispatch',{worker:'developer',task:'report',goal:'收集材料',plan:false}),/总师/u)
  assert.throws(()=>h.call('decide_plan',{dispatch:'invalid',revision:1,decision:'approve',reason:'同意'}),/总师/u)
  assert.equal(h.scope('main').readOnly,true)
  assert.equal((await h.run()).dispatches.length,0)
})

test('concurrent activation retries cannot substitute attachments, role or stop point',async t=>{
  const h=fixture(t)
  let titles=0
  h.driver.nameOwner=async()=>{titles++}
  const request={requestId:'stable',text:'按计划处理',mode:'architect',stopAfter:'A',
    attachments:[{type:'file',receiptId:'A'}]}
  const activate=(extra={})=>h.rpc('activate',{...request,...extra})
  const changed=[{attachments:[{type:'file',receiptId:'B'}]},{mode:'dispatcher'},{stopAfter:'B'}]
  const [first,replay,competing,...others]=await Promise.allSettled([activate(),activate(),
    activate({requestId:'other',text:'另一份任务'}),...changed.map(activate)])
  assert.equal(first.status,'fulfilled')
  assert.equal(replay.value.id,first.value.id)
  assert.equal(competing.status,'rejected')
  assert.deepEqual(others.map(x=>x.status),changed.map(()=>'rejected'))
  assert.equal(titles,1)
  await h.recover()
  assert.equal((await activate()).id,first.value.id)
  for(const change of changed)await assert.rejects(activate(change),/重复请求/u)
  await h.step()
  assert.equal(h.sends.length,1)
  assert.deepEqual(h.sends[0].attachments,request.attachments)
  assert.equal((await h.run()).stopAfter,'A')
})

test('failed activation releases the request so its original payload can be retried',async t=>{
  const h=fixture(t)
  let attempts=0
  h.driver.nameOwner=async()=>{if(attempts++===0)throw Error('title unavailable')}
  await assert.rejects(h.start(),/title unavailable/u)
  await h.start()
  await h.step()
  assert.equal(h.sends.length,1)
})

async function interrupted(t,{legacy=false,handoff=false}={}){
  t.mock.timers.enable({apis:['Date'],now:100000})
  const h=fixture(t)
  await h.start()
  await h.step()
  const dispatch=launch(h,handoff?'investigator':'developer')
  h.finish()
  await h.step()
  const {sessionId:worker,requestId}=h.sends[1]
  if(handoff)h.call('complete',{summary:'已核对'},worker)
  h.finish(worker)
  const original=h.driver.inspect,records=[]
  const missing={status:'unknown',code:'NATIVE_RECEIPT_UNCONFIRMED',retryable:!legacy}
  h.driver.inspect=async(...args)=>{
    if(args[0]!==worker||args[1]!==requestId)return original(...args)
    const flags=args[5]
    if(!flags.check)return missing
    records.push(flags)
    if(h.delayProof)await h.delayProof()
    if(h.pending)return missing
    return handoff?{verified:true,status:'completed',text:'已核对'}:
      {verified:true,status:'failed',code:'MISSING_FINAL_ANSWER'}
  }
  await h.recover()
  t.mock.timers.tick(13000)
  await h.step()
  assert.equal((await h.run()).outbox[0].phase,'unknown')
  assert.equal(h.sends.length,2)
  return Object.assign(h,{records,dispatch,worker,requestId})
}

test('missing final answer wakes the original coordinator once, with no automatic worker resend',async t=>{
  const h=await interrupted(t)
  await h.step()
  await h.step()
  const r=await h.run()
  assert.equal(r.dispatches[0].phase,'failed')
  assert.match(r.dispatches[0].reason,/recover_worker/u)
  assert.equal(r.messages.filter(m=>m.kind==='failure').length,1)
  assert.deepEqual(h.sends.map(s=>s.sessionId),['main',h.worker,'main'])
  h.call('recover_worker',{dispatch:h.dispatch})
  h.finish()
  await h.step()
  assert.equal(h.sends[3].sessionId,h.worker)
  assert.equal((await h.run()).dispatches.length,1)
})

test('late receipt after restart preserves backoff, settles existing handoff and never dispatches twice',async t=>{
  const h=await interrupted(t,{handoff:true})
  h.pending=true
  await h.step()
  await h.recover()
  t.mock.timers.tick(19999)
  await h.step()
  assert.equal(h.records.length,1)
  t.mock.timers.tick(1)
  h.pending=false
  await h.step()
  assert.equal(h.records.length,2)
  assert.equal((await h.run()).dispatches[0].phase,'completed')
  assert.equal(h.sends.length,3)
  assert.equal(h.sends[2].sessionId,'main')
})

test('historical unknown is manual only, and verification alone never resumes it',async t=>{
  const h=await interrupted(t,{legacy:true})
  await h.recover()
  await h.step()
  assert.equal((await h.run()).phase,'blocked')
  assert.equal(h.records.length,0)
  await h.control('recheck',{requestId:h.requestId})
  const r=await h.run()
  assert.equal(r.phase,'blocked')
  assert.equal(r.outbox.length,0)
  assert.equal(r.messages.filter(m=>m.state==='pending'&&m.kind==='failure').length,1)
  assert.equal(h.sends.length,2)
  await h.control('resume')
  await h.step()
  assert.equal(h.sends.length,3)
  assert.equal(h.sends.at(-1).sessionId,'main')
})

test('after timeout the lease remains and cannot complete on restart',async t=>{
  const h=await interrupted(t)
  t.mock.timers.tick(900001)
  await h.recover()
  await h.step()
  assert.equal((await h.run()).phase,'blocked')
  await assert.rejects(h.control('resume'),/核对/u)
  await h.step()
  assert.equal(h.records.length,0)
  assert.equal(h.sends.length,2)
})

for(const command of ['pause','stop'])test(command+' wins over a late automatic and manual recheck',async t=>{
  const h=await interrupted(t)
  const barrier=Promise.withResolvers(),ready=Promise.withResolvers()
  h.delayProof=()=>{ready.resolve();return barrier.promise}
  const step=h.step()
  await ready.promise
  const manual=h.control('recheck',{requestId:h.requestId})
  await h.control(command)
  barrier.resolve()
  await Promise.all([step,manual])
  await h.step()
  assert.equal(h.records.length,1)
  assert.equal(h.sends.length,2)
  assert.equal((await h.run()).phase,command==='pause'?'paused':'stopping')
  if(command==='pause'){
    await h.control('resume')
    await h.step()
    assert.equal(h.sends.length,3)
  }
})

test('empty follow-ups preserve the last completed workflow without changing the live binding',async t=>{
  const h=fixture(t)
  await h.start()
  await h.step()
  launch(h)
  h.finish()
  await h.step()
  const worker=h.sends[1].sessionId
  h.call('complete',{summary:'核对完毕'},worker)
  h.finish(worker)
  await h.step()
  h.call('update_task',{task:'目标',status:'completed'})
  h.call('finish',{summary:'已交付'})
  h.finish()
  await h.step()
  const first=await h.run()
  assert.equal(first.phase,'completed')
  assert.equal(first.done,1)
  await h.direct('main','question','决策依据是什么？')
  const live=await h.rpc('team')
  assert.equal(live.run.round,2)
  assert.equal(live.binding.runId,live.run.id)
  assert.deepEqual(live.displayRun,first)
  h.finish('main','cancelled')
  await h.step()
  assert.equal((await h.run()).phase,'blocked')
  assert.deepEqual((await h.rpc('team')).displayRun,first)
  assert.deepEqual((await h.control('stop')).displayRun,first)
  assert.equal((await h.run()).phase,'cancelled')
  await h.direct('main','answer','请列举决策依据')
  h.finish()
  await h.step()
  await h.recover()
  const reply=await h.rpc('team')
  assert.equal(reply.run.round,3)
  assert.equal(reply.run.phase,'completed')
  assert.equal(reply.binding.runId,reply.run.id)
  assert.deepEqual(reply.displayRun,first)
  assert.equal((await h.rpc('team',{after:reply.run.version})).displayRun,undefined)
  assert.equal((await h.rpc('team',{runId:live.run.id})).displayRun,undefined)
  assert.equal((await h.rpc('team',{},worker)).displayRun,undefined)
  assert.equal((await h.rpc('team',{},'other')).displayRun,undefined)
  await assert.rejects(h.rpc('control',{command:'resume',runId:first.id,version:first.version}))
  await h.direct('main','next','新的目标')
  h.call('create_run',{workflow:'investigation',tasks:[{id:'下一项'}]})
  assert.equal((await h.rpc('team')).displayRun,undefined)
  await h.control('stop')
  await h.step()
  await h.step()
  assert.equal((await h.run()).phase,'cancelled')
  await h.direct('main','check','上一轮执行情况？')
  assert.equal((await h.rpc('team')).displayRun,undefined)
})
