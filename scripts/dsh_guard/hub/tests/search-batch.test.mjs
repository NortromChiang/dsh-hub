import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
const dir=join(process.env.DSH_GUARD_SOURCE,'history-mac/src')
const {createCatalog}=await import(join(dir,'catalog.mjs'))
const {createSessionSearch,validSearch}=await import(join(dir,'search.mjs'))

async function fixture(t,{size=3,agy=false}={}){
  const root=await mkdtemp(join(tmpdir(),'finder-'))
  const project={projectId:'finder',workspaceId:'ws',hostId:'test',roots:[root]}
  const identity={vendor:agy?'agy':'codex',hostId:'test',origin:agy?'cli':'codex-local',storeId:'store',accountScope:'A'}
  const calls={auth:0,ordinary:0,read:0}
  const adapter={
    hint:identity,initialTasks:['all'],
    async identity(){calls.ordinary++;return {...identity}},
    async searchIdentity(){calls.auth++;return {...identity}},
    async listPage(){return {records:Array.from({length:size},(_,i)=>({nativeId:'t'+i,title:'native '+i,cwd:root,
      accountScope:'A',updatedAt:'2026-12-18T20:30:00Z'})),nextCursor:null}},
    async readPage(entry,{kind,turnId,cursor}){
      calls.read++
      if(kind==='turns')return {items:[{id:'turn1'},{id:'turn2'}],nextCursor:null}
      return {items:[{turnId:turnId??'t1',item:{id:turnId+'-'+(cursor??'first'),type:'agentMessage',text:'Needle'}}],nextCursor:cursor?null:'next'}
    }
  }
  const other={...project,projectId:'elsewhere',roots:[root+'-other']}
  const catalog=createCatalog({statePath:join(root,'catalog.sqlite'),projects:[project,other],sources:[{id:'default',adapter}]})
  await catalog.scan()
  const search=createSessionSearch({catalog,indexPath:join(root,'index.search.sqlite')})
  t.after(async()=>{search.close();catalog.close();await rm(root,{recursive:true,force:true})})
  calls.ordinary=0
  const request=keys=>({projectId:project.projectId,workspaceId:'ws',action:'search',field:'text',query:'Needle',keys,messages:true,locate:true})
  const invoke=(keys,extra={})=>search({...request(keys),...extra},{id:'ws',path:root,sessionIds:[]},new AbortController().signal)
  const list=(extra={})=>catalog.projectPage({projectId:project.projectId,finder:true,limit:50,...extra})
  return {identity,calls,adapter,catalog,request,invoke,list}
}

test('finder reads only its own projection and amortizes live source checks across nested AGY pages',async t=>{
  const {identity,calls,adapter,catalog,invoke,list}=await fixture(t,{agy:true})
  assert.equal((await list({projectId:'elsewhere'})).entries.length,0)
  assert.equal(calls.auth,0)
  const keys=(await list()).entries.map(row=>row.entryKey)
  assert.equal(calls.auth,1)
  const page=await invoke(keys)
  assert.equal(page.hits.length,12)
  assert.equal(calls.read,15,'each AGY page is still checked by the owning adapter')
  assert.equal(calls.auth,3)
  const repeated=await invoke(keys)
  assert.equal(repeated.hits.length,12)
  assert.equal(calls.auth,5)
  assert.equal(calls.read,15)
  assert.equal(calls.ordinary,0)
  await catalog.readProjectPage({projectId:'finder',entryKey:keys[0],kind:'turns'})
  assert.equal(calls.ordinary,2,'ordinary page authentication remains independent')
  identity.accountScope='other'
  assert.equal((await invoke(keys)).hits.length,0)
  assert.deepEqual((await list()).entries,[])
  await assert.rejects(invoke([keys[0]],{field:'location',query:page.hits[0].locator,messages:undefined}))
  identity.accountScope='A'
  adapter.searchIdentity=async()=>{throw Error('lost proof')}
  assert.equal((await list()).sources[0].status,'unknown')
  assert.equal((await invoke(keys)).skipped,keys.length)
})

test('no unauthorized native body persists when account changes during the first read',async t=>{
  const {identity,calls,adapter,invoke,list}=await fixture(t)
  const keys=(await list()).entries.map(row=>row.entryKey)
  const read=adapter.readPage
  adapter.readPage=async(...args)=>{identity.accountScope='other';return read(...args)}
  await assert.rejects(invoke(keys))
  identity.accountScope='A'
  adapter.readPage=read
  calls.read=0
  assert.equal((await invoke(keys)).hits.length,6)
  assert.equal(calls.read,6,'late rejection cannot leave reusable rows in memory or on disk')
})

test('bounded finder directory and 128-key message windows preserve legacy limits and cursors',async t=>{
  const {list,invoke,request}=await fixture(t,{size:386})
  const initial=await list()
  const page2=await list({cursor:initial.nextCursor})
  const regular=await list({finder:false})
  assert.equal(initial.entries.length,384)
  assert.equal(page2.entries.length,2)
  assert.equal(regular.entries.length,50)
  const keys=initial.entries.slice(0,128).map(r=>r.entryKey)
  assert.ok(validSearch(request(keys)))
  assert.ok(!validSearch(request([...keys,page2.entries[0].entryKey])))
  assert.ok(!validSearch({...request(keys),messages:undefined}))
  const page=await invoke(keys)
  assert.equal(page.processed,128)
  assert.equal(page.hits.length,256)
  assert.equal(page.skipped,0)
  assert.equal(new Set(page.hits.map(r=>r.matchId)).size,256)
  assert.equal((await invoke(keys)).hits.length,256)
})

test('loss of per-record provenance blocks cached native results, directory metadata and exact navigation',async t=>{
  const {adapter,invoke,list}=await fixture(t,{agy:true})
  const keys=(await list()).entries.map(row=>row.entryKey)
  const initial=await invoke(keys)
  adapter.verifySearchEntry=async record=>{if(record.entryKey===keys[0])throw Error('ownership evidence changed')}
  const hidden=await list()
  assert.equal(hidden.entries.length,0)
  assert.equal(hidden.sources[0].status,'unknown')
  await assert.rejects(invoke(keys))
  const hit=initial.hits.find(row=>row.key===keys[0])
  await assert.rejects(invoke([keys[0]],{field:'location',query:hit.locator,messages:undefined}))
  assert.equal((await invoke(keys.slice(1))).hits.length,8)
})

test('a stale DSH revision never satisfies client memo verification even when metadata is prefetched',async()=>{
  const keys=Array.from({length:32},(_,i)=>'session-'+String(i).padStart(8,'0')+'-1111-4111-8111-111111111111')
  const workspace={path:'/isolated',sessionIds:keys}
  let change=false,checks=0
  const search=createSessionSearch({persistence:{
    async stat(id){
      if(change&&id===keys[0])checks++
      return {header:{id,cwd:workspace.path},revision:checks>1&&id===keys[0]?'2':'1'}
    }
  }})
  const params={projectId:'p',workspaceId:'w',action:'search',keys,messages:true,locate:true,field:'text',query:'?',verify:true}
  const run=()=>search(params,workspace,new AbortController().signal)
  assert.ok(validSearch(params))
  assert.equal(Object.keys((await run()).proofs).length,keys.length)
  change=true
  await assert.rejects(run())
  assert.equal(checks,2)
  search.close()
})

test('UI clears native titles, excerpts and result memo on mid-query proof loss',async()=>{
  const {readFileSync}=await import('node:fs')
  const {runInNewContext}=await import('node:vm')
  const src=['menu','common','view','sidebar'].map(name=>readFileSync(join(process.env.DSH_GUARD_SOURCE,'tree/ui',name+'.js'),'utf8')).join('\n')
  const entryKey='a'.repeat(64)
  const p={projectId:'proj',workspaceId:'ws',path:'/fixture',sessions:[],bindings:[],host:'local',primary:true,generation:'1',status:'ready'}
  const fetch=async(_,req)=>{
    const {action,cursor}=JSON.parse(req.body)
    if(cursor)throw Error('proof lost')
    const page=action==='list'?{entries:[{entryKey,title:'Needle',vendor:'agy'}]}:{
      hits:[{key:entryKey,field:'text',source:'native',matchId:'m',snippet:'Needle'}],processed:0,nextCursor:'more'}
    return {ok:true,json:async()=>page}
  }
  const finder=runInNewContext(src+'\n;runFinder',{require:()=>({}),fetch,AbortSignal,AbortController,queueMicrotask,setTimeout,clearTimeout,console})
  let exposed=false
  const job=finder([p],'Needle','all',new Map(),state=>{if(state.hits.length===2)exposed=true})
  await job.settled
  assert.ok(exposed)
  assert.equal(job.state.hits.length,0)
  assert.equal(job.state.partial.length,1)
  assert.equal(job.records.size,0)
})
