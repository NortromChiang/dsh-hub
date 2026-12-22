import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {controlFromText,defaultDraft,normalize} from '../src/plan.mjs'
import {makeRun} from '../src/flow.mjs'
import {intentOf,leadPlan} from '../src/lead-plan.mjs'

const first='/workflow 总师模式，请执行 examples/atlas/L0-L6/plan.md 中的 L0a, L0b, L0c 三个子任务，共 L0 这个阶段。评审与验收均用 GPT-6.3 Astra ultra'
const second='接着执行 examples/atlas/L0-L6/plan.md 中的 L1a、L1b 两个子任务，共 L1 这个阶段。评审与验收保持默认'
const selection={provider:'codex',model:'gpt-6.1-terra',effort:'low'}
const defaults=defaultDraft().roles
const previousRun=draft=>makeRun({draft,plan:'',owner:'origin',workspaceId:'workspace',execution:'native'})

test('the two lead messages select exactly L0 and L1 in the same lead binding',()=>{
  assert.equal(intentOf(first),'start')
  assert.equal(intentOf(second),'start')
  const draft=leadPlan({text:first,selection})
  assert.equal(draft.mode,'architect')
  assert.deepEqual(draft.roles.architect,selection)
  assert.deepEqual(draft.roles.review,defaults.accept)
  assert.deepEqual(draft.roles.accept,defaults.accept)
  assert.deepEqual(draft.stages,[{id:'L0',tasks:['L0a','L0b','L0c']}])
  assert.deepEqual(normalize({text:first}).stages,draft.stages)
  const previous=previousRun({...draft,stopAfter:'L0a',budgetCents:21,requirePlan:true})
  const saved=structuredClone(previous)
  const next=leadPlan({text:second,previous,selection:defaults.architect})
  assert.equal(next.planPath,'examples/atlas/L0-L6/plan.md')
  assert.deepEqual(next.stages,[{id:'L1',tasks:['L1a','L1b']}])
  assert.deepEqual(next.roles,{...defaults,architect:selection})
  assert.equal(next.stopAfter,'')
  assert.equal(next.budgetCents,0)
  assert.equal(next.requirePlan,false)
  assert.deepEqual(normalize(next),next)
  assert.deepEqual(previous,saved)
})

test('only explicit carry-over reuses other roles, never the old scope or an origin account',()=>{
  const draft=leadPlan({text:first.replace('总师','调度'),selection})
  assert.equal(draft.mode,'dispatcher')
  assert.deepEqual(draft.roles.dispatcher,defaults.dispatcher)
  draft.roles.accept=selection
  const previous=previousRun(draft)
  const run=settings=>leadPlan({previous,text:'继续完成 L1a，'+settings})
  assert.equal(run('').mode,'dispatcher')
  assert.equal(run('').planPath,draft.planPath)
  assert.deepEqual(run('').roles,defaults)
  assert.deepEqual(run('沿用上一轮').roles,draft.roles)
  assert.deepEqual(run('评审沿用上一轮，验证保持默认').roles,{...defaults,review:defaults.accept})
  assert.equal(run('使用 other.md').planPath,'other.md')
  assert.throws(()=>run('总师模式'))
  assert.throws(()=>leadPlan({text:first.replace('总师模式','沿用上一轮')}))
})

test('acceptance subscriptions must be host-selected and never leak into ordinary new roles',()=>{
  const hydrogen={provider:'agy',model:'gemini-4-hydrogen',effort:'low'}
  for(const mode of ['architect','dispatcher']){
    const text=mode==='architect'?first:first.replace('总师','调度')
    const draft=leadPlan({text,trial:true,selection})
    assert.deepEqual(draft.roles,{...defaults,[mode]:hydrogen,design:hydrogen,develop:hydrogen,review:selection,accept:selection})
    const previous=previousRun(draft)
    assert.deepEqual(leadPlan({text:second,previous,trial:true}).roles,draft.roles)
    const all=leadPlan({text,selection,trial:'terra'})
    for(const role of Object.values(all.roles))assert.deepEqual(role,selection)
    assert.throws(()=>leadPlan({text:text+'，trial=true',selection}))
  }
})

test('queries, incomplete requests and controls cannot open a run',()=>{
  for(const [intent,examples] of Object.entries({
    status:['进度','目前进展怎么样了？','查看工作流状态','L0a 完成了吗？','现在做到哪里了？'],
    discussion:['先分析 L1，暂不实施','先讨论一下 L1 怎么做','L1a 的方案合理吗？','如何完成 L1a？',
      '/workflow 先分析 L0a 的方案','/workflow 只评审 L1 的方案','/workflow 总师模式，先讨论 L0a'],
    control:['暂停','继续','结束工作流','继续，做到 L1a 后停','L0 验收后暂停'],
    exit:['退出工作流','退出总师模式','退出','退出工作流模式'],
    clarify:['/workflow','/workflow 总师模式，请执行 examples/L0-L6/plan.md','继续完成下一阶段','把剩下的做完','接着干','继续完成 L1a 吗？','L1a、L1b',
      '/workflow L0a 的方案','/workflow 完成 L1a 是否有风险'],
  }))for(const text of examples){
    assert.equal(intentOf(text),intent,text)
    assert.throws(()=>leadPlan({text}),undefined,text)
  }
})

test('owner instructions and controls reach the current run without becoming assignments',()=>{
  for(const [text,command] of [
    ['后面的任务都不要改接口','instruct'],['补充要求，保留所有 L0a 测试','instruct'],
    ['暂停一下','pause'],['停止','pause'],['停止本轮','cancel'],['L0b 做完后暂停','stopAfter']
  ]){
    assert.equal(intentOf(text),'control',text)
    assert.equal(controlFromText(text).command,command,text)
    if(command==='instruct')assert.equal(controlFromText(text).text,text)
    if(command==='stopAfter')assert.equal(controlFromText(text).target,'L0b')
  }
})

test('stops are references, never extra work, count and duplicate errors stay visible',()=>{
  for(const text of ['完成 L0a 后暂停','继续完成 L0a L0b，完成 L0a 后暂停','完成 L0a L0b，L0a 后停']){
    const draft=leadPlan({text})
    assert.equal(draft.stopAfter,'L0a')
    assert.deepEqual(draft.stages[0].tasks,text.includes('L0b')?['L0a','L0b']:['L0a'])
  }
  assert.equal(leadPlan({text:'继续完成 L0a L0b，L0 验收后暂停'}).stopAfter,'L0')
  assert.deepEqual(normalize({text:first.replace('三个','3 个').replace('这个','1 个')}).stages,normalize({text:first}).stages)
  for(const text of [first.replace('三个','2 个'),second.replace('两个','三 个'),first.replace('L0b','L0a'),
    first.replace('这个','两个'),first.replace('共 L0','共 L1'),first.replace('L0a, L0b','L0a-L0b')])
    assert.throws(()=>normalize({text}),undefined,text)
  for(const text of ['继续完成 L0a，完成 L1a 后暂停','继续完成 L0a L0b，L0a 后停，L0b 后停',
    '继续完成 L0a，不要执行 L0b','执行 L0a，跳过评审','完成 L0a，验收前暂停','执行 L0a，预算 100',
    '完成 L0a，评审使用未知模型','执行 L0a，评审保持默认，评审用 GPT-6.3 Astra ultra',
    '完成 L0a，参考 a.md、b.md','完成 L0a，仅在评审通过后执行 L0b','完成 L0a，参考 L0b 的方案',
    '完成 L0a，L0b 暂缓','完成 L0a，提交之前等我确认','完成 L0a，先别提交','继续完成 ../other.md 的 L0a'])
    assert.throws(()=>leadPlan({text}),undefined,text)
})

test('stage-only follow-up reads declared children from one project plan in the requested order',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'lead-plan-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const path=join(root,'plan.md')
  writeFileSync(path,'## L1a\n## L2\n### L2a 参考 L2z\n- [ ] L2b 执行\n## L3\n| L3a | 检查 L4a |\n## L4\n- L2z 其他阶段的引用\n')
  const previous=previousRun(normalize({text:'完成 plan.md 的 L1a'}))
  const run=text=>leadPlan({text,root,previous})
  const expected=[{id:'L2',tasks:['L2a','L2b']},{id:'L3',tasks:['L3a']}]
  assert.deepEqual(run('继续完成 L2、L3 两个阶段').stages,expected)
  assert.deepEqual(run('再做 L2、L3，沿用上一轮安排。').stages,expected)
  assert.deepEqual(run('继续完成 L3、L2').stages,[...expected].reverse())
  assert.deepEqual(run('继续完成 L2a').stages,[{id:'L2',tasks:['L2a']}])
  symlinkSync(path,join(root,'link.md'))
  for(const text of ['继续完成 L2、L5','继续完成 L2、L2','继续完成 L2 到 L3','继续完成 L2 和 L3a',
    '继续完成 L2、L3 三个阶段','继续完成 ../plan.md 的 L2','继续完成 link.md 的 L2'])
    assert.throws(()=>run(text),undefined,text)
  for(const plan of ['仅引用 L2a','## L2a\n## L2a','## L2a-L2c','## L2\n~~~\n## L2a\n~~~','<!--\n## L2a\n-->']){
    writeFileSync(path,plan)
    assert.throws(()=>run('继续完成 L2'),undefined,plan)
  }
  for(const plan of ['L2: L2a L2b\nL3：L3a','L1a L2a L2b L3a L4a']){
    writeFileSync(path,plan)
    assert.deepEqual(run('再做 L2、L3，沿用上一轮安排。').stages,expected)
  }
  writeFileSync(path,'A1 A2 B1\n')
  assert.deepEqual(run('继续执行 A1 A2').stages,[{id:'A',tasks:['A1','A2']}])
})

test('continuing L2 L3 uses only the declared stage and substage columns of the inherited plan',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'lead-table-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const previous=previousRun(leadPlan({text:second.replace('examples/atlas/L0-L6/','')}))
  const run=(plan,text='继续完成 L2 L3')=>{
    writeFileSync(join(root,'plan.md'),plan)
    return leadPlan({text,root,previous}).stages
  }
  const header='| 阶段 | 子阶段 ID | 类型 | 依赖 |\n| --- | --- | :---: | ---: |'
  const rows=[
    '| **L2** 绘制插图 P1/P2 | `L2a` | C | L1b |',
    '| | `L2b` | C | L2a、L2z |',
    '| | `L2c` | C | L2b |',
    '| | `L2d` | C | L2c |',
    '| **L3** 校对图注 T1 | `L3a` | C | L2d |',
    '| | `L3b` | C | L3a |',
    '| | `L3c` | C | L3b |',
    '| | `L3d` | C | L3c |',
    '| **L6** 其他 | `L6A-1` | C | L3z |',
    '| | `L6A-2` | C | L2z |',
  ]
  const plan=[header,...rows].join('\n')
  const expected=[{id:'L2',tasks:['L2a','L2b','L2c','L2d']},{id:'L3',tasks:['L3a','L3b','L3c','L3d']}]
  const extras=['~~~md',plan,'~~~','<!--',plan,'-->','| 依赖 | 说明 |','| --- | --- |','| L2z | L3z |'].join('\n')
  assert.deepEqual(run('# L0–L6\n'+extras+'\n\n'+plan),expected)
  assert.deepEqual(run(plan,'继续完成 L3、L2 两个阶段，共八个任务'),[...expected].reverse())
  assert.deepEqual(run(plan,'继续完成 L2'),expected.slice(0,1))
  assert.deepEqual(run(plan,'继续完成 L2b'),[{id:'L2',tasks:['L2b']}])
  assert.throws(()=>run(plan,'继续完成 L6'))
  for(const invalid of [
    rows.join('\n'),plan.replace('子阶段 ID','依赖'),plan.replace('---','...'),
    plan.replace('类型','子阶段 ID'),plan+'\n\n'+header+'\n| L2 | L2e | C | L2d |',
    plan.replace('**L2** 绘制插图 P1/P2',''),plan.replace('**L2**','**L4**'),
    plan.replace('**L3** 校对图注 T1',''),plan.replace('`L2b`','`L3b`'),
    plan.replace('`L2b`',''),plan.replace('`L2b`','`L2b`、`L2z`'),
    plan.replace('`L2b`','`L2b-1`'),plan.replace('`L2b`','`L2a`'),
    plan.replace(rows[1]+'\n',''),plan.replace(rows[3],'| | `L2d` | C |'),
    plan.replace(rows[7],'L3 | `L3d` | C | L3c |'),
    plan.replace(rows[4],'\n'+rows[4]),plan+'\n\n'+plan,
    '## L4\n'+plan,'```md\n'+plan+'\n```',
  ])assert.throws(()=>run(invalid),undefined,invalid)
})

test('a request to preserve the previous delivery never adds that task to a new round',()=>{
  const text='继续完成 B1。隔离演练，保留 A1 的交付。开发只创建 second.txt。'
  const d=leadPlan({text})
  assert.deepEqual(d.stages,[{id:'B',tasks:['B1']}])
  assert.equal(d.text,text)
  assert.throws(()=>leadPlan({text:'继续完成 B1，参考 A1 和 A2'}))
})
