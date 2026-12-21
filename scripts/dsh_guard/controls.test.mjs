// Exercise callbacks from both released clients. All transports stay in memory.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

const root=resolve(process.env.DSH_GUARD_SOURCE)
function client(role,lookup,values=[],view,opts={}){
  let factory,at=0
  const entry=readFileSync(join(root,'history-'+role,'src/client.js'),'utf8')
  const api=entry.replace('return { apply, inject:', 'return { followRevision,permissionHint,PlanReview,applyInline,inlineModes,apply,inject:')
  let claim
  const fetch=async (url,{body})=>{
    assert.equal(url,'/api/dsh-history-catalog')
    const req=JSON.parse(body)
    const result=value=>({ok:true,json:async()=>value})
    assert.equal(req.sessionId,'session')
    if(req.action==='plan-review' && req.op==='claim'){
      assert.match(req.submissionId,/^[\da-f-]{36}$/)
      if(req.hash!==lookup().hash || claim)return {ok:false}
      assert.ok(['execute','revise'].includes(req.mode))
      const text=req.mode==='execute'?'请执行我刚刚确认的上一版计划。计划文件为 '+lookup().path+'。':
        '请继续保持 Plan 模式，按以下要求修改计划。\n'+req.feedback.trim()
      claim={text,mode:req.mode,submissionId:req.submissionId}
      view.requests.push(req)
      return result({claim})
    }
    if(req.action==='plan-review' && req.op==='check'){
      assert.equal(req.submissionId,claim.submissionId)
      if (req.afterExit) {
        view.checks.push(req)
        return result({active:false,committed:view.checks.length>(opts.lag??0)})
      }
      return result({active:true})
    }
    if(req.action==='hub-submit'){
      assert.equal(req.submissionId,claim.submissionId)
      assert.equal(req.op,'plan')
      assert.equal(req.text,claim.text)
      view.requests.push(req)
      if(opts.lost)return result({state:'uncertain'})
      view.trace.push(['submit',req.text])
      return result({state:'accepted'})
    }
    assert.deepEqual(req,{action:'plan-review',sessionId:'session',refresh:true})
    return result({plan:claim?{...lookup(),actionable:false,claim}:lookup()})
  }
  runInNewContext(api,{AbortSignal,crypto,setTimeout:fn=>setImmediate(fn),window:{__ModuleLoader__:{load:m=>factory=m.factory}},fetch})
  return factory(()=>({
    createElement:(type,props,...children)=>({type,props,children}),
    useState:initial=>{
      const key=at++
      if(key>=values.length)values.push(initial)
      return [values[key],v=>{values[key]=v}]
    },
    useEffect:()=>{},
  }))
}

function editor() {
  const trace=[],state={phase:'plain',draft:'',draftRev:3,queue:[],attachmentIds:[]}
  const shell={state:{getSnapshot:()=>state},actions:{
    setDraft:value=>{state.draft=value},
    submit:()=>{trace.push(['submit',state.draft]);state.draft=''},
    persistDraft:()=>trace.push(['persist']),
  }}
  const scope={get:()=>({input:{for:()=>shell}})}
  const session={sessionId:'session',running:false}
  const sessions={scope:()=>scope,list:{getSnapshot:()=>({byId:{session}})}}
  const commands={matchClaim:async (session,command)=>command}
  const ctx={
    get:key=>key==='sessions'?sessions:commands,
    remote:{commands:{execute:async (id,command)=>{
      trace.push([id,command])
      return {ok:true,value:{result:{kind:'success'}}}
    }}},
    sidebarRight:{openResource:(uri,{params})=>trace.push([uri,params.planReview.markdown])},
  }
  return {trace,ctx,shell,session,state,scope,commands,requests:[],checks:[]}
}

const plan={markdown:'# QA plan',path:'/test/verified.md',name:'verified.md',hash:'h123',actionable:true,verified:true,turn:4}
function card(role,opts={}){
  const view=editor()
  const usesClaim=readFileSync(join(root,'history-'+role,'src/client.js'),'utf8').includes("op:'claim',sessionId,hash:plan.hash")
  const values=[plan,'',true,...(usesClaim?[null]:[]),'增加离线复测',false]
  const ui=client(role,()=>opts.stale?{...plan,hash:'changed'}:plan,values,view,opts)
  const tree=ui.PlanReview({ctx:view.ctx,sessionId:'session',turn:{turn:4,status:'closed',end:{data:{reason:{kind:'completed'}}}}})
  const node=kind=>tree.children.find(el=>el?.type===kind)
  return {...view,ui,values,usesClaim,preview:node('header').children.at(-1).props.onClick,
    execute:node('div').children[0].props.onClick,
    revise:()=>node('form').props.onSubmit({preventDefault(){}})}
}

for (const role of ['mac','web']){
  test(role+' plan preview, double click and revision use the same session',async()=>{
    const run=card(role)
    run.preview()
    await Promise.all([run.execute(),run.execute()])
    assert.deepEqual(run.trace,[['dsh-resource://plan-review/session/h123','# QA plan'],
      ['session','/plan off'],['submit','请执行我刚刚确认的上一版计划。计划文件为 /test/verified.md。']])
    assert.equal(run.values[0].actionable,false)
    if (run.usesClaim) {
      assert.deepEqual(run.requests.map(row=>row.op),['claim','plan'])
      assert.equal(run.requests[0].submissionId,run.requests[1].submissionId)
    }
    const edit=card(role)
    edit.revise()
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(edit.trace,[['submit','请继续保持 Plan 模式，按以下要求修改计划。\n增加离线复测']])
  })
  test(role+' stale plan, pending work, changed draft and failed exit cannot submit',async()=>{
    for(const reason of ['stale','queue','draft','attachmentIds','active','failed','race']){
      const c=card(role,{stale:reason==='stale'})
      if(reason==='active')c.session.running=true
      if(reason==='queue'||reason==='attachmentIds')c.state[reason]=['keep']
      if(reason==='draft')c.state.draft='keep'
      if(reason==='failed')c.ctx.remote.commands.execute=async()=>({ok:false})
      if(reason==='race')c.ctx.remote.commands.execute=async()=>{
        c.state.draft='keep'
        return {ok:true,value:{result:{kind:'success'}}}
      }
      await c.execute()
      assert.deepEqual(c.trace,[],reason)
      assert.ok(c.values[1],reason)
      if(['draft','race'].includes(reason))assert.equal(c.state.draft,'keep')
    }
  })
  test(role+' inline command preserves text and attachments and drops stale spans',async()=>{
    const view=editor(),ui=client(role)
    const {ctx,state,scope,session,trace}=view
    state.draft='写了正文/pla'
    state.attachmentIds=['untouched']
    const token={start:4,end:8,draftRev:3}
    scope.bail=(_,method,data)=>{
      if(method==='slash/input-consume-token'){
        const s=data.guard.span
        state.draft=state.draft.slice(0,s.start)+state.draft.slice(s.end)
        state.draftRev++
      }else{
        assert.equal(method,'slash/input-begin-command')
        assert.equal(data.span.draftRev,state.draftRev)
        assert.equal(data.span.start,0)
        state.draft=data.claim+' '+state.draft
      }
      return true
    }
    await ui.applyInline(ctx,session,token,'plan')
    assert.equal(state.draft,'/plan 写了正文')
    await ui.applyInline(ctx,session,token,'goal')
    assert.deepEqual(state.attachmentIds,['untouched'])
    assert.deepEqual(trace,[['persist']])
  })
}

for(const role of ['mac','web']){
  test(role+' follows only a still-visible revision of the same plan',async()=>{
    for(const change of ['same','hidden','switched','reopened','other','late']){
      const c=card(role),right=c.ctx.sidebarRight
      const tab={id:'A',kind:'plan',contentId:'dsh-resource://plan-review/session/h123'}
      let focused='session',expanded=true
      Object.assign(right,{mounted:{getSnapshot:()=>focused},isExpanded:()=>expanded,active:()=>tab})
      let opened
      right.openResource=(uri,opts)=>{opened={uri,...opts}}
      c.preview()
      assert.match(opened.params.planReview.title,/第 4 轮/)
      opened=null
      c.revise()
      await new Promise(resolve=>setImmediate(resolve))
      if(change==='hidden')expanded=false
      if(change==='switched')focused='elsewhere'
      if(change==='other')tab.contentId='dsh-resource://file/example'
      if(change==='reopened')tab.id='B'
      const revision={...plan,turn:change==='late'?6:5,hash:'new',markdown:'# QA plan\nBETA'}
      c.ui.followRevision(right,'session',revision)
      if(change==='same'){
        assert.equal(opened.replaceTab,'A')
        assert.equal(opened.uri,'dsh-resource://plan-review/session/new')
        assert.equal(opened.params.planReview.markdown,revision.markdown)
        assert.match(opened.params.planReview.title,/第 5 轮/)
      }else assert.equal(opened,null)
      opened=null
      c.ui.followRevision(right,'session',revision)
      assert.equal(opened,null)
    }
  })
  test(role+' side chat describes the selected context',()=>{
    const ui=client(role,()=>null)
    assert.match(ui.permissionHint('question'),/不同步/)
    assert.match(ui.permissionHint('conversation'),/同步主会话/)
    assert.match(ui.permissionHint('project-read'),/只读/)
  })
}

for (const role of ['mac','web'])test(role+' failed submit retains the prompt and never retries an exited plan',async()=>{
 const c=card(role,{lost:true})
 c.shell.actions.submit=()=>{}
 await c.execute()
 if(c.usesClaim){
   assert.match(c.values[1],/已退出 Plan。请核对提交回执/)
   assert.equal(c.values[0].claim.text,c.requests[1].text)
   assert.match(c.values[0].claim.text,/verified.md/)
   assert.equal(c.values[0].claim.submissionId,c.requests[1].submissionId)
   assert.deepEqual(c.requests.map(row=>row.op),['claim','plan'])
   assert.equal(c.state.draft,'')
 }else{
   assert.match(c.values[1],/已退出 Plan。没有确认发送成功/)
   assert.match(c.state.draft,/verified.md/)
 }
 assert.equal(c.values[0].actionable,false)
 assert.deepEqual(c.trace,[['session','/plan off']])
})

for(const role of ['mac','web']){
  const source=readFileSync(join(root,'history-'+role,'src/client.js'),'utf8')
  if(!source.includes('waitForPlanExit'))continue
  test(role+' waits for persisted Plan off, never retries the command or submission',async()=>{
    for(const lag of [2,99]){
      const c=card(role,{lag})
      await c.execute()
      assert.equal(c.checks.length,lag===2?3:4)
      assert.equal(c.trace.filter(item=>item[1]==='/plan off').length,1)
      assert.equal(c.requests.filter(item=>item.op==='claim').length,1)
      assert.equal(c.requests.filter(item=>item.op==='plan').length,lag===2?1:0)
      if(lag===99)assert.ok(c.values[0].claim)
    }
  })
  test(role+' first hot Plan tail observes pending writes without remount, ignores late unmounted results',async()=>{
    for(const leave of [false,true]){
      const timers=[],values=[],calls=[]
      let factory,cleanup
      const fetch=async (url,{body})=>{
        const row=JSON.parse(body)
        assert.equal(row.action,'plan-review')
        calls.push(row.refresh)
        if(calls.length===1)return {ok:true,json:async()=>({pending:true,plan:null})}
        if(calls.length===2)throw Error('read interrupted')
        if(leave)cleanup()
        return {ok:true,json:async()=>({plan})}
      }
      runInNewContext(source.replace('return { apply, inject:', 'return {PlanReview,apply,inject:'),{
        window:{__ModuleLoader__:{load:m=>factory=m.factory}},fetch,AbortSignal,
        setTimeout:fn=>timers.push(fn),clearTimeout:()=>{},
      })
      const ui=factory(()=>({
        useState:value=>{const n=values.push(value)-1;return [value,v=>{values[n]=v}]},
        useEffect:fn=>{cleanup=fn()},
      }))
      ui.PlanReview({ctx:editor().ctx,sessionId:'session',turn:{turn:4,status:'closed',end:{data:{reason:{kind:'completed'}}}}})
      while(timers.length)await timers.shift()()
      assert.deepEqual(calls,[false,true,true])
      assert.equal(values[0],leave?null:plan)
      cleanup()
    }
  })
}
