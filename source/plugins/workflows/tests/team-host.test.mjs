import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,writeFileSync,rmSync,chmodSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {modelPolicy} from '../src/team-models.mjs'
import {teamHost} from '../src/team-host.mjs'

test('private profile ceiling rejects forbidden bindings and public configuration',t=>{
  const path=realpathSync(mkdtempSync(join(tmpdir(),'team-models-')))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  assert.deepEqual(modelPolicy(path),{})
  const cfg=join(path,'workflow-models.json')
  const terra={provider:'codex',model:'gpt-6.1-terra',effort:'low'}
  writeFileSync(cfg,JSON.stringify({version:1,allowed:[terra],roles:{review:terra}}),{mode:0o600})
  const policy=modelPolicy(path)
  assert.equal(policy.allows({...terra,model:'GPT-6.1 Terra'}),true)
  assert.equal(policy.allows({...terra,effort:'high'}),false)
  assert.deepEqual(policy.roles,{review:terra})
  chmodSync(cfg,0o644)
  assert.throws(()=>modelPolicy(path),/私有/u)
})

test('scoped DSH tool is present before step one and removed on exit, ordinary sessions remain unchanged',async()=>{
  let live,tool,section,bridge,guard,restriction
  const agent={session:{id:'live',header:{cwd:'/fixture'}},ctx:{tools:{
    register(t){tool=t;return ()=>{tool=null}},
    restrict(mask){restriction=mask;return ()=>{restriction=null}},
    guard(g){guard=g;return ()=>{guard=null}}
  }},model:{current:()=>({provider:'deepseek-account'})}}
  const listeners={}
  const services={agents:{get:()=>agent},systemPrompt:{getSectionOrder(){return 1},section(s){section=s}}}
  const ctx={get:k=>services[k],provide(k,x){bridge=x;return ()=>{bridge=undefined}},on(k,fn){listeners[k]=fn}}
  const engine={actor:id=>id==='live',observe(){live=true},scope(){return {adapterId:'dsh',readOnly:true,root:'/fixture',
    active:live,instructions:'test',invoke:call=>call.action}}}
  const host=teamHost(ctx,new Map([['project',engine]]))
  const next=()=>({kind:'enter'})
  const step=listeners['agent/pre-step']
  assert.deepEqual(step({agent:{session:{id:'other'}}},next),next())
  assert.equal(section.text({agent}),"")
  listeners['agent/created']({agent})
  assert.equal(section.text({agent}),'test')
  assert.deepEqual(restriction,{allow:[]})
  assert.equal(tool.name,'dsh_collaborate')
  assert.equal(step({agent,messages:[]},next).kind,'enter')
  assert.ok(guard({name:'bash',agent}))
  assert.equal(await tool.execute({action:'inspect'},{agent}),'inspect')
  assert.equal(await bridge.open({sessionId:'other'}),undefined)
  listeners['agent/disposed']({agent})
  assert.equal(tool,null)
  listeners['agent/created']({agent})
  host.release('live',true)
  assert.deepEqual([tool,guard,restriction],[null,null,null])
  await host.close()
  assert.equal(bridge,undefined)
})

test('a failed service removal cannot leave the workflow bridge open',async()=>{
  let bridge
  const host=teamHost({on(){},get(){},provide(_,service){
    bridge=service
    return async()=>{throw Error('unprovide failed')}
  }},new Map())
  await assert.rejects(host.close(),/unprovide failed/u)
  await assert.rejects(bridge.open({sessionId:'other'}),/已停止/u)
})

for(const failure of ['register','unregister'])test('controller releases workflow services when route fails to '+failure,async t=>{
  const {apply}=await import('../src/host.mjs')
  const home=realpathSync(mkdtempSync(join(tmpdir(),'team-route-')))
  const config=join(home,'config.json')
  const before={DSH_HOME:process.env.DSH_HOME,DSH_WORKFLOWS_CONFIG:process.env.DSH_WORKFLOWS_CONFIG}
  t.after(()=>{
    for(const [key,value] of Object.entries(before))if(value===undefined)delete process.env[key];else process.env[key]=value
    rmSync(home,{recursive:true,force:true})
  })
  writeFileSync(config,JSON.stringify({home,isolated:true,hostId:'test',
    workspaces:[{root:home,execution:'native'}]}),{mode:0o600})
  Object.assign(process.env,{DSH_HOME:home,DSH_WORKFLOWS_CONFIG:config})
  let provided=0,dispose
  const ctx={webServer:{host:'127.0.0.1'},on(){},get(){},provide(){provided++;return ()=>{provided--}},
    effect(fn){dispose=fn()},connection:{allowsRemoteAuthorities:false,fetch:{register(){
      if(failure==='register')throw Error(failure)
      return async()=>{throw Error(failure)}
    }}}}
  if(failure==='register')assert.throws(()=>apply(ctx),/register/u)
  else{
    apply(ctx)
    assert.equal(provided,1)
    await assert.rejects(dispose(),/unregister/u)
  }
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(provided,0)
})
