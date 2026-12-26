// Read-only companion to the receipt ledger. DSH emits assistant/message
// settlements before the first subscription handoff, where no cross run exists.
// Never infer charges from context pressure, estimates, drafts or tool output.
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,realpathSync,statSync,createReadStream} from 'node:fs'
import {basename,dirname,isAbsolute,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {createZstdDecompress} from 'node:zlib'
import {createInterface} from 'node:readline'

const routes=new Map([
  ['codingns-cli-codex',['codex','openai','subscription']],
  ['codingns-cli-antigravity',['antigravity','google','subscription']],
  ['deepseek-account',['deepseek','deepseek','account']],
])
const source='DSH · assistant/message'
const hash=(...fields)=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const count=n=>Number.isSafeInteger(n)&&n>=0?n:null
const safe=id=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,190}$/.test(id)
function regular(path){
  const meta=statSync(path)
  if(!meta.isFile()||meta.uid!==process.getuid()||meta.nlink!==1||realpathSync(path)!==path)throw Error('Unexpected session path')
  return meta
}
function read(path){
  regular(path)
  return JSON.parse(readFileSync(path,'utf8'))
}
function rows(file,sql){
  regular(file)
  const wal=existsSync(file+'-wal')
  if(wal){regular(file+'-wal');regular(file+'-shm')}
  const db=new DatabaseSync(pathToFileURL(file).href+'?mode=ro'+(wal?'':'&immutable=1'),{readOnly:true})
  try{return db.prepare(sql).all()}finally{db.close()}
}
function deDupBoundary(folder){
  const catalog=join(folder,'catalog')
  const excluded=new Set(rows(join(catalog,'imports.sqlite'),
    'SELECT session_id FROM history_imports WHERE session_id IS NOT NULL').map(x=>x.session_id))
  const file=join(catalog,'cross-provider.sqlite')
  const first=new Map(rows(file,`SELECT task, json_extract(target,'$.origin.adapterId') adapter,
    json_extract(target,'$.origin.sessionId') sid,json_extract(target,'$.origin.workspaceId') workspace,
    json_extract(target,'$.origin.hostId') host,json_extract(target,'$.origin.entryKey') imported
    FROM segments WHERE epoch=1`).map(r=>[r.task,r]))
  // The ordinary CLI writer records an epoch-zero lock in runs. Its
  // localOnly receipt never enters crossUsage. Only DSH assistant messages
  // can settle these tokens, even if this task later switches subscriptions.
  for(const r of rows(file,`SELECT task,epoch,min(json_extract(evidence,'$.startedAt')) minTime
    FROM runs WHERE role='main'
      AND NOT (epoch=0 AND json_type(evidence,'$.localOnly') IS 'true')
    GROUP BY task,epoch`)){
    const record=first.get(r.task)
    // An imported/previously metered main prefix is never rebilled.
    if(!record||r.epoch===0||!count(r.minTime))excluded.add(r.task)
    else record.cut=Math.min(record.cut??Infinity,r.minTime)
  }
  return {excluded,first}
}

// DSH v4's project path encoding. Ownership is verified independently via
// workspace membership and the session header; directory names can collide.
function projectKey(path){
  const slug=path.replace(/[/\\:]+/g,'-').replace(/[^a-zA-Z0-9._-]/g,
    c=>'~'+c.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')).replace(/^-+/,'')||'root'
  return '--'+slug.slice(0,251)+'--'
}
function settlement(data){
  const output=count(data?.outputTokens),total=count(data?.totalTokens)
  const uncachedInput=count(data?.inputTokens),cachedInput=count(data?.cacheReadTokens)
  const cacheWriteInput=count(data?.cacheWriteTokens),reasoningOutput=count(data?.reasoningOutputTokens)
  if(total===null||output!==null&&output>total)return null
  const input=output===null?null:total-output
  if(input!==null&&(uncachedInput??0)+(cachedInput??0)+(cacheWriteInput??0)>input)return {input,output,total}
  return {input,output,total,uncachedInput,cachedInput,cacheWriteInput,reasoningOutput}
}
function eventFor(scope,row){
  const {sessionId,hostId,workspaceId,project}=scope
  const {provider,model,seq,time,turn,step}=row
  const mapping=routes.get(provider)
  if(!mapping||!safe(model)||!count(turn)||!count(step)||count(seq)===null||!count(time))return null
  const [adapter,vendor,billing]=mapping
  if(!project.crossProvider?.[adapter]||
    (adapter==='deepseek'&&project.crossProvider.deepseek.provider!==provider))return null
  const eventId=sessionId+':assistant:'+seq
  const metrics=settlement(row.usage)
  return {
    eventId,vendor,billing,origin:'dsh',hostId,workspaceId,taskId:sessionId,
    segmentId:hash(hostId,workspaceId,sessionId,0,adapter,model),epoch:0,role:'main',model,source,
    sourceScope:'dsh:'+hash(hostId,workspaceId),accountId:'not-reported',
    nativeSessionId:sessionId,nativeTurnId:String(turn),nativeRequestId:step+':'+seq,
    occurredAt:new Date(time).toISOString(),quality:metrics?'increment':'unknown',metrics:metrics??{},
  }
}

// CLI reports can run independently of a live Host. In the signed App use
// DSH's read handle: Electron and system Node do not decode a chain of zstd
// frames identically. Both readers check membership and the session header.
async function* storedEvents(home,{sessionId,cwd}){
  const path=join(home,'sessions',projectKey(cwd),sessionId,'session.v4.jsonl.zstd')
  const meta=regular(path)
  const bytes=createReadStream(path,{end:meta.size-1})
  const decoder=createZstdDecompress()
  bytes.on('error',e=>decoder.destroy(e))
  const lines=createInterface({input:bytes.pipe(decoder),crlfDelay:Infinity})
  let header=false,seeded=false,own
  try{
    for await(const text of lines){
      if(!text)continue
      const row=JSON.parse(text)
      if(!header){
        if(row.type!=='session'||row.version!==4||row.id!==sessionId||row.cwd!==cwd)throw Error('Wrong session')
        if(row.delegationDepth>0)return
        seeded=row.isSeeded===true
        header=true
        continue
      }
      if(!seeded){yield row;continue}
      // The v4 file stores the cut in the LAST tagged marker, not in the header.
      if(row.type==='session/end-seed'&&row.data?.inherited===true)own=[]
      else if(own && ['model/selection','request/context','turn/start','turn/end','assistant/attempt','assistant/message'].includes(row.type)){
        const {turn,step,provider,model,usage,message}=row.data
        own.push({type:row.type,time:row.time,seq:row.seq,data:{turn,step,provider,model,usage,
          message:message&&{id:message.id,source:message.source}}})
      }
    }
    if(own)yield* own
    if(!header)throw Error('Missing DSH session header')
  }finally{lines.close();bytes.destroy();decoder.destroy()}
}

async function* hostEvents(persistence,{sessionId,cwd}){
  const handle=await persistence.open(sessionId,'read')
  try{
    if(handle.header?.id!==sessionId||handle.header.cwd!==cwd)throw Error('Wrong session')
    if(handle.header.delegationDepth>0)return
    let cursor=handle.header.isSeeded?count(handle.inheritedEventCount):0
    if(cursor===null)return
    for(let page=0;page<2048;page++){
      const {events}=await handle.read(cursor,256)
      if(!Array.isArray(events))throw Error('Missing DSH events')
      for(const event of events){
        if(count(event.seq)===null||event.seq<cursor)throw Error('Invalid sequence')
        cursor=event.seq+1
        yield event
      }
      if(events.length<256)return
    }
    throw Error('Session exceeds report bound')
  }finally{await handle.close()}
}

async function prefix(home,scope,first,persistence){
  const events=[],seen=new Set()
  let last=-1,active,selection,attempt,original
  const input=persistence?hostEvents(persistence,scope):storedEvents(home,scope)
  for await(const r of input){
    if(count(r.seq)===null||r.seq<=last)throw Error('Out of order')
    last=r.seq
    if(first?.cut&&r.time>=first.cut)break
    const d=r.data
    if(r.type==='model/selection'||r.type==='request/context'){
      if(original&&routes.has(d.provider)&&d.provider!==original)break
      selection={provider:d.provider,model:d.model}
    }
    if(r.type==='turn/start')active=d.turn
    if(r.type==='assistant/attempt'&&d.turn===active){
      attempt={...selection,turn:d.turn,step:d.step,seq:r.seq,time:r.time}
    }
    if(r.type==='assistant/message'&&d.turn===active){
      attempt=null
      const provider=d.message?.source?.provider,model=d.message?.source?.model
      if(!routes.has(provider))continue
      if(first&&routes.get(provider)[0]!==first.adapter||original&&provider!==original)break
      original=provider
      const key=d.message?.id||'seq:'+r.seq
      if(seen.has(key))continue
      seen.add(key)
      const event=eventFor(scope,{provider,model,turn:d.turn,step:d.step,seq:r.seq,time:r.time,usage:d.usage})
      if(event)events.push(event)
    }
    if(r.type==='turn/end'&&d.turn===active){
      if(attempt&&(!original||attempt.provider===original)&&(!first||routes.get(attempt.provider)?.[0]===first.adapter)){
        const unknown=eventFor(scope,attempt)
        if(unknown)events.push(unknown)
      }
      active=undefined
      attempt=null
    }
  }
  return events
}

// Hub projects bind one directory. DSH 0.4 owns it in an environment.
// A missing, shared or expanded environment cannot authorize the old root.
function oneDirectory(environment) {
  const list = environment?.resources
  if (!Array.isArray(list) || list.length !== 1 || list[0]?.kind !== 'dir') return
  const path = list[0].path
  if (typeof path === 'string' && path.startsWith('/') && !path.includes('\0')) return path
}

export function storedDirectory(tables, id) {
  if (!tables?.workspaces || !Object.hasOwn(tables.workspaces, id)) return
  const row = tables.workspaces[id]
  if (!row || typeof row !== 'object') return
  if (!('defaultEnvironmentId' in row)) return row.path
  const key = row.defaultEnvironmentId
  if ('path' in row || typeof key !== 'string' || !key || !tables.environments ||
      !Object.hasOwn(tables.environments, key) ||
      Object.values(tables.workspaces).some(w => w !== row && w?.defaultEnvironmentId === key)) return
  return oneDirectory(tables.environments[key])
}

// Filter is reserved for narrowly scoped acceptance of a known synthetic task.
export async function augmentUsage(bundle,folder,{onlySession,persistence}={}){
  const events=[...(bundle.events??[])],tasks=[...(bundle.tasks??[])]
  const ordinary={checked:0,added:0,unknown:0,unavailable:0}
  const result={...bundle,events,tasks,ordinary}
  if(!existsSync(join(folder,'catalog/config.json')))return result
  try{
    const home=basename(folder)==='desktop-projects'?dirname(folder):join(folder,'dsh-home')
    const config=read(join(folder,'catalog/config.json'))
    const tables=read(join(home,'storages/workspace.json')).tables
    const {workspaces}=tables
    const hostId=config.hostId
    if(!safe(hostId)||!Array.isArray(config.projects))throw Error('Unknown host')
    const {excluded,first}=deDupBoundary(folder)
    const ids=new Set(events.map(e=>e.eventId))
    const taskIds=new Set(tasks.map(t=>t.id))
    const ownership=new Map()
    for(const event of events){
      if(event.source!==source&&(event.epoch===0||event.epoch==null)&&event.role!=='side')excluded.add(event.taskId)
    }
    for(const [id,w] of Object.entries(workspaces)){
      for(const task of w.sessionIds??[])ownership.set(task,ownership.has(task)?null:id)
    }
    for(const project of config.projects){
      const {workspaceId}=project,workspace=workspaces[workspaceId]
      const root=storedDirectory(tables,workspaceId)
      if(!project.crossProvider||!workspace||typeof root!=='string'||!isAbsolute(root)||!project.roots?.includes(root))continue
      for(const sessionId of workspace.sessionIds){
        if(onlySession!==undefined&&onlySession!==sessionId||excluded.has(sessionId))continue
        if(!safe(sessionId)||ownership.get(sessionId)!==workspaceId){ordinary.unavailable++;continue}
        const segment=first.get(sessionId)
        if(segment&&(segment.imported||segment.sid!==sessionId||segment.workspace!==workspaceId||segment.host!==hostId))continue
        ordinary.checked++
        try{
          const scope={sessionId,workspaceId,hostId,cwd:root,project}
          const observed=await prefix(home,scope,segment,persistence)
          for(const event of observed){
            if(ids.has(event.eventId))continue
            ids.add(event.eventId)
            if(!taskIds.has(sessionId)){
              tasks.push({id:sessionId,kind:'main',label:'主任务 · '+sessionId.slice(-8)})
              taskIds.add(sessionId)
            }
            events.push(event)
            ordinary.added++
            if(event.quality==='unknown')ordinary.unknown++
          }
        }catch{ordinary.unavailable++}
      }
    }
  }catch{ordinary.unavailable++}
  return result
}
