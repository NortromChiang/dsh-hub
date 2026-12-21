import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, rmSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {openGuard} from '../guard/index.mjs'
import {createHostAdapter} from '../adapter/index.mjs'
import {frame} from '../adapter/transport.mjs'
import {digest} from '../adapter/policy.mjs'

function setup(t, {provider='codex', mode='acceptance', role='review'} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-adapter-'))
  const root = join(dir,'root')
  mkdirSync(root, {mode:0o700})
  const account = provider === 'deepseek' ? digest('dsh-account:fixture') : 'account'
  const b = {hostId:'host',workspaceId:'workspace',root,role,sessionId:'private',provider,
    model:({agy:'gemini-4-hydrogen',codex:'gpt-6.1-terra',deepseek:'local-model',api:'registered-model'})[provider],
    effort:'low',account}
  const action = {binding:b,id:randomUUID(),version:2,runId:'workflow',prompt:'Review a fixture'}
  const guard = openGuard({hostId:b.hostId,directory:dir})
  guard.claim({...b,runId:action.runId,role:role === 'develop' ? 'design' : role})
  const catalog = {officialSubscription:true,groups:[{models:[{id:b.model,efforts:['low','max']}]}]}
  const native = {nativeSessionId:'cli',...(provider==='codex'?{nativeTurnId:'turn'}:{})}
  const target = {account,storeId:'store',hardLimit:true,provider:provider==='deepseek'?'deepseek-account':'registered'}
  const proof = {protocol:1, generation:'isolation-1', hostId:b.hostId, workspaceId:b.workspaceId,
    root, provider, account, storeId:target.storeId, providerId:target.provider, isolated:true, noTools:true,
    limitCents:5,readCost:ref=>({...ref,costCents:3})}
  const events = []
  const directory = join(dir,'receipts')
  let calls = 0
  async function accept(input) {
    input.onNativeReceipt({kind:'preparing'})
    input.onSideEvent({type:'session-binding',providerSessionId:native.nativeSessionId})
    await input.verifyExecutionRoot()
    input.onNativeReceipt({kind:'dispatching',nativeSessionId:native.nativeSessionId})
    calls++
    input.onNativeReceipt({kind:'accepted',...native})
    input.onSideEvent({type:'accepted',...native})
  }
  const services = {
    workspaceRegistry:{get:key=>key===b.workspaceId?{path:root}:null},
    codingNsSidechat:{nativeReceipts:true, models:async()=>catalog,
      async askSubscription(input) {
        assert.equal(input.target.adapterId,provider==='agy'?'antigravity':'codex')
        assert.equal(input.target.model,b.model)
        assert.equal(input.fullAccess,false)
        assert.equal(input.projectRead,false)
        assert.equal(input.link,undefined)
        await accept(input)
        input.onNativeReceipt({kind:'terminal',...native,outcome:'completed'})
        return {...native, text:'result',usage:[{inputTokens:2,outputTokens:3,raw:'sensitive'}]}
      }},
    deepseekAccount:{async getState(){return {status:'credential-stored'}},async getDeviceIdentity(){return {userId:'fixture'}}},
    llm:{listModels:async()=>catalog.groups[0].models, resolveCallConfig:async input=>input,
      async prepareCall(config){return {config,stream:this.stream}}}
  }
  const options = {guard,directory,attest:()=>proof,verify:async()=>true,
    profile:{isolated:true,mode,maxCostCents:5,hostId:b.hostId,workspaceId:b.workspaceId,root,routes:{[provider]:target}}}
  const ctx = {get:name=>services[name]}
  const adapters = []
  function fresh(overrides = {}) {
    const a = createHostAdapter(ctx,{...options,...overrides})
    a.observe(record=>events.push(record))
    adapters.push(a)
    return a
  }
  t.after(()=>{
    for (const a of adapters) a.close()
    guard.close()
    rmSync(dir,{recursive:true,force:true})
  })
  return {adapter:fresh(),fresh,action,guard,proof,services,native,accept,events,catalog,directory,calls:()=>calls}
}

for (const provider of ['codex','agy']) {
  test('isolated '+provider+' validates the native terminal, protects ownership and deduplicates across restarts',async t=>{
    const {adapter,action,calls,events,fresh,directory} = setup(t,{provider,role:'develop'})
    const a = await adapter.dispatch(action)
    assert.equal(a.status,'completed')
    assert.ok(a.accepted)
    assert.equal(a.text,'result')
    assert.deepEqual(a.usage,[{inputTokens:2,outputTokens:3}])
    assert.deepEqual(events.map(e=>e.status),['preparing','running','accepted','accepted','completed'])
    assert.equal((await adapter.dispatch({...action,prompt:'different'})).code,'ACTION_CONFLICT')
    adapter.close()
    const resumed = fresh()
    assert.deepEqual(await resumed.dispatch(action),a)
    assert.deepEqual(await resumed.reconcile(action),a)
    assert.equal(calls(),1)
    assert.equal((await resumed.answer(action,{})).status,'blocked')
    assert.equal(readFileSync(join(directory,'receipts.sqlite')).includes(action.prompt),false)
  })
}

test('no public RPC may supply proof, switch route or bypass limits',async t=>{
  const {adapter,action,fresh,calls,proof} = setup(t)
  assert.equal(fresh({attest:undefined}).inspect().code,'ISOLATION_PROOF_UNAVAILABLE')
  assert.equal(fresh({profile:{isolated:false}}).inspect().code,'ISOLATED_PROFILE_REQUIRED')
  for (const [overrides,code] of [
    [{workspaceId:'other'},'SCOPE_MISMATCH'],[{account:'other'},'ACCOUNT_MISMATCH'],
    [{model:'default'},'ACCEPTANCE_MODEL_REQUIRED'],[{effort:'max'},'ACCEPTANCE_EFFORT_REQUIRED']
  ]) assert.equal((await adapter.preflight({...action.binding,...overrides})).code,code)
  proof.noTools = false
  assert.equal((await adapter.dispatch({...action,noTools:true})).code,'TOOL_ISOLATION_REQUIRED')
  assert.equal(calls(),0)
})

test('catalog rejects fallback, missing live account, duplicate display names, and non-minimum efforts',async t=>{
  const {adapter,action,catalog} = setup(t)
  const check=async code=>assert.equal((await adapter.preflight(action.binding)).code,code)
  catalog.fallback=true
  await check('LIVE_CATALOG_REQUIRED')
  catalog.fallback=false
  catalog.officialSubscription=false
  await check('LIVE_CATALOG_REQUIRED')
  catalog.officialSubscription=true
  catalog.groups[0].models[0].efforts.unshift('minimal')
  await check('ACCEPTANCE_EFFORT_REQUIRED')
  catalog.groups[0].models.push({...catalog.groups[0].models[0]})
  await check('MODEL_UNAVAILABLE')
})

test('grant invalidated between preflight and native write',async t=>{
  const {adapter,action,guard,services,calls} = setup(t)
  const original = services.codingNsSidechat.askSubscription
  services.codingNsSidechat.askSubscription = async input=>{
    guard.fence(action.runId)
    return original(input)
  }
  assert.equal((await adapter.dispatch(action)).status,'blocked')
  assert.equal(calls(),0)
})

test('hot reload invalidates an already selected instance',async t=>{
  const {adapter,action,services,calls} = setup(t)
  const original = services.codingNsSidechat.askSubscription
  services.codingNsSidechat.askSubscription = async input=>{
    services.codingNsSidechat={...services.codingNsSidechat}
    return original(input)
  }
  assert.equal((await adapter.dispatch(action)).code,'INSTANCE_CHANGED')
  assert.equal(calls(),0)
})

for (const failure of ['terminal-missing','wrong-turn','tool','duplicate','socket']){
  test('uncertain execution is not repeated after '+failure, async t=>{
    const {adapter,action,fresh,native,services,accept,calls} = setup(t)
    services.codingNsSidechat.askSubscription = async input=>{
      await accept(input)
      if(failure==='wrong-turn')input.onNativeReceipt({kind:'terminal',...native,nativeTurnId:'other',outcome:'completed'})
      if(failure==='tool')input.onSideEvent({type:'tool-event',status:'started'})
      if(failure==='duplicate')input.onNativeReceipt({kind:'dispatching',...native})
      if(failure==='socket')throw Error('private details')
      return {...native,text:'pass'}
    }
    const record = await adapter.dispatch(action)
    assert.equal(record.status,'unknown')
    assert.equal(record.text,undefined)
    assert.equal(JSON.stringify(record).includes('private details'),false)
    const restarted = fresh()
    assert.deepEqual(await restarted.dispatch(action),record)
    assert.equal((await restarted.dispatch({...action,id:randomUUID()})).code,'SESSION_BUSY')
    assert.equal(calls(),1)
  })
}
for (const acknowledged of [true,false]){
  test('cancellation requires native confirmation '+acknowledged, async t=>{
    const {adapter,action,services,native,accept,calls} = setup(t)
    const gate=Promise.withResolvers()
    services.codingNsSidechat.askSubscription=async input=>{
      await accept(input)
      gate.resolve()
      await new Promise(done=>input.signal.addEventListener('abort',done,{once:true}))
      if(acknowledged) input.onNativeReceipt({kind:'terminal',...native,outcome:'cancel'})
      throw Error('aborted')
    }
    const work=adapter.dispatch(action)
    await gate.promise
    assert.equal((await adapter.dispatch(action)).status,'accepted')
    assert.equal((await adapter.cancel({...action,prompt:'different'})).code,'ACTION_CONFLICT')
    assert.equal((await adapter.cancel(action)).status,'stopping')
    assert.equal((await work).status,acknowledged?'cancelled':'unknown')
    assert.equal(calls(),1)
  })
}
test('task material uses snapshot within bounded sizes and never silently truncates',()=>{
  const contract=JSON.stringify({file:'x'.repeat(4100)})
  const {question,snapshot}=frame({prompt:'constraints\n'+contract})
  assert.equal(snapshot,contract)
  assert.ok(question.includes('constraints'))
  assert.throws(()=>frame({prompt:'x'.repeat(53000)}),/INPUT_LIMIT/)
})

test('DeepSeek account route keeps the response reference distinct from a native turn',async t=>{
  const {adapter,services,action} = setup(t,{provider:'deepseek',mode:'operation'})
  services.crossDeepSeek={async ask(input){
    assert.equal(input.provider,'deepseek-account')
    assert.equal(input.fullAccess,false)
    await input.verifyExecutionRoot()
    return {nativeSessionId:'btw-'+input.requestId,text:'done'}
  }}
  const record=await adapter.dispatch(action)
  assert.equal(record.status,'completed')
  assert.equal(record.requestRef,'btw-'+action.id)
  assert.equal(record.nativeSessionId,undefined)
  services.deepseekAccount.getDeviceIdentity=async()=>({userId:'other'})
  assert.equal((await adapter.preflight(action.binding)).code,'ACCOUNT_MISMATCH')
})

test('a registered native API never acquires CLI or role tools', async t=>{
  const {adapter,services,action} = setup(t,{provider:'api',mode:'operation'})
  services.llm.stream=async function* (request) {
    assert.deepEqual(request.tools,[])
    assert.equal(request.provider,'registered')
    yield {type:'text-delta',text:'response'}
    yield {type:'finish',reason:{kind:'stop'}}
  }
  const receipt=await adapter.dispatch(action)
  assert.equal(receipt.status,'completed')
  assert.equal(receipt.text,'response')
  assert.equal(receipt.usage.costCents,3)
  services.llm.stream=async function* () {yield {type:'tool-call-delta'}}
  assert.equal((await adapter.dispatch({...action,id:randomUUID()})).status,'unknown')
})

// These optional contract checks load the verified *build* in a disposable
// directory. No production plugin imports another plugin's private modules.
// Run with DSH_WORKFLOW_CONTRACT pointing to the dsh-hub checkout.
if (process.env.DSH_WORKFLOW_CONTRACT) {
  const {execFileSync} = await import('node:child_process')
  const {resolve,basename} = await import('node:path')
  const {symlinkSync,realpathSync} = await import('node:fs')
  const {pathToFileURL} = await import('node:url')
  const hub = resolve(process.env.DSH_WORKFLOW_CONTRACT)
  const manifest = JSON.parse(execFileSync('python3',['-B','-c',
    "from active_releases import CURRENT, manifest; import json; print(json.dumps({'root':str(CURRENT),'profiles':manifest()['profiles']}))"],
    {cwd:join(hub,'scripts/dsh_guard'),encoding:'utf8'}))
  for (const profile of ['mac','linux']) {
    test('pinned '+profile+' subscription build accepts private questions via the real registry', async t=>{
      const stage=mkdtempSync(join(tmpdir(),'adapter-contract-'))
      t.after(()=>rmSync(stage,{recursive:true,force:true}))
      const spec = manifest.profiles[profile]['@jingyi0605/codingns4dsh']
      assert.match(spec.version,/\.ux\.\d+$/u)
      assert.equal(basename(spec.file),spec.file)
      const tgz = join(hub,'release/latest',spec.file)
      assert.equal(realpathSync(tgz),tgz)
      assert.equal(digest(readFileSync(tgz)),spec.sha256)
      execFileSync('tar',['-xzf',tgz,'-C',stage,'package/package.json','package/data/build/dist'])
      symlinkSync(process.env.DSH_CODINGNS_MODULES || join(hub,'source/plugins/codingns4dsh/node_modules'),join(stage,'node_modules'),'dir')
      const dist = join(stage,'package/data/build/dist/host/cli-adapters')
      const {CodingNsCliAdapterRegistry} = await import(pathToFileURL(join(dist,'registry.js')))
      const {readAutomaticTurn} = await import(pathToFileURL(join(dist,'automatic-turn.js')))
      assert.equal(readAutomaticTurn({role:'user',source:{kind:'plugin',plugin:'@local/dsh-workflows'}}),undefined)
      for (const provider of ['codex','agy']) {
        const {adapter,action,native,services} = setup(t,{provider})
        const driver = {
          descriptor:{id:provider === 'codex' ? 'codex' : 'antigravity',name:provider},
          async *executeTurn(input) {
            assert.equal(input.sideSnapshot,true)
            assert.equal(input.providerSessionId,undefined)
            assert.equal(input.plan,undefined)
            assert.equal(input.sideProjectRead,undefined)
            assert.equal(input.sideFullAccess,undefined)
            assert.equal(input.permission.sandboxMode,'read-only')
            assert.equal(input.permission.nativeApprovalMode,'read-only')
            assert.equal(input.subscriptionTarget.accountScope,action.binding.account)
            assert.equal(input.effortId,action.binding.effort)
            assert.equal(input.modelId,action.binding.model)
            assert.equal(input.cwd,action.binding.root)
            assert.deepEqual(input.messages,[])
            input.onNativeReceipt({kind:'preparing'})
            yield {type:'session-binding',providerSessionId:native.nativeSessionId}
            await input.verifyExecutionRoot()
            input.onNativeReceipt({kind:'dispatching',nativeSessionId:native.nativeSessionId})
            input.onNativeReceipt({kind:'accepted',...native})
            await input.onNativeTurnAccepted(native.nativeSessionId,native.nativeTurnId)
            yield {type:'text-delta',text:'fixture'}
            yield {type:'usage',inputTokens:1,outputTokens:2}
            input.onNativeReceipt({kind:'terminal',...native,outcome:'completed'})
            yield {type:'finish',reason:'stop'}
          }
        }
        const registry=new CodingNsCliAdapterRegistry([driver],{})
        t.after(()=>registry.dispose())
        services.codingNsSidechat.askSubscription=input=>registry.askSubscription(input)
        const answer=await adapter.dispatch(action)
        assert.equal(answer.status,'completed',JSON.stringify(answer))
        assert.equal(answer.text,'fixture')
        assert.deepEqual(answer.usage,[{inputTokens:1,outputTokens:2}])
      }
    })
    test('pinned '+profile+' crossDeepSeek asks without an agent or role tools',async t=>{
      const dir = join(hub,'source/plugins/history-catalog',profile==='mac'?'mac':'web','src')
      const {createDeepSeekSidechat} = await import(pathToFileURL(join(dir,'deepseek.mjs')))
      const {adapter,action,services,fresh,directory} = setup(t,{provider:'deepseek',mode:'operation'})
      services.llm.stream=async function* (request) {
        assert.equal(request.purpose,'private-operation')
        assert.deepEqual(request.tools,[])
        assert.equal(request.provider,'deepseek-account')
        assert.equal(request.reasoningEffort,'low')
        yield {type:'text-delta',text:'private'}
        yield {type:'finish',reason:{kind:'stop'}}
      }
      services.crossDeepSeek=createDeepSeekSidechat({get:k=>services[k]})
      const oldHome = process.env.DSH_HOME
      try {
        const home = directory
        process.env.DSH_HOME = home
        const adapterDirectory = join(home,'workflows',digest(action.binding.workspaceId),'adapter')
        const isolated = fresh({attest:undefined,directory:adapterDirectory})
        assert.equal((await isolated.preflight(action.binding)).code,'PRIVATE_HOST_REQUIRED')
        services.connection={allowsRemoteAuthorities:false}
        services.webServer={host:'127.0.0.1'}
        const preflight = await isolated.preflight(action.binding)
        assert.equal(preflight.ok,true,JSON.stringify(preflight))
        assert.equal((await isolated.dispatch({...action,id:randomUUID()})).status,'completed')
        const original = services.crossDeepSeek.ask
        services.crossDeepSeek.ask = async input => original(input)
        assert.equal((await isolated.preflight(action.binding)).code,'UNREVIEWED_QUESTION_SERVICE')
        services.crossDeepSeek.ask = original
      } finally {
        if(oldHome===undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = oldHome
      }
      const answer=await adapter.dispatch(action)
      assert.equal(answer.status,'completed')
      assert.equal(answer.requestRef,'btw-'+action.id)
      assert.equal(answer.nativeSessionId,undefined)
      assert.equal(answer.text,'private')
    })
  }
}
