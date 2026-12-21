import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,renameSync,rmSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {randomUUID} from 'node:crypto'
import {legacyPanel,renderApp} from './git-panel-fixture.mjs'
const src=join(process.env.DSH_GUARD_SOURCE,'history-mac/src')
const {createReview}=await import(join(src,'review.mjs'))
const {createCatalogRoute}=await import(join(src,'access.mjs'))
const {submissionService}=await import(join(src,'submissions.mjs'))
const code=readFileSync(join(src,'client.js'),'utf8')
const sender=code.slice(code.indexOf('async function submitWithId('),code.indexOf('function SubmissionNotice('))
const git=(cwd,...args)=>execFileSync('/usr/bin/git',args,{cwd,encoding:'utf8',env:{
  PATH:'/bin:/usr/bin',TMPDIR:process.env.TMPDIR,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',
}}).trim()
function fixture(t){
 const dir=mkdtempSync(join(process.env.TMPDIR,'review-'))
 const root=join(dir,'repo'),directory=join(dir,'store')
 mkdirSync(directory,{mode:0o700})
 git(dir,'init','-q','-b','main',root)
 git(root,'config','user.name','Isolated test')
 git(root,'config','user.email','test@example.invalid')
 writeFileSync(join(root,'data.txt'),'first\noriginal\nlast\n')
 git(root,'add','data.txt');git(root,'commit','-qm','baseline')
 const id='session-'+randomUUID(),other='session-'+randomUUID()
 const project={projectId:'p',hostId:'test',workspaceId:'w',roots:[root]}
 const ws={id:'w',path:root,sessionIds:[id,other]},transactions=[],sent=[]
 const flags={mode:'workspace-write',cwd:root,untrusted:false,fail:false,remote:false,history:false,events:[],busy:false}
 const agents=new Map([id,other].map(sid=>[sid,{session:{id:sid,header:{cwd:root}},status:'idle',inbox:{nextTurn:[],nextStep:[]},
   runMaintenance(action){return action(new AbortController().signal)},send(){transactions.push(sid)}}]))
 const services={
   agents,workingDirectory:{
     get:session=>session.id===id?flags.cwd:root,host:()=>flags.remote?'remote':null,
     async set(agent,cwd){assert.equal(agent.session.id,id);if(flags.fail)throw Error('simulated set failure');flags.cwd=cwd;return cwd},
   },
   sandboxPolicy:{resolve:()=>({mode:flags.mode})},
   codingNsSidechat:{inspect:()=>flags.history?{historyBinding:true}:{}}
 }
 let hooks,review,submit,route
 const ctx={get:key=>services[key],on:(event,fn)=>hooks.set(event,fn),
   waterfall:async()=>flags.busy?['active']:[],
   sessionPersistence:{async open(session,access){
     assert.equal(access,'read')
     return {header:{id:session,cwd:root},async read(n,k){return {events:flags.events.slice(n,n+k)}},async close(){}}
   }},workspaceRegistry:{archivedSessionIds:[]}}
 const shared={getWorkspace:key=>key==='w'?ws:null,isLocal:()=>!flags.untrusted,projects:[project],importer:{protectsSession:()=>flags.history,sideScope:()=>null}}
 const startup=()=>{
   hooks=new Map()
   review=createReview({...shared,directory,ctx,submissions:()=>submit})
   submit=submissionService({...shared,file:join(dir,'submits.sqlite'),persistence:ctx.sessionPersistence,
     verifyReview:body=>review.verify(body),acknowledge:(sid,key)=>review.acknowledged(sid,key),
     prompt:async event=>{sent.push(event);return {accepted:true}}})
   route=createCatalogRoute({...shared,review,submissions:submit})
   for(const agent of agents.values())hooks.get('agent/created')?.({agent})
 }
 const shutdown=async()=>{await review.close();submit.close()}
 startup()
 t.after(async()=>{await shutdown();rmSync(dir,{recursive:true,force:true})})
 const http=async(action,body,signal)=>{
   const response=await route(new Request('http://127.0.0.1/api/dsh-history-catalog',{method:'POST',headers:{'content-type':'application/json'},
     body:JSON.stringify({action,...body}),signal}))
   const data=await response.json()
   if(!response.ok)throw Object.assign(Error(data.message||'Request refused'),{code:data.code||data.error})
   return data
 }
 const api=(op,payload={},signal)=>http('hub-git',{sessionId:id,op,...payload},signal)
 const ui=()=>renderApp(t,api,id,runInNewContext(sender+';submitWithId',{request:http}))
 return {root,id,other,flags,ws,ctx,api,ui,http,transactions,agent:agents.get(id),sent,get hooks(){return hooks},
   async restart(){await shutdown();startup()},get review(){return review},get submit(){return submit},
   async create(branch='codex/live'){const {version,head}=await api('status');return api('create',{branch,baseCommit:head,version})}}
}
const codeIs=value=>err=>err.code==='git-'+value

test('binding a task worktree, validates stable ownership across restart and refuses a replaced directory',async t=>{
 const f=fixture(t)
 if(legacyPanel){
   const ui=f.ui()
   await ui.settle()
   await ui.click('工作树')
   ui.change('input','新分支名称','codex/ui')
   await ui.click('检查创建信息')
   await ui.click('确认创建工作树')
   assert.equal(ui.error(),'')
 }else await f.create('codex/ui')
 const {cwd}=f.flags
 assert.notEqual(cwd,f.root)
 assert.equal(git(cwd,'branch','--show-current'),'codex/ui')
 assert.equal(await f.review.executionRoot(f.id,f.root),cwd)
 assert.equal(await f.review.executionRoot(f.other,f.root),f.root)
 await f.restart()
 assert.equal((await f.api('status')).cwd,cwd)
 renameSync(cwd,cwd+'-moved');mkdirSync(cwd)
 await assert.rejects(f.review.executionRoot(f.id,f.root),codeIs('binding'))
 await assert.rejects(f.api('status'),codeIs('binding'))
})
test('set failure holds wakeups across restart and only resume binds the same checkout',async t=>{
 const f=fixture(t)
 f.flags.fail=true
 if(legacyPanel){
   const app=f.ui()
   await app.settle()
   await app.click('工作树')
   app.change('input','新分支名称','codex/fail')
   await app.click('检查创建信息')
   await app.click('确认创建工作树')
   assert.equal(app.requests.filter(x=>x.op==='create').length,1)
   app.get('button','继续绑定')
 }else await assert.rejects(f.create('codex/fail'))
 assert.equal((await f.api('status')).pendingBinding,'resume')
 await assert.rejects(f.review.executionRoot(f.id,f.root),codeIs('binding'))
 assert.throws(()=>f.agent.send({},null,true))
 await f.restart()
 assert.throws(()=>f.agent.send({},null,true))
 const st=await f.api('status')
 assert.equal(st.pendingBinding,'resume')
 await assert.rejects(f.api('abort-attach',{version:st.version}),codeIs('binding'))
 f.flags.fail=false
 if(legacyPanel){
   const again=f.ui()
   await again.settle()
   await again.click('继续绑定')
   assert.equal(again.error(),'')
 }else await f.api('resume-attach',{version:st.version})
 assert.equal(f.flags.cwd,st.cwd)
 assert.equal((await f.api('status')).pendingBinding,null)
 f.agent.send({},null,true)
 assert.equal(f.transactions.length,1)
})
test('failed creation cannot quietly fall back to original directory',async t=>{
 const f=fixture(t)
 if(legacyPanel){
   const app=f.ui()
   await app.settle()
   await app.click('工作树')
   app.change('input','新分支名称','codex/bad..branch')
   await app.click('检查创建信息')
   await app.click('确认创建工作树')
   app.get('button','放弃创建，使用原目录')
 }else await assert.rejects(f.create('codex/bad..branch'))
 await f.restart()
 const st=await f.api('status')
 assert.equal(st.pendingBinding,'failed')
 assert.throws(()=>f.agent.send({},null,true))
 await assert.rejects(f.api('resume-attach',{version:st.version}),codeIs('binding'))
 if(legacyPanel){
   const again=f.ui()
   await again.settle()
   await again.click('放弃创建，使用原目录')
   assert.throws(()=>f.agent.send({},null,true))
   await again.click('确认放弃工作树')
   assert.equal(again.error(),'')
 }else await f.api('abort-attach',{version:st.version})
 assert.equal(f.flags.cwd,f.root)
 assert.equal(f.review.hasWorktree(f.id),false)
})
test('workspace membership, read-only, existing history, wrong cwd, activity and disconnected host fail closed',async t=>{
 const f=fixture(t)
 f.flags.mode='none'
 for(const op of ['status','preferences','comment','diff','worktrees','create','feedback'])
   await assert.rejects(f.api(op),codeIs('permission'))
 f.flags.mode='read-only'
 const st=await f.api('status')
 await assert.rejects(f.api('stage',{version:st.version,path:'data.txt'}),codeIs('permission'))
 f.flags.mode='workspace-write'
 await assert.rejects(f.api('push-preview'),codeIs('permission'))
 f.flags.history=true
 assert.equal((await f.api('preferences')).canAttach,false)
 await assert.rejects(f.create(),codeIs('binding'))
 f.flags.history=false;f.flags.events=[{type:'user/message'}]
 assert.equal((await f.api('preferences')).canAttach,false)
 f.flags.events=[];f.flags.busy=true
 await assert.rejects(f.create(),codeIs('busy'))
 f.flags.busy=false;f.flags.cwd=f.root+'/unexpected'
 await assert.rejects(f.api('status'),codeIs('scope'))
 f.flags.cwd=f.root;f.flags.remote=true
 await assert.rejects(f.api('status'),codeIs('scope'))
 f.flags.remote=false;f.ctx.workspaceRegistry.archivedSessionIds=[f.id]
 await assert.rejects(f.api('status'),codeIs('scope'))
 f.ctx.workspaceRegistry.archivedSessionIds=[]
 await assert.rejects(f.api('status',{sessionId:randomUUID()}),codeIs('scope'))
 f.flags.untrusted=true
 await assert.rejects(f.api('status'))
})
test('private Host feedback and durable submission survive restart',async t=>{
 const f=fixture(t)
 writeFileSync(join(f.root,'data.txt'),'first\nnew\nlast\n')
 const ui=legacyPanel?f.ui():null
 if(ui){
   await ui.settle()
   await ui.click(n=>n.props.title==='data.txt')
   await ui.click('评论此块')
   ui.change('textarea','审查意见','Inspect the selected block.')
   await ui.click('保存评论')
 }else{
   const data=await f.api('diff',{view:'worktree',path:'data.txt'})
   const hunk=data.hunks[0]
   await f.api('comment',{view:'worktree',version:data.version,path:'data.txt',hunk:hunk.id,
     lineIndex:0,endIndex:hunk.lines.length-1,text:'Inspect the selected block.'})
 }
 const {items:[row]}=await f.api('comments')
 assert.equal(row.status,'open')
 assert.match(row.context,/new/)
 const first=await f.api('feedback',{ids:[row.id]})
 assert.equal((await f.api('feedback',{ids:[row.id]})).submissionId,first.submissionId)
 assert.equal(await f.review.verify({sessionId:f.id,submissionId:first.submissionId.slice(7),text:'tampered'}),false)
 assert.deepEqual((await f.api('comments',{sessionId:f.other})).items,[])
 await f.restart()
 if(ui){
   await ui.click('审查')
   await ui.click('全选待处理')
   await ui.click('发送 1 条')
   assert.equal(f.sent.length,0)
   await ui.click('确认发送审查意见')
   assert.equal(ui.error(),'')
 }else{
   assert.equal(f.sent.length,0)
   const result=await f.http('hub-submit',{op:'review',sessionId:f.id,submissionId:first.submissionId.slice(7),text:first.text})
   assert.equal(result.state,'accepted')
 }
 assert.equal(f.sent.length,1)
 assert.equal(f.sent[0].requestId,first.submissionId.slice(7))
 assert.equal(f.sent[0].content[0].text,first.text)
 assert.equal((await f.api('comments')).items[0].status,'sent')
 await f.api('resolve',{commentId:row.id})
 assert.equal((await f.api('comments')).items[0].status,'resolved')
})
test('stale hunk and stale feedback cannot be applied after an external edit',async t=>{
 const f=fixture(t)
 writeFileSync(join(f.root,'data.txt'),'before\n')
 const data=await f.api('diff',{view:'worktree',path:'data.txt'})
 const payload={version:data.version,view:'worktree',path:'data.txt',hunk:data.hunks[0].id,lineIndex:0,endIndex:1,text:'review'}
 const {id}=await f.api('comment',payload)
 const claim=await f.api('feedback',{ids:[id]})
 writeFileSync(join(f.root,'data.txt'),'changed again\n')
 assert.equal((await f.api('comments')).items[0].status,'stale')
 await assert.rejects(f.api('comment',payload),codeIs('stale'))
 await assert.rejects(f.api('feedback',{ids:[id]}),codeIs('stale'))
 await assert.rejects(f.review.verify({sessionId:f.id,submissionId:claim.submissionId.slice(7),text:claim.text}))
 assert.equal(f.sent.length,0)
})
test('Host integrates clean task commits, archives owned checkout, and allows explicit recovery',async t=>{
 const f=fixture(t)
 f.flags.mode='danger-full-access'
 await f.create()
 const cwd=f.flags.cwd
 writeFileSync(join(cwd,'data.txt'),'updated by task\n')
 git(cwd,'add','data.txt');git(cwd,'commit','-qm','change file')
 const ui=legacyPanel?f.ui():null
 if(ui){
   await ui.settle()
   await ui.click('工作树')
   await ui.click('快进接回')
 }
 assert.notEqual(git(f.root,'rev-parse','HEAD'),git(cwd,'rev-parse','HEAD'))
 if(ui){
   await ui.click('确认快进接回')
   assert.equal(ui.error(),'')
 }else{
   const state=await f.api('status')
   await f.api('integrate',{mode:'ff',version:state.version,mainVersion:state.main.version,targetBranch:state.main.branch})
 }
 assert.equal(git(f.root,'rev-parse','HEAD'),git(cwd,'rev-parse','HEAD'))
 if(ui){
   await ui.click('归档工作树')
   await ui.click('确认归档工作树')
   assert.equal(ui.error(),'')
 }else await f.api('archive',{version:(await f.api('status')).version})
 assert.equal((await f.api('status')).archived,true)
 await assert.rejects(f.review.executionRoot(f.id,f.root))
 if(ui){
   await ui.click('恢复工作树')
   await ui.click('确认恢复工作树')
   assert.equal(ui.error(),'')
 }else{
   const state=await f.api('status')
   await f.api('recover',{version:state.version,id:state.bindingId})
 }
 assert.equal((await f.api('status')).archived,false)
 assert.equal(await f.review.executionRoot(f.id,f.root),cwd)
})
test('restoration survives a failed persistent working-directory update',async t=>{
 const f=fixture(t)
 await f.create()
 const before=await f.api('status')
 await f.api('archive',{version:before.version})
 f.flags.cwd=f.root
 await f.restart()
 const parked=await f.api('status')
 f.flags.fail=true
 await assert.rejects(f.api('recover',{version:parked.version,id:before.bindingId}))
 const st=await f.api('status')
 assert.equal(st.pendingBinding,'resume')
 await assert.rejects(f.review.executionRoot(f.id,f.root))
 f.flags.fail=false
 await f.api('resume-attach',{version:st.version})
 assert.equal(f.flags.cwd,before.cwd)
})

if(!legacyPanel)test('ordinary turns never open Git snapshots, while persisted binding guards still load',async t=>{
 const f=fixture(t)
 for(const restart of [false,true]){
   if(restart)await f.restart()
   assert.equal(f.hooks.has('session/event'),false)
   assert.equal(f.hooks.has('agent/pre-step'),false)
   assert.equal(f.hooks.has('agent/created'),true)
   assert.equal(f.review.hasWorktree(f.id),false)
   assert.equal(await f.review.executionRoot(f.id,f.root),f.root)
 }
})
