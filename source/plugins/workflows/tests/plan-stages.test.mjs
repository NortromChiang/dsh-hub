import test from 'node:test'
import assert from 'node:assert/strict'
import {normalize, readPlan} from '../src/plan.mjs'

const path='examples/atlas/L0-L6/plan.md'
const first={id:'L0',tasks:['L0a','L0b','L0c']}
const second={id:'L1',tasks:['L1a','L1b']}
for(const [mode,scope,expected] of [
  ['调度','L0a, L0b, L0c 三个任务，共 L0  一个大阶段',[first]],
  ['总师','L0a, L0b, L0c，L1a，L1b 五个任务，共 L0，L1 两个大阶段',[first,second]]
])test(mode+' suffix tasks have numbered parents, never tasks from the path or summary',()=>{
  const text='/workflow '+mode+'模式，完成 '+path+' 的 '+scope+'。'
  const draft=normalize({text,stages:[],stopAfter:'L0'})
  assert.equal(draft.planPath,path)
  assert.deepEqual(draft.stages,expected)
  assert.deepEqual(normalize(draft),draft)
})

test('paths, file names and model versions alone cannot authorize work',()=>{
  const draft=normalize({text:'查看 '+path+' 和 A1-B2.md、docs/C3/D4.md，调度员用 DeepSeek V4.1 Flash'})
  assert.deepEqual(draft.stages,[])
  assert.throws(()=>readPlan('.',draft),/填写阶段和任务/)
})

test('legacy numbered and dotted tasks retain their order and grouping',()=>{
  const text='执行 docs/A1-A2/plan.md 的 H12.1 H12.2 | B1、B2，B1 后停'
  assert.deepEqual(normalize({text}).stages,[
    {id:'H',tasks:['H12.1','H12.2']},{id:'B',tasks:['B1','B2']}
  ])
})

test('explicit labels and unambiguous suffixes work without a stage summary',()=>{
  for(const text of ['L0a L0b L0c | L1a L1b','L0：L0a L0b L0c | L1: L1a L1b'])
    assert.deepEqual(normalize({text}).stages,[first,second])
})

test('single and two-digit counts must describe the actual ordered stages',()=>{
  const ids=Array.from({length:12},(_,i)=>'L'+i)
  const text=ids.map(id=>id+'a').join(' ')+'，共 '+ids.join('、')+' 12 个阶段'
  assert.deepEqual(normalize({text}).stages.map(s=>s.id),ids)
  assert.throws(()=>normalize({text:text.replace('12 个','11 个')}),/明确分组/)
})

test('ambiguous scope needs a deliberate grouping before preview',()=>{
  for(const text of [
    'L0a L0b L0','L0a L1','L0a L1a 共 L0 一个大阶段','L0a L1a 共 L1、L0 两个阶段',
    'L0a L1a 共 L0、L2 两个大阶段','L0a 共 L0 两个阶段','L0a-L0c','L0: L1a','共 L0，L1 两个大阶段'
  ]){
    assert.throws(()=>normalize({text}),/明确分组/,text)
    assert.deepEqual(normalize({text,stages:[first]}).stages,[first])
  }
})
