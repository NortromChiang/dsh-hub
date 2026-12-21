// Only visible assistant text and passive screens for registered owner sessions.
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {userInfo} from 'node:os'
import {isAbsolute,join} from 'node:path'
export const name = '@local/dsh-mobile-stream'
export const inject = ['connection','webServer','workspaceRegistry']
const app='/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const sid=/^session-[a-f0-9]{8}-[a-f0-9]{4}-[45][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u

export function collect(streams,id,frame) {
  if (frame.type === 'start') streams.set(id,{attempt:frame.attemptId,text:''})
  const active = streams.get(id)
  if (!active || active.attempt !== frame.attemptId) return
  if (frame.type === 'end') streams.delete(id)
  else if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta' && typeof frame.chunk.text === 'string')
    active.text = (active.text + frame.chunk.text).slice(-120000)
}

export function streamProjectScope({home,ownerHome,settings,projects,map,daily=false}) {
  if(typeof settings?.repo!=='string'||!isAbsolute(settings.repo)||!Array.isArray(projects))return []
  let expected
  if(daily){
    const configured=settings.tree?.hosts
    if(home!==join(ownerHome,'.dsh')||map?.version!==1||map.repo!==settings.repo||settings.version!==1||
      settings.verifyOnly===true||settings.tree?.showValidation||settings.tree?.localOnly||!Array.isArray(configured)||
      !Array.isArray(map.remote)||!configured.length||new Set(configured).size!==configured.length||
      configured.length!==map.remote.length||map.remote.some((p,i)=>!p?.host||p.host!==configured[i]))return []
    // The daily API is intentionally narrower than the catalog. A new
    // catalog entry must never acquire mobile access just by being added.
    expected=map.local
    if(!Array.isArray(expected)||expected.length!==2||!expected.some(p=>p?.path===settings.repo)||
      expected.some(p=>!p?.projectId||!p.workspaceId||typeof p.path!=='string'||!isAbsolute(p.path))||
      ['path','projectId','workspaceId'].some(key=>new Set(expected.map(p=>p[key])).size!==2))return []
  }else{
    if(settings.verifyOnly!==true||!home.endsWith('/pilot/dsh-home')||
      !home.startsWith(join(settings.repo,'_tmp/dsh-ux/v2-mobile-')))return []
    // A blank pilot has no private map. It may stream only the one
    // installation root explicitly present in its own private catalog.
    const pilot=projects.filter(p=>p.roots?.[0]===settings.repo)
    if(pilot.length!==1)return []
    expected=[{projectId:pilot[0].projectId,workspaceId:pilot[0].workspaceId,path:settings.repo}]
  }
  const allowed=[]
  for(const {projectId,workspaceId,path} of expected){
    const entries=projects.filter(p=>p.projectId===projectId||p.workspaceId===workspaceId||p.roots?.includes(path))
    if(entries.length!==1||typeof workspaceId!=='string'||!workspaceId||!projectId||
      entries[0].projectId!==projectId||entries[0].workspaceId!==workspaceId||entries[0].roots?.[0]!==path||
      (daily&&entries[0].roots.length!==1))return []
    allowed.push({workspaceId,path})
  }
  return allowed
}

function configured(){
  const home=process.env.DSH_HOME
  const daily=process.env.DSH_DAILY_MOBILE_STREAM==='daily-workbench'
  const ownerHome=userInfo().homedir
  if(!home||(!daily&&!home.endsWith('/pilot/dsh-home')))return []
  if(daily&&(process.platform!=='darwin'||home!==join(ownerHome,'.dsh')||process.execPath!==app))return []
  const read=file=>{
    const path=join(home,'desktop-projects',file)
    if(daily){
      const meta=lstatSync(path)
      if(file==='hub-runtime.json'&&(meta.nlink!==1||meta.size>65536||(meta.mode&0o777)!==0o600))return null
      if(!meta.isFile()||meta.uid!==process.getuid()||(meta.mode&0o077)||realpathSync(path)!==path)return null
    }
    return JSON.parse(readFileSync(path,'utf8'))
  }
  try{
    if(realpathSync(home)!==home)return []
    const map=daily?read('hub-runtime.json'):null
    const allowed=streamProjectScope({home,ownerHome,settings:read('installation.json'),
      projects:read('catalog/config.json')?.projects,map,daily})
    return daily&&allowed.some(p=>realpathSync(p.path)!==p.path)?[]:allowed
  }catch{return []}
}

export function apply(ctx) {
  const allowed=configured()
  if(!allowed.length)return
  const member = id => allowed.some(p=>{
    const workspace=ctx.workspaceRegistry.get(p.workspaceId)
    return workspace?.path===p.path&&workspace.sessionIds.includes(id)&&
      !ctx.workspaceRegistry.archivedSessionIds.includes(id)
  })
  const local = () => ctx.connection.allowsRemoteAuthorities === false &&
    ['127.0.0.1','localhost','::1','[::1]'].includes(ctx.webServer.host)
  if (!local()) return
  const streams = new Map()
  ctx.on('agent/assistant-stream',({agent,frame})=>{
    const id = agent.session.id
    if (member(id)) collect(streams,id,frame)
    else streams.delete(id)
  },{global:true})
  ctx.on('agent/disposed',({agent})=>streams.delete(agent.session.id),{global:true})
  ctx.effect(()=>ctx.connection.fetch.register({
    path:'/api/dsh-mobile-stream', methods:['POST'],requestBody:'buffered',
    async fetch(req) {
      if (!local() || req.headers.get('content-type')!=='application/json') return new Response(null,{status:403})
      const data = await req.json().catch(()=>null)
      if (typeof data?.sessionId!=='string'||!sid.test(data.sessionId)||
        Object.keys(data).some(key=>key!=='sessionId'&&key!=='readTerminal'))return new Response(null,{status:400})
      if (!member(data?.sessionId)) return new Response(null,{status:404})
      if(Object.hasOwn(data,'readTerminal')){
        const agent=ctx.get('agents')?.get(data.sessionId)
        const service=ctx.get('terminalController')
        const id=data.readTerminal
        const permitted=()=>typeof id==='string'&&id.length<=128&&
          service?.list(data.sessionId).some(t=>t.id===id&&t.origin==='user'&&t.control==='user')
        if(!agent||!permitted())
          return new Response(null,{status:404})
        const {text}=await service.readScreen(agent,id,{offset:0,count:300,maxBytes:65536})
        if(!local()||!member(data.sessionId)||!permitted())return new Response(null,{status:403})
        return Response.json({screen:text},{headers:{'Cache-Control':'no-store'}})
      }
      return Response.json({text:streams.get(data.sessionId)?.text ?? ''},{headers:{'Cache-Control':'no-store'}})
    },
  }),'DSH mobile live answer')
}
