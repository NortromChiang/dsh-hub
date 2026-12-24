// Both native DSH and scoped MCP calls end at the same authenticated operation.
// Identity, workspace and authorization never come from model-supplied arguments.
export const toolName = 'dsh_collaborate'
export const actions = [
  'inspect','read_project','adjust_run','create_run','create_task','update_task','dispatch',
  'submit_plan','decide_plan','request_plan','list_workers','list_tasks','read_result','send','ask','reply','complete',
  'report_blocker','recover_worker','submit_patch','record_decision','pause','resume','stop','finish'
]
export const description = 'Operate on the current DSH workflow. Call inspect for your role, permitted actions and examples. Supply action and data (one JSON object encoded as a string). Never include credentials or invent session identifiers.'
export const parameters = {
  type:'object', additionalProperties:false, required:['action'],
  properties:{
    action:{type:'string',enum:actions},
    data:{type:'string',description:'JSON object. Use {} if empty. Include a stable key for retries.'}
  }
}
export function parseCall(args) {
  if (!args || !actions.includes(args.action) || Object.keys(args).some(k=>!['action','data'].includes(k)))
    throw Error('未知的协作操作')
  const raw = args.data ?? '{}'
  if (typeof raw !== 'string' || raw.length > 96000) throw Error('协作参数必须为有界 JSON 字符串')
  const data = JSON.parse(raw)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('协作参数需要 JSON 对象')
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
  function close() {
    for (const dispose of remove.splice(0).reverse()) dispose()
  }
  try {
    remove.push(tools.guard(exec=>{
      if (exec.agent !== agent || !current()) return '工作流身份已变更'
      if (scope.readOnly && exec.name !== toolName) return '该角色只能通过受限读取工具查询项目'
    }))
    if (scope.readOnly) remove.push(tools.restrict({allow:[]}))
    remove.push(tools.register(nativeTool(agent,args=>{
      if (!current()) throw Error('本次协作权限已过期')
      return invoke(args)
    })))
    return close
  } catch (error) {
    close()
    throw error
  }
}
