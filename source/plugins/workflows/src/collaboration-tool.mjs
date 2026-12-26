// Both native DSH and scoped MCP calls end at the same authenticated operation.
// Identity, workspace and authorization never come from model-supplied arguments.
export const toolName = 'dsh_collaborate'
export const actions = [
  'inspect','read_project','adjust_run','create_run','create_task','update_task','dispatch',
  'submit_plan','decide_plan','request_plan','list_workers','list_tasks','read_result','send','ask','reply','complete',
  'report_blocker','recover_worker','submit_patch','record_decision','pause','resume','stop','finish'
]
export const description = 'Operate on the current DSH workflow. Call inspect for your role, permitted actions and examples. For submit_plan pass Markdown in plan directly. For other actions pass data as one JSON object encoded as a string. Never include credentials or invent session identifiers.'
export const planLimit=96000
export const parameters = {
  type:'object', additionalProperties:false, required:['action'],
  properties:{
    action:{type:'string',enum:actions},
    data:{type:'string',description:'JSON object. Use {} if empty. Include a stable key for retries.'},
    plan:{type:'string',description:'Only for submit_plan. Complete Markdown, up to '+planLimit+' UTF-16 code units. Do not JSON-encode twice.'}
  }
}
export function parseCall(args) {
  if (!args || !actions.includes(args.action)) throw Error('未知的协作操作，请检查 action 或使用 inspect')
  const submit=args.action==='submit_plan'
  if (Object.keys(args).some(k=>k!=='action'&&k!=='data'&&!(submit&&k==='plan')))
    throw Error('协作操作包含额外参数。仅 submit_plan 可使用顶层 plan，其他参数请放进 data')
  const raw = args.data ?? '{}'
  const hint=submit?'。可直接用顶层 plan 传递 Markdown 正文，省略 data':''
  if (typeof raw !== 'string') throw Error('data 必须是 JSON 字符串'+hint)
  if (raw.length>96000) throw Error('data 长度 '+raw.length+'，上限 96000 个 UTF-16 单元'+hint)
  let data
  try {data=JSON.parse(raw)} catch {
    // SyntaxError can include excerpts of private content.
    throw Error('data 不是有效的 JSON 对象，请检查引号和转义'+hint)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('协作参数需要 JSON 对象')
  if(submit&&Object.hasOwn(args,'plan')){
    if(typeof args.plan!=='string'||Object.keys(data).some(k=>k!=='key'))
      throw Error('顶层 plan 必须是字符串，使用时 data 只能包含可选的 key')
    data.plan=args.plan
  }
  return {action:args.action,data}
}
export function nativeTool(agent,invoke) {
  return {
    name:toolName,host:'independent',description,parameters,
    output:{schema:{type:'object',additionalProperties:true},
      render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(args,exec) {
      if (!agent || exec.agent !== agent) throw Error('协作工具会话不匹配')
      return invoke(parseCall(args))
    }
  }
}

// An agent can be unloaded and later recreated for the same session. Reinstall
// for that instance. Never restrict tools on the global context.
export function attachNative(agent,scope,invoke,current) {
  const tools = agent.ctx?.tools
  if (!tools?.register || !tools.guard || !tools.restrict) throw Error('本会话缺少工具隔离能力')
  const remove = []
  let closed = false
  function close() {
    closed = true
    let failure
    for (const dispose of remove.splice(0).reverse()) {
      try { dispose() } catch (error) { failure ??= error }
    }
    if (failure) throw failure
  }
  try {
    remove.push(tools.guard(exec=>{
      if (closed || exec.agent !== agent || !current()) return '工作流身份已变更'
      if (scope.readOnly && exec.name !== toolName) return '该角色只能通过受限读取工具查询项目'
    }))
    if (scope.readOnly) remove.push(tools.restrict({allow:[]}))
    remove.push(tools.register(nativeTool(agent,args=>{
      if (closed || !current()) throw Error('本次协作权限已过期')
      return invoke(args)
    })))
    return close
  } catch (error) {
    close()
    throw error
  }
}
