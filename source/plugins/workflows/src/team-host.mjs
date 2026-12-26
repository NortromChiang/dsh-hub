import {check} from './plan.mjs'
import {planController} from './native-driver.mjs'
import {collaborationBridge} from './collaboration-bridge.mjs'
import {attachNative} from './collaboration-tool.mjs'

// The Host and its external subscription adapter share only this scoped
// service. Browser requests cannot choose an actor or invoke agent operations.
export function teamHost(ctx,engines){
  const installed=new Map()
  let closed=false
  function engineFor(id) {
    if(closed)return
    for(const engine of engines.values())if(engine.actor?.(id))return engine
  }
  const lookup=query=>engineFor(query.sessionId)?.scope(query)
  const bridge=collaborationBridge(lookup)
  const unprovide=ctx.provide('dshWorkflowTools',{version:bridge.version,open:bridge.open})
  function release(id,remove=false){
    bridge.revoke(id)
    if(remove){
      const old=installed.get(id)
      installed.delete(id)
      old?.dispose()
    }
  }
  function bind(sessionId,agent=ctx.get('agents')?.get(sessionId)){
    const scope=lookup({sessionId})
    if(scope?.adapterId!=='dsh'){
      if(installed.has(sessionId))release(sessionId,true)
      return
    }
    check(agent?.session?.id===sessionId&&agent.session.header.cwd===scope.root,'原生会话已变化')
    const prior=installed.get(sessionId)
    if(prior?.agent===agent&&prior.readOnly===scope.readOnly)return
    release(sessionId,true)
    const live=()=>lookup({sessionId,adapterId:'dsh'})
    const current=()=>{
      const now=live()
      return now?.active&&now.readOnly===scope.readOnly&&ctx.get('agents')?.get(sessionId)===agent
    }
    const dispose=attachNative(agent,scope,call=>live().invoke(call),current)
    installed.set(sessionId,{agent,dispose,readOnly:scope.readOnly})
  }
  // ToolStep.capture runs before pre-step. Install on create, restore and
  // immediately before a managed turn. Keep the native tool definition on
  // a finished owner so the next ordinary prompt has it on step one.
  ctx.on('agent/created',({agent})=>{
    if(engineFor(agent.session.id))bind(agent.session.id,agent)
  },{global:true})
  ctx.on('agent/disposed',({agent})=>{
    if(installed.get(agent.session.id)?.agent===agent)release(agent.session.id,true)
  },{global:true})
  const system=ctx.get('systemPrompt')
  if(system?.section)system.section({name:'dsh:collaboration',order:system.getSectionOrder('TEAM_POLICY'),
    retirement:'The DSH workflow assignment is no longer active.',
    text:({agent})=>{
      const id=agent?.session?.id
      if(!id||!installed.has(id))return ''
      const scope=lookup({sessionId:id,adapterId:'dsh'})
      return scope?.adapterId==='dsh'?scope.instructions:''
    }})
  ctx.on('agent/pre-step',({agent,messages},next)=>{
    const id=agent.session.id
    const engine=engineFor(id)
    if(engine){
      try{
        engine.observe(id,messages??[])
        const scope=lookup({sessionId:id})
        const chosen=agent.model.current()
        const provider=scope.adapterId==='dsh'?'deepseek-account':'codingns-cli-'+scope.adapterId
        check(scope.active&&chosen?.provider===provider,'本轮原生路由与工作流不一致')
        if(scope.plan!==undefined){
          const service=planController(ctx,agent)
          const state=service?.get?.(agent)
          check(state?.active===scope.plan&&state.pending===undefined&&(!scope.plan||scope.readOnly),
            '原生 Plan 已变更或权限不符')
        }
        if(scope.adapterId==='dsh'){
          const definition=installed.get(id)
          check(system?.section&&definition?.agent===agent,'原生协作工具未安装，请重新打开此会话')
          // The scoped execution guard also checks for a changed permission
          // at invocation, even when the native step has already been built.
          if(definition.readOnly!==scope.readOnly)bind(id,agent)
        }else check(ctx.get('codingNsSessionModels')?.workflowTools===1,'订阅插件未提供协作能力')
      }catch(error){
        ctx.logger?.warn('Workflow admission refused: '+String(error.code||error.message).slice(0,150))
        return {kind:'reject'}
      }
    }
    return next()
  },{prepend:true,global:true})
  return {bind,release,async close(){
    if(closed)return
    closed=true
    let failure
    for(const id of installed.keys()){
      try{release(id,true)}catch(error){failure??=error}
    }
    try{await unprovide?.()}catch(error){failure??=error}
    await bridge.close()
    if(failure)throw failure
  }}
}
