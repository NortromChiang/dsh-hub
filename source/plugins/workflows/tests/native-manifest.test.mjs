import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {advance,makeRun} from '../src/flow.mjs'
import {digest,normalize} from '../src/plan.mjs'
import {nativePrompt,nativeProof,nativeReply,verifyHandOff} from '../src/native-contract.mjs'

function checkout(t,text='A1 A2',legacy=false){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'workflow-manifest-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const run=makeRun({draft:normalize({text}),owner:'owner',workspaceId:'work',
    plan:text,execution:'native',hostId:'host',profileHash:'fixture'})
  // These tests reproduce the pre-adjudication review and resubmission protocol.
  if(legacy)delete run.reworkPolicy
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
  const {write,reply}=checkout(t,'A1',true)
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

test('a review with empty path lists returns to development and requires a fresh review and acceptance',t=>{
  const {write,reply,run,context}=checkout(t,'L0a',true)
  const empty={paths:[],deletedPaths:[]}
  const hint=/仅开发的 kind=submit 回执使用 paths 和 deletedPaths/
  assert.match(nativePrompt(run),hint)
  write('out','v1')
  const first=reply('submit',{paths:['out']})
  assert.match(nativePrompt(run),hint)
  const finding={text:'修复零值处理',reason:'零值用例失败'}
  assert.equal(reply('return',{...finding,...empty}),undefined)
  assert.equal(run.current.role,'develop')
  assert.equal(context().feedback,finding.text)
  assert.equal(context().returnHistory.items[0].reason,finding.reason)
  assert.deepEqual(run.evidence,[first])
  write('out','v2')
  const revised=reply('submit',{paths:['out'],deletedPaths:[]})
  assert.notEqual(revised.hash,first.hash)
  write('out','unexpected change')
  assert.throws(()=>reply('pass',empty),/交付文件已变化/)
  write('out','v2')
  assert.equal(reply('pass',empty).hash,revised.hash)
  assert.equal(run.current.role,'accept')
  assert.match(nativePrompt(run),hint)
  assert.equal(reply('pass',empty).hash,revised.hash)
  assert.equal(run.phase,'completed')
})

test('non-submit replies normalize only absent or empty path arrays and cannot claim a delivery',()=>{
  for(const [role,kinds] of Object.entries({
    architect:['dispatch','answer','report'],dispatcher:['dispatch','report'],
    design:['plan','question'],develop:['question'],review:['pass','return','question'],accept:['pass','return','question'],
  }))for(const kind of kinds){
    const base={kind,text:'说明',reason:'依据',...(kind==='question'?{recommendation:'建议'}:{})}
    const read=extra=>nativeReply(role,JSON.stringify({...base,...extra}))
    for(const fields of [{},{paths:[]},{deletedPaths:[]},{paths:[],deletedPaths:[]}])
      assert.deepEqual(read(fields),base)
    for(const field of ['paths','deletedPaths']){
      for(const value of [['out'],[null],{},'out','',null,false,0])
        assert.throws(()=>read({paths:[],deletedPaths:[],[field]:value}),new RegExp(field))
    }
    for(const files of [[],{},null,false,{'out':'unexpected'}])
      assert.throws(()=>read({paths:[],deletedPaths:[],files}),/不能修改文件/)
    if(role!=='develop')assert.throws(()=>read({kind:'submit',paths:['out']}),/角色/)
  }
  const empty={paths:[],deletedPaths:[],text:'结论'}
  assert.throws(()=>nativeReply('review',JSON.stringify({...empty,kind:'pass'})),/验证依据/)
  assert.throws(()=>nativeReply('develop',JSON.stringify({...empty,kind:'submit',reason:'依据'})),/实际交付文件/)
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

test('a complete native JSON block may follow progress but cannot bypass structure, limits or role validation',()=>{
  const json=JSON.stringify({kind:'pass',text:'通过',reason:'本次核验通过'})
  const read=(progress,last=json,offset=progress.length)=>nativeReply('review',progress+last,offset)
  assert.deepEqual(read('🔎 已验证','  '+json+' '),JSON.parse(json))
  assert.deepEqual(read(json.slice(0,23),json.slice(23)),JSON.parse(json))
  assert.deepEqual(nativeReply('review','进度\n```json\n'+json+'\n```'),JSON.parse(json))
  for(const head of ['上一结论'+json,'{"nested":','[','{}','进度```json','~~~']){
    assert.throws(()=>read(head),/没有结构化结论/)
  }
  for(const tail of [json+'尾注',json+'```',json+json,json.slice(0,-1)]){
    assert.throws(()=>read('进度',tail),/没有结构化结论/)
  }
  for(const offset of [null,0,1,-1,2.1,'2',Infinity,999])assert.throws(()=>read('进度',json,offset),/没有结构化结论/)
  assert.throws(()=>nativeReply('review','进度'+json),/没有结构化结论/)
  assert.throws(()=>read('进度',json.replace('pass','submit')),/动作不属于/)
  assert.throws(()=>read('进度',json.replace('本次核验通过','')),/验证依据/)
  assert.throws(()=>read('报'.repeat(100000)),/原始回复/)
  assert.throws(()=>read('进度',json.replace('通过','好'.repeat(8001))),/text 实际/)
})
