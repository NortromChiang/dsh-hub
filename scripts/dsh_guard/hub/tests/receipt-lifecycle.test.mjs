import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp, realpath, rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import test from 'node:test'

const source=resolve(process.env.DSH_GUARD_SOURCE,process.env.DSH_GUARD_ROLE==='linux'?'history-web':'history-mac','src')
const {createCrossProvider}=await import(join(source,'cross-provider.mjs'))
const {planService}=await import(join(source,'plan-review.mjs'))
const {openCrossStore}=await import(join(source,'cross-store.mjs'))
const {installWorktreeAccess}=await import(join(source,'worktree-access.mjs'))
const {projectTaskLookup}=await import(join(source,'task-identity.mjs'))

async function fixture(t){
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'receipt-replay-')))
  const id=randomUUID(),project={projectId:'p',workspaceId:'w',hostId:'h',roots:[cwd],
    crossProvider:{codex:{model:'test'},antigravity:{model:'ag'}}}
  const ws={path:cwd,id:'w',sessionIds:[id]}, events=[], usage=[]
  const binding={sessionId:id,entryKey:'entry',projectId:'p',workspaceId:'w',hostId:'h',cwd,
    nativeSessionId:'native',model:'test',adapterId:'codex',accountScope:'acct',storeId:'store'}
  const mock={id:'native-turn',status:'interrupted'}
  const adapter={hint:{vendor:'codex'},async identity(){return {hostId:'h',accountScope:'acct',storeId:'store'}},
    async verifyContinuation(){return {mode:'continue',confirmed:mock}},
    async readPage(entry,{turnId}){return {items:[{turnId,item:{type:'userMessage'}},{turnId,item:{type:'agentMessage',text:'只有这轮的回答'}}]}}}
  const configured={projects:[project],sources:[{adapter}],importStatePath:join(cwd,'state')}
  const agent={status:'idle',inbox:{},session:{snapshotEvents:()=>events}}
  const persistence={async open(){return {header:{id,cwd},async read(i,n){return {events:(persistence.written??events).slice(i,i+n)}},close(){}}}}
  const choice={adapterId:'codex',providerSessionId:'native',modelId:'test'}
  const services={codingNsSidechat:{inspect:()=>choice,askSubscription(){},prepareHandoff:()=>true},
    agents:{get:()=>agent},crossUsage:{record:e=>usage.push(e)}}
  const get=key=>services[key]
  const cfg={configured,binding:{inspect:()=>binding},importer:{sideScope:()=>({projectId:'p',entryKey:'entry'}),verifyContinuation:()=>true},
    persistence,getWorkspace:()=>ws,isLocal:()=>true,getService:get,hasActivity:()=>false}
  let cross,plans
  function restart(){
    cross?.close()
    cross=createCrossProvider(cfg)
    services.historyImport={crossProvider:cross}
    plans=planService({get,sessionPersistence:persistence,on(){}},configured,cfg.getWorkspace,cfg.isLocal)
  }
  restart()
  t.after(async()=>{cross.close();await rm(cwd,{recursive:true,force:true})})
  const emit=(type,data)=>events.push({type,data,seq:events.length})
  const dispatchContext={dshTurn:1,dshStartSeq:1,dshMessageId:'message',rpcId:'correlation'}
  const base={sessionId:id,adapterId:'codex',cwd,epoch:0,modelId:'test',dispatchContext}
  const req=(action,body={})=>cross.request({...base,action,requestId:randomUUID(),...body},new AbortController().signal)
  const plan=(body={})=>plans({action:'plan-review',sessionId:id,refresh:true,...body})
  return {cfg,id,cwd,events,usage,services,agent,base,get cross(){return cross},restart,emit,req,plan,choice,mock}
}

const native={nativeSessionId:'native',nativeTurnId:'native-turn'}
function accepted(run){
  run.native({kind:'preparing'})
  run.native({kind:'dispatching',nativeSessionId:'native'})
  run.native({kind:'accepted',...native})
}
test('ordinary writer stays busy across steps, ignores false cancel, exact restart recovery never meters twice',async t=>{
  const f=await fixture(t)
  f.emit('turn/start',{turn:1})
  const run=f.cross.ordinary(f.base)
  accepted(run)
  run.observe({type:'question-request'})
  assert.equal(f.cross.recovery()[f.id].mainPhase,'waiting-input')
  run.observe({type:'step-boundary'})
  assert.throws(()=>f.cross.ordinary(f.base))
  run.native({kind:'stopping'})
  assert.equal(f.cross.recovery()[f.id].mainPhase,'stopping')
  run.observe({type:'usage',inputTokens:20})
  run.observe({type:'finish',reason:'cancel'})
  run.native({kind:'terminal',...native,nativeTurnId:'old',outcome:'cancel'})
  run.close()
  f.emit('turn/end',{turn:1,reason:{kind:'aborted'}})
  f.restart()
  const pending=f.cross.recovery()[f.id]
  assert.equal(pending.mainPhase,'uncertain')
  assert.equal(pending.rpcId,'correlation')
  assert.equal(f.cross.receipt(f.id,{dshMessageId:'message'}).requestId,pending.requestId)
  assert.throws(()=>f.cross.ordinary(f.base))
  f.mock.id='other'
  assert.equal((await f.req('cross-recheck')).pending,true)
  f.mock.id=native.nativeTurnId
  assert.equal((await f.req('cross-recheck')).pending,false)
  assert.equal(f.cross.receipt(f.id,{rpcId:'correlation'}).phase,'cancelled')
  assert.deepEqual(f.cross.receipts(),[])
  assert.deepEqual(f.usage,[])
})
test('not dispatched and known native failure release writer, unfinished tool and unrelated result do not',async t=>{
  const f=await fixture(t)
  const aborted=await f.cross.begin(f.base)
  aborted.native({kind:'preparing'})
  aborted.observe({type:'session-binding',providerSessionId:'native'})
  aborted.close()
  assert.equal(f.cross.receipt(f.id,aborted.requestId).phase,'not-dispatched')
  assert.equal(f.usage.length,0)
  const stopped=await f.cross.begin(f.base)
  accepted(stopped)
  stopped.native({kind:'terminal',...native,outcome:'error'})
  stopped.observe({type:'finish',reason:'cancel'})
  stopped.close()
  assert.equal(f.cross.receipt(f.id,stopped.requestId).phase,'failed')
  assert.equal(f.usage.length,1)
  const run=await f.cross.begin(f.base)
  accepted(run)
  run.observe({type:'tool-event',status:'started',callId:'read'})
  run.observe({type:'tool-event',status:'completed',callId:'other'})
  run.native({kind:'terminal',...native,outcome:'cancel'})
  run.close()
  f.restart()
  assert.equal(f.cross.receipt(f.id,run.requestId).phase,'uncertain')
  assert.equal(f.usage.length,1)
  assert.equal((await f.req('cross-recheck')).pending,true)
})
test('late exact terminal settles a lost stream only once, no pretend reply',async t=>{
  const f=await fixture(t), run=await f.cross.begin(f.base)
  accepted(run)
  run.close()
  assert.equal(f.cross.receipt(f.id,run.requestId).phase,'uncertain')
  run.native({kind:'terminal',...native,outcome:'completed'})
  run.native({kind:'terminal',...native,outcome:'completed'})
  assert.equal(f.cross.receipt(f.id,run.requestId).phase,'completed')
  assert.equal(f.usage.length,1)
})
test('Codex side explicit failure is final, uncertain side cannot be freed, exact side ID can recover',async t=>{
  const f=await fixture(t)
  f.emit('turn/start',{turn:1})
  f.emit('user/message',{role:'user',content:[{type:'text',text:'开始'}]})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  let failure=true
  f.services.codingNsSidechat.askSubscription=async({onNativeReceipt:record})=>{
    const ids={nativeSessionId:'side',nativeTurnId:'native-turn'}
    record({kind:'preparing'})
    record({kind:'dispatching',...ids})
    record({kind:'accepted',...ids})
    if(failure)record({kind:'terminal',...ids,outcome:'error'})
    throw Error('lost')
  }
  const ask=sideRevision=>f.req('cross-ask',{sideRevision,follow:true,target:'codex',model:'test',question:'只核对'})
  await assert.rejects(ask(0),/lost/)
  assert.equal((await f.req('cross-side')).sideTurns.at(-1)?.status,'error')
  failure=false
  await assert.rejects(ask(1))
  f.restart()
  const row=(await f.req('cross-side')).sidePending
  assert.equal(row.releasable,false)
  await assert.rejects(f.req('cross-resolve-side',{requestId:row.requestId,sideRevision:2,acknowledge:true}))
  f.mock.id='another'
  assert.equal((await f.req('cross-recheck',{role:'side'})).pending,true)
  f.mock.id='native-turn'
  f.mock.status='completed'
  assert.equal((await f.req('cross-recheck',{role:'side'})).pending,false)
  assert.equal((await f.req('cross-side')).sideTurns.at(-1)?.text,'只有这轮的回答')
  assert.equal(f.usage.length,2)
})
test('reopening a dead preparing claim proves no dispatch, never idles a dispatching claim',async t=>{
  const f=await fixture(t)
  const store=openCrossStore(join(f.cwd,'cross-provider.sqlite'))
  const evt={requestId:randomUUID(),taskId:f.id,status:'unknown',authoritative:true,processId:2147483647,epoch:0,role:'main',phase:'preparing'}
  store.start(evt)
  f.restart()
  assert.equal(f.cross.receipt(f.id,evt.requestId).phase,'not-dispatched')
  evt.requestId=randomUUID(); evt.phase='dispatching'; evt.dispatched=true
  store.start(evt)
  store.close()
  f.restart()
  assert.equal(f.cross.receipt(f.id,evt.requestId).phase,'uncertain')
})

function planned(f,{source=true,body='1. 检查，不部署。',other=false}={}){
  f.emit('plan/mode',{active:true})
  f.emit('turn/start',{turn:1})
  const run=f.cross.ordinary({...f.base,plan:true})
  accepted(run)
  if(source)run.native({kind:'plan',...native,itemId:'item',markdown:other?'不同正文':body})
  run.native({kind:'terminal',...native,outcome:'completed'})
  run.close()
  const text='\n<proposed_plan>\n'+body+'\n</proposed_plan>\n'
  f.emit('assistant/message',{turn:1,message:{content:[{type:'text',text}]}})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
}
test('ordinary tags and source mismatch cannot authorize plan execution',async t=>{
  for(const options of [{source:false},{other:true}]){
    const f=await fixture(t)
    planned(f,options)
    const {plan}=await f.plan()
    assert.equal(plan.actionable,false)
    assert.ok(plan.markdown)
    await assert.rejects(f.plan({op:'claim',submissionId:randomUUID(),hash:plan.hash,mode:'execute'}))
  }
})
test('Plan claim is exclusive across views and recovers exact operation after exit/restart; new turn revokes',async t=>{
  const f=await fixture(t)
  planned(f)
  const {plan}=await f.plan()
  assert.equal(plan.actionable,true)
  const claim=()=>f.plan({op:'claim',submissionId:randomUUID(),hash:plan.hash,mode:'execute'})
  const results=await Promise.allSettled([claim(),claim()])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const {submissionId,text}=results.find(r=>r.status==='fulfilled').value.claim
  const verify=()=>f.plan({op:'verify',submissionId,text})
  await assert.rejects(verify())
  f.emit('plan/mode',{active:false})
  f.restart()
  assert.equal((await f.plan()).plan.claim.text,text)
  await assert.rejects(f.plan({op:'verify',submissionId,text:text+'x'}))
  assert.equal((await verify()).authorized,true)
  f.agent.inbox.nextTurn=['waiting']
  await assert.rejects(verify())
  f.agent.inbox.nextTurn=[]
  f.choice.providerSessionId='another-thread'
  await assert.rejects(verify())
  f.choice.providerSessionId='native'
  f.emit('turn/start',{turn:2})
  await assert.rejects(verify())
})
test('revision can only continue the exact claimed text in active Plan',async t=>{
  const f=await fixture(t)
  planned(f)
  const {plan}=await f.plan()
  const {claim}=await f.plan({op:'claim',submissionId:randomUUID(),hash:plan.hash,mode:'revise',feedback:'只读'})
  const verify=()=>f.plan({op:'verify',submissionId:claim.submissionId,text:claim.text})
  assert.equal((await verify()).authorized,true)
  f.emit('plan/mode',{active:false})
  await assert.rejects(verify())
})

test('bound session keeps its header while main, Plan, side and handoff use the same checkout',async t=>{
  const f=await fixture(t)
  const root=join(f.cwd,'second')
  let valid=true
  f.cfg.binding.inspect=()=>null
  f.cfg.importer.protectsSession=()=>false
  f.cfg.importer.sideScope=()=>null
  f.cfg.configured.sources.push({adapter:{hint:{vendor:'agy'},async identity(){return {hostId:'h',accountScope:'b',storeId:'ag'}}}})
  f.choice.cwd=root
  Object.assign(f.services.historyImport,{hasWorktree:id=>id===f.id,
    async executionRoot(id,path){
      assert.equal(path,f.cwd)
      assert.equal(id,f.id)
      if(!valid)throw Error('tree unavailable')
      return root
    }})
  f.emit('plan/mode',{active:true})
  f.emit('turn/start',{turn:1})
  await assert.rejects(f.cross.ordinary(f.base))
  const run=await f.cross.ordinary({...f.base,cwd:root,plan:true})
  accepted(run)
  const markdown='工作树中的计划'
  run.native({kind:'plan',...native,itemId:'plan',markdown})
  run.native({kind:'terminal',...native,outcome:'completed'})
  run.close()
  f.emit('user/message',{role:'user',content:[{type:'text',text:'task'}]})
  f.emit('assistant/message',{turn:1,message:{content:[{type:'text',text:'<proposed_plan>\n'+markdown+'\n</proposed_plan>'}]}})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  const {plan}=await f.plan()
  assert.ok(plan.actionable)
  let calls=0
  f.services.codingNsSidechat.askSubscription=async({target,verifyExecutionRoot,onNativeReceipt:r})=>{
    assert.equal(target.cwd,root)
    await verifyExecutionRoot()
    calls++
    const ids={nativeSessionId:'side-thread',nativeTurnId:'side-turn'}
    for(const kind of ['dispatching','accepted','terminal'])r({kind,...ids,outcome:'completed'})
    return {...ids,text:'done'}
  }
  const side=()=>f.req('cross-ask',{target:'codex',model:'test',permission:'full-access',follow:true,question:'who'})
  assert.equal((await side()).text,'done')
  valid=false
  await assert.rejects(side())
  await assert.rejects(f.plan({op:'claim',submissionId:randomUUID(),hash:plan.hash,mode:'execute'}))
  await assert.rejects(f.cross.ordinary({...f.base,cwd:root}))
  await assert.rejects(f.req('cross-handoff',{target:'antigravity'}))
  assert.equal(calls,1)
  valid=true
  f.services.codingNsSidechat.select=()=>{}
  f.services.codingNsSidechat.inspect=()=>f.choice
  f.services.agents.get=()=>undefined
  const moved=await f.req('cross-schedule',{target:'antigravity',model:'ag'})
  assert.equal(moved.owner,'antigravity')
  assert.equal(f.cross.route(f.id).cwd,root)
  await assert.rejects(f.plan({op:'claim',submissionId:randomUUID(),hash:plan.hash,mode:'execute'}))
  const identity={vendor:'codex',origin:'codex-local',hostId:'h',accountScope:'acct',storeId:'store'}
  const entry={nativeId:'side-thread',cwd:root,accountScope:'acct'}
  const lookup=path=>projectTaskLookup(f.cfg.configured.projects[0],{
    workspace:f.cfg.getWorkspace(),provider:f.services.codingNsSidechat,importer:f.cfg.importer,crossProvider:f.cross,worktreePath:()=>path})
  assert.deepEqual(lookup(root)(identity,entry),{taskRole:'side',ownerSessionId:f.id})
  for(const path of [undefined,null,'/other'])assert.equal(lookup(path)(identity,entry),undefined)
  assert.equal(lookup(root)(identity,{...entry,cwd:f.cwd}),undefined)
})

test('native directory, terminal, DeepSeek side and cold file panel guard against fallback and replacement',async()=>{
  const root='/workspace',cwd='/worktree'
  const agent={session:{id:'one',header:{id:'one',cwd:root}}}
  let selected=root,available=true,live=true,resolveFile
  const events={}
  const services={
    historyImport:{hasWorktree:id=>id==='one',executionRoot:async(id,path)=>{
      assert.equal(id,'one')
      assert.equal(path,root)
      if(!available)throw Error('worktree replaced')
      return cwd
    }},
    sessions:{get:()=>live?agent.session:undefined},sessionPersistence:{stat:async()=>agent.session},
    workingDirectory:{get:()=>selected,host:()=>undefined},
  }
  const ctx={get:k=>services[k],on:(key,fn)=>{events[key]=fn},inject:(_,fn)=>fn({
    typert:{lookups:{configure:(key,lookup)=>{assert.equal(key,'workspaceFileScope');resolveFile=lookup}}},
    workspaceFiles:{scopeOf:async id=>({sessionId:id,workspaceRoot:live?selected:root})},
  })}
  installWorktreeAccess(ctx)
  const directory=(path,next=()=>assert.fail('must never call fallback'))=>events['working-directory/access']({agent,path},next)
  await assert.rejects(directory(null))
  await assert.rejects(directory(root))
  assert.equal(await directory(cwd,async()=>selected=cwd),cwd)
  assert.equal(await directory(null),cwd)
  assert.equal((await resolveFile('one')).workspaceRoot,cwd)
  assert.equal(await events['agent/pre-step']({agent},()=>true),true)
  const side={session:{id:'side',header:{origin:'side',parentSession:'one',cwd}}}
  assert.equal(await events['agent/pre-step']({agent:side},()=>true),true)
  live=false
  assert.equal((await resolveFile('one')).workspaceRoot,cwd)
  assert.equal((await resolveFile('unbound')).workspaceRoot,root)
  available=false
  await assert.rejects(directory(null))
  await assert.rejects(resolveFile('one'))
  for(const task of [agent,side])assert.deepEqual(await events['agent/pre-step']({agent:task},()=>assert.fail()),{kind:'reject'})
  assert.equal(selected,cwd)
})

test('two revisions retain their own previews and provenance; only the latest is executable',async t=>{
  const f=await fixture(t)
  f.emit('plan/mode',{active:true})
  const versions=[]
  for(let turn=1;turn<=3;turn++){
    const dispatchContext={dshTurn:turn,dshStartSeq:f.events.length}
    const ids={nativeSessionId:'native',nativeTurnId:'turn-'+turn},markdown='原文版本 '+turn
    f.emit('turn/start',{turn})
    const run=f.cross.ordinary({...f.base,plan:true,dispatchContext})
    run.native({kind:'dispatching',...ids})
    run.native({kind:'accepted',...ids})
    run.native({kind:'plan',...ids,itemId:'item-'+turn,markdown})
    run.native({kind:'terminal',...ids,outcome:'completed'})
    run.close()
    f.emit('assistant/message',{turn,message:{content:[{type:'text',text:'<proposed_plan>\n'+markdown+'\n</proposed_plan>'}]}})
    f.emit('turn/end',{turn,reason:{kind:'completed'}})
    const {plan}=await f.plan()
    assert.ok(plan.actionable)
    assert.deepEqual(plan.versions,versions.map(v=>v.turn))
    versions.push(plan)
    if(turn<3) {
      const {claim}=await f.plan({op:'claim',submissionId:randomUUID(),mode:'revise',feedback:'继续修改',hash:plan.hash})
      assert.deepEqual(await f.plan({op:'verify',submissionId:claim.submissionId,text:claim.text}),{authorized:true})
    }
  }
  f.restart()
  for (const plan of versions){
    const {plan:copy}=await f.plan({version:plan.turn})
    assert.equal(copy.markdown,plan.markdown)
    assert.equal(copy.hash,plan.hash)
    assert.equal(copy.historical,true)
    assert.equal(copy.actionable,false)
    assert.equal(copy.claim,undefined)
    if (plan.turn<3)await assert.rejects(f.plan({op:'claim',submissionId:randomUUID(),mode:'execute',hash:plan.hash}))
  }
  for (const version of [-1,99,'../../foo'])await assert.rejects(f.plan({version}))
  const hash=versions.at(-1).hash
  for (const event of ['approval/request','user-questions/request']){
    f.services.typertGateway={getPendingRemoteEvents:()=>[{event,agentId:f.id}]}
    await assert.rejects(f.plan({op:'claim',submissionId:randomUUID(),mode:'execute',hash}))
  }
  f.services.typertGateway={getPendingRemoteEvents:()=>[]}
  const {claim}=await f.plan({op:'claim',submissionId:randomUUID(),mode:'execute',hash})
  assert.ok(claim.text.includes(versions.at(-1).path))
  f.emit('plan/mode',{active:false})
  f.emit('plan/mode',{active:true})
  f.emit('plan/mode',{active:false})
  await assert.rejects(f.plan({op:'verify',submissionId:claim.submissionId,text:claim.text}))
})

test('late evidence for an earlier steer is never the terminal of the replacement',async t=>{
  const f=await fixture(t)
  const run=f.cross.ordinary(f.base)
  accepted(run)
  run.native({kind:'terminal',...native,outcome:'completed'})
  run.native({kind:'accepted',...native,nativeTurnId:'new-turn',replaces:native.nativeTurnId})
  run.native({kind:'terminal',...native,outcome:'completed'})
  run.close()
  assert.equal(f.cross.recovery()[f.id].mainPhase,'uncertain')
  run.native({kind:'terminal',...native,nativeTurnId:'new-turn',outcome:'cancel'})
  assert.equal(f.cross.receipt(f.id,{rpcId:'correlation'}).phase,'cancelled')
  assert.deepEqual(f.usage,[])
})

test('the one rc4 Plan off notice survives the claimed execution; lookalikes or queued prompts block it',async t=>{
  const f=await fixture(t)
  planned(f)
  const text='The user switched this session back to the default mode.'
  const notice={role:'user',source:{kind:'plan-mode',form:'notice',summary:text},content:[{type:'text',text}]}
  const {plan}=await f.plan()
  const submissionId=randomUUID()
  const claim=()=>f.plan({op:'claim',hash:plan.hash,mode:'execute',submissionId})
  f.agent.inbox.nextStep=[notice]
  await assert.rejects(claim())
  f.agent.inbox.nextStep=[]
  const {claim:request}=await claim()
  f.emit('plan/mode',{active:false})
  const verify=()=>f.plan({op:'verify',submissionId,text:request.text})
  f.agent.inbox.nextStep=[notice]
  assert.deepEqual(await verify(),{authorized:true})
  assert.deepEqual((await f.plan({op:'check',submissionId})),{active:false})
  assert.equal(f.agent.inbox.nextStep[0],notice)
  for (const queue of [[{...notice,source:{kind:'user'}}],[notice,notice],[{...notice,content:[{type:'text',text:'other'}]}]]){
    f.agent.inbox.nextStep=queue
    await assert.rejects(verify())
  }
})

test('DeepSeek handoff correlates DSH message and RPC across requests, waits for the containing turn to end',async t=>{
  const f=await fixture(t)
  f.cfg.configured.projects[0].crossProvider.deepseek={model:'native',provider:'deepseek-official',accountScope:'d'}
  f.services.codingNsSidechat.supportsNative=true
  f.services.codingNsSidechat.select=()=>{}
  f.services.crossDeepSeek={ask(){},async *run({observe}){
    observe({type:'finish',reason:'stop'})
    yield {type:'finish',reason:{kind:'tool-calls'}}
  }}
  f.emit('turn/start',{turn:1})
  f.emit('user/message',{id:'prior',source:{kind:'user',rpcId:'wrong'},role:'user',content:[{type:'text',text:'old'}]})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  await f.req('cross-handoff',{target:'deepseek',selected:[1]})
  f.emit('turn/start',{turn:2})
  f.emit('user/message',{id:'message',source:{kind:'user',rpcId:'real'}})
  f.emit('user/message',{id:'internal',source:{kind:'runtime-context'}})
  const options={provider:'deepseek-official',model:'native',signal:new AbortController().signal}
  await Array.fromAsync(f.cross.streamNative({sessionId:f.id,events:f.events,options}))
  const read=()=>f.cross.receipt(f.id,{rpcId:'real'})
  assert.equal(read().dshMessageId,'message')
  assert.equal(read().dshTurn,2)
  assert.equal(read().phase,'running')
  assert.equal(read().requestPhase,'completed')
  assert.equal(f.cross.receipt(f.id,{rpcId:'wrong'}),null)
  f.emit('turn/end',{turn:2,reason:{kind:'aborted'}})
  assert.equal(read().phase,'cancelled')
  f.emit('turn/start',{turn:3})
  f.emit('turn/end',{turn:3,reason:{kind:'completed'}})
  assert.equal(read().phase,'cancelled')
  assert.equal(f.usage.length,1)
})

test('flushes live session before first hot card, requires durable Plan exit before verification',async t=>{
  const f=await fixture(t)
  let writes=0,delayed=false
  const live=f.agent.session,storage=f.cfg.persistence
  storage.written=[]
  f.services.sessions={get:id=>id===f.id?live:null,flush:async session=>{
    assert.equal(session,live)
    writes++
    if(!delayed)storage.written=f.events.slice()
  }}
  planned(f)
  const {plan}=await f.plan({refresh:false})
  assert.ok(plan.actionable)
  assert.equal(writes,1)
  const submissionId=randomUUID()
  const {claim}=await f.plan({op:'claim',mode:'execute',submissionId,hash:plan.hash})
  delayed=true
  f.services.planMode={selectedActive:()=>false}
  f.emit('plan/mode',{active:false})
  const check=()=>f.plan({op:'check',submissionId,afterExit:true})
  const verify=()=>f.plan({op:'verify',submissionId,text:claim.text})
  assert.equal((await check()).committed,false)
  await assert.rejects(verify())
  delayed=false
  assert.equal((await check()).committed,true)
  assert.deepEqual(await verify(),{authorized:true})
})

test('ordinary writer receipts protect execution while the DSH settlement remains billable once',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises')
  const {DatabaseSync}=await import('node:sqlite')
  const ledger=process.env.DSH_GUARD_ROLE==='linux'?'ledger-web':'ledger-mac'
  const {augmentUsage}=await import(resolve(source,'../../',ledger,'src/ordinary-usage.mjs'))
  const f=await fixture(t)
  const run=f.cross.ordinary(f.base)
  accepted(run)
  run.observe({type:'usage',totalTokens:39})
  run.native({kind:'terminal',...native,outcome:'completed'})
  run.close()
  assert.deepEqual(f.cross.receipts(),[])
  assert.deepEqual(f.usage,[])
  const catalog=join(f.cwd,'catalog'),storage=join(f.cwd,'dsh-home/storages')
  await mkdir(catalog)
  await mkdir(storage,{recursive:true})
  const save=(file,data)=>writeFile(file,JSON.stringify(data),{mode:0o600})
  await save(join(catalog,'config.json'),{hostId:'h',projects:f.cfg.configured.projects})
  await save(join(storage,'workspace.json'),{tables:{workspaces:{w:f.cfg.getWorkspace('w')}}})
  const db=new DatabaseSync(join(catalog,'imports.sqlite'))
  db.exec('CREATE TABLE history_imports(session_id TEXT)')
  db.close()
  // Snapshot the actual writer record, including any uncheckpointed WAL rows.
  const snapshot=new DatabaseSync(join(f.cwd,'cross-provider.sqlite'))
  try{snapshot.prepare('VACUUM INTO ?').run(join(catalog,'cross-provider.sqlite'))}
  finally{snapshot.close()}
  f.emit('turn/start',{turn:1})
  f.emit('assistant/message',{turn:1,step:1,message:{id:'msg',source:{provider:'codingns-cli-codex',model:'test'}},usage:{totalTokens:39}})
  f.emit('turn/end',{turn:1,reason:{kind:'completed'}})
  for(const event of f.events)event.time=Date.now()+event.seq
  const read=raw=>augmentUsage(raw,f.cwd,{persistence:f.cfg.persistence})
  const first=await read({events:[],tasks:[]})
  assert.equal(first.ordinary.unavailable,0)
  assert.deepEqual(first.events.map(e=>e.metrics.total),[39])
  assert.deepEqual((await read(first)).events,first.events)
})
test('Plan exit after acceptance: no raw constraint failure, no replay, bind native idle to the cancelled read-only step', async t=>{
  const f=await fixture(t)
  const a=f.cfg.configured.sources[0].adapter
  a.hint.vendor='agy'
  Object.assign(f.choice,{adapterId:'antigravity',modelId:'ag'})
  f.cfg.importer={protectsSession:()=>false,sideScope:()=>null}
  f.cfg.binding.inspect=()=>null
  f.restart()
  let idle=false, matched=false
  a.checkSegment=async()=>idle
  a.confirmPlanExit=async(target,event,proof)=>matched&&proof.commands[0]==='pwd'&&target.nativeSessionId==='native'
  const server='dsp_'+(await import('node:crypto')).createHash('sha256').update(f.id).digest('hex').slice(0,16)
  f.emit('plan/mode',{active:true})
  f.emit('turn/start',{turn:1})
  f.emit('user/message',{id:'message',role:'user',source:{kind:'user'},content:[{type:'text',text:'ok'}]})
  f.emit('command/run',{name:'plan',args:' off',source:{kind:'user'}})
  f.emit('tool/call',{turn:1,name:'call_mcp_tool',callId:'id',arguments:JSON.stringify({ServerName:server,ToolName:'read_only_command',Arguments:{command:'pwd'}})})
  f.emit('tool/result',{turn:1,message:{toolCallId:'id'}})
  f.emit('plan/mode',{active:false})
  f.emit('turn/end',{turn:1,reason:{kind:'error',error:{code:'ABORTED'}}})
  const input={...f.base,adapterId:'antigravity',modelId:'ag',plan:true}
  const run=f.cross.ordinary(input)
  run.native({kind:'dispatching',nativeSessionId:'native'})
  run.native({kind:'accepted',nativeSessionId:'native'})
  run.observe({type:'tool-event',callId:'id',status:'started'})
  run.observe({type:'tool-event',callId:'id',status:'completed'})
  run.native({kind:'stopping'})
  run.close()
  assert.throws(()=>f.cross.ordinary(input),/核对主回执/)
  assert.equal((await f.req('cross-recheck')).pending,true)
  idle=true
  assert.equal((await f.req('cross-recheck')).pending,true)
  matched=true
  const safe=f.events[4].data.arguments
  f.events[4].data.arguments='{}'
  assert.equal((await f.req('cross-recheck')).pending,true)
  f.events[4].data.arguments=safe
  assert.equal((await f.req('cross-recheck')).status,'cancel')
  f.restart()
  assert.equal(f.cross.receipt(f.id,{latest:true}).phase,'cancelled')
  f.cross.ordinary({...input,plan:false}).close()
  assert.equal(f.usage.length,0)
})
test('interrupted desktop getter must have a matching native abort, never treat arbitrary javascript as a getter',async t=>{
  const f=await fixture(t), a=f.cfg.configured.sources[0].adapter
  f.emit('session/start',{})
  f.emit('turn/start',{turn:1})
  const callId='call_desktop'
  f.emit('user/message',{id:'message'})
  f.emit('tool/call',{turn:1,callId,name:'cua_repl.js',arguments:JSON.stringify({code:"var chrome = await cua.getApp('com.google.Chrome');"})})
  f.emit('tool/result',{turn:1,message:{toolCallId:callId,isError:true}})
  f.emit('turn/end',{turn:1,reason:{kind:'aborted'}})
  f.emit('turn/start',{turn:2})
  f.emit('turn/end',{turn:2,reason:{kind:'error'}})
  const run=await f.cross.begin(f.base)
  accepted(run)
  run.observe({type:'tool-event',status:'running',toolName:'cua_repl.js',input:JSON.stringify({code:"var chrome = await cua.getApp('com.google.Chrome');"}),callId})
  run.native({kind:'stopping'})
  run.native({kind:'terminal',...native,outcome:'cancel'})
  run.close()
  f.restart()
  a.verifyContinuation=async e=>({mode:'continue',confirmed:{...f.mock,desktopAbort:e.confirmDesktop}})
  f.mock.id='wrong'
  assert.equal((await f.req('cross-recheck')).pending,true)
  f.mock.id=native.nativeTurnId
  assert.equal((await f.req('cross-recheck')).status,'cancel')
  const {desktopGetter}=await import(join(source,'stop-proof.mjs'))
  assert.equal(desktopGetter("await cua.getApp('x'); await doMore()"),false)
  assert.equal(desktopGetter("await cua.getState();"),true)
})
test('only an exact cancelled Codex receipt resolves the corresponding uncertain schedule, including after another turn', async t=>{
  const {closeInterruptedSchedule}=await import(join(source,'stop-proof.mjs'))
  const {DatabaseSync}=await import('node:sqlite')
  const {chmodSync}=await import('node:fs')
  const f=await fixture(t)
  const file=join(f.cwd,'automatic-turns.sqlite')
  const db=new DatabaseSync(file)
  t.after(()=>db.close())
  chmodSync(file,0o600)
  db.exec('CREATE TABLE automatic_turns(key, batch, dshSessionId,hostId,adapterId,nativeSessionId,dshMessageId,dshTurn,nativeTurnId,eventKind,occurrence,eventId,promptDigest,phase)')
  const insert=db.prepare("INSERT INTO automatic_turns VALUES (?, ?, ?, 'h', 'codex', 'n', ?, 1, 't', 'schedule', ?, 'job', 'digest', 'uncertain')")
  insert.run('a','batch',f.id,'msg','today')
  insert.run('b','another',f.id,'new','tomorrow')
  const rows=()=>db.prepare('SELECT * FROM automatic_turns ORDER BY key').all()
  const run={taskId:f.id,hostId:'h',role:'main',adapterId:'codex',accepted:true,authoritative:true,
    dshMessageId:'msg',dshTurn:1,nativeTurnId:'t',nativeSessionId:'n',nativeOutcome:'cancel',status:'cancel',openTools:0}
  for(const change of [{nativeTurnId:'old'},{openTools:1},{dshTurn:2},{conflict:true},{status:'unknown'},{dshMessageId:'other'}])
    assert.equal(closeInterruptedSchedule(file,rows(),{...run,...change}),0)
  assert.equal(closeInterruptedSchedule(file,rows(),run),1)
  assert.deepEqual(rows().map(x=>x.phase),['cancel','uncertain'])
  assert.equal(closeInterruptedSchedule(file,rows(),run),0)
  f.services.codingNsAutomaticReceipts={list:rows}
  assert.equal((await f.req('cross-recheck')).pending,true)
})
