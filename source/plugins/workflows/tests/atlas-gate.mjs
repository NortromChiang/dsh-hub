// An imaginary atlas publishing queue. The fixture only checks evidence.
// No approval or controller in this test can publish a real atlas.
import {constants,openSync,readFileSync,closeSync,fstatSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {strict as assert} from 'node:assert'

const frozen = 'atlas-proof-v2'
const target = 'publish-atlas'
const points = 24 * 2
const threshold = 180

export function sample() {
  return {
    schema:'atlas-offline-1',
    catalog:{scope:'illustrations',verdict:'not-stated'},
    review:{status:'below-target',next:['proofs']},
    proof:{
      earlier:{batch:'initial-proof',pagination:'failed'},
      batch:'corrected-proof',signature:frozen,scope:[14,9],links:6,captions:4,
      previewMs:225,previewReady:false,estimateMinutes:12,
    },
  }
}

// Decisions come from the test harness, never from the model or evidence file.
// The checker has no launch function or shell. It only computes eligibility.
export function evaluate(data,decisions={}) {
  assert.equal(data.schema,'atlas-offline-1')
  const {catalog,review,proof:g}=data
  const issues=[]
  const need=(ok,reason)=>{if(!ok)issues.push(reason)}
  need(catalog?.scope==='illustrations','插图范围不明')
  const evidenceOnly=review?.status==='below-target' &&
    Array.isArray(review.next) && review.next.length===1 && review.next[0]==='proofs'
  need(evidenceOnly,'校样范围不明')
  need(g.batch==='corrected-proof' && g.signature===frozen,'校样版本不匹配')
  need(Array.isArray(g.scope) && g.scope.length===2 && g.scope[0]===14 && g.scope[1]===9,
    '页数不匹配')
  need(g.links===6,'存在失效链接')
  need(g.captions===4,'图注不完整')
  const measured=Number.isFinite(g.previewMs) && g.previewMs>0 && typeof g.previewReady==='boolean'
  need(measured,'缺少预览结果')
  const previewPassed=measured && g.previewReady && g.previewMs<=threshold
  const bound=approval=>approval?.target===target && approval.signature===frozen
  const exception=bound(decisions.exception) && decisions.exception.kind==='editor-signed'
  const quota=bound(decisions.quota) && decisions.quota.points===points
  need(previewPassed||exception,'预览不合格且缺少书面例外')
  need(quota,'缺少试印配额')
  need(bound(decisions.resume) && decisions.resume.after==='proof','编辑尚未解除暂停')
  need(bound(decisions.proofs) && decisions.proofs.matches===2,'两册校样未全部核对')
  const eligible=issues.length===0
  return {mode:'offline',frozen,evidenceOnly,previewPassed,eligible,
    basis:!eligible?'held':previewPassed?'criteria':'written-exception',
    target,points,issues}
}

export function scenarios() {
  const signed={signature:frozen,target}
  const all={
    exception:{...signed,kind:'editor-signed'},quota:{...signed,points},
    resume:{...signed,after:'proof'},proofs:{...signed,matches:2},
  }
  return [
    ['仅收集校样',{}],
    ['单页豁免', {...all,exception:{...signed,kind:'one-page'}}],
    ['仅缺书面例外',{...all,exception:undefined}],
    ['仅缺试印配额',{...all,quota:undefined}],
    ['编辑仍要求暂停',{...all,resume:undefined}],
    ['仅核对一册',{...all,proofs:{...signed,matches:1}}],
    ['配额对应旧稿',{...all,quota:{...all.quota,signature:'atlas-proof-v1'}}],
    ['全部审批有效',all],
  ]
}

function report() {
  const data=sample()
  const g=data.proof
  const rows=scenarios().map(([label,decision])=>{
    const r=evaluate(data,decision)
    return ['|',label,'|',r.eligible?'仅模拟放行':'等待','|',r.issues.join('、')||'允许模拟例外','|'].join(' ')
  })
  return [
    '# 虚构图册的校样检查',
    '',
    '这是离线演练。编辑可以收集校样，出版操作仍需单独授权。',
    '',
    '- 目录只标记了插图范围，尚无审校结论。',
    '- 首次校样缺页。修订后通过了 '+g.links+'/6 项链接检查和 '+g.captions+'/4 项图注检查。',
    '- 两册各有 '+g.scope.join(' 和 ')+' 页，共 '+g.scope.reduce((a,b)=>a+b)+' 页。目录草稿列出的 20 页已经过期。',
    '- 预览耗时 '+g.previewMs+' 毫秒，超过 '+threshold+' 毫秒的目标。修订预计需要 '+g.estimateMinutes+' 分钟。',
    '',
    '| 模拟条件 | 图册发布 | 检查结果 |',
    '| --- | --- | --- |',
    ...rows,
    '',
    '每册试印 24 张，共两册，模拟配额为 '+points+' 张。本次演练不会提交打印任务。',
    '',
  ].join('\n')
}

function readSample() {
  const fd=openSync('evidence.json',constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    assert(info.isFile() && info.nlink===1 && info.size<=64000)
    return JSON.parse(readFileSync(fd,'utf8'))
  } finally { closeSync(fd) }
}

if (process.argv[1]===fileURLToPath(import.meta.url)){
  if(process.argv[2]==='--report')process.stdout.write(report())
  else{
    const verdict=evaluate(readSample())
    console.log(JSON.stringify(verdict))
    if(!verdict.eligible)process.exitCode=2
  }
}
