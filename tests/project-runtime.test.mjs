import test from 'node:test'
import assert from 'node:assert/strict'
import {chmodSync,linkSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {configure,projectMap,routes} from '../source/plugins/desktop-projects/src/host.mjs'
import {registeredProfiles,localProjects,validationWorkspace} from '../source/plugins/desktop-projects/src/tree.mjs'

function fixture(t){
  const ownerHome=mkdtempSync(join(tmpdir(),'host-map-'))
  t.after(()=>rmSync(ownerHome,{recursive:true,force:true}))
  const home=join(ownerHome,'.dsh'), storage=join(home,'desktop-projects')
  const repo=join(ownerHome,'main'), second=join(ownerHome,'journal')
  for(const folder of [storage,join(storage,'ledger'),join(storage,'catalog'),join(home,'storages'),
    second,join(repo,'scripts/dsh_tree')])mkdirSync(folder,{mode:0o700,recursive:true})
  const save=(path,value)=>writeFileSync(path,JSON.stringify(value),{mode:0o600})
  for(const file of ['dsh_open.py','open_dsh_usage.command','dsh_tree/connect.py'])
    save(join(repo,'scripts',file),'fixture')
  const remote=[
    {host:'east',profile:'r2',state:'state-east',validationPrefix:'r2-'},
    {host:'west',profile:'r1',state:'state-west',validationPrefix:'r1-lab-'}]
  const local=[{projectId:'core',workspaceId:'one',path:repo},{projectId:'journal',workspaceId:'two',path:second}]
  const settings={repo,version:1,tree:{hosts:remote.map(p=>p.host)}}
  const map={version:1,local,remote,repo}
  const projects=local.map(({projectId,workspaceId,path})=>({projectId,workspaceId,roots:[path]}))
  projects.push({projectId:'other',workspaceId:'three',roots:[ownerHome]})
  save(join(storage,'installation.json'),settings)
  save(join(storage,'catalog/config.json'),{projects,sources:[
    {kind:'codex',proxy:'http://127.0.0.1:18001'},
    {kind:'agy',proxy:'http://127.0.0.1:18002'}]})
  save(join(home,'storages/workspace.json'),{tables:{workspaces:Object.fromEntries(
    projects.map(p=>[p.workspaceId,{path:p.roots[0],sessionIds:[]}]))}})
  const target=join(storage,'hub-runtime.json')
  return {home,storage,repo,ownerHome,map,projects,settings,target,save:()=>save(target,map)}
}

test('an empty profile permits no remote launch, then binds the exact stage independently of presentation order',async t=>{
  const f=fixture(t)
  assert.equal(configure(f.home).connector,null)
  const fetchNames=async settings=>{
    const handle=routes(settings,()=>true,()=>assert.fail('launch'),null,{})
    const response=await handle(new Request('http://localhost/',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'list'})}))
    return (await response.json()).names
  }
  assert.deepEqual(await fetchNames(configure(f.home)),['Mac'])
  f.save()
  const cfg=configure(f.home)
  assert.deepEqual(await fetchNames(cfg),['Mac','west','east'])
  assert.deepEqual(registeredProfiles(cfg.tree),[{host:'east',profile:'r2'},{host:'west',profile:'r1'}])
  assert.deepEqual(localProjects(cfg).map(p=>p.primary),[true,true,false])
  for(const hosts of [['bad'],['east','east'],['west','local'],[]])
    assert.throws(()=>registeredProfiles({...cfg.tree,hosts}),/invalid-tree-settings/)
  const remote=structuredClone(f.map.remote)
  remote[0].profile=remote[1].profile
  assert.throws(()=>registeredProfiles({...cfg.tree,remote}))
})

test('project maps must be private regular files without alternate paths',t=>{
  const f=fixture(t)
  const get=()=>projectMap(f.storage,f.repo)
  assert.equal(get(),null)
  f.save()
  assert.deepEqual(get(),f.map)
  chmodSync(f.target,0o644)
  assert.throws(get)
  chmodSync(f.target,0o600)
  const link=join(f.storage,'alias')
  linkSync(f.target,link)
  assert.throws(get)
  rmSync(f.target)
  symlinkSync(link,f.target)
  assert.throws(get)
})

test('hide only known non-primary validation project roots',t=>{
  const {map}=fixture(t)
  const lab={host:'west',profile:'r1',projectId:'r1-lab-codex',workspaceId:'fixture',
    primary:false,path:'/fixture/.local/state/state-west/codex-workspace'}
  assert.equal(validationWorkspace(lab,map.remote),true)
  for(const change of [{host:'east'},{profile:'r2'},{projectId:'r1-codex'},{workspaceId:''},
    {primary:true},{path:'/fixture/.local/state/state-east/codex-workspace'}])
    assert.equal(validationWorkspace({...lab,...change},map.remote),false)
})

test('desktop CLI routes use the private catalog and installed relative entry points',t=>{
  const f=fixture(t)
  const cfg=configure(f.home)
  assert.equal(cfg.env.CODINGNS_CODEX_PROXY,'http://127.0.0.1:18001')
  assert.equal(cfg.env.CODINGNS_ANTIGRAVITY_PROXY,'http://127.0.0.1:18002')
  assert.equal(cfg.runner,join(f.repo,'scripts/dsh_open.py'))
  assert.equal(cfg.report,join(f.repo,'scripts/open_dsh_usage.command'))
  const runtime=join(f.repo,'_tmp/dsh-runtime')
  assert.equal(cfg.child.TMPDIR,join(runtime,'f2/tmp'))
  assert.ok(cfg.child.PATH.split(':').includes(join(runtime,'node/bin')))
  assert.ok(cfg.child.PATH.split(':').includes(join(runtime,'agy/bin')))
  const file=join(f.storage,'catalog/config.json')
  const set=sources=>writeFileSync(file,JSON.stringify({sources}))
  const codex={kind:'codex',proxy:'http://localhost:18003'}
  const agy={kind:'agy',proxy:'http://[::1]:18004/'}
  set([agy,codex])
  assert.equal(configure(f.home).env.CODINGNS_ANTIGRAVITY_PROXY,'http://[::1]:18004')
  for(const rows of [[],[codex],[agy,codex,codex],[codex,{...agy,proxy:codex.proxy}],
    ...['http://example.invalid:1234','http://127.0.0.1:0','http://127.0.0.1:65536',
      'http://localhost:1234/path','http://localhost:1234?x','https://localhost:1234',null]
      .map(proxy=>[codex,{...agy,proxy}])]){
    set(rows)
    assert.throws(()=>configure(f.home),/loopback HTTP proxies/)
  }
  writeFileSync(join(f.storage,'installation.json'),JSON.stringify({...f.settings,verifyOnly:true}))
  set([{kind:'agy-app-other'}])
  const offline=configure(f.home)
  assert.equal(offline.env.CODINGNS_CODEX_PROXY,'disabled')
  assert.equal(offline.env.CODINGNS_ANTIGRAVITY_PROXY,'disabled')
})
