import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {nativeDriver} from '../src/native-driver.mjs'
import {normalize} from '../src/plan.mjs'
import {teamEngine} from '../src/team-engine.mjs'
import {settle} from '../src/team-mailbox.mjs'

const agy = {provider:'agy',model:'Gemini Neon',effort:'xhigh'}
const codex = {provider:'codex',model:'GPT-6.2 Sol',effort:'ultra'}
const deepseek = {provider:'deepseek',model:'DeepSeek V4.1 Flash',effort:'max'}
const sessionId = 'session-b1c761be-4389-45df-87db-a501cdff0af5'
const requestId = 'workflow-request'
const workspace = {id:'w',path:'/fixture',sessionIds:[]}
const prompt = '工作流校验'
const content = text => [{type:'text',text}]
const user = (rpcId=requestId,text=prompt) => ({role:'user',id:'m-' + rpcId,source:{kind:'user',rpcId},content:content(text)})

// Reproduce rc.4 event envelopes, including mixed context and multiple
// backwards pages. This fixture has no network, model or filesystem access.
function setup(binding = agy) {
  const events = [], calls = []
  const state = {active:true,running:false,queue:[],pendingInput:[]}
  const project = structuredClone(workspace)
  const catalog = {
    codex:{officialSubscription:true,groups:[{models:[{id:'gpt-6.2-sol',efforts:['ultra']}]}]},
    antigravity:{groups:[{models:[{id:'gemini-4-neon',name:'Gemini 4 Neon',efforts:['high','xhigh']}]}]},
  }
  const selection = {}, saved = {}
  const agent = {id:sessionId,session:{seq:0,header:{cwd:project.path}},
    status:'idle',model:{current:()=>selection}}
  const emit = (type,data) => events.push({type,data,seq:agent.session.seq++})
  const ctl = {
    agents:{resolveAgent:async id => id === sessionId ? {agent} : {error:new Error('not found')}},
    async create({workspaceId}) {
      calls.push('create')
      assert.equal(workspaceId,project.id)
      project.sessionIds.push(sessionId)
      return {sessionId}
    },
    async rename(input) { calls.push('rename'); emit('session/title', input) },
    selectModel() { assert.fail('global selection') },
    async prompt(input, signal) {
      signal.throwIfAborted()
      calls.push('prompt')
      assert.equal(input.mode,'queue')
      assert.equal(input.sessionId,sessionId)
      assert.deepEqual(input.content,content(prompt))
      const m = user(input.requestId)
      state.queue.push({id:m.id,placement:'queued',rpcId:input.requestId,content:m.content})
      emit('agent/inbox/spliced',{target:'next-turn',start:0,inserted:[m]})
      return {accepted:true}
    },
    async state({sessionId:id},signal) {
      assert.equal(id,sessionId)
      signal.throwIfAborted()
      return {...structuredClone(state),cursor:events.length-1}
    },
    async events({beforeSeq,throughSeq,address},signal) {
      signal.throwIfAborted()
      assert.deepEqual(address,{kind:'session',sessionId})
      const first = Math.max(0,beforeSeq-3)
      return {cursor:throughSeq,hasMore:first>0,records:events.slice(first,beforeSeq).map(event=>({type:'event',event}))}
    },
    cancel(input) { calls.push('cancel'); assert.deepEqual(input,{sessionId}); return {accepted:true} },
  }
  const services = {
    sessionController:ctl,agents:{get:id=>id===sessionId ? agent : undefined},
    workspaceRegistry:{archivedSessionIds:[],get:id=>id===project.id ? project : undefined,list:()=>[project]},
    codingNsSidechat:{models:async id=>catalog[id],inspect:()=>saved,busy:()=>false},
    codingNsSessionModels:{
      version:1,
      track(id) { assert.equal(id,sessionId); calls.push('track') },
      async select(input, authorize) {
        calls.push('select')
        assert.equal(input.workspaceId,project.id)
        assert.equal(input.workspacePath,project.path)
        assert.equal(input.sessionId,sessionId)
        authorize()
        const {adapterId,modelId,effortId} = input
        const dsh = adapterId === 'dsh'
        const provider = dsh ? 'deepseek-account' : 'codingns-cli-' + adapterId
        Object.assign(selection,{provider,model:modelId,...(dsh?{reasoningEffort:effortId}:{})})
        Object.assign(saved,{adapterId,modelId,effortId,...(dsh?{providerId:provider}:{})})
        emit('model/selection',{...selection})
        return {...saved}
      }
    },
    deepseekAccount:{getState:async()=>({status:'credential-stored'}),getDeviceIdentity:async()=>({userId:'fixture'})},
    llm:{listModels:async()=>[{id:'deepseek-v4.1-flash'}],resolveCallConfig:async options=>options},
  }
  const ctx = {get:key=>services[key]}
  const d = nativeDriver(ctx)
  const create = () => d.create({workspaceId:project.id,title:'测试 · 设计',binding})
  const send = () => d.send({sessionId,requestId,prompt,binding})
  const inspect = () => d.inspect(sessionId,requestId,binding)
  function begin(rpcId=requestId, turn=1) {
    state.queue = []
    state.running = true
    agent.status = 'running'
    emit('turn/start',{turn})
    emit('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]})
    emit('step/start',{turn,step:1})
    emit('user/message',user(rpcId))
    emit('user/message',{source:{kind:'runtime-context'},content:content('ignored')})
    emit('request/header',{header:{config:{...selection}}})
  }
  function answer(text='完成',turn=1) {
    emit('assistant/message',{turn,step:1,message:{source:{kind:'model',...selection},
      content:[{type:'reasoning',text:'private'},...content(text)]}})
  }
  function end(kind='completed',turn=1) {
    emit('turn/end',{turn,reason:{kind}})
    state.running = false
    agent.status = 'idle'
  }
  return {d,ctx,project,services,ctl,calls,selection,saved,state,agent,catalog,events,create,send,inspect,emit,begin,answer,end}
}

test('cold restart tracks the pinned selection before loading and rejects stale or unobservable targets',async()=>{
  const {d,create,services,ctl,calls,agent,saved,state}=setup()
  await create()
  const binding={...agy,model:'gemini-4-neon'}
  const attach=()=>d.attach({workspaceId:'w',path:'/fixture',sessionId,binding})
  let loaded
  services.agents.get=()=>loaded
  ctl.agents.resolveAgent=async id=>{
    assert.equal(id,sessionId)
    assert.equal(calls.at(-1),'track')
    calls.push('resolve')
    loaded=agent
    return {agent}
  }
  calls.length=0
  await attach()
  assert.deepEqual(calls,['track','resolve'])
  assert.equal(await d.idle(sessionId,true),true)
  state.queue=null
  await assert.rejects(d.idle(sessionId,true),{code:'STATE_UNAVAILABLE'})
  saved.effortId='high'
  await assert.rejects(attach(),{code:'BINDING_CHANGED'})
  ctl.agents.resolveAgent=async()=>({agent:{...agent,id:'wrong'}})
  await assert.rejects(attach(),{code:'SESSION_UNAVAILABLE'})
  services.workspaceRegistry.archivedSessionIds.push(sessionId)
  await assert.rejects(attach(),{code:'WORKSPACE_CHANGED'})
  assert.ok(calls.every(x=>['track','resolve'].includes(x)))
})

function ownerWindow(binding=agy) {
  const f=setup(binding)
  f.project.sessionIds.push(sessionId)
  for (const type of ['permission/preset','sandbox/mode','approval/policy']) f.emit(type,{})
  const address = {sessionId,workspaceId:f.project.id}
  const bind = () => f.d.ownerState({...address,binding,bind:true})
  const resume = expected => nativeDriver(f.ctx).ownerState({...address,binding,expected})
  const send = (ownerState,id=requestId) => nativeDriver(f.ctx).send({sessionId,requestId:id,prompt,binding,
    previousRequestId:ownerState.lastRequestId,ownerState})
  const inspect = (ownerState,id=requestId) => nativeDriver(f.ctx).inspect(sessionId,id,binding,prompt,ownerState)
  function complete(id=requestId,turn=1) {
    f.begin(id,turn)
    if (binding !== deepseek) f.saved.providerSessionId ??= 'private-native-thread'
    f.answer('结论',turn)
    f.end('completed',turn)
  }
  return {...f,address,bind,resume,send,inspect,complete}
}

for (const [binding,model] of [[agy,'gemini-4-neon'],[codex,'gpt-6.2-sol'],[deepseek,'deepseek-v4.1-flash']]) {
  test(binding.provider+' owner uses the original window and one native context across restarts and rounds',async()=>{
    const f=ownerWindow(binding)
    const blank=await f.d.ownerState({...f.address,binding})
    assert.deepEqual(blank,{cursor:2,lastRequestId:null,nativeHash:null})
    assert.deepEqual(f.calls,[])
    const first=await f.bind()
    assert.deepEqual(first,{...blank,cursor:3})
    assert.deepEqual(f.calls,['select','track'])
    assert.deepEqual(await f.d.selection(f.address),{...binding,model})
    assert.deepEqual(f.calls,['select','track'])
    await f.send(first)
    await f.send(first)
    assert.equal((await f.inspect(first)).status,'queued')
    f.complete()
    const receipt=await f.inspect(first)
    assert.equal(receipt.status,'completed')
    const pinned=receipt.ownerState
    assert.match(pinned.nativeHash,/^[a-f0-9]{64}$/u)
    assert.deepEqual(pinned,{cursor:f.events.length-1,lastRequestId:requestId,nativeHash:pinned.nativeHash})
    assert.doesNotMatch(JSON.stringify(receipt),/private-native-thread|fixture/)
    f.emit('session/title-llm-request',{})
    f.emit('session/title',{title:'新标题'})
    const next=await f.resume(pinned)
    assert.deepEqual(next,{...pinned,cursor:f.events.length-1})
    await f.send(pinned,'next')
    f.complete('next',2)
    const second=await f.inspect(pinned,'next')
    assert.equal(second.status,'completed')
    assert.deepEqual(second.ownerState,{...next,cursor:f.events.length-1,lastRequestId:'next'})
    assert.deepEqual(await f.resume(second.ownerState),second.ownerState)
    assert.deepEqual(f.calls.filter(c=>c!=='track'),['select','prompt','prompt'])
    await assert.rejects(f.resume(pinned),{code:'OWNER_STATE_CHANGED'})
    assert.equal((await f.inspect(first,'next')).code,'OWNER_STATE_CHANGED')
    assert.equal((await f.inspect({...pinned,lastRequestId:'forged'},'next')).code,'OWNER_STATE_CHANGED')
  })
}

test('initial owner lookup reads the actual choice and never falls back or changes a preference',async()=>{
  const f=ownerWindow()
  Object.assign(f.saved,{adapterId:'codex',modelId:'gpt-6.2-sol',effortId:'ultra'})
  Object.assign(f.selection,{provider:'codingns-cli-codex',model:f.saved.modelId})
  assert.deepEqual(await f.d.selection(f.address),{...codex,model:f.saved.modelId})
  f.selection.model='other'
  await assert.rejects(f.d.selection(f.address),{code:'BINDING_CHANGED'})
  delete f.saved.effortId
  await assert.rejects(f.d.selection(f.address),{code:'EFFORT_UNAVAILABLE'})
  f.saved.adapterId='unsupported'
  await assert.rejects(f.d.selection(f.address),{code:'PROVIDER_UNAVAILABLE'})
  assert.deepEqual(f.calls,[])
})

test('rc.4 empty end-seed records on a remote owner survive binding, receipt replay and continuation',async()=>{
  const f=ownerWindow()
  f.emit('session/end-seed',{})
  f.emit('model/selection',{model:'gemini-4-neon',provider:'codingns-cli-antigravity'})
  f.emit('session/end-seed',{})
  const first=await f.bind()
  f.emit('session/end-seed',{})
  await f.send(first)
  f.complete()
  f.emit('session/end-seed',{})
  const receipt=await f.inspect(first)
  assert.equal(receipt.status,'completed')
  const pinned=receipt.ownerState
  f.emit('session/end-seed',{})
  assert.deepEqual(await f.resume(pinned),{...pinned,cursor:f.events.length-1})
  await f.send(pinned,'next')
  f.complete('next',2)
  const second=await f.inspect(pinned,'next')
  assert.equal(second.status,'completed')
  assert.equal(second.ownerState.nativeHash,pinned.nativeHash)
})

test('rc.4 can initialize the standard preset between the first admission and turn start',async()=>{
  const f=ownerWindow(codex)
  f.emit('session/end-seed',{})
  const first=await f.bind()
  await f.send(first)
  f.emit('agent-preset/selected',{agentPreset:'standard'})
  f.complete()
  const receipt=await f.inspect(first)
  assert.equal(receipt.status,'completed')
  assert.equal((await f.inspect(first)).ownerState.nativeHash,receipt.ownerState.nativeHash)
  await f.send(receipt.ownerState,'next')
  f.emit('agent-preset/selected',{agentPreset:'standard'})
  f.complete('next',2)
  assert.equal((await f.inspect(receipt.ownerState,'next')).code,'OWNER_STATE_CHANGED')
})

test('a preset change, an ambiguous event or an out-of-order initialization cannot seal a receipt',async()=>{
  const preset='agent-preset/selected', standard={agentPreset:'standard'}
  for(const [original,before,after] of [
    ['plan',[],[standard]],
    [null,[standard],[]],
    [null,[],[standard,standard]],
    [null,[],[{agentPreset:'plan'}]],
    [null,[],[{...standard,other:true}]],
    [null,[],[null]],
  ]){
    const f=ownerWindow()
    if(original)f.emit(preset,{agentPreset:original})
    const first=await f.bind()
    for(const data of before)f.emit(preset,data)
    // Use the native admission directly to exercise recovery after a crash.
    await f.ctl.prompt({sessionId,requestId,mode:'queue',content:content(prompt)},AbortSignal.timeout(1000))
    for(const data of after)f.emit(preset,data)
    f.complete()
    assert.equal((await f.inspect(first)).code,'OWNER_STATE_CHANGED')
  }
})

test('end-seed records cannot hide inheritance, an unknown payload or a prior user turn',async()=>{
  for (const payload of [{inherited:true},{unknown:false},[],null,undefined,'']) {
    const f=ownerWindow()
    f.emit('session/end-seed',payload)
    await assert.rejects(f.bind(),{code:'OWNER_NOT_EMPTY'})
    const g=ownerWindow()
    const first=await g.bind()
    g.emit('session/end-seed',payload)
    await assert.rejects(g.send(first),{code:'OWNER_STATE_CHANGED'})
    assert.equal(g.calls.includes('prompt'),false)
  }
  const f=ownerWindow()
  f.emit('user/message',user('manual'))
  f.emit('session/end-seed',{})
  await assert.rejects(f.bind(),{code:'OWNER_NOT_EMPTY'})
})

test('only an idle, unprotected, empty owner can be bound and admission rechecks its cursor',async()=>{
  for (const mutate of [
    f=>{ f.agent.session.header.origin='subagent' }, f=>{ f.agent.session.header.isSeeded=true },
    f=>{ f.saved.teamId='team' }, f=>{ f.saved.parentSessionId='parent' },
    f=>{ f.saved.providerSessionId='other' }, f=>{ f.saved.rawStoreRef='history' },
    f=>{ f.services.historyImport={protectsSession:()=>true} },
    f=>{ f.services.historyImport={hasWorktree:()=>true} },
    f=>{ f.services.historyImport={crossProvider:{route:()=>({})}} },
    f=>{ f.services.historyImport={crossProvider:{transitioning:()=>true}} },
    f=>{ f.services.historyImport={crossProvider:{recovery:()=>({[sessionId]:{main:'unknown'}})}} },
    f=>{ f.project.sessionIds=[] }, f=>{ f.agent.session.header.cwd='/other' },
    f=>{ f.services.workspaceRegistry.archivedSessionIds.push(sessionId) },
    f=>{ f.state.running=true }, f=>f.state.pendingInput.push('approval'), f=>{ f.state.queue=null },
    f=>f.state.queue.push({placement:'context'}), f=>{ f.services.codingNsSidechat.busy=()=>true },
    f=>f.emit('user/message',user('manual')), f=>f.emit('assistant/message',{}),
    f=>f.emit('tool/call',{}), f=>f.emit('agent/inbox/spliced',{inserted:[]}),
    f=>{ f.begin('manual'); f.answer(); f.end() },
  ]) {
    const f=ownerWindow()
    mutate(f)
    await assert.rejects(f.bind())
    assert.deepEqual(f.calls,[])
  }
  const f=ownerWindow()
  const select=f.services.codingNsSessionModels.select
  f.services.codingNsSessionModels.select=(input,authorize)=>{
    f.emit('user/message',user('manual'))
    return select(input,authorize)
  }
  await assert.rejects(f.bind(),{code:'SESSION_CHANGED'})
  assert.deepEqual(f.saved,{})
})

test('owner continuity is checked at resume, before the next send and at settlement',async()=>{
  for (const binding of [agy,codex,deepseek]) {
    const f=ownerWindow(binding)
    const first=await f.bind()
    await f.send(first)
    f.complete()
    const {ownerState}=await f.inspect(first)
    const accounts=f.services.deepseekAccount
    const identity=accounts.getDeviceIdentity
    const change=()=>{
      if (binding===deepseek) accounts.getDeviceIdentity=async()=>({userId:'other'})
      else f.saved.providerSessionId='other'
    }
    change()
    await assert.rejects(f.resume(ownerState),{code:'NATIVE_SESSION_CHANGED'})
    await assert.rejects(f.send(ownerState,'next'),{code:'NATIVE_SESSION_CHANGED'})
    accounts.getDeviceIdentity=identity
    if (binding!==deepseek) f.saved.providerSessionId='private-native-thread'
    await f.send(ownerState,'next')
    change()
    await assert.rejects(f.send(ownerState,'next'),{code:'NATIVE_SESSION_CHANGED'})
    assert.equal((await f.inspect(ownerState,'next')).code,'NATIVE_SESSION_CHANGED')
    f.complete('next',2)
    assert.deepEqual(await f.inspect(ownerState,'next'),{sessionId,requestId:'next',
      status:'interference',interference:true,code:'NATIVE_SESSION_CHANGED'})
    assert.deepEqual(f.calls.filter(c=>c!=='track'),['select','prompt','prompt'])
  }
})

test('an owner title race causes a fresh read and confirmed failed or aborted turns advance only their own cursor',async()=>{
  const f=ownerWindow(codex)
  const first=await f.bind()
  await f.send(first)
  f.complete()
  const read=f.ctl.events
  f.ctl.events=async(input,signal)=>{
    const page=await read(input,signal)
    if (input.beforeSeq===f.events.find(e=>e.type==='turn/start').seq) {
      f.ctl.events=read
      f.emit('session/title',{title:'迟到的标题'})
    }
    return page
  }
  assert.equal((await f.inspect(first)).status,'running')
  let pinned=(await f.inspect(first)).ownerState
  for (const [turn,reason,phase] of [[2,'error','failed'],[3,'aborted','cancelled']]) {
    const id='request-'+turn
    await f.send(pinned,id)
    f.begin(id,turn)
    f.end(reason,turn)
    f.services.historyImport={crossProvider:{supports:()=>true,receipt:()=>({rpcId:id,dshTurn:turn,phase})}}
    const result=await f.inspect(pinned,id)
    assert.equal(result.status,phase)
    assert.deepEqual(result.ownerState,{...pinned,cursor:f.events.length-1,lastRequestId:id})
    pinned=await f.resume(result.ownerState)
  }
})

test('a missing native thread, altered admission, stale cursor or concealed foreign turn blocks an owner receipt',async()=>{
  for (const mutate of [
    f=>{ delete f.saved.providerSessionId },
    f=>{ f.events.find(e=>e.type==='agent/inbox/spliced').data.inserted[0].source.rpcId='edited' },
    f=>{ f.services.historyImport={crossProvider:{supports:()=>true,receipt:()=>({rpcId:'wrong'})}} },
  ]) {
    const f=ownerWindow()
    const first=await f.bind()
    await f.send(first)
    f.complete()
    mutate(f)
    const result=await f.inspect(first)
    assert.equal(result.interference,true)
    assert.equal(result.ownerState,undefined)
  }
  const f=ownerWindow()
  const first=await f.bind()
  f.emit('model/selection',{model:'other'})
  await assert.rejects(f.send(first),{code:'OWNER_STATE_CHANGED'})
  await assert.rejects(f.send({...first,cursor:100}),{code:'OWNER_STATE_CHANGED'})
  assert.equal(f.calls.includes('prompt'),false)
  f.complete('manual')
  await f.ctl.prompt({sessionId,mode:'queue',requestId,content:content(prompt)},new AbortController().signal)
  f.complete(requestId,2)
  assert.equal((await f.inspect(first)).code,'OWNER_STATE_CHANGED')
})

async function claimed(previous=false) {
  const f=setup()
  await f.create()
  if(previous){
    f.begin('previous')
    f.events.at(-3).data.content=content('上一轮设计')
    f.answer(); f.end()
  }
  await f.send()
  f.state.queue=[]
  f.state.running=true
  f.agent.status='running'
  f.emit('turn/start',{turn:2})
  f.emit('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]})
  return f
}

test('rc.4 claim before user/message stays queued even after slow admission in a reused window',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000})
  for(const previous of [false,true]){
    const f=await claimed(previous)
    t.mock.timers.tick(10431)
    const check=()=>f.d.inspect(sessionId,requestId,agy,prompt)
    assert.equal((await check()).status,'queued')
    f.emit('step/start',{turn:2,step:1})
    assert.equal((await nativeDriver(f.ctx).inspect(sessionId,requestId,agy,prompt)).status,'queued')
    assert.equal((await f.d.cancel(sessionId,requestId)).accepted,false)
    await f.send()
    assert.equal(f.calls.filter(x=>x==='prompt').length,1)
    f.emit('user/message',user())
    assert.equal((await check()).status,'running')
    f.answer('第二轮',2);f.end('completed',2)
    assert.equal((await check()).text,'第二轮')
  }
})

test('a claim cannot hide changed input, another turn, or a cancelled or inactive request',async()=>{
  for(const change of [
    f=>{f.state.running=false},
    f=>{f.events.at(-1).data.outcome='canceled'},
    f=>{f.events.at(-3).data.inserted[0].source.kind='retry'},
    f=>{f.events.at(-3).data.inserted[0].source.rpcId='manual'},
    f=>{f.events.at(-3).data.inserted[0].content=content('edited')},
    f=>{f.events.at(-3).data.inserted[0].content.push({type:'image'})},
    f=>{f.events.at(-3).data.inserted.push(user('another'))},
    f=>{f.events.at(-3).data.target='steering'},
    f=>f.emit('turn/start',{turn:3}),
    f=>f.emit('turn/end',{turn:2,reason:{kind:'completed'}}),
    f=>f.emit('model/selection',{model:'other'}),
    f=>f.emit('agent/inbox/spliced',{inserted:[user('manual')]}),
  ]){
    const f=await claimed(true)
    change(f)
    assert.ok(['unknown','interference'].includes((await f.d.inspect(sessionId,requestId,agy,prompt)).status))
    assert.equal((await f.d.cancel(sessionId,requestId)).accepted,false)
  }
})

test('joint role requests never fall back to the available Sol ultra binding',async()=>{
  const f=setup(codex)
  for(const [model,code] of [['GPT 6.3 Astra ultra','MODEL_UNAVAILABLE'],['GPT 6.2 Sol low','EFFORT_UNAVAILABLE']]){
    const {roles}=normalize({text:'评审和验证都是 '+model})
    for(const id of ['review','accept'])assert.deepEqual(await f.d.preflight(roles[id]),{ok:false,code})
  }
  assert.deepEqual(f.calls,[])
})

test('only transient catalog reads back off before creating or waking one native window',async()=>{
  for(const binding of [agy,codex]){
    const f=setup(binding),waits=[]
    const driver=nativeDriver(f.ctx,{waitForCatalog:async ms=>waits.push(ms)})
    let reads=0,authorized=0
    f.services.codingNsSidechat.models=async id=>{
      const state=['timeout','cached',null,'pending',null][reads++]
      if(state==='pending')return {...f.catalog[id],nativeRefreshPending:true}
      if(state)return {...f.catalog[id],fallback:true,nativeCatalogState:state}
      return f.catalog[id]
    }
    await driver.create({workspaceId:'w',title:'fixture',binding,opening:()=>assert.equal(reads,3)})
    await driver.send({sessionId,requestId,binding,prompt,authorize(){authorized++;assert.equal(reads,5)}})
    assert.deepEqual(waits,[5250,7500,5250])
    assert.equal(authorized,1)
    assert.deepEqual(f.calls.filter(c=>c!=='track'),['create','rename','select','prompt'])
  }
})

test('timeout exhaustion never trusts cache, a change of identity or a lower effort',async()=>{
  const f=setup(codex),binding={...codex,account:'first'}
  let waits=0,reads=0,who='first'
  const driver=nativeDriver(f.ctx,{waitForCatalog:async()=>{waits++},readIdentity:async()=>({account:who})})
  const stale={...f.catalog.codex,fallback:true,nativeCatalogState:'cached'}
  f.services.codingNsSidechat.models=async()=>{reads++;return stale}
  assert.equal((await driver.preflight(binding)).code,'LIVE_CATALOG_TIMEOUT')
  assert.deepEqual([reads,waits],[3,2])
  f.services.codingNsSidechat.models=async()=>({...stale,officialSubscription:false})
  assert.equal((await driver.preflight(binding)).code,'LIVE_CATALOG_REQUIRED')
  assert.equal(waits,2)
  f.services.codingNsSidechat.models=async()=>{who='other';return stale}
  assert.equal((await driver.preflight(binding)).code,'ACCOUNT_MISMATCH')
  who='first'
  f.catalog.codex.groups[0].models[0].efforts=['low']
  f.services.codingNsSidechat.models=async()=>++reads===4?stale:f.catalog.codex
  await assert.rejects(driver.create({workspaceId:'w',title:'fixture',binding}),{code:'EFFORT_UNAVAILABLE'})
  assert.deepEqual(f.calls,[])
})

test('a selection timeout reuses only the untouched unbound window, including after restart',async()=>{
  for(const scenario of ['recheck','restart','other']){
    const f=setup(codex),service=f.services.codingNsSessionModels
    const driver=()=>nativeDriver(f.ctx,{waitForCatalog:async()=>{}})
    let selects=0,reads=0,draft
    const select=service.select
    service.select=async(...args)=>{
      if(++selects===1)throw Object.assign(Error('probe'),{code:'CODINGNS_CLI_MODEL_UNAVAILABLE'})
      return select(...args)
    }
    const base={workspaceId:'w',title:'fixture',binding:codex,retainDraft:value=>{draft=value}}
    f.services.codingNsSidechat.models=async id=>{
      if(++reads===1||reads>4||scenario==='recheck'&&reads>2)return f.catalog[id]
      return {fallback:true,nativeCatalogState:'timeout'}
    }
    if(scenario==='recheck'){
      await driver().create(base)
      assert.equal(draft,undefined)
    }else{
      await assert.rejects(driver().create(base),{code:'LIVE_CATALOG_TIMEOUT'})
      assert.equal(draft.sessionId,sessionId)
      if(scenario==='other'){
        f.emit('model/selection',{model:'other'})
        await assert.rejects(driver().create({...base,draft}),{code:'SESSION_CHANGED'})
        assert.equal(selects,1)
        continue
      }
      await driver().create({...base,draft})
    }
    assert.equal(selects,2)
    assert.deepEqual(f.calls,['create','rename','select','track'])
  }
})

test('rc.4 task windows validate the selected catalog, effort and live session before prompting',async () => {
  for (const [binding,model] of [[agy,'gemini-4-neon'],[codex,'gpt-6.2-sol'],[deepseek,'deepseek-v4.1-flash']]) {
    const f = setup(binding)
    assert.deepEqual(await f.d.preflight(binding),{ok:true,provider:binding.provider,model,effort:binding.effort})
    assert.deepEqual(await f.create(),{sessionId})
    assert.deepEqual(f.calls,['create','rename','select','track'])
    assert.deepEqual(await f.d.latest(sessionId),{})
    assert.equal(await f.d.idle(sessionId),true)
    assert.deepEqual(await f.send(),{accepted:true})
    assert.deepEqual(await f.send(),{accepted:true})
    assert.equal(f.calls.filter(x=>x==='prompt').length,1)
    assert.equal((await f.inspect()).status,'queued')
    assert.equal(await f.d.idle(sessionId),false)
    assert.deepEqual(await f.d.latest(sessionId),{requestId,text:prompt})
    f.begin()
    assert.equal((await f.inspect()).status,'running')
    f.state.pendingInput = ['approval']
    assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'waiting',input:'approval'})
    f.state.pendingInput=['question']
    assert.equal((await f.inspect()).input,'question')
    f.state.pendingInput=['private']
    assert.equal((await f.inspect()).input,'other')
    f.state.pendingInput = []
    f.answer('中间消息')
    f.answer('最终答复')
    f.end()
    assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'completed',text:'最终答复'})
    assert.equal(await f.d.idle(sessionId),true)
    const resumed = nativeDriver(f.ctx)
    assert.equal((await resumed.inspect(sessionId,requestId,binding)).status,'completed')
    assert.equal(f.calls.at(-1),'track')
  }
})

test('no provider fallback, default writes or unverified account substitutions',async () => {
  const f = setup(codex)
  const deny = async (binding,code) => assert.deepEqual(await f.d.preflight(binding),{ok:false,code})
  await deny({...codex,provider:'api'},'PROVIDER_UNAVAILABLE')
  await deny({...codex,effort:'wrong'},'EFFORT_UNAVAILABLE')
  await deny({...codex,model:'GPT-6.2'},'MODEL_UNAVAILABLE')
  await deny({...codex,account:'personal'},'IDENTITY_REQUIRED')
  const pinned = nativeDriver(f.ctx,{readIdentity:async()=>({account:'one'})})
  assert.equal((await pinned.preflight({...codex,account:'two'})).code,'ACCOUNT_MISMATCH')
  assert.equal((await pinned.preflight({...codex,account:'one'})).ok,true)
  await deny({...deepseek,account:'other'},'ACCOUNT_MISMATCH')
  const account = createHash('sha256').update('dsh-account:fixture').digest('hex')
  assert.equal((await f.d.preflight({...deepseek,account})).ok,true)
  f.services.llm.resolveCallConfig = async config=>({...config,reasoningEffort:'low'})
  await deny(deepseek,'EFFORT_UNAVAILABLE')
  f.catalog.codex.fallback = true
  await deny(codex,'LIVE_CATALOG_REQUIRED')
  f.catalog.codex.fallback = false
  f.catalog.codex.officialSubscription = false
  await deny(codex,'LIVE_CATALOG_REQUIRED')
  f.catalog.codex.officialSubscription = true
  f.catalog.codex.groups[0].models.push({name:codex.model,id:'another',efforts:['ultra']})
  await deny(codex,'MODEL_UNAVAILABLE')
  delete f.services.codingNsSessionModels
  await deny(agy,'SESSION_MODELS_REQUIRED')
  await assert.rejects(f.create(),{code:'SESSION_MODELS_REQUIRED'})
  assert.deepEqual(f.calls,[])
})

test('selection drift, stale project membership and archived tasks stop before dispatch',async () => {
  for (const mutate of [
    f=>{ f.saved.effortId='low' }, f=>{ f.selection.model='other' },
    f=>{ f.project.path='/elsewhere' }, f=>{ f.project.sessionIds=[] },
    f=>{ f.services.workspaceRegistry.archivedSessionIds.push(sessionId) },
  ]) {
    const f=setup()
    await f.create()
    mutate(f)
    await assert.rejects(f.send())
    assert.equal((await f.inspect()).interference,true)
    assert.equal(f.calls.includes('prompt'),false)
  }
})

test('foreign input, steering, queue edits and model changes never become workflow replies',async () => {
  for (const mutate of [
    f=>f.emit('user/message',user('manual','停')),
    f=>f.emit('user/message',{source:{kind:'retry',rpcId:'retry'},content:[]}),
    f=>f.state.queue.push({id:'a',rpcId:'manual',placement:'steering',content:content('停')}),
    f=>f.emit('agent/inbox/spliced',{inserted:[user('manual')]}),
    f=>f.emit('model/selection',{model:'another'}),
    f=>{ f.events.at(-1).data.message.source.model='another' },
    f=>{ f.end(); f.begin('manual',2) },
  ]) {
    const f=setup()
    await f.create(); await f.send(); f.begin(); f.answer()
    mutate(f)
    assert.equal((await f.inspect()).interference,true)
    assert.deepEqual(await f.d.cancel(sessionId,requestId),{accepted:false})
    assert.equal(f.calls.includes('cancel'),false)
  }
})

test('cancel is fenced to the active request and the exact live cursor',async () => {
  const f=setup()
  await f.create(); await f.send()
  assert.equal((await f.d.cancel(sessionId,requestId)).accepted,false)
  f.begin()
  assert.equal((await f.d.cancel(sessionId,'manual')).accepted,false)
  assert.equal((await f.d.cancel(sessionId,requestId)).accepted,true)
  f.agent.session.seq++
  assert.equal((await f.d.cancel(sessionId,requestId)).accepted,false)
  assert.equal(f.calls.filter(x=>x==='cancel').length,1)
})

test('completion requires an actual successful terminal event and final answer',async () => {
  for (const [ending,expected] of [['aborted','cancelled'],['interrupted','cancelled'],['error','failed'],
    ['blocked','failed'],['max-tokens','failed'],['completed','failed']]) {
    const f=setup(deepseek)
    await f.create(); await f.send(); f.begin()
    if (ending !== 'completed') f.answer('部分回复')
    f.end(ending)
    const result = await f.inspect()
    assert.equal(result.status,expected)
    assert.equal(result.text,undefined)
  }
})

test('dispatch rechecks the caller fence and previous request immediately before admission',async () => {
  const f = setup()
  await f.create()
  const input = {sessionId,requestId,prompt,binding:agy,previousRequestId:null}
  await assert.rejects(f.d.send({...input,authorize:()=>{throw new Error('revoked')}}), /revoked/)
  assert.equal(f.calls.includes('prompt'),false)
  f.begin('manual'); f.answer(); f.end()
  await assert.rejects(f.d.send(input),{code:'OTHER_INPUT'})
  assert.equal(f.calls.includes('prompt'),false)
  await f.d.send({...input,previousRequestId:'manual',authorize:()=>f.calls.push('checked')})
  assert.deepEqual(f.calls.slice(-2),['checked','prompt'])
})

test('only a matching undispatched receipt can distinguish pre-model errors from failed work',async()=>{
  for(const scenario of ['model','unsent','started','tool','answer','open','foreign','partial','cancel','busy','changed']){
    const f=setup()
    await f.create();await f.send();f.begin()
    const proof={rpcId:requestId,dshTurn:1,dshStartSeq:f.events.find(e=>e.type==='turn/start').seq,
      adapterId:'antigravity',role:'main',phase:'not-dispatched'}
    f.services.historyImport={crossProvider:{supports:()=>true,receipt:()=>proof}}
    if(scenario==='started')proof.phase='failed'
    if(scenario==='tool')f.emit('tool/call',{turn:1})
    if(scenario==='answer')f.answer()
    if(scenario==='open')proof.openTools=1
    if(scenario==='foreign')proof.rpcId='someone-else'
    if(scenario==='partial')delete proof.dshStartSeq
    if(scenario==='busy')f.services.codingNsSidechat.busy=()=>true
    f.end(scenario==='cancel'?'aborted':'error')
    if(scenario==='changed')f.agent.session.seq++
    f.events.at(-1).data.reason.error={code:'PROVIDER_ERROR',
      message:'private Unknown model ID: '+(scenario==='unsent'?'another':'gemini-4-neon')}
    const value=await f.inspect()
    assert.equal(value.undelivered===true,['model','unsent'].includes(scenario),scenario)
    if(scenario==='model')assert.equal(value.code,'NATIVE_MODEL_REJECTED')
    if(scenario==='unsent')assert.equal(value.code,'TURN_NOT_DISPATCHED')
    if(scenario==='foreign')assert.equal(value.code,'NATIVE_RECEIPT_MISMATCH')
    if(scenario==='cancel')assert.equal(value.status,'cancelled')
    assert.ok(!JSON.stringify(value).includes('private'))
  }
})

test('after restart an edited same-id prompt or mismatched request header cannot pass',async () => {
  const f = setup()
  await f.create(); await f.send()
  f.state.queue[0].content = content('改写')
  const resumed = nativeDriver(f.ctx)
  const inspect = () => resumed.inspect(sessionId,requestId,agy,prompt)
  assert.equal((await inspect()).code,'PROMPT_CHANGED')
  f.begin()
  f.events.at(-1).data.header.config.model='other'
  f.answer(); f.end()
  assert.equal((await inspect()).code,'MODEL_MISMATCH')
  f.events.find(e=>e.type==='user/message').data.content=content('改写')
  assert.equal((await inspect()).code,'PROMPT_CHANGED')
})

test('UX native-session-bridge tool declarations are not final answers or alternate models', async () => {
  for (const [binding,adapter] of [[agy,'antigravity'],[codex,'codex']]) {
    const f=setup(binding)
    await f.create(); await f.send(); f.begin()
    const message={role:'assistant',id:'external-tool-call-1-1',
      source:{kind:'model',plugin:'codingns4dsh',provider:adapter,model:adapter},
      content:[{type:'tool-call',id:'call',name:'read',arguments:{}}]}
    f.emit('assistant/message',{turn:1,step:1,message})
    assert.equal((await f.inspect()).status,'running')
    f.answer('真实最终文本'); f.end()
    assert.equal((await f.inspect()).text,'真实最终文本')
    message.content.push({type:'text',text:'混入输出'})
    assert.equal((await f.inspect()).code,'MODEL_MISMATCH')
    message.content.pop()
    f.events.at(-2).data.message.source.model=adapter
    assert.equal((await f.inspect()).code,'MODEL_MISMATCH')
    f.events.splice(-2,1)
    f.events.at(-1).seq--
    assert.equal((await f.inspect()).code,'MISSING_FINAL_ANSWER')
  }
})

const deniedReason='bwrap: No permissions to create a new namespace, likely because user namespaces are disabled'
function externalTool(f,id,{turn=1,step=1,name='bash',ok=false}={}){
  const call={turn,step,name,callId:id,arguments:'private arguments'}
  const message={id:id+'-result',role:'tool',toolCallId:id,content:content('private output '+deniedReason),
    source:{kind:'tool',callId:id}}
  const result={turn,step,message}
  if(!ok){
    message.isError=true
    result.error={name:'ExternalToolError',code:'EXTERNAL_TOOL_FAILED',reason:deniedReason}
  }
  f.emit('tool/call',call)
  f.emit('tool/result',result)
  return result
}

for(const count of [1,2])test('confirmed Codex completion includes a sanitized namespace denial for '+count+' bash call(s)',async()=>{
  const f=setup(codex)
  await f.create();await f.send();f.begin()
  externalTool(f,'one')
  externalTool(f,'read',{name:'read',ok:true})
  if(count===2)externalTool(f,'two',{step:2})
  f.answer()
  assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'running'})
  f.end()
  const proof={role:'main',adapterId:'codex',rpcId:requestId,dshTurn:1,phase:'completed',openTools:1}
  f.services.historyImport={crossProvider:{supports:()=>true,receipt:()=>proof}}
  assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'running'})
  proof.openTools=0
  const expected={sessionId,requestId,status:'completed',text:'完成',executionIssue:'BWRAP_NAMESPACE_DENIED'}
  assert.deepEqual(await f.inspect(),expected)
  assert.deepEqual(await nativeDriver(f.ctx).inspect(sessionId,requestId,codex,prompt),expected)
  assert.deepEqual(await nativeDriver(f.ctx).inspect(sessionId,requestId),{sessionId,requestId,status:'completed',text:'完成'})
  proof.dshTurn++
  assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'interference',interference:true,code:'NATIVE_RECEIPT_MISMATCH'})
})

test('mixed, incomplete, ambiguous or text-only shell evidence leaves a Codex answer unchanged',async()=>{
  for(const change of [
    f=>externalTool(f,'second',{ok:true}),
    f=>{externalTool(f,'second').error.reason='command failed: '+deniedReason},
    f=>{externalTool(f,'second').error.code='OTHER'},
    f=>{externalTool(f,'second').error.name='OTHER'},
    f=>{externalTool(f,'second').message.isError=false},
    f=>{externalTool(f,'second').message.source.callId='other'},
    f=>{externalTool(f,'second').message.toolCallId='other'},
    f=>{externalTool(f,'second').step++},
    f=>{externalTool(f,'second').turn++},
    f=>externalTool(f,'first'),
    f=>f.emit('tool/call',{turn:1,step:1,callId:'pending',name:'bash'}),
    f=>f.emit('tool/result',f.events.at(-1).data),
  ]){
    const f=setup(codex)
    await f.create();await f.send();f.begin()
    externalTool(f,'first')
    change(f)
    f.answer(deniedReason);f.end()
    assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'completed',text:deniedReason})
  }
})

test('namespace denial is scoped to current Codex bash calls and never inferred from reply text',async()=>{
  for(const binding of [codex,agy,deepseek]){
    const f=setup(binding)
    await f.create()
    f.begin('previous');externalTool(f,'old');f.answer();f.end()
    await f.send();f.begin(requestId,2)
    externalTool(f,'old',{turn:2,name:binding===codex?'read':'bash'})
    f.answer(deniedReason,2);f.end('completed',2)
    assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'completed',text:deniedReason})
  }
})

test('a cold DeepSeek profile must match a fresh official account read', async () => {
  const f=setup(deepseek)
  let userId
  f.services.deepseekAccount.getDeviceIdentity=async()=>({userId})
  f.services.deepseekAccount.getProfile=async()=>{
    userId='a'
    return {status:'ready',value:{id:'b'}}
  }
  assert.equal((await f.d.preflight(deepseek)).code,'ACCOUNT_MISMATCH')
  userId=undefined
  f.services.deepseekAccount.getProfile=async()=>{
    userId='a'
    return {status:'ready',value:{id:'a'}}
  }
  assert.equal((await f.d.preflight(deepseek)).ok,true)
})

test('native terminal evidence may settle late but conflicting or unproved cancellation is never success', async t => {
  t.mock.timers.enable({apis:['Date'],now:100})
  const f=setup()
  await f.create(); await f.send(); f.begin(); f.answer(); f.end()
  const proof={role:'main',adapterId:'antigravity',rpcId:requestId,dshTurn:1,phase:'stopping'}
  f.services.historyImport = {crossProvider:{supports:id=>id===sessionId,receipt:(id,q)=>{
    assert.equal(id,sessionId); assert.equal(q.rpcId,requestId); return proof
  }}}
  assert.equal((await f.inspect()).status,'running')
  proof.phase='completed'
  assert.equal((await f.inspect()).status,'completed')
  proof.dshTurn++
  assert.equal((await f.inspect()).code,'NATIVE_RECEIPT_MISMATCH')
  proof.dshTurn--
  proof.openTools=1
  assert.equal((await f.inspect()).status,'running')
  t.mock.timers.tick(10001)
  assert.equal((await f.inspect()).status,'unknown')
  proof.openTools=0
  proof.phase='cancelled'
  f.events.at(-1).data.reason.kind='aborted'
  assert.equal((await f.inspect()).status,'cancelled')
  delete f.services.historyImport
  assert.equal((await f.inspect()).status,'running')
  t.mock.timers.tick(10001)
  assert.equal((await f.inspect()).status,'unknown')
})

test('an AGY user abort without tool calls distinguishes absent stop proof from an unavailable receipt channel',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100})
  const f=setup()
  await f.create();await f.send();f.begin()
  const inspect=()=>f.d.inspect(sessionId,requestId,agy,prompt)
  assert.equal((await f.d.cancel(sessionId,requestId)).accepted,true)
  f.answer('private partial output')
  f.events.at(-1).data.interrupted=true
  f.end('aborted')
  f.events.at(-1).data.reason.reason={kind:'user'}
  assert.equal(await f.d.idle(sessionId),true)
  assert.equal((await inspect()).status,'running')
  t.mock.timers.tick(10001)
  const unknown={sessionId,requestId,status:'unknown',code:'NATIVE_RECEIPT_UNCONFIRMED'}
  const unsupported=await inspect()
  assert.deepEqual(unsupported,{...unknown,detail:unsupported.detail})
  assert.match(unsupported.detail,/原生回执通道不可用/)
  assert.doesNotMatch(unsupported.detail,/private/)
  let supported=false, receipt=null
  f.services.historyImport={crossProvider:{supports:()=>supported,receipt:(id,query)=>{
    assert.equal(supported,true)
    assert.equal(id,sessionId)
    assert.deepEqual(query,{rpcId:requestId})
    return receipt
  }}}
  assert.deepEqual(await inspect(),unsupported)
  supported=true
  const missing=await inspect()
  assert.deepEqual(missing,{...unknown,detail:missing.detail})
  assert.match(missing.detail,/未查到本次请求的原生回执/)
  receipt={role:'main',adapterId:'antigravity',rpcId:'other',dshTurn:1,phase:'cancelled'}
  assert.equal((await inspect()).code,'NATIVE_RECEIPT_MISMATCH')
  receipt.rpcId=requestId
  receipt.openTools=1
  assert.deepEqual(await inspect(),unknown)
  receipt.openTools=0
  assert.equal((await inspect()).status,'cancelled')
  assert.equal(f.calls.filter(x=>x==='prompt').length,1)
})

test('a newly arriving turn blocks stale completion and cannot be cancelled by the previous id',async () => {
  const f=setup()
  await f.create(); await f.send(); f.begin(); f.answer(); f.end()
  f.state.running=true
  f.agent.status='running'
  assert.equal((await f.d.cancel(sessionId,requestId)).accepted,false)
  f.state.running=false
  const original=f.ctl.events
  let raced=false
  f.ctl.events=async (...args)=>{
    const page=await original(...args)
    if(!raced){raced=true;f.begin('manual',2)}
    return page
  }
  assert.equal((await f.inspect()).status,'running')
  assert.equal((await f.inspect()).interference,true)
  assert.equal((await f.d.cancel(sessionId,requestId)).accepted,false)
})

test('owner title initialization preserves an existing user title and never resets an active turn',async()=>{
  const f=ownerWindow()
  const initial=await f.bind()
  await f.d.nameOwner(sessionId,'总师 · plan.md')
  await f.d.nameOwner(sessionId,'other')
  assert.equal(f.events.at(-1).data.title,'总师 · plan.md')
  await f.send(initial)
  f.complete()
  await f.d.nameOwner(sessionId,'late')
  assert.equal(f.calls.filter(c=>c==='rename').length,1)
  assert.equal((await f.inspect(initial)).status,'completed')
})

test('only confirmed model messages expose a standalone last text block without changing the original bytes',async()=>{
  const progress='核实中🔎'+'详'.repeat(78)
  const json=JSON.stringify({kind:'return',text:'建议修改',reason:'验'.repeat(6491)})
  const f=setup(codex)
  await f.create();await f.send();f.begin()
  const msg={role:'assistant',source:{kind:'model',...f.selection},
    content:[...content(progress),{type:'reasoning',text:'excluded'},...content(json)]}
  f.emit('assistant/message',{turn:1,step:1,message:msg})
  f.end()
  const proof={role:'main',adapterId:'codex',rpcId:requestId,dshTurn:1,phase:'completed',openTools:1}
  f.services.historyImport={crossProvider:{supports:()=>true,receipt:()=>proof}}
  assert.deepEqual(await f.inspect(),{sessionId,requestId,status:'running'})
  proof.openTools=0
  const expected={sessionId,requestId,status:'completed',text:progress+json,finalTextOffset:progress.length}
  assert.deepEqual(await f.inspect(),expected)
  assert.deepEqual(await nativeDriver(f.ctx).inspect(sessionId,requestId,codex,prompt),expected)
  proof.dshTurn++
  assert.equal((await f.inspect()).code,'NATIVE_RECEIPT_MISMATCH')
})

test('the native driver never infers a new block from other roles, tools or partial responses',async()=>{
  const parts=[...content('进展'),...content('{"kind":"return","text":"退回"}')]
  for(const [change,interrupted=false,reason='completed'] of [
    [{role:'user'}],[{source:{kind:'runtime-context'}}],[{content:[{type:'tool-result'},...parts]}],
    [{content:[...parts,{type:'tool-call'}]}],[{content:[...parts,...content('')]}],
    [{content:content(parts.map(p=>p.text).join(''))}],[{},true],[{},false,'failed']
  ]){
    const f=setup(codex)
    await f.create();await f.send();f.begin()
    const message={role:'assistant',content:parts,...change,source:{kind:'model',...f.selection,...change.source}}
    f.emit('assistant/message',{turn:1,step:1,message,interrupted})
    f.end(reason)
    assert.equal((await f.inspect()).finalTextOffset,undefined)
  }
})

test('a blocked pre-step with an exact inbox claim is a refusal, never a lost or successful request',async()=>{
  for(const prior of [false,true]){
    const f=await claimed(prior)
    f.end('blocked',2)
    const result=await f.d.inspect(sessionId,requestId,agy,prompt)
    assert.equal(result.status,'failed')
    assert.equal(result.code,'ADMISSION_BLOCKED')
    assert.notEqual((await f.d.inspect(sessionId,requestId,agy,'other')).code,'ADMISSION_BLOCKED')
    f.events.at(-1).data.turn=7
    assert.notEqual((await f.d.inspect(sessionId,requestId,agy,prompt)).code,'ADMISSION_BLOCKED')
  }
})

test('only a contiguous refused owner follow-up with no conflicting native evidence is undelivered',async()=>{
  for(const change of ['none','text','source','attachment','turn','claim','step','tool','late','busy','active',
    'agent','approval','queued','cursor','route','unsupported','rpc','message','turn receipt']){
    const f=await claimed(true)
    const m=f.events.at(-3).data.inserted[0]
    if(change==='text')m.content[0].text+='!'
    if(change==='source')m.source.kind='retry'
    if(change==='attachment')m.content.push({type:'file',receiptId:'file'})
    if(change==='claim')f.events.at(-1).data.removedCount=2
    if(change==='step')f.emit('step/start',{turn:2,step:1})
    if(change==='tool')f.emit('tool/call',{turn:2,step:1})
    f.end('blocked',change==='turn'?3:2)
    if(change==='late')f.emit('session/title',{})
    if(change==='busy')f.services.codingNsSidechat.busy=()=>true
    if(change==='active')f.state.running=true
    if(change==='agent')f.agent.status='running'
    if(change==='approval')f.state.pendingInput.push({kind:'approval'})
    if(change==='queued')f.state.queue.push({rpcId:'other'})
    if(change==='cursor')f.agent.session.seq++
    f.services.historyImport={crossProvider:{
      route:()=>change==='route'?{}:null,supports:()=>change!=='unsupported',
      receipt:(_,q)=>(change==='rpc'&&q.rpcId===requestId||change==='message'&&q.dshMessageId===m.id||
        change==='turn receipt'&&q.dshTurn===2)?{phase:'not-dispatched'}:null}}
    const result=await f.d.inspect(sessionId,requestId,agy,undefined,undefined,
      {managed:true,observedOwnerPrompt:prompt})
    if(change==='none')assert.deepEqual(result,{sessionId,requestId,status:'failed',code:'ADMISSION_BLOCKED',undelivered:true})
    else{
      assert.notEqual(result.code,'ADMISSION_BLOCKED',change)
      assert.notEqual(result.undelivered,true,change)
    }
  }
})

test('a rejected direct question ends alone, never resends and leaves the eight completed tasks intact',async t=>{
  const f=setup()
  const root=realpathSync(mkdtempSync(join(tmpdir(),'owner-followup-')))
  f.project.path=f.agent.session.header.cwd=root
  f.services.codingNsSessionModels.workflowTools=1
  f.services.sandboxPolicy={resolve:()=>({mode:'workspace-write'})}
  await f.create()
  const engine=teamEngine({root,workspaceId:'w',hostId:'local',directory:join(root,'journal'),auto:false,
    driver:f.d,workspace:()=>f.project})
  t.after(async()=>{await engine.close();rmSync(root,{recursive:true,force:true})})
  const rpc=(action,args)=>engine.rpc('workflows/'+action,{workspaceId:'w',sessionId,...args})
  const run=async runId=>(await rpc('team',{runId})).run
  const call=(action,data)=>engine.scope({sessionId}).invoke({action,data})
  const first=await rpc('activate',{requestId:'first',text:prompt})
  await engine.step()
  const key=f.state.queue[0].rpcId
  f.begin(key)
  engine.observe(sessionId,[user(key)])
  const tasks=Array.from({length:8},(_,i)=>({id:'task'+i}))
  call('create_run',{workflow:'investigation',tasks})
  for(const task of tasks)call('update_task',{task:task.id,status:'completed',summary:'done'})
  call('finish',{summary:'done'})
  f.answer();f.end()
  await engine.step()
  const prior=await run(first.id)
  assert.equal(prior.phase,'completed')
  assert.equal(prior.done,8)
  f.services.historyImport={crossProvider:{supports:()=>true,receipt:()=>null}}
  await f.send()
  f.state.queue=[]
  f.emit('turn/start',{turn:2})
  f.emit('agent/inbox/spliced',{target:'next-turn',start:0,removedCount:1,inserted:[]})
  engine.observe(sessionId,[user()])
  f.end('blocked',2)
  await engine.step()
  const followup=await run()
  assert.equal(followup.previous,first.id)
  assert.deepEqual((await rpc('team')).displayRun,prior)
  assert.equal(followup.phase,'cancelled')
  assert.match(followup.reason,/未送达.*重新发送/u)
  assert.deepEqual(followup.outbox,[])
  await engine.step()
  assert.equal(engine.health().unsettled,0)
  assert.equal(f.calls.filter(x=>x==='prompt').length,2)
  assert.deepEqual(await run(first.id),prior)
})

test('a refusal cannot dismiss work, another input or an unconfirmed delivery',()=>{
  for(const change of ['workflow','task','dispatch','message','queued','fresh','activation','wake','other','uncertain']){
    const item={id:requestId,sessionId,observed:true,kind:'owner',phase:'sent'}
    const run={owner:sessionId,previous:'prior',phase:'running',authority:{},tasks:[],dispatches:[],
      messages:[],patches:[],decisions:[],outbox:[item]}
    const result={sessionId,requestId,status:'failed',code:'ADMISSION_BLOCKED',undelivered:true}
    if(change==='workflow')run.workflow='investigation'
    if(change==='task')run.tasks.push({id:'target'})
    if(change==='dispatch')run.dispatches.push({id:'worker',phase:'running'})
    if(change==='message')run.messages.push({state:'pending'})
    if(change==='queued')run.outbox.push({id:'later',phase:'queued'})
    if(change==='fresh')delete run.previous
    if(change==='activation')delete item.observed
    if(change==='wake')item.kind='wake'
    if(change==='other')result.requestId='other'
    if(change==='uncertain')delete result.undelivered
    settle(run,item,result)
    assert.equal(run.phase,'blocked',change)
    if(change==='queued')assert.equal(run.outbox[1].phase,'queued')
  }
})

test('worker access is capped by both native controls and CLI choice, never raised',async()=>{
  const f=setup()
  await f.create()
  let preset='danger-full-access',policy='never'
  const changes=[]
  f.services.codingNsSessionModels.workflowTools=1
  f.services.permissionPresets={current:()=>preset,names:['workspace-write','danger-full-access'],
    set:(_,v)=>{changes.push(v);preset=v;policy='ask'}}
  f.services.sandboxPolicy={resolve:()=>({mode:preset})}
  f.services.approval={overrideOf:()=>policy}
  assert.equal(f.d.authority(sessionId).full,false)
  f.saved.nativeApprovalMode='full-access'
  assert.equal(f.d.authority(sessionId).full,true)
  f.d.prepare(sessionId,false,true)
  policy='ask'
  assert.equal(f.d.authority(sessionId).full,false)
  policy='never'
  f.d.prepare(sessionId,false,false)
  assert.equal(f.d.authority(sessionId).full,false)
  f.d.prepare(sessionId,false,true)
  assert.deepEqual(changes,['workspace-write'])
  f.saved.nativeApprovalMode='read-only'
  assert.throws(()=>f.d.prepare(sessionId,false,true),/WORKER_READ_ONLY/u)
})

function withPlan(f){
  f.services.codingNsSessionModels.workflowPlan=1
  const mode={active:false}
  f.agent.ctx={get:name=>name!=='planMode'?undefined:{
    get:a=>{assert.equal(a,f.agent);return {...mode}},
    set(a,active){
      assert.equal(a,f.agent)
      if(mode.ignore)return 'queued'
      mode.active=active
      f.emit('plan/mode',{active})
      return 'committed'
    }
  }}
  return mode
}

for(const binding of [agy,codex,deepseek])test(binding.provider+' workflow changes logged native Plan at idle and pins approval to its original thread',async()=>{
  const f=setup(binding)
  const mode=withPlan(f)
  await f.create()
  const send=(id,plan,nativeHash)=>f.d.send({sessionId,requestId:id,binding,prompt,plan,nativeHash})
  const read=(id,plan,nativeHash)=>f.d.inspect(sessionId,id,binding,prompt,undefined,{plan,nativeHash})
  await send(requestId,true)
  assert.equal(mode.active,true)
  assert.equal(f.d.planMatches(sessionId,true),true)
  f.begin()
  f.saved.providerSessionId='worker-native'
  f.answer()
  f.end()
  const first=await read(requestId,true)
  assert.equal(first.status,'completed',first.code)
  assert.match(first.nativeHash,/^[a-f0-9]{64}$/u)
  assert.ok(!JSON.stringify(first).includes('worker-native'))
  assert.notEqual(f.d.planMatches(sessionId,false,first.nativeHash),true)
  await assert.rejects(send('next',false),/NATIVE_SESSION_CHANGED/u)
  await assert.rejects(send('next',false,'wrong'),/NATIVE_SESSION_CHANGED/u)
  mode.pending=false
  assert.equal(f.d.planMatches(sessionId,true,first.nativeHash),false)
  await assert.rejects(send('next',false,first.nativeHash),/NATIVE_PLAN_PENDING/u)
  delete mode.pending
  assert.equal(mode.active,true)
  assert.equal(f.calls.filter(x=>x==='prompt').length,1)
  await send('next',false,first.nativeHash)
  assert.equal(f.d.planMatches(sessionId,false,first.nativeHash),true)
  f.begin('next',2)
  f.answer('执行结果',2)
  f.end('completed',2)
  const reply=await read('next',false,first.nativeHash)
  assert.equal(reply.status,'completed',reply.code)
  assert.equal(reply.nativeHash,first.nativeHash)
  assert.deepEqual(f.events.filter(e=>e.type==='plan/mode').map(e=>e.data.active),[true,false])
  if(binding!==deepseek){
    f.saved.providerSessionId='switched'
    assert.equal(f.d.planMatches(sessionId,false,first.nativeHash),false)
    assert.notEqual((await read('next',false,first.nativeHash)).status,'completed')
  }
})
test('missing Plan controller, a queued mode switch and unverified native session never authorize implementation',async()=>{
  const f=setup()
  await f.create()
  const send=()=>f.d.send({sessionId,requestId,prompt,binding:agy,plan:true})
  await assert.rejects(send(),/NATIVE_PLAN_UNAVAILABLE/u)
  const state=withPlan(f)
  state.ignore=true
  await assert.rejects(send(),/NATIVE_PLAN_NOT_COMMITTED/u)
  assert.ok(!f.calls.includes('prompt'))
  state.ignore=false
  f.services.codingNsSessionModels.workflowPlan=undefined
  await assert.rejects(send(),/WORKFLOW_PLAN_ADAPTER_REQUIRED/u)
  f.services.codingNsSessionModels.workflowPlan=1
  await send()
  f.begin()
  f.answer()
  f.end()
  const reply=await f.d.inspect(sessionId,requestId,agy,prompt,undefined,{plan:true})
  assert.equal(reply.code,'NATIVE_SESSION_CHANGED')
})

test('an explicit model recheck requires a restored live binding, the original thread and a complete provider receipt',async()=>{
  async function setupChange(){
    const f=setup()
    await f.create()
    f.services.codingNsSidechat.nativeReceipts=true
    f.saved.providerSessionId='pinned'
    f.begin('previous')
    f.answer()
    f.end()
    const {thread}=await f.d.latest(sessionId,true)
    assert.match(thread,/^[0-9a-f]{64}$/u)
    await f.send()
    f.begin(requestId,2)
    const start=f.events.findLast(e=>e.type==='turn/start')
    f.emit('model/selection',{...f.selection,model:'different'})
    f.answer('真实结果',2)
    f.end('completed',2)
    f.emit('model/selection',{...f.selection})
    const receipt={role:'main',adapterId:f.saved.adapterId,requestId:'remote-turn',rpcId:requestId,
      dshTurn:2,dshStartSeq:start.seq,dshMessageId:user(requestId).id,openTools:0,phase:'completed'}
    f.services.historyImport={crossProvider:{supports:()=>true,receipt:()=>receipt}}
    const check=(opts={})=>f.d.inspect(sessionId,requestId,agy,prompt,undefined,{explicit:true,thread,...opts})
    return {f,check,receipt}
  }
  const {f,check,receipt}=await setupChange()
  assert.equal((await f.inspect()).code,'MODEL_CHANGED')
  for(const options of [{explicit:false},{thread:'other'},{thread:null}])
    assert.equal((await check(options)).code,'MODEL_CHANGED')
  for(const change of [{role:'side'},{adapterId:'codex'},{dshTurn:1},{dshStartSeq:0},{dshMessageId:'other'},
    {openTools:1},{openTools:undefined},{rpcId:'other'},{requestId:null},{phase:'uncertain'},{model:'different'},
    {nativeSessionId:'switched'}]){
    const orig={...receipt}
    Object.assign(receipt,change)
    assert.equal((await check()).code,'MODEL_CHANGED')
    for(const key of Object.keys(receipt))delete receipt[key]
    Object.assign(receipt,orig)
  }
  const ok=await check()
  assert.equal(ok.status,'completed')
  assert.equal(ok.text,'真实结果')
  assert.deepEqual(ok.reconciled,{turn:2,cursor:f.events.length-1,changes:2})
  assert.equal(f.calls.filter(x=>x==='prompt').length,1)
  assert.equal(f.calls.filter(x=>x==='select').length,1)
  for(const mutate of [x=>{x.saved.providerSessionId='new'},
    x=>{x.selection.model='switched'},
    x=>{x.services.codingNsSidechat.busy=()=>true},
    x=>{x.state.queue.push({placement:'context'})},
    x=>{x.services.codingNsSidechat.nativeReceipts=false},
    x=>{x.events.findLast(e=>e.type==='request/header').data.header.config.model='other'},
    x=>{x.events.findLast(e=>e.type==='assistant/message').data.message.source.model='other'},
    x=>{x.events.findLast(e=>e.type==='user/message'&&e.data.source.kind==='user').data.content=content('changed')},
    x=>{x.emit('user/message',user('other'))},
    x=>{x.emit('agent/inbox/spliced',{inserted:[]})}]){
    const sample=await setupChange()
    mutate(sample.f)
    assert.notEqual((await sample.check()).status,'completed')
  }
})

test('uses the isolated preset plan controller and never a shadowed root service',async()=>{
  const f=setup()
  const mode=withPlan(f)
  const local=f.agent.ctx.get('planMode')
  const wrong={get(){assert.fail('outside preset')},set(){assert.fail('outside preset')}}
  f.agent.ctx.get=()=>wrong
  f.services.planMode=wrong
  let exposed=false
  f.services.agentPresets={
    composedPreset:ctx=>ctx===f.agent.ctx?'standard':undefined,
    serviceFor(agent,name){
      assert.equal(agent,f.agent)
      assert.equal(name,'planMode')
      return exposed?local:undefined
    }
  }
  await f.create()
  const send=()=>f.d.send({sessionId,requestId,prompt,binding:agy,plan:true})
  await assert.rejects(send(),/NATIVE_PLAN_UNAVAILABLE/u)
  assert.equal(mode.active,false)
  exposed=true
  await send()
  assert.equal(mode.active,true)
  assert.ok(f.d.planMatches(sessionId,true))
  exposed=false
  assert.equal(f.d.planMatches(sessionId,true),false)
})

test('managed recheck distinguishes an ended reasoning-only turn from a completed handoff',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000})
  for(const empty of [true,false]){
    const f=setup()
    await f.create();await f.send();f.begin()
    f.answer(empty?'':'done');f.end()
    f.saved.providerSessionId='native'
    f.services.codingNsSidechat.nativeReceipts=true
    const proof={requestId:'native-request',role:'main',adapterId:'antigravity',rpcId:requestId,
      dshMessageId:'m-'+requestId,dshTurn:1,dshStartSeq:f.events.find(e=>e.type==='turn/start').seq,
      phase:empty?'completed':'uncertain',openTools:empty?0:1}
    let n=0
    const cross={supports:()=>true,receipt:()=>proof,async reconcileWorkflow(id,ref){
      n++
      assert.equal(id,sessionId)
      assert.equal(ref.check(),true)
      for(const k of ['adapterId','rpcId','dshMessageId','dshTurn','dshStartSeq'])assert.equal(ref[k],proof[k])
      assert.equal(ref.model,'gemini-4-neon')
      assert.equal(ref.effort,'xhigh')
      return {pending:false,status:'completed'}
    }}
    f.services.historyImport={crossProvider:cross}
    const inspect=check=>f.d.inspect(sessionId,requestId,agy,prompt,undefined,{managed:true,check})
    assert.equal((await inspect()).status,'running')
    t.mock.timers.tick(10001)
    assert.equal((await inspect()).retryable,true)
    assert.equal((await inspect(()=>false)).verified,undefined)
    assert.equal(n,0)
    if(!empty){
      assert.equal((await inspect(()=>true)).code,'NATIVE_RECEIPT_MISMATCH')
      Object.assign(proof,{phase:'completed',openTools:0})
    }
    const answer=await inspect(()=>true)
    assert.equal(answer.verified,true)
    assert.equal(answer.status,empty?'failed':'completed')
    if(empty)assert.equal(answer.code,'MISSING_FINAL_ANSWER')
    cross.reconcileWorkflow=async()=>{f.agent.session.seq++;return {pending:false,status:'completed'}}
    assert.equal((await inspect(()=>true)).code,'SESSION_CHANGED')
    assert.equal(f.calls.filter(c=>c==='prompt').length,1)
  }
})
