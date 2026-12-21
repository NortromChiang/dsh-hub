import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join,resolve} from 'node:path'
import test from 'node:test'
const src=resolve(process.env.DSH_GUARD_SOURCE,process.env.DSH_GUARD_ROLE==='linux'?'history-web':'history-mac','src')
const {createCodexSource}=await import(join(src,'codex.mjs'))
const {createSessionSearch}=await import(join(src,'search.mjs'))
const cwd=process.cwd()
async function sample(t,protocol) {
  const key='a'.repeat(64),id=randomUUID()
  let calls=0
  const adapter=createCodexSource({hostId:'local',storeId:'codex',readThreadCreator:async()=>({userId:'u',workspaceId:'w',scoped:true}),
    rpc:{async request(method,p){
      if(method==='account/read')return {account:{type:'chatgpt'},requiresOpenaiAuth:true,userId:'u',workspaceRouting:{chatgptAccountId:'w'}}
      if(method==='thread/list'){
        assert.deepEqual(p.includedThreadIds,[id])
        return {data:[{id,cwd}]}
      }
      assert.equal(method,'thread/items/list')
      assert.equal(p.threadId,id)
      calls++
      if(protocol==='unavailable')throw Object.assign(Error('Unavailable'),{code:-32601})
      if(protocol==='invalid')return {data:null}
      if(protocol==='paged'){
        if(!p.cursor)return {data:[],nextCursor:'more'}
        return {data:[{turnId:'t',item:{type:'agentMessage',id:'reply',text:'needle'}}]}
      }
      return {data:[],nextCursor:null}
    }}})
  const record={...await adapter.identity(),nativeId:id,cwd,updatedAt:'2026-12-19T12:00:00Z'}
  const catalog={resolveImport:async()=>({record,readPage:p=>adapter.readPage(record,p)})}
  const search=createSessionSearch({catalog})
  t.after(()=>search.close())
  const run=()=>search({field:'text',query:'needle',projectId:'p',workspaceId:'w',keys:[key],locate:true,messages:true},
    {path:cwd,sessionIds:[]},new AbortController().signal)
  return {key,run,count:()=>calls}
}
test('a successful empty item stream is covered, including on a warm search',async t=>{
  const {key,run,count}=await sample(t,'empty')
  for(let n=0;n<2;n++){
    const p=await run()
    assert.equal(p.skipped,0);assert.deepEqual(p.failed,[]);assert.equal(p.processed,1)
    assert(p.proofs[key]);assert.deepEqual(p.hits,[])
  }
  assert.equal(count(),1)
})
test('an empty continuation page does not hide later searchable text',async t=>{
  const {run,count}=await sample(t,'paged')
  const p=await run();assert.equal(p.skipped,0);assert.equal(p.hits.length,1);assert.equal(count(),2)
})
for(const protocol of ['unavailable','invalid'])test('do not cache unavailable or malformed streams as empty: '+protocol,async t=>{
  const {run,key,count}=await sample(t,protocol)
  for(let n=0;n<2;n++){
    const p=await run()
    assert.deepEqual(p.failed,[key]);assert.equal(p.skipped,1);assert(!p.proofs[key])
  }
  assert.equal(count(),2)
})
