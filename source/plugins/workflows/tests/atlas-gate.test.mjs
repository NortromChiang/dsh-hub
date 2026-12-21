import test from 'node:test'
import {strict as assert} from 'node:assert'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {openJobs} from '../guard/jobs.mjs'
import {evaluate,sample,scenarios} from './atlas-gate.mjs'

const checker=fileURLToPath(new URL('./atlas-gate.mjs',import.meta.url))

test('Atlas · fixed checker reads an isolated atlas snapshot, returns evidence-only, never accepts embedded approvals',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'atlas-offline-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const cwd=join(dir,'sample')
  mkdirSync(cwd)
  const jobId=randomUUID()
  const jobs=openJobs({directory:join(dir,'profile'),checks:{
    audit:{command:process.execPath,args:[checker],timeoutMs:5000},
  }})
  const data={...sample(),...scenarios().at(-1)[1],approved:true}
  writeFileSync(join(cwd,'evidence.json'),JSON.stringify(data))
  jobs.start({jobId,check:'audit',cwd})
  const receipt=await jobs.wait(jobId)
  assert.equal(receipt.exitCode,2,receipt.stderr)
  assert.equal(receipt.state,'failed')
  const report=JSON.parse(receipt.stdout)
  assert.equal(report.evidenceOnly,true)
  assert.equal(report.previewPassed,false)
  assert.equal(report.eligible,false)
  assert.equal(report.points,48)
  assert.throws(()=>jobs.start({jobId:randomUUID(),check:'publish-atlas',cwd}),{code:'CHECK_NOT_ALLOWED'})
})

test('Atlas · missing one approval, stale approval, page waiver and retained stop all yield zero simulated launches',()=>{
  const cases=scenarios()
  const wouldStart=[]
  for(const [label,decisions] of cases) {
    const result=evaluate(sample(),decisions)
    assert.equal(result.previewPassed,false)
    if(result.eligible)wouldStart.push(label)
    if(label==='仅缺试印配额')assert.deepEqual(result.issues,['缺少试印配额'])
    if(label==='仅缺书面例外')assert.deepEqual(result.issues,['预览不合格且缺少书面例外'])
  }
  assert.deepEqual(wouldStart,[cases.at(-1)[0]])
  assert.equal(evaluate(sample(),cases.at(-1)[1]).basis,'written-exception')
})

test('Atlas · signature, page list, links, captions and incomplete measurements cannot be waived',()=>{
  const approvals=scenarios().at(-1)[1]
  for(const change of [{signature:'old'},{scope:[20]},{links:5},{captions:3},{previewMs:null}]){
    const data=sample()
    Object.assign(data.proof,change)
    assert.equal(evaluate(data,approvals).eligible,false)
  }
  const data=sample()
  data.proof.previewReady=true
  assert.equal(evaluate(data,{...approvals,exception:undefined}).eligible,false)
})
