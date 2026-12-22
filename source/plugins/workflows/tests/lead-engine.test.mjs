import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {nativeEngine} from '../src/native-engine.mjs'

const actor={workspaceId:'project',sessionId:'main'}
const first='/workflow 总师模式，请执行 examples/atlas/L0-L6/plan.md 中的 L0a, L0b, L0c 三个子任务，共 L0 这个阶段。评审与验收均用 GPT-6.3 Astra ultra'
const second='接着执行 examples/atlas/L0-L6/plan.md 中的 L1a、L1b 两个子任务，共 L1 这个阶段。评审与验收保持默认'
const owner={provider:'agy',model:'gemini-helium',effort:'xhigh'}
function setup(t){
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'lead-native-')))
  const root=join(tmp,'root')
  const folder=join(root,'examples/atlas/L0-L6')
  mkdirSync(folder,{recursive:true})
  const write=(name,value)=>writeFileSync(join(root,name),value)
  write('examples/atlas/L0-L6/plan.md','L0a L0b L0c L1a L1b L2a')
  const w={id:actor.workspaceId,path:root,sessionIds:['main','other']}
  const sent=[],created=[],last=new Map(),outcomes=new Map()
  let engine,state={cursor:0,lastRequestId:null,nativeHash:null}
  const admitted=(s,id,text,kind='user')=>engine.admits(s,[{content:[{type:'text',text}],source:{kind,rpcId:id}}])
  const driver={
    selection:async()=>owner,
    async ownerState({sessionId,expected,bind}){
      assert.equal(sessionId,'main')
      if(bind)assert.equal(state.cursor,0)
      else assert.deepEqual(expected,state)
      return state
    },
    preflight:async b=>({...b,ok:true}),
    async create(b){
      const sessionId=randomUUID()
      created.push({...b,sessionId})
      w.sessionIds.push(sessionId)
      return {sessionId}
    },
    async send(a){
      a.authorize()
      const s=a.sessionId
      assert.equal(a.previousRequestId,last.get(s)?.requestId??null)
      assert(admitted(s,a.requestId,a.prompt))
      if(s==='main'){
        assert.deepEqual(a.ownerState,state)
        assert(!admitted(s,a.requestId,a.prompt+'!'))
        assert(!admitted(s,a.requestId,a.prompt,'retry'))
      }
      const json=a.prompt.split('\n').find(line=>line.startsWith('{"run":'))
      sent.push({...a,context:json&&JSON.parse(json)})
      last.set(s,{requestId:a.requestId,text:a.prompt})
    },
    async inspect(s,id,_b,_text,prior){
      const res=outcomes.get(id)
      if(!res)return {status:'running'}
      if(s==='main'){
        if(state.lastRequestId!==id){
          assert.deepEqual(prior,state)
          state={cursor:state.cursor+8,lastRequestId:id,nativeHash:'one-thread'}
        }
        return {...res,ownerState:state}
      }
      return res
    },
    latest:async id=>last.get(id)??{},idle:async()=>true,cancel:async()=>{}
  }
  const open=()=>nativeEngine({directory:join(tmp,'book'),workspaceId:w.id,root,hostId:'host',driver,workspace:()=>w,auto:false})
  engine=open()
  const restart=async()=>{await engine.close();engine=open();engine.recover()}
  t.after(async()=>{await engine.close();rmSync(tmp,{recursive:true,force:true})})
  const rpc=(call,p)=>engine.rpc('workflows/'+call,{...actor,...p})
  const show=()=>rpc('lead')
  const input=(text,lead)=>({text,submissionId:randomUUID(),leadVersion:lead?.version??0,runId:lead?.runId??null})
  const submit=async text=>rpc('submit',input(text,(await show()).lead))
  const tick=async()=>{await engine.tick((await show()).run.id);return (await show()).run}
  async function step(kind,extra={},restartMidway=false){
    const n=sent.length
    const r=await tick()
    assert.equal(sent.length,n+1,r.reason||JSON.stringify((await show()).lead))
    const a=sent.at(-1)
    if(restartMidway){await restart();await tick();assert.equal(sent.length,n+1)}
    if(kind==='submit')write(extra.paths[0],extra.paths[0])
    const text=kind==='chat'?'这是讨论结论':JSON.stringify({kind,text:'result '+kind,reason:'evidence',...extra})
    outcomes.set(a.id,{status:'completed',text})
    const next=await tick()
    assert.notEqual(next.phase,'blocked',next.reason)
    return a
  }
  async function finish(tasks){
    for(const name of tasks){
      const plan=await step('plan')
      assert.equal(plan.context.task,name)
      const dev=await step('submit',{paths:[name+'.txt']})
      assert.equal(plan.sessionId,dev.sessionId)
      const review=await step('pass')
      assert.notEqual(review.sessionId,dev.sessionId)
      assert.equal(review.role,'review')
    }
    assert.equal((await step('pass')).role,'accept')
    assert.equal((await step('report')).sessionId,'main')
    assert.equal((await show()).run.phase,'completed')
  }
  return {input,submit,rpc,restart,tick,step,finish,admitted,driver,created,write,sent,show,outcomes,health:()=>engine.health()}
}
test('one native owner, three independent rounds, defaults restored and immutable L0 history',async t=>{
  const f=setup(t)
  const p=f.input(first)
  const [{run:r,lead},again]=await Promise.all([f.rpc('submit',p),f.rpc('submit',p)])
  assert.equal(r.id,again.run.id)
  assert.equal(lead.round,1)
  assert.equal(r.ownerSessionId,actor.sessionId)
  assert.equal(f.created.length,0)
  assert.equal(r.roles.review.model,'GPT-6.3 Astra')
  assert.deepEqual(r.roles.architect,owner)
  assert(!f.admitted('main','other','做点别的'))
  assert(f.admitted('other','other','不相关的普通消息'))
  assert.equal((await f.step('dispatch',{},true)).context.rawInput,first)
  await f.finish(['L0a','L0b','L0c'])
  const frozen=(await f.show()).run
  await f.restart()
  assert.equal((await f.rpc('submit',p)).run.id,r.id)
  await assert.rejects(f.rpc('submit',{...p,text:'changed'}),/更换指令/)
  await assert.rejects(f.submit('继续完成 L0a'),/重复/)
  const {run:next}=await f.submit(second)
  assert.equal(next.ownerSessionId,r.ownerSessionId)
  assert.equal(next.leadId,r.leadId)
  assert.notEqual(next.id,r.id)
  assert.equal(next.previousRunId,r.id)
  assert.equal(next.roles.review.model,'GPT-6.2 Sol')
  assert.equal(next.roles.accept.model,'GPT-6.3 Astra')
  assert.equal(next.calls,0)
  const a=await f.step('dispatch')
  assert.equal(a.context.rawInput,second)
  assert.equal(a.ownerState.nativeHash,'one-thread')
  assert.equal(a.context.previous.report,'result report')
  assert.deepEqual(a.context.previous.independentPasses.review,['L0a','L0b','L0c'])
  assert.equal(a.context.previous.delivery.count,3)
  await f.finish(['L1a','L1b'])
  await assert.rejects(f.rpc('control',{runId:r.id,version:frozen.version,command:'instruct',text:'again'}),/历史/)
  const third=await f.submit('继续完成 L2a')
  assert.equal(third.lead.round,3)
  await f.step('dispatch')
  await f.finish(['L2a'])
  assert.deepEqual((await f.rpc('get',{runId:r.id})).run,frozen)
  assert.equal((await f.rpc('list')).runs.length,3)
  assert.equal((await f.submit('退出工作流模式')).lead,null)
  assert(f.admitted('main','x','普通输入'))
})
test('discussion persists at a step boundary without overwriting the terminal round',async t=>{
  const f=setup(t)
  await f.submit('/workflow 总师模式，完成 L0a')
  await f.tick()
  const a=f.sent[0]
  const command=f.input('先讨论一下 L1 怎么做',(await f.show()).lead)
  await f.rpc('submit',command)
  assert.equal((await f.show()).lead.chat.phase,'queued')
  await f.tick()
  assert.equal(f.sent.length,1)
  f.outcomes.set(a.id,{status:'completed',text:'{"kind":"dispatch","text":"ok"}'})
  await f.tick()
  assert.match((await f.step('chat',{},true)).prompt,/先讨论一下/)
  assert.equal((await f.show()).lead.chat,undefined)
  await f.finish(['L0a'])
  const frozen=(await f.show()).run
  const result=await f.submit('L1a 的方案合理吗？')
  assert.equal(result.kind,'discussion')
  assert.equal(f.health().unsettled,1)
  await f.step('chat')
  assert.equal(f.health().unsettled,0)
  assert.deepEqual((await f.show()).run,frozen)
  await f.submit('继续完成 L1a')
  await f.step('dispatch')
})
test('continuation preserves the prior opening decision and marks oversized history explicitly',async t=>{
  const f=setup(t)
  const text='决定'.repeat(487)+'末尾的约束'
  const reason='依据'.repeat(420)
  await f.submit('/workflow 总师模式，完成 L0a')
  await f.step('dispatch',{text,reason})
  await f.finish(['L0a'])
  await f.restart()
  await f.submit('继续完成 L1a')
  const next=await f.step('dispatch',{text,reason:'长'.repeat(16000)})
  assert.equal(next.context.previous.decisions[0].text,text)
  assert.equal(next.context.previous.decisions[0].reason,reason)
  await f.finish(['L1a'])
  await f.submit('继续完成 L2a')
  const last=await f.step('dispatch')
  const prior=last.context.previous.decisions[0]
  assert.equal(prior.text,text)
  assert.match(prior.reason,/摘录/)
  assert.ok(prior.reason.length<16000)
  assert.equal(last.context.previous.round,2)
})

test('a bounded prior decision window distinguishes the dispatch and the most recent answers',async t=>{
  const f=setup(t)
  await f.submit('/workflow 总师模式，完成 L0a')
  await f.step('dispatch',{text:'开工顺序'})
  for(let i=1;i<=12;i++){
    await f.step('question',{text:'选择'+i,recommendation:'采用方案 A'})
    await f.step('answer',{text:'裁定'+i})
  }
  await f.finish(['L0a'])
  await f.submit('继续完成 L1a')
  const {context:{previous}}=await f.step('dispatch')
  assert.equal(previous.omittedDecisions,1)
  assert.deepEqual(previous.decisions.map(d=>d.text),['开工顺序',...Array.from({length:11},(_,n)=>'裁定'+(n+2))])
})

test('dispatch mode, status, pause, wrong target, stale and concurrent inputs',async t=>{
  const f=setup(t)
  const {lead,run}=await f.submit('/workflow 调度模式，完成 L0a')
  assert.equal(lead.mode,'dispatcher')
  assert.equal((await f.submit('进度')).kind,'status')
  assert.equal(f.sent.length,0)
  await assert.rejects(f.submit('继续完成 L1a'),/上一轮/)
  assert.equal((await f.submit('暂停')).run.phase,'paused')
  await assert.rejects(f.rpc('submit',f.input('继续',lead)),/变化/)
  assert.equal((await f.submit('继续')).run.phase,'running')
  const d=await f.step('dispatch')
  assert.equal(d.role,'dispatcher')
  assert.equal(d.context.rawInput,run.rawInput)
  await f.finish(['L0a'])
  const pending=await f.show()
  const results=await Promise.allSettled([f.submit(second),f.submit(second)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal((await f.show()).lead.round,pending.lead.round+1)
})
test('unavailable models, invalid scopes and stale delivery cannot launch any turns',async t=>{
  const f=setup(t)
  f.driver.preflight=async()=>({ok:false,code:'unavailable'})
  await assert.rejects(f.submit(first),/unavailable/)
  assert.equal((await f.show()).lead,null)
  f.driver.preflight=async b=>({...b,ok:true})
  await f.submit('/workflow 总师模式，完成 L0a')
  await f.step('dispatch')
  await f.finish(['L0a'])
  f.write('L0a.txt','changed')
  await assert.rejects(f.submit('继续完成 L1a'),/交付文件已变化/)
  assert.equal((await f.show()).lead.round,1)
})

test('no ordinary model dispatch for status, missing scope, attachment commands or a failed owner bind',async t=>{
  const f=setup(t)
  await assert.rejects(f.submit('/workflow 总师模式，先分析 L1a，暂不实施'))
  f.driver.ownerState=async p=>{p.authorize();throw Error('OWNER_NOT_EMPTY')}
  await assert.rejects(f.submit(first),/OWNER_NOT_EMPTY/)
  assert.equal((await f.show()).lead,null)
  assert.equal(f.sent.length,0)
  assert.equal(f.created.length,0)
  assert.equal((await f.rpc('list')).runs.length,0)
})
test('a pending discussion is cancelled together with its round, amendments do not interrupt a dispatched turn',async t=>{
  const f=setup(t)
  await f.submit(first)
  await f.tick()
  const a=f.sent[0]
  const req=await f.submit('后面的任务都不要改接口')
  assert.deepEqual(req.run.instructions,['后面的任务都不要改接口'])
  assert.equal(req.run.phase,'running')
  await f.submit('先讨论 L1 怎么做')
  assert.equal(f.health().unsettled,2)
  const stopped=await f.submit('停止本轮')
  assert.equal(stopped.run.phase,'stopping')
  assert.equal(f.health().unsettled,1)
  f.outcomes.set(a.id,{status:'cancelled'})
  assert.equal((await f.tick()).phase,'cancelled')
  assert.equal(f.health().unsettled,0)
  assert.equal(f.sent.length,1)
})
