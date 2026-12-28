// Offline browser check. No DSH profile, SSH, CLI or model is required.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join,resolve} from 'node:path'
import {defaultDraft,normalize} from '../src/plan.mjs'

const project=process.cwd()
const playwright=process.env.WORKFLOW_PLAYWRIGHT || resolve(project,'_tmp/dsh-runtime/f1/node_modules/playwright-core/index.mjs')
const executablePath=process.env.WORKFLOW_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const enabled=existsSync(playwright)&&existsSync(executablePath)
const scratch=resolve(process.env.TMPDIR || resolve(project,'_tmp'),'wf-native/ui')
test('offline Chromium pane • preview, gated launch, read-only role records, control and evidence',{
  skip:enabled ? false : 'requires WORKFLOW_PLAYWRIGHT and WORKFLOW_CHROME for desktop checks',timeout:45000,
},async t=>{
  const {chromium}=await import(playwright)
  mkdirSync(scratch,{recursive:true})
  const browser=await chromium.launch({executablePath,headless:true,env:{...process.env,TMPDIR:scratch},args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:440,height:852}})
  page.setDefaultTimeout(2800)
  const errors=[],requests=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route(/^https?:/,r=>r.abort())
  let draft=defaultDraft(),blocked=true,run=null,race=false
  const origin={workspaceId:'isolated',sessionId:'owner'}
  const rpc=(method,args)=>{
    assert.equal(args.workspaceId,origin.workspaceId)
    assert.equal(args.sessionId,origin.sessionId)
    requests.push({method,args})
    if (method==='workflows/draft') return {draft}
    if (method==='workflows/saveDraft') return {draft:draft=normalize(args.draft)}
    if (method==='workflows/list') return {runs:[run].filter(Boolean)}
    if (method==='workflows/preview') return {draft:normalize(args.draft),ready:!blocked,previewId:'preview',execution:blocked?'blocked':'isolated',issues:blocked?['受管会话尚未就绪']:[]}
    if (method==='workflows/start') {
      assert.equal(args.previewId,'preview')
      run={...args.draft,id:'W8',workspaceId:args.workspaceId,ownerSessionId:'owner',version:1,execution:'isolated',
        phase:'running',title:'CSV 汇总',stages:[{id:'A',status:'running',tasks:[{id:'A1',revision:1,status:'submitted'}]}],
        sessions:[{id:'R1',taskId:'A1',role:'review',title:'A1 评审',status:'running',transcript:[{role:'review',text:'<img src=x onerror=alert()> 脱敏样本'}]}],
        evidence:[{role:'review',ok:true,exitCode:0,summary:'检查通过',path:'sample.csv',hash:'123'}],
        current:{role:'review',taskId:'A1',stageId:'A'},decisions:[],events:[]}
      return {run}
    }
    if (method==='workflows/control') {
      assert.equal(args.runId,run.id)
      if (race) {race=false;run.version++}
      if (args.version!==run.version) throw Error('指令版本已过期')
      if (args.command==='pause') run.phase='paused'
      if (args.command==='resume') run.phase='running'
      if (args.command==='stopAfter') run.stopAfter=args.target
      if (args.command==='reject') {
        assert.equal(args.requestId,'approval')
        assert.equal(args.text,'重写边界用例')
        run.pending=null
        run.phase='running'
      }
      run.version++
      return {run}
    }
    if (method==='workflows/get') return {run}
    throw Error('Unexpected request')
  }
  await page.exposeFunction('workflowRpc',rpc)
  await page.setContent('<body style="margin:0;color:#182836"><div id="pane" style="height:100vh"></div></body>')
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  await page.evaluate(opts=>{
    window.ui=window.DSHWorkflows.mount(document.getElementById('pane'),{...opts,rpc:window.workflowRpc})
  },origin)
  const button=name=>page.getByRole('button',{name,exact:true}).first()
  const click=name=>button(name).click()
  const shot=async name=>{if (process.env.WORKFLOW_SCREENSHOTS) await page.screenshot({path:join(scratch,name+'.png')})}
  const fit=async()=>assert.ok(await page.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await click('调度模式')
  for (const base of [14,17,20,22,10,14]) {
    await page.evaluate(px=>document.body.style.setProperty('--dsh-content-font-size',px+'px'),base)
    const actual=await button('调度模式').evaluate(el=>parseFloat(getComputedStyle(el).fontSize))
    assert.ok(Math.abs(actual-base*13/14)<.01,'shadow button at '+base+'px')
    await fit()
  }
  await page.evaluate(()=>document.body.style.removeProperty('--dsh-content-font-size'))
  const policy=page.getByText(/每项任务、每个阶段各可返工一次/)
  await policy.waitFor()
  await page.getByText(/任务在评审通过或修复后停/).waitFor()
  await click('总师模式')
  await policy.waitFor()
  await page.getByText(/总师逐项裁决。开发只修复采纳项/).waitFor()
  await page.getByText(/任务在评审通过、总师裁定放行或修复后停/).waitFor()
  await click('调度模式')
  assert.equal(await page.getByText(/总师逐项裁决/).count(),0)
  const panel=page.locator('summary').filter({hasText:'调度员'})
  const dispatcher=key=>page.locator('[name=dispatcher-'+key+']')
  const choose=provider=>dispatcher('provider').selectOption(provider)
  const values=()=>Promise.all(['model','effort','account'].map(key=>dispatcher(key).inputValue()))
  await panel.click()
  await dispatcher('account').fill('deep-ref')
  await choose('agy')
  assert.deepEqual(await values(),['Gemini Neon','xhigh',''])
  assert.match(await panel.innerText(),/Gemini Neon · xhigh/)
  await dispatcher('model').fill('custom-agy')
  await dispatcher('effort').fill('low')
  await dispatcher('account').fill('agy-ref')
  await choose('api')
  assert.deepEqual(await values(),['','',''])
  await click('预检并确认')
  await page.getByRole('alert').filter({hasText:'调度员使用独立 API，请填写模型和思考档位'}).waitFor()
  assert.equal(requests.some(r=>r.method==='workflows/preview'),false)
  await choose('agy')
  assert.deepEqual(await values(),['custom-agy','low','agy-ref'])
  await click('恢复调度员默认值')
  assert.deepEqual(await values(),['DeepSeek V4.1 Flash','max','deep-ref'])
  await choose('agy')
  await panel.click()
  await page.locator('summary').filter({hasText:'验收'}).click()
  await page.locator('[name=accept-model]').fill('GPT-6.2 Sol')
  await click('保存草案')
  await page.getByText(/已将草案/).waitFor()
  assert.deepEqual(draft.roles.dispatcher,{provider:'agy',model:'custom-agy',effort:'low',account:'agy-ref'})
  assert.doesNotMatch(JSON.stringify(requests.at(-1).args.draft),/deep-ref|providerChoices/)
  assert.equal(draft.roles.accept.model,'GPT-6.2 Sol')
  await click('恢复验收默认值')
  await page.locator('summary').filter({hasText:'验收'}).click()
  await page.locator('[name=text]').fill('编写 CSV 汇总')
  await page.locator('[name=tasks]').fill('A1 A2 | B1')
  await fit()
  await shot('draft')
  await click('预检并确认')
  await page.getByText('受管会话尚未就绪').waitFor()
  assert.equal(await button('启动工作流').isDisabled(),true)
  await click('返回修改')
  blocked=false
  await click('预检并确认')
  await button('启动隔离演练').waitFor()
  await policy.waitFor()
  await page.getByText(/修复后直接推进，不再复审或复验/).waitFor()
  await fit()
  await shot('preview')
  await click('启动隔离演练')
  await button('立即暂停').waitFor()
  assert.equal(run.roles.accept.model,'GPT-6.3 Astra')
  assert.equal(run.mode,'dispatcher')
  // Old journal entries keep the rules under which they were launched.
  assert.equal(await page.locator('[name=target] option[value=A1]').textContent(),'A1 评审通过后')
  await fit()
  await shot('run')
  await click('评审 · 进行中')
  await page.getByText(/脱敏样本/).waitFor()
  assert.equal(await page.locator('img, textarea,input,select').count(),0)
  assert.equal(await button('立即暂停').count(),0)
  await click('回到调度员会话')
  await page.locator('[name=target]').selectOption('A')
  await click('应用')
  await page.getByText('下一停点　A',{exact:true}).waitFor()
  assert.equal(run.stopAfter,'A')
  run.version++ // a new receipt must not prevent a pause
  await click('立即暂停')
  await click('继续')
  await button('立即暂停').waitFor()
  race=true // a newer operation between get and control must still be rejected
  await click('立即暂停')
  await page.getByText(/停机指令尚未确认/).waitFor()
  assert.equal(run.phase,'running')
  assert.equal(requests.filter(x=>x.args.command==='pause').length,2)
  run.phase='waiting'
  run.pending={kind:'approval',id:'approval',taskId:'A1',text:'请核实'}
  await click('刷新')
  await page.locator('[name=revision]').fill('重写边界用例')
  assert.equal(await button('同意计划').isDisabled(),true)
  await click('退回修改')
  await page.getByText(/确认 A1 的计划/).waitFor({state:'hidden'})
  await page.locator('summary').filter({hasText:'检查证据'}).click()
  await page.getByText('退出码 0').waitFor()
  await page.setViewportSize({width:300,height:680})
  await fit()
  await shot('compact')
  await page.evaluate(()=>window.ui.destroy())
  assert.deepEqual(errors,[])
})


test('offline native-session contract • origin, controller, child, interference and explicit retry',{
  skip:enabled ? false : 'requires WORKFLOW_PLAYWRIGHT and WORKFLOW_CHROME for desktop checks',timeout:45000,
},async t=>{
  const {chromium}=await import(playwright)
  mkdirSync(scratch,{recursive:true})
  const browser=await chromium.launch({executablePath,headless:true,env:{...process.env,TMPDIR:scratch},args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:395,height:815}})
  page.setDefaultTimeout(3200)
  const errors=[],controls=[],opens=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route(/^https?:/,r=>r.abort())
  await page.setContent('<body style="margin:0;color:#182836"><div id="pane" style="height:100vh"></div></body>')
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  let run,prior,armRace=false
  await page.exposeFunction('visit',(id,runId)=>{opens.push([id,runId])})
  await page.exposeFunction('workflowRpc',(method,p)=>{
    assert.equal(p.workspaceId,'work')
    if (method==='workflows/list') return {runs:[prior,run].filter(Boolean)}
    if (method==='workflows/get') return {run:prior && prior.id===p.runId ? prior : run}
    if (method==='workflows/draft') return {draft:defaultDraft()}
    if (method==='workflows/preview') return {draft:normalize(p.draft),issues:[],execution:'native',ready:true,previewId:'P'}
    if (method==='workflows/start') {
      assert.equal(p.previewId,'P')
      assert.equal(p.draft.roles.dispatcher.model,'gemini-4-hydrogen')
      assert.equal(p.draft.roles.accept.model,'gpt-6.1-terra')
      run={...p.draft,workspaceId:'work',id:'run',execution:'native',phase:'running',version:4,revision:1,
        originSessionId:p.sessionId,ownerSessionId:'lead',title:'求和任务',current:{stageId:'A',taskId:'A1',role:'design'},
        sessions:[{id:'lead',role:'dispatcher',title:'调度员',status:'done',transcript:[]},
          {id:'dev',role:'design',title:'A1 设计开发',taskId:'A1',stageId:'A',status:'active',transcript:[{role:'design',text:'计划明细'}]}],
        stages:[{id:'A',tasks:[{id:'A1',status:'design'}],status:'running'}]}
      return {run}
    }
    if (method==='workflows/control') {
      assert.ok(['lead','origin'].includes(p.sessionId))
      controls.push(p)
      if (armRace) {run.version++;armRace=false}
      if (p.version!==run.version) throw Error('控制版本过期')
      if (p.command==='recheck') {
        assert.equal(p.confirm,true)
        assert.ok(p.text.trim())
        run.phase='running'
        run.interference=''
      }
      if (p.command==='stopAfter') run.stopAfter=p.target
      run.version++
      return {run}
    }
    throw Error('Unexpected request')
  })
  const mount=(id,current)=>page.evaluate(({sessionId,current})=>{
    window.ui?.destroy()
    window.ui=window.DSHWorkflows.mount(document.querySelector('#pane'),{
      workspaceId:'work',sessionId,rpc:window.workflowRpc,discover:true,current:()=>current,
      openSession:(id,runId)=>window.visit(id,runId),
    })
  },{sessionId:id,current})
  const button=name=>page.getByRole('button',{name,exact:true}).first()
  const click=name=>button(name).click()
  const snapshot=async name=>{if (process.env.WORKFLOW_SCREENSHOTS) await page.screenshot({path:join(scratch,name+'.png')})}
  await mount('origin')
  await page.locator('[name=text]').fill('求和任务 A1')
  await click('本次验收预设')
  await click('调度模式')
  assert.equal(await button('保存草案').count(),0)
  await click('预检并确认')
  await page.getByText(/原生任务/).waitFor()
  await snapshot('native-preview')
  await click('启动工作流')
  await button('立即暂停').waitFor()
  assert.deepEqual(opens,[['lead','run']])
  await page.locator('[name=target]').selectOption('A1')
  await click('应用')
  await page.getByText('下一停点　A1',{exact:true}).waitFor()
  assert.equal(controls.length,1)
  await snapshot('native-origin')
  await click('打开设计任务')
  await page.waitForFunction(()=>!!window.ui)
  assert.deepEqual(opens.at(-1),['dev','run'])
  await mount('dev')
  await button('查看当前任务记录').waitFor()
  await page.getByText(/当前为设计任务。/).waitFor()
  run.current.role='develop'
  run.stages[0].tasks[0].status='develop'
  run.version++
  await click('刷新')
  await page.getByText(/当前为开发任务。/).waitFor()
  assert.equal(await page.getByText(/当前为设计任务。/).count(),0)
  await button('开发 · 进行中').waitFor()
  await page.getByText('开发 · 开发中',{exact:true}).waitFor()
  assert.equal(await button('立即暂停').count(),0)
  assert.equal(await page.getByText(/只读/).count(),0)
  await click('查看当前任务记录')
  await page.getByText('计划明细').waitFor()
  await page.getByText('A1 设计开发 · 当前开发',{exact:true}).waitFor()
  assert.equal(await page.locator('.bubble small').first().textContent(),'设计')
  await snapshot('native-role')
  await click('打开调度员会话')
  await page.waitForFunction(()=>!!window.ui)
  assert.deepEqual(opens.at(-1),['lead','run'])
  await mount('lead')
  await button('打开开发任务').waitFor()
  assert.equal(await button('打开设计任务').count(),0)
  await click('开发 · 进行中')
  await page.getByText('A1 设计开发 · 当前开发',{exact:true}).waitFor()
  await button('打开开发任务').waitFor()
  run.sessions[1].status='done'
  run.phase='blocked'
  run.interference='检测到 A1 在其他窗口修改'
  run.version++
  await mount('lead')
  await page.getByText(run.interference).waitFor()
  await button('打开设计开发任务').waitFor()
  const retry='确认重试当前步骤'
  assert.equal(await button(retry).isDisabled(),true)
  await page.locator('[name=verification]').fill('无重复写入')
  assert.equal(await button(retry).isDisabled(),true)
  await page.locator('[name=confirmRecheck]').check()
  await snapshot('native-blocked')
  armRace=true
  await click(retry)
  await page.getByText(/控制版本过期/).waitFor()
  assert.equal(controls.length,2)
  assert.equal(await button(retry).isDisabled(),true)
  await click('刷新')
  await page.locator('[name=verification]').fill('已核实新版本')
  await page.locator('[name=confirmRecheck]').check()
  await click(retry)
  await button('立即暂停').waitFor()
  assert.equal(controls.length,3)
  assert.equal(controls.at(-1).text,'已核实新版本')
  await click('运行记录')
  await click('打开草案')
  assert.equal(await page.locator('[name=accept-model]').inputValue(),'GPT-6.3 Astra')
  prior={...run,leadId:'L',phase:'completed',round:1,rawInput:'/workflow 求和任务 A1'}
  run={...prior,id:'later',round:2,rawInput:'继续完成 A2  \n验收保持默认',previousRunId:prior.id}
  await mount('lead',run.id)
  await button('查看上一轮').waitFor()
  assert.equal(await page.locator('details[open] .message').first().textContent(),run.rawInput)
  await click('查看上一轮')
  await page.getByText(prior.rawInput).waitFor()
  assert.equal(await button('提交复盘问题').count(),0)
  await click('返回当前工作流')
  await page.getByText(/本轮已结束。可在主输入框追问/).waitFor()
  assert.equal(controls.length,3)
  await page.evaluate(()=>window.ui.destroy())
  assert.deepEqual(errors,[])
})

test('edited GPT assignments follow the text until a role is manually changed, including after remount',{
  skip:enabled ? false : 'requires WORKFLOW_PLAYWRIGHT and WORKFLOW_CHROME for desktop checks',timeout:45000,
},async t=>{
  const {chromium}=await import(playwright)
  mkdirSync(scratch,{recursive:true})
  const browser=await chromium.launch({executablePath,headless:true,env:{...process.env,TMPDIR:scratch},args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(2800)
  await page.route(/^https?:/,r=>r.abort())
  const saved=defaultDraft(), previews=[], errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  saved.roles.review.account='review-ref'
  saved.roles.accept.account='accept-ref'
  await page.exposeFunction('workflowRpc',(method,p)=>{
    if(method==='workflows/draft')return {draft:saved}
    assert.equal(method,'workflows/preview')
    const draft=normalize(p.draft)
    previews.push(draft)
    return {draft,issues:[],execution:'native',ready:true,previewId:'fixture'}
  })
  await page.setContent('<div id="pane" style="height:100vh"></div>')
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  const sol='A1。评审和验证都是 gpt 6.2 sol ultra'
  const astra='A1。评审和验证都是 gpt 6.3 astra ultra'
  const mount=text=>page.evaluate(text=>{
    window.ui?.destroy()
    window.ui=window.DSHWorkflows.mount(document.querySelector('#pane'),{
      text,workspaceId:'test',sessionId:'owner',cache:window.cache??={},rpc:window.workflowRpc
    })
  },text)
  const input=key=>page.locator('[name='+key+']')
  const button=name=>page.getByRole('button',{name,exact:true})
  await mount(sol)
  await page.locator('section[aria-busy=false]').waitFor()
  assert.equal(await input('accept-model').inputValue(),'GPT-6.2 Sol')
  await input('text').fill(astra)
  assert.equal(await input('review-model').inputValue(),'GPT-6.3 Astra')
  await input('text').fill('A1')
  assert.equal(await input('review-model').inputValue(),'GPT-6.2 Sol')
  assert.equal(await input('accept-model').inputValue(),'GPT-6.3 Astra')
  await input('text').fill('A1。评审与验收都用 GPT 6.3 Astra')
  await page.getByRole('alert').filter({hasText:'模型与思考档位'}).waitFor()
  assert.ok(await button('预检并确认').isDisabled())
  assert.equal(previews.length,0)
  await input('text').fill(astra)
  await page.locator('summary').filter({hasText:'评审'}).click()
  await input('review-model').fill('gpt-6.1-terra')
  await input('review-effort').fill('low')
  await mount()
  await input('text').fill(sol)
  assert.equal(await input('review-model').inputValue(),'gpt-6.1-terra')
  assert.equal(await input('accept-model').inputValue(),'GPT-6.2 Sol')
  await input('stopAfter').fill('A')
  await button('预检并确认').click()
  await button('启动工作流').waitFor()
  await page.getByText(/总师逐项裁决.*验收退回后，点击“继续”才交给总师裁决/).waitFor()
  await page.getByText('评审按右栏配置执行，与指令中的模型或档位不同。').waitFor()
  assert.equal(previews.length,1)
  assert.deepEqual(previews[0].roles.review,{provider:'codex',model:'gpt-6.1-terra',effort:'low',account:'review-ref'})
  assert.deepEqual(previews[0].roles.accept,{provider:'codex',model:'GPT-6.2 Sol',effort:'ultra',account:'accept-ref'})
  // Reload a persisted draft with a fresh renderer, independent of the pane cache.
  Object.assign(saved,previews[0])
  await page.evaluate(()=>{delete window.cache})
  await mount()
  await page.locator('section[aria-busy=false]').waitFor()
  await input('text').fill(astra)
  assert.equal(await input('review-model').inputValue(),'gpt-6.1-terra')
  assert.equal(await input('accept-model').inputValue(),'GPT-6.3 Astra')
  assert.deepEqual(errors,[])
})

test('dispatcher distinguishes fixes from passes, including stage work in the final task window and journal replay',{
  skip:enabled ? false : 'requires WORKFLOW_PLAYWRIGHT and WORKFLOW_CHROME for desktop checks',timeout:45000,
},async t=>{
  const {chromium}=await import(playwright)
  mkdirSync(scratch,{recursive:true})
  const browser=await chromium.launch({executablePath,headless:true,env:{...process.env,TMPDIR:scratch},args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:320,height:740}})
  page.setDefaultTimeout(3200)
  await page.route(/^https?:/,r=>r.abort())
  await page.setContent('<div id="pane" style="height:100vh"></div>')
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  const developer={id:'dev',role:'design',title:'A2 设计开发',taskId:'A2',stageId:'A',status:'done',transcript:[]}
  const stage={id:'A',status:'returned',tasks:[{id:'A1',status:'repaired',revision:2},{id:'A2',status:'passed',revision:1}]}
  const run={...defaultDraft(),id:'run',workspaceId:'work',execution:'native',mode:'dispatcher',reworkPolicy:'repair-once',
    ownerSessionId:'lead',phase:'paused',version:5,revision:1,current:{stageId:'A',taskId:'A2',role:'develop'},
    repair:{role:'accept',taskId:'A2'},stages:[stage],sessions:[developer,
      {id:'accept',role:'accept',stageId:'A',status:'done',transcript:[{role:'accept',kind:'return',text:'补联合测试'}]}]}
  await page.exposeFunction('workflowRpc',method=>{
    if(method==='workflows/list')return {runs:[run]}
    assert.equal(method,'workflows/get')
    return {run}
  })
  await page.evaluate(()=>window.DSHWorkflows.mount(document.querySelector('#pane'),{
    workspaceId:'work',sessionId:'lead',runId:'run',rpc:window.workflowRpc
  }))
  const button=name=>page.getByRole('button',{name,exact:true})
  const main=page.locator('main')
  await button('继续').waitFor()
  assert.deepEqual(await main.locator('.stats b').allTextContents(),['2 / 2','0 / 1'])
  assert.equal(await main.locator('[name=target] option[value=A1]').textContent(),'A1 评审通过或修复后')
  assert.equal(await main.locator('[name=target] option[value=A]').textContent(),'A 阶段验收出结果后')
  await page.getByText(/继续后由 A2 开发会话修复/).waitFor()
  await button('验收 · 已退回').waitFor()
  assert.equal(await main.locator('.task.current').count(),0)
  run.phase='running'
  stage.status='running'
  developer.status='active'
  run.version++
  await button('刷新').click()
  await main.locator('.task.current').filter({hasText:'阶段验收'}).getByText(/A2 开发会话/).waitFor()
  assert.deepEqual(await main.locator('.task > .spread > .row + small').allTextContents(),['已修复、未复审','已通过'])
  await button('开发 · 进行中').waitFor()
  run.phase='blocked'
  developer.status='done'
  run.version++
  await button('刷新').click()
  await page.getByRole('heading',{name:'核对A · 修复验收意见（A2 开发）'}).waitFor()
  const proof=(repairRole,taskId)=>({stageId:'A',taskId,role:'develop',repairRole,source:'native',ok:true,summary:'修复回执',hash:'hash'})
  developer.transcript.push({role:'develop',kind:'submit',text:'补充测试',repairRole:'accept'})
  stage.status='repaired'
  stage.repair=run.repair
  Object.assign(run,{phase:'completed',current:null,repair:null,version:8,evidence:[proof('review','A1'),proof('accept','A2')]})
  await button('运行记录').click()
  await page.getByRole('button',{name:/已完成.*未复验/}).click()
  await page.getByText('已修复、未复验',{exact:true}).waitFor()
  assert.deepEqual(await main.locator('.stats b').allTextContents(),['2 / 2','1 / 1'])
  assert.match(await main.locator('.stats').innerText(),/阶段完成/)
  assert.equal(await main.locator('.bar > div').evaluate(el=>el.style.width),'100%')
  assert.ok(await main.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await page.locator('summary').filter({hasText:'检查证据'}).click()
  assert.deepEqual(await main.locator('[data-key=proofs] strong').allTextContents(),
    ['A · 修复验收意见（A2 开发）','A1 · 修复评审意见'])
  await button('设计开发 · 已完成').click()
  await page.getByText('开发 · 修复验收意见',{exact:true}).waitFor()
})

test('architect decisions keep the original opinions, separate releases from passes, and survive history replay',{
  skip:enabled ? false : 'requires WORKFLOW_PLAYWRIGHT and WORKFLOW_CHROME for desktop checks',timeout:45000,
},async t=>{
  const {chromium}=await import(playwright)
  mkdirSync(scratch,{recursive:true})
  const browser=await chromium.launch({executablePath,headless:true,env:{...process.env,TMPDIR:scratch},args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:315,height:720}})
  page.setDefaultTimeout(3200)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route(/^https?:/,r=>r.abort())
  await page.setContent('<div id="pane" style="height:100vh"></div>')
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  const items=[{id:'R1',text:'处理空输入',reason:'测试返回非零',required:true},
    {id:'R2',text:'重写接口 <img>',reason:'依据'.repeat(920)+'末项证据',required:false}]
  const issue={stageId:'A',taskId:'A1',role:'review',returnId:'review-1',items}
  const task={id:'A1',status:'adjudicating',revision:1}
  const next={id:'A2',status:'pending'}
  const stage={id:'A',status:'running',tasks:[task,next]}
  const run={...defaultDraft(),id:'run',workspaceId:'work',execution:'native',mode:'architect',reworkPolicy:'architect-once',
    ownerSessionId:'lead',phase:'running',version:1,revision:1,current:{stageId:'',taskId:'',role:'architect'},
    adjudication:issue,stages:[stage],sessions:[{id:'lead',role:'architect',transcript:[]},
      {id:'review',role:'review',stageId:'A',taskId:'A1',status:'done',transcript:[{kind:'return',role:'review',text:'两项意见',items}]}]}
  await page.exposeFunction('workflowRpc',method=>{
    if (method==='workflows/list') return {runs:[run]}
    assert.equal(method,'workflows/get')
    return {run}
  })
  await page.evaluate(()=>window.DSHWorkflows.mount(document.querySelector('#pane'),{
    workspaceId:'work',sessionId:'lead',runId:'run',rpc:window.workflowRpc
  }))
  const button=name=>page.getByRole('button',{name,exact:true})
  const main=page.locator('main')
  await button('评审 · 已退回').waitFor()
  assert.equal(await main.locator('[name=target] option[value=A1]').textContent(),'A1 评审通过、总师放行或修复后')
  assert.equal(await main.locator('[name=target] option[value=A]').textContent(),'A 阶段验收出结果后')
  assert.deepEqual(await main.locator('.stats b').allTextContents(),['0 / 2','0 / 1'])
  await main.locator('.task.current').getByText('待总师裁决').waitFor()
  const review=main.locator('[data-key=ruling-review-1]')
  await review.locator('summary').click()
  await review.getByText(/末项证据/).waitFor()
  assert.equal(await main.locator('img').count(),0)
  const dismiss={id:'R2',decision:'dismiss',reason:'接口由上游约定'}
  const adopt={id:'R1',decision:'adopt',reason:'空输入在需求范围内',instruction:'补齐空输入分支并跑测试'}
  Object.assign(task,{status:'repaired',revision:2,ruling:{...issue,actionId:'decision-1',text:'只修空输入',reason:'保留兼容性',rulings:[dismiss,adopt]}})
  Object.assign(next,{status:'overruled',revision:1,ruling:{...issue,taskId:'A2',returnId:'review-2',items:[items[1]],
    actionId:'decision-2',text:'保留原接口',reason:'本次不涉及接口变更',rulings:[dismiss]}})
  stage.status='adjudicating'
  run.adjudication={...issue,role:'accept',taskId:'',returnId:'accept-1',items:[items[1]]}
  run.phase='paused'
  run.version++
  await button('刷新').click()
  await button('继续').waitFor()
  await main.getByText('继续后由总师裁决验收意见。').waitFor()
  assert.deepEqual(await main.locator('.stats b').allTextContents(),['2 / 2','0 / 1'])
  assert.deepEqual(await main.locator('.task > .spread > .row + small').allTextContents(),['已修复、未复审','总师裁定放行'])
  assert.equal(await main.locator('.task.current').count(),0)
  assert.equal(await review.locator('summary').innerText(),'总师裁决 · 采纳 1 项 · 驳回 1 项')
  const rows=review.locator('.log')
  assert.match(await rows.nth(0).innerText(),/R1 · 硬性要求[\s\S]*采纳[\s\S]*处理空输入[\s\S]*空输入在需求范围内[\s\S]*补齐空输入分支并跑测试/)
  assert.match(await rows.nth(1).innerText(),/R2[\s\S]*驳回[\s\S]*重写接口 <img>[\s\S]*末项证据[\s\S]*接口由上游约定/)
  assert.doesNotMatch(await rows.nth(1).innerText(),/修复指令/)
  stage.status='overruled'
  stage.ruling={...run.adjudication,actionId:'decision-3',text:'阶段放行',reason:'沿用当前接口',rulings:[dismiss]}
  Object.assign(run,{phase:'completed',version:3,current:null,adjudication:null})
  await button('运行记录').click()
  await page.getByRole('button',{name:/已完成.*未复审.*总师裁定放行 2 项/}).click()
  await main.locator('.stage').getByText('总师裁定放行').waitFor()
  assert.deepEqual(await main.locator('.stats b').allTextContents(),['2 / 2','1 / 1'])
  assert.equal(await main.locator('.bar > div').evaluate(el=>el.style.width),'100%')
  assert.doesNotMatch(await main.innerText(),/已通过|已验收|待总师裁决|已修复、未复验/)
  const acceptance=main.locator('[data-key=ruling-accept-1]')
  await acceptance.locator('summary').click()
  await acceptance.getByText('沿用当前接口').waitFor()
  assert.ok(await main.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  assert.deepEqual(errors,[])
})

test('only the controlling pane can grant one explicit, versioned task or stage rework',{
  skip:enabled ? false : 'requires WORKFLOW_PLAYWRIGHT and WORKFLOW_CHROME for desktop checks',timeout:45000,
},async t=>{
  const {chromium}=await import(playwright)
  mkdirSync(scratch,{recursive:true})
  const browser=await chromium.launch({executablePath,headless:true,env:{...process.env,TMPDIR:scratch},args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:390,height:815}})
  page.setDefaultTimeout(3200)
  await page.route(/^https?:/,r=>r.abort())
  await page.setContent('<div id="pane" style="height:100vh"></div>')
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  const run={...defaultDraft(),id:'run',workspaceId:'work',execution:'native',mode:'architect',
    ownerSessionId:'lead',originSessionId:'origin',phase:'blocked',exhausted:true,version:5,revision:1,
    current:{stageId:'A',taskId:'A1',role:'develop'},sessions:[
      {id:'lead',role:'architect',transcript:[]},{id:'child',stageId:'A',taskId:'A1',role:'design',transcript:[]}
    ],stages:[{id:'A',status:'running',tasks:[{id:'A1',status:'returned'}]}],
    reworkOffer:{target:'A1',role:'review',text:'缺少零值测试',reason:'命令返回非零',returnId:'last',snapshotId:'v3'}}
  const commands=[]
  await page.exposeFunction('workflowRpc',(method,p)=>{
    if(method==='workflows/get')return {run}
    assert.equal(method,'workflows/control')
    commands.push(p)
    if(p.version!==run.version)throw Error('版本过期')
    run.phase='running';run.version++;run.exhausted=false
    return {run}
  })
  const mount=sessionId=>page.evaluate(sessionId=>{
    window.ui?.destroy()
    window.ui=window.DSHWorkflows.mount(document.querySelector('#pane'),{
      workspaceId:'work',sessionId,runId:'run',rpc:window.workflowRpc
    })
  },sessionId)
  const button=name=>page.getByRole('button',{name,exact:true}).first()
  const extra=button('授权额外返工一次')
  await mount('child')
  await button('查看当前任务记录').waitFor()
  assert.equal(await extra.count(),0)
  await mount('lead')
  await page.getByText('任务 A1 额外返工').waitFor()
  await page.getByText(/缺少零值测试/).waitFor()
  await page.getByText(/命令返回非零/).waitFor()
  assert.equal(await button('确认重试当前步骤').count(),0)
  const field=page.locator('[name=verification]'),ack=page.locator('[name=confirmRework]')
  await ack.check()
  assert.ok(await extra.isDisabled())
  await field.fill('补上测试')
  run.version++
  await extra.click()
  await page.getByText(/版本过期/).waitFor()
  assert.equal(commands.length,1)
  assert.equal(commands[0].version,5)
  assert.ok(await extra.isDisabled())
  run.current.role='design'
  run.reworkOffer={...run.reworkOffer,target:'A',role:'accept',returnId:'accept'}
  await button('刷新').click()
  await page.getByText('阶段 A 额外返工').waitFor()
  assert.equal(await field.inputValue(),'')
  await field.fill('重新验证整个阶段')
  assert.ok(await extra.isDisabled())
  await ack.check()
  await extra.click()
  await button('立即暂停').waitFor()
  assert.deepEqual(commands.at(-1),{workspaceId:'work',sessionId:'lead',runId:'run',version:6,
    command:'authorizeRework',confirmRework:true,target:'A',returnId:'accept',snapshotId:'v3',text:'重新验证整个阶段'})
  Object.assign(run,{phase:'blocked',exhausted:true,version:8})
  delete run.reworkOffer
  await button('刷新').click()
  await page.getByText(/暂不能授权额外返工/).waitFor()
  assert.equal(await button('确认重试当前步骤').count(),0)
  assert.equal(await extra.count(),0)
  await button('结束工作流').waitFor()
})

test('cancellation masks active labels in progress and session details while keeping past outcomes',{
  skip:enabled ? false : 'requires WORKFLOW_PLAYWRIGHT and WORKFLOW_CHROME for desktop checks',timeout:45000,
},async t=>{
  const {chromium}=await import(playwright)
  mkdirSync(scratch,{recursive:true})
  const browser=await chromium.launch({executablePath,headless:true,env:{...process.env,TMPDIR:scratch},args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  page.setDefaultTimeout(3200)
  await page.route(/^https?:/,r=>r.abort())
  await page.setContent('<div id="pane" style="height:100vh"></div>')
  await page.addScriptTag({path:fileURLToPath(new URL('../ui/client.js',import.meta.url))})
  const run={...defaultDraft(),id:'run',workspaceId:'work',execution:'native',ownerSessionId:'lead',
    phase:'running',version:5,revision:1,current:{stageId:'B',taskId:'B1',role:'develop'},
    sessions:[{id:'lead',role:'architect',transcript:[]},
      {id:'child',role:'develop',taskId:'B1',stageId:'B',status:'active',transcript:[]}],
    stages:[{id:'A',status:'passed',tasks:[{id:'A1',status:'passed'}]},
      {id:'B',status:'running',tasks:[{id:'B1',status:'develop'},{id:'B2',status:'returned'}]},
      {id:'C',status:'pending',tasks:[{id:'C1',status:'pending'}]}]}
  await page.exposeFunction('workflowRpc',method=>{assert.equal(method,'workflows/get');return {run}})
  await page.evaluate(()=>window.DSHWorkflows.mount(document.querySelector('#pane'),{
    workspaceId:'work',sessionId:'lead',runId:'run',rpc:window.workflowRpc
  }))
  const button=name=>page.getByRole('button',{name,exact:true}).first()
  await button('开发 · 进行中').waitFor()
  assert.equal(await page.locator('.task.current').count(),1)
  run.version++
  run.phase='cancelled'
  await button('刷新').click()
  await page.getByText('已结束',{exact:true}).first().waitFor()
  const main=page.locator('main')
  assert.deepEqual(await main.locator('.stage .badge').allTextContents(),['已通过','已结束','未开始'])
  assert.deepEqual(await main.locator('.task > .spread > .row + small').allTextContents(),['已通过','已结束','已退回','未开始'])
  assert.equal(await main.locator('.task.current').count(),0)
  assert.doesNotMatch(await main.innerText(),/进行中|开发中|等待阶段内任务通过|可能暂停工作流/)
  await button('开发 · 已结束').click()
  await page.getByText('执行记录',{exact:true}).waitFor()
  assert.equal(await main.locator('.badge').textContent(),'已结束')
  assert.doesNotMatch(await main.innerText(),/进行中|可能暂停工作流/)
})
