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
test('rc.4 chat • late renderer, history backfill, streamed receipt and native controls',{
  skip:[archive,modules,playwright,executablePath].every(path=>path && existsSync(path)) ? false :
    'requires the pinned rc.4 archive, Codingns dependencies, Playwright and Chrome',
  timeout:35000,
},async t=>{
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
  const draft=normalize({text:'核对 A1 的 <img> 输出'})
  const prompt=nativePrompt(makeRun({draft,execution:'native',plan:'A1'}))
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
    const assistant=({node,renderSlot})=>h('article',null,renderSlot(body),h('span',null,node.data.blocks.map(b=>b.text)))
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
      const data={turn:4,status,blocks:[{kind:'text',text}],finalNode:{seq:8}}
      root.render(h('div',null,h(component('user'),{...props,node:{data:user,key:'task'}}),
        h(component('assistant-step'),{...props,node:{data,key:'answer'},groupPart,
          useChat:select=>select({nodes}),useTurnData:()=>closing && {closing:{finalNode:{seq:closing}}}})))
    }
    window.override=()=>{window.restore=slots.register({name,key:'assistant-step',priority:-100},
      ({node})=>h('article',null,'翻译 ',node.data.blocks.map(b=>b.text)))}
    window.dispose=()=>{root.unmount();for (const off of clean) off();return slots.entries(name).length}
  },prompt)
  const show=(...args)=>page.evaluate(args=>window.render(...args),args)
  const main=page.locator('main'),summary=label=>page.locator('summary').filter({hasText:label})
  await show(raw)
  await summary('工作流原文').waitFor()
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
  assert.match(await main.innerText(),/安排 A1/)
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
  await show(raw)
  await summary('工作流回执').waitFor()
  await page.evaluate(()=>window.inputs('普通追问'))
  await summary('工作流回执').waitFor({state:'detached'})
  assert.ok((await main.innerText()).includes(raw))
  assert.equal(await page.evaluate(()=>window.dispose()),2)
  assert.deepEqual(errors,[])
})
