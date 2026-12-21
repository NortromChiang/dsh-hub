import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {advance,makeRun} from '../src/flow.mjs'
import {digest,normalize} from '../src/plan.mjs'
import {nativeProof,nativeReply} from '../src/native-contract.mjs'

function checkout(t,text='A1 A2'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'workflow-manifest-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const run=makeRun({draft:normalize({text}),owner:'owner',workspaceId:'work',
    plan:text,execution:'native',hostId:'host',profileHash:'fixture'})
  const write=(name,value)=>writeFileSync(join(root,name),value)
  let id=0
  function reply(kind,fields={}){
    const result=nativeReply(run.current.role,JSON.stringify({kind,text:kind,reason:'checked',...fields}))
    const proof=nativeProof(root,run,{id:String(++id)},result)
    advance(run,result,proof)
    return proof
  }
  reply('dispatch')
  reply('plan')
  return {root,run,write,reply}
}

test('a later task cannot silently adopt unrelated edits to a prior delivery',t=>{
  for(const text of ['A1 A2','A1 B1']){
    const {write,reply,run}=checkout(t,text)
    write('first','aaa')
    const original=reply('submit',{paths:['first']})
    reply('pass')
    if(text==='A1 B1')reply('pass')
    reply('plan')
    write('second','bbb')
    write('first','ccc')
    const before=structuredClone(run)
    assert.throws(()=>reply('submit',{paths:['second']}),/未申报.*first/)
    assert.deepEqual(run,before)
    const revised=reply('submit',{paths:['first','second']})
    assert.equal(original.manifest[0].sha256,digest('aaa'))
    assert.equal(revised.manifest[0].sha256,digest('ccc'))
    assert.equal(reply('pass').hash,revised.hash)
    assert.equal(reply('pass').hash,revised.hash)
  }
})

test('review rework preserves unchanged files, including those in the rejected candidate',t=>{
  const {write,reply}=checkout(t,'A1')
  write('first','aaa')
  write('second','bbb')
  const rejected=reply('submit',{paths:['first','second']})
  reply('return')
  write('first','ccc')
  write('second','ddd')
  assert.throws(()=>reply('submit',{paths:['second']}),/未申报.*first/)
  write('first','aaa')
  const resubmitted=reply('submit',{paths:['second']})
  assert.deepEqual(resubmitted.manifest[0],rejected.manifest[0])
  assert.notEqual(resubmitted.hash,rejected.hash)
})
