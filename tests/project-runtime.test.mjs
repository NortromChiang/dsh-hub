import test from 'node:test'
import assert from 'node:assert/strict'
import {chmodSync,linkSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {configure,projectMap,routes} from '../source/plugins/desktop-projects/src/host.mjs'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {createTree,RemoteProfile,registeredProfiles,localProjects,validationWorkspace} from '../source/plugins/desktop-projects/src/tree.mjs'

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

function access(t) {
  const f=fixture(t)
  const catalog=join(f.storage,'catalog/config.json')
  const write=(path,value)=>writeFileSync(path,JSON.stringify(value),{mode:0o600})
  f.install=()=>write(join(f.storage,'installation.json'),f.settings)
  f.sources=sources=>write(catalog,{projects:f.projects,sources})
  f.map.version=2
  for(const [i,row] of f.map.local.entries()){
    row.workspaceId=f.projects[i].workspaceId='00000000-0000-4000-8000-00000000000'+i
  }
  write(join(f.home,'storages/workspace.json'),{tables:{workspaces:Object.fromEntries(
    f.projects.map(p=>[p.workspaceId,{path:p.roots[0],sessionIds:[]}]))}})
  f.sources([])
  f.map.providers={codex:'disabled',agy:'disabled'}
  for(const row of f.map.remote){
    row.hostId='box-'+row.host
    row.projects=[{projectId:'train',workspaceId:'00000000-0000-4000-8000-000000000001',path:'/work/train'}]
  }
  return f
}

test('an explicit local-only map needs no SSH, viewer or optional report scripts',async t=>{
  const f=access(t)
  f.map.remote=[]
  f.map.local=f.map.local.slice(1)
  f.settings.tree.hosts=[]
  f.install()
  f.save()
  rmSync(join(f.repo,'scripts'),{recursive:true})
  const settings=configure(f.home)
  assert.equal(settings.runner,null)
  assert.equal(settings.connector,null)
  assert.equal(settings.env.CODINGNS_CODEX_PROXY,'disabled')
  assert.equal(settings.env.CODINGNS_ANTIGRAVITY_PROXY,'disabled')
  const launch=()=>assert.fail('a local tree must not start a child')
  const tree=createTree(settings,launch)
  t.after(()=>tree.close())
  const {projects}=await tree.request({action:'tree'})
  assert.deepEqual(projects.filter(p=>p.primary).map(p=>p.projectId),['journal'])
  assert.deepEqual(projects[0].providers,{codex:false,agy:false})
  assert.deepEqual(projects[0].disabledProviders,['codex','agy'])
  const handle=routes(settings,()=>true,launch,tree)
  for(const body of [{action:'report',refresh:false},{action:'open',stage:1}]){
    const response=await handle(new Request('http://localhost/',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body)}))
    assert.equal(response.ok,false)
  }
})

test('legacy maps accept one or more bound locals and exact empty or larger host sets',t=>{
  const f=fixture(t)
  f.map.local=f.map.local.slice(0,1)
  f.map.remote=[]
  f.settings.tree.hosts=[]
  writeFileSync(join(f.storage,'installation.json'),JSON.stringify(f.settings))
  f.save()
  assert.deepEqual(registeredProfiles(configure(f.home).tree),[])
  f.map.local=[]
  f.save()
  assert.throws(()=>configure(f.home))
  f.map.local=f.projects.map(p=>({projectId:p.projectId,workspaceId:p.workspaceId,path:p.roots[0]}))
  f.save()
  assert.equal(localProjects(configure(f.home)).filter(p=>p.primary).length,3)
  f.map.local.shift()
  f.save()
  assert.throws(()=>configure(f.home))
})

test('v2 routes require exact private sources and never silently use inherited proxies',t=>{
  const f=access(t)
  const codex={kind:'codex'}
  const agy={kind:'agy',proxy:'http://localhost:18004'}
  f.map.providers={codex:'direct',agy:'proxy'}
  f.save()
  f.sources([codex,agy])
  const cfg=configure(f.home)
  assert.equal(cfg.env.CODINGNS_CODEX_PROXY,'direct')
  assert.equal(cfg.env.CODINGNS_ANTIGRAVITY_PROXY,agy.proxy)
  for(const rows of [[agy],[codex],[codex,codex,agy],[{...codex,proxy:agy.proxy},agy],[codex,{...agy,proxy:'http://example.invalid'}]]){
    f.sources(rows)
    assert.throws(()=>configure(f.home))
  }
  f.map.providers.agy='direct'
  f.save()
  f.sources([codex,{kind:'agy'}])
  assert.equal(configure(f.home).env.CODINGNS_ANTIGRAVITY_PROXY,'direct')
  f.map.providers.agy='disabled'
  f.save()
  assert.throws(()=>configure(f.home))
  f.sources([codex])
  assert.deepEqual(localProjects(configure(f.home))[0].providers,{codex:true,agy:false})
  for(const providers of [null,{},['codex'],{codex:'direct'},{codex:'direct',agy:'auto'},{codex:'direct',agy:'disabled',other:'direct'}]){
    f.map.providers=providers
    f.save()
    assert.throws(()=>configure(f.home))
  }
})

test('remote-only v2 derives display order, cross-checks existing host sets and binds all registered profiles',async t=>{
  const f=access(t)
  f.map.local=[]
  f.map.remote=Array.from({length:9},(_,i)=>({...f.map.remote[0],profile:'r'+(i+1),host:'box'+i,
    hostId:'box'+i,state:'state'+i,validationPrefix:'r'+(i+1)+'-'})).reverse()
  f.save()
  rmSync(join(f.home,'storages'),{recursive:true})
  for(const hosts of [undefined,[],f.map.remote.map(p=>p.host).reverse()]){
    f.settings.tree={hosts}
    f.install()
    const cfg=configure(f.home)
    assert.deepEqual(localProjects(cfg),[])
    assert.deepEqual(registeredProfiles(cfg.tree).map(x=>x.host),hosts?.length?hosts:f.map.remote.map(p=>p.host))
  }
  for(const hosts of [null,['box1'],['box1','box1'],['wrong']]){
    f.settings.tree={hosts}
    f.install()
    assert.throws(()=>configure(f.home))
  }
  delete f.settings.tree
  f.install()
  const launched=[]
  const tree=createTree(configure(f.home),(_,args)=>{
    launched.push(args.slice(3,5))
    return Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough()})
  })
  t.after(()=>tree.close())
  assert.deepEqual(launched,f.map.remote.map(p=>[p.host,p.profile]))
  assert.equal((await tree.request({action:'tree'})).projects.length,9)
})

test('v2 rejects duplicate, incomplete and mismatched host or workspace identities',t=>{
  const f=access(t)
  const original=structuredClone(f.map)
  for(const change of [
    m=>{m.local=[];m.remote=[]},m=>{m.local.push(m.local[0])},
    m=>{m.remote[1].profile='r3'},m=>{m.remote[1].hostId=m.remote[0].hostId},
    m=>{m.remote[0].projects=[]},m=>{m.remote[0].projects[0].path='/work/../other'},
    m=>{m.remote[0].projects.push({...m.remote[0].projects[0],workspaceId:'00000000-0000-4000-8000-000000000002'})},
    m=>{m.remote[0].projects[0].workspaceId=''}
  ]){
    Object.assign(f.map,structuredClone(original))
    change(f.map)
    f.save()
    assert.throws(()=>configure(f.home))
  }
})

test('multi-project remote snapshots require exact stable host and primary workspace membership',async t=>{
  const f=access(t)
  const remote=f.map.remote[0]
  remote.projects.push({projectId:'model',workspaceId:'00000000-0000-4000-8000-000000000002',path:'/work/model'})
  f.save()
  const cfg=configure(f.home)
  const projects=remote.projects.map(x=>({...x,primary:true,sessions:[],bindings:[]}))
  const snapshot={hostId:remote.hostId,providers:{codex:true,agy:false},disabledProviders:['agy'],projects}
  async function sync(data) {
    const profile=new RemoteProfile(cfg,registeredProfiles(cfg.tree)[0])
    t.after(()=>profile.close())
    profile.active={child:{stdin:{end(){} }},requests:new Map(),generation:'one'}
    profile.call=async()=>data
    await profile.sync(profile.active)
    return profile
  }
  const ok=await sync(snapshot)
  assert.equal(ok.state,'ready')
  assert.deepEqual(ok.snapshot().map(p=>p.projectId),['train','model'])
  assert.deepEqual(ok.snapshot()[0].disabledProviders,['agy'])
  for(const change of [
    {hostId:'other'}, {projects:projects.slice(1)}, {projects:[projects[0],projects[0]]},
    {projects:[projects[0],{...projects[1],primary:false}]},
    {projects:[projects[0],{...projects[1],workspaceId:'wrong'}]},
    {projects:[projects[0],{...projects[1],path:'/work/other'}]}
  ])assert.equal((await sync({...snapshot,...change})).state,'conflict')
})

test('v2 stale or duplicate local bindings cannot receive another workspace history',t=>{
  const f=access(t)
  f.save()
  const cfg=configure(f.home)
  const ids=()=>localProjects(cfg).map(p=>p.projectId)
  assert.deepEqual(ids(),['core','journal'])
  const copy={...f.projects[0]}
  f.projects.push(copy)
  f.sources([])
  assert.deepEqual(ids(),['journal'])
  f.projects.pop()
  f.projects[0].projectId='unmapped'
  f.sources([])
  assert.deepEqual(ids(),['journal'])
  f.projects[0]=copy
  f.projects[1].roots=[...f.projects[0].roots]
  f.sources([])
  assert.deepEqual(ids(),[])
})
