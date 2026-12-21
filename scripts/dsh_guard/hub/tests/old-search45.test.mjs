import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import test from 'node:test'
const src=resolve(process.env.DSH_GUARD_SOURCE,'history-mac/src')
const {createSessionSearch,validSearch}=await import(join(src,'search.mjs'))
const {createCatalog}=await import(join(src,'catalog.mjs'))
const projectId='daily',workspaceId='work',path='/repo'
const session='session-'+randomUUID()
const root={projectId,workspaceId,path,sessionIds:[session]}
const input={projectId,workspaceId,action:'search',locate:true,query:'needle',field:'all',keys:[session]}
const invoke=(fn,params={})=>fn({...input,...params},root,new AbortController().signal)
const page=(fn,token,params={})=>invoke(fn,{field:'location',query:token,...params})
const event=(value,seq=9)=>({seq,type:'assistant/message',data:{turn:3,message:{id:'message',role:'assistant',content:[{type:'text',text:value}]}}})

test('DSH search reuses unchanged revisions only, excludes hidden data and rechecks workspace for locators',async()=>{
  let reads=0,revision='1',cwd=path
  const header=()=>({id:session,cwd})
  const search=createSessionSearch({persistence:{
    stat:async()=>({revision,header:header()}),
    open:async()=>({header:header(),async read(){reads++;return {events:[
      event('the needle '+revision),{type:'tool/call',data:{arguments:{command:'echo private.data',path:'app/main.js'}}}
    ]}},async close(){}}),
  }})
  const first=(await invoke(search)).hits[0]
  assert.match(first.locator,/^[0-9a-f-]{36}$/)
  assert.equal(first.messageId,undefined)
  const point=await page(search,first.locator)
  assert.deepEqual([point.seq,point.turn,point.messageId],[9,3,'message'])
  await assert.rejects(page(search,first.locator,{workspaceId:'other'}))
  await assert.rejects(page(search,first.locator,{keys:['session-'+randomUUID()]}))
  assert.equal((await invoke(search,{field:'file',query:'main.js'})).hits[0].snippet,'app/main.js')
  assert.equal((await invoke(search,{field:'all',query:'private.data'})).hits.length,0)
  assert.equal(reads,1)
  revision='2'
  assert.match((await invoke(search)).hits[0].snippet,/2$/)
  assert.equal(reads,2)
  cwd='/another'
  assert.equal((await invoke(search)).skipped,1)
  await assert.rejects(page(search,first.locator))
})

test('visible side turns follow their cursor and clear invalidates both answers and navigation',async()=>{
  const requestId=randomUUID()
  let cleared=false
  const search=createSessionSearch({persistence:{async open(){throw Error('side-only must not touch main history')}},
    sidePage(id,p,before){
      assert.equal(id,session)
      assert.equal(p,projectId)
      if(cleared)return {sideRevision:2,sideTurns:[]}
      return before?{sideRevision:1,sideTurns:[{requestId,text:'needle',question:'my question',model:'hidden.model'}]}:
        {sideRevision:1,sideTurns:[],sideBefore:13}
    }})
  const result=await invoke(search,{field:'side'})
  assert.equal(result.hits[0].field,'side')
  const token=result.hits[0].locator
  assert.equal(JSON.stringify(result).includes(requestId),false)
  assert.equal((await page(search,token)).requestId,requestId)
  assert.equal((await invoke(search,{field:'side',query:'hidden.model'})).hits.length,0)
  cleared=true
  await assert.rejects(page(search,token))
  assert.equal((await invoke(search,{field:'side'})).hits.length,0)
  assert.equal(validSearch({...input,field:'side'}),true)
  assert.equal(validSearch({...input,field:'location'}),false)
})

test('a verified native cache hit still rejects changed source, task role and owner in the same batch',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dsh-search-'))
  let accountScope='account',checks=0,bodies=0,owner={taskRole:'main',ownerSessionId:session}
  const adapter={
    hint:{vendor:'codex',hostId:'mac',origin:'native'},initialTasks:['threads'],capabilities:{items:true,turns:true},
    async identity(){checks++;return {...this.hint,storeId:'store',accountScope}},
    async listPage(){return {records:[1,2,3].map(id=>({nativeId:String(id),cwd:path,title:'title',accountScope,updatedAt:'2026-12-19T00:00:00Z'})),nextCursor:null}},
    async readPage(){bodies++;return {items:[{item:{id:'row',type:'fileChange',changes:[{path:'src/needle.js'}]}}],nextCursor:null}}
  }
  const catalog=createCatalog({statePath:join(dir,'search.sqlite'),sources:[{id:'mac',adapter}],
    projects:[{projectId,hostId:'mac',workspaceId,roots:[path]}],taskLookup:()=>()=>owner})
  t.after(async()=>{catalog.close();await rm(dir,{recursive:true,force:true})})
  await catalog.scan()
  const keys=(await catalog.projectPage({projectId})).entries.map(x=>x.entryKey)
  assert.equal(keys.length,3)
  const search=createSessionSearch({catalog})
  const first=await invoke(search,{keys})
  assert.equal(first.hits.length,3)
  const locate=first.hits[0].locator
  assert.equal((await page(search,locate)).itemId,'row')
  checks=0
  const again=await invoke(search,{keys,field:'file',query:'js'})
  assert.equal(again.hits.length,3)
  assert.equal(checks,2,'one before and after authorization per source')
  assert.equal(bodies,3,'no reread of unchanged native history')
  const changed=catalog.searchBatch(projectId)
  await changed.resolve(keys[0])
  owner={taskRole:'side',ownerSessionId:session}
  await assert.rejects(changed.verify())
  assert.equal((await invoke(search,{keys})).hits.length,0)
  await assert.rejects(page(search,locate))
  const switched=catalog.searchBatch(projectId)
  await switched.resolve(keys[1])
  accountScope='changed'
  await assert.rejects(switched.verify())
  assert.equal((await invoke(search,{keys})).skipped,3)
  await assert.rejects(page(search,locate))
})
