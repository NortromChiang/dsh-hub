// Replay rc.4 slot election and a paged, streaming conversation without a Host or model.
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

const {DSH_WF_RC4_ARCHIVE:archive,DSH_CODINGNS_MODULES:modules,WORKFLOW_PLAYWRIGHT:playwright}=process.env
const executablePath=process.env.WORKFLOW_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const chromiumOptions={
  skip:[archive,modules,playwright,executablePath].every(path=>path && existsSync(path)) ? false :
    'requires the pinned rc.4 archive, Codingns dependencies, Playwright and Chrome',
  timeout:35000,
}
async function setupPage(t) {
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'),
    '5e0ca30a34548a01a9c8cbb0203a957ffd1d36269a93996251d4c2aecaca2a54')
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

test('rc.4 chat • late renderer, history backfill, streamed receipt and native controls',chromiumOptions,async t=>{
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

test('rc.4 submit machine and composer chain • lead takeover, approvals, drafts, follow-up and exit',chromiumOptions,async t=>{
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
    let bound={lead:null,run:null}
    window.running=()=>{bound={...bound,run:{...bound.run,phase:'running'}}}
    window.submitted=[]
    window.fetch=async(url,opts)=>{
      const request=JSON.parse(opts.body)
      const json=value=>({ok:true,json:async()=>value})
      if (request.action==='workflows/lead') return json(bound)
      if (request.action!=='workflows/submit') throw Error(request.action)
      if (window.offline) {
        window.unconfirmed=request
        throw Error('网络暂不可用')
      }
      window.submitted.push(request)
      if (window.refuse) return {...json({error:'计划路径有误'}),ok:false,status:409}
      if (request.text==='退出工作流模式'){
        bound={lead:null,run:null}
        return json({...bound,kind:'exit',message:'已退出工作流模式'})
      }
      if (request.text==='停止本轮'){
        bound={...bound,run:{...bound.run,phase:'cancelled'}}
        return json({...bound,kind:'control',message:'本轮已停止'})
      }
      const round=(bound.lead?.round??0)+1,runId='run'+round
      bound={lead:{sessionId,mode:'architect',version:round,round,runId},
        run:{id:runId,workspaceId:'project',mode:'architect',ownerSessionId:sessionId,
          leadId:'lead',execution:'native',phase:'completed',round,sessions:[]}}
      return json({...bound,kind:'start',message:'已接收第'+round+'轮'})
    }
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
  const native=page.getByLabel('原生输入'),editor=page.getByLabel('工作流指令')
  await native.fill('未发送的原生草稿')
  await page.evaluate(()=>window.pick())
  await page.getByLabel('工作流验收预设').selectOption('terra')
  await page.evaluate(()=>{window.refuse=true})
  assert.deepEqual(await page.evaluate(()=>window.sendClaim()),['claimed','/workflow 总师模式，完成 A1','error'])
  await native.waitFor()
  const alert=page.getByRole('alert')
  await alert.filter({hasText:'计划路径有误'}).waitFor()
  assert.equal(await page.getByLabel('工作流验收预设').inputValue(),'terra')
  await page.evaluate(()=>window.editClaim(''))
  await alert.waitFor({state:'detached'})
  assert.deepEqual(await page.evaluate(()=>window.sendClaim()),['claimed','/workflow ','error'])
  await alert.filter({hasText:'请在 /workflow 后输入任务'}).waitFor()
  await page.getByLabel('工作流验收预设').selectOption('false')
  await alert.waitFor({state:'detached'})
  await page.getByLabel('工作流验收预设').selectOption('terra')
  await page.evaluate(()=>window.editClaim('总师模式，完成 A1'))
  await alert.waitFor({state:'detached'})
  assert.equal((await page.evaluate(()=>window.submitted)).length,1)
  await page.evaluate(()=>{window.refuse=false;window.offline=true})
  assert.deepEqual(await page.evaluate(()=>window.sendClaim()),['claimed','/workflow 总师模式，完成 A1','error'])
  await alert.filter({hasText:'网络暂不可用'}).waitFor()
  await page.getByText('上次提交未确认，请用原文重试。').waitFor()
  assert.ok(await page.getByLabel('工作流验收预设').isDisabled())
  await page.evaluate(()=>{window.offline=false})
  assert.deepEqual(await page.evaluate(()=>window.sendClaim()),['plain','','success'])
  assert.deepEqual(await page.evaluate(()=>window.unconfirmed),await page.evaluate(()=>window.submitted[1]))
  await editor.waitFor()
  assert.equal(await alert.count(),0)
  assert.equal(await native.isVisible(),false)
  assert.equal(await page.evaluate(()=>window.panel),undefined)
  await editor.fill('草稿')
  await page.evaluate(()=>window.render({kind:'approval'}))
  await native.waitFor()
  assert.equal(await native.inputValue(),'未发送的原生草稿')
  await page.evaluate(()=>window.render())
  await editor.waitFor()
  assert.equal(await editor.inputValue(),'草稿')
  await editor.dispatchEvent('keydown',{key:'Enter',isComposing:true})
  await editor.press('Shift+Enter')
  assert.equal((await page.evaluate(()=>window.submitted)).length,2)
  const follow='继续完成 docs/plan/test.md 的 L1a、L1b 两个子任务\n评审与验收保持默认'
  await editor.fill(follow)
  await page.evaluate(()=>{window.refuse=true})
  await editor.press('Enter')
  await page.getByRole('alert').getByText('计划路径有误').waitFor()
  assert.equal(await editor.inputValue(),follow)
  await page.evaluate(()=>{window.refuse=false})
  await page.getByRole('button',{name:'发送',exact:true}).click()
  await page.getByText('已接收第2轮').waitFor()
  const sent=await page.evaluate(()=>window.submitted)
  assert.equal(sent.length,4)
  assert.equal(sent[1].trial,'terra')
  assert.equal(sent[3].trial,undefined)
  assert.equal(sent[3].runId,'run1')
  assert.equal(sent[3].leadVersion,1)
  assert.equal(sent[3].text,follow)
  assert.equal(await editor.inputValue(),'')
  assert.ok(await editor.evaluate(el=>el.closest('section').scrollWidth<=el.closest('section').clientWidth+1))
  await page.getByText('总师模式',{exact:true}).waitFor()
  await editor.fill('暂存中的要求')
  await page.getByRole('button',{name:'/btw 侧聊'}).click()
  assert.equal(await editor.inputValue(),'暂存中的要求')
  assert.deepEqual(await page.evaluate(()=>window.panel),{sessionId:'here',kind:'dsh-history-snapshot'})
  assert.equal(await page.evaluate(()=>window.focused),'here')
  await editor.fill('/other A1')
  await editor.press('Enter')
  await page.getByText(/工作流模式下仅支持/).waitFor()
  await editor.fill('/btw')
  await editor.press('Enter')
  assert.equal(await editor.inputValue(),'')
  assert.equal((await page.evaluate(()=>window.submitted)).length,4)
  await page.evaluate(()=>window.running())
  const click=async name=>page.getByRole('button',{name,exact:true}).click()
  await click('刷新')
  await editor.fill('保留空行')
  await click('补充要求')
  assert.equal(await editor.inputValue(),'补充要求　保留空行')
  await click('停止本轮')
  assert.equal((await page.evaluate(()=>window.submitted)).length,4)
  await click('确认停止本轮')
  await page.getByText('本轮已停止').waitFor()
  assert.equal((await page.evaluate(()=>window.submitted)).at(-1).text,'停止本轮')
  assert.equal(await editor.inputValue(),'补充要求　保留空行')
  await editor.fill('')
  await page.getByRole('button',{name:'退出工作流模式'}).click()
  await native.waitFor()
  assert.equal(await native.inputValue(),'未发送的原生草稿')
  assert.equal(await page.evaluate(()=>window.notice),'已退出工作流模式')
  assert.deepEqual(errors,[])
})
