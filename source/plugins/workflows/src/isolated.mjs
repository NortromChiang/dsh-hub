// Offline fixtures never consume provider credentials or invoke a model.
import {setTimeout as sleep} from 'node:timers/promises'
import {check,digest} from './plan.mjs'
import {mediated} from './adjudication.mjs'
import {step} from './flow.mjs'

const sum='export const sum = (a, b) => a + b\n'
const csv = fixed=>'export function parse(text) {\n'+
  '  const values = text.trim().split(/\\r?\\n/).slice(1).map(row => row.split(",")[1])\n'+
  '  return values'+(fixed?'.filter(v => v?.trim())':'')+'.map(Number)\n}\n'+
  'export const total = text => parse(text).reduce((a,b) => a + b,0)\n'
export function sample(r){
  if(/CSV/i.test(r.text))return 'csv'
  if(/求和|加法|\bsum\b/i.test(r.text))return 'sum'
  return 'records'
}
export function filesFor(r){
  const [,t]=step(r)
  if(sample(r)==='sum')return {'sum.mjs':sum}
  if(sample(r)==='csv')return {'csv.mjs':csv(t.revision>0||r.stages[0].tasks[0]!==t)}
  const a=r.stages.findIndex(s=>s.id===r.current.stageId)+1,b=t.id.length
  return {[t.id+'.json']:JSON.stringify({id:t.id,a,b,result:a+b})+'\n'}
}
export function offline({guard,delay=100}) {
  return {
    inspect:()=>({ok:true}),
    preflight:async()=>({ok:true}),
    async dispatch(a,r){
      const {binding:b}=a
      const token={operation:'dispatch',actionId:a.id,runId:r.id,sessionId:b.sessionId,workspaceId:b.workspaceId,
        hostId:b.hostId,version:a.version,binding:b,prompt:digest(a.prompt)}
      guard.consume(guard.issue(token),token)
      const base={id:a.id,runId:r.id,version:a.version,sessionId:b.sessionId,model:b.model,effort:b.effort,provider:b.provider}
      try {await sleep(delay,undefined,{signal:a.signal})}catch{return {...base,status:'cancelled'}}
      const [,t]=step(r)
      function answer(){
        if(r.report)return {kind:'report',text:r.stages.map(s=>s.id+' '+(s.status==='passed'?'已通过':s.status)).join('，')+'。决定 '+r.decisions.map(d=>d.id+' '+d.text+(d.reason?' 依据为'+d.reason:'')).join('。')}
        if(r.adjudication)return {kind:'adjudicate',returnId:r.adjudication.returnId,text:'修复空值处理，保持接口。',
          reason:'遵循现有数据格式。',rulings:[
            {id:'R1',decision:'adopt',reason:'独立样例失败',instruction:'跳过空字段并保留零值，验证样本数与汇总。'},
            {id:'R2',decision:'dismiss',reason:'全局计划未授权更换输入格式。'}]}
        if(r.question)return {kind:'answer',text:'跳过空值并保留有效记录。',reason:'零是有效输入，空值缺少观测，须避免改变样本数。'}
        if(b.role===r.mode)return {kind:'dispatch',text:'按确认顺序串行处理，每阶段独立验收。',reason:'先核实当前阶段，再解锁后续任务。'}
        if(b.role==='design'){
          if(sample(r)==='csv'&&!r.reply&&!r.decisions.some(d=>d.text.includes('跳过空值')))
            return {kind:'question',text:'CSV 空值应当如何处理？',recommendation:'跳过空值并保留有效记录。'}
          const plan={sum:'实现双参数求和，检查 2 + 3、负数和零。',csv:'解析两列 CSV，跳过空值，检查有效数值和汇总。',records:'生成样本并复算结果，检查文件与任务编号一致。'}
          return {kind:'plan',text:t.id+' '+plan[sample(r)]+(t.feedback?' 修订要求 '+t.feedback:'')}
        }
        if(b.role==='develop')return {kind:'submit',text:t.id+' 提交可复核样本。',files:filesFor(r)}
        if(mediated(r)&&b.role==='review'&&!t.candidate.ok)return {kind:'return',text:'样例检查失败，另有格式建议。',
          reason:t.candidate.summary,items:[
            {id:'R1',text:'空字段被计入样本',reason:t.candidate.summary,required:true},
            {id:'R2',text:'改用制表符分隔',reason:'减少转义',required:false}]}
        if(b.role==='review'&&!t.candidate.ok)return {kind:'return',text:'样本未通过，修正后复测。'+t.candidate.summary}
        return {kind:'pass',text:'独立复核本次提交，最终结论以检查程序为准。'}
      }
      return {...base,status:'completed',requestRef:'fixture-'+a.id,text:JSON.stringify(answer())}
    },
    async reconcile(){return {status:'unknown'}},
    validate(r,files){check(digest(files)===digest(filesFor(r)),'禁止执行非内置样本')}
  }
}
