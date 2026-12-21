import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {advance,makeRun} from '../src/flow.mjs'
import {digest,normalize} from '../src/plan.mjs'
import {nativePrompt,nativeProof,nativeReply,verifyHandOff} from '../src/native-contract.mjs'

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
  const context=()=>JSON.parse(nativePrompt(run).split('\n').find(line=>line.startsWith('{"run":')))
  return {root,run,write,reply,context}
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

test('deletions bind prior contents and stay absent through review, acceptance and later tasks',t=>{
  const {root,write,run,reply,context}=checkout(t,'A1 A2 B1')
  mkdirSync(join(root,'old'))
  const deletedPaths=['old/one','old/two']
  for(const name of deletedPaths)write(name,name)
  const first=reply('submit',{paths:deletedPaths})
  assert.deepEqual(first.manifest,deletedPaths.map(name=>({name,bytes:name.length,sha256:digest(name)})))
  reply('pass')
  reply('plan')
  rmSync(join(root,'old'),{recursive:true})
  write('other','ok')
  assert.throws(()=>reply('submit',{paths:['other']}))
  const deletion=reply('submit',{paths:[],deletedPaths})
  assert.deepEqual(deletion.manifest,deletedPaths.map(name=>({name,missing:true,previousSha256:digest(name)})))
  assert.deepEqual(context().deletedPaths,deletedPaths)
  assert.deepEqual(context().files,[])
  mkdirSync(join(root,'old'))
  for(const role of ['review','accept']){
    assert.equal(run.current.role,role)
    if(role==='accept'){
      assert.deepEqual(context().stageResults[1].deletedPaths,deletedPaths)
      assert.deepEqual(context().stageResults[1].paths,[])
    }
    verifyHandOff(root,run)
    write('old/one','old/one')
    assert.throws(()=>verifyHandOff(root,run),/仍存在/)
    assert.throws(()=>reply('pass'),/仍存在/)
    rmSync(join(root,'old/one'))
    assert.equal(reply('pass').hash,deletion.hash)
  }
  reply('plan')
  write('old/one','restored')
  assert.throws(()=>reply('submit',{paths:['other']}),/仍存在/)
  const restored=reply('submit',{paths:['other','old/one']})
  assert.deepEqual(restored.manifest.slice(0,2),[
    {name:'old/one',bytes:8,sha256:digest('restored')},deletion.manifest[1]])
  reply('pass')
  reply('pass')
  assert.equal(run.phase,'completed')
})

test('unverified absence is disclosed separately and cannot prove a deletion-only delivery',t=>{
  const {root,reply,write,context}=checkout(t,'A1')
  const deletedPaths=['unknown']
  assert.throws(()=>reply('submit',{paths:[],deletedPaths}),/缺少原件/)
  write('file','ok')
  const proof=reply('submit',{paths:['file'],deletedPaths})
  assert.deepEqual(proof.manifest.at(-1),{name:'unknown',missing:true,unverified:true})
  assert.match(proof.summary,/仅确认缺失/)
  assert.deepEqual(context().unverifiedMissingPaths,deletedPaths)
  assert.equal(context().deletedPaths,undefined)
  write('unknown','unexpected')
  assert.throws(()=>reply('pass'),/仍存在/)
  rmSync(join(root,'unknown'))
  reply('pass')
  const stage=context().stageResults[0]
  assert.deepEqual(stage.paths,['file'])
  assert.deepEqual(stage.unverifiedMissingPaths,deletedPaths)
  assert.equal(stage.deletedPaths,undefined)
  reply('pass')
})

test('a stale original manifest or repeated declaration cannot authorize another deletion',t=>{
  const {root,reply,write,run}=checkout(t,'A1 A2 A3')
  write('file','ok')
  const first=reply('submit',{paths:['file']})
  reply('pass')
  reply('plan')
  rmSync(join(root,'file'))
  const deletion={paths:[],deletedPaths:['file']}
  first.manifest[0].sha256=digest('other')
  assert.throws(()=>reply('submit',deletion),/清单与快照不符/)
  first.manifest[0].sha256=digest('ok')
  reply('submit',deletion)
  reply('pass')
  reply('plan')
  assert.throws(()=>reply('submit',deletion),/缺少原件/)
  assert.equal(run.current.role,'develop')
})

test('invalid or ambiguous deletion claims fail closed without following links',t=>{
  const {root,reply,write,run}=checkout(t)
  write('file','ok')
  write('still-here','ok')
  mkdirSync(join(root,'real'))
  symlinkSync('real',join(root,'link'))
  symlinkSync('missing',join(root,'broken'))
  for(const deletedPaths of [
    null,'one',[null],[{}],['file'],['still-here'],['real'],['file/child'],['link/gone'],['broken'],
    ['broken/child'],['../gone'],['./gone'],['.git/HEAD'],['dir/.GIT/config'],['dir//gone'],
    ['dir\\gone'],['gone\0extra'],[join(root,'gone')],Array.from({length:256},(_,i)=>String(i)),
  ]){
    assert.throws(()=>reply('submit',{paths:['file'],deletedPaths}))
    assert.equal(run.evidence.length,0)
  }
  reply('submit',{paths:['file']})
  assert.throws(()=>reply('pass',{deletedPaths:['file']}))
})
