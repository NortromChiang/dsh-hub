import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL as url } from 'node:url'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'

const root=resolve(process.env.DSH_GUARD_SOURCE)
const load=f=>import(url(join(root,f)))
const text=f=>readFileSync(join(root,f),'utf8')
const { routes }=await load('tree/src/host.mjs')
const { sideInput,withCliImages }=await load('history-mac/src/side-input.mjs')
const { planFold,planService }=await load('history-mac/src/plan-review.mjs')
const { candidateVersion,checkHistory }=await load('history-mac/src/compatibility.mjs')
const sample={mediaType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg=='}
function request(body){
 return new Request('http://127.0.0.1/',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
}
test('local external URL is one argument to Chrome and rejects unsafe targets',async()=>{
 const calls=[]
 const run=(...args)=>{calls.push(args);const child=new EventEmitter();queueMicrotask(()=>child.emit('exit',0));return child}
 const route=routes({},()=>true,run,null,{})
 const href='https://review.example/c/demo/+/12345?x=1&y=2#t'
 assert.equal((await route(request({action:'external',url:href}))).status,200)
 assert.deepEqual(calls[0].slice(0,2),['/usr/bin/open',['-a','Google Chrome',href]])
 assert.equal(calls[0][2].shell,false)
 const authURL=new URL('https://example.invalid/')
 authURL.username='test'
 authURL.password='fixture'
 for(const bad of [authURL.href,'file:///etc/passwd','javascript:void(0)','--args','data:text/html,hi','https://a\nb','https://a\\b','//example.org'])
  assert.equal((await route(request({action:'external',url:bad}))).status,400)
 assert.equal((await routes({},()=>false,run,null,{})(request({action:'external',url:href}))).status,403)
 assert.equal(calls.length,1)
})
function tree(Notification){
 const scope={Notification,require:()=>({}),URL,console,setTimeout:()=>{},clearTimeout:()=>{},document:{},window:{},h:()=>{}}
 return runInNewContext(['menu','common','view','sidebar'].map(name=>text('tree/ui/'+name+'.js')).join('\n')+
  '\n;({trackTasks,blueTasks,banners,attention,markRead,webAddress,listenLinks,document})',scope)
}
test('remote and local marks deduplicate completion and retain pending input until answered',()=>{
 for(const host of ['local','remote-4']){
  const t=tree(),s={sessionId:'abc'},p={path:'/project',status:'ready',profile:'r4',host,primary:true,sessions:[s]}
  const step=change=>{Object.assign(s,change);t.trackTasks({},[p])}
  step({pulse:{kind:'done',seq:1}})
  assert.equal(t.banners.get().length,0)
  step({running:true,pulse:null})
  step({running:false,pulse:{kind:'plan',seq:4}})
  const first=t.banners.get()[0]
  assert.equal(first.kind,'plan')
  step({});assert.equal(t.banners.get()[0],first)
  t.markRead(p,s);step({});assert.equal(t.attention(p,s),undefined)
  step({running:true,pulse:null});step({running:false});assert.equal(t.banners.get().length,0)
  step({running:true,reply:true,pulse:{kind:'question',seq:7}})
  assert.equal(t.attention(p,s),'question')
  t.markRead(p,s);assert.equal(t.attention(p,s),'question')
  step({reply:false,pulse:null});assert.equal(t.attention(p,s),undefined)
  step({pending:1,pulse:{kind:'approval',seq:8}});assert.equal(t.attention(p,s),'approval')
  step({pending:0,running:false,pulse:{kind:'done',seq:9}})
  assert.equal(t.attention(p,s),'done')
  assert.equal(t.attention({...p,profile:'r2'},s),undefined)
 }
})
test('only trusted in-chat left clicks enter the Chrome bridge',()=>{
 const t=tree(),sent=[]
 let listener
 t.document.addEventListener=(name,fn)=>listener=fn
 t.listenLinks(href=>sent.push(href))
 for(const [isTrusted,button,href] of [[false,0,'https://a'],[true,1,'https://a'],[true,0,'file:///x'],[true,0,'https://a/c/12345']]){
  listener({isTrusted,button,composedPath:()=>[{matches:()=>true,closest:()=>true,getAttribute:()=>href}],preventDefault(){},stopImmediatePropagation(){}})
 }
 assert.deepEqual(sent,['https://a/c/12345'])
})
test('side image payload is private, short-lived and rejects paths or overrides',async()=>{
 const {images,permission}=sideInput({images:[sample]},'codex')
 assert.equal(permission,'conversation')
 for(const adapter of ['antigravity','codex'])assert.equal(sideInput({permission:'project-read'},adapter,'linux').permission,'project-read')
 assert.throws(()=>sideInput({permission:'project-read'},'codex','darwin'))
 assert.throws(()=>sideInput({permission:'project-read'},'deepseek','linux'))
 for(const invalid of [{permission:'write'},{images:Array(5).fill(sample)},{images:[{...sample,path:'/x'}]},{images:[{...sample,mediaType:'image/jpeg'}]},{images:[{...sample,data:'a'.repeat(11200001)}]}])
  assert.throws(()=>sideInput(invalid,'codex'))
 let path
 await assert.rejects(withCliImages(images,async([file])=>{
  path=file.path
  assert.equal((await stat(path)).mode&0o777,0o600)
  assert.equal((await readFile(path)).toString('base64'),sample.data)
  throw Error('cancelled')
 }),/cancelled/)
 await assert.rejects(access(path),{code:'ENOENT'})
})
const events=[
 ['plan/mode',{active:true}],['turn/start',{turn:2}],
 ['assistant/message',{turn:2,message:{content:[{type:'reasoning',text:'private'},{type:'text',text:'<proposed_plan>\n# Plan\n</proposed_plan>'}]}}],
 ['turn/end',{turn:2,reason:{kind:'completed'}}]
].map(([type,data],seq)=>({type,data,seq}))
test('only the latest completed turn in active Plan mode may execute',()=>{
 for(const reason of ['cancelled','failed','aborted']){
  const state=planFold()
  events.slice(0,3).forEach(state.push)
  state.push({type:'turn/end',data:{turn:2,reason:{kind:reason}}})
  assert.equal(state.result(),null)
 }
 const state=planFold();events.forEach(state.push)
 assert.equal(state.result().markdown,'# Plan')
 assert.equal(state.result().actionable,true)
 state.push({type:'command/run',data:{commandId:'a',name:'plan',args:' off'}})
 state.push({type:'command/done',data:{commandId:'a',kind:'success'}})
 assert.equal(state.result().actionable,false)
 state.push({type:'plan/mode',data:{active:true}})
 state.push({type:'turn/start',data:{turn:3}})
 assert.equal(state.result().actionable,false)
})
test('plan saved atomically, content verified, other workspace denied, events scoped',async()=>{
 const path=await mkdtemp(join(tmpdir(),'plan-guard-'))
 try{
  let listener
  const ctx={get:()=>null,on:(name,fn)=>listener=fn,sessionPersistence:{open:async()=>({header:{id:'s',cwd:path},read:async()=>({events}),close:async()=>{}})}}
  const review=planService(ctx,{importStatePath:join(path,'catalog.sqlite'),projects:[{workspaceId:'w',roots:[path]}]},()=>({id:'w',path,sessionIds:['s']}),()=>true)
  await assert.rejects(review({sessionId:'elsewhere'}))
  const {plan}=await review({sessionId:'s'})
  if (Object.hasOwn(plan,'verified')) {
    assert.equal(plan.verified,false)
    assert.equal(plan.actionable,false)
    await assert.rejects(review({sessionId:'s',op:'claim',hash:plan.hash,mode:'execute',submissionId:crypto.randomUUID()}))
  }
  assert.equal((await stat(plan.path)).mode&0o777,0o600)
  assert.equal(await readFile(plan.path,'utf8'),'# Plan\n')
  assert.equal((await review({sessionId:'s',refresh:true})).plan.path,plan.path)
  listener({id:'s'},events[3]);listener({id:'other'},events[3])
  assert.deepEqual((await review({action:'hub-pulses'})).events,{s:{kind:'done',seq:3}})
 }finally{await rm(path,{recursive:true,force:true})}
})
for(const role of ['mac','web'])test(role+' inline slash, side defaults, plan controls and image path',()=>{
 let factory
 const src=text('history-'+role+'/src/client.js')
 runInNewContext(src.replace('return { apply, inject:', 'return {modelChoices,sideDefault,adjacentToken, apply, inject:'),{window:{__ModuleLoader__:{load:m=>factory=m.factory}}})
 const ui=factory(()=>({}))
 assert.equal(ui.adjacentToken('中文/pla',6).start,2)
 for(const s of ['正文，/goal','正文。/pla','🌟/goal','(/plan','../pla','！/plan','𠮷/pla'])
  assert.equal(ui.adjacentToken(s,s.length),null,'native trigger already owns '+s)
 for(const s of ['abc/plan','变更/goal','标记_/pla','5/goal'])
  assert.equal(ui.adjacentToken(s,s.length).start,s.indexOf('/'))
 for(const s of ['https://host/a','/fixture/me/data','C:\\work/plan','文字 /goal'])assert.equal(ui.adjacentToken(s,s.length),null)
 const targets=[{adapterId:'antigravity',models:[{id:'gemini-4-hydrogen',efforts:['medium']}]},{adapterId:'codex',models:[{id:'gpt-6.1-terra',efforts:['low']}]}]
 const state={owner:'codex',model:'gpt-6.1-terra',effortId:'low',targets}
 const result=ui.sideDefault(state,ui.modelChoices(targets))
 assert.equal(result.selected.adapterId,'codex');assert.equal(result.effort,'low')
 assert.equal(ui.sideDefault({...state,owner:'missing'},ui.modelChoices(targets)).selected,undefined)
 for(const contract of ["'remote','remote.commands'","'conversation.chat.turnTail'","'sidebarRight'","'beforeinput'","'data-btw-image'","'project-read'",...(src.includes("op:'claim'")?["op:'claim',sessionId,hash:plan.hash","op:'check',sessionId,submissionId:claim.submissionId","submitWithId(shell,claim.text,sessionId,claim.submissionId"]:['latest.hash!==plan.hash']),'state.draftRev!==span.draftRev'])assert.ok(src.includes(contract),contract)
})
test('unknown CLI version cannot bypass owner, listing and readable history checks',async()=>{
 assert.equal(candidateVersion('linux','codex-cli 0.179.1'),'0.179.1')
 for(const value of ['codex-cli 0.177.2','codex-cli 0.180.1 junk','anything'])assert.equal(candidateVersion('linux',value),undefined)
 const identity=async()=>({vendor:'codex',accountScope:'a',storeId:'b'})
 const source={identity,listPage:async()=>({records:[]})}
 await assert.rejects(checkHistory(source,{requireRecord:true}))
 source.listPage=async()=>({records:[{accountScope:'a',cwd:'/project'}]})
 source.readPage=async()=>({items:[{id:'turn'}]})
 source.verifyContinuation=async()=>({mode:'continue'})
 await assert.rejects(checkHistory(source),/scope contract/)
})

test('macOS gets distinct notifications per event, and clears only the matching task',()=>{
 const sent=[]
 class Note{
   static permission='granted'
   constructor(title,{tag}){this.title=title;this.tag=tag;sent.push(this)}
   close(){this.closed=true;this.onclose?.()}
 }
 const t=tree(Note),s={sessionId:'active'},other={sessionId:'other'}
 const p={path:'/test',status:'ready',profile:'desktop',host:'local',primary:true,sessions:[s,other]}
 const step=(target,kind,seq)=>{
   Object.assign(target,{running:kind==='question',reply:kind==='question',pulse:kind?{kind,seq}:null})
   t.trackTasks({},[p])
   t.trackTasks({},[p])
 }
 step(s,null,0)
 step(s,'plan',4);step(other,'done',4);step(s,'plan',9);step(s,'done',12)
 step(s,'question',16);step(s,'done',18)
 assert.equal(sent.length,6)
 assert.equal(new Set(sent.map(n=>n.tag)).size,6)
 assert.deepEqual(sent.map(n=>n.title),['计划待确认','任务已完成','计划待确认','任务已完成','待回复','任务已完成'])
 assert.equal(sent[0].closed,true)
 sent[0].onclose?.()
 t.markRead(p,s)
 assert.equal(sent.at(-1).closed,true)
 assert.equal(sent[1].closed,undefined)
 assert.equal(t.attention(p,other),'done')
})

test('native unread and the Hub event may arrive in either order without an early or lost banner',()=>{
 for(const early of ['unread','pulse']){
  const messages=[]
  class Note{
   static permission='granted'
   constructor(title){messages.push(title)}
   close(){}
  }
  const t=tree(Note),s={sessionId:'revision'},p={host:'local',profile:'desktop',workspaceId:'QA',
    title:'QA',path:'/qa',status:'ready',localPulses:{},sessions:[s]}
  const update=next=>{Object.assign(s,next);t.trackTasks({},[p])}
  const plan={kind:'plan',seq:123}
  update({running:false})
  update({running:true})
  update(early==='unread'?{running:false,unread:true}:{pulse:plan})
  assert.deepEqual(messages,[])
  update({running:false,unread:true,pulse:plan})
  update({})
  update({running:true,unread:false})
  update({running:false,unread:true,pulse:plan})
  update({pulse:{kind:'done',seq:158}})
  assert.deepEqual(messages,['计划待确认','任务已完成'])
 }
})

test('clarifications, examples, incomplete plans and plain follow-ups never replace an explicit proposal',()=>{
 const run=(...texts)=>{
   const state=planFold()
   events.slice(0,2).forEach(state.push)
   for(const text of texts)state.push({type:'assistant/message',data:{turn:2,message:{content:[{type:'text',text}]}}})
   state.push(events.at(-1))
   return state
 }
 const good='<proposed_plan>\n# Verified plan\n</proposed_plan>'
 for(const text of ['要保留旧接口吗？请先确认，我还没有形成计划。','工作中断。','<proposed_plan>partial','```xml\n'+good+'\n```',good+'\n<proposed_plan>unfinished']){
   assert.ok(!run(text).result()?.actionable,text)
 }
 const state=run(good,'等你确认是否继续。')
 assert.equal(state.result().markdown,'# Verified plan')
 state.push({type:'plan/mode',data:{active:false}})
 state.push({type:'plan/mode',data:{active:true}})
 assert.ok(!state.result()?.actionable)
})
test('a transient gap cannot resurrect a consumed pulse, and failures are distinct from cancellations',()=>{
 const t=tree(),s={sessionId:'q'},p={path:'/project',status:'ready',profile:'r4',host:'remote-4',primary:true,sessions:[s]}
 const step=(running,pulse)=>{Object.assign(s,{running,pulse});t.trackTasks({},[p])}
 step(true);step(false,{kind:'done',seq:37})
 t.markRead(p,s)
 step(false);step(false,{kind:'done',seq:37})
 assert.equal(t.banners.get().length,0)
 step(true);step(false,{kind:'failed',seq:40})
 assert.equal(t.attention(p,s),'failed')
 t.markRead(p,s)
 step(false,{kind:'done',seq:37})
 assert.equal(t.banners.get().length,0)
 s.recovery='unknown';step(false)
 assert.equal(t.attention(p,s),'unknown')
 delete s.recovery;step(false)
 assert.equal(t.attention(p,s),undefined)
})
