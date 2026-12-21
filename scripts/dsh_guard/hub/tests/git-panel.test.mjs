import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
const src=join(process.env.DSH_GUARD_SOURCE,'history-mac/src')
const {createGitService}=await import(join(src,'git-service.mjs'))
const git=(cwd,...args)=>execFileSync('/usr/bin/git',args,{cwd,encoding:'utf8',env:{
  PATH:'/bin:/usr/bin',TMPDIR:process.env.TMPDIR,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',
}}).trim()
import {legacyPanel,renderApp} from './git-panel-fixture.mjs'
if(legacyPanel){
test('real Git service with isolated repository and panel, stage a hunk, stale edit denied, review commit, preview push and bind',async t=>{
 const dir=mkdtempSync(join(process.env.TMPDIR,'panel-'))
 const root=join(dir,'repo'),remote=join(dir,'sandbox.git')
 git(dir,'init','-q','--bare',remote);git(dir,'init','-q','-b','main',root)
 git(root,'config','user.name','Isolated UI');git(root,'config','user.email','nobody@example.invalid')
 git(root,'remote','add','origin',remote)
 const file=join(root,'data.txt'),before=Array.from({length:32},(_,i)=>'row '+i).join('\n')+'\n'
 writeFileSync(file,before)
 git(root,'add','data.txt');git(root,'commit','-qm','base')
 const scope={sessionId:'task-a',projectId:'project',workspaceId:'workspace',root}
 const service=createGitService({directory:join(dir,'store'),localRemotes:[remote]})
 t.after(()=>{service.close();rmSync(dir,{recursive:true,force:true})})
 await service.capture(scope,{phase:'before',turn:1})
 const changed=before.replace('row 3\n','edit 1\n').replace('row 24\n','edit 2\n')
 writeFileSync(file,changed)
 await service.capture(scope,{phase:'after',turn:1})
 const app=renderApp(t,async(op,params)=>{
   if(op==='preferences')return {key:'example-project-key',canAttach:true}
   const value=await service.run(scope,{op,...params})
   return op==='status'?{...value,canAttach:!value.managed}:value
 })
 await app.settle()
 const expand=()=>app.click(n=>n.props.title==='data.txt')
 await expand()
 await app.click('暂存此块')
 assert.match(git(root,'diff','--cached'),/edit 1/)
 assert.doesNotMatch(git(root,'diff','--cached'),/edit 2/)
 await app.click('工作区')
 await expand()
 assert.equal(app.nodes().filter(n=>n.props.className==='hg-line'&&n.props['data-kind']==='add').length,2)
 assert.ok(!app.nodes().some(n=>n.tag==='button'&&['暂存此块','回退整个文件'].includes(n.children[0])))
 await app.click('未暂存')
 await expand()
 await app.click('回退整个文件')
 writeFileSync(file,changed+'user edit\n')
 await app.click('确认回退整个文件')
 assert.match(app.error(),/变化/)
 assert.ok(readFileSync(file,'utf8').endsWith('user edit\n'))
 await app.click('刷新')
 await app.click('本轮')
 await expand()
 assert.equal(app.nodes().filter(n=>n.props.className==='hg-line'&&n.props['data-kind']==='add').length,2)
 await app.click('已暂存')
 app.change('textarea','提交说明','first hunk')
 await app.click('预览提交')
 assert.equal(git(root,'log','-1','--format=%s'),'base')
 await app.click('确认创建提交')
 assert.equal(git(root,'log','-1','--format=%s'),'first hunk')
 app.change('select','目标远端','origin');app.change('input','目标分支','main')
 await app.click('预览推送范围')
 assert.equal(git(remote,'branch'),'')
 await app.click('确认推送')
 assert.equal(git(remote,'rev-parse','main'),git(root,'rev-parse','HEAD'))
 await app.click('工作树')
 app.change('input',n=>n.props.type==='checkbox',true)
 assert.equal(app.storage.size,1)
 app.change('input','新分支名称','codex/new-task')
 await app.click('检查创建信息')
 await app.click('确认创建工作树')
 const st=await service.run(scope,{op:'status'})
 assert.equal(st.branch,'codex/new-task')
 assert.notEqual(st.cwd,root)
 assert.ok(readFileSync(file,'utf8').endsWith('user edit\n'))
 assert.ok(!readFileSync(join(st.cwd,'data.txt'),'utf8').includes('user edit'))
})
test('comments bind exact file version, hunk and indices, feedback uses a stable submission id',async t=>{
 const comments=[]
 const app=renderApp(t,async(op,x)=>{
   if(op==='status')return {version:'v1',head:'current',branch:'main',files:[]}
   if(op==='diff')return {version:'v1',from:'f1',to:'f2',files:[{path:'x.js',status:'M',added:1,removed:1}],
     hunks:[{id:'hash',header:'@@ -1 +1 @@',lines:[{kind:'del',oldLine:1,text:'old'},{kind:'add',newLine:1,text:'new'}]}]}
   if(op==='comments')return {items:comments}
   if(op==='comment'){comments.push({...x,id:'c1',status:'open'});return {ok:true}}
   if(op==='feedback'){assert.deepEqual([...x.ids],['c1']);return {text:'review ready',submissionId:'review-demo'}}
   throw Error('unexpected '+op)
 })
 await app.settle()
 await app.click(n=>n.props.title==='x.js')
 await app.click('评论此块')
 app.change('textarea','审查意见','Check this edit')
 for(const action of ['已暂存','刷新','暂存此块','回退整个文件']){
   await app.click(action)
   assert.match(app.error(),/保存或取消/)
   assert.equal(app.get('textarea','审查意见').props.value,'Check this edit')
 }
 await app.click('保存评论')
 const row=comments[0]
 assert.deepEqual([row.path,row.view,row.hunk,row.version,row.lineIndex,row.endIndex],['x.js','worktree','hash','v1',0,1])
 await app.click('审查')
 await app.click('全选待处理')
 await app.click('发送 1 条')
 assert.equal(app.sends,0)
 await app.click('确认发送审查意见')
 assert.equal(app.sends,1)
})
}

// Post-panel releases. Exercise the installed client entry and registrations,
// including the native history side chat. No application or provider is started.
import {existsSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {setImmediate as tick} from 'node:timers/promises'
const text=n=>typeof n==='string'?n:n?.children?.map(text).join('')??''
function* descendants(n){
 if(!n||typeof n!=='object')return
 yield n
 for(const c of n.children)yield*descendants(c)
}
function desktop(t,role,reply){
 const file=join(process.env.DSH_GUARD_SOURCE,'history-'+role,'src')
 const code=readFileSync(join(file,'client.js'),'utf8')
 assert.equal(existsSync(join(file,'git-panel.js')),false)
 assert.doesNotMatch(code,/registerGit|dsh-hub-git|dsh-review-open|dsh-git-open|dsh\.worktree\.ask|dsh-context|ContextPanel|cross-context|cross-pin|hub-git|预览上下文|变更面板/)
 const calls=[],slots=[],tabs=[],commands=[],clean=[],effects=[]
 const win=new EventTarget()
 const doc=Object.assign(new EventTarget(),{createElement:()=>({remove(){}}),head:{append(){}}})
 const h=(tag,props,...children)=>({tag,props:props||{},children:children.flat(2)})
 let values=[],cursor=0,loader
 const react={createElement:h,Fragment:'fragment',
   useRef:initial=>values[cursor++]??={current:initial},
   useState(initial){
     const i=cursor++
     if(!(i in values))values[i]=initial
     return [values[i],value=>{values[i]=typeof value==='function'?value(values[i]):value}]
   },
   useEffect(run,deps){
     const i=cursor++,previous=values[i]
     if(previous&&deps?.length===previous.deps.length&&deps.every((d,j)=>Object.is(d,previous.deps[j])))return
     effects.push(()=>{previous?.close?.();values[i]={deps,close:run()}})
   }}
 win.__ModuleLoader__={load:module=>{loader=module}}
 // The retired auto-open preference must neither trigger an RPC nor be rewritten.
 win.localStorage={getItem:k=>k==='dsh.worktree.ask.v1'?'["old"]':null}
 const fetch=async(url,options)=>{
   assert.equal(url,'/api/dsh-history-catalog')
   const body=JSON.parse(options.body)
   calls.push(body)
   const result=reply(body)
   return {ok:true,json:async()=>result}
 }
 runInNewContext(code,{window:win,document:doc,localStorage:win.localStorage,CustomEvent,fetch,
   crypto,AbortController,AbortSignal,setTimeout,clearTimeout})
 const ctx={
   slots:{inject:(name,fn)=>fn(),register:(spec,component)=>{slots.push({spec,component})}},
   inject:(names,fn)=>fn(ctx),
   effect:run=>clean.push(run()),
   sidebarRightTabs:{register:tab=>{tabs.push(tab)}},
   inputTriggers:{registerSource:trigger=>{commands.push(trigger)}}
 }
 loader.factory(name=>name==='react'?react:{}).apply(ctx)
 t.after(()=>{for(const v of values)v?.close?.();for(const fn of clean)fn?.()})
 const slot=slots.filter(s=>s.spec.name==='conversation.input.left')
 assert.deepEqual(slot.map(s=>s.spec.id),['dsh-task-status'])
 const {spec,component}=slot[0]
 assert.equal(component(spec.inject(null)),null)
 const input=component(spec.inject('s'))
 const items=input.children.filter(x=>x&&typeof x.tag==='function')
 assert.equal(items.length,2)
 function mount(node){
   const dialog={showModal(){},close(){},querySelector:()=>null}
   async function render(){
     let tree
     for(let pass=0;pass<3;pass++){
       cursor=0
       tree=node.tag(node.props)
       for(const child of descendants(tree)){
         if(child.props.ref)child.props.ref.current=child.tag==='dialog'?dialog:{focus(){}}
       }
       for(const fn of effects.splice(0))fn()
       await tick()
     }
     return [...descendants(tree)]
   }
   return render
 }
 return {mount,items,calls,commands,tabs,slots,win}
}
const button=(nodes,label)=>nodes.find(n=>n.tag==='button'&&(text(n)===label||n.props['aria-label']===label))
const click=async(nodes,label)=>{
 const node=button(nodes,label)
 assert.ok(node,'missing '+label)
 assert.ok(!node.props.disabled,label)
 await node.props.onClick({})
}
if(!legacyPanel)for(const role of ['mac','web']){
 test(role+' keeps status and the native sidebar, rechecks original receipts without dispatch',async t=>{
   let queue={queued:5,nextTurn:0,nextStep:5,context:5,claimed:0,scheduleNotices:5}
   const app=desktop(t,role,body=>{
     assert.equal(body.sessionId,'s')
     if(body.action==='task-state')return {...queue,asOf:1760000000000,sourceMissing:[],actions:['recheck','recheck-side'],
       journal:[],approvals:0,questions:0,scheduled:0,main:'unknown',side:'unknown'}
     if(body.action==='cross-side')return {epoch:6}
     if(body.action==='cross-recheck')return {pending:true}
     throw Error('unexpected request')
   })
   assert.deepEqual(app.tabs.map(tab=>tab.id),['dsh-history-snapshot'])
   assert.deepEqual(app.commands.map(item=>item.name),['dsh-inline-modes','dsh-btw'])
   assert.ok(app.slots.find(s=>s.spec.id==='dsh-plan-ready'))
   const draw=app.mount(app.items[1])
   let nodes=await draw()
   assert.deepEqual(nodes.filter(n=>n.tag==='button').map(text),['状态'])
   assert.equal(app.calls.length,0)
   await click(nodes,'状态')
   nodes=await draw()
   assert.match(text(nodes[0]),/日程变更通知 5 条，无需处理/)
   assert.doesNotMatch(text(nodes[0]),/排队 5 条|查看变更|变更面板/)
   queue={queued:8,nextTurn:1,nextStep:7,context:6,claimed:1,scheduleNotices:5}
   await click(nodes,'核对主回执')
   nodes=await draw()
   assert.match(text(nodes[0]),/排队 3 条，其中下轮 1、插话 1、上下文 1。已领取 1 条/)
   assert.match(text(nodes[0]),/尚无终态证据/)
   queue.scheduleNotices=7
   await click(nodes,'核对侧聊')
   nodes=await draw()
   assert.match(text(nodes[0]),/排队 8 条，其中下轮 1、插话 1、上下文 6/)
   assert.doesNotMatch(text(nodes[0]),/无需处理/)
   const checks=app.calls.filter(b=>b.action==='cross-recheck')
   assert.deepEqual(checks.map(b=>[b.epoch,b.role]),[[6,undefined],[6,'side']])
   assert.ok(checks.every(b=>b.requestId)&&checks[0].requestId!==checks[1].requestId)
   assert.deepEqual(app.calls.map(b=>b.action),['task-state','cross-side','cross-recheck','task-state','cross-side','cross-recheck','task-state'])
 })
 test(role+' preserves the draft and explicit side chat attachment without opening or sending',async t=>{
   const targets=[{adapterId:'codex',models:[{id:'test',label:'Test',efforts:[]}]}]
   const app=desktop(t,role,body=>{
     if(body.action==='cross-targets')return {targets}
     if(body.action==='cross-preview')return {epoch:7,sideRevision:3,editorRevision:0,sideTurns:[]}
     throw Error('unexpected request')
   })
   let pane,bound=0,accepted=0
   const detail={projectId:'p',key:'k',adapterId:'codex',question:'side draft',accept(){accepted++},
     async importSession(){bound++;return 's'},close(){},mount(value){pane=value}}
   app.win.dispatchEvent(new CustomEvent('dsh-btw-preview',{detail}))
   assert.equal(accepted,1)
   const draw=app.mount(pane)
   let nodes=await draw()
   assert.equal(bound,0)
   assert.equal(button(nodes,'发送侧聊').props.disabled,true)
   await click(nodes,'接入原任务（不发送）')
   nodes=await draw()
   assert.equal(bound,1)
   assert.equal(nodes.find(n=>n.tag==='textarea').props.value,'side draft')
   assert.equal(button(nodes,'发送侧聊').props.disabled,false)
   assert.ok(!nodes.some(n=>n.tag==='dialog'))
   assert.equal(button(nodes,'接入原任务（不发送）'),undefined)
   assert.deepEqual(app.calls.map(c=>c.action),['cross-targets','cross-preview'])
   assert.equal(app.calls[1].sessionId,'s')
 })
 test(role+' keeps the receipt entry for an uncertain send without offering to resend',async t=>{
   const app=desktop(t,role,()=>({state:'uncertain',text:'kept',submissionId:'previous',revision:2}))
   const draw=app.mount(app.items[0])
   await click(await draw(),'核对发送')
   const nodes=await draw()
   await click(nodes,'核对回执')
   assert.ok(button(nodes,'复制原文'))
   assert.equal(button(nodes,'继续发送原文'),undefined)
   assert.deepEqual(app.calls.map(c=>[c.action,c.op,c.submissionId]),
     [['hub-submit','inspect',undefined],['hub-submit','inspect','previous']])
 })
}
