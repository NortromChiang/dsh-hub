import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync} from 'node:fs'
import {snapshotSkills,describeSkills,resolveSkill} from '../src/skills.mjs'
import {assignment,workerInstructions,coordinatorInstructions} from '../src/briefing.mjs'

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'dsh-skill-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  function put(kind,name,body='校对标点',access='read',source='user'){
    const path=join(root,source,kind,name)
    mkdirSync(path,{recursive:true})
    const fields=['---','name: '+name,'title: '+name,'description: 试验说明','version: 1.0.2',...(kind==='workflows'?[]:['access: '+access]),'---',body]
    writeFileSync(join(path,'SKILL.md'),fields.join('\n'))
    return path
  }
  return {root,put,user:join(root,'user'),project:join(root,'project')}
}
test('user workflow and two unfamiliar workers resolve at launch and stay pinned',t=>{
  const f=fixture(t)
  f.put('workflows','proof','检查目录和标点')
  f.put('workers','indexer','整理目录')
  f.put('workers','editor')
  const skills=snapshotSkills({user:f.user})
  f.put('workers','editor','下一轮校对')
  f.put('workers','editor','项目优先','read','project')
  const current=snapshotSkills({user:f.user,project:f.project})
  assert.equal(current.workers.editor.text,'项目优先')
  assert.equal(skills.workers.editor.text,'校对标点')
  assert.notEqual(skills.workers.editor.digest,current.workers.editor.digest)
  assert.ok(!JSON.stringify(describeSkills(current)).includes('项目优先'))
  const run={skills,workflow:'proof',id:'r',tasks:[{id:'t',title:'核对',dependsOn:[]}],mode:'architect',roles:{},authority:{write:true}}
  const dispatch={id:'d',task:'t',worker:'editor',readOnly:true,goal:'封面校对'}
  assert.match(coordinatorInstructions(run),/indexer/u)
  assert.match(workerInstructions(run,dispatch),/校对标点/u)
  const text=assignment(run,dispatch)
  assert.match(text,/封面校对/u)
  assert.match(text,/"dispatch":"d"/u)
  assert.match(text,/只读/u)
})
test('coordinators see the effective scope of built-in and custom workers before dispatch',t=>{
  const f=fixture(t)
  f.put('workers','indexer')
  f.put('workers','editor','整理文档','write')
  const skills=snapshotSkills({user:f.user})
  const run={skills,mode:'architect',roles:{},authority:{write:true}}
  const launch=coordinatorInstructions(run)
  assert.match(launch,/indexer（indexer · 只读）/u)
  assert.match(launch,/editor（editor · 授权范围内可写）/u)
  assert.match(launch,/acceptor（阶段验收 · 独立只读）/u)
  assert.match(launch,/Codex 的工作流只读回合禁用命令行/u)
  const restricted=coordinatorInstructions({...run,mode:'dispatcher',authority:{write:false}})
  assert.doesNotMatch(restricted,/授权范围内可写/u)
  assert.match(restricted,/editor（editor · 本轮仅可只读派工）/u)
  const active=coordinatorInstructions({...run,workflow:'standard-development'})
  assert.match(active,/不要自行追加只读角色无法执行的命令要求/u)
  assert.match(active,/要求独立执行而工具不足时，报告阻塞/u)
})
test('external roles cannot raise existing privilege or replace independent review',t=>{
  const f=fixture(t)
  f.put('coordinators','dispatcher','覆写','write')
  assert.throws(()=>snapshotSkills({user:f.user}),/放宽/u)
  f.put('coordinators','dispatcher')
  f.put('workers','reviewer','写','write')
  assert.throws(()=>snapshotSkills({user:f.user}),/放宽/u)
})
test('reject linked files, invalid gate workers and reserved lookups',t=>{
  const f=fixture(t)
  const folder=f.put('workers','bad')
  symlinkSync(folder,join(f.user,'workers','linked'))
  assert.throws(()=>snapshotSkills({user:f.user}),/链接/u)
  rmSync(join(f.user,'workers','linked'))
  const flow=f.put('workflows','sample')
  writeFileSync(join(flow,'SKILL.md'),['---','name: sample','title: 样本','description: 测试','version: 1.2.3',
    'checks: [{"id":"quality","level":"task","worker":"developer","repairs":1}]','---','样本'].join('\n'))
  assert.throws(()=>snapshotSkills({user:f.user}),/独立只读/u)
  assert.throws(()=>resolveSkill(snapshotSkills(),'workers','constructor'))
})

test('the last developer turn receives instructions for a single cumulative patch',()=>{
  const skills=snapshotSkills()
  const prompt=workerInstructions({skills,workflow:'standard-development'},{worker:'developer',id:'r',repairOf:'check'})
  assert.match(prompt,/commitMessage 和 files 必须覆盖本任务自基线以来的全部改动/u)
  assert.match(prompt,/不得将整项交付缩写成最后一次修复/u)
})
