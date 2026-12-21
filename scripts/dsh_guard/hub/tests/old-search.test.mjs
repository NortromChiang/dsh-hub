import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {realpathSync} from 'node:fs'
import {join,resolve} from 'node:path'
import test from 'node:test'
const source=resolve(process.env.DSH_GUARD_SOURCE,'history-mac/src')
const {createCatalogRoute}=await import(join(source,'access.mjs'))
const {createSessionSearch,validSearch}=await import(join(source,'search.mjs'))

const session='session-'+randomUUID()
const extra='session-'+randomUUID()
const root=realpathSync(import.meta.dirname)
const project={projectId:'proj',workspaceId:'workspace',roots:[root]}
const body={action:'search',query:'needle',field:'all',projectId:'proj',workspaceId:'workspace',keys:[session]}
const message=(text,role='user')=>({role,content:[{type:'text',text}]})
const visible=text=>({type:'user/message',data:message(text)})
function desk({events=[],catalog,budgetMs,onRead,cwd=root}={}){
  const ws={id:'workspace',path:root,sessionIds:[session,extra]}
  const opened=[],closed=[]
  const persistence={async open(id,mode){
    opened.push(id)
    assert.equal(mode,'read')
    return {header:{id,cwd},async read(at,n){
      onRead?.(ws)
      return {events:events.slice(at,at+n)}
    },async close(){closed.push(id)}}
  }}
  const route=createCatalogRoute({catalog, projects:[project], getWorkspace:()=>ws, isLocal:()=>true,
    search:createSessionSearch({catalog,persistence,budgetMs})})
  const call=opts=>route(new Request('http://127.0.0.1/api/dsh-history-catalog',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,...opts})}))
  return {call, async read(opts){const reply=await call(opts);assert.equal(reply.status,200);return reply.json()},opened,closed}
}

test('session query rejects nonmembers and stale ownership; partial results never include a mismatched cwd',async()=>{
  const events=[visible('needle')]
  const f=desk({events})
  for(const opts of [{query:'\n'},{query:' '},{query:'x'.repeat(129)},{keys:[]},{keys:[session,session]},
    {keys:['../etc/passwd']},{field:'session'},{keys:Array(17).fill(session)},{command:'bash'}]){
    assert.equal(validSearch({...body,...opts}),false)
    assert.equal((await f.call(opts)).status,400)
  }
  for(const opts of [{projectId:'else'},{workspaceId:'other'},{keys:['session-'+randomUUID()]},{keys:[session.toUpperCase()]}]){
    assert.equal((await f.call(opts)).status,403)
  }
  assert.deepEqual(f.opened,[])
  assert.deepEqual(await desk({events,cwd:join(root,'else')}).read(),{hits:[],skipped:1})
  const moving=desk({events,onRead(ws){ws.sessionIds=[]}})
  assert.equal((await moving.call()).status,403)
  assert.deepEqual(moving.closed,[session])
})

test('only user-visible text and selected file/branch metadata are searchable, no tools, secrets or hidden history',async()=>{
  const hidden='needle'
  const events=[
    {type:'system/message',data:{message:message(hidden,'assistant')}},
    {type:'assistant/attempt',data:{stream:hidden}},
    {type:'tool/result',data:{message:message(hidden,'assistant')}},
    {type:'developer/message',data:message(hidden)},
    {type:'user/message',data:{...message(hidden),source:{form:true}}},
    {type:'assistant/message',data:{message:message('[历史工具记录]\n'+hidden,'assistant')}},
    {type:'tool/call',data:{arguments:JSON.stringify({file_path:'src/入口.js',content:hidden})}},
    {type:'tool/call',data:{arguments:{command:'git switch -c feature/tree && echo '+hidden}}},
    {type:'tool/call',data:{arguments:{command:'curl -H "Authorization: Bearer fake.needle.jwt"'}}},
    {type:'assistant/message',data:{message:message('前文'.repeat(120)+'TESTKEY'+'正文'.repeat(90),'assistant')}},
    visible('请查看 tests/分支.test.ts'),
  ]
  const f=desk({events})
  assert.deepEqual(await f.read(),{hits:[],skipped:0})
  const result=await f.read({field:'text',query:'testKey'})
  assert.equal(result.hits[0].key,session)
  assert.match(result.hits[0].snippet,/^….+TESTKEY.+…$/)
  assert.ok(result.hits[0].snippet.length<=96)
  for(const [field,query,snippet] of [['file','入口','src/入口.js'],['file','分支','tests/分支.test.ts'],['branch','tree','feature/tree']]){
    assert.deepEqual((await f.read({field,query})).hits,[{key:session,field,snippet}])
  }
  assert.deepEqual(f.closed,f.opened)
})

test('time-sliced scanning binds a single-use cursor to its original scope, keys and query',async()=>{
  const f=desk({events:[...Array(128).fill(visible('older')),visible('needle')], budgetMs:0})
  const first=await f.read()
  assert.ok(first.nextCursor)
  assert.deepEqual(first.hits,[])
  for(const opts of [{keys:[extra]},{query:'changed'},{field:'text'}]){
    assert.equal((await f.call({cursor:first.nextCursor,...opts})).status,409)
  }
  assert.deepEqual(await f.read({cursor:first.nextCursor}),{hits:[{key:session,field:'text',snippet:'needle'}],skipped:0})
  assert.equal((await f.call({cursor:first.nextCursor})).status,409)
  assert.deepEqual(f.opened,f.closed)
})

test('native history search uses verified Codex and AGY pages, follows both cursors and reports unreachable entries',async()=>{
  const keys=['a','b','c'].map(c=>c.repeat(64))
  const catalog={async resolveImport({projectId,entryKey}){
    assert.equal(projectId,'proj')
    if(entryKey===keys[2])throw Error('private unverified identity')
    const vendor=entryKey===keys[0]?'codex':'agy'
    return {record:{vendor},async readPage({kind,turnId,cursor}){
      if(vendor==='codex'){
        if(!cursor)return {items:[{item:{type:'reasoning',text:'needle'}}],nextCursor:'i'}
        return {items:[{item:{type:'fileChange',changes:[{path:'test/needle.mjs',diff:'not visible'}]}}]}
      }
      if(kind==='turns')return cursor?{items:[{id:'t1'},{id:'t2'}]}:{items:[],nextCursor:'t'}
      assert.ok(turnId)
      if(turnId==='t1')return {items:[{type:'userMessage',text:'hello'}]}
      return {items:[{type:'agentMessage',text:'the needle'}]}
    }}
  }}
  const f=desk({catalog})
  const result=await f.read({keys})
  assert.deepEqual(result,{hits:[
    {key:keys[0],field:'file',snippet:'test/needle.mjs'},
    {key:keys[1],field:'text',snippet:'the needle'},
  ],skipped:1})
  assert.deepEqual(f.opened,[])
})
