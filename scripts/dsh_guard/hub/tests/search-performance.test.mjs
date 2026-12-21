import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdir,readFile} from 'node:fs/promises'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {randomUUID} from 'node:crypto'
import {storage} from './seed-search.mjs'
const historyRoot=join(process.env.DSH_GUARD_SOURCE,'history-mac/src')
const {createSessionSearch}=await import(join(historyRoot,'search.mjs'))
const {createCatalogRoute}=await import(join(historyRoot,'access.mjs'))
const {createCatalog}=await import(join(historyRoot,'catalog.mjs'))
const {openCrossStore}=await import(join(historyRoot,'cross-store.mjs'))
const {RemoteProfile}=await import(join(process.env.DSH_GUARD_SOURCE,'tree/src/tree.mjs'))
const uiCode=['menu','common','view','sidebar'].map(name=>readFileSync(join(process.env.DSH_GUARD_SOURCE,'tree/ui',name+'.js'),'utf8')).join('\n')
const keywords=Array.from({length:30},(_,i)=>[
 '中文关键词'+String(i).padStart(2,'0'),'src/模块'+i+'.js','x'+String.fromCharCode(65+i),'fix/query-'+i+'-end','résumé_'+i+'_id'][i%5])
const p95=values=>+values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1].toFixed(1)
const signal=()=>new AbortController().signal
test('8 isolated DSH workspaces, 30 terms, all messages, exact anchors, stale side, partial retry',async t=>{
 const scope=[],handles=new Map(),requests=[]
 let feignFailure=null
 for(let i=0;i<8;i++){
  const {dir,indexPath,persistence,create}=await storage(t)
  const projectId='project'+i,workspaceId='workspace'+i,hostId='host'+i
  const project={projectId,hostId,workspaceId,roots:[dir]}
  const sessions=[],files=new Map()
  for(let s=0;s<6;s++){
   const data=await create(dir,keywords.map(q=>'演示消息 '+q+' '+('module/example.js 测试代码 '.repeat(4))))
   files.set(data.id,data)
   sessions.push({sessionId:data.id,title:'Title '+keywords.join(' '),updatedAt:s})
  }
  const workspace={path:dir,sessionIds:sessions.map(x=>x.sessionId),id:workspaceId}
  const p={projectId,workspaceId,host:i<2?'local':'w'+i,primary:true,profile:'r'+i,sessions,generation:'1',status:'ready',path:dir}
  const sides=openCrossStore(join(dir,'sides.sqlite'))
  const sideScope={sessionId:sessions[0].sessionId,project}
  const receipt={requestId:randomUUID(),hostId,workspaceId,taskId:sideScope.sessionId,role:'side',epoch:0,adapterId:'codex'}
  sides.start(receipt,{scope:sideScope,expected:0,truncated:false,question:'side-only-fixture'})
  sides.record({...receipt,status:'completed'},'side-only-fixture')
  const sidePage=(sessionId,proj,before)=>sides.sidePage({project,sessionId},before)
  const identity={vendor:'codex',hostId,origin:'native',storeId:'store'+i,accountScope:'test'}
  const adapter={hint:identity,initialTasks:['threads'],capabilities:{items:true,turns:true},
    async identity(){return identity},
    async listPage(){return {records:[{nativeId:'native-'+i,cwd:dir,title:'original',accountScope:'test',updatedAt:'2026-12-19T00:00:00Z'}],nextCursor:null}},
    async readPage(){return {items:keywords.map((q,n)=>({turnId:'t'+n,item:{type:'agentMessage',id:'item'+n,text:q+' 原生消息'}})),nextCursor:null}}}
  const catalog=createCatalog({statePath:join(dir,'catalog.sqlite'),sources:[{id:'src'+i,adapter}],projects:[project]})
  await catalog.scan()
  const search=createSessionSearch({persistence,catalog,sidePage,indexPath})
  const route=createCatalogRoute({catalog,projects:[project],search,getWorkspace:id=>id===workspaceId?workspace:null,isLocal:()=>true})
  const call=(body,signal)=>route(new Request('http://127.0.0.1/api/dsh-history-catalog',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal}))
  const remote=new RemoteProfile({},{host:p.host,profile:p.profile})
  remote.entries=[p];remote.active={generation:p.generation};remote.state='ready'
  remote.call=async(conn,request)=>{
    const value=await call({...(request.search||request),action:request.search?'search':'list',projectId,workspaceId})
    return value.json()
  }
  handles.set(projectId,{identity,files,call,workspace,sideScope,receipt,sides,search,remote,indexPath})
  t.after(()=>{search.close();catalog.close();sides.close()})
  scope.push(p)
 }
 const fetch=async(url,init)=>{
   const body=JSON.parse(init.body)
   const {remote,call}=handles.get(body.projectId)
   requests.push(body)
   if(feignFailure===body.projectId)throw Error('Simulated unavailable')
   if(!body.request)return call(body,init.signal)
   const response=await remote.dispatch(body)
   return {ok:true,json:()=>response}
 }
 const u=runInNewContext(uiCode+'\n;({runFinder,findProject,searchRows,exactHistoryRow})',
   {require:()=>({}),fetch,AbortSignal,AbortController,queueMicrotask,setTimeout,clearTimeout,console})
 const body=[],title=[],finish=[],progress=[]
 const run=async(q,field='text',records=new Map(),options={})=>{
   let first,begin
   const start=performance.now()
   const job=u.runFinder(scope,q,field,records,state=>{
     begin??=performance.now()-start
     if(state.hits.length)first??=performance.now()-start
   },options)
   await job.settled
   return {first,begin,ms:performance.now()-start,...job.state,job}
 }
 const cold=await run('missing-cold')
 assert.equal(cold.partial.length,0,JSON.stringify(cold.partial))
 assert.equal(cold.known,56)
 const coldMs=cold.ms
 let verified=0
 for(const [n,q] of keywords.entries()){
   const titles=await run(q,'title')
   assert.equal(titles.hits.length,48,q)
   title.push(titles.first)
   const current=await run(q)
   assert.equal(current.partial.length,0)
   assert.equal(current.checked,56)
   assert.equal(current.hits.length,56,q)
   body.push(current.first);finish.push(current.ms);progress.push(current.begin)
   for(const row of current.hits){
     const {call,files}=handles.get(row.p.projectId)
     const id=row.s.sessionId||row.s.entryKey
     const res=await call({action:'search',query:row.locator,keys:[id],field:'location',workspaceId:row.p.workspaceId,projectId:row.p.projectId})
     assert.equal(res.status,200)
     const point=await res.json()
     if(row.s.sessionId){
       assert.equal(point.seq,n)
       assert.equal(point.messageId,files.get(id).events[n].data.id)
     }else{
       assert.equal(point.itemId,'item'+n)
       assert.equal(point.turnId,'t'+n)
     }
     verified++
   }
 }
 const warm=await run('side-only-fixture','side')
 assert.equal(warm.hits.length,16)
 const first=handles.get(scope[0].projectId)
 first.sides.clearSide(first.sideScope,1)
 const cleared=await run('side-only-fixture','side',warm.job.records,{resume:true,checkOnly:true})
 assert.equal(cleared.hits.length,14)
 assert.equal(cleared.partial.length,1)
 const stale=warm.hits.find(hit=>hit.p===scope[0])
 await assert.rejects(first.search({projectId:stale.p.projectId,workspaceId:stale.p.workspaceId,field:'location',query:stale.locator,keys:[stale.s.sessionId]},first.workspace,signal()))
 assert.ok(!(await readFile(first.indexPath)).includes('side-only-fixture'))
 const start=performance.now()
 await first.files.values().next().value.append(['新增消息单独可见'])
 const increment=await run('新增消息单独可见')
 assert.equal(increment.hits.length,1)
 const newMs=performance.now()-start
 feignFailure=scope[3].projectId
 const failed=await run('no-such-record')
 assert.equal(failed.partial.length,1)
 requests.length=0
 feignFailure=null
 const retried=await run('no-such-record','text',failed.job.records,{resume:true})
 assert.equal(retried.partial.length,0)
 assert.equal(retried.hits.length,0)
 assert.ok(requests.filter(b=>(b.request||b).query==='no-such-record').every(b=>b.projectId===scope[3].projectId))
 const cancelStart=performance.now()
 const stopped=u.runFinder(scope,'stop','all',new Map(),()=>{})
 stopped.controller.abort()
 await stopped.settled
 const stopMs=performance.now()-cancelStart
 const stats={trials:30,workspaces:8,records:56,verified,coldMs,firstProgressMs:cold.begin,titleP95:p95(title),firstP95:p95(body),fullP95:p95(finish),newMs,stopMs}
 console.log(JSON.stringify(stats))
 assert.ok(stats.titleP95<150&&stats.firstP95<500&&stats.fullP95<3000&&cold.begin<300&&newMs<5000&&stopMs<200)
})
