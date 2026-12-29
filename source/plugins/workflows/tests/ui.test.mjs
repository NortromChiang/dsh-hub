// Exercise the actual client entry with the same service shape and revision guard as rc.4.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {defaultDraft,normalize as hostDraft} from '../src/plan.mjs'
import {sessionFor} from '../src/flow.mjs'

const src=readFileSync(new URL('../ui/client.js',import.meta.url),'utf8')
const plain=value=>JSON.parse(JSON.stringify(value))

test('full verification evidence stays collapsed, readable as text and scoped to the original action',()=>{
  const window={},document={createElement:tag=>({tag,dataset:{},items:[],append(x){this.items.push(x)}})}
  runInNewContext(src.replace('if (window.__ModuleLoader__)','Object.assign(window,{fullEvidence,returnReason}); if (window.__ModuleLoader__)'),{window,document})
  const fullSummary='<b>验证依据</b>'+'证'.repeat(16000)
  const view=window.fullEvidence({fullSummary,actionId:'one'})
  assert.equal(view.tag,'details')
  assert.equal(view.open,false)
  assert.equal(view.dataset.key,'evidence-one')
  assert.equal(view.items[1].items[0],fullSummary)
  assert.equal(window.fullEvidence({summary:'旧证据'}),null)
  assert.equal(window.returnReason('某项未通过','r').items[0],'某项未通过')
  const [preview,details]=window.returnReason(fullSummary,'r').items
  assert.ok(preview.length<500)
  assert.equal(details.open,false)
  assert.equal(details.items[1].items[0],fullSummary)
})

function rig(sessionStorage) {
  const api={requests:[]}, state={draft:'/workflow',draftRev:3,phase:'plain'}
  const workspace={workspaceId:'local',sessionIds:['here']}
  const workspaces=[workspace]
  const shell={state:{getSnapshot:()=>state},actions:{persistDraft(){api.persisted=true}},notify:(_,msg)=>{api.error=msg}}
  const input={get:()=>({input:{for:()=>shell}}), bail:(_ctx,name,{guard,claim,span,text})=>{
    if (name==='slash/input-begin-command') {
      assert.deepEqual(plain(span),{start:0,end:0,draftRev:4})
      if (api.rejectChip) return false
      state.claim=claim
      state.draft=claim.token+state.draft
      return true
    }
    if (name==='slash/input-insert-text') {
      state.draft=state.draft.slice(0,span.start)+text+state.draft.slice(span.end)
      return true
    }
    assert.equal(name,'slash/input-consume-token')
    if (guard.span.draftRev!==state.draftRev) return
    api.guard=plain(guard)
    state.draft=state.draft.slice(0,guard.span.start)+state.draft.slice(guard.span.end)
    state.draftRev++
    return true
  }}
  const ctx={
    slots:{inject:(name,register)=>register(),register:opts=>{api[opts.name]=opts}},
    sidebarRightTabs:{register:opts=>{api.tab=opts}},
    inputTriggers:{registerSource:source=>{api.trigger=source}},
    sidebarRight:{openTabIn:(sessionId,kind)=>{api.open={sessionId,kind}}},
    inject:(_required,register)=>register(ctx),effect:f=>f(),
    get:name=>({sessions:{scope:id=>id==='here'?input:null},workspaces:{list:{getSnapshot:()=>({items:workspaces})}}})[name],
  }
  const fetch=async(...args)=>{
    api.fetch=args
    const req=JSON.parse(args[1].body)
    api.requests.push(req)
    if (api.timeout) { api.timeout--;throw new DOMException('timeout','TimeoutError') }
    return {ok:true,json:async()=>api.response?.(req) ?? {}}
  }
  const win={__ModuleLoader__:{load:m=>{assert.equal(m.id,'@local/dsh-workflows');m.factory(()=>({})).apply(ctx)}}}
  runInNewContext(src.replace('if (window.__ModuleLoader__)', 'window.helpers={normalize,groups,adjacent,fromCommand,openTask,smokeRoles,post,selectProvider,sessionView,teamChannel,nativeWaitLabel,watchSend,activityLabels,receiptLabel}; if (window.__ModuleLoader__)'),{window:win,AbortSignal,fetch,crypto,queueMicrotask,sessionStorage})
  return {api,state,workspace,workspaces,entry:api.trigger,tools:win.helpers,ctx}
}

const session={sessionId:'here'}
test('a shared window follows only the active design or development step for its own stage and task',()=>{
  const {sessionView}=rig().tools
  const run={...defaultDraft(),id:'trial',phase:'running',sessions:[],current:{stageId:'L0',taskId:'L0a',role:'design'}}
  const shared=sessionFor(run)
  shared.status='active'
  const original=structuredClone(shared)
  assert.equal(sessionView(run,shared).name,'设计')
  run.current.role='develop'
  assert.equal(sessionFor(run),shared)
  const view=sessionView(run,shared)
  assert.equal(view.name,'开发')
  assert.equal(view.role,'develop')
  assert.equal(view.title,shared.title+' · 当前开发')
  for (const other of [{role:'review'},{stageId:'L1'},{taskId:'L0b'}])
    assert.equal(sessionView({...run,current:{...run.current,...other}},shared).name,'设计开发')
  for (const phase of ['paused','blocked','waiting','cancelled','completed'])
    assert.equal(sessionView({...run,phase},shared).name,'设计开发')
  const idle=sessionView(run,{...shared,status:'done'})
  assert.equal(idle.name,'设计开发')
  assert.equal(idle.title,shared.title)
  assert.deepEqual(shared,original)
})
test('independent role labels do not change when development takes over the same task',()=>{
  const {sessionView}=rig().tools
  const run={...defaultDraft(),id:'trial',phase:'running',sessions:[],current:{stageId:'L0',taskId:'L0a',role:'design'}}
  run.roles.develop={...run.roles.develop,account:'separate'}
  const design=sessionFor(run)
  run.current.role='develop'
  const developer=sessionFor(run)
  assert.notEqual(design.id,developer.id)
  for(const s of [design,developer])s.status='active'
  assert.equal(sessionView(run,design).name,'设计')
  assert.equal(sessionView(run,design).title,design.title)
  assert.equal(sessionView(run,developer).name,'开发')
  assert.equal(sessionView(run,developer).title,developer.title)
})
test('rc4 browser module installs one slash source and a single tab, never modifying native controls',async()=>{
  const {api,entry}=rig()
  assert.equal(api.tab.kind,api['sidebar.right.pane.tab'].key)
  assert.equal(api['conversation.input.left'].id,'workflows-monitor')
  assert.equal(api['conversation.input.overlay'].id,'workflows-adjacent')
  assert.equal(entry.trigger,'/')
  assert.deepEqual(plain(await entry.candidates(session,{query:''})),[{name:'workflow',description:'在本会话启动工作流'}])
  for (const position of ['leading','inline']) {
    for (const query of ['w','wor','workflow','WORKFLOW']) assert.equal((await entry.candidates(session,{position,query})).length,1)
    for (const query of ['btw','plan','goa','p','pip','pipeline','workflow_extra']) assert.equal((await entry.candidates(session,{position,query})).length,0)
  }
  assert.equal(api.open,undefined)
})
test('inline token consumption leaves text and unrelated attachments in the native composer',()=>{
  for (const prefix of ['正文','正文。','正文 ']) {
    const {entry,api,state,tools}=rig()
    state.draft=prefix+'/wor 未发送'
    state.attachmentIds=['still-here']
    const pos=prefix.length
    const span={start:pos,end:pos+4,draftRev:3}
    const custom=tools.adjacent(state.draft,span.end)
    assert.equal(!!custom,prefix==='正文')
    assert.equal(entry.onPick({session,span}),'handled')
    assert.equal(state.draft,'/workflow '+prefix+' 未发送')
    assert.equal(state.claim.name,'workflow')
    assert.deepEqual(state.attachmentIds,['still-here'])
    assert.equal(api.open,undefined)
    assert.ok(api.persisted)
  }
})
test('URLs, file paths, unrelated slash commands and changed drafts are preserved',async()=>{
  const {tools,state,api,entry}=rig()
  for (const text of ['https://docs/wor','docs/dir/workflow','正文/plan','正文。/wor','正文 /wor','/work','正文/pip','正文/pipeline','正文/wo']) {
    assert.equal(tools.adjacent(text,text.length),null)
  }
  for (const value of ['/pipeline','/pipeline A1','/workflowX','/workflow/path','/plan','/btw ask','/goal']) {
    assert.equal(await entry.matchEnter(session,value),undefined)
  }
  assert.throws(()=>entry.onPick({session,span:{draftRev:2}}),/草稿/)
  await assert.rejects(entry.matchEnter(session,'/workflow A1',new AbortController().signal),/草稿/)
  assert.equal(state.draft,'/workflow')
  assert.equal(api.open,undefined)
})
test('inline chip refusal restores only the original token',()=>{
  const {entry,api,state}=rig()
  api.rejectChip=true
  state.draft='正文/woR 未发送'
  entry.onPick({session,position:'inline',span:{start:2,end:6,draftRev:3}})
  assert.match(api.error,/无法添加/)
  assert.equal(state.draft,'正文/woR 未发送')
})
test('full command is claimed only after identity, cancellation and attachment checks',async()=>{
  const {workspaces,state,api,entry}=rig()
  const typed=state.draft='/workflow 经理模式\nA1 A2 | B1'
  const send=()=>entry.matchEnter(session,typed,new AbortController().signal)
  await assert.rejects(entry.matchEnter(session,typed,AbortSignal.abort()),/abort/i)
  state.attachmentIds=['file']
  assert.equal((await send()).claim.attachments,true)
  state.attachmentIds=[]
  state.occurrences=['ref']
  await assert.rejects(send(),/引用/)
  state.occurrences=[]
  workspaces.push({workspaceId:'other',sessionIds:['here']})
  await assert.rejects(send(),/项目/)
  workspaces.pop()
  assert.equal(api.open,undefined)
  const {claim}=await send()
  assert.equal(claim.name,'workflow')
  assert.equal(api.guard,undefined)
  assert.equal(state.draft,typed)
  assert.equal((await claim.submit('变化了')).kind,'error')
  assert.equal(api.fetch,undefined)
})
test('all six role defaults match the Host and preset edits never alias another role',()=>{
  const {normalize,fromCommand,groups}=rig().tools
  const draft=normalize()
  assert.deepEqual(plain(draft.roles),defaultDraft().roles)
  draft.roles.design.model='only design'
  assert.equal(draft.roles.develop.model,'Gemini Neon')
  assert.equal(normalize().roles.design.model,'Gemini Neon')
  const other=fromCommand('/workflow 经理模式，验收改为 GPT-6.2 Sol ultra',draft)
  assert.equal(other.mode,'dispatcher')
  assert.equal(other.roles.accept.model,'GPT-6.2 Sol')
  assert.equal(draft.roles.accept.model,'GPT-6.3 Astra')
  assert.equal(fromCommand('/workflow 主控模式',other).mode,'architect')
  assert.deepEqual(plain(groups('A1 A2 | B：B1、B2')), [{id:'A',tasks:['A1','A2']},{id:'B',tasks:['B1','B2']}])
  assert.throws(()=>groups('A:'),/任务编号/)
})

test('provider changes restore only the matching role and provider settings in this draft',()=>{
  const {normalize,selectProvider}=rig().tools
  const saved=defaultDraft(), before=structuredClone(saved)
  const {roles}=normalize(saved),choices=new Map()
  const pick=(provider,id='dispatcher')=>selectProvider(roles,id,provider,choices)
  const deep={provider:'deepseek',model:'my-flash',effort:'custom',account:'deep-ref'}
  const agy={provider:'agy',model:'my-agy',effort:'low',account:'agy-ref'}
  Object.assign(roles.dispatcher,deep)
  pick('deepseek')
  assert.deepEqual(plain(roles.dispatcher),deep)
  pick('agy')
  assert.deepEqual(plain(roles.dispatcher),before.roles.architect)
  Object.assign(roles.dispatcher,agy)
  pick('agy')
  assert.deepEqual(plain(roles.dispatcher),agy)
  pick('api')
  assert.deepEqual(plain(roles.dispatcher),{provider:'api',model:'',effort:''})
  const api={provider:'api',model:'private-model',effort:'custom',account:'api-ref'}
  Object.assign(roles.dispatcher,api)
  pick('codex')
  assert.deepEqual(plain(roles.dispatcher),before.roles.review)
  pick('api','review')
  assert.deepEqual(plain(roles.review),{provider:'api',model:'',effort:''})
  pick('deepseek','accept')
  assert.deepEqual(plain(roles.accept),before.roles.dispatcher)
  pick('codex','accept')
  assert.deepEqual(plain(roles.accept),before.roles.accept)
  for(const expected of [deep,agy,api]){
    pick(expected.provider)
    assert.deepEqual(plain(roles.dispatcher),expected)
  }
  assert.deepEqual(saved,before)
  assert.deepEqual(defaultDraft(),before)
})

test('provider-only drafts use matching Host and sidebar defaults and never guess an API configuration',()=>{
  const {normalize}=rig().tools
  for(const [id,provider,source] of [['dispatcher','agy','design'],['design','deepseek','dispatcher'],
    ['design','codex','review'],['accept','codex','accept']]){
    const partial={roles:{[id]:{provider}}}
    const expected=defaultDraft().roles[source]
    assert.deepEqual(plain(normalize(partial).roles[id]),expected)
    assert.deepEqual(hostDraft(partial).roles[id],expected)
  }
  const partial={roles:{dispatcher:{provider:'api'}}}
  assert.deepEqual(plain(normalize(partial).roles.dispatcher),{provider:'api',model:'',effort:''})
  assert.throws(()=>hostDraft(partial),/模型/)
  const manual={provider:'api',account:'manual',model:'user-model',effort:'user-effort'}
  assert.deepEqual(hostDraft({roles:{dispatcher:manual}}).roles.dispatcher,manual)
})

test('a command cannot move account references between providers, including when removing the command',()=>{
  const {fromCommand,selectProvider}=rig().tools
  const saved=defaultDraft(),choices=new Map()
  saved.roles.review={provider:'agy',account:'agy-ref',model:'custom',effort:'low'}
  saved.roles.accept.account='codex-ref'
  const {roles}=fromCommand('评审和验证都用 GPT-6.3 Astra ultra',saved,choices)
  assert.deepEqual(plain(roles.review),defaultDraft().roles.accept)
  assert.equal(roles.accept.account,'codex-ref')
  const base=saved.roles.review
  selectProvider(roles,'review','agy',choices,base)
  assert.deepEqual(plain(roles.review),base)
  selectProvider(roles,'review','codex',choices,defaultDraft().roles.review)
  assert.deepEqual(plain(roles.review),defaultDraft().roles.review)
})

test('typed groups infer the same numbered stages as the Host unless the user supplies labels',()=>{
  const {groups}=rig().tools
  for(const text of ['L0a L0b | L1a L1b','L0a, L0b，L0c\nL1a、L1b','A1.1 A1.2 | B1'])
    assert.deepEqual(plain(groups(text)),hostDraft({text}).stages)
  for(const text of ['L0a L1a','L0 L0a'])assert.throws(()=>groups(text),/明确分组/)
  assert.deepEqual(plain(groups('A：L0a L1a')),[{id:'A',tasks:['L0a','L1a']}])
})

test('role assignments in commands agree across the sidebar and Host without moving account bindings',()=>{
  const {fromCommand}=rig().tools
  const saved=defaultDraft(), accounts={review:{account:'review-one'},accept:{account:'accept-two'}}
  for(const id in accounts)Object.assign(saved.roles[id],accounts[id])
  const before=structuredClone(saved)
  const sol='GPT-6.2 Sol',astra='GPT-6.3 Astra'
  for(const [text,review,accept] of [
    ['/workflow 调度模式，请执行 examples/L0-L6/plan.md 的 L0a, L0b, L0c 三个任务，共 L0 一个大阶段。评审与验收均用 GPT-6.2 Sol ultra',sol,sol],
    ['/workflow 总师模式，请执行 examples/L0-L6/plan.md 的 L0a, L0b, L0c，L1a，L1b 五个任务，共 L0，L1 两个大阶段。评审与验收均用 GPT-6.3 Astra ultra',astra,astra],
    ['评审与验收均用 GPT-6.3-Astra ULTRA',astra,astra],
    ['验收改为 GPT-6.2 Sol ultra，评审用 GPT-6.3 Astra ultra',astra,sol],
    ['验证使用 gpt-6.2-sol ultra',sol,sol],
    ['评审用例和验证结果，记录 GPT-6.2 Sol ultra',sol,astra],
  ]){
    const ui=plain(fromCommand(text,saved)),host=hostDraft({text,roles:accounts})
    assert.deepEqual(ui.roles,host.roles,text)
    assert.deepEqual(hostDraft(ui),host)
    for(const [id,model] of Object.entries({review,accept}))
      assert.deepEqual(host.roles[id],{provider:'codex',model,effort:'ultra',...accounts[id]})
  }
  assert.deepEqual(saved,before)
})
test('explicit role selection wins, malformed or conflicting assignments cannot use defaults',()=>{
  const text='评审和验证都用 GPT-6.2 Sol ultra'
  const accept={provider:'codex',model:'gpt-6.1-terra',effort:'low',account:'accept'}
  assert.deepEqual(hostDraft({text,roles:{accept}}).roles.accept,accept)
  for(const invalid of ['评审与验证都用 GPT-6.2 Sol',text+'，验收使用 GPT-6.3 Astra ultra'])
    assert.throws(()=>hostDraft({text:invalid}),/模型与思考档位/)
})

test('Mac and web guests always post to their owning renderer, with same-origin credentials',async()=>{
  const {tools,api}=rig()
  const args={sessionId:'s',workspaceId:'w',runId:'r'}
  await tools.post('workflows/get',args)
  const [url,request]=api.fetch
  assert.equal(url,'/api/dsh-workflows')
  assert.equal(request.credentials,'same-origin')
  assert.equal(request.cache,'no-store')
  assert.deepEqual(JSON.parse(request.body),{action:'workflows/get',...args})
})
test('opening a real session waits for workspace publication and never sends a prompt',async()=>{
  const {openTask}=rig().tools
  const origin={workspaceId:'w',sessionIds:['from']}
  const state={items:[origin],archivedSessionIds:[]}
  const opened=[]
  let fresh=false
  const services={
    sessions:{refresh:async()=>{fresh=true},list:{getSnapshot:()=>({byId:{to:{},from:{}}})}},
    workspaces:{list:{getSnapshot:()=>state}},
    uiWorkspace:{openSession:id=>opened.push(id)},
  }
  const ctx={get:key=>services[key]}
  await openTask(ctx,'from','to',()=>true,async()=>{assert.ok(fresh);origin.sessionIds.push('to')})
  assert.deepEqual(opened,['to'])
  state.archivedSessionIds=['to']
  await assert.rejects(openTask(ctx,'from','to',()=>true),/归档/)
  state.archivedSessionIds=[]
  origin.sessionIds.pop()
  state.items.push({workspaceId:'z',sessionIds:['to']})
  await assert.rejects(openTask(ctx,'from','to',()=>true),/所属项目/)
  let current=true
  services.sessions.refresh=async()=>{current=false}
  await assert.rejects(openTask(ctx,'from','to',()=>current),/来源会话/)
  assert.deepEqual(opened,['to'])
  state.items.pop()
  origin.sessionIds.push('to')
  services.sessions.list.getSnapshot=()=>({phase:'ready',byId:{to:{},from:{}}})
  services.sessions.refresh=async()=>assert.fail('must not block a confirmed task on a historical refresh')
  await openTask(ctx,'from','to',()=>true)
  assert.deepEqual(opened,['to','to'])
  state.archivedSessionIds=['to']
  await assert.rejects(openTask(ctx,'from','to',()=>true),/归档/)
})
test('one-run smoke selection keeps the unselected role and all daily settings intact',()=>{
  const {smokeRoles}=rig().tools
  for (const mode of ['architect','dispatcher']) {
    const draft=defaultDraft()
    draft.mode=mode
    const selected=smokeRoles(draft)
    for (const role of [mode,'design','develop']) assert.deepEqual(plain(selected[role]),{provider:'agy',model:'gemini-4-hydrogen',effort:'low'})
    for (const role of ['review','accept']) assert.deepEqual(plain(selected[role]),{provider:'codex',model:'gpt-6.1-terra',effort:'low'})
    const inactive=mode==='architect'?'dispatcher':'architect'
    assert.deepEqual(selected[inactive],draft.roles[inactive])
    assert.deepEqual(draft.roles,defaultDraft().roles)
  }
})

test('menu, space, restored chips and pasted spelling claim the command without side effects',async()=>{
  for (const token of ['/workflow','/WORKFLOW']) {
    const {entry,state,api,tools}=rig()
    state.draft=token
    const {claim}=await entry.matchEnter(session,token,new AbortController().signal)
    assert.equal(claim.token,token+' ')
    assert.equal(entry.matchSpace(session,token).claim.token,claim.token)
    assert.equal(entry.matchSpace(session,token+'2'),undefined)
    assert.equal((await entry.matchClaim(session,token,AbortSignal.timeout(100))).token,claim.token)
    assert.equal(entry.onPick({session,position:'leading',span:{start:0,end:token.length,draftRev:3}}).claim.name,'workflow')
    assert.equal((await claim.submit('')).kind,'error')
    assert.equal(state.draft,token)
    assert.equal(api.open,undefined)
    assert.equal(api.fetch,undefined)
    assert.deepEqual(plain(tools.adjacent('正文'+token,2+token.length)),{start:2,end:2+token.length})
  }
})

function response(round=1) {
  const runId='run'+round
  return {binding:{session:'here',workspaceId:'local',mode:'architect',kind:'owner',runId},
    run:{id:runId,owner:'here',version:round+1,mode:'architect',round,phase:'running',dispatches:[]}}
}
test('submission keeps exact whitespace, checks references, retains the native draft on failure, and uses one retry id',async()=>{
  const {entry,state,api}=rig()
  const args='总师模式，完成 A1\n  测试  '
  const text=state.draft='  /WORKFLOW\n'+args
  const {claim}=await entry.matchEnter(session,text.trim(),AbortSignal.timeout(1000))
  state.occurrences=['x']
  assert.equal((await claim.submit(args)).kind,'error')
  assert.equal(api.fetch,undefined)
  state.occurrences=[]
  state.attachmentIds=['one']
  assert.match((await claim.submit(args)).text,/附件/u)
  const attachments=[{type:'file',receiptId:'file'}]
  api.response=()=>({error:'本轮预检未通过'})
  assert.deepEqual(plain(await claim.submit(args,null,attachments)),{kind:'error',text:'本轮预检未通过'})
  assert.equal(state.draft,text)
  assert.equal(api.persisted,true)
  api.response=req=>req.action==='workflows/team'?response():response().run
  api.timeout=1
  assert.equal((await claim.submit(args,null,attachments)).kind,'error')
  assert.equal((await claim.submit(args,null,attachments)).kind,'success')
  const activations=api.requests.filter(r=>r.action==='workflows/activate')
  assert.equal(activations.length,3)
  assert.deepEqual(activations[1],activations[2])
  assert.deepEqual(activations[1].attachments,attachments)
  assert.equal(activations[1].text,text)
  assert.equal(activations[1].mode,'architect')
  assert.notEqual(activations[1].requestId,activations[0].requestId)
  assert.equal(api['conversation.composer'],undefined)
})

test('an old poll cannot rebind a session, controls use the current run and no extra prompt is sent',async()=>{
  const {tools,ctx,workspace,api}=rig()
  const route=tools.teamChannel(ctx,'local','here')
  const stale=Promise.withResolvers()
  api.response=req=>req.action==='workflows/team'?stale.promise:response().run
  const reading=route.refresh()
  await Promise.resolve()
  api.response=req=>req.action==='workflows/team'?response():response().run
  const starting=route.submit('/workflow 调度模式，采样')
  await assert.rejects(route.submit('重复'),/等待/u)
  await starting
  stale.resolve(response(3))
  await reading
  assert.equal(route.getSnapshot().binding.runId,'run1')
  await route.control('pause')
  const operation=api.requests.find(r=>r.action==='workflows/control')
  assert.equal(operation.runId,'run1')
  assert.equal(operation.version,2)
  const sends=api.requests.filter(r=>r.action==='workflows/activate')
  assert.equal(sends.length,1)
  assert.equal(sends[0].mode,'dispatcher')
  workspace.sessionIds=[]
  await assert.rejects(route.submit('新输入'),/切换/u)
})

test('follow-up polls keep a read-only completed workflow without rebinding controls',async()=>{
  const {tools,ctx,api}=rig()
  const route=tools.teamChannel(ctx,'local','here')
  const {binding,run}=response(3)
  Object.assign(run,{previous:'run2',tasks:[],patches:[]})
  const prior={...response().run,phase:'completed',workflow:'plan',tasks:[{counted:true,status:'completed'}]}
  let value={binding,run,displayRun:prior}
  api.response=()=>value
  await route.refresh()
  assert.equal(route.getSnapshot().displayRun,prior)
  value={binding,unchanged:true}
  await route.refresh()
  assert.equal(api.requests.at(-1).after,run.version)
  assert.equal(route.getSnapshot().displayRun,prior)
  value={binding,run:{...run,version:5,phase:'paused'},displayRun:structuredClone(prior)}
  await route.control('pause')
  assert.equal(api.requests.at(-1).runId,run.id)
  assert.equal(api.requests.at(-1).version,run.version)
  assert.equal(route.getSnapshot().displayRun,prior)
  assert.equal(route.getSnapshot().run.phase,'paused')
  const current=value
  for(const patch of [{binding:{...binding,kind:'worker'}},{displayRun:{...prior,owner:'other'}},
    {displayRun:{...prior,phase:'blocked'}},{run:{...current.run,workflow:'plan'}},
    {run:{...current.run,tasks:[{id:'new'}]}},{run:{...current.run,dispatches:[{id:'job'}]}},
    {displayRun:undefined},{binding:null,run:undefined}]){
    value={...current,...patch}
    await route.refresh(true)
    assert.equal(route.getSnapshot().displayRun,undefined)
  }
})

test('native send status triggers a read only, and a late snapshot cannot revert a control receipt',async()=>{
  const {tools,ctx,api}=rig()
  const route=tools.teamChannel(ctx,'local','here')
  api.response=()=>response()
  await route.refresh()
  let listen,phase='plain'
  const off=tools.watchSend({state:{subscribe:f=>{listen=f;return ()=>{listen=null}},
    getSnapshot:()=>({phase,get draft(){assert.fail('private editor')}})}},route)
  phase='sending'
  listen()
  assert.equal(route.getSnapshot().nativeSending,true)
  const slow=Promise.withResolvers()
  api.response=()=>slow.promise
  phase='plain'
  listen()
  assert.equal(route.getSnapshot().nativeSending,false)
  assert.equal(route.getSnapshot().refreshing,true)
  const reading=route.refresh()
  const accepted=response()
  Object.assign(accepted.run,{phase:'paused',version:10})
  api.response=()=>accepted
  await route.control('pause')
  assert.equal(route.getSnapshot().run.version,10)
  slow.resolve(response())
  await reading
  assert.deepEqual(api.requests.map(r=>r.action),['workflows/team','workflows/team','workflows/control'])
  api.response=()=>response()
  await route.refresh()
  assert.equal(route.getSnapshot().offline,true)
  assert.equal(route.getSnapshot().run.version,10)
  assert.ok(route.getSnapshot().syncedAt)
  off()
  assert.equal(listen,null)
})

test('owner and worker queues distinguish a pending wake, an unconfirmed claim and actual acceptance',()=>{
  const {activityLabels}=rig().tools
  const run={title:'总师',owner:'main',outbox:[{sessionId:'main',phase:'sending'},{dispatchId:'a',phase:'opening'},
    {dispatchId:'b',phase:'queued'},{dispatchId:'c',phase:'sent',input:'approval'},{dispatchId:'d',phase:'sent'}]}
  assert.deepEqual([...activityLabels(run)],['总师 · 准备投递','协作者已接收 1','协作者待输入 1','协作者排队 1','创建窗口 1'])
  run.outbox=[]
  run.messages=[{state:'pending',to:'main'}]
  assert.deepEqual([...activityLabels(run)],['总师 · 有新消息待处理','未投递消息 1'])
})

test('reload retains the pending activation id without saving image bytes or resending automatically',async()=>{
  const saved=new Map()
  const storage={getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)}
  function session(){
    const {tools,ctx,api}=rig(storage)
    api.response=req=>req.action==='workflows/team'?response():response().run
    return {api,route:tools.teamChannel(ctx,'local','here'),tools,ctx}
  }
  const first=session()
  first.api.timeout=1
  const attachments=[{type:'image',mediaType:'image/png',data:'TEST-IMAGE'}]
  await assert.rejects(first.route.submit('/workflow repeat',attachments),/timeout/u)
  assert.ok(![...saved.values()].join('').includes('TEST-IMAGE'))
  const again=session()
  assert.equal(again.api.requests.length,0)
  const pending=again.route.getSnapshot().pending
  assert.equal(pending.requestId,first.api.requests[0].requestId)
  assert.equal(again.tools.teamChannel(again.ctx,'other','here').getSnapshot().pending,undefined)
  await assert.rejects(again.route.submit('changed'),/原文/u)
  await again.route.submit('/workflow repeat',attachments)
  assert.deepEqual(again.api.requests[0],first.api.requests[0])
  assert.equal(saved.size,0)
})

test('native input labels point to the active dispatch and inform its coordinator',()=>{
  const {nativeWaitLabel:label}=rig().tools
  const run={owner:'lead',phase:'running',outbox:[{sessionId:'dev',dispatchId:'new',phase:'sent',input:'approval'}]}
  assert.equal(label(run,'dev','new'),'待审批')
  assert.equal(label(run,'dev','old'),undefined)
  assert.equal(label(run,'lead'),'有 1 项待处理')
  run.outbox[0].input='question'
  assert.equal(label(run,'dev'),'待回答')
  run.outbox[0].phase='unknown'
  assert.equal(label(run,'dev'),undefined)
  assert.equal(label(run,'lead'),undefined)
})

test('receipt checks show the schedule and notify the coordinator once if manual review is needed',async()=>{
  const {api,tools,ctx}=rig()
  const route=tools.teamChannel(ctx,'local','here')
  const value=response(),r=value.run
  r.title='主控'
  const o={id:'check1',dispatchId:'review',phase:'unknown',reason:'NATIVE_RECEIPT_UNCONFIRMED',
    verification:{state:'checking',attempts:2,next:90000,until:900000}}
  r.outbox=[o]
  api.response=()=>value
  await route.refresh()
  assert.ok(tools.activityLabels(r).includes('核对原生回执 1'))
  assert.match(tools.receiptLabel(r,o),/已核对 2 次。下次/u)
  assert.equal(api.error,undefined)
  r.phase='paused'
  assert.match(tools.receiptLabel(r,o),/已暂停/u)
  r.phase='blocked'
  o.verification.state='manual'
  await route.refresh()
  assert.match(api.error,/核对原会话/u)
  delete api.error
  await route.refresh()
  assert.equal(api.error,undefined)
})
