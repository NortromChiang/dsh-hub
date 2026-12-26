import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import manifest from '../package.json' with {type:'json'}
import {collaborationBridge} from '../src/collaboration-bridge.mjs'
import {attachNative,parseCall,toolName} from '../src/collaboration-tool.mjs'

async function child(t,server) {
  const cli=spawn(process.execPath,[server.entry],{env:{DSH_COLLAB_TOKEN:server.token,DSH_COLLAB_PORT:String(server.port)}})
  t.after(()=>cli.kill())
  const it=createInterface({input:cli.stdout})[Symbol.asyncIterator]()
  let seq=0
  async function rpc(method,params) {
    cli.stdin.write(JSON.stringify({id:++seq,jsonrpc:'2.0',method,params})+'\n')
    const {value}=await it.next()
    const result=JSON.parse(value)
    assert.equal(result.id,seq)
    assert.equal(JSON.stringify(result).includes(server.token),false)
    return result
  }
  const init=await rpc('initialize',{protocolVersion:'2025-03-26'})
  assert.equal(init.result.protocolVersion,'2025-03-26')
  assert.deepEqual(init.result.serverInfo,{name:'dsh-collaboration',version:manifest.version})
  assert.deepEqual((await rpc('tools/list')).result.tools.map(x=>x.name),[toolName])
  assert.equal((await rpc('tools/call',{name:'shell'})).error.code,-32602)
  return async (args={action:'inspect'})=>(await rpc('tools/call',{name:toolName,arguments:args})).result
}

for (const adapterId of ['codex','antigravity']) test(adapterId+' bridge issues one scoped tool and rejects stale sessions',{timeout:10000},async t=>{
  const query={sessionId:'alpha',adapterId,cwd:'/project'}
  const calls=[]
  let scope={active:true,readOnly:true,epoch:'1',root:'/project',instructions:'guide',adapterId,invoke:async call=>{calls.push(call);return {ok:true}}}
  const service=collaborationBridge(q=>q.sessionId===query.sessionId?scope:null)
  t.after(()=>service.close())
  assert.equal(await service.open({...query,sessionId:'none'}),undefined)
  for (const x of [{plan:true},{automatic:true},{sideSnapshot:true},{cwd:'/other'},{adapterId:'wrong'}])
    await assert.rejects(service.open({...query,...x}))
  const pass=await service.open(query)
  assert.equal(pass.readOnly,true)
  assert.deepEqual(pass,await service.open(query))
  const call=await child(t,pass.server)
  assert.equal((await call()).isError,false)
  assert.deepEqual(calls,[{action:'inspect',data:{}}])
  for (const args of [{action:'inspect',sessionId:'another'},{action:'shell'},{action:'ask',data:'['}])
    assert.equal((await call(args)).isError,true)
  scope.active=false
  assert.equal((await call()).isError,true)
  scope.active=true
  scope.epoch='2'
  assert.equal((await call()).isError,true)
  const next=await service.open(query)
  assert.notEqual(next.server.id,pass.server.id)
  assert.equal((await call()).isError,true)
  const second=await child(t,next.server)
  assert.equal((await second({action:'list_tasks',data:'{"limit":20}'})).isError,false)
  service.revoke(query.sessionId)
  assert.equal((await second()).isError,true)
  assert.equal(calls.length,2)
})
test('DSH native read-only restricts inherited and local tools, including deferred calls',async()=>{
  let active=true,mask,tool,guard
  const agent={ctx:{tools:{
    guard(fn){guard=fn;return ()=>{guard=null}},
    restrict(opts){mask=opts;return ()=>{mask=null}},
    register(def){tool=def;return ()=>{tool=null}}
  }}}
  const dispose=attachNative(agent,{readOnly:true},c=>c,()=>active)
  assert.deepEqual(mask,{allow:[]})
  assert.ok(guard({name:'bash',agent}))
  assert.equal(guard({name:toolName,agent}),undefined)
  assert.equal((await tool.execute({action:'inspect'},{agent})).action,'inspect')
  await assert.rejects(tool.execute({action:'inspect'},{agent:{}}))
  active=false
  await assert.rejects(tool.execute({action:'inspect'},{agent}))
  assert.ok(guard({name:toolName,agent}))
  dispose()
  assert.deepEqual([mask,tool,guard],[null,null,null])
  assert.throws(()=>parseCall({action:'ask',data:'[]'}))
})

for(const adapterId of ['codex','antigravity'])test(adapterId+' native Plan requires an explicit read-only scope, revokes on switch',async t=>{
  const q={sessionId:'design',adapterId,cwd:'/project',plan:true}
  const scope={active:true,plan:true,readOnly:true,epoch:'one',root:q.cwd,adapterId,invoke:c=>({action:c.action})}
  const b=collaborationBridge(()=>scope)
  t.after(()=>b.close())
  for(const extra of [{plan:false},{plan:undefined},{automatic:true},{sideSnapshot:true}])
    await assert.rejects(b.open({...q,...extra}))
  scope.readOnly=false
  await assert.rejects(b.open(q))
  scope.readOnly=true
  const grant=await b.open(q)
  assert.equal(grant.server.plan,true)
  const invoke=await child(t,grant.server)
  assert.equal((await invoke({action:'submit_plan',data:'{"plan":"设计"}'})).isError,false)
  const plan='## 中文设计\n\n'+'包括 "引用" \\ 路径、\n表格🧭\n'.repeat(3450)
  assert.ok(plan.length>60000)
  const calls=[]
  scope.invoke=c=>{calls.push(c);return {length:c.data.plan.length}}
  const direct=await invoke({action:'submit_plan',plan,data:'{"key":"v2"}'})
  assert.equal(direct.isError,false)
  assert.equal(JSON.parse(direct.content[0].text).length,plan.length)
  assert.deepEqual(calls,[{action:'submit_plan',data:{key:'v2',plan}}])
  for(const args of [
    {action:'submit_plan',plan,data:'{"plan":"different"}'}, {action:'submit_plan',plan:123},
    {action:'dispatch',plan}, {action:'submit_plan',plan,data:'{"write":true}'}
  ])assert.equal((await invoke(args)).isError,true)
  const invalid=await invoke({action:'submit_plan',data:'{"plan":"PRIVATE_FRAGMENT" , bad}'})
  assert.match(invalid.content[0].text,/data.*JSON.*plan/u)
  assert.doesNotMatch(invalid.content[0].text,/PRIVATE_FRAGMENT/u)
  assert.equal(calls.length,1)
  scope.plan=false
  assert.equal((await invoke()).isError,true)
  scope.epoch='two'
  scope.readOnly=false
  const next=await b.open({...q,plan:false})
  assert.equal(next.server.plan,false)
  assert.notEqual(next.server.id,grant.server.id)
  assert.equal((await invoke()).isError,true)
})

test('invalid actions, extra arguments and malformed data have distinct safe diagnostics',()=>{
  assert.throws(()=>parseCall({action:'bad'}),/未知的协作操作/)
  assert.throws(()=>parseCall({action:'send',scope:'other'}),/额外参数/)
  assert.throws(()=>parseCall({action:'submit_plan',data:'x'.repeat(96001)}),/96001.*96000.*plan/)
  assert.throws(()=>parseCall({action:'send',data:'{"invalid":secret}'}),e=>/JSON/.test(e.message)&&!e.message.includes('secret'))
  const body='中文、"引号"'.repeat(6900)
  assert.equal(parseCall({action:'submit_plan',data:JSON.stringify({plan:body})}).data.plan,body)
})

test('removed native tools stay retired even if the same agent is active again',async()=>{
  const released=[]
  let captured,check
  const agent={ctx:{tools:{
    guard(fn){check=fn;return ()=>released.push('guard')},
    restrict(){return ()=>released.push('restrict')},
    register(tool){
      captured=tool
      return ()=>{released.push('tool');throw Error('tool removal failed')}
    },
  }}}
  const dispose=attachNative(agent,{readOnly:true},call=>call,()=>true)
  assert.throws(dispose,/tool removal failed/u)
  await assert.rejects(captured.execute({action:'inspect'},{agent}),/过期/u)
  assert.ok(check({agent,name:toolName}))
  dispose()
  assert.deepEqual(released,['tool','restrict','guard'])
})

test('a pending bridge open cannot reinstall a revoked assignment',async t=>{
  const query={sessionId:'owner',adapterId:'codex',cwd:'/project'}
  const scope={active:true,epoch:'one',root:query.cwd,adapterId:query.adapterId,readOnly:true}
  const service=collaborationBridge(()=>scope)
  t.after(()=>service.close())
  const opening=service.open(query)
  service.revoke(query.sessionId)
  await assert.rejects(opening,/已变更/u)
  const next=await service.open(query)
  assert.ok(next.server.port>0)
})
