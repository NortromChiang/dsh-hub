import assert from 'node:assert/strict'
import test, { describe } from 'node:test'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const tmp=resolve(process.env.TMPDIR)
const root=resolve(process.env.DSH_GUARD_SOURCE)
for(const role of process.env.DSH_GUARD_ROLE?[process.env.DSH_GUARD_ROLE]:['mac','linux']){
  assert.ok(['mac','linux'].includes(role))
  const source=join(root,role==='linux'?'history-web':'history-mac','src')
  const {createCrossProvider}=await import(pathToFileURL(join(source,'cross-provider.mjs')))
  describe(role+' ordinary Goal authorization',()=>suite(createCrossProvider))
}

function suite(createCrossProvider){
  async function fixture(t,adapterId='antigravity'){
    const cwd=await realpath(await mkdtemp(join(tmp,'goal-target-')))
    const sessionId='session-'+randomUUID(),hostId='fixture',accountScope='acct',storeId='store'
    const modelId=adapterId==='antigravity'?'gemini-4-neon':'gpt-6.2'
    const effortId='xhigh'
    const project={projectId:'p',workspaceId:'w',hostId,roots:[cwd],
      crossProvider:{codex:{model:'gpt-6.2',accountScope},antigravity:{model:'gemini-4-neon',accountScope}}}
    const ws={path:cwd,id:'w',sessionIds:[sessionId]}
    const state={providerSessionId:undefined,local:true,ready:true,protected:false,entry:undefined,scope:undefined}
    const calls=[]
    const identity={hostId,accountScope,storeId}
    const adapter={
      hint:{vendor:adapterId==='antigravity'?'agy':'codex'},
      async identity(){calls.push('identity');state.onIdentity?.();return {...identity}},
      async checkSegment(target){calls.push({agy:target});state.onContinue?.();return state.ready},
      async verifyContinuation(target){calls.push({codex:target});state.onContinue?.();return {mode:state.ready?'continue':'blocked'}}
    }
    const choice={adapterId,modelId,effortId,cwd}
    const agent={id:sessionId,status:'running',session:{id:sessionId,header:{id:sessionId,cwd},snapshotEvents:()=>[]}}
    const services={agents:{get:id=>id===sessionId?agent:undefined},codingNsSidechat:{
      busy:()=>!!state.busy,
      askSubscription(){assert.fail('goalTarget may not launch a provider')},
      inspect:id=>id===sessionId?{...choice,providerSessionId:state.providerSessionId}:undefined}}
    const configured={projects:[project],sources:[{adapter}],importStatePath:join(cwd,'state')}
    const options={configured,binding:{inspect:async()=>state.entry},importer:{
      sideScope:()=>state.scope,protectsSession:()=>state.protected,
      verifyContinuation(){assert.fail('ordinary goal must not use imported history')}},
      persistence:{},getWorkspace:id=>id==='w'?ws:undefined,isLocal:()=>state.local,
      getService:k=>services[k],hasActivity:()=>false}
    let cross
    function restart(){
      cross?.close();cross=createCrossProvider(options)
      services.historyImport={crossProvider:cross}
    }
    restart()
    const db=new DatabaseSync(join(cwd,'cross-provider.sqlite'))
    t.after(async()=>{db.close();cross.close();await rm(cwd,{recursive:true,force:true})})
    const args={sessionId,adapterId,cwd,modelId,effortId}
    const call=async(patch={})=>cross.goalTarget({...args,providerSessionId:state.providerSessionId,...patch})
    const deny=async(patch={})=>assert.rejects(call(patch),/Cross-provider binding unavailable/)
    return {state,project,services,calls,identity,ws,cwd,sessionId,choice,args,db,restart,call,deny}
  }

  for(const id of ['antigravity','codex']){
    test(id+' authorizes a fresh goal without pre-existing native history, then rechecks the same session after restart',async t=>{
      const f=await fixture(t,id)
      const target=await f.call()
      for(const [key,value] of Object.entries({...f.identity,model:f.args.modelId,adapterId:id,cwd:f.cwd,effortId:f.args.effortId}))
        assert.equal(target[key],value,key)
      assert.equal(target.nativeSessionId,undefined)
      assert.ok(f.calls.includes('identity'))
      assert.equal(f.calls.filter(x=>typeof x==='object').length,0)
      f.state.providerSessionId=randomUUID()
      f.restart()
      const next=await f.call()
      assert.equal(next.nativeSessionId,f.state.providerSessionId)
      const last=f.calls.find(x=>typeof x==='object')
      const verification=id==='codex'?last?.codex:last?.agy
      assert.equal(verification?.cwd,f.cwd)
      assert.equal(verification?.accountScope,f.identity.accountScope)
      assert.equal(id==='codex'?verification?.nativeId:verification?.nativeSessionId,f.state.providerSessionId)
      for(const table of ['runs','segments','handoffs'])
        assert.equal(f.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0,table)
      f.state.ready=false
      await f.deny()
    })
    test(id+' rejects a changed native thread and refuses to forget the saved binding',async t=>{
      const f=await fixture(t,id)
      await f.deny({providerSessionId:randomUUID()})
      f.state.providerSessionId=randomUUID()
      await f.deny({providerSessionId:undefined})
      await f.deny({providerSessionId:randomUUID()})
      f.state.onContinue=()=>{f.state.providerSessionId=randomUUID()}
      await f.deny()
    })
  }
  test('ordinary goals reject foreign sessions, providers, models, effort or root',async t=>{
    const f=await fixture(t)
    for(const patch of [{sessionId:'session-'+randomUUID()},{adapterId:'deepseek'},{adapterId:'codex'},
      {modelId:'gpt-6.2'},{effortId:'low'},{cwd:resolve(f.cwd,'..')}])await f.deny(patch)
    f.ws.sessionIds=[]
    await f.deny()
  })
  test('ordinary goals never substitute import or cross-provider authority',async t=>{
    const f=await fixture(t)
    f.state.protected=true
    await f.deny()
    f.state.protected=false
    f.state.scope={projectId:'p',entryKey:'entry'}
    await f.deny()
    f.state.scope=undefined
    f.state.entry={entryKey:'entry',...f.args}
    await f.deny()
    f.state.entry=undefined
    f.db.prepare('INSERT INTO segments VALUES(?,?,?,?,NULL)').run(f.sessionId,1,randomUUID(),JSON.stringify(f.args))
    await f.deny()
  })
  test('invalid account, source host, store, disabled project or non-local owner are not authorized',async t=>{
    const f=await fixture(t)
    for(const [key,value] of [['accountScope','foreign'],['accountScope',''],['storeId',''],['hostId','foreign']]){
      const old=f.identity[key];f.identity[key]=value;await f.deny();f.identity[key]=old
    }
    f.project.disabled=true
    await f.deny()
    f.project.disabled=false
    f.state.local=false
    await f.deny()
  })
  test('authorization does not survive a registry change while resolving adapter identity',async t=>{
    const f=await fixture(t)
    f.state.onIdentity=()=>{f.choice.modelId='changed'}
    await f.deny()
  })
  test('worktree selection comes from the registered task, never the caller',async t=>{
    const f=await fixture(t)
    const root=join(f.cwd,'tree')
    await mkdir(root)
    await f.deny({cwd:root})
    f.services.historyImport.hasWorktree=id=>id===f.sessionId
    f.services.historyImport.executionRoot=async()=>root
    f.choice.cwd=root
    assert.equal((await f.call({cwd:root})).cwd,root)
    await f.deny()
  })
  test('blocks an in-flight CLI writer, a pending handoff and an unresolved run even after restart',async t=>{
    const f=await fixture(t)
    f.state.busy=true
    await f.deny()
    f.state.busy=false
    f.db.prepare("INSERT INTO handoffs VALUES(?, ?, 0, 'waiting', '{}')").run(randomUUID(),f.sessionId)
    await f.deny()
    f.db.exec('DELETE FROM handoffs')
    f.db.prepare("INSERT INTO runs VALUES(?, ?, 0, 'main', 'unknown', '{}',NULL)").run(randomUUID(),f.sessionId)
    f.restart()
    await f.deny()
  })
  test('optional effort remains unset when the project defines a default',async t=>{
    const f=await fixture(t)
    delete f.choice.effortId
    f.project.crossProvider.antigravity.effort='high'
    const target=await f.call({effortId:undefined})
    assert.equal(target.effortId,undefined)
  })
}
