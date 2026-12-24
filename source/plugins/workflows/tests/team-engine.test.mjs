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
    selection:async({sessionId})=>sessions.get(sessionId).selection,
    currentSelection:(_,session)=>sessions.get(session).selection,
    authority:()=>({write:true}),
    preflight:async binding=>({ok:true,...binding}),prepare(){},nameOwner:async()=>{},
    idle:async session=>!sessions.get(session).busy,
    latest:async session=>({requestId:sessions.get(session).last}),
    async create({binding,title}){
      const sessionId='s'+sessions.size
      sessions.set(sessionId,{selection:binding,title})
      return {sessionId}
    },
    async send(item){
      const s=sessions.get(item.sessionId)
      item.authorize()
      if(driver.lost==='before')throw Error('link closed')
      s.last=item.requestId
      s.busy=true
      s.status='running'
      sends.push(item)
      engine.observe(item.sessionId,message(item.requestId,item.prompt))
      if(driver.lost==='after')throw Error('lost acknowledgement')
    },
    async inspect(session,request){
      const s=sessions.get(session)
      return s.last===request?{status:s.status,text:'test result'}:{status:'unknown'}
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
