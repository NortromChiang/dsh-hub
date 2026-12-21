// Run with Node's test runner. Normal replay reads active_releases.py and
// uses the pinned adapter tarball. DSH_GUARD_SOURCE selects a candidate's
// src/ next to its manifest.json. Set DSH_GUARD_ROLE=linux to exercise Web.
// Only disposable SQLite journals and synthetic native events are used.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { basename, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { PassThrough } from 'node:stream'

const hub=resolve(import.meta.dirname,'../..')
const releases=join(hub,'release/latest')
const role=process.env.DSH_GUARD_ROLE || 'mac'
assert.ok(['mac','linux'].includes(role))
const root=join(hub,'source/plugins/history-catalog',role==='linux'?'web':'mac','src')
const load=name=>import(pathToFileURL(join(root,name+'.mjs')))
const manifest=JSON.parse(await readFile(join(hub,'release/manifest.json'),'utf8'))
const spec=manifest.profiles[role]['@jingyi0605/codingns4dsh']
assert.match(spec.version,/\.ux\.\d+$/u)
assert.equal(basename(spec.file),spec.file)
const pkg=join(releases,spec.file)
assert.equal(await realpath(pkg),pkg)
assert.equal(createHash('sha256').update(await readFile(pkg)).digest('hex'),spec.sha256)
const tmpRoot=resolve(hub,'../_tmp')
const tmp=resolve(process.env.TMPDIR || tmpRoot)
const stage=await mkdtemp(join(tmp.startsWith(tmpRoot+sep) ? tmp : tmpRoot,'receipt-replay-'))
const cleanup=()=>rm(stage,{recursive:true,force:true})
after(cleanup)
const dist=join(stage,'package/data/build/dist/host/cli-adapters')
async function adapters(){
  try {
    execFileSync('/usr/bin/tar',['-xzf',pkg,'-C',stage,'package/package.json','package/data/build/dist'])
    assert.equal(JSON.parse(await readFile(join(stage,'package/package.json'),'utf8')).version,spec.version)
    await symlink(process.env.DSH_CODINGNS_MODULES || join(hub,'source/plugins/codingns4dsh/node_modules'),join(stage,'node_modules'),'dir')
    const files=['automatic-turn','registry','session-store','codex-driver']
    return await Promise.all(files.map(name=>import(pathToFileURL(join(dist,name+'.js')))))
  } catch(error) {
    await cleanup()
    throw error
  }
}
const [
  {openAutomaticTurnJournal,readAutomaticTurn,automaticPrompt},
  {CodingNsCliAdapterRegistry},{CodingNsCliSessionStore},{CodexAppServerDriver},
]=await adapters()
const { reconcileAutomatic }=await load('a4-reconcile')
const { createCrossProvider }=await load('cross-provider')
const { projectTaskLookup }=await load('task-identity')
const { planFold }=await load('plan-review')
const nativeReceipts=typeof (await load('cross-provider')).createCrossProvider==='function' && Number(spec.directory.slice('codingns4dsh-ux'.length))>=27
const today=Date.parse('2026-12-19T01:00Z'), tomorrow=today+86400000
const binding={adapterId:'codex',sessionId:'dsh-1',hostId:'host',accountScope:'account',storeId:'store',
  projectId:'p',workspaceId:'w',sourceId:'codex',entryKey:'imported',nativeSessionId:'original',model:'fixture'}
const scratch=async()=>mkdtemp(join(stage,'run-'))
const occurrence=(stamp,id='daily',prompt='same recurring prompt')=>({
  schedule_id:id, occurrence_at:new Date(stamp).toISOString(), reminder_prompt:prompt,
})
const batch=(...rows)=>readAutomaticTurn({role:'user',source:{kind:'schedule'},id:randomUUID(),
  content:'[SCHEDULE REMINDER BATCH]\nOffline fixture\nreminders_json: '+JSON.stringify(rows)})
function native(turns,body='same recurring prompt') {
  const lookedUp=[]
  return {link:binding,lookedUp,async readPage({kind,turnId,cursor}) {
    if (kind==='turns') {
      const i=cursor ? Number(cursor) : 0
      return {items:turns.slice(i,i+1),nextCursor:i+1<turns.length?String(i+1):null}
    }
    lookedUp.push(turnId)
    return {items:[{turnId,item:{type:'userMessage',content:[{type:'text',text:body}]}}]}
  }}
}
test('journal reload: uncertain day 1 and overlapping day 2 reminder batch do not share a response',async t=>{
  const dir=await scratch(), file=join(dir,'journal.sqlite')
  let journal=openAutomaticTurnJournal(file), now=today
  t.after(async()=>{journal.close();await rm(dir,{recursive:true,force:true})})
  t.mock.method(Date,'now',()=>now)
  const reload=()=>{journal.close();journal=openAutomaticTurnJournal(file)}
  const original=journal.claim(binding,batch(occurrence(today)),11)
  journal.finish(original.batch,false)
  reload()
  now=tomorrow
  const mixed=journal.claim(binding,batch(occurrence(today),occurrence(tomorrow)),12)
  assert.equal(mixed.events.length,1)
  assert.equal(mixed.duplicates.length,1)
  assert.equal(automaticPrompt(mixed.events),automaticPrompt(original.events))
  const [prior]=mixed.duplicates
  assert.equal(prior.phase,'uncertain')
  assert.equal(prior.nativeTurnId,null)
  journal.accept(mixed.batch,binding.nativeSessionId,'next')
  journal.finish(mixed.batch,true)
  reload()
  for(const status of ['completed','failed','inProgress','interrupted']) {
    const page=native([{id:'next',status,startedAt:now}])
    assert.equal(await reconcileAutomatic(page,prior),null)
    assert.deepEqual(page.lookedUp,[])
  }
  const late=journal.claim(binding,batch(occurrence(today),occurrence(tomorrow)),13)
  assert.deepEqual(late.events,[])
  assert.deepEqual(late.duplicates.map(x=>x.phase),['uncertain','complete'])
  assert.equal((await reconcileAutomatic(native([{id:'candidate',status:'failed',startedAt:today+1500}]),prior)),null)
  assert.equal(await reconcileAutomatic(native([{id:'a',status:'completed',startedAt:today+50},{id:'b',status:'completed',startedAt:today+100}]),prior),null)
  const proof=await reconcileAutomatic(native([{id:'current',status:'completed',startedAt:today+900},{id:'next',status:'completed',startedAt:tomorrow}]),prior)
  assert.deepEqual(proof,{nativeTurnId:'current'})
  journal.observed(prior.batch,proof.nativeTurnId)
  reload()
  assert.deepEqual(journal.receipts().map(r=>[r.phase,r.nativeTurnId]),[['observed','current'],['complete','next']])
  assert.deepEqual(journal.claim({...binding,adapterId:'antigravity'},batch(occurrence(today)),14).events,[])
})
test('pending automatic claim remains non-replayable across a simulated hard process exit and overlap',async t=>{
  const dir=await scratch(), file=join(dir,'journal.sqlite')
  let journal=openAutomaticTurnJournal(file)
  t.after(async()=>{journal.close();await rm(dir,{recursive:true,force:true})})
  t.mock.method(Date,'now',()=>today)
  const first=journal.claim(binding,batch(occurrence(today)),1)
  journal.close()
  journal=openAutomaticTurnJournal(file)
  const again=journal.claim(binding,batch(occurrence(today)),2)
  assert.equal(again.duplicates[0].batch,first.batch)
  assert.equal(again.duplicates[0].phase,'sending')
  assert.equal(again.events.length,0)
  journal.accept(first.batch,binding.nativeSessionId,'accepted')
  journal.close()
  journal=openAutomaticTurnJournal(file)
  const next=journal.claim(binding,batch(occurrence(today)),3)
  assert.equal(next.duplicates[0].phase,'accepted')
  assert.equal(next.events.length,0)
  assert.equal(await reconcileAutomatic(native([{id:'wrong-turn',startedAt:today,status:'completed'}]),next.duplicates[0]),null)
  assert.equal(await reconcileAutomatic(native([{id:'accepted',startedAt:today,status:'failed'}]),next.duplicates[0]),null)
  assert.equal(journal.receipts().length,1)
})

async function fixture(t){
  const cwd=await scratch()
  const link={...binding,cwd},sessionId=link.sessionId
  const workspace={id:'w',path:cwd,sessionIds:[sessionId]}
  const project={projectId:'p',hostId:'host',workspaceId:'w',roots:[cwd],
    crossProvider:{codex:{model:'fixture'},antigravity:{model:'other'}}}
  const events=[{type:'turn/start',data:{turn:1}},{type:'user/message',data:{role:'user',content:[{type:'text',text:'task'}]}},{type:'turn/end',data:{turn:1,reason:{kind:'failed'}}}].map((e,seq)=>({...e,seq}))
  let cross,submitted=0,mode='success',pause
  const importer={protectsSession:()=>true,sideScope:()=>({projectId:'p',entryKey:link.entryKey}),verifyContinuation:async()=>{pause?.();return true}}
  const driver={
    descriptor:{id:'codex',name:'Codex'},
    async *executeTurn(input) {
      submitted++
      input.onNativeReceipt?.({kind:'preparing'})
      const id=input.sideSnapshot?'native-side':link.nativeSessionId
      yield {type:'session-binding',providerSessionId:id}
      input.onNativeReceipt?.({kind:'dispatching',nativeSessionId:id})
      input.onNativeReceipt?.({kind:'accepted',nativeSessionId:id,nativeTurnId:'native-turn'})
      await input.onNativeTurnAccepted(id,'native-turn')
      if(mode==='loss'||mode==='cancel'){
        yield {type:'tool-event',toolName:'edit',callId:'c',status:'started',input:'private-tool-input'}
        if(mode==='loss')throw Error('transport closed')
        yield {type:'finish',reason:'cancel'}
        return
      }
      yield {type:'usage',inputTokens:11,outputTokens:1,totalTokens:12}
      yield {type:'text-delta',text:'synthetic'}
      input.onNativeReceipt?.({kind:'terminal',nativeSessionId:id,nativeTurnId:'native-turn',outcome:'completed'})
      yield {type:'finish',reason:'stop'}
    },
  }
  const registry=new CodingNsCliAdapterRegistry([driver,{descriptor:{id:'antigravity',name:'AGY'}}],{},{
    sessionStore:new CodingNsCliSessionStore({persistence:{async write(){}}}),
    verifyHistoryTarget:async()=>true,historyImport:()=>({...importer,crossProvider:cross}),
  })
  const bridge={nativeReceipts,prepareHandoff:(id,target)=>registry.prepareHandoff(id,target),askSubscription:opts=>registry.askSubscription(opts),select(){}}
  const sources=['codex','agy'].map(vendor=>({adapter:{hint:{vendor},identity:async()=>({hostId:'host',accountScope:'account',storeId:'store'})}}))
  const settings={importer,binding:{inspect:id=>registry.inspectHistoryBinding(id)},getWorkspace:()=>workspace,isLocal:()=>true,
    getService:name=>name==='codingNsSidechat'?bridge:undefined,
    configured:{projects:[project],sources,importStatePath:join(cwd,'state')},
    persistence:{open:async()=>({header:{id:sessionId,cwd},read:async(start,size)=>({events:events.slice(start,start+size)}),close(){}})}}
  await registry.bindHistorySession(link)
  cross=createCrossProvider(settings)
  t.after(async()=>{cross.close();await registry.dispose();await rm(cwd,{recursive:true,force:true})})
  const req=(action,fields={})=>cross.request({action,sessionId,requestId:randomUUID(),epoch:0,...fields},new AbortController().signal)
  return {registry,req,mode:value=>mode=value,calls:()=>submitted,pause:f=>pause=f,
    run:(signal,gate)=>Array.fromAsync(registry.execute({sessionId,providerSessionId:link.nativeSessionId,adapterId:'codex',cwd,prompt:'example',messages:[],signal},undefined,gate)),
    restart:()=>{cross.close();cross=createCrossProvider(settings)},
    lookup:(scope='account')=>projectTaskLookup(project,{workspace,importer,crossProvider:cross})(
      {vendor:'codex',hostId:'host',accountScope:scope,storeId:'store',origin:'codex-local'}, {nativeId:'native-side',cwd,accountScope:scope}),
    side:(requestId=randomUUID())=>req('cross-ask',{target:'codex',model:'fixture',permission:'full-access',follow:true,question:'edit',requestId}),
    receipts:()=>cross.receipts(),ids:()=>cross.identityReceipts(),latest:()=>cross.receipt(sessionId,{latest:true}),
  }
}
test('actual registry + cross-provider + SQLite: cancellation before dispatch never blocks the next prompt',async t=>{
 const f=await fixture(t)
 for (const phase of ['before','during-checks','after-claim']) {
   const signal=new AbortController()
   if(phase==='before')signal.abort()
   f.pause(()=>{if(phase==='during-checks')signal.abort()})
   await assert.rejects(f.run(signal.signal,()=>signal.abort()),{name:'AbortError'})
   f.restart()
   assert.equal((await f.req('cross-state')).pending,false)
   assert.equal(f.calls(),0)
 }
 if(nativeReceipts){
   assert.equal(f.latest().phase,'not-dispatched')
   assert.equal(f.receipts().length,0,'an unsent request has no usage record')
 } else {
   assert.equal(f.receipts().length,1)
   assert.equal(f.receipts()[0].status,'cancel')
 }
 await f.run(new AbortController().signal)
 assert.equal(f.calls(),1)
 assert.equal(f.receipts().at(-1).status,'completed')
 const details=f.registry.selectionDetails(binding.sessionId)
 assert.equal(details.last.model,'fixture')
 assert.equal(details.last.adapterId,'codex')
})
for(const mode of ['loss','cancel'])test('real side bridge + SQLite: after '+mode+' identity survives restart without metering or replay',async t=>{
 const f=await fixture(t)
 f.mode(mode)
 const requestId=randomUUID()
 await assert.rejects(f.side(requestId))
 f.restart()
 const page=await f.req('cross-side')
 assert.equal(page.sidePending.state,'unknown')
 assert.match(page.sidePending.reason,/工具/)
 assert.equal(page.sideTurns[0].status,'unknown')
 assert.equal(page.sideTurns[0].completedAt,undefined)
 assert.equal(f.ids()[0].nativeTurnId,'native-turn')
 assert.doesNotMatch(JSON.stringify([f.ids(),page]),/private-tool-input/)
 assert.deepEqual(f.lookup(),{taskRole:'side',ownerSessionId:binding.sessionId})
 assert.equal(f.lookup('other'),undefined)
 await assert.rejects(f.side())
 assert.equal(f.calls(),1)
 if(nativeReceipts){
   await assert.rejects(f.req('cross-resolve-side',{requestId,acknowledge:true,sideRevision:page.sideRevision}))
   f.restart()
   assert.deepEqual(f.lookup(),{taskRole:'side',ownerSessionId:binding.sessionId})
   assert.deepEqual(f.receipts(),[])
   await assert.rejects(f.side(requestId))
   await assert.rejects(f.side())
   assert.equal(f.calls(),1)
   assert.equal(f.registry.selectionDetails(binding.sessionId).last,undefined)
   return
 }
 await f.req('cross-resolve-side',{requestId,acknowledge:true,sideRevision:page.sideRevision})
 f.restart()
 assert.deepEqual(f.lookup(),{taskRole:'side',ownerSessionId:binding.sessionId})
 assert.deepEqual(f.receipts(),[])
 await assert.rejects(f.side(requestId))
 assert.equal(f.calls(),1)
 f.mode('success')
 await f.side()
 assert.equal(f.receipts().length,1)
 assert.equal(f.calls(),2)
 assert.equal(f.registry.selectionDetails(binding.sessionId).last,undefined)
})
test('main with an unfinished tool retains its unknown lock after a driver abort and reload',async t=>{
 const f=await fixture(t)
 f.mode('cancel')
 await f.run(new AbortController().signal)
 f.restart()
 assert.match((await f.req('cross-state')).pendingReason,/工具/)
 assert.deepEqual(await f.req('cross-recheck'),{pending:true})
 await assert.rejects(f.run(new AbortController().signal))
 await assert.rejects(f.req('cross-schedule',{target:'antigravity',model:'other'}))
 assert.equal(f.calls(),1)
})
test('a failed turn can be handed off when no uncertain writer, queue or tool remains',async t=>{
 const f=await fixture(t)
 const state=await f.req('cross-schedule',{target:'antigravity',model:'other'})
 assert.equal(state.owner,'antigravity')
 f.restart()
 assert.equal((await f.req('cross-state')).owner,'antigravity')
 assert.equal(f.calls(),0)
})

// Exercise the shipped decoder, not a second implementation of its framing.
// All RPCs, including account validation and initialization, stay in memory.
async function nativePlan(body, {chunks=[body.slice(0,8)], final=body, itemId='native-plan'}={}) {
  const cwd=await scratch()
  const signature=(...keys)=>createHash('sha256').update(JSON.stringify(keys)).digest('hex')
  const link={...binding,cwd,storeId:signature('codex:local-store',process.getuid(),cwd),
    accountScope:signature('codex:chatgpt','offline','account')}
  const thread={id:link.nativeSessionId,modelProvider:'openai',cwd,source:'appServer',
    status:{type:'idle'},canAcceptDirectInput:true,reasoningEffort:'low'}
  const rpc={
    initialize:{codexHome:cwd},
    'account/read':{account:{type:'chatgpt'},requiresOpenaiAuth:true,userId:'offline',workspaceRouting:{chatgptAccountId:'account'}},
    'thread/read':{thread},'thread/list':{data:[thread],nextCursor:null},
    'thread/resume':{thread,model:link.model},'config/read':{config:{}},
    'collaborationMode/list':{data:[{mode:'plan'},{mode:'default'}]},
  }
  const driver=new CodexAppServerDriver({
    subscriptionOnly:true,codexHome:cwd,binaries:['offline-fake'],
    spawnSync:()=>({status:0,stdout:'codex 1.0.0',stderr:''}),
    spawn:()=>{
      const stdout=new PassThrough(),stderr=new PassThrough()
      const send=message=>stdout.write(JSON.stringify(message)+'\n')
      const stdin={write(raw){
        const {id,method,params}=JSON.parse(raw)
        if(id===undefined)return
        if(method==='turn/start'){
          assert.equal(params.collaborationMode.mode,'plan')
          const ctx={threadId:thread.id,turnId:'native-turn',itemId:'native-plan'}
          for(const delta of chunks)send({method:'item/plan/delta',params:{...ctx,delta}})
          if(final!==null)send({method:'item/completed',params:{...ctx,itemId,item:{type:'plan',id:itemId,text:final}}})
          send({id,result:{turn:{id:ctx.turnId,status:'completed'}}})
          return
        }
        assert.ok(Object.hasOwn(rpc,method),'unexpected RPC '+method)
        send({id,result:rpc[method]})
      }}
      return {stdin,stdout,stderr,kill(){stdout.end();stderr.end();return true}}
    },
  })
  try {
    const proof=[]
    const stream=driver.executeTurn({onNativeReceipt:r=>proof.push(r),adapterId:'codex',sessionId:link.sessionId,providerSessionId:thread.id,
      modelId:link.model,cwd,historyBinding:link,plan:true,messages:[],prompt:'fixture',
      permission:{sandboxMode:'read-only',approvalPolicy:'never'}})
    const events=await Array.fromAsync(stream)
    assert.ok(events.some(e=>e.type==='finish'&&e.reason==='stop'))
    if (nativeReceipts) {
      const end=proof.find(e=>e.kind==='terminal')
      assert.equal(end?.nativeTurnId,'native-turn')
      assert.equal(end?.nativeSessionId,thread.id)
      assert.equal(end?.outcome,'completed')
      const plan=proof.filter(e=>e.kind==='plan')
      if(final===null || itemId!=='native-plan' || !final.startsWith(chunks.join(''))) assert.deepEqual(plan,[])
      else {
        assert.equal(plan.length,1)
        assert.equal(plan[0].nativeTurnId,'native-turn')
        assert.equal(plan[0].itemId,itemId)
        assert.equal(plan[0].markdown,final)
      }
    }
    const text=events.filter(e=>e.type==='text-delta').map(e=>e.text).join('')
    const fold=planFold()
    const log=[['plan/mode',{active:true}],['turn/start',{turn:1}],
      ['assistant/message',{turn:1,message:{content:[{type:'text',text}]}}],
      ['turn/end',{turn:1,reason:{kind:'completed'}}]]
    log.forEach(([type,data],seq)=>fold.push({type,data,seq}))
    return fold.result()
  } finally {await driver.dispose()}
}
test('native Plan stream retains all later constraints and refuses ambiguous or incomplete output',async()=>{
  const body=['# 说明','1. 解析 </proposed_plan>','2. 测试 `<proposed_plan>`',
    '   ~~~xml','~~~中文示例','</proposed_plan>','   ~~~~','3. 只测试，严禁部署。'].join('\n')
  const result=await nativePlan(body)
  assert.equal(result?.markdown,body)
  assert.equal(result.actionable,true)
  assert.ok(!(await nativePlan(body,{final:null}))?.actionable)
  assert.ok(!(await nativePlan('# 标题\n1. 测试\n</proposed_plan>\n~~~xml\n2. 暂不部署。'))?.actionable)
})
test('native Plan must not authorize a partial stream if only the turn completes, for every closing tag split',async()=>{
  const prefix='# 标题\r\n1. 测试\r\n   ', close='</proposed_plan>', suffix='\r\n2. 暂不部署。'
  const body=prefix+close+suffix
  for(let i=0;i<=close.length;i++) {
    const chunks=[prefix+close.slice(0,i),close.slice(i)+suffix]
    assert.ok(!(await nativePlan(body,{chunks,final:null}))?.actionable,'unexpected approval at split '+i)
  }
  const chunks=[...body]
  assert.ok(!(await nativePlan(body,{chunks,final:prefix+close+'\r\n2. 禁止提交。'}))?.actionable)
  assert.ok(!(await nativePlan(body,{chunks,itemId:'unrelated-plan'}))?.actionable)
  const valid='~~~中文\n'+body+'\n~~~\n3. 必须等待确认。'
  const result=await nativePlan(valid,{chunks:[...valid]})
  assert.equal(result?.markdown,valid)
  assert.equal(result.actionable,true)
})
