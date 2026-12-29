import {spawn} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
const source=join(process.cwd(),'source/plugins/desktop-projects')
const {configure}=await import(join(source,'src/host.mjs'))
const {createTree}=await import(join(source,'src/tree.mjs'))
const work=process.argv[2]
const settings=configure(join(work,'desktop'))
const start=(swap=false)=>createTree(settings,(_cmd,args)=>{
 const host=swap&&args[3]==='lab0'?'lab1':args[3]
 const profile=swap&&args[3]==='lab0'?'r2':args[4]
 return spawn('python3',['-B',join(dirname(fileURLToPath(import.meta.url)),'test_host_integration.py'),work,host,profile],{stdio:['pipe','pipe','inherit']})
})
const view=runInNewContext(['menu','common','view','sidebar'].map(name=>readFileSync(join(source,'ui',name+'.js'),'utf8')).join('\n')+'\n;({taskLink,parseTaskLink,projectKey,branchKey,caption})',{require:()=>({})})
const tree=start()
try{
 let rows=[]
 for(let i=0;i<100;i++){
   rows=(await tree.request({action:'tree'})).projects
   if(rows.length===8&&rows.every(r=>r.status==='ready'))break
   await sleep(25)
 }
 assert.equal(rows.length,8)
 assert.ok(rows.every(p=>p.status==='ready'&&p.primary))
 assert.equal(new Set(rows.map(view.branchKey)).size,8)
 assert.equal(new Set(rows.map(view.projectKey)).size,8)
 assert.equal(new Set(rows.slice(2).map(view.caption)).size,6)
 for(const p of rows){
   const {host,profile,workspaceId,projectId,generation}=p
   const ref=host==='local'?'local':'stable'+host.slice(-1)
   const ek=ref+'-entry-'+projectId.slice(-1)
   assert.deepEqual(p.bindings.map(b=>b.entryKey),[ek])
   if(host==='local')continue
   assert.deepEqual(p.sessions.map(s=>s.title),[ref+'-'+projectId])
   const link=view.taskLink(p,p.sessions[0])
   assert.equal(view.parseTaskLink(link,rows).p,p)
   const req={host,profile,workspaceId,projectId,generation,action:'history',request:{action:'list',limit:50,refresh:true}}
   await assert.rejects(()=>tree.request({...req,workspaceId:'other'}))
   await assert.rejects(()=>tree.request({...req,profile:profile==='r1'?'r2':'r1'}))
   await assert.rejects(()=>tree.request({...req,host:host==='lab1'?'lab2':'lab1'}))
   await assert.rejects(()=>tree.request({...req,generation:rows.find(q=>q.host!==host&&q.host!=='local').generation}))
   const hit=await tree.request({...req,request:{action:'status',entryKeys:[ek,'wrong']}})
   assert.equal(hit.results[0].status,'ready')
   assert.equal(hit.results[1].status,'unbound')
   const page=await tree.request(req)
   assert.equal(page.entries[0].title,ref+'-'+projectId)
   assert.equal(page.entries[0].refreshed,true)
 }
 const a=rows.find(r=>r.host==='lab0'),b=rows.find(r=>r.host==='lab1'&&r.projectId===a.projectId)
 const link=view.taskLink(a,a.sessions[0])
 const replaced={...b,host:a.host,profile:a.profile}
 const renamed={...a,host:'lab-rename',profile:'r3'}
 assert.equal(view.parseTaskLink(link,[replaced]),undefined)
 assert.equal(view.parseTaskLink(link,[renamed]).s.title,a.sessions[0].title)

}finally{tree.close()}


const swapped=start(true)
try{
 let rows
 for(let i=0;i<100;i++){
  rows=(await swapped.request({action:'tree'})).projects
  if(rows.every(r=>r.status!=='connecting'))break
  await sleep(25)
 }
 assert.equal(rows.filter(p=>p.host==='lab0'&&p.status==='conflict').length,2)
 assert.equal(rows.filter(p=>p.host!=='lab0'&&p.status==='ready').length,6)
} finally {swapped.close()}
