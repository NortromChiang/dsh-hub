import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,renameSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {replayLedger} from '../../source/plugins/usage-ledger/mac/src/ledger.mjs'
import {ledgerActivity} from '../../source/plugins/usage-ledger/mac/src/activity.mjs'
export const base = resolve(import.meta.dirname,'../../../_tmp/dsh-runtime/f1')
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const meters = b => ({units:b.units,...b.metrics.total})
const sum = a=>a.reduce((n,v)=>n+(v.known??0),0)
import {execFileSync} from 'node:child_process'
const localNames=()=>JSON.parse(execFileSync('python3',['-B',join(import.meta.dirname,'../hub_config.py'),'labels'],{encoding:'utf8'}))
const localId=(host,t)=>t==null?null:host+':'+t
function addTo(groups,dimensions,unit){
  const key=JSON.stringify(dimensions)
  if(!groups.has(key))groups.set(key,{...dimensions,known:null,units:0,missing:0})
  const b=groups.get(key)
  b.units++
  if(unit.metrics.total===null)b.missing++
  const tokens=unit.metrics.total??unit.lowerBounds.total
  if(tokens!=null)b.known=(b.known??0)+tokens
}
// Hosts can return the same Codex reset one second apart. Collapse only the
// current weekly display rows. Keep the precise source observations for audit.
function displayWindows(rows) {
  const result=[]
  for(const row of rows.toSorted((a,b)=>b.observedAt.localeCompare(a.observedAt))){
    const match=row.vendor==='openai' && row.windowId==='weekly' && row.resetsAt>row.observedAt &&
      result.find(q=>q.vendor===row.vendor && q.billing===row.billing && q.accountId===row.accountId &&
        q.groupId===row.groupId && q.windowId===row.windowId && q.opensAt===row.opensAt &&
        q.resetsAt>q.observedAt && Math.abs(Date.parse(q.resetsAt)-Date.parse(row.resetsAt))<=1000)
    if(match)match.hosts=[...new Set([...match.hosts,...row.hosts])].sort()
    else result.push({...row})
  }
  return result
}
export function aggregate(input, {includeActivity=false}={}, names=localNames()) {
  assert.ok(names[0]==='Mac' && names.length===new Set(names).size,'Invalid registered hosts')
  const bundle={events:[],quotas:[],tasks:[]},tasks=new Map(),hosts=[]
  const hostMap=new Map(),seen=new Map()
  const quotaAccounts=new Map()
  for (const row of input.toSorted((a,b)=>a.stage-b.stage)) {
    const {stage,name,profiles,checkedAt,quotas,quotaAt,unavailable}=row
    assert.equal(name,names[stage])
    assert.equal(stage,hosts.length)
    const results=[]
    for (const [profile,raw] of Object.entries(profiles)) {
      const rawLedger=replayLedger(raw)
      assert.equal(rawLedger.conflicts.length,0)
      for(const t of raw.tasks) {
        const id=localId(stage,t.id)
        const entry={...t,id,parentId:localId(stage,t.parentId)}
        const previous=tasks.get(id)
        // The retired R11 archive deliberately omits labels. R1 may later
        // rediscover an empty task shell. Never relax event ownership checks.
        if(previous && stage===1 && profile==='retired-validation' &&
           !Object.hasOwn(entry,'label') && previous.label==='主任务 · '+t.id.slice(-8)){
          const {label,...identity}=previous
          assert.deepEqual(identity,entry)
        }else if(previous)assert.deepEqual(previous,entry)
        else tasks.set(id,entry)
      }
      for(const e of raw.events) {
        const scope=hash([e.vendor,e.billing,e.nativeSessionId,e.nativeRequestId??e.nativeStepIndex??e.nativeTurnId??e.eventId])
        if(seen.has(scope))assert.equal(seen.get(scope),stage+'-'+profile,'Cross-profile overlap requires attribution')
        seen.set(scope,stage+'-'+profile)
        if(hostMap.has(e.hostId))assert.equal(hostMap.get(e.hostId),name,'Host identifier reused')
        hostMap.set(e.hostId,name)
        bundle.events.push({...e,taskId:localId(stage,e.taskId)})
      }
      results.push({profile,observations:raw.events.length,...meters(rawLedger.totals),
        ...(raw.ordinary?{ordinary:raw.ordinary}:{})})
    }
    hosts.push({stage,name,profiles:results,checkedAt,quotaAt,unavailable,windows:quotas.length,
      observations:results.reduce((a,b)=>a+b.observations,0),known:sum(results),units:results.reduce((a,b)=>a+b.units,0)})
    for(const q of quotas) {
      const key=q.vendor+':'+q.accountId
      if(!quotaAccounts.has(key)) quotaAccounts.set(key,quotaAccounts.size+1)
      bundle.quotas.push({...q,hostId:name,billing:'subscription'})
    }
  }
  assert.equal(hosts.length,names.length)
  bundle.tasks=Array.from(tasks.values())
  const r=replayLedger(bundle)
  const reverse=replayLedger(Object.fromEntries(Object.entries(bundle).map(([k,v])=>[k,v.toReversed()])))
  assert.equal(hash(r),hash(reverse),'Order-dependent billing')
  assert.equal(r.conflicts.length,0)
  assert.equal(sum(hosts),r.totals.metrics.total.known??0)
  assert.equal(hosts.reduce((a,b)=>a+b.units,0),r.units.length)
  const prices=rows=>rows.map(b=>({vendor:b.vendor,billing:b.billing,date:b.date,origin:b.origin,...meters(b)}))
  const daily=prices(r.daily),vendors=prices(r.vendors)
  const taskOwner=new Map(r.tasks.map(t=>[t.id,t.parentId]))
  const rows=r.tasks.map(t=>({key:hash(t.id).slice(0,16),host:names[+t.id.split(':')[0]],
    kind:t.kind,parent:t.parentId?hash(t.parentId).slice(0,16):null,label:(t.label||'任务 '+t.id.slice(-8)).slice(0,100),
    own:meters(t.own),inclusive:meters(t.inclusive),
    segments:(t.segments||[]).map(s=>({role:s.role,epoch:s.epoch,vendor:s.vendor,model:s.model,...meters(s)}))}))
  const roots=rows.filter(t=>!t.parent)
  const unassigned=r.units.filter(u=>!taskOwner.has(u.taskId))
  const missing=unassigned.reduce((a,u)=>a+(u.metrics.total??u.lowerBounds.total??0),0)
  const check=r.totals.metrics.total.known??0
  for(const v of [sum(daily),sum(vendors),sum(rows.map(t=>t.own))+missing,sum(roots.map(t=>t.inclusive))+missing])assert.equal(v,check)
  const matrix=new Map(),byTask=new Map(),examples=new Map()
  for(const unit of r.units){
    const host=hostMap.get(unit.hostId)
    const {vendor,billing,date}=unit
    addTo(matrix,{host,date,vendor,billing},unit)
    if(billing==='key'&&unit.accountId==='a1-loopback-key')addTo(examples,{vendor,billing},unit)
    if(unit.taskId){
      const key=hash(unit.taskId).slice(0,16)
      if(!byTask.has(key))byTask.set(key,new Map())
      addTo(byTask.get(key),{date,vendor,billing},unit)
    }
  }
  for(const t of rows){
    t.daily=Array.from(byTask.get(t.key)?.values()||[])
    assert.equal(sum(t.daily),t.own.known??0)
    assert.equal(t.daily.reduce((v,b)=>v+b.units,0),t.own.units)
  }
  assert.equal(sum([...matrix.values()]),check)
  for(const h of hosts)assert.equal(sum([...matrix.values()].filter(row=>row.host===h.name)),h.known)
  return {version:1,asOf:hosts.map(h=>h.checkedAt).sort().at(-1),timezone:r.timezone,hosts,totals:meters(r.totals),
    daily,vendors,origins:prices(r.origins),examples:Array.from(examples.values()),matrix:Array.from(matrix.values()),tasks:rows,orphanUnits:unassigned.length,
    ...(includeActivity?{activity:ledgerActivity(r.units,hosts.map(h=>h.checkedAt).sort()[0])}:{}),
    quotas:displayWindows(r.quotas).map(({accountId,...q})=>({...q,account:quotaAccounts.get(q.vendor+':'+accountId)})),
    unitsBefore:hosts.reduce((v,x)=>v+x.observations,0),rawWindows:bundle.quotas.length,
    audit:{deterministic:true,byDay:true,byHost:true,byTask:true,byVendor:true,conflicts:r.conflicts.length,
      sourceHash:hash(input.map(s=>s.profiles)), ledgerHash:hash(r)}}
}
export function snapshot(result){
 const web=f=>readFileSync(join(import.meta.dirname,'web',f),'utf8')
 const json=JSON.stringify(result).replaceAll('<','\\u003c')
 const csp="default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
 return web('index.html')
   .replace(/<link rel="(?:manifest|icon)"[^>]*>/g,'')
   .replace('<link rel="stylesheet" href="style.css">',()=>`<meta http-equiv="Content-Security-Policy" content="${csp}"><style>${web('style.css')}</style>`)
   .replace('src="mark.svg"',()=>`src="data:image/svg+xml;base64,${Buffer.from(web('mark.svg')).toString('base64')}"`)
   .replace('<script src="app.js" defer></script>','')
   .replace('</body>',()=>`<script>window.DSH_USAGE_SNAPSHOT=${json}</script><script>${web('app.js')}</script></body>`)
}
export function generate(){
 const names=localNames()
 const inputs=names.map((_,i)=>JSON.parse(readFileSync(join(base,'sources',i+'.json'),'utf8')))
 const registry=execFileSync('python3',['-B',join(import.meta.dirname,'../hub_config.py'),'report-scope'],{encoding:'utf8'}).trim()
 assert.ok(inputs.every(row=>(row.registry??'')===registry),'Changed registration, collect again')
 const {activity,...result}=aggregate(inputs,{includeActivity:true},names)
 const html=registry?'<!-- project-registry '+registry+' -->\n'+snapshot(result):snapshot(result)
 for(const [name,body] of [['report.html',html],['report.json',JSON.stringify(result,null,2)+'\n'],
  ['activity-ledger.json',JSON.stringify(activity)+'\n']]){
   const file=join(base,name),tmp=file+'.'+process.pid
   writeFileSync(tmp,body,{mode:0o600,flag:'wx'})
   renameSync(tmp,file)
 }
 console.log(JSON.stringify({totals:result.totals,quotas:result.quotas.map(x=>[x.groupId,x.windowId,x.hosts.length]),tasks:result.tasks.length,orphanUnits:result.orphanUnits}))
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)generate()

