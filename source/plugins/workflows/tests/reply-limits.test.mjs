import {test} from 'node:test'
import assert from 'node:assert/strict'
import {validateReply} from '../src/flow.mjs'
import {nativeReply,nativePrompt} from '../src/native-contract.mjs'

const submit={kind:'submit',text:'处理完毕',reason:'验证完成',paths:['out']}
const read=fields=>nativeReply('develop',JSON.stringify({...submit,...fields}))

test('only native replies get the larger reason field, with no change to other field or role boundaries',()=>{
  const reason='证'.repeat(16000)
  assert.equal(read({reason}).reason,reason)
  assert.throws(()=>validateReply('develop',JSON.stringify({...submit,reason,native:true})),/reason.*16000.*4000/)
  assert.throws(()=>nativeReply('review',JSON.stringify(submit)),/角色/)
  assert.throws(()=>nativeReply('review',JSON.stringify({...submit,kind:'pass',files:{}})),/非开发/)
  for(const [field,max] of [['text',8000],['reason',16000],['recommendation',4000]]){
    assert.equal(read({[field]:'甲'.repeat(max)})[field].length,max)
    assert.throws(()=>read({[field]:'甲'.repeat(max+1)}),new RegExp(field+'.*'+(max+1)+'.*'+max))
    for(const value of [false,0,null,[],{}])
      assert.throws(()=>read({[field]:value}),new RegExp(field+'.*字符串'))
  }
  assert.equal(nativeReply('design','{"kind":"plan","text":"设计"}').kind,'plan')
  assert.throws(()=>read({reason:' '}),/验证依据/)
  assert.throws(()=>read({paths:[false]}),/paths.*字符串/)
  assert.throws(()=>read({deletedPaths:['a'.repeat(1025)]}),/deletedPaths.*1025.*1024/)
  const paths=Array.from({length:256},(_,i)=>String(i))
  assert.equal(read({paths}).paths.length,256)
  assert.throws(()=>read({paths,deletedPaths:['another']}),/paths.*deletedPaths.*257.*256/)
})

test('the raw and canonical JSON caps are independent and report exact lengths',()=>{
  const json=JSON.stringify({...submit,note:''})
  const atLimit=json.replace('"note":""','"note":"'+ 'x'.repeat(64000-json.length)+'"')
  const raw='精'.repeat(35999)+'\n'+atLimit
  assert.equal(raw.length,100000)
  assert.equal(nativeReply('develop',raw).kind,'submit')
  assert.throws(()=>nativeReply('develop','长'+raw),/原始回复.*100001.*100000/)
  assert.throws(()=>nativeReply('develop',atLimit.replace('xxx','xxxx')),/JSON.*64001.*64000/)
})

test('a long architect answer can use a marked excerpt without mutating the decision record',()=>{
  const reason='证'.repeat(16000)
  const decision={text:'已裁决',reason,id:'D-01'}
  const r={id:'run',mode:'architect',current:{role:'design'},decisions:[decision],stages:[],sessions:[],
    instructions:Array(8).fill('指'.repeat(4000)),text:'文'.repeat(24000),reply:{decision}}
  assert.ok(nativePrompt(r).includes(reason))
  r.decisions=Array.from({length:32},(_,i)=>({id:'D-'+i,text:'结'.repeat(600),reason}))
  const prompt=nativePrompt(r)
  assert.ok(prompt.length<=100000)
  assert.match(prompt,/完整依据见决策记录/)
  assert.equal(r.reply.decision.reason,reason)
})
