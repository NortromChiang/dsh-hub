import {check,checkCounts,checkPlanPath,controlFromText,normalize,readPlanFile,roleRequests,scopeText,stopClause,taskIds} from './plan.mjs'

// Only imperative messages with a scope can enter the execution path. In
// particular, an incomplete assignment must not become a free-form model turn.
export function intentOf(text){
  const s=text.trim().replace(/[。！!]+$/u,'')
  if(/^退出(?:工作流模式|工作流|总师模式|调度模式|workflow)?$/iu.test(s))return 'exit'
  if(controlFromText(s).command!=='instruct'||/^(?:补充(?:要求|指令|说明|约束)|(?:后面|接下来|后续)的?任务(?:都|请|必须|不要|不得))/u.test(s))return 'control'
  if(/^(?:请)?(?:看看|查看|查询|汇报|报告|显示)?(?:当前|现在|目前|本轮)?(?:工作流|任务)?(?:进度|状态|进展|(?:做|执行)?到哪)(?:怎么样|如何|怎样|到哪|一步|里|儿)?[了呢吗？?]*$/u.test(s)||
    /^(?:[A-Z]\d+[a-zA-Z]?|工作流|任务|本轮)\s*(?:完成|结束|通过)了?吗[？?]*$/u.test(s))return 'status'
  const slash=/^\/workflow(?:\s+|$)/iu
  const body=s.replace(slash,'').replace(/^(?:(?:总师|主控|经理|调度员?)模式|(?:architect|dispatcher)-led)[\s,，:：]*/iu,'')
  if(/(?:暂时?|先|仅|只)?不(?:要)?(?:实施|执行|派工|动手|改动|开发|启动)|^(?:请)?(?:仅|只|先)?(?:分析|讨论|解释|说明|评估|评审|复盘|如何|为什么|怎么|请问|看看|梳理|给出方案)/u.test(body))return 'discussion'
  const execute=/^(?:请|帮我|下一轮[，, ]*|现在|再|继续|接着|开始|重新|先|只)*(?:完成|执行|实现|实施|启动|开发|做|重做|派发|推进|处理|安排)/u.test(body)
  const numbered=taskIds(scopeText(body)).length>0
  const question=/[？?]|[吗么呢]$|能否|是否|如何|为什么|怎么/u.test(body)
  if(execute)return numbered&&!question?'start':'clarify'
  if(slash.test(s)){
    const list=/^[A-Z]\d{1,3}(?:[a-zA-Z]|(?:\.\d+)*)(?:[\s,，、和与及|]+[A-Z]\d{1,3}(?:[a-zA-Z]|(?:\.\d+)*))*$/u
    return list.test(body)?'start':'clarify'
  }
  if((numbered&&!question)||/(?:下一阶段|剩下|其余|下一轮|继续|执行|派工|开始|接着|做完|搞定|开发|实施)/u.test(s))return 'clarify'
  return s?'discussion':'clarify'
}

const rolesByName={设计:'design',开发:'develop',评审:'review',验证:'accept',验收:'accept'}
function carryRoles(text,previous){
  const roles={},policy={}
  const conflicting='模型选择有冲突，请明确每个角色沿用上一轮、保持默认或指定模型和档位'
  const rules=/((?:设计|开发|评审|验证|验收)(?:\s*[和与及、，,/]\s*(?:设计|开发|评审|验证|验收))*)?\s*(?:模型)?(?:都|均)?(沿用上一轮|保持默认)/gu
  const rest=text.replace(rules,(_,names,rule)=>{
    const reuse=rule==='沿用上一轮'
    check(!reuse||previous,'首轮没有可沿用的角色配置')
    for(const id of names?names.match(/设计|开发|评审|验证|验收/gu).map(name=>rolesByName[name]):['all']){
      check(!Object.hasOwn(policy,id)||policy[id]===reuse,conflicting)
      policy[id]=reuse
    }
    return ' '
  })
  const requested=roleRequests(text)
  check(requested,conflicting)
  for(const id of new Set(Object.values(rolesByName))){
    check(!requested[id]||!Object.hasOwn(policy,id),conflicting)
    if(!requested[id]&&(policy[id]??policy.all))roles[id]=previous.roles[id]
  }
  check(!/沿用|沿袭|上轮配置|账号|档位|思考强度|改模型|(?:总师|调度员?|经理|设计|开发)\s*(?:模型|改用|用|使用|采用|设为|改为)/u.test(rest)&&
    !/(?:评审|验收|验证)\s*(?:模型\s*)?(?:都|均)?(?:改为|设为|改用|使用|采用|是|为|用|[:：=])(?!\s*gpt)/iu.test(rest)&&
    (Object.keys(requested).length||!/(?:gpt[\s-]*\d|Gemini|DeepSeek|模型)/iu.test(rest)),'无法确认角色模型和档位，请明确指定')
  return roles
}

// Only the first two columns of an explicit stage table grant scope. A blank
// parent continues the current group within this table, never across tables.
function tableTask(table,cells,groups,section,ambiguous){
  const [label,child='']=cells
  if(label){
    const match=/^(?:\*\*([A-Z]\d{1,3})\*\*|\x60([A-Z]\d{1,3})\x60|([A-Z]\d{1,3}))(?:\s+.*)?$/u.exec(label)
    const id=match?.slice(1).find(Boolean)
    check(id===table.parent||!groups.get(id)?.length,ambiguous)
    table.parent=id
  }
  const {parent}=table
  const tasks=groups.get(parent)
  if(!tasks){
    // Other stages may have their own numbering rules (e.g. L6A-1).
    check(!taskIds(child).some(id=>groups.has(id.replace(/[a-zA-Z]$/u,''))),ambiguous)
    return
  }
  check(cells.length===table.width&&(!section||section.id===parent),ambiguous)
  const match=/^(?:\x60([A-Z]\d{1,3}[a-zA-Z])\x60|([A-Z]\d{1,3}[a-zA-Z]))$/u.exec(child)
  const task=match?.[1]??match?.[2]
  check(task?.slice(0,-1)===parent,ambiguous)
  // Reject gaps, duplicate rows and partial groups starting midway through.
  const first=tasks[0]??task
  const alphabet=/[A-Z]$/u.test(first)?'ABCDEFGHIJKLMNOPQRSTUVWXYZ':'abcdefghijklmnopqrstuvwxyz'
  check(task.at(-1)===alphabet[tasks.length],ambiguous)
  tasks.push(task)
}

// Resolve bare numbered milestones only from structural task declarations.
// Plain references, code examples, path components and other stages confer no scope.
function milestones(text,root,planPath,previous){
  const ids=taskIds(text)
  if(!ids.length||!ids.every(id=>/^[A-Z]\d+$/.test(id)))return
  const ambiguous='不能从计划唯一确定阶段范围，请明确列出任务编号'
  check(ids.length<=256&&new Set(ids).size===ids.length&&!/[A-Z]\d+\s*[-–—~～至到]\s*[A-Z]\d/u.test(text),ambiguous)
  const families=new Set(previous?.stages.filter(s=>/^[A-Z]\d+$/u.test(s.id)).map(s=>s.id[0]))
  const needed=/阶段/u.test(text)||ids.some(id=>families.has(id[0]))
  if(!root||!planPath){check(!needed,ambiguous);return}
  const plan=readPlanFile(root,planPath)
  const groups=new Map(ids.map(id=>[id,[]]))
  // Preserve the older convention where A1 is itself a task of stage A.
  if(!needed&&!plan.matchAll(/\b([A-Z]\d{1,3})[a-zA-Z]\b/gu).some(hit=>groups.has(hit[1])))return
  let fence='',section,table,declared
  const add=task=>{
    const parent=task.slice(0,-1)
    if(!section||section.id===parent)groups.get(parent)?.push(task)
  }
  for(const line of plan.replace(/<!--[\s\S]*?(?:-->|$)/gu,'').split(/\r?\n/u)){
    const block=/^ {0,3}(\x60{3,}|~{3,})/u.exec(line)?.[1]
    if(block){
      table=undefined
      if(!fence)fence=block
      else if(block.startsWith(fence)&&line.trim()===block)fence=''
      continue
    }
    if(fence)continue
    const heading=/^ {0,3}(#{1,6})\s+(?:(?:阶段\s*)?[*_\x60]*([A-Z]\d{1,3})\b(?!\s*[-–—~～至到]\s*[A-Z]\d))?/u.exec(line)
    if(heading){
      const level=heading[1].length
      if(level<=section?.level)section=undefined
      if(heading[2])section={id:heading[2],level}
    }
    const row=/^ {0,3}\|(.*)\|\s*$/u.exec(line)
    const cells=row?.[1].split(/(?<!\\)\|/u).map(cell=>cell.trim())
    if(table?.separator){
      check(cells?.length===table.width&&cells.every(cell=>/^:?-{3,}:?$/u.test(cell)),ambiguous)
      table.separator=false
      continue
    }
    if(cells?.[0]==='阶段'&&/^子阶段\s+ID$/u.test(cells[1])){
      check(!cells.slice(2).some(cell=>/^(?:阶段|子阶段\s+ID)$/u.test(cell)),ambiguous)
      declared??=new Map(ids.map(id=>[id,[]]))
      table={width:cells.length,separator:true}
      continue
    }
    if(table&&line.includes('|')){
      check(cells,ambiguous)
      tableTask(table,cells,declared,section,ambiguous)
      continue
    }
    table=undefined
    if(declared)continue
    const roster=/^ {0,3}(?:([A-Z]\d{1,3})\s*[:：]\s*)?([A-Z]\d{1,3}[a-zA-Z](?:[\s,，、]+[A-Z]\d{1,3}[a-zA-Z])*)\s*$/u.exec(line)
    if(roster){
      for(const task of taskIds(roster[2])){
        check(!roster[1]||roster[1]===task.slice(0,-1),ambiguous)
        add(task)
      }
      continue
    }
    const header=/^ {0,3}(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?|\|\s*)(?:任务\s*)?[*_\x60]*([A-Z]\d{1,3}[a-zA-Z])(?=$|[\s|:：、，。)\x60*])/u.exec(line)
    if(header)add(header[1])
  }
  check(!table?.separator,ambiguous)
  const stages=ids.map(id=>({id,tasks:(declared??groups).get(id)}))
  check(stages.every(s=>s.tasks.length),ambiguous)
  checkCounts(text,stages)
  return stages
}

export function leadPlan({text,previous,root,selection,trial=false}){
  check(typeof text==='string'&&text.length<=24000&&intentOf(text)==='start','请明确指令与阶段或任务编号')
  const architect=/(?:总师|主控)模式|architect-led/iu.test(text)
  const dispatcher=/(?:经理|调度员?)模式|dispatcher-led/iu.test(text)
  const mode=previous?.mode??(dispatcher?'dispatcher':'architect')
  check((!architect||mode==='architect')&&(!dispatcher||mode==='dispatcher'),'不能在同一会话中切换工作流模式')
  const paths=[...text.matchAll(/(?:^|[\s，、,。用成\x60])([\w./-]+\.md)\b/giu)]
  check(paths.length<=1&&paths.length===(text.match(/\.md\b/giu)??[]).length,'请指定一个项目内 Markdown 计划路径')
  const planPath=paths[0]?.[1]??previous?.planPath??''
  if(planPath)checkPlanPath(planPath)
  const {rest,target}=stopClause(scopeText(text))
  check(!/(?:停|等下|为止|跳过|排除|除外|不要|不得|禁止|先别|别做|不能|不做|无需|略过|暂缓|[仅只]在|如果|必须|预算|上限|确认|审批|试运行|验收预设|\btrial\b)/iu.test(rest),
    '指令包含未能确认的限制或停点，请明确范围和停点后再开始')
  const roles=carryRoles(text,previous)
  if(previous)roles[mode]=previous.roles[mode]
  else if(mode==='architect'&&selection)roles[mode]=selection
  check([true,false,'terra'].includes(trial),'未知验收配置')
  if(trial){
    const terra={provider:'codex',model:'gpt-6.1-terra',effort:'low'}
    if(trial==='terra')roles.architect=roles.dispatcher=terra
    for(const id of [mode,'design','develop'])roles[id]=trial==='terra'?terra:{provider:'agy',model:'gemini-4-hydrogen',effort:'low'}
    roles.review=roles.accept=terra
  }
  const stages=milestones(rest,root,planPath,previous)
  const draft=normalize({text,mode,planPath,roles,stages,stopAfter:target})
  check(draft.stages.length,'请列出本轮任务或阶段编号')
  // Consecutive IDs form the authorized list. A mention later in prose may
  // just be a dependency or comparison, so do not automatically append it.
  const requested=stages?stages.map(s=>s.id):draft.stages.flatMap(s=>s.tasks)
  const list=rest.replace(/\b[A-Z]\d{1,3}\s*[:：]\s*(?=[A-Z]\d{1,3}[a-zA-Z]\b)/gu,' ')
  const contiguous=requested.map(id=>id.replaceAll('.','\\.')).join('[\\s,，、和与及|]+')
  check(new RegExp(contiguous,'u').test(list),'请连续列出本轮要执行的编号，避免将正文引用误作任务')
  return draft
}
