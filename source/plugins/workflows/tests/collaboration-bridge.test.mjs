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
