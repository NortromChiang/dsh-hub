// Replay 0.4.0-rc.1 slot election and a paged, streaming conversation without a Host or model.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,realpathSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {makeRun} from '../src/flow.mjs'
import {normalize} from '../src/plan.mjs'
import {nativePrompt} from '../src/native-contract.mjs'

const {DSH_WF_RUNTIME_ARCHIVE:archive,DSH_CODINGNS_MODULES:modules,WORKFLOW_PLAYWRIGHT:playwright}=process.env
const executablePath=process.env.WORKFLOW_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const chromiumOptions={
  skip:[archive,modules,playwright,executablePath].every(path=>path && existsSync(path)) ? false :
    'requires the pinned 0.4.0-rc.1 archive, Codingns dependencies, Playwright and Chrome',
  timeout:35000,
}
async function setupPage(t) {
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'),
    '2af469252ddb5b2ec4b394ecb77233a7037d64355fe815da8110ca129462ddd2')
  const core=execFileSync('tar',['-xOf',archive,'app/node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js'],{encoding:'utf8'})
  const {chromium}=await import(playwright)
  const browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const errors=[]
  const page=await browser.newPage({viewport:{width:350,height:680}})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(2500)
  await page.route(/^https?:/,r=>r.abort())
  await page.setContent('<main></main>')
  await page.evaluate(()=>{
    window.libs={}
    window.__ModuleLoader__={load:({id,factory})=>{window.libs[id]=factory(key=>window.libs[key])}}
  })
  const dom=realpathSync(join(modules,'react-dom'))
  for (const [name,path] of [['react',join(modules,'react')],['scheduler',join(dirname(dom),'scheduler')],
    ['react-dom',dom],['react-dom-client',dom]]) {
    const file=join(path,'cjs',name+'.production.js')
    await page.addScriptTag({content:'((exports,require)=>{'+readFileSync(file,'utf8')+
      '\n})(window.libs["'+name+'"]={},key=>window.libs[key])'})
  }
  await page.addScriptTag({content:core})
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  return {page,errors}
}

test('0.4.0-rc.1 chat • late renderer, history backfill, streamed receipt and native controls',chromiumOptions,async t=>{
  const {page,errors}=await setupPage(t)
  const draft=normalize({text:'核对 A1 的 <img> 输出'})
  const prompt=nativePrompt({...makeRun({draft,execution:'native',plan:'A1'}),
    leadId:'lead',rawInput:'/workflow 核对 A1  的 <img> 输出',round:1})
  const raw='{"kind":"dispatch","text":"安排 A1"}'
  await page.evaluate(prompt=>{
    const {createElement:h}=libs.react
    const root=libs['react-dom-client'].createRoot(document.querySelector('main'))
    const slots=new libs['@deepseek-ai/dsh-client-ui-slots'].SlotCore()
    const name='conversation.chat.node',keyed={kind:'keyed',scope:'session'}
    slots.register({name:'root',children:{[name]:keyed}},()=>null)
    const clean=[]
    slots.inject=(_,mount)=>clean.push(mount())
    libs['@local/dsh-workflows'].apply({slots,inject(){}})
    const action='conversation.chat.user-actions',body='conversation.chat.reasoning.body'
    slots.register({name,key:'user',children:{[action]:{kind:'list',scope:'session'}}},
      ({node,renderFactorySlot,renderSlot})=>h('section',null,
        renderFactorySlot('conversation.chat.user.content',{content:{text:node.data.content[0].text}}),renderSlot(action)))
    slots.register({name:action,id:'edit'},()=>h('button',null,'编辑消息'))
    const assistant=({node,renderSlot})=>h('article',null,renderSlot(body),h('span',null,node.data.blocks.map((b,i)=>h('span',{key:i,'data-native-block':i},b.text))))
    slots.register({name,key:'assistant-step',children:{[body]:{kind:'single',scope:'session'}}},assistant)
    slots.register({name:body},()=>h('button',null,'过程'))
    const source={kind:'user'},user={source,content:[{type:'text',text:prompt}]}
    let inputs=[]
    const listeners=new Set()
    const rows={subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)},getSnapshot:()=>inputs}
    const nodes={turnDataSource:(turn,kind)=>{
      if (turn!==4 || kind!=='user') throw Error('cross-turn lookup')
      return rows
    }}
    window.inputs=value=>{
      inputs=value==='task'?[user]:[{source,content:[{type:'text',text:value}]}]
      for (const fn of listeners) fn()
    }
    window.render=(text,status='settled',groupPart='response',closing)=>{
      const component=key=>slots.entriesOfSlot(name).find(e=>e.options.key===key).component
      const renderSlot=key=>h(slots.entriesOfSlot(key)[0].component)
      const props={renderSlot,renderFactorySlot:(_,v)=>v.content?.text??v.text}
      const blocks=[].concat(text).map(text=>({kind:'text',text}))
      const data={turn:4,status,blocks,finalNode:{seq:8}}
      root.render(h('div',null,h(component('user'),{...props,node:{data:user,key:'task'}}),
        h(component('assistant-step'),{...props,node:{data,key:'answer'},groupPart,
          useChat:select=>select({nodes}),useTurnData:()=>closing && {closing:{finalNode:{seq:closing}}}})))
    }
    window.override=()=>{window.restore=slots.register({name,key:'assistant-step',priority:-100},
      ({node})=>h('article',null,h('button',null,'翻译'),node.data.blocks.map((b,i)=>h('span',{key:i,'data-native-block':i},b.text))))}
    window.dispose=()=>{root.unmount();for (const off of clean) off();return slots.entries(name).length}
  },prompt)
  const show=(...args)=>page.evaluate(args=>window.render(...args),args)
  const main=page.locator('main'),summary=label=>page.locator('summary').filter({hasText:label})
  await show(raw)
  await summary('工作流原文').waitFor()
  assert.ok((await main.textContent()).includes('/workflow 核对 A1  的 <img> 输出'))
  assert.match(await main.innerText(),/总师.*核对执行计划/)
  assert.equal(await main.locator('img').count(),0)
  assert.equal(await main.getByRole('button').count(),2)
  assert.ok((await main.innerText()).includes(raw),'no task on this page yet')
  await page.evaluate(()=>window.inputs('task'))
  await summary('工作流回执').waitFor()
  assert.doesNotMatch(await main.innerText(),/你是总师|"kind"|以下 JSON/)
  await summary('工作流原文').click()
  await main.locator('details[open] span').waitFor()
  assert.equal(await main.locator('details[open] span').textContent(),prompt)
  await summary('工作流原文').click()
  await show('执行顺序\n'+raw.slice(0,15),'running')
  await main.getByText('执行顺序',{exact:true}).waitFor()
  assert.doesNotMatch(await main.innerText(),/"kind"/)
  await summary('工作流回执').click()
  await show('执行顺序\n'+raw)
  await main.getByText(raw,{exact:true}).waitFor()
  await summary('工作流回执').click()
  await page.evaluate(()=>window.override())
  await show(raw)
  await main.getByText('翻译',{exact:true}).waitFor()
  assert.equal(await main.locator('article [data-native-block]').innerText(),'安排 A1')
  const md='**结论** '+String.fromCharCode(96)+'git status'+String.fromCharCode(96)+'\n\n|检查|结论|\n|---|---|\n|文件|正确|'
  await show('进展\n'+JSON.stringify({kind:'dispatch',text:md}))
  await main.locator('article [data-native-block="1"]').waitFor()
  assert.equal(await main.locator('article [data-native-block="1"]').textContent(),md)
  await show(raw)
  await page.evaluate(()=>window.restore())
  await show(raw,'settled','reasoning')
  await main.getByText('过程',{exact:true}).waitFor()
  assert.equal(await summary('工作流回执').count(),0)
  await show(raw,'settled','response',8)
  await summary('工作流回执').waitFor()
  await show(raw,'settled','response',10)
  await summary('工作流回执').waitFor({state:'detached'})
  assert.ok((await main.innerText()).includes(raw))
  await show(raw,'running')
  await summary('工作流回执').waitFor()
  await show(raw,'interrupted')
  await summary('工作流回执').waitFor({state:'detached'})
  assert.ok((await main.innerText()).includes(raw))
  const progress='已核对顺序。'
  for (const status of ['running','settled','interrupted']) {
    await show([progress,raw],status)
    const folded=status==='settled'
    await main.getByText(folded?progress:progress+raw,{exact:true}).waitFor()
    await summary('工作流回执').waitFor({state:folded?'visible':'detached'})
  }
  await show(raw)
  await summary('工作流回执').waitFor()
  await page.evaluate(()=>window.inputs('普通追问'))
  await summary('工作流回执').waitFor({state:'detached'})
  assert.ok((await main.innerText()).includes(raw))
  assert.equal(await page.evaluate(()=>window.dispose()),2)
  assert.deepEqual(errors,[])
})

test('0.4.0-rc.1 tool slots • backfill, batching, native actions, streaming errors and unrelated turns',chromiumOptions,async t=>{
  const {page,errors}=await setupPage(t)
  const bundle=execFileSync('tar',['-xOf',archive,'app/node_modules/@deepseek-ai/dsh-client-ui-tool/lib/client.js'],
    {encoding:'utf8',maxBuffer:4<<20})
  assert.match(bundle,/key:.tool-call.[\s\S]{1,100}tool\.call\.toolview/u)
  await page.evaluate(()=>{
    const {createElement:h}=libs.react
    const root=libs['react-dom-client'].createRoot(document.querySelector('main'))
    const slots=new libs['@deepseek-ai/dsh-client-ui-slots'].SlotCore()
    const name='conversation.chat.node',keyed={kind:'keyed',scope:'session'},body='tool.call.toolview'
    slots.register({name:'root',children:{[name]:keyed}},()=>null)
    const cleanup=[]
    slots.inject=(_,mount)=>cleanup.push(mount())
    libs['@local/dsh-workflows'].apply({slots,inject(){}})
    slots.register({name,key:'tool-call',children:{[body]:keyed}},({node,renderSlot})=>renderSlot(body,node.data.root))
    slots.register({name:body,key:'original'},({callId})=>h('button',{onClick:()=>{window.inspected=callId}},'原始调用 '+callId))
    const id='4ff530ce-2d29-4dff-a2b7-cfc7c8d0d36c'
    const prompt='工作流消息 · 请在原任务上继续\n以下为同一轮的引用数据。\n'+JSON.stringify({id,text:'核对'})+'\n收到'
    const subs=new Set()
    let users=[]
    const source={subscribe:f=>{subs.add(f);return ()=>subs.delete(f)},getSnapshot:()=>users}
    const nodes={turnDataSource:()=>source}
    window.inputs=valid=>{
      users=[{source:{kind:'user'},content:[{type:'text',text:valid?prompt:'普通对话'}]}]
      for(const fn of subs)fn()
    }
    window.tools=(extra=0,split=false)=>{
      const component=slots.entriesOfSlot(name).find(e=>e.options.key==='tool-call').component
      const props={useChat:f=>f({nodes}),renderSlot:(key,value)=>h(slots.entriesOfSlot(key)[0].component,value)}
      const tool=(id,type='collab',turn=3)=>{
        const name=type==='read'?'dsh_plan_readonly.read_only_command':type==='other'?'bash':'dsh_collaboration.dsh_collaborate'
        const result={callId:id,name,isError:type==='error',kind:type==='live'?undefined:'tool-result',
          call:{name,argsRaw:type==='args'?'{"id":1}':'{}'},meta:{stopped:type==='stopped'}}
        const node={key:id,location:{kind:'step',turn:{turn}},data:{root:result}}
        return h('div',{key:id,'data-chat-flow-kind':'tool-call','data-chat-turn':turn},
          h('div',{'data-slot':name},h(component,{...props,node})))
      }
      root.render(h('div',null,...Array.from({length:100+extra},(_,i)=>tool('a'+i,i<40?'read':'collab')),
        split&&h('p',null,'中间的说明'),tool('last'),tool('b','collab',4),
        ...['error','args','live','stopped','other'].map(type=>tool(type,type))))
    }
    window.stop=()=>{root.unmount();for(const off of cleanup)off();return subs.size}
  })
  const raw=page.getByRole('button',{name:/原始调用/u})
  await page.evaluate(()=>window.tools())
  await raw.first().waitFor()
  assert.equal(await raw.count(),107)
  await page.evaluate(()=>window.inputs(true))
  const first=page.getByRole('button',{name:/协作调用 61 次 · 只读查询 40 次/})
  await first.waitFor()
  assert.equal(await raw.count(),5)
  await first.click()
  const button=page.getByRole('button',{name:'原始调用 a60',exact:true})
  await button.click()
  assert.equal(await page.evaluate(()=>window.inspected),'a60')
  await page.evaluate(()=>window.tools(2,true))
  const after=page.getByRole('button',{name:/协作调用 62 次 · 只读查询 40 次/})
  await after.waitFor()
  assert.equal(await after.getAttribute('aria-expanded'),'true')
  await after.click()
  await button.waitFor({state:'hidden'})
  // A late text row splits the open group. Collapsing the first part
  // must leave the original last action open in its independent group.
  assert.equal(await raw.count(),6)
  await page.getByRole('button',{name:'原始调用 last',exact:true}).waitFor()
  await page.getByRole('button',{name:/协作调用 1 次$/,expanded:true}).click()
  await page.getByRole('button',{name:'原始调用 last',exact:true}).waitFor({state:'hidden'})
  assert.equal(await raw.count(),5)
  await page.evaluate(()=>window.inputs(false))
  await button.waitFor()
  assert.equal(await raw.count(),109)
  assert.equal(await page.evaluate(()=>window.stop()),0)
  assert.deepEqual(errors,[])
})

test('0.4.0-rc.1 submit machine and composer chain • native input ownership, draft retention, approvals, progress and exit',chromiumOptions,async t=>{
  const {page,errors}=await setupPage(t)
  // Exercise the pinned state transitions, including the default-send fallback,
  // without loading any credentials, model, workspace service or real shell.
  const conv=execFileSync('tar',['-xOf',archive,'app/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js'],{encoding:'utf8',maxBuffer:4<<20})
  const begin=conv.indexOf('function argsAfter('),end=conv.indexOf('};function ',conv.indexOf('onRelease(){',begin))
  assert.ok(begin>0 && end>begin)
  await page.addScriptTag({content:conv.slice(begin,end+2)+'window.SubmitMachine=SubmitMachine;'})
  await page.evaluate(()=>{
    const {createElement:h,useSyncExternalStore}=libs.react
    const root=libs['react-dom-client'].createRoot(document.querySelector('main'))
    const slots=new libs['@deepseek-ai/dsh-client-ui-slots'].SlotCore()
    const name='conversation.composer',sessionId='here',session={sessionId}
    const list={kind:'list',scope:'session'}
    slots.register({name:'root',children:{
      [name]:{kind:'chain',scope:'session'},'conversation.input.dock':list,'conversation.input.left':list,
      'conversation.input.overlay':list,'sidebar.right.pane.tab':{kind:'keyed',scope:'session'},
    }},()=>null)
    slots.inject=(_,load)=>load()
    const machine=new SubmitMachine(),state={draft:'',draftRev:3,phase:'plain'}
    const shell={actions:{persistDraft(){}},state:{getSnapshot:()=>state},notify:(_,msg)=>{window.notice=msg}}
    const store={subscribe:()=>()=>{},getSnapshot:()=>({items:[{workspaceId:'project',sessionIds:['here','other']}]})}
    const services={workspaces:{list:store},sessions:{scope:()=>({get:()=>({input:{for:()=>shell}})})}}
    const ctx={slots,effect:fn=>fn(),inject:(_,fn)=>fn(ctx),get:name=>services[name],
      sidebarRightTabs:{register(){}},sidebarRight:{openTabIn:(sessionId,kind)=>{window.panel={sessionId,kind}}},
      inputTriggers:{registerSource:trigger=>{window.source=trigger}}}
    libs['@local/dsh-workflows'].apply(ctx)
    slots.register({name:'sidebar.right.pane.tab',key:'dsh-history-snapshot'},()=>null)
    window.addEventListener('dsh-btw-open',e=>{window.focused=e.detail})
    const component=slot=>slots.entriesOfSlot(slot)[0].component
    function View({pendingInteraction}){
      useSyncExternalStore(fn=>slots.subscribe(name,fn),()=>slots.getVersion(name))
      const owner={sessionId,session,pendingInteraction}
      const entries=slots.entriesOfSlot(name)
      const selected=entries.find(e=>e.select(owner)!==null)
      if (entries.some(e=>e.select({...owner,sessionId:'other'})!==null)) throw Error('stole unrelated input')
      return h('div',{'data-conversation-session':sessionId},
        h('div',{style:{display:selected?'none':'block'}},
          h('input',{'aria-label':'原生输入'}),
          h(component('conversation.input.left'),owner),
          h(component('conversation.input.dock'),{...owner,input:{...state}})),
        selected && h(selected.component,{...owner,matched:selected.select(owner)}))
    }
    window.render=pendingInteraction=>root.render(h(View,{pendingInteraction}))
    let bound={binding:null}
    window.submitted=[]
    window.controls=[]
    window.fetch=async(url,opts)=>{
      const request=JSON.parse(opts.body)
      const json=value=>({ok:true,json:async()=>value})
      if (request.action==='workflows/team')return json(bound)
      if (request.action==='workflows/control'){
        const {command,requestId,version}=request
        if(version!==bound.run.version)throw Error('stale control')
        window.controls.push([command,requestId||'',version])
        const done=command==='recheck'
        bound={...bound,run:{...bound.run,version:version+1,phase:done?'completed':command==='pause'?'paused':'running',
          ...(done?{outbox:[],lastVerification:{manual:true,at:Date.now(),attempts:3,missingAnswer:true}}:{})}}
        return json(bound)
      }
      if (request.action==='workflows/exit'){
        bound={binding:null}
        return json({exited:true})
      }
      if(request.action!=='workflows/activate')throw Error(request.action)
      if(window.offline){window.unconfirmed=request;throw Error('网络暂不可用')}
      window.submitted.push(request)
      if(window.refuse)return {...json({error:'预检未通过'}),ok:false,status:409}
      const run={id:'run',version:8,round:1,owner:'here',title:'总师',mode:'architect',phase:'completed',
        text:request.text,skills:{coordinators:[],workers:[],workflows:[]},events:[],outbox:[],
        messages:[],decisions:[],patches:[],dispatches:[{id:'a',title:'校对',phase:'completed',sessionId:'other',task:'fact'}],
        tasks:[{id:'fact',title:'核查材料',checks:[],counted:true,group:'调研',status:'completed'}]}
      bound={binding:{session:'here',workspaceId:'project',mode:'architect',runId:run.id,kind:'owner'},run}
      window.verifyTurn=()=>{
        const item={id:'original',phase:'unknown',dispatchId:'a',sessionId:'other',
          verification:{state:'checking',attempts:2,next:Date.now()+40000,until:Date.now()+800000}}
        bound={...bound,run:{...run,phase:'running',version:run.version+1,outbox:[item]}}
        window.dispatchEvent(new Event('focus'))
      }
      window.designState=(status,version)=>{
        const revision={revision:1,plan:'兼容此前的数据格式',verified:true,decision:'revise',reason:'补充边界测试',reviews:['opinion']}
        const draft=['designing','revising'].includes(status)
        const job={id:'developer',title:'设计开发',phase:status==='awaiting-decision'?'waiting':'running',
          task:'fact',sessionId,readOnly:draft,design:{status,mode:draft?'plan':undefined,versions:[revision]}}
        const next={...run,id:'design-run',version,owner:'other',phase:'running',stopAfter:'调研',
          limits:[{rule:'accept',target:'调研',repairs:2}],
          outbox:[{phase:'sent',sessionId:'other'},{phase:'queued',dispatchId:'later'}],
          reason:status==='blocked'?'LIVE_CATALOG_TIMEOUT':undefined,
          messages:status==='awaiting-decision'?[{id:'approval',kind:'plan',dispatch:job.id,state:'waiting',
            revision:2,text:'请用 read_result 核对全文，使用 decide_plan 批准或退回。'}]:[],
          scopeChanges:[{kept:['fact'],deferred:['later'],reason:'本轮只做第一项',stopAfter:'调研'}],
          tasks:[{...run.tasks[0],checks:[{dispatch:'c',rule:'accept',level:'group',state:'recheck-required',repairsLeft:1}]}],
          dispatches:[job]}
        bound={binding:{session:sessionId,workspaceId:'project',runId:next.id,kind:'worker',dispatch:job.id},run:next}
        window.dispatchEvent(new Event('pageshow'))
      }
      window.workerResult=(verdict,input)=>{
        const checking=!!verdict
        const job={id:'check',sessionId,task:'fact',title:checking?'评审':'校对',
          phase:input?'running':'completed',result:input?undefined:{verdict}}
        const outbox=input?[{id:'in',phase:'sent',dispatchId:job.id,sessionId,input}]:[]
        const next={...run,id:'session-team',version:run.version+1,owner:'other',phase:'running',
          dispatches:[job],outbox}
        bound={binding:{session:sessionId,workspaceId:'project',runId:next.id,kind:'worker',dispatch:job.id},run:next}
        root.render(h('section',null,h(View,{}),h(component('sidebar.right.pane.tab'),{sessionId})))
        window.dispatchEvent(new Event('focus'))
      }
      return json(run)
    }
    window.workbench=()=>{
      const Pane=component('sidebar.right.pane.tab')
      root.render(h('section',null,h(Pane,{sessionId})))
    }
    window.composers=()=>slots.entriesOfSlot(name).length
    window.pick=()=>{
      const {claim}=source.onPick({session,position:'leading',span:{start:0,end:4,draftRev:3}})
      machine.dispatch({type:'claim',claim})
      Object.assign(state,machine.state,{draft:claim.token+'总师模式，完成 A1'})
      window.render()
    }
    window.editClaim=args=>{
      const {claim}=machine
      machine.dispatch({type:'draft-changed',command:claim})
      Object.assign(state,machine.state,{draft:claim.token+args,draftRev:state.draftRev+1})
      window.render()
    }
    window.sendClaim=async()=>{
      const [event]=machine.dispatch({type:'enter',draft:state.draft,attachmentIds:[],occurrences:[],quotes:[]})
      if (event.type!=='begin-submit') throw Error(event.type)
      const outcome=await event.claim.submit(event.args,ctx,[])
      const effects=machine.dispatch({type:'submit-settled',attempt:event.attempt,
        ok:outcome.kind==='success',command:event.claim,outcome})
      if (effects.some(e=>e.type==='commit-draft')) state.draft=''
      Object.assign(state,{claim:undefined},machine.state)
      window.render()
      return [state.phase,state.draft,outcome.kind]
    }
    window.render()
  })
  const native=page.getByLabel('原生输入')
  await native.fill('未发送的原生草稿')
  await page.evaluate(()=>window.pick())
  assert.equal(await page.getByLabel('主控模式').inputValue(),'architect')
  await page.evaluate(()=>{window.refuse=true})
  assert.deepEqual(await page.evaluate(()=>window.sendClaim()),['claimed','/workflow 总师模式，完成 A1','error'])
  await page.getByRole('alert').filter({hasText:'预检未通过'}).waitFor()
  assert.equal(await native.inputValue(),'未发送的原生草稿')
  await page.evaluate(()=>{window.refuse=false;window.offline=true})
  assert.equal((await page.evaluate(()=>window.sendClaim()))[2],'error')
  await page.evaluate(()=>{window.offline=false})
  assert.deepEqual(await page.evaluate(()=>window.sendClaim()),['plain','','success'])
  assert.deepEqual(await page.evaluate(()=>window.unconfirmed),await page.evaluate(()=>window.submitted[1]))
  await page.getByRole('button',{name:'总师 · 已完成'}).waitFor()
  assert.equal(await page.evaluate(()=>window.composers()),0)
  assert.equal(await native.isVisible(),true)
  await page.evaluate(()=>window.render({kind:'approval'}))
  assert.equal(await native.inputValue(),'未发送的原生草稿')
  await native.fill('继续下一轮')
  assert.equal((await page.evaluate(()=>window.submitted)).length,2)
  await page.getByRole('button',{name:'总师 · 已完成'}).click()
  assert.deepEqual(await page.evaluate(()=>window.panel),{sessionId:'here',kind:'dsh-workflows'})
  await page.evaluate(()=>window.workbench())
  await page.getByText('调研',{exact:true}).waitFor()
  await page.getByText('fact · 核查材料',{exact:true}).waitFor()
  await page.getByText('1. 校对 · 已完成',{exact:true}).waitFor()
  for (const base of [14,17,20,22,10,14]) {
    await page.evaluate(px=>document.body.style.setProperty('--dsh-content-font-size',px+'px'),base)
    for (const [selector,size] of [['header strong',15],['header button',12],['section:has(>header)',13]]) {
      const actual=await page.locator(selector).first().evaluate(el=>parseFloat(getComputedStyle(el).fontSize))
      assert.ok(Math.abs(actual-base*size/14)<.01,selector+' at '+base+'px')
    }
    assert.ok(await page.locator('section:has(>header)').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  }
  await page.evaluate(()=>document.body.style.removeProperty('--dsh-content-font-size'))
  assert.equal(await page.getByRole('progressbar').getAttribute('value'),'1')
  await page.evaluate(()=>window.verifyTurn())
  await page.getByText(/已核对 2 次。下次/u).waitFor()
  await page.getByRole('button',{name:'暂停自动恢复'}).click()
  await page.getByText(/自动核对已暂停/u).waitFor()
  await page.getByRole('button',{name:'继续',exact:true}).click()
  await page.getByText(/已核对 2 次。下次/u).waitFor()
  await page.getByRole('button',{name:'立即核对'}).click()
  await page.getByText(/原生回合结束，未交付，已通知主控/u).waitFor()
  assert.deepEqual(await page.evaluate(()=>window.controls),[['pause','',9],['resume','',10],['recheck','original',11]])
  assert.equal(await page.evaluate(()=>window.submitted.length),2)
  await page.getByRole('button',{name:'退出工作流模式'}).click()
  await page.getByText('从主对话开始').waitFor()
  assert.equal(await page.evaluate(()=>window.composers()),0)
  // The worker turn can finish while its review still requires a decision.
  // The native composer and the corresponding job in the workbench must agree.
  for(const [verdict,input,label] of [
    ['return','approval','评审 · 待审批'],['return',null,'评审 · 已退回'],
    ['pass',null,'评审 · 通过'],[null,null,'校对 · 已完成']
  ]){
    await page.evaluate(args=>window.workerResult(...args),[verdict,input])
    await page.getByText('1. '+label,{exact:true}).waitFor()
    assert.equal(await page.getByRole('button',{name:/^(评审|校对) · /}).innerText(),label)
    assert.equal(await native.isVisible(),true)
  }
  let version=10
  for(const [status,label] of [['preparing','设计排队中'],['blocked','受阻'],['designing','设计中'],['awaiting-decision','等待总师审批'],
    ['revising','设计修改中'],['approved','已批准待实施'],['implementing','实施中']]){
    await page.evaluate(values=>window.designState(...values),[status,++version])
    await page.getByText('1. 设计开发 · '+label,{exact:true}).waitFor()
    assert.equal(await page.getByRole('button',{name:'设计开发 · '+label,exact:true}).count(),1)
    assert.equal(await page.getByText('总师 · 已接收，等待回执',{exact:true}).count(),1)
    assert.equal(await page.getByText('协作者排队 1',{exact:true}).count(),1)
    if(status==='blocked')await page.getByText(/实时模型列表多次超时/u).waitFor()
    if(status==='awaiting-decision'){
      await page.getByText('fact · 设计开发 · 方案第 2 版已提交',{exact:true}).first().waitFor()
      assert.equal(await page.getByText(/decide_plan/).count(),0)
      await page.getByText('查看原始协作消息').first().click()
      await page.getByText(/decide_plan/).waitFor()
    }
    assert.equal(await page.getByText('基础写权限未生效').count(),Number(['designing','revising'].includes(status)))
    assert.equal(await native.isVisible(),true)
    assert.equal(await page.getByText('原生 Plan · 只读',{exact:true}).count(),Number(['designing','revising'].includes(status)))
    assert.equal(await page.getByRole('button',{name:'设计开发 · '+label,exact:true}).getByText('Plan 只读',{exact:true}).count(),
      Number(['designing','revising'].includes(status)))
  }
  await page.getByText('方案第 1 版 · 已退回 · 独立评议 1 份',{exact:true}).click()
  await page.getByText('兼容此前的数据格式',{exact:true}).waitFor()
  await page.getByText('总师决定　补充边界测试',{exact:true}).waitFor()
  await page.getByText('计划调整 · 1 次',{exact:true}).click()
  await page.getByText('延期　later',{exact:true}).waitFor()
  await page.getByText(/待独立复验 · 剩余返工 1 次/u).waitFor()
  assert.deepEqual(errors,[])
})

test('owner status survives late membership, hidden Guest startup and a workspace change during refresh',chromiumOptions,async t=>{
  const {page,errors}=await setupPage(t)
  await page.evaluate(()=>{
    const {createElement:h}=libs.react
    const slots=new libs['@deepseek-ai/dsh-client-ui-slots'].SlotCore()
    const list={kind:'list',scope:'session'},name='conversation.input.left'
    slots.register({name:'root',children:{[name]:list,'conversation.input.dock':list,
      'conversation.input.overlay':list,'sidebar.right.pane.tab':{kind:'keyed',scope:'session'}}},()=>null)
    slots.inject=(_,load)=>load()
    let items=[]
    const listeners=new Set(),root=libs['react-dom-client'].createRoot(document.querySelector('main'))
    // Host WorkspaceSource is the controller model. Its methods read instance state.
    const store={
      listeners,
      getSnapshot:()=>({items}),
      subscribe(fn){this.listeners.add(fn);return ()=>this.listeners.delete(fn)}
    }
    window.membership=(...ids)=>{
      items=ids.map(workspaceId=>({workspaceId,sessionIds:['owner']}))
      for(const fn of listeners)fn()
    }
    window.dispose=()=>{root.unmount();return listeners.size}
    const ctx={slots,get:key=>key==='workspaces'?{list:store}:undefined,effect:fn=>fn(),inject:(_,fn)=>fn(ctx),
      sidebarRightTabs:{register(){}},sidebarRight:{openTabIn:id=>{window.opened=id}},
      inputTriggers:{registerSource(){}}}
    window.calls=[]
    Object.defineProperty(document,'hidden',{get:()=>true,configurable:true})
    window.fetch=async(url,opts)=>{
      const {workspaceId,sessionId,action}=JSON.parse(opts.body)
      calls.push([workspaceId,action])
      if(workspaceId==='old')await new Promise(resolve=>{window.reply=resolve})
      const run={id:'run',version:4,owner:sessionId,title:'总师',phase:'blocked',mode:'architect',
        round:1,dispatches:[],tasks:[{counted:true,status:'completed'},{counted:true},{counted:false}]}
      return {ok:true,json:async()=>({binding:{workspaceId,session:sessionId,runId:run.id},run})}
    }
    libs['@local/dsh-workflows'].apply(ctx)
    const Monitor=slots.entriesOfSlot(name).find(e=>e.options.id==='workflows-monitor').component
    root.render(h('div',{'data-conversation-session':'owner'},h(Monitor,{sessionId:'owner'})))
    window.ready=()=>listeners.size>0
  })
  await page.waitForFunction(()=>window.ready())
  await page.evaluate(()=>membership('old'))
  await page.waitForFunction(()=>!!window.reply)
  await page.evaluate(()=>membership('old','new'))
  await page.waitForFunction(()=>document.querySelector('[title^="打开工作流"]')===null)
  await page.evaluate(()=>reply())
  await page.evaluate(()=>membership('new'))
  const button=page.getByRole('button',{name:'总师 · 受阻 1/2',exact:true})
  await button.click()
  assert.equal(await page.evaluate(()=>window.opened),'owner')
  await page.evaluate(()=>membership())
  await button.waitFor({state:'detached'})
  const calls=await page.evaluate(()=>window.calls)
  assert.equal(calls[0][0],'old')
  assert.ok(calls.slice(1).length && calls.slice(1).every(([id])=>id==='new'))
  assert.ok(calls.every(([,action])=>action==='workflows/team'))
  assert.equal(await page.evaluate(()=>window.dispose()),0)
  assert.deepEqual(errors,[])
})

test('owner follow-ups keep 8/8 visible while controls and history follow the actual round',chromiumOptions,async t=>{
  const {page,errors}=await setupPage(t)
  await page.evaluate(()=>{
    const {createElement:h}=libs.react
    const slots=new libs['@deepseek-ai/dsh-client-ui-slots'].SlotCore()
    const list={kind:'list',scope:'session'},name='conversation.input.left',pane='sidebar.right.pane.tab'
    slots.register({name:'root',children:{[name]:list,'conversation.input.dock':list,
      'conversation.input.overlay':list,[pane]:{kind:'keyed',scope:'session'}}},()=>null)
    slots.inject=(_,load)=>load()
    const store={subscribe:()=>()=>{},getSnapshot:()=>({items:[{workspaceId:'project',sessionIds:['owner']}]})}
    const ctx={slots,get:key=>key==='workspaces'?{list:store}:undefined,effect:fn=>fn(),inject:(_,fn)=>fn(ctx),
      sidebarRightTabs:{register(){}},sidebarRight:{openTabIn(){}},inputTriggers:{registerSource(){}}}
    const base={owner:'owner',title:'总师',mode:'architect',skills:{workflows:[],workers:[]},
      dispatches:[],events:[],outbox:[],messages:[],decisions:[],patches:[],tasks:[],createdAt:Date.now()}
    const prior={...base,id:'project-run',version:900,round:1,text:'完成计划',workflow:'plan',phase:'completed',
      tasks:Array.from({length:8},(_,i)=>({id:'L'+i,title:'阶段 '+i,checks:[],counted:true,status:'completed'}))}
    let run={...base,id:'follow-up',previous:prior.id,version:1,round:2,text:'做了哪些决策？',phase:'running',
      outbox:[{id:'delivery',phase:'sent',sessionId:'owner',input:'question'}]}
    const binding={session:'owner',workspaceId:'project',runId:run.id,kind:'owner'}
    const followUp=()=>({binding,run,displayRun:prior})
    window.block=()=>{
      run={...run,version:2,phase:'blocked',outbox:[{id:'delivery',phase:'unknown',sessionId:'owner'}]}
      window.dispatchEvent(new Event('focus'))
    }
    window.newTask=()=>{
      run={...base,id:'next',round:3,previous:binding.runId,text:'新任务',version:4,phase:'running',
        workflow:'plan',tasks:[{...prior.tasks[0],title:'新任务',status:'running'}]}
      binding.runId=run.id
      window.dispatchEvent(new Event('focus'))
    }
    window.operations=[]
    window.fetch=async(_,opts)=>{
      const {action,command,requestId,runId,version}=JSON.parse(opts.body)
      const json=data=>({ok:true,json:async()=>data})
      if(action==='workflows/list')return json({runs:[run,prior]})
      if(action==='workflows/team')return json(!run?{binding:null}:runId===prior.id?{binding,run:prior}:followUp())
      operations.push([action,command,runId,version,requestId||''])
      if(action==='workflows/exit'){run=null;return json({exited:true})}
      run={...run,version:3,phase:'completed',outbox:[]}
      return json(followUp())
    }
    libs['@local/dsh-workflows'].apply(ctx)
    const Monitor=slots.entriesOfSlot(name).find(e=>e.options.id==='workflows-monitor').component
    const Pane=slots.entriesOfSlot(pane)[0].component
    const root=libs['react-dom-client'].createRoot(document.querySelector('main'))
    root.render(h('div',{'data-conversation-session':'owner'},h(Monitor,{sessionId:'owner'}),h(Pane,{sessionId:'owner'})))
  })
  const button=name=>page.getByRole('button',{name,exact:true})
  const completed=page.getByText('目标完成 8 / 8',{exact:true})
  await button('总师 · 待回答').waitFor()
  await page.getByText('请在当前会话处理',{exact:false}).waitFor()
  await completed.waitFor()
  await page.getByText('本轮指令',{exact:true}).last().click()
  await page.evaluate(()=>window.block())
  await button('总师 · 受阻').waitFor()
  await completed.waitFor()
  assert.equal(await button('退出工作流模式').count(),0)
  await button('重新核对').click()
  await button('总师 · 已完成 8/8').waitFor()
  await completed.waitFor()
  await page.getByText('完成计划',{exact:true}).waitFor()
  await page.getByText('L7 · 阶段 7',{exact:true}).waitFor()
  assert.equal(await page.getByRole('progressbar').getAttribute('max'),'8')
  assert.equal(await button('停止本轮').count(),0)
  await button('历史').click()
  await page.getByText('总师 · 第 2 轮 · 已完成',{exact:true}).click()
  await page.getByText('历史工作流',{exact:true}).waitFor()
  assert.equal(await completed.count(),0)
  assert.equal(await button('退出工作流模式').count(),0)
  await button('返回当前会话').click()
  await completed.waitFor()
  await button('退出工作流模式').click()
  await page.getByText('从主对话开始').waitFor()
  await page.evaluate(()=>window.newTask())
  await button('总师 · 进行中 0/1').waitFor()
  await page.getByText('L0 · 新任务',{exact:true}).waitFor()
  assert.equal(await completed.count(),0)
  assert.deepEqual(await page.evaluate(()=>window.operations),[
    ['workflows/control','recheck','follow-up',2,'delivery'],['workflows/exit','exit','follow-up',3,'']])
  assert.deepEqual(errors,[])
})
