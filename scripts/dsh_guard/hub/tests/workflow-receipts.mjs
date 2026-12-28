import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

const src=resolve(process.env.DSH_GUARD_SOURCE,process.env.DSH_GUARD_ROLE==='linux'?'history-web':'history-mac','src')
const {createCrossProvider}=await import(join(src,'cross-provider.mjs'))
const {openCrossStore}=await import(join(src,'cross-store.mjs'))
const {createCodexSource,readCodexThreadCreator}=await import(join(src,'codex.mjs'))
const {agyWorkflow}=await import(join(src,'stop-proof.mjs'))
const {readDigest}=await import(join(src,'workflow-receipt.mjs'))
const sha=text=>createHash('sha256').update(text).digest('hex')
const settled={pending:false,status:'completed'},pending={pending:true}

async function setup(t,mode='read'){
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'workflow-proof-')))
  const id=randomUUID(),thread=randomUUID(),turn=randomUUID(),callId='exec-'+randomUUID(),rpcId=randomUUID()
  const agy=mode==='agy',read=mode==='read',model='example',effort='high',adapterId=agy?'antigravity':'codex'
  const project={projectId:'p',hostId:'h',workspaceId:'w',roots:[cwd],crossProvider:{[adapterId]:{model}}}
  const ws={id:'w',path:cwd,sessionIds:[id]},flags={thread,turn,model,effort,busy:false,account:'a',idle:true}
  const file=agy?join(cwd,'.gemini','antigravity-cli','brain',thread,'.system_generated','logs'):join(cwd,'sessions')
  const path=join(file,agy?'transcript.jsonl':'rollout-fixture-'+thread+'.jsonl')
  await mkdir(file,{recursive:true})
  const rpc={async request(method){
    if(method==='account/read')return {account:{type:'chatgpt'},requiresOpenaiAuth:true,userId:'u',
      workspaceRouting:{chatgptAccountId:flags.account}}
    if(method==='thread/list')return {data:[{id:thread,cwd,path,status:{type:flags.idle?'idle':'active'},modelProvider:'openai'}]}
    if(method==='thread/turns/list')return {data:[{id:flags.turn,status:'completed'}]}
    throw Error('Unexpected RPC')
  }}
  const adapter=agy?{
    async identity(){return {accountScope:'test',storeId:'store',hostId:'h'}},
    async confirmWorkflow(target,event,empty){return flags.idle&&await agyWorkflow(cwd,target,event,empty)}
  }:createCodexSource({hostId:'h',storeId:'s',rpc,
    readThreadCreator:(row,q)=>readCodexThreadCreator(cwd,process.getuid(),row,q)})
  adapter.hint={vendor:agy?'agy':'codex'}
  await adapter.identity()
  const configured={projects:[project],sources:[{adapter}],importStatePath:join(cwd,'state')}
  const events=[]
  const emit=(type,data)=>events.push({seq:events.length,type,data})
  const command='cat folder/private.txt',toolName='dsh_plan_readonly.read_only_command',input=JSON.stringify({command})
  const selected={provider:'codingns-cli-'+adapterId,model}
  emit('model/selection',selected)
  emit('sandbox/mode',{mode:read?'read-only':'danger-full-access'})
  emit('turn/start',{turn:4})
  emit('user/message',{id:'msg',role:'user',source:{kind:'user',rpcId},content:[{type:'text',text:'request'}]})
  emit('user/message',{role:'user',source:{kind:'time-context',form:'notice'}})
  if(read){
    emit('tool/call',{turn:4,callId,name:toolName,arguments:input})
    emit('tool/result',{turn:4,message:{source:{callId},content:[]}})
  }
  emit('assistant/message',{turn:4,message:{source:{kind:'model',...selected},role:'assistant',
    content:agy?[{type:'reasoning'}]:[{type:'text',text:'answer'}]}})
  emit('turn/end',{turn:4,reason:{kind:'completed'}})
  const persistence={async open(){return {header:{id,cwd},async read(i,n){return {events:events.slice(i,i+n)}},close(){}}}}
  const agent={session:{seq:events.length},status:'idle',inbox:{nextStep:[],nextTurn:[]}},remote=[]
  const proofs=[]
  const cli={nativeReceipts:true,inspect:()=>({adapterId,providerSessionId:flags.thread,modelId:flags.model,effortId:flags.effort,cwd}),
    busy:()=>flags.busy,askSubscription(){throw Error('Never dispatch')},verifyReadTool(q){proofs.push(q);return flags.proof}}
  const services={codingNsSidechat:cli,agents:{get:()=>agent},typertGateway:{getPendingRemoteEvents:()=>remote}}
  const start=()=>createCrossProvider({configured,persistence,isLocal:()=>true,getWorkspace:()=>ws,
    getService:k=>services[k],hasActivity:async()=>!!flags.active,importer:{sideScope(){},protectsSession:()=>false},binding:{inspect(){}}})
  let cross=start()
  const store=openCrossStore(join(cwd,'cross-provider.sqlite'))
  t.after(async()=>{cross.close();store.close();await rm(cwd,{recursive:true,force:true})})
  const dispatchContext={dshTurn:4,dshStartSeq:2,dshMessageId:'msg',rpcId}
  const run=cross.ordinary({sessionId:id,cwd,adapterId,modelId:model,dispatchContext})
  const ids={nativeSessionId:thread,...agy?{}:{nativeTurnId:turn}}
  run.native({kind:'dispatching',...ids})
  run.native({kind:'accepted',...ids})
  if(read)run.observe({type:'tool-event',callId,toolName,input,status:'running'})
  if(mode!=='late')run.native({kind:'terminal',...ids,outcome:'completed'})
  run.close()
  const receipt=()=>store.receipt(id,{latest:true})
  const before=receipt()
  cross.close()
  cross=start()
  const at=before.startedAt,started_at=Math.floor(at/1000)
  const event=payload=>({type:'event_msg',payload})
  const rows=agy?[
    {type:'USER_INPUT',status:'DONE',created_at:new Date(at).toISOString()},
    {type:'PLANNER_RESPONSE',status:'CANCELED',created_at:new Date(at).toISOString(),model:model+'-'+effort}
  ]:[
    {type:'session_meta',payload:{id:thread,cwd,account_scoped:true,creator_user_id:'u',creator_account_id:'a'}},
    event({type:'task_started',turn_id:turn,root_turn_id:turn,started_at}),
    {type:'turn_context',payload:{turn_id:turn,cwd,model,effort}},
    event({type:'item_completed',thread_id:thread,turn_id:turn,item:{type:'UserMessage'}}),
    {type:'response_item',payload:{type:'custom_tool_call',call_id:'outer',name:'exec'}},
    {type:'response_item',payload:{type:'custom_tool_call_output',call_id:'outer',output:'cancelled'}},
    event({type:'task_complete',turn_id:turn,root_turn_id:turn,started_at,completed_at:started_at,last_agent_message:'answer'})
  ]
  const write=()=>writeFile(path,rows.map(r=>JSON.stringify(r)+'\n').join(''))
  await write()
  const check=(changes={},signal)=>cross.reconcileWorkflow(id,{...dispatchContext,adapterId,model,effort,
    readOnly:read,check:()=>true,...changes},signal)
  const proof={callId,commandHash:sha(command),proofHash:sha('verified'),stopped:true}
  return {check,events,remote,flags,agent,proofs,proof,rows,write,store,receipt,before,id,thread,turn,command,toolName,callId,rpcId,cwd,cross}
}

test('workflow read requires independent matching stop proof across restart, preserves unknown tool outcome',async t=>{
  const f=await setup(t)
  assert.equal(f.before.openTools,1)
  assert.equal(f.before.status,'unknown')
  assert(!JSON.stringify(f.before).includes(f.command))
  for(const proof of [null,{...f.proof,stopped:false},{...f.proof,commandHash:sha('other')},
    {...f.proof,callId:'other'},{...f.proof,proofHash:null}]){
    f.flags.proof=proof
    assert.deepEqual(await f.check(),pending)
    assert.deepEqual(f.receipt(),f.before)
  }
  assert.deepEqual(f.proofs[0],{sessionId:f.id,nativeSessionId:f.thread,nativeTurnId:f.turn,
    dshTurn:4,rpcId:f.rpcId,callId:f.callId,startedAt:f.before.startedAt,completedAt:f.before.lastObservedAt,
    commandHash:sha(f.command),cwd:f.cwd})
  f.flags.proof=f.proof
  assert.deepEqual(await f.check(),settled)
  const row=f.receipt()
  assert.equal(row.openTools,0)
  assert.equal(row.requestId,f.before.requestId)
  assert.equal(row.recoveryProof.read.outcome,'unknown')
  assert.equal(row.recoveryProof.originalDigest,sha(JSON.stringify(f.before)))
  assert.equal(row.recoveryProof.read.proofHash,f.proof.proofHash)
  assert(!JSON.stringify(row).includes(f.command))
  assert.deepEqual(await f.check(),settled)
  assert.deepEqual(f.receipt(),row)
  assert.deepEqual(f.store.receipts(),[])
})

test('workflow verifier rejects stale route, caller, account, call, queue, native or candidate evidence',async t=>{
  const f=await setup(t)
  f.flags.proof=f.proof
  for(const changes of [{readOnly:false},{dshTurn:5},{dshStartSeq:4},{dshMessageId:'wrong'},
    {rpcId:'other'},{check:()=>false},{check:async()=>true},{check:()=>{throw Error('stopped')}}])
    assert.deepEqual(await f.check(changes),pending)
  for(const [key,value] of Object.entries({model:'other',account:'other',turn:randomUUID(),thread:randomUUID(),
    effort:'low',active:true,idle:false,busy:true})){
    const old=f.flags[key]
    f.flags[key]=value
    assert.deepEqual(await f.check(),pending,key)
    f.flags[key]=old
  }
  for(const queue of [f.remote,f.agent.inbox.nextTurn,f.agent.inbox.nextStep]){
    queue.push({agentId:f.id})
    assert.deepEqual(await f.check(),pending)
    queue.pop()
  }
  for(const [obj,key,value] of [[f.events[5].data,'arguments','{}'],[f.events[1].data,'mode','danger-full-access'],
    [f.events[3].data.source,'rpcId','other'],[f.rows.at(-1).payload,'last_agent_message','changed'],
    [f.rows[2].payload,'model','other'],[f.rows[5].payload,'call_id','other']]){
    const old=obj[key]
    obj[key]=value
    await f.write()
    assert.deepEqual(await f.check(),pending,key)
    obj[key]=old
  }
  await f.write()
  let checks=0
  assert.deepEqual(await f.check({check:()=>++checks<4}),pending)
  assert.deepEqual(await f.check({},AbortSignal.abort()),pending)
  assert.deepEqual(f.receipt(),f.before)
  assert.equal(f.proofs.length,1)
  assert.deepEqual(await f.check(),settled)
})

test('workflow late Codex terminal requires full exact anchor and atomic receipt, never a replay',async t=>{
  const f=await setup(t,'late')
  assert.equal(f.before.status,'unknown')
  assert.deepEqual(await f.check(),settled)
  assert.equal(f.receipt().recoveryReason,'workflow-native-completed')
  const race=await setup(t,'late')
  const changed={...race.before,conflict:true}
  let count=0
  assert.deepEqual(await race.check({check(){if(++count===3)race.store.record(changed)}}),pending)
  assert.deepEqual(race.receipt(),changed)
})

test('workflow confirms only an already settled empty AGY turn with exact idle and native window',async t=>{
  const f=await setup(t,'agy')
  f.flags.idle=false
  assert.deepEqual(await f.check(),pending)
  f.flags.idle=true
  assert.deepEqual(await f.check(),settled)
  const last=f.rows.at(-1)
  for(const [key,value] of [['model','changed'],['content','unexpected'],['status','RUNNING'],['created_at',new Date(0).toISOString()]]){
    const old=last[key]
    last[key]=value
    await f.write()
    assert.deepEqual(await f.check(),pending,key)
    last[key]=old
  }
  f.rows.push(f.rows[0])
  await f.write()
  assert.deepEqual(await f.check(),pending)
  assert.deepEqual(f.receipt(),f.before)
})

test('read exception admits only a single relative path in the built-in reader',()=>{
  const callId='exec-'+randomUUID(),toolName='dsh_plan_readonly.read_only_command'
  for(const command of ['cat /etc/passwd','cat ../file','cat a/../b','cat a; cat b','cat a b','cat -n a','sed a','cat a\n'])
    assert.equal(readDigest({toolName,callId,input:JSON.stringify({command})}),undefined)
  assert.equal(readDigest({toolName,callId,input:JSON.stringify({command:'cat folder/a-b.txt'})}),sha('cat folder/a-b.txt'))
})
