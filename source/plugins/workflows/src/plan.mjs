import {openSync, closeSync, fstatSync, constants, readFileSync, realpathSync} from 'node:fs'
import {join, sep, isAbsolute} from 'node:path'
import {createHash} from 'node:crypto'

export const digest = data => createHash('sha256').update(typeof data === 'string' ? data : JSON.stringify(data)).digest('hex')
export const check = (condition, message) => { if (!condition) throw new Error(message) }
export const names = Object.freeze({architect:'总师',dispatcher:'调度员',design:'设计',develop:'开发',review:'评审',accept:'验收'})
const agy={provider:'agy',model:'Gemini Neon',effort:'xhigh'}
const defaults={
  architect:agy, dispatcher:{provider:'deepseek',model:'DeepSeek V4.1 Flash',effort:'max'},
  design:agy, develop:agy, review:{provider:'codex',model:'GPT-6.2 Sol',effort:'ultra'},
  accept:{provider:'codex',model:'GPT-6.3 Astra',effort:'ultra'}
}
export function defaultDraft(){
  return {mode:'architect',text:'',planPath:'',stages:[],roles:structuredClone(defaults),stopAfter:'',budgetCents:0}
}
const uniq = arr => new Set(arr).size === arr.length
const compact = s => String(s??'').trim()
function parseStages(text){
  const ambiguous='阶段与任务范围不明确，请在“阶段和任务”中明确分组，例如 A0: A0a A0b | A1: A1a'
  // A plan path can contain both task IDs and milestone ranges. Neither grants scope.
  text=text.replace(/[\w./\\-]+/gu,word=>/[/\\]/u.test(word)||/\.md$/iu.test(word)?' ':word)
    .replace(/DeepSeek\s+V\d+(?:\.\d+)*\b/giu,' ')
  check(!/\b[A-Z]\d{1,3}(?:[a-zA-Z]|(?:\.\d+)*)\s*[-–—~～至到]\s*[A-Z]\d/u.test(text),ambiguous)
  const summaries=[]
  const summary=/(?:共计?|分为)\s*([A-Z]\d{0,3}(?:[\s,，、和与及|]+[A-Z]\d{0,3})*)\s*(?:(\d+|[一二两三四五六七八九十])\s*(?:个\s*)?)?大?阶段/gu
  text=text.replace(summary,(_,list,count)=>{
    const ids=list.split(/[\s,，、和与及|]+/u)
    if(count)check(ids.length===(Number(count)||'零一二三四五六七八九十'.indexOf(count.replace('两','二'))),ambiguous)
    summaries.push(ids)
    return ' '
  })
  text=text.replace(/\b([A-Z]\d{1,3})\s*[:：]\s*(?=([A-Z]\d{1,3})[a-zA-Z]\b)/gu,(_,label,parent)=>{
    check(label===parent,ambiguous)
    return ' '
  })
  const tasks=[...new Set(text.match(/(?<![\w.-])[A-Z]\d{1,3}(?:[a-zA-Z]|(?:\.\d+)*)(?![\w.-])/gu)??[])]
  const rows=[]
  const numbered=new Map()
  for (const task of tasks) {
    // A1 and A1.2 belong to A. A1a belongs to A1. Do not guess what bare A1
    // means if both conventions are used for the same letter.
    const suffix=/[a-zA-Z]$/u.test(task)
    check(!numbered.has(task[0])||numbered.get(task[0])===suffix,ambiguous)
    numbered.set(task[0],suffix)
    const id=suffix?task.slice(0,-1):task[0]
    if(rows.at(-1)?.id!==id)rows.push({id,tasks:[]})
    rows.at(-1).tasks.push(task)
  }
  for(const ids of summaries)check(ids.length===rows.length&&ids.every((id,i)=>rows[i].id===id),ambiguous)
  return rows
}
function role(input, fallback) {
  // A partial provider selection cannot inherit another provider's model.
  if(input?.provider && input.provider!==fallback.provider)
    fallback=Object.values(defaults).find(r=>r.provider===input.provider)
  const r={...fallback,...input}
  check(['agy','codex','deepseek','api'].includes(r.provider),'未知提供方')
  for(const field of ['model','effort','account']){
    if(field==='account' && !r[field]) continue
    check(typeof r[field]==='string' && /^[\p{L}\p{N} ._:/@+-]{1,128}$/u.test(r[field]) && r[field].trim(),'模型、思考档位或账号引用不合法')
  }
  return {provider:r.provider,model:r.model.trim(),effort:r.effort.trim(),...(r.account?{account:r.account}:{})}
}
// The desktop loads a classic script. Keep this grammar aligned with both
// entry points through the shared command cases in tests/ui.test.mjs.
const roleError='请核对评审或验收的模型与思考档位，每个角色只能指定一组。例如，评审和验证都用 GPT-6.2 Sol ultra。'
function roleRequests(text) {
  const out={}
  const assign=/((?:评审|验收|验证)(?:\s*[和与及、，,/]\s*(?:评审|验收|验证))?)\s*(?:模型\s*)?(?:都|均)?(?:改为|设为|改用|使用|采用|是|为|用|[:：=])\s*gpt/giu
  for(const hit of text.matchAll(assign)){
    const spec=/^[\s-]*(\d+(?:\.\d+)?)[\s-]+([a-z][a-z0-9]*)\s+([a-z][\w-]*)(?=$|[\s,，。；;、.!！）)])/iu.exec(text.slice(hit.index+hit[0].length))
    if(!spec)return null
    const model='GPT-'+spec[1]+' '+spec[2][0].toUpperCase()+spec[2].slice(1).toLowerCase()
    const effort=spec[3].toLowerCase()
    for(const name of hit[1].match(/评审|验收|验证/gu)){
      const id=name==='评审'?'review':'accept'
      if(out[id]&&(out[id].model!==model||out[id].effort!==effort))return null
      out[id]={provider:'codex',model,effort}
    }
  }
  return out
}
export function normalize(input={}){
  const d=defaultDraft()
  d.text=compact(input.text)
  check(d.text.length<=24000,'指令过长')
  d.planPath=compact(input.planPath)||d.text.match(/(?:^|[\s，、用])([A-Za-z0-9_\-./]+\.md)\b/iu)?.[1]||''
  d.mode=input.mode??(/(?:经理|调度)(?:员)?模式|dispatcher-led/i.test(d.text)?'dispatcher':'architect')
  check(['architect','dispatcher'].includes(d.mode),'只能选一个总角色')
  const requested=roleRequests(d.text)
  check(requested,roleError)
  for(const key of Object.keys(names))d.roles[key]=role(input.roles?.[key],requested[key]??defaults[key])
  d.stages=input.stages?.length?input.stages.map(s=>({id:compact(s.id),tasks:s.tasks.map(t=>compact(t.id??t))})):parseStages(d.text)
  d.stopAfter=compact(input.stopAfter)
  d.requirePlan=input.requirePlan===true
  d.budgetCents=input.budgetCents??0
  check(Number.isSafeInteger(d.budgetCents)&&d.budgetCents>=0,'预算必须为非负整数分')
  const ids=[]
  for (const s of d.stages){
    check(/^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(s.id)&&s.tasks.length,'阶段缺少有效编号或任务')
    ids.push(s.id,...s.tasks)
  }
  check(ids.length<=256 && ids.every(t=>/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(t)) && uniq(ids),'任务或阶段编号重复、格式错误或数量超限')
  check(!d.stopAfter || ids.includes(d.stopAfter),'停点不在任务范围内')
  return d
}
export const taskDescription = text => text.replace(/^\/workflow(?:\s+|$)/iu,'')
export function readPlan(root, draft) {
  check(draft.stages.length,'请填写阶段和任务编号，例如 A1 A2 | B1')
  if (!draft.planPath) {
    check(taskDescription(draft.text).trim(),'缺少任务说明')
    return draft.text
  }
  const file=draft.planPath
  check(!isAbsolute(file)&&!file.split(/[\\/]/).some(x=>['','..','.','.git'].includes(x))&&/\.md$/i.test(file),'仅允许项目内 Markdown 计划')
  const path=join(root,file)
  check(realpathSync(root)===root&&path.startsWith(root+sep)&&realpathSync(path)===path,'计划路径越界或包含链接')
  const fd=openSync(path,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK)
  try {
    const st=fstatSync(fd)
    check(st.isFile()&&st.size<=2_000_000,'请选择不超过 2 MB 的计划文件')
    const plan=readFileSync(fd,'utf8')
    const tokens=new Set(plan.match(/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g))
    const missing=draft.stages.flatMap(s=>s.tasks).map(t=>t.id??t).filter(t=>!tokens.has(t))
    check(!missing.length,'计划未找到任务编号 '+missing.join('、'))
    return plan
  } finally { closeSync(fd) }
}
export const activeRoles = d=>[d.mode,'design','develop','review','accept']
export function compatible(a,b) {return a.provider===b.provider && a.model===b.model && a.effort===b.effort && a.account===b.account}
export function controlFromText(text) {
  const s=text.trim().replace(/[。！!]+$/u,'')
  if (/^(?:立即|现在|全部)?(?:停|暂停|停止|停下来)$/.test(s))return {command:'pause'}
  if (/^(?:结束工作流|取消工作流)$/.test(s))return {command:'cancel'}
  if (/^(?:继续|恢复运行)$/.test(s))return {command:'resume'}
  const m=s.match(/^(继续[，, ]*)?(?:做到|做完)?\s*([A-Za-z][A-Za-z0-9._-]*)\s*(?:阶段)?(?:验收)?(?:完|通过)?(?:后|就|再)?(?:停|停下来|暂停|为止)$/)
  if(m)return {command:'stopAfter',target:m[2],resume:!!m[1]}
  return {command:'instruct',text:s}
}
