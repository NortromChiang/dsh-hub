import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFile,stat,writeFile,symlink,rm,readdir} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {storage} from './seed-search.mjs'
const historyRoot=join(process.env.DSH_GUARD_SOURCE,'history-mac/src')
const {createSessionSearch,validSearch}=await import(join(historyRoot,'search.mjs'))
const {createCatalogRoute}=await import(join(historyRoot,'access.mjs'))
const {openCrossStore}=await import(join(historyRoot,'cross-store.mjs'))
const workspaceId='ws',projectId='proj'
const opts=(id,query,field='text')=>({action:'search',workspaceId,projectId,keys:[id],field,query,messages:true,locate:true})
const lookup=(id,query)=>({action:'search',workspaceId,projectId,keys:[id],field:'location',query})
const signal=()=>new AbortController().signal
async function all(fn,arg,ws){
 let cursor,hits=[],proofs=[],n=0
 do{
   const page=await fn({...arg,cursor},ws,signal())
   assert.equal(page.skipped,0)
   hits.push(...page.hits)
   proofs.push(page.proofs)
   cursor=page.nextCursor
   assert.ok(++n<15)
 }while(cursor)
 return {hits,proofs}
}
test('DSH rc4 disk, multiple hits, NFC, literal short code, exact locators, append and restart',async t=>{
 const {persistence,create,dir,indexPath}=await storage(t)
 const {id,events,append}=await create(dir,Array.from({length:140},(_,i)=>'消息 '+i+' 汉语转录 E\u0301tude αβ K9 src/read.me [*] "Q"'))
 const requests=[]
 const source={
   stat:persistence.stat.bind(persistence),
   async open(...args){const h=await persistence.open(...args);return {header:h.header,close:()=>h.close(),read:(at,n)=>{requests.push([at,n]);return h.read(at,n)}}}
 }
 const ws={id:workspaceId,path:dir,sessionIds:[id]}
 let search=createSessionSearch({persistence:source,indexPath})
 t.after(()=>search.close())
 for(const q of ['汉语转','消息','语','K9','αβ','Étu','[*]','"Q"','src/read.me']){
   const {hits}=await all(search,opts(id,q),ws)
   assert.equal(hits.length,140,q)
   assert.equal(new Set(hits.map(r=>r.matchId)).size,hits.length)
   for (const [i,row] of hits.entries()){
     const point=await search(lookup(id,row.locator),ws,signal())
     assert.equal(point.seq,i)
     assert.equal(point.messageId,events[i].data.id)
   }
 }
 assert.equal((await stat(indexPath)).mode&0o777,0o600)
 assert.equal(requests.length,2)
 search.close()
 search=createSessionSearch({persistence:source,indexPath})
 assert.equal((await all(search,opts(id,'read.me','file'),ws)).hits.length,140)
 assert.equal(requests.length,2,'reopen uses disk')
 const old=(await search(opts(id,'消息'),ws,signal())).hits[0]
 await append(['追加检索 newItem'])
 await assert.rejects(search(lookup(id,old.locator),ws,signal()))
 assert.equal((await all(search,opts(id,'newItem'),ws)).hits.length,1)
 assert.equal((await all(search,opts(id,'K9'),ws)).hits.length,140)
 assert.deepEqual(requests.slice(2),[[139,1],[140,128]])
 search.close()
 await writeFile(indexPath,'corrupted SQLite header and junk')
 search=createSessionSearch({persistence:source,indexPath})
 assert.equal((await all(search,opts(id,'追加检索'),ws)).hits.length,1)
 assert.equal((await readFile(indexPath)).subarray(0,6).toString(),'SQLite')
})
