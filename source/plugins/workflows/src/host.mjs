import {registeredWorkspace} from './workspace.mjs'
import {readFileSync,realpathSync,lstatSync} from 'node:fs'
import {isAbsolute,join,dirname} from 'node:path'
import {nativeDriver} from './native-driver.mjs'
import {teamEngine} from './team-engine.mjs'
import {modelPolicy} from './team-models.mjs'
import {teamHost} from './team-host.mjs'
import {openEngine} from './engine.mjs'
import {check,digest} from './plan.mjs'

export const name='@local/dsh-workflows'
const {version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
export const inject=['connection','webServer','workspaceRegistry']
const route='/api/dsh-workflows'
const json=(status,data)=>Response.json(data,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}})
const local=ctx=>ctx.connection.allowsRemoteAuthorities===false&&['127.0.0.1','::1','[::1]'].includes(ctx.webServer.host)
const allowed=new Set(['activate','team','exit','list','get','draft','saveDraft','preview','start','control'].map(x=>'workflows/'+x))
export function apply(ctx){
  const isolated=process.env.DSH_WORKFLOWS_CONFIG
  const path=isolated||process.env.DSH_HISTORY_CATALOG_CONFIG
  if(!path||!local(ctx))return
  check(isAbsolute(path)&&realpathSync(path)===path,'工作流配置路径不可信')
  const file=lstatSync(path)
  check(file.uid===process.getuid()&&file.isFile()&&!(file.mode&0o077),'工作流配置须归当前用户私有')
  const source=JSON.parse(readFileSync(path,'utf8'))
  const config=isolated?source:{hostId:source.hostId,home:dirname(path),
    workspaces:source.projects.flatMap(p=>p.roots.map(root=>({root,workspaceId:p.workspaceId,execution:'native'})))}
  check(typeof config.hostId==='string'&&config.hostId.length&&Array.isArray(config.workspaces),'项目登记无效')
  if(isolated)check(config.home===realpathSync(process.env.DSH_HOME)&&config.isolated===true,'必须使用独立受管 profile')
  const engines=new Map(),active=new Set()
  let closing=false
  const services=config.workspaces.some(p=>p.execution==='native')?teamHost(ctx,engines):null
  function attach(w){
    if(!w||!config.workspaces.some(p=>p.root===w.path&&(!p.workspaceId||p.workspaceId===w.id)))return
    const p=config.workspaces.find(p=>p.root===w.path&&(!p.workspaceId||p.workspaceId===w.id))
    check(realpathSync(w.path)===p.root && p.root!==config.home,'工作区身份变化')
    if(engines.has(w.id))return engines.get(w.id)
    const profile={...p,hostId:config.hostId,workspaceId:w.id,node:config.node,isolated:true}
    const directory=join(config.home,'workflows',digest(w.id))
    const engine=p.execution==='native'?teamEngine({directory,workspaceId:w.id,root:p.root,hostId:config.hostId,
      models:modelPolicy(config.home),bind:services.bind,release:services.release,archived:id=>ctx.workspaceRegistry.archivedSessionIds?.includes(id),
      skills:{user:join(config.home,'workflow-skills'),project:p.trustedSkills},
      workspace:()=>registeredWorkspace(ctx.workspaceRegistry,w.id),driver:nativeDriver(ctx)}):openEngine({directory,profile,ctx,delay:p.delayMs})
    engines.set(w.id,engine)
    engine.recover()
    if(engine.actor)for(const id of w.sessionIds??[]){
      if(!engine.actor(id))continue
      const existing=ctx.get('agents')?.get(id)
      if(existing)services.bind(id,existing)
    }
    return engine
  }
  async function handle(req){
    if(closing||!local(ctx))return json(403,{error:'未启用本地工作流'})
    if(req.method!=='POST'||req.headers.get('Content-Type')?.split(';')[0].trim()!=='application/json')return json(415,{error:'请使用 JSON POST'})
    try {
      const raw=await req.text()
      check(raw.length<=24*1024*1024,'请求过长')
      const p=JSON.parse(raw)
      if(p?.action==='workflows/health'){
        for(const item of config.workspaces)if(item.workspaceId)attach(registeredWorkspace(ctx.workspaceRegistry,item.workspaceId))
        const models=ctx.get?.('codingNsSessionModels')
        return json(200,{version,workflowTools:!!services&&models?.workflowTools===1,
          workflowPlan:!!services&&models?.workflowTools===1&&models?.workflowPlan===1,sessionModels:models?.version===1&&typeof models.select==='function'&&typeof models.track==='function',execution:config.workspaces[0]?.execution,
          workspaces:[...engines.values()].map(engine=>engine.health?.()).filter(Boolean)})
      }
      check(allowed.has(p?.action)&&typeof p.workspaceId==='string'&&typeof p.sessionId==='string','无效操作')
      const w=registeredWorkspace(ctx.workspaceRegistry,p.workspaceId)
      if(!w||w.id!==p.workspaceId||!w.sessionIds?.includes(p.sessionId))return json(403,{error:'请打开获准的项目会话'})
      const engine=attach(w)
      if(!engine)return json(403,{error:'本项目未登记工作流'})
      return json(200,await engine.rpc(p.action,p))
    }catch(e){
      return json(409,{error:e.code||String(e.message).slice(0,220)})
    }
  }
  async function shutdown(unregister){
    if(closing)return
    closing=true
    let failure
    try{await unregister?.()}catch(error){failure=error}
    await Promise.allSettled(active)
    try{await services?.close()}catch(error){failure??=error}
    const results=await Promise.allSettled([...engines.values()].map(async engine=>engine.close()))
    for(const result of results)if(result.status==='rejected')failure??=result.reason
    if(failure)throw failure
  }
  ctx.effect(()=>{
    let unregister
    try{
      unregister=ctx.connection.fetch.register({path:route,methods:['POST'],requestBody:'buffered',
        async fetch(req){
          const p=handle(req);active.add(p)
          try{return await p}finally{active.delete(p)}
        }})
    }catch(error){
      void shutdown().catch(()=>ctx.logger?.warn('Workflow rollback incomplete'))
      throw error
    }
    // A previously bound project resumes without opening the UI.
    for(const p of config.workspaces){
      if(p.workspaceId){
        try{attach(registeredWorkspace(ctx.workspaceRegistry,p.workspaceId))}catch{ctx.logger?.warn('Workflow project unavailable at startup')}
      }
    }
    return ()=>shutdown(unregister)
  },'private workflow controller')
}
