import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import test from 'node:test'

const src=resolve(process.env.DSH_GUARD_SOURCE,process.env.DSH_GUARD_ROLE==='linux'?'history-web':'history-mac','src')
const {createCodexSource,readCodexThreadCreator}=await import(join(src,'codex.mjs'))
const {createCrossProvider}=await import(join(src,'cross-provider.mjs'))
const {openCrossStore}=await import(join(src,'cross-store.mjs'))

async function fixture(t,mode='main',count=1) {
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'late-exit-')))
  const id=randomUUID(),thread=randomUUID(),turn=randomUUID(),side=mode==='side'
  const origin=side?randomUUID():thread
  const commands=Array.from({length:count},()=> 'exec-'+randomUUID())
  const project={projectId:'p',hostId:'h',workspaceId:'w',roots:[cwd],crossProvider:{codex:{model:'test'}}}
  const ws={id:'w',path:cwd,sessionIds:[id]}
  const path=join(cwd,'sessions','rollout-test-'+thread+'.jsonl')
  const flags={status:'interrupted',item:undefined,cursor:null,turn}
  const user={turnId:turn,item:{type:'userMessage'}}
  const rpc={async request(method,p) {
    if (method==='account/read') return {account:{type:'chatgpt'},requiresOpenaiAuth:true,userId:'u',workspaceRouting:{chatgptAccountId:'a'}}
    if (method==='thread/list') {
      assert.deepEqual(p.includedThreadIds,[thread])
      return {data:[{id:thread,cwd,path,status:{type:'notLoaded'},modelProvider:'openai'}]}
    }
    assert.equal(p.threadId,thread)
    if (method==='thread/turns/list') return {data:[{id:flags.turn,status:flags.status}]}
    assert.equal(method,'thread/items/list')
    assert.equal(p.turnId,turn)
    return {data:[user,...(flags.item?[{turnId:turn,item:flags.item}]:[])],nextCursor:flags.cursor}
  }}
  const adapter=createCodexSource({hostId:'h',storeId:'s',rpc,
    readThreadCreator:(row,q)=>readCodexThreadCreator(cwd,process.getuid(),row,q)})
  adapter.hint={vendor:'codex'}
  const configured={projects:[project],sources:[{adapter}],importStatePath:join(cwd,'state')}
  const events=[]
  function emit(type,data) { events.push({seq:events.length,type,data}) }
  emit('turn/start',{turn:7})
  emit('user/message',{id:'msg',role:'user',content:[{type:'text',text:'fixture'}]})
  for (const callId of commands) {
    emit('tool/call',{turn:7,callId,name:'bash'})
    emit('tool/result',{turn:7,message:{source:{callId},isError:true},error:{kind:'abort'}})
  }
  emit('turn/end',{turn:7,reason:{kind:'aborted'}})
  const persistence={async open(){return {header:{id,cwd},async read(i,n){return {events:events.slice(i,i+n)}},close(){}}}}
  const bills=[]
  const input={sessionId:id,cwd,modelId:'test',adapterId:'codex',epoch:0,
    dispatchContext:{dshMessageId:'msg',dshTurn:7,dshStartSeq:0}}
  const ids={nativeSessionId:thread,nativeTurnId:turn}
  function interrupted(native,observe) {
    native({kind:'dispatching',...ids})
    native({kind:'accepted',...ids})
    for(const callId of commands) observe({type:'tool-event',status:'running',callId,input:'private-command'})
    native({kind:'terminal',...ids,outcome:'cancel'})
  }
  let sends=0
  const provider={nativeReceipts:true,inspect:()=>({adapterId:'codex',providerSessionId:origin,modelId:'test',cwd}),
    prepareHandoff:()=>true,askSubscription:async({onSideEvent,onNativeReceipt})=>{
      sends++
      interrupted(onNativeReceipt,onSideEvent)
      throw Error('stream lost')
    }}
  const services={codingNsSidechat:provider,crossUsage:{record:e=>bills.push(e)}}
  const start=()=>createCrossProvider({configured,persistence,isLocal:()=>true,getWorkspace:()=>ws,
    getService:k=>services[k],hasActivity:()=>false,importer:{sideScope(){},protectsSession:()=>false},binding:{inspect(){}}})
  let cross=start(),request=randomUUID()
  const store=openCrossStore(join(cwd,'cross-provider.sqlite'))
  t.after(async()=>{cross.close();store.close();await rm(cwd,{recursive:true,force:true})})
  const req=(action,body={})=>cross.request({action,sessionId:id,requestId:request,epoch:0,...body},new AbortController().signal)
  if (side) {
    await assert.rejects(req('cross-ask',{follow:true,question:'side',model:'test',target:'codex',sideRevision:0}),/stream lost/)
  } else {
    const run=cross.ordinary(input)
    interrupted(run.native,run.observe)
    request=store.pending(id).requestId
    run.close()
  }
  const receipt=()=>store.receipt(id,request)
  const initial=receipt()
  assert.deepEqual(initial.commandIds,commands)
  assert(!JSON.stringify(initial).includes('private-command'))
  if (mode==='legacy') {
    delete initial.commandIds
    store.record(initial)
  }
  cross.close()
  cross=start()
  const recheck=()=>req('cross-recheck',side?{role:'side'}:{})
  const pending=async()=>{
    assert.deepEqual(await recheck(),{pending:true})
    assert.equal(receipt().status,'unknown')
    assert.equal(receipt().openTools,count)
    if(!side)assert.equal(cross.canCompact(id),false)
    assert.equal(bills.length,0)
  }
  const startSec=Math.floor(initial.startedAt/1000),end=initial.startedAt+40000
  const msg=payload=>({type:'event_msg',payload})
  const item=value=>msg({type:'item_completed',turn_id:turn,thread_id:thread,item:value})
  const rows=[
    {type:'session_meta',payload:{id:thread,cwd,account_scoped:true,creator_user_id:'u',creator_account_id:'a'}},
    msg({type:'task_started',turn_id:turn,root_turn_id:turn,started_at:startSec}),
    {type:'turn_context',payload:{turn_id:turn,cwd}},
    item({type:'UserMessage'}),
    ...commands.flatMap((_,i)=>[
      {type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:'call_'+i,status:'completed'}},
      {type:'response_item',payload:{type:'custom_tool_call_output',call_id:'call_'+i,output:'aborted by user after 4.0s'}},
    ]),
    msg({type:'turn_aborted',turn_id:turn,root_turn_id:turn,started_at:startSec,completed_at:startSec+4,reason:'interrupted'}),
    ...commands.map((id,i)=>msg({type:'item_completed',turn_id:turn,thread_id:thread,
      started_at_ms:initial.startedAt,completed_at_ms:end+i,item:{type:'CommandExecution',id,source:'unified_exec_startup',
        cwd:pathToFileURL(cwd).href,status:'completed',exit_code:0,aggregated_output:'private-output'}}))
  ]
  await mkdir(join(cwd,'sessions'))
  const write=(items=rows,suffix='\n')=>writeFile(path,items.map(row=>JSON.stringify(row)).join('\n')+suffix)
  await write()
  const finish=async()=>{
    assert.deepEqual(await recheck(),{pending:false,status:'cancel',...(side ? {} : {planExit:false})})
    assert.deepEqual(await recheck(),{pending:false})
    assert.equal(receipt().phase,'cancelled')
    assert.equal(receipt().openTools,0)
    assert.equal(receipt().lastCommandExitAt,end+count-1)
    assert(!JSON.stringify(receipt()).includes('private-output'))
    assert.equal(cross.canCompact(id),true)
    assert.equal(bills.length,side?1:0)
    assert.equal(sends,side?1:0)
  }
  return {flags,events,rows,commands,pending,finish,write}
}

test('legacy ordinary writer needs matching DSH call and late native process exit, not synthetic tool/result',async t=>{
  const f=await fixture(t,'legacy')
  await f.write(f.rows.slice(0,-1))
  await f.pending()
  await f.write()
  for (const [data,key] of [[f.events[2].data,'callId'],[f.events[1].data,'id'],[f.events[2].data,'name']]) {
    const old=data[key]
    data[key]='exec-'+randomUUID()
    await f.pending()
    data[key]=old
  }
  await f.finish()
})

test('invalid, incomplete, duplicate, unassociated, active or conflicting native command evidence stays locked',async t=>{
  const f=await fixture(t)
  for (const mutate of [
    rows=>rows.splice(1,1),rows=>rows.splice(3,1),rows=>rows.splice(4,1),
    rows=>rows.splice(5,1),rows=>rows.splice(6,1),rows=>rows.pop(),
    rows=>rows.push(rows.at(-1)),rows=>rows.push(rows[1]),
    rows=>{rows[5].payload.call_id='not-the-call'},
    rows=>{rows[6].payload.completed_at=0},
    rows=>{rows[1].payload.root_turn_id=randomUUID()},
    rows=>{rows.at(-1).payload.started_at_ms+=10000},
    rows=>{rows[4].payload.name='different-tool'},
    rows=>{rows.at(-1).payload.thread_id=randomUUID()},
    rows=>{rows.at(-1).payload.turn_id=randomUUID()},
    rows=>{rows.at(-1).payload.item.id='exec-'+randomUUID()},
    rows=>{rows.at(-1).payload.item.type='AgentToolCall'},
    rows=>{rows.at(-1).payload.item.status='inProgress'},
    rows=>{rows.at(-1).payload.item.exit_code=null},
    rows=>{rows.at(-1).payload.item.exit_code=1},
    rows=>{rows.at(-1).payload.item.cwd='file:///elsewhere'},
  ]) {
    const rows=structuredClone(f.rows)
    mutate(rows)
    await f.write(rows)
    await f.pending()
  }
  await f.write(f.rows,'')
  await f.pending()
  await f.write(f.rows,'\n{"partial"')
  await f.pending()
  await f.write()
  const valid={type:'commandExecution',id:f.commands[0],exitCode:0,status:'completed'}
  for(const [key,value] of [
    ['turn',randomUUID()],['status','completed'],['cursor','partial'],
    ['item',{...valid,id:'exec-'+randomUUID()}],['item',{...valid,status:'inProgress'}],
    ['item',{...valid,status:'failed',exitCode:2}],['item',{type:'collabAgentToolCall'}],
  ]) {
    const old=f.flags[key]
    f.flags[key]=value
    await f.pending()
    f.flags[key]=old
  }
  f.flags.item=valid
  await f.finish()
})

test('interrupted side with two open commands survives restart and waits for both exact exits without resend',async t=>{
  const f=await fixture(t,'side',2)
  await f.write(f.rows.slice(0,-1))
  await f.pending()
  const last=f.rows.at(-1).payload.item
  last.status='failed'
  last.exit_code=143
  await f.write()
  await f.finish()
})

import './workflow-receipts.mjs'
