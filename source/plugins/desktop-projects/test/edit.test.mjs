import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
const code=readFileSync(process.env.DSH_GUARD_SOURCE ? process.env.DSH_GUARD_SOURCE+'/tree/ui/common.js' : new URL('../ui/common.js',import.meta.url),'utf8')
const edit=runInNewContext(code+';({editCut,assertEditable,readEdit,sendEdit})',{require:()=>({}),crypto,AbortSignal})
const message={id:'m',role:'user',source:{kind:'user'},content:[{type:'text',text:'original'}]}
const e=(seq,type,data={})=>({seq,type,data})
const log=[e(0,'permission/preset'),e(1,'turn/end'),e(2,'model/selection'),e(3,'agent/inbox/spliced',{inserted:[message]}),
  e(4,'turn/start'),e(5,'agent/inbox/spliced',{inserted:[],removedCount:1}),e(6,'user/message',message),
  e(7,'assistant/message'),e(8,'turn/end',{reason:'cancelled'})]
const idle={running:false,cursor:8,queue:[],pendingInput:[]}
test('cut precedes the exact user admission and excludes the old response, even on a stopped first turn',()=>{
  const result=edit.editCut(log,'m')
  assert.equal(result.atSeq,2)
  assert.equal(result.text,'original')
  assert.equal(edit.editCut([log[0],...log.slice(3)].map((v,seq)=>({...v,seq})),'m').atSeq,0)
  assert.equal(edit.editCut([...log,e(9,'turn/start'),e(10,'turn/end')],'m').atSeq,2)
  assert.throws(()=>edit.editCut(log,'bad'))
  assert.throws(()=>edit.editCut(log.map(v=>v.seq===6?{...v,data:{...message,source:{kind:'schedule'}}}:v),'m'))
  assert.throws(()=>edit.editCut(log.filter(v=>v.seq!==3),'m'))
})
test('running, pending input, queued or stale operations are rejected before sending',()=>{
  edit.assertEditable(idle,8)
  for (const delta of [{running:true},{pendingInput:['approval']},{queue:[1]},{cursor:9}, {pendingInput:null}])
    assert.throws(()=>edit.assertEditable({...idle,...delta},8))
})

function host({adapterId='antigravity',images=[],noReceipt=false,broken=false,again=false}={}){
  const calls=[]
  let current={workspaceId:'archive',path:'/qa',sessionIds:['s']}
  const ctx={get:key=>({workspaces:{list:{getSnapshot:()=>({items:current?[current]:[]})}}})[key]}
  let config={adapterId,modelId:'chosen',effortId:'low',nativeApprovalMode:'full-access'}
  let state={...idle}
  const events=log.map(e=>e.type==='user/message'?{...e,data:{...message,content:[...message.content,...images]}}:e)
  function serve(method,input){
    calls.push({method,input})
    assert.equal(input.sessionId??input.address?.sessionId,'s')
    switch(method){
      case 'cli/session/get':return {...config}
      case 'session/state':return {...state}
      case 'session/events':return {hasMore:false,records:events.map(event=>({event}))}
      case 'session/attachment':return {data:'aQ==',attachment:{id:broken?'other':input.attachment.id,mediaType:'image/png'}}
      case 'session/prompt':
        if(again)throw Error('connection lost')
        return {accepted:!noReceipt}
      default:throw Error('Unexpected '+method)
    }
  }
  const fetch=async (url,{body})=>{
    const {method,payload}=JSON.parse(body)
    assert.equal(url,'/api/'+(method.startsWith('cli/')?'codingns/':'')+method)
    const value=serve(method,payload.args?.request??payload)
    return {ok:true,json:()=>({result:{ok:true,value}})}
  }
  const api=runInNewContext(code+';({readEdit,sendEdit})',{require:()=>({}),crypto,AbortSignal,fetch})
  return {calls,read:()=>api.readEdit('s','m',ctx),send:(cut,active=true)=>api.sendEdit(ctx,cut,'replacement',()=>active),
    writes:()=>calls.filter(c=>c.method==='session/prompt'),workspace:w=>current=w,change:d=>Object.assign(config,d),state:d=>Object.assign(state,d)}
}
test('stopped AGY and Codex edits submit the exact revision once on the same thread without a fork or permission write',async()=>{
  for(const adapterId of ['antigravity','codex']){
    const h=host({adapterId}),cut=await h.read()
    assert.equal(await h.send(cut),'s')
    await assert.rejects(h.send(cut))
    assert.equal(h.writes().length,1)
    const {input}=h.writes()[0]
    assert.equal(input.sessionId,'s')
    assert.equal(input.mode,'queue')
    assert.deepEqual(input.content,[{type:'text',text:'replacement'}])
    assert(!h.calls.some(c=>['session/fork','cli/session/set'].includes(c.method)))
  }
  assert.doesNotMatch(code.slice(code.indexOf('function assertEditable'),code.indexOf('function installEdit')),/session\/fork|查看分支|回退分支/)
})
test('reject changed workspace, route, permissions, queue, hidden dialog, new events and concurrent sends',async()=>{
  for(const change of [h=>h.change({adapterId:'codex'}),h=>h.change({effortId:'high'}),h=>h.change({nativeApprovalMode:'manual'}),
    h=>h.workspace(null),h=>h.workspace({workspaceId:'archive',path:'/different',sessionIds:['s']}),
    h=>h.state({running:true}),h=>h.state({queue:[1]}),h=>h.state({cursor:9}),h=>h.state({pendingInput:['approval']})]){
    const h=host(),cut=await h.read()
    change(h)
    await assert.rejects(h.send(cut))
    assert.equal(h.writes().length,0)
  }
  const h=host(),cut=await h.read()
  await assert.rejects(h.send(cut,false))
  const sent=h.send(cut)
  await assert.rejects(h.send(cut))
  await sent
  assert.equal(h.writes().length,1)
})
test('reattach only verified original images on the original session',async()=>{
  for(const broken of [true,false]){
    const h=host({images:[{type:'image',attachment:{id:'a'}}],broken}),cut=await h.read()
    if(broken){await assert.rejects(h.send(cut));assert.equal(h.writes().length,0);continue}
    await h.send(cut)
    assert.deepEqual(h.writes()[0].input.content[1],{type:'image',data:'aQ==',mediaType:'image/png'})
  }
})
test('missing or dropped reply never repeats a submission',async()=>{
  for(const settings of [{noReceipt:true},{again:true}]){
    const h=host(settings),cut=await h.read()
    await assert.rejects(h.send(cut))
    await assert.rejects(h.send(cut))
    assert.equal(h.writes().length,1)
  }
})
