import {registeredWorkspace,storedDirectory} from '../../source/common/workspace.mjs'
// Local acceptance helper. This test-only plugin has no RPC surface and does
// not supply a production no-tools attestation. A launch never sends a prompt.
import {readIdentity,smokeEnvironment} from './workflows_smoke.mjs'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync,lstatSync,realpathSync,readdirSync,mkdirSync} from 'node:fs'
import {execFileSync,spawn} from 'node:child_process'
import {join,resolve} from 'node:path'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
const base=resolve(import.meta.dirname,'../../../_tmp/wf-impl')
const home=join(base,'home'),workspace=join(base,'live-work')
const config=join(home,'pilot.json')
const installed=join(home,'profiles/web/node_modules')
const hash=data=>createHash('sha256').update(data).digest('hex')
const launch='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const ux30='f17b8ec2955a0eeee6d0f317eecce1819ea6fc1c5af101b516947f8fea4a3970'
const pkg=resolve(import.meta.dirname,'../../release/latest/jingyi0605-codingns4dsh-0.2.3-beta.10.ux.30.tgz')
function secure(path){
 const st=lstatSync(path)
 assert.equal(realpathSync(path),path)
 assert.equal(st.uid,process.getuid())
 assert.equal(st.mode&0o077,0)
}
function verifyRuntime(){
 assert.equal(hash(readFileSync(pkg)),ux30)
 for(const name of ['registry','codex-driver','antigravity-driver','acp-cli-driver','feature']){
   const rel='data/build/dist/host/cli-adapters/'+name+'.js'
   const expected=execFileSync('/usr/bin/tar',['-xOf',pkg,'package/'+rel],{maxBuffer:4000000})
   assert.equal(hash(readFileSync(join(installed,'@jingyi0605/codingns4dsh',rel))),hash(expected))
 }
}
function load(){
 for(const path of [base,home,workspace,join(base,'live-bindings.json')])secure(path)
 assert.deepEqual(readdirSync(workspace),[])
 const proofs=JSON.parse(readFileSync(join(base,'live-bindings.json'),'utf8'))
 assert(proofs.ready && proofs.root===workspace && Date.now()-proofs.issuedAt<3600000)
 return proofs
}
export const name='@local/dsh-workflow-sample-proof'
export const inject=['workspaceRegistry','connection','webServer']
export function apply(ctx){
 if(process.env.DSH_HOME!==home||process.env.DSH_WORKFLOWS_CONFIG!==config)return
 const generation=randomUUID()
 const proof=load()
 verifyRuntime()
 ctx.provide('workflowExecutionProof',{
   async attest(binding){
     assert.equal(ctx.connection.allowsRemoteAuthorities,false)
     assert.equal(ctx.webServer.host,'127.0.0.1')
     assert.equal(registeredWorkspace(ctx.workspaceRegistry,binding.workspaceId)?.path,workspace)
     assert.equal(binding.root,workspace)
     assert.equal(binding.hostId,proof.hostId)
     const kind=binding.provider
     assert(['agy','codex'].includes(kind))
     const bits=load()
     assert.equal(binding.model,bits.choices[kind].model)
     assert.equal(binding.effort,bits.choices[kind].effort)
     const actual=await readIdentity(kind)
     assert.deepEqual(actual,proof.routes[kind])
     assert.equal(binding.account,actual.account)
     assert.deepEqual(readdirSync(workspace),[])
     return {protocol:1,isolated:true,readOnlySample:'sum-v1',empty:true,generation,
       hostId:proof.hostId,provider:kind,...actual,workspaceId:binding.workspaceId,root:workspace}
   }
 })
}
if(process.argv[1]&&resolve(process.argv[1])===import.meta.filename){
 const x=load()
 const file=join(base,'sample-proof')
 if(process.argv[2]==='prepare'){
   mkdirSync(file,{recursive:true,mode:0o700})
   writeFileSync(join(file,'package.json'),JSON.stringify({name,version:'0.0.1',main:'./index.mjs',type:'module',
     engines:{dsh:'0.3.0-rc.4'},dsh:{manifestVersion:1,bundle:{patch:'./cordis.patch.yml'}}}))
   writeFileSync(join(file,'index.mjs'),'export * from '+JSON.stringify(import.meta.url)+'\n')
   writeFileSync(join(file,'cordis.patch.yml'),'- insert:\n    - id: '+JSON.stringify(name)+'\n      name: '+JSON.stringify(name)+'\n')
 }else if(process.argv[2]==='boot'){
   verifyRuntime()
   const node=process.execPath
   const routes=Object.fromEntries(Object.entries(x.routes).map(([k,v])=>[k,{...v,testModel:x.choices[k].model,testEffort:x.choices[k].effort}]))
   const existing=JSON.parse(readFileSync(join(home,'storages/workspace.json'),'utf8')).tables
   const id=path=>Object.keys(existing.workspaces).find(key=>storedDirectory(existing,key)===path)
   const replay=join(base,'work')
   const sample={root:workspace,workspaceId:id(workspace),execution:'live',mode:'acceptance',sample:'sum-v1',outputs:['sum.mjs'],
     checker:realpathSync(join(installed,'@local/dsh-workflows/src/check-sum.mjs')),routes,maxCalls:5}
   const cfg={home,node,hostId:x.hostId,isolated:true,workspaces:[sample]}
   writeFileSync(config,JSON.stringify(cfg),{mode:0o600})
   const child=spawn(launch,['web','--host','127.0.0.1','--port','0','--no-open'],{cwd:workspace,stdio:'inherit',
     env:{...smokeEnvironment(),DSH_HOME:home,DSH_WORKFLOWS_CONFIG:config,CODINGNS_AUTOMATIC_TURN_DB:join(home,'sample-turns.sqlite')}})
   for (const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>child.kill(sig))
   child.once('exit',code=>process.exitCode=code??1)
 }else throw Error('expected prepare or boot')
}
