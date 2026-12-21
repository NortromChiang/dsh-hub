import assert from 'node:assert/strict'
import test from 'node:test'
const src=process.env.DSH_GUARD_SOURCE+'/history-'+(process.env.DSH_GUARD_ROLE==='linux'?'web':'mac')+'/src/'
const load=name=>import(src+name+'.mjs')
const {collectHistory}=await load('history-transcript')
const {createDshWriter,hostValidator}=await load('dsh-import')
const {completedTurnSnapshot}=await load('sidechat')
const {readCheckpoint,followSnapshot}=await load('cross-snapshot')
const {itemSource,historyView}=await load('history-projection')
const root=process.env.CODINGNS_STAGE0_RUNTIME_DIR
const {validateSessionLog}=await import(root+'/dsh-session-store/lib/index.js')
const {SESSION_FORMAT_VERSION}=await import(root+'/dsh-session/lib/index.js')
const record={entryKey:'b'.repeat(64),createdAt:1000,archived:false}
const item=(id,text,source)=>({type:'userMessage',id,text,source})
const message='[SCHEDULE REMINDER]\nuser example'
const data=[
  item('a',message,{kind:'user',rpcId:'mine'}),item('b','auto-note',{kind:'schedule'}),
  item('c','<system-reminder>system text'), item('d','goal-text',{kind:'goal'}),
  item('e','<heartbeat>old job'),
  {type:'commandExecution',id:'f',command:'neverRunThis',aggregatedOutput:'test-output'},
  {type:'imageView',id:'g'},{type:'agentMessage',id:'h',text:'visible answer'},
]
const statuses=['completed','failed','interrupted','cancelled',undefined]
const transcript=await collectHistory(async ({kind,turnId})=>kind==='turns'?
  {items:statuses.map((status,i)=>({status,id:'t'+i}))}:
  {items:turnId==='t0'?data:[item(turnId,'hello')]})
const writer=createDshWriter({validate:hostValidator(validateSessionLog),formatVersion:SESSION_FORMAT_VERSION})
test('real rc4 validation + inert imports and role-preserving handoff',async()=>{
  const events=writer.makeSeed({record,transcript})
  assert.equal(events.some(row=>row.type==='tool/call'),false)
  assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','error','interrupted','aborted','completed'])
  const persistence={open:async()=>({header:{id:'s',cwd:'/p'},read:async()=>({events}),close:async()=>{}})}
  const cp=await readCheckpoint(persistence,'s','/p',{follow:true})
  const {snapshot,budget}=followSnapshot(cp)
  assert.equal(budget.omitted.schedule,1);assert.equal(budget.omitted.tool,1)
  assert.equal(budget.omitted.unknown,2)
  assert.equal(cp.messages[0].text,message)
  assert.doesNotMatch(snapshot,/auto-note|system text|goal-text|old job|neverRunThis|test-output/)
  assert.equal(completedTurnSnapshot(events)[0].messages.length,2)
  const view=historyView({importer:{sideScope:()=>({entryKey:'e'}),resolveBoundSource:()=>({link:{}})},
    persistence,authorize:()=>({path:'/p'})})
  const detail=await view({sessionId:'s'})
  assert.equal(detail.turns[2].status,'失败');assert.equal(detail.turns[5].status,'未知')
  assert.doesNotMatch(JSON.stringify(detail),/test-output/)
  const seq=detail.turns[1].items.find(x=>x.tool).seq
  assert.match((await view({sessionId:'s',detailSeq:seq})).detail,/test-output/)
})
test('legacy import missing original source is never promoted from a reminder frame',()=>{
  const old={role:'user',type:'text'}
  const m={role:'user',source:{kind:'user'}}
  assert.equal(itemSource(old,m,message).origin,'unknown')
  assert.equal(itemSource(undefined,m,message).origin,'human')
})
