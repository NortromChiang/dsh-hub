// Point DSH_WORKFLOWS_UX at a compiled Codingns4DSH release tree with its
// pinned dependencies. Run under Node 24 with --test. Only the release's
// own selector and registry run. The adapter is entirely in memory.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {join,resolve} from 'node:path'
import test from 'node:test'
import {pathToFileURL} from 'node:url'

assert.ok(process.env.DSH_WORKFLOWS_UX, 'Set DSH_WORKFLOWS_UX to the compiled UX release root')
const root=resolve(process.env.DSH_WORKFLOWS_UX)
const load=(file:string)=>import(pathToFileURL(join(root,'data/build/dist',file)).href)
const requireUX=createRequire(join(root,'package.json'))
const {Context}=await import(pathToFileURL(requireUX.resolve('@deepseek-ai/cordis')).href)
const {createCliAdaptersFeature}=await load('host/cli-adapters/feature.js')
const {CodingNsCliAdapterRegistry}=await load('host/cli-adapters/registry.js')
const {CodingNsRpcTable}=await load('host/rpc-table.js')
const {FeatureRegistry}=await load('features/registry.js')

const id='session-00000000-0000-4000-8000-000000000001'
const path='/fixture'
const input={workspaceId:'w',workspacePath:path,sessionId:id}
const localDriver = (adapter:string) => ({
  descriptor:{id:adapter,name:'memory'},
  async detect(){return {installed:true,version:'fixture',command:'mock'}},
  async listModels(){return {groups:[{id:'test',name:'test',models:[{id:'selected',name:'selected',efforts:['xhigh','ultra']}]}],
    currentModel:'selected',currentEffort:null}},
  async *executeTurn() { yield {type:'finish',reason:'stop'} }
})

async function setup() {
  const context = new Context()
  let current:unknown
  const agent = {id,session:{header:{cwd:path}},model:{select:(sel:unknown)=>{current=sel}},
    runMaintenance:async (task:()=>unknown)=>task()}
  context.provide('agents',{get:()=>agent})
  context.provide('agentDefaultModel',{currentSelection:()=>({provider:'native',model:'toolbar'}),saveSelection:()=>assert.fail('default')})
  context.provide('workspaceRegistry',{get:()=>({path,sessionIds:[id]}),archivedSessionIds:[]})
  context.provide('sessionController',{agents:{resolveAgent:async()=>({agent}),serializeImageAdmission:async (_:unknown,fn:()=>unknown)=>fn()}})
  context.provide('llm',{listModels:async()=>[{id:'deepseek-v4.1-flash'}],
    resolveCallConfig:async (sel:object)=>({...sel,reasoningEffort:'max'})})
  const registry = new CodingNsCliAdapterRegistry(['antigravity','codex'].map(localDriver))
  const rpc = new CodingNsRpcTable()
  const features = new FeatureRegistry({rpc,dshContext:context})
  features.register(createCliAdaptersFeature({registry,subscriptionOnly:true}))
  await features.start('cliAdapters')
  const service=context.get('codingNsSessionModels')
  return {registry,service,current:()=>current,close:()=>features.disable('cliAdapters')}
}

test('UX29 exact DeepSeek effort and rejection of resolver fallback',async t=>{
  const f=await setup()
  t.after(f.close)
  const choice={...input,adapterId:'dsh',modelId:'deepseek-v4.1-flash',effortId:'max'}
  assert.equal(f.service.version,1)
  await assert.rejects(f.service.select({...choice,effortId:'low'}),{code:'CODINGNS_CLI_MODEL_UNAVAILABLE'})
  assert.equal(f.current(),undefined)
  assert.equal((await f.service.select(choice)).effortId,'max')
  assert.deepEqual(f.current(),{provider:'deepseek-account',model:'deepseek-v4.1-flash',reasoningEffort:'max'})
})

for(const adapterId of ['antigravity','codex'])test('UX29 '+adapterId+' preserves preferences across scoped dispatch and restart',async t=>{
  const f=await setup()
  t.after(f.close)
  const choice={...input,adapterId,modelId:'selected',effortId:adapterId==='antigravity'?'xhigh':'ultra'}
  const seed={adapterId,modelId:'toolbar',effortId:'low'}
  f.registry.setSession('seed',seed)
  await f.service.select(choice)
  assert.deepEqual(f.current(),{provider:'codingns-cli-'+adapterId,model:'selected'})
  async function execute(registry:typeof f.registry){
    for await (const e of registry.execute({...choice,messages:[],prompt:'test'})) assert.equal(e.type,'finish')
    const next=registry.setSession('new-chat',{adapterId})
    return [next.modelId,next.effortId]
  }
  assert.deepEqual(await execute(f.registry),['toolbar','low'])
  const resumed=await setup()
  t.after(resumed.close)
  resumed.registry.setSession('seed',seed)
  resumed.service.track(id)
  assert.deepEqual(await execute(resumed.registry),['toolbar','low'])
  const manual=await setup()
  t.after(manual.close)
  manual.registry.setSession('seed',seed)
  assert.deepEqual(await execute(manual.registry),['selected',choice.effortId])
})
