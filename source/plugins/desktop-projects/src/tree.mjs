import {storedDirectory} from './workspace.mjs'
import {bootEndpoint,clientBatch,verifiedScripts} from './web-batches.mjs'
/** Project tree coordinator. The renderer selects identities, never hosts, ports, commands or RPC names. */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { createServer, get } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const wire = (value, max=512) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  !/[\x00-\x1f\x7f]/u.test(value)
const fail = code => {throw new Error(code)}
const sessionIdPattern = /^session-[a-f0-9]{8}-[a-f0-9]{4}-[45][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i

const slug = x => typeof x==='string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(x)
export function registeredProfiles(config, verifyOnly=false) {
  const remote=config?.remote
  if (verifyOnly===true && config?.localOnly===true && Array.isArray(config.hosts) &&
      !config.hosts.length && remote===undefined) return []
  if (!object(config) || !Array.isArray(config.hosts) || !Array.isArray(remote) ||
      remote.length!==config.hosts.length || remote.length>999 || (config.localOnly&&remote.length) ||
      remote.some(p=>!object(p)||!slug(p.host)||['Mac','localhost','local'].includes(p.host)||
        !slug(p.state)||!slug(p.validationPrefix)||!p.validationPrefix.startsWith(p.profile+'-')||
        !p.validationPrefix.endsWith('-')||!/^r[1-9][0-9]{0,2}$/.test(p.profile)) ||
      new Set(config.hosts).size!==config.hosts.length) fail('invalid-tree-settings')
  const hosts=new Map(remote.map(p=>[p.host,p.profile]))
  const profiles=new Set(hosts.values())
  if(!remote.every((_,i)=>profiles.has('r'+(i+1))))fail('invalid-tree-settings')
  return config.hosts.map(host=>{
    const profile=hosts.get(host)
    if(!profile)fail('invalid-tree-settings')
    return {host,profile}
  })
}

// Membership still requires a registered workspace ID and the observer's
// exact root. Only the known non-primary fixture for this profile is hidden.
export function validationWorkspace({host,profile,projectId,workspaceId,path,primary},remote=[]) {
  const spec=remote.find(p=>p.host===host&&p.profile===profile)
  if(!spec||primary||!wire(workspaceId)||!wire(path,4096)||!path.startsWith('/'))return false
  return ['codex','agy'].some(kind=>projectId===spec.validationPrefix+kind &&
    path.endsWith('/.local/state/'+spec.state+'/'+kind+'-workspace'))
}

// An embedded operator is a separate, temporary, answering Peer, never
// the observer's read-only connection. DSH verifies the launch credential,
// sets the authority-bound HttpOnly cookie and owns its single Mux socket.
// Do not pass a token, cookie, connection object or error body through IPC.
function connectOperator(origin,launch,standby,valid,res,renew=false){
  const name='dsh-auth-'+createHash('sha256').update(new URL(origin).host).digest('base64url')
  const stop=()=>{if(!res.destroyed&&!res.headersSent)res.writeHead(503,{Connection:'close'}).end()}
  const req=get(origin+'/connect?'+launch+'&interactions=answer',{
    headers:{Origin:origin},agent:false,signal:AbortSignal.timeout(8000)
  },reply=>{
    reply.on('error',stop)
    reply.resume()
    const cookies=reply.headers['set-cookie']
    if(!valid()||res.destroyed||reply.statusCode!==302||reply.headers.location!=='./api/remote.mux'||
       cookies?.length!==1||!cookies[0].startsWith(name+'=')||
       !/^dsh-auth-[A-Za-z0-9_-]{43}=[^;\s]+; Max-Age=\d+; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Strict$/.test(cookies[0]))return stop()
    // The two listeners are bound to the same loopback host. Relay the
    // original Host cookie unmodified into the private, in-memory partition.
    if(renew){
      // A short-lived sibling in the same approved partition receives only
      // the new signed cookie. It must not create another DSH client/socket.
      res.writeHead(200,{'Set-Cookie':cookies,Connection:'close','Content-Type':'text/html',
        'Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'"})
        .end('<!doctype html><title>DSH</title>')
      return
    }
    res.writeHead(303,{'Set-Cookie':cookies,Location:origin+'/#dsh-standby/'+standby,Connection:'close'}).end()
  })
  req.on('error',stop)
  res.once('close',()=>req.destroy())
}

export async function handoff(origin, launch, valid, tickets, ttl=20_000, standby, endpoint) {
  const dest=typeof origin==='string'&&/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(origin)
  if(!dest||Number(dest[1])<1024||Number(dest[1])>65535||!/^token=[a-zA-Z0-9_-]+$/.test(launch))fail('invalid-navigation')
  if(standby!==undefined&&!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(standby))fail('invalid-navigation')
  return browserTicket(valid,tickets,ttl,res=>{
    if(endpoint&&!endpoint.activate(standby))return res.writeHead(404).end()
    if(standby)return connectOperator(origin,launch,standby,valid,res)
    res.writeHead(302,{Location:origin+'/?'+launch,Connection:'close'}).end()
  })
}

export function warmup(origin,batches,valid,tickets){
  if (!/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(origin) || !Array.isArray(batches) || !batches.length ||
      batches.length>6 || batches.some(path=>!wire(path,16000)||!clientBatch.test(path)))return null
  const urls=[...new Set(batches)].map(path=>origin+path)
  // Fetch the revisioned factory scripts into this guest partition's HTTP cache.
  // The bootstrap page never evaluates them or authenticates to the Remote Host.
  const script=`Promise.all(${JSON.stringify(urls)}.map(href=>new Promise(resolve=>{
    const link=document.createElement('link');link.rel='preload';link.as='script';link.href=href;
    link.onload=()=>resolve(true);link.onerror=()=>resolve(false);document.head.append(link);
  }))).then(results=>location.hash=results.every(Boolean)?'ready':'failed')`
  const hash=createHash('sha256').update(script).digest('base64')
  return browserTicket(valid,tickets,12_000,res=>{
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff',Connection:'close',
      'Content-Security-Policy':`default-src 'none'; script-src '${'sha256-'+hash}' ${origin}; base-uri 'none'; frame-ancestors 'none'`})
      .end('<!doctype html><meta charset="utf-8"><title>DSH</title><script>'+script+'</script>')
  })
}

async function browserTicket(valid,tickets,ttl,reply){
  if(tickets.size>=12)fail('invalid-navigation')
  const path = '/open/' + randomUUID()
  let authority, expires, used = false
  const server = createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    if (used || !valid() || req.method!=='GET' || req.url!==path || req.headers.host!==authority ||
        req.socket.remoteAddress!=='127.0.0.1' || req.headers.origin ||
        (req.headers['sec-fetch-mode'] && req.headers['sec-fetch-mode']!=='navigate') ||
        req.headers['sec-fetch-site']==='cross-site') {
      res.writeHead(404).end()
      return
    }
    used = true
    reply(res)
    dispose()
  })
  function dispose(){
    used = true
    clearTimeout(expires)
    server.close()
    tickets.delete(dispose)
  }
  tickets.add(dispose)
  server.requestTimeout = 5_000
  server.headersTimeout = 5_000
  server.listen(0,'127.0.0.1')
  try { await once(server,'listening') }
  catch {dispose();fail('navigation-unavailable')}
  if (!valid()) { dispose();fail('connection-changed') }
  authority = '127.0.0.1:'+server.address().port
  expires = setTimeout(dispose,ttl)
  expires.unref()
  return 'http://'+authority+path
}

export function localProjects(settings) {
  const registry=settings.map?.version===2?settings.map:null
  if(registry&&!registry.local.length)return []
  const disabledProviders=registry?Object.keys(registry.providers).filter(k=>registry.providers[k]==='disabled'):[]
  const config = read(settings.env.DSH_HISTORY_CATALOG_CONFIG)
  const tables = read(join(settings.home,'storages/workspace.json')).tables
  let rows=[]
  try {
    const db = new DatabaseSync(join(settings.home,'desktop-projects/catalog/imports.sqlite'),{readOnly:true})
    try {
      rows = db.prepare("SELECT project_id,workspace_id,entry_key,session_id,json_extract(provenance,'$.vendor') vendor FROM history_imports WHERE phase='ready'").all()
    } finally {db.close()}
  } catch { /* Some configurations have no import ledger. */ }
  return config.projects.flatMap(p=>{
    const ws = tables.workspaces[p.workspaceId]
    const path = p.roots[0]
    if (!ws || !path || storedDirectory(tables,p.workspaceId)!==path) return []
    const primary=settings.map?p.roots.length===1&&settings.map.local.some(x=>sameProject(x,p,path)):path===settings.repo
    // Native workspaces still appear in the sidebar. Never attach a catalog
    // history to a stale or ambiguous v2 workspace binding.
    if(registry&&(!primary||config.projects.some(other=>other!==p&&
        (other.projectId===p.projectId||other.workspaceId===p.workspaceId||other.roots.includes(path)))))return []
    let status='ready'
    try {if(realpathSync(path)!==path)status='conflict'} catch {status='offline'}
    const ids = new Set(ws.sessionIds)
    const bindings = rows.filter(row=>row.project_id===p.projectId && row.workspace_id===p.workspaceId &&
      ids.has(row.session_id)).map(row=>({sessionId:row.session_id,entryKey:row.entry_key,vendor:row.vendor}))
    return [{host:'local',profile:'desktop',projectId:p.projectId,workspaceId:p.workspaceId,
      primary,title:ws.title,path,generation:'desktop',status,sessions:[],bindings,disabledProviders,
      providers:{codex:status==='ready'&&!disabledProviders.includes('codex'),
                 agy:status==='ready'&&!disabledProviders.includes('agy')}}]
  })
}

function sameProject(a,b,path=b.path){
  return a.projectId===b.projectId&&a.workspaceId===b.workspaceId&&a.path===path
}

function matchesRegistration(expected,data){
  const primary=data.projects.filter(p=>p.primary===true)
  if(!expected)return primary.length===1
  if(data.projects.some(p=>typeof p.primary!=='boolean'))return false
  if(data.hostId!==expected.hostId||!Array.isArray(data.disabledProviders)||
      data.disabledProviders.some(k=>!['codex','agy'].includes(k)||data.providers[k]!==false))return false
  if(['workspaceId','projectId','path'].some(k=>new Set(data.projects.map(p=>p[k])).size!==data.projects.length))
    return false
  return primary.length===expected.projects.length&&expected.projects.every(row=>primary.some(p=>sameProject(p,row)))
}

export class RemoteProfile {
  constructor(settings, spec, launch=spawn) {
    this.settings=settings
    this.spec=spec
    if(settings.map?.version===2){
      this.registration=settings.map.remote.find(p=>p.profile===spec.profile&&p.host===spec.host)
      if(!this.registration)fail('invalid-tree-settings')
    }
    this.launch=launch
    this.tickets=new Set()
    this.closed=false
    this.attempt=0
    this.entries=[]
    this.state='connecting'
    this.counter=0
  }
  start() {
    if(this.closed || this.active)return
    const {spec,settings}=this
    this.state='connecting'
    const args=['-B','-u',settings.connector,spec.host,spec.profile]
    if(settings.tree.startIfAbsent!==false)args.push('--start-if-absent')
    // Keep the WebView origin stable across transient disconnects. Never attach
    // to another process if something has taken the previous listener.
    if(this.port)args.push('--local-port',String(this.port))
    const child=this.launch('/usr/bin/python3',args,{cwd:settings.repo,env:settings.child,stdio:['pipe','pipe','ignore']})
    const conn={child,requests:new Map(),generation:randomUUID()}
    this.active=conn
    child.stdin.on('error',()=>this.drop(conn))
    child.once('error',()=>this.drop(conn))
    child.once('exit',code=>this.drop(conn,code===23?'conflict':'offline'))
    conn.timeout=setTimeout(()=>this.drop(conn),70_000)
    const lines=createInterface({input:child.stdout})
    lines.on('line',line=>{
      if(this.active!==conn)return
      let data
      try{data=JSON.parse(line)} catch {return this.drop(conn)}
      if(!conn.origin){
        if(!Number.isInteger(data?.port)||data.port<1024||data.port>65535||(this.port&&data.port!==this.port))return this.drop(conn,'conflict')
        this.port=data.port
        clearTimeout(conn.timeout)
        conn.origin='http://127.0.0.1:'+data.port
        conn.batches=data.batches
        if(this.settings.repo&&data.proofs?.length){
          conn.controller=new AbortController()
          conn.scripts=verifiedScripts(join(this.settings.repo,'_tmp','dsh-web-batches-v1'),
            data.port,data.batches,data.proofs,conn.controller.signal)
        }
        void this.sync(conn)
        return
      }
      const pending=conn.requests.get(data?.id)
      if(!pending || !object(data.value)) return this.drop(conn,data?.error==='conflict'?'conflict':'offline')
      conn.requests.delete(data.id)
      clearTimeout(pending.timeout)
      pending.resolve(data.value)
    })
  }
  call(conn, request) {
    if(!conn?.origin || this.active!==conn || conn.requests.size>=10)fail('connection-unavailable')
    const id=++this.counter
    return new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>this.drop(conn),request.action==='history'?75_000:24_000)
      conn.requests.set(id,{resolve,reject,timeout})
      conn.child.stdin.write(JSON.stringify({...request,id})+'\n')
    })
  }
  async sync(conn) {
    try {
      const data=await this.call(conn,{action:'tree'})
      if(this.active!==conn)return
      if(!Array.isArray(data.projects)||!data.projects.length||!object(data.providers))return this.drop(conn)
      if(data.projects.some(p=>!object(p)||!wire(p.projectId)||!wire(p.workspaceId)||!wire(p.path,4096)||
           !Array.isArray(p.sessions)||!Array.isArray(p.bindings))||!matchesRegistration(this.registration,data))
        return this.drop(conn,'conflict')
      const {host,profile}=this.spec
      this.entries=data.projects.map(p=>({host,profile,registryHostId:this.registration?.hostId,projectId:p.projectId,workspaceId:p.workspaceId,
        hiddenValidation:validationWorkspace({...p,host,profile},this.settings.tree.remote)&&
          !(this.settings.verifyOnly===true && this.settings.tree.showValidation===true),
        title:p.title,path:p.path,primary:p.primary===true,generation:conn.generation,status:'ready',
        multiple:this.registration?.projects.length>1,
        disabledProviders:this.registration?data.disabledProviders:[],
        providers:{codex:data.providers.codex===true,agy:data.providers.agy===true},
        sessions:p.sessions,bindings:p.bindings}))
      this.state='ready'
      this.attempt=0
      conn.timer=setTimeout(()=>void this.sync(conn),3_000)
    } catch {this.drop(conn)}
  }
  drop(conn,state='offline') {
    if(!conn || this.active!==conn)return
    this.active=null
    conn.controller?.abort()
    conn.endpoint?.close()
    this.state=state
    clearTimeout(conn.timer)
    clearTimeout(conn.timeout)
    for(const fn of this.tickets)fn()
    for(const pending of conn.requests.values()){
      clearTimeout(pending.timeout)
      pending.reject(new Error('connection-changed'))
    }
    conn.requests.clear()
    conn.child.stdin.end()
    if(conn.child.exitCode===null && !conn.child.signalCode)conn.child.kill('SIGTERM')
    if(!this.closed){
      const wait=state==='conflict'?60_000:Math.min(60_000,1500*2**Math.min(this.attempt++,6))
      this.retry=setTimeout(()=>this.start(),wait+Math.random()*350)
    }
  }
  close(){
    this.closed=true
    clearTimeout(this.retry)
    this.drop(this.active)
  }
  snapshot(){
    if(this.state==='ready'){
      const loss=this.active?.endpoint?.lost
      return loss?this.entries.map(p=>({...p,operatorLoss:loss})):this.entries
    }
    if(!this.entries.length){
      const rows=this.registration?.projects||[{}]
      return rows.map(({projectId,workspaceId,path})=>({...this.spec,registryHostId:this.registration?.hostId,projectId,workspaceId,path,
        primary:true,title:projectId||this.spec.host,multiple:rows.length>1,
        status:this.state,providers:{codex:false,agy:false},sessions:[],bindings:[]}))
    }
    return this.entries.map(p=>({...p,status:this.state,providers:{codex:false,agy:false},
      sessions:p.sessions.map(s=>({...s,running:null,pending:null}))}))
  }
  async browserEndpoint(conn,standby){
    // Keep the first chosen browser origin for this profile, including
    // reconnects. A click arriving during priming joins the same endpoint.
    if(!conn.opening)conn.opening=(async()=>{
      const scripts=standby?await conn.scripts:undefined
      if(this.active!==conn)fail('connection-changed')
      conn.scripts=null
      if(this.browserPort===this.port)return
      if(!standby&&!this.browserPort){this.browserPort=this.port;return}
      let endpoint
      try{
        endpoint=await bootEndpoint(this.port,this.browserPort||0,scripts,()=>this.active===conn)
      }catch{
        if(this.active!==conn)fail('connection-changed')
        // Before first use the SSH origin is a safe fallback. Never
        // rebind an existing browser workspace to a different origin.
        if(!this.browserPort){this.browserPort=this.port;return}
        this.drop(conn,'conflict')
        fail('connection-changed')
      }
      if(this.active!==conn){endpoint.close();fail('connection-changed')}
      this.browserPort=endpoint.port
      conn.endpoint=endpoint
      return endpoint
    })()
    return conn.opening
  }
  async dispatch(data){
    const conn=this.active
    const match=this.entries.find(p=>p.projectId===data.projectId)
    const valid=()=>!!conn && conn===this.active && this.state==='ready' && match &&
      data.generation===conn.generation && this.entries.some(p=>p.workspaceId===match.workspaceId && p.projectId===match.projectId)
    if(!valid() || (data.workspaceId!==undefined && match.workspaceId!==data.workspaceId))fail('connection-changed')
    const selection={projectId:match.projectId,workspaceId:match.workspaceId}
    if(data.action==='task-event'){
      const {sessionId,eventId,op}=data
      if(data.workspaceId!==match.workspaceId||!sessionIdPattern.test(sessionId)||!match.sessions.some(s=>s.sessionId===sessionId)||
        !/^[a-f0-9]{64}$/.test(eventId)||!['read','archive','claim','banner','submitted','dismissed','suppressed'].includes(op))
        fail('invalid-request')
      const result=await this.call(conn,{...selection,action:'task-event',sessionId,eventId,op})
      if(!valid())fail('connection-changed')
      if(result?.error)fail('unavailable')
      return result
    }
    if(data.action==='warm'){
      if(data.workspaceId!==match.workspaceId || Object.keys(data).some(k=>
        !['action','host','profile','projectId','workspaceId','generation'].includes(k)))fail('invalid-request')
      return {src:await warmup(conn.origin,conn.batches,valid,this.tickets)}
    }
    if(data.action==='history'){
      const r=data.request
      if(r?.action==='search'){
        const {query,field,keys,cursor,messages,verify}=r
        const allowed=()=>this.entries.some(p=>p.projectId===match.projectId&&p.workspaceId===match.workspaceId&&
          !p.hiddenValidation&&p.path===match.path&&keys.every(key=>/^[a-f0-9]{64}$/.test(key)||
            sessionIdPattern.test(key)&&p.sessions.some(s=>s.sessionId===key)))
        if(data.workspaceId!==match.workspaceId||!wire(query,128)||!query.trim()||
            (messages!==undefined&&(messages!==true||r.locate!==true))||
            (verify!==undefined&&(verify!==true||messages!==true||cursor||query!=='?'))||
            !['all','text','file','branch','side'].includes(field)||!Array.isArray(keys)||!keys.length||keys.length>(messages?128:16)||
            keys.some(key=>!wire(key,64))||new Set(keys).size!==keys.length||
            (cursor!==undefined&&(!wire(cursor,36)||!/^[a-f0-9-]{36}$/.test(cursor)))||!allowed())fail('invalid-request')
        const result=await this.call(conn,{...selection,action:'history',search:{query,field,keys,cursor,...(r.locate===true?{locate:true}:{}),...(messages?{messages}:{}),...(verify?{verify}:{})}})
        if(!valid()||!allowed())fail('connection-changed')
        if(result.error||!Array.isArray(result.hits)||result.hits.length>(messages?(keys.length>16?256:64):keys.length)||
           (verify&&result.hits.length)||
           (messages&&(!result.proofs||Object.entries(result.proofs).some(([key,v])=>!keys.includes(key)||!/^[a-f0-9]{64}$/.test(v))||
              !Array.isArray(result.failed)||result.failed.some(k=>!keys.includes(k))||
              !Number.isInteger(result.processed)||result.processed<0||result.processed>keys.length))||
           result.hits.some(hit=>!keys.includes(hit?.key)||!wire(hit.snippet,256)||!['text','file','branch','side'].includes(hit.field)||
             (messages&&(!['main','native','side','review'].includes(hit.source)||!/^[a-f0-9]{24}$/.test(hit.matchId)||
               !hit.locator||hit.owner!==undefined&&(!sessionIdPattern.test(hit.owner)||!match.sessions.some(s=>s.sessionId===hit.owner))))||
             (hit.locator!==undefined&&(!wire(hit.locator,36)||!/^[a-f0-9-]{36}$/.test(hit.locator)))))
          fail('history-unavailable')
        return result
      }
      if(r?.action==='status' && Array.isArray(r.entryKeys) && r.entryKeys.length<=50 &&
        r.entryKeys.every(k=>wire(k,4096))){
        const known=new Map(match.bindings.map(b=>[b.entryKey,b]))
        return {results:r.entryKeys.map(entryKey=>known.has(entryKey)
          ? {...known.get(entryKey),status:'ready'} : {entryKey,status:'unbound'})}
      }
      if(r?.action!=='list' || !Number.isInteger(r.limit??50) || (r.limit??50)<1 || (r.limit??50)>50 ||
         (r.cursor!=null && !wire(r.cursor,16384))) fail('invalid-request')
      const result=await this.call(conn,{...selection,action:'history',limit:r.limit??50,cursor:r.cursor,...(r.finder===true?{finder:true}:{}),
        ...(!r.cursor && r.refresh===true?{refresh:true}:{})})
      if(!valid())fail('connection-changed')
      if(result.error||!Array.isArray(result.entries))fail('history-unavailable')
      return result
    }
    if(data.action==='window'){
      const spec=this.settings.tree.remote?.find(p=>p.host===this.spec.host)
      const stage=spec?Number(spec.profile.slice(1)):0
      if(stage<1||this.spec.profile!=='r'+stage||match.workspaceId!==data.workspaceId||
        !['workspace','account'].includes(data.page))fail('invalid-request')
      // Resolve again after startup and issue the one-time frame navigation
      // only when the requested signed window is ready. No address crosses IPC.
      return {stage,valid}
    }
    if(data.action!=='frame')fail('invalid-request')
    const channel=randomUUID()
    const reuse=data.reuse===true
    const standby=data.standby===true
    if(standby&&(reuse||!match.primary||data.workspaceId!==match.workspaceId))fail('invalid-request')
    // After a confirmed WebSocket loss the native client will retry its
    // stream. Renew at most once per loss, for that exact live partition.
    // There is no navigation, stored launch secret or replay of user input.
    if(data.renew!==undefined){
      const {endpoint}=conn,loss=endpoint?.lost
      const owns=()=>valid()&&endpoint?.owns(data.renew)&&loss&&endpoint.lost===loss
      if(!standby||!owns()||conn.renewed===loss)return {skipped:true}
      conn.renewed=loss
      const result=await this.call(conn,{...selection,action:'frame',channel,reuse:false,standby:true,syncLists:true})
      if(!owns()||result?.standby!=='lists-v1'||!/^token=[a-zA-Z0-9_-]+$/.test(result.launch))return {skipped:true}
      const src=await browserTicket(owns,this.tickets,12_000,res=>
        connectOperator(endpoint.origin,result.launch,data.renew,owns,res,true))
      return {src}
    }
    const result=await this.call(conn,{...selection,action:'frame',channel,reuse,...(standby?{standby,syncLists:true}:{})})
    if(!valid())fail('connection-changed')
    if(result.error)fail('guest-unavailable')
    if(result.skipped===true||standby&&result.standby!=='lists-v1'){
      if(!standby)fail('guest-unavailable')
      return {skipped:true}
    }
    const endpoint=await this.browserEndpoint(conn,standby)
    if(!valid())fail('connection-changed')
    const origin=endpoint?.origin||conn.origin
    const prime=standby&&endpoint?.priming?await warmup(origin,conn.batches,valid,this.tickets):null
    const src=reuse?'':await handoff(origin,result.launch,valid,this.tickets,20_000,standby?channel:undefined,endpoint)
    return {origin,src,channel,...(prime?{prime}:{})}
  }
}

export function createTree(settings,launch=spawn){
  const profiles=registeredProfiles(settings.tree,settings.verifyOnly||settings.map===null).map(spec=>new RemoteProfile(settings,spec,launch))
  for(const profile of profiles)profile.start()
  return {
    close(){for(const profile of profiles)profile.close()},
    async request(data){
      if(data.action==='tree'){
        let projects=[]
        try{projects=localProjects(settings)}catch{/* Local workspaces remain visible via the native controller. */}
        const remote=profiles.flatMap((p,i)=>p.snapshot().map(row=>({...row,displayOrder:i})))
        const local=projects.map((p,i)=>{
          const index=settings.map?.local.findIndex(x=>x.workspaceId===p.workspaceId)??-1
          return {...p,displayOrder:profiles.length+(index<0?i:index)}
        })
        return {projects:local.concat(remote)}
      }
      const target=profiles.find(p=>p.spec.host===data.host && p.spec.profile===data.profile)
      if(!target)fail('invalid-request')
      return target.dispatch(data)
    },
  }
}
