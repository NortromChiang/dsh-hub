import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {advance,makeRun,sessionFor} from '../src/flow.mjs'
import {nativePrompt,nativeReply} from '../src/native-contract.mjs'
import {names,normalize} from '../src/plan.mjs'
import {assignment} from '../src/briefing.mjs'

const source=readFileSync(new URL('../ui/client.js',import.meta.url),'utf8')
const window={}
runInNewContext(source.replace('if (window.__ModuleLoader__)',
  'Object.assign(window,{taskView,replyView,projectedBlocks}); if (window.__ModuleLoader__)'),{window})
const {taskView,replyView}=window
const text=value=>({kind:'text',text:value})
const visible=blocks=>blocks.filter(b=>b.kind==='text').map(b=>b.text).join('')
const run=mode=>makeRun({draft:normalize({mode,text:'实现 A1 的导出功能'}),plan:'A1',execution:'native'})

test('the first and subsequent user instructions are visible in full, including the dispatcher and double spaces',()=>{
  for (const mode of ['architect','dispatcher']) {
    for (const rawInput of ['/workflow 总师模式，完成 A1\n'+ '长行'.repeat(160), '继续完成 A2，A3  两项\n保持默认']) {
      const r=Object.assign(run(mode),{leadId:'lead',round:1,rawInput})
      const task=taskView(nativePrompt(r))
      assert.equal(task.rawInput,rawInput)
      assert.equal(task.round,1)
      assert.ok(!task.body.includes('导出功能'))
    }
  }
})

test('native task orders identify all roles, including both turns in one shared window',()=>{
  const r=run('architect')
  function check(state,role){
    const view=taskView(nativePrompt(state))
    assert.equal(view.role,role)
    assert.ok(view.title.includes(names[role]))
    assert.match(view.title+view.body,role==='accept'?/A/:/A1/)
    assert.doesNotMatch(view.title+view.body,/projectPlanHash|以下 JSON|本轮实际结论|你是/)
  }
  check(run('dispatcher'),'dispatcher')
  check(r,'architect')
  advance(r,{kind:'dispatch',text:'按顺序实施'})
  const shared=sessionFor(r)
  check(r,'design')
  advance(r,{kind:'plan',text:'保留现有格式'})
  assert.equal(sessionFor(r),shared)
  check(r,'develop')
  const {design}=r.stages[0].tasks[0]
  const proof={ok:true,stageId:'A',taskId:'A1',snapshotId:'candidate',hash:'digest',
    projectPlanHash:r.planHash,designHash:design.hash,designVersion:design.version,summary:'完成导出'}
  advance(r,{kind:'submit',text:'提交导出功能'},{...proof,role:'develop',actionId:'candidate'})
  check(r,'review')
  advance(r,{kind:'pass',text:'核对完成'},{...proof,role:'review',actionId:'review'})
  check(r,'accept')
})

test('repair findings and follow-up questions take precedence over the original task',()=>{
  const r=run('dispatcher')
  advance(r,{kind:'dispatch',text:'执行'})
  advance(r,{kind:'plan',text:'实现导出'})
  r.repair={role:'review',stageId:'A',taskId:'A1'}
  r.stages[0].tasks[0].feedback='补齐空值检查'
  const repair=taskView(nativePrompt(r))
  assert.match(repair.title+repair.body,/补齐空值检查/)
  const owner=run('architect')
  owner.question={text:'如何处理空值',recommendation:'跳过'}
  assert.match(taskView(nativePrompt(owner)).body,/如何处理空值/)
  delete owner.question
  owner.report='哪些检查仍需手工复核'
  assert.match(taskView(nativePrompt(owner)).body,/哪些检查仍需手工复核/)
})

for(const role of ['review','accept'])test('native '+role+' findings, architect ruling and approved-only repair render in their own turns',()=>{
  const r=run('architect')
  advance(r,{kind:'dispatch',text:'按顺序实施'})
  advance(r,{kind:'plan',text:'导出文件'})
  const stage=r.stages[0],task=stage.tasks[0]
  const proof={ok:true,stageId:stage.id,taskId:task.id,snapshotId:'candidate',hash:'digest',
    projectPlanHash:r.planHash,designHash:task.design.hash,designVersion:task.design.version,summary:'完成导出'}
  advance(r,{kind:'submit',text:'提交导出'},{...proof,role:'develop',actionId:'candidate'})
  if(role==='accept')advance(r,{kind:'pass',text:'独立核对完成'},{...proof,role:'review',actionId:'review'})
  const finding={kind:'return',text:'两项意见',reason:'核对文件',items:[
    {id:'R1',text:'空行处理错误',reason:'空行测试失败',required:true},
    {id:'R2',text:'更换文件格式',reason:'个人偏好',required:false}]}
  assert.match(replyView(role,[text(JSON.stringify(finding))],false).body,/R1（硬性要求）.*空行处理错误[\s\S]*R2.*更换文件格式/)
  sessionFor(r).lastRequestId='original'
  advance(r,finding)
  const prompt=nativePrompt(r),view=taskView(prompt)
  assert.equal(view.title,role==='review'?'总师 · A1 · 裁决评审意见':'总师 · 阶段 A · 裁决验收意见')
  assert.match(view.body,/空行处理错误[\s\S]*更换文件格式/)
  assert.equal(taskView(prompt.replace('"stageId":"A"','"stageId":"B"')),undefined)
  const raw=JSON.stringify({kind:'adjudicate',returnId:'original',text:'只修空行',reason:'保持接口稳定',
    rulings:[{id:'R1',decision:'adopt',reason:'承诺行为',instruction:'修复空行并跑回归'},
      {id:'R2',decision:'dismiss',reason:'格式属于兼容约定'}]})
  const result=replyView('architect',[text('已核对。\n'+raw)],false)
  assert.equal(result.raw,raw)
  assert.match(result.body,/只修空行[\s\S]*保持接口稳定[\s\S]*R1 采纳.*修复空行并跑回归[\s\S]*R2 驳回.*格式属于兼容约定/)
  assert.equal(replyView('dispatcher',[text(raw)],false),undefined)
  assert.equal(replyView('architect',[text(raw.replace('dismiss','invalid'))],false),undefined)
  assert.match(replyView('architect',[text(raw.replace('dismiss','hold'))],false).body,/R2 请求核对/)
  sessionFor(r).lastRequestId='ruling'
  advance(r,nativeReply('architect',raw))
  const order=nativePrompt(r)
  assert.doesNotMatch(order,/更换文件格式|格式属于兼容约定|个人偏好/)
  assert.match(taskView(order).body,/总师修复指令　修复空行并跑回归/)
})

test('architect report distinguishes overruling from unreviewed repairs',()=>{
  const r=run('architect')
  r.report='汇报整个项目结果和各阶段决定'
  r.stages[0].tasks[0].status='repaired'
  r.stages[0].status='overruled'
  const report=taskView(nativePrompt(r))
  assert.match(report.body,/修复后未复查　A1\n总师裁定放行　A$/)
})

test('0.2.1 orders without length or deletion instructions still render from history',()=>{
  const current=nativePrompt(run('architect'))
  const legacy=current.split('\n仅开发的 kind=submit')[0]+
    '\n最后单独一行输出 JSON。用实际内容替换样例。text 和 reason 为字符串。'+
    '{"kind":"dispatch","text":"本轮实际结论","reason":"可复核的事实及依据"}'
  assert.match(taskView(legacy).body,/导出功能/)
  for(const original of ['普通提问','请解释以下文本\n'+legacy,legacy.replace('{"run":','{broken:'),
    legacy.split('\n')[0],legacy.split('\n').find(s=>s.startsWith('{"run":'))]){
    assert.equal(taskView(original),undefined)
  }
})

test('a JSON-only answer shows the conclusion without rendering the wire format',()=>{
  for(const [role,kind] of [['architect','answer'],['dispatcher','report'],['design','plan'],
    ['develop','submit'],['review','return'],['accept','pass'],['design','question']]){
    const raw=JSON.stringify({kind,text:'结论\n第二行',reason:'实测依据',
      ...(kind==='submit'?{paths:['out.csv'],deletedPaths:['old.csv']}:{}),
      ...(kind==='question'?{recommendation:'沿用旧格式'}:{})})
    const view=replyView(role,[text(raw)],false)
    assert.equal(view.raw,raw)
    assert.match(view.body,/结论[\s\S]*第二行/)
    assert.doesNotMatch(view.body,/"kind"|"text"|\bdeletedPaths\b/)
    if(kind==='question')assert.match(view.body,/沿用旧格式/)
    if(kind==='submit')assert.match(view.body,/交付　out.csv[\s\S]*删除　old.csv/)
    assert.equal(nativeReply(role,view.raw).kind,kind)
  }
})

test('only the trailing receipt folds across text blocks, preserving prose and other blocks',()=>{
  const receipt={kind:'pass',text:'验收通过',reason:'实测通过'}
  const prose='**验收通过**。\n示例 {"x":1}\n'
  for(const raw of [JSON.stringify(receipt),'```json\n'+JSON.stringify(receipt,null,2)+'\n```']){
    const blocks=[{kind:'reasoning',text:'过程'},text(prose+raw.slice(0,12)),text(raw.slice(12))]
    const before=structuredClone(blocks)
    const view=replyView('accept',blocks,false)
    assert.equal(view.raw,raw)
    assert.equal(view.body,'')
    assert.equal(visible(view.blocks).trim(),prose.trim())
    assert.deepEqual(view.blocks[0],blocks[0])
    assert.deepEqual(blocks,before)
    assert.deepEqual(nativeReply('accept',prose+raw),receipt)
  }
})

test('a settled receipt in its own text block folds after progress with no newline',()=>{
  const finding={kind:'return',text:'缺少空值检查',reason:'空输入复现',
    items:[{id:'R1',text:'补齐边界用例',reason:'空输入复现',required:true}]}
  const progress='正在核对 🔍，已读完报告。'
  for(const raw of [JSON.stringify(finding),'  '+JSON.stringify(finding,null,2)+'\r\n']) {
    const blocks=[{kind:'reasoning',text:'过程'},text(progress),text(raw)]
    const before=structuredClone(blocks)
    const view=replyView('review',blocks,false)
    assert.equal(view.raw,raw)
    assert.equal(visible(view.blocks),progress)
    assert.equal(view.blocks[0],blocks[0])
    assert.match(view.body,/评审意见　退回[\s\S]*缺少空值检查[\s\S]*空输入复现[\s\S]*R1（硬性要求）/)
    assert.deepEqual(blocks,before)
    assert.equal(replyView('review',blocks,true),undefined)
    assert.equal(replyView('review',[...blocks,{kind:'tool-call'}],false),undefined)
    assert.equal(replyView('design',blocks,false),undefined)
  }
})

test('adjacent progress cannot hide inline, ambiguous or incomplete receipt text',()=>{
  const raw='{"kind":"pass","text":"通过"}'
  const progress='已核对。'
  for(const prefix of ['{','}','[',']','~~~','```','{"kind":"return","text":"另一份"}']) {
    assert.equal(replyView('review',[text(prefix),text(progress),text(raw)],false),undefined)
  }
  for(const parts of [[progress+raw],[progress,'说明'+raw],[progress,raw.slice(0,12),raw.slice(12)],
    [progress,raw.slice(0,-1)],[progress,raw+raw],[progress,raw+'```'],[progress,'```json'+raw+'```']]) {
    assert.equal(replyView('review',parts.map(text),false),undefined)
  }
})

test('a generic preface cannot hide the actual return, evidence or recommendation',()=>{
  const show=(o,body='已核对本次任务。')=>replyView('review',[text(body+'\n'+JSON.stringify(o))],false).body
  const returned={kind:'return',text:'缺少边界',reason:'零长度时复现'}
  assert.match(show(returned),/评审意见　退回[\s\S]*缺少边界[\s\S]*零长度时复现/)
  assert.equal(show(returned,'退回修改。**缺少边界**，零长度时复现。'),'')
  assert.match(show({kind:'question',text:'是否接受',recommendation:'补充测试'}),/是否接受[\s\S]*建议　补充测试/)
})

test('a code sample keeps its closing fence while the streamed receipt gets its own fence',()=>{
  const prose='实现示例\n```js\nrun()\n```'
  const json='{"kind":"plan","text":"按示例实现"}'
  for(const raw of [json,...['','`','``','```'].map(end=>'```json\n'+json+'\n'+end)]){
    const view=replyView('design',[text(prose+'\n'+raw)],true)
    assert.equal(visible(view.blocks),prose)
    assert.equal(view.raw,raw)
  }
  assert.equal(replyView('design',[text(json+'\n请继续')],true),undefined)
  assert.equal(replyView('design',[text(json),{kind:'tool-call'}],false),undefined)
})

test('partial receipts fold only while streaming and never replace a malformed final response',()=>{
  const partial='{"kind":"plan","text":"未完成'
  const streaming=replyView('design',[text(partial)],true)
  assert.equal(streaming.raw,partial)
  assert.ok(streaming.body.trim())
  assert.doesNotMatch(streaming.body,/"kind"/)
  const mixed=replyView('design',[text('计划正文\n'+partial)],true)
  assert.equal(visible(mixed.blocks).trim(),'计划正文')
  for(const value of [partial,'普通内容','{"kind":"other","text":"示例"}','{"kind":"pass","text":"越权"}',
    '{"kind":"plan","text":"样例"}\n后续说明','{"kind":"plan","text":42}']){
    assert.equal(replyView('design',[text(value)],false),undefined)
  }
  assert.equal(replyView('design',[{kind:'reasoning',text:partial}],true),undefined)
})

test('long archived review and acceptance text returns to native Markdown with the unmodified raw receipt',()=>{
  const md='**结论**\n\n`git status` · [文件](file.md)\n\n|项|结果|\n|---|---|\n|内容|通过|\n\n'+'核查证据 '.repeat(340)
  const raw=JSON.stringify({kind:'return',text:'需处理一项',reason:md})
  for(const role of ['review','accept']){
    const data=replyView(role,[text('核对完成\n'+raw)],false)
    assert.equal(data.raw,raw)
    const blocks=window.projectedBlocks(data)
    assert.equal(blocks.length,2)
    assert.equal(blocks[1].kind,'text')
    assert.ok(blocks[1].text.includes(md.trim()))
    assert.equal(blocks[0].text,'核对完成')
    assert.ok(!visible(blocks).includes('"kind":'))
  }
})

test('new assignment and mailbox projections never parse an ordinary assistant body as a receipt',()=>{
  const id='4ff530ce-2d29-4dff-a2b7-cfc7c8d0d36c'
  const data={run:id,dispatch:id,worker:'inspector',title:'比对',goal:'核查材料',plan:'plan.md',rights:'只读'}
  const order='本次任务说明 · 比对\n\n核查材料\n\n按下列任务说明执行。\n'+JSON.stringify(data)+'\n\n完成时请实际调用 dsh_collaborate 的 complete'
  const task=taskView(order)
  assert.match(task.body,/核查材料[\s\S]*plan.md/u)
  assert.equal(task.role,undefined)
  assert.equal(replyView(task.role,[text('{"kind":"pass","text":"示例"}')],false),undefined)
  const note='工作流消息 · 请处理以下进展并决定下一步\n以下为同一轮的引用数据。\n'+JSON.stringify({id,text:'问题'})+'\n收到'
  assert.equal(taskView(note).body,'问题')
  const msg={id,task:'A1',kind:'plan',revision:2,text:'请用 read_result 核对，使用 decide_plan 批准或退回。'}
  assert.equal(taskView(note.replace(JSON.stringify({id,text:'问题'}),JSON.stringify(msg))).body,'A1 · 方案第 2 版已提交')
  const ask={...msg,kind:'ask'}
  assert.match(taskView(note.replace(JSON.stringify({id,text:'问题'}),JSON.stringify(ask))).body,/read_result/u)
})

test('design, paged peer reviews and recovery notes keep the protocol out of the visible assignment',()=>{
  const id='4ff530ce-2d29-4dff-a2b7-cfc7c8d0d36c'
  const run={id,tasks:[{id:'A',title:'接口',group:'接口',checks:[],dependsOn:[]}]}
  const job={id,task:'A',worker:'developer',goal:'补充边界',design:{state:'designing',versions:[]}}
  const design=assignment(run,job)
  assert.match(design,/submit_plan/)
  assert.match(taskView(design).body,/原生 Plan · 只读设计/u)
  const review=assignment(run,{...job,design:undefined,readOnly:true,reviewOf:id,revision:3,reviewPlan:'文'.repeat(80000)})
  assert.match(review,/reviewPlanRef/)
  assert.match(taskView(review).body,/方案第 3 版/u)
  assert.doesNotMatch(taskView(review).body,/read_result|reviewPlanRef|文文/)
  const recovery=['恢复原派工 · '+id,'请先核对本窗口已有工作、当前文件和提交，不得重复执行已完成的副作用。',
    '继续原生只读 Plan，核对后补交 submit_plan 或请示。','前次中断原因 TURN_ERROR',
    '主控补充，仅作原范围内的参考，不扩大授权。',JSON.stringify({id,text:'新的说明'})].join('\n')
  assert.match(taskView(recovery).body,/只读设计[\s\S]*新的说明/u)
  assert.equal(taskView(recovery+'bad'),undefined)
})

test('group checks identify the whole group to a worker and keep the last candidate distinct',()=>{
  const id='4ff530ce-2d29-4dff-a2b7-cfc7c8d0d36c'
  const ids=['A1','A2','A3']
  const tasks=ids.map(key=>({id:key,group:'材料核验',title:'整理 '+key,checks:[],dependsOn:[]}))
  const run={id,tasks}
  const job={id,task:'A3',worker:'auditor',readOnly:true,goal:'核对三份材料'}
  const prompt=assignment(run,{...job,groupTasks:ids})
  const order=JSON.parse(prompt.split('\n').at(-3))
  assert.equal(prompt.split('\n')[0],'本次任务说明 · 材料核验 · 3 项任务')
  assert.equal(order.task,'A3')
  assert.equal(order.taskTitle,'整理 A3')
  assert.deepEqual(order.groupTasks,ids)
  assert.equal(taskView(prompt).title,prompt.split('\n')[0])
  assert.match(taskView(prompt).body,/覆盖任务　A1、A2、A3\n核对三份材料/u)
  const single=taskView(assignment(run,job))
  assert.equal(single.title,'本次任务说明 · 整理 A3')
  assert.doesNotMatch(single.body,/覆盖任务/u)
})

test('reopened group assignments use recorded membership without changing the archived order',()=>{
  const id='4ff530ce-2d29-4dff-a2b7-cfc7c8d0d36c'
  const data={run:id,dispatch:id,worker:'acceptor',title:'最后一项',goal:'复核材料',
    group:'A',task:'A2',groupTasks:['A1','A2'],scope:'核对末页',rights:'只读'}
  const archive=order=>'本次任务说明 · 最后一项\n\n复核材料\n\n按下列任务说明执行。\n'+
    JSON.stringify(order)+'\n\n完成时请实际调用 dsh_collaborate 的 complete'
  const raw=archive(data)
  const view=taskView(raw)
  assert.equal(view.title,'本次任务说明 · A · 2 项任务')
  assert.equal(view.body,'覆盖任务　A1、A2\n复核材料\nA2 范围　核对末页\n只读')
  assert.equal(raw,archive(data))
  for(const groupTasks of [[],['A1'],['A2','A2'],['A1\nB','A2'],['A1',null,'A2'],'A1 A2'])
    assert.equal(taskView(archive({...data,groupTasks})),undefined)
})
