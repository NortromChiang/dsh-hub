import { spawn } from 'node:child_process'
import { readFileSync, statSync, realpathSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { createTree, registeredProfiles } from './tree.mjs'
import { weeklyCache, weeklySource } from './weekly.mjs'
export const name='@local/dsh-desktop-projects'
export const inject=[]
const local=new Set(['127.0.0.1','::1','[::1]'])
const send=(value,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}})

function check(path,privateOnly=false){
  const s=statSync(path)
  if(!isAbsolute(path)||realpathSync(path)!==path||s.uid!==process.getuid()||(s.mode&(privateOnly?0o077:0o022)))throw Error('Untrusted project path')
  return path
}
// The installation lists display order, which is unrelated to the signed
// window's numeric stage. Never derive a stage from that order.
export function projectMap(storage,repo){
  const file=join(storage,'hub-runtime.json')
  const meta=lstatSync(file,{throwIfNoEntry:false})
  if(!meta)return null
  if(!meta.isFile()||meta.nlink!==1||(meta.mode&0o777)!==0o600||meta.size>65536)
    throw Error('Invalid private project map')
  const map=JSON.parse(readFileSync(check(file,true),'utf8'))
  if(map?.version!==1||map.repo!==repo||!Array.isArray(map.local)||map.local.length!==2||
    !map.local.some(p=>p.path===repo)||map.local.some(p=>!p.projectId||!p.workspaceId||!isAbsolute(p.path))||
    ['path','projectId','workspaceId'].some(k=>new Set(map.local.map(p=>p[k])).size!==map.local.length)||
    !Array.isArray(map.remote)||!map.remote.length)
    throw Error('Project map does not match the installation')
  return map
}
// Both launchers consume the same owner-only catalog as native history.
// Non-HTTP values are rejected by the subscription adapter before launch.
const blockedRoutes={CODINGNS_CODEX_PROXY:'disabled',CODINGNS_ANTIGRAVITY_PROXY:'disabled'}
class CatalogRouteError extends Error {}
function subscriptionRoutes(file,verifyOnly){
  try{
    const meta=lstatSync(file)
    if(!meta.isFile()||meta.nlink!==1)throw Error()
    const {sources}=JSON.parse(readFileSync(check(file,true),'utf8'))
    if(verifyOnly&&Array.isArray(sources)&&!sources.some(s=>s.kind==='codex'||s.kind==='agy'))return blockedRoutes
    function proxy(kind){
      const rows=sources.filter(s=>s.kind===kind)
      const value=rows.length===1&&rows[0].proxy
      if(typeof value!=='string'||!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}\/?$/u.test(value))
        throw Error()
      return new URL(value).origin
    }
    const codex=proxy('codex'),agy=proxy('agy')
    if(codex===agy)throw Error()
    return {CODINGNS_CODEX_PROXY:codex,CODINGNS_ANTIGRAVITY_PROXY:agy}
  }catch{
    throw new CatalogRouteError('Expected separate Codex and AGY loopback HTTP proxies in the private catalog.')
  }
}
export function configure(home){
  const storage=check(join(home,'desktop-projects'),true)
  const data=JSON.parse(readFileSync(check(join(storage,'installation.json'),true)))
  if(data.version!==1)throw Error('Unsupported settings')
  const repo=check(data.repo)
  const runtime=join(repo,'_tmp/dsh-runtime')
  const bin=join(runtime,'agy/bin')
  const codex='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'
  const path=[bin,codex,join(runtime,'node/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':')
  const verifyOnly=data.verifyOnly===true&&home!==join(homedir(),'.dsh')
  const catalog=join(storage,'catalog/config.json')
  const env={DSH_HISTORY_CATALOG_CONFIG:catalog,
    DSH_USAGE_LEDGER_DIRECTORY:check(join(storage,'ledger'),true),
    CODINGNS_AUTOMATIC_TURN_DB:join(storage,'automatic-turns.sqlite'),
    ...subscriptionRoutes(catalog,verifyOnly),
    AGY_CLI_DISABLE_AUTO_UPDATE:'true',PATH:bin+':'+codex+':'+(process.env.PATH||path)}
  const runner=check(join(repo,'scripts/dsh_open.py'))
  const report=check(join(repo,'scripts/open_dsh_usage.command'))
  let weekly
  if(process.platform==='darwin'&&data.macWeekly!==false){
    try{weekly=check(join(repo,'scripts/dsh_f1/source.py'))}catch{/* The project tree can run without the optional quota reader. */}
  }
  const map=projectMap(storage,repo)
  // A fresh isolated profile can run local services before the optional map
  // exists. No remote connector or indexed launch is allowed in that state.
  const tree=data.tree && (map?{...data.tree,remote:map.remote}:{hosts:[],localOnly:true})
  if(tree)registeredProfiles(tree,verifyOnly||!map)
  const connector=tree?.hosts.length?check(join(repo,'scripts/dsh_tree/connect.py')):null
  return {env,repo,runner,report,home,tree,connector,weekly,verifyOnly,map,child:{PATH:path,HOME:homedir(),USER:process.env.USER,LANG:'zh_CN.UTF-8',TMPDIR:join(runtime,'f2/tmp'),PYTHONDONTWRITEBYTECODE:'1'}}
}
export function routes(settings,allowed,launch=spawn,tree=null,weekly=weeklyCache(weeklySource(settings,launch))){
  const names=['Mac']
  for(const spec of settings.map?.remote||[])names[Number(spec.profile.slice(1))]=spec.host
  const children=new Map()
  let reportBusy=false
  const options={cwd:settings.repo,env:{...settings.child,DSH_PROJECT_MENU:'1'},stdio:['ignore','pipe','ignore']}
  function open(i,scoped=false){
    if(children.has(i))return children.get(i).promise
    const p=launch('/usr/bin/python3',['-B','-u',settings.runner,String(i),...(scoped?['--tree']:[]),...(settings.verifyOnly?['--check']:[])],
      scoped?{...options,stdio:['pipe','pipe','ignore']}:options)
    let finish
    const promise=new Promise(resolve=>{finish=resolve})
    const entry={promise,ready:false,scoped,child:p}
    children.set(i,entry)
    const timer=setTimeout(()=>finish(false),100000)
    const gone=()=>{clearTimeout(timer);if(children.get(i)===entry)children.delete(i);entry.reply?.(false);finish(false)}
    p.once('error',gone)
    p.once('exit',gone)
    if(scoped)p.stdin.on('error',()=>entry.reply?.(false))
    createInterface({input:p.stdout}).on('line',line=>{
      if(entry.channel&&line==='DSH_TREE_OPEN '+entry.channel)entry.reply(true)
      if(entry.channel&&line==='DSH_TREE_FAILED '+entry.channel)entry.reply(false)
      if(line!=='DSH_PROJECT_READY '+i)return
      clearTimeout(timer)
      entry.ready=true
      entry.promise=Promise.resolve(true)
      finish(true)
    })
    return promise
  }
  const opening=new Map()
  async function openWindow(data){
    if(!tree||!data.workspaceId||Object.keys(data).some(k=>
        !['action','host','profile','projectId','workspaceId','generation','page'].includes(k)))return send({},400)
    let target
    try{target=await tree.request(data)}catch{return send({},409)}
    const {stage,valid}=target
    if(names[stage]!==data.host||'r'+stage!==data.profile||!valid())return send({},409)
    const key=JSON.stringify([data.generation,data.projectId,data.workspaceId,data.page])
    const active=opening.get(stage)
    if(active)return active.key===key ? (await active.result).clone() : send({},409)
    const existing=children.get(stage)?.ready===true
    const result=(async()=>{
      if(!await open(stage,true)||!valid())return send({},503)
      const entry=children.get(stage)
      if(!entry?.scoped||!entry.ready)return send({},409)
      const {channel}=await tree.request({...data,action:'frame',reuse:true})
      if(!valid()||children.get(stage)!==entry)return send({},409)
      const ok=await new Promise(resolve=>{
        const timer=setTimeout(()=>entry.reply?.(false),30000)
        entry.channel=channel
        entry.reply=success=>{
          clearTimeout(timer)
          delete entry.channel
          delete entry.reply
          resolve(success)
        }
        entry.child.stdin.write(JSON.stringify({channel,page:data.page})+'\n')
      })
      return ok&&valid()?send({ok:true,existing}):send({},503)
    })().catch(()=>send({},503))
    opening.set(stage,{key,result})
    try{return (await result).clone()}finally{opening.delete(stage)}
  }
  return async req=>{
    if(!allowed())return send({},403)
    if(req.method!=='POST'||req.headers.get('content-type')!=='application/json')return send({},415)
    const data=await req.json().catch(()=>null)
    if(!data||typeof data!=='object'||Array.isArray(data))return send({},400)
    if(data.action==='mac-weekly'){
      if(Object.keys(data).some(k=>!['action','refresh'].includes(k))||
        (data.refresh!==undefined&&typeof data.refresh!=='boolean'))return send({},400)
      if(!settings.weekly)return send({disabled:true})
      return send(await weekly.get(data.refresh===true))
    }
    if(data.action==='external'){
      if(Object.keys(data).length!==2||typeof data.url!=='string'||data.url.length>8192||
          !/^https?:\/\/[^\s\\]+$/iu.test(data.url)||/[\x00-\x1f\x7f]/u.test(data.url))return send({},400)
      let url
      try{url=new URL(data.url)}catch{return send({},400)}
      if(!url.hostname||url.username||url.password||!['http:','https:'].includes(url.protocol))return send({},400)
      const ok=await new Promise(resolve=>{
        try{
          const child=launch('/usr/bin/open',['-a','Google Chrome',url.href],{stdio:'ignore',shell:false,timeout:8000})
          child.once('error',()=>resolve(false))
          child.once('exit',code=>resolve(code===0))
        }catch{resolve(false)}
      })
      return ok?send({ok:true}):send({},503)
    }
    if(data.action==='window')return openWindow(data)
    if(['tree','history','frame','warm','task-event'].includes(data.action)){
      if(!tree)return send({error:'tree-disabled'},404)
      try{return send(await tree.request(data))}
      catch(e){
        const code=e?.message
        if(code==='invalid-request')return send({error:code},400)
        if(code==='connection-changed')return send({error:code},409)
        return send({error:code==='guest-unavailable'?code:'unavailable'},503)
      }
    }
    if(data.action==='list')return send({names,active:[...children].filter(([,x])=>x.ready).map(([n])=>n)})
    if(data.action==='report'&&typeof data.refresh==='boolean'){
      if(reportBusy)return send({},409)
      reportBusy=true
      try{
        const code=await new Promise(resolve=>{
          const p=launch('/bin/zsh',[settings.report,...(data.refresh?[]:['--offline'])],options)
          p.stdout.resume();p.once('exit',resolve);p.once('error',()=>resolve(-1))
        })
        return send({ok:code===0},code===0?200:503)
      }finally{reportBusy=false}
    }
    if(tree||data.action!=='open'||Object.keys(data).length!==2||!Number.isInteger(data.stage)||data.stage<1||!names[data.stage])return send({},400)
    const existing=children.get(data.stage)?.ready===true
    const ok=await open(data.stage)
    return send({ok,existing},ok?200:503)
  }
}
export function apply(ctx){
  if(process.platform!=='darwin')return
  let settings
  try{settings=configure(process.env.DSH_HOME||join(homedir(),'.dsh'))}
  catch(error){
    if(error instanceof CatalogRouteError){
      // Refuse inherited HTTP proxies if the registered subscription routes fail validation.
      Object.assign(process.env,blockedRoutes)
      ctx.logger.warn(error.message)
    }else ctx.logger.warn('Missing desktop project settings.')
    return
  }
  // This dedicated desktop Host owns only its own CLI child launch configuration.
  Object.assign(process.env,settings.env)
  ctx.inject(['connection','webServer'],c=>{
    const allowed=()=>c.connection.allowsRemoteAuthorities===false&&local.has(c.webServer.host)
    if(!allowed())return
    c.effect(()=>{
      const tree=settings.tree?createTree(settings):null
      const weekly=weeklyCache(weeklySource(settings,spawn))
      let unregister
      try{
        unregister=c.connection.fetch.register({path:'/api/dsh-desktop-projects',methods:['POST'],
          requestBody:'buffered',fetch:routes(settings,allowed,spawn,tree,weekly)})
      }catch(error){weekly.close();tree?.close();throw error}
      return async()=>{weekly.close();tree?.close();await unregister()}
    },'desktop project menu')
  })
}
