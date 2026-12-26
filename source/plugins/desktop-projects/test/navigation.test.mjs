import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const code=['common','view'].map(file=>readFileSync(new URL('../ui/'+file+'.js',import.meta.url),'utf8')).join('\n')
const id='session-00000000-0000-4000-8000-000000000000'
const blank={blank:true,updatedAt:1,sessionId:id}
const active={sessionId:id.replace(/0$/,'1'),updatedAt:2}
const project=(n,changes={})=>({host:'test'+n,profile:'test'+n,workspaceId:'w'+n,
  projectId:'p'+n,status:'ready',generation:'one',sessions:[active,blank],...changes})
const panel={activePanelId:'local-project-tree'}
const ctx={layout:{panelInfo:{getSnapshot:()=>panel}}}
function fixture(){
  return runInNewContext(code+'\n;({frames,catalog,selection,prepareDocument,alreadyOpen,confirmedViews,frameId})',
    {crypto,require:()=>({})})
}

test('preparing documents never selects a session or displaces a mounted draft',()=>{
  const u=fixture(),projects=[1,2,3,4].map(n=>project(n))
  const draft={p:projects[0],nav:'draft',s:{}}
  u.selection.set(draft)
  u.frames.set([draft])
  u.catalog.set(projects)
  for(const p of projects)assert.ok(u.prepareDocument(p))
  assert.deepEqual(Array.from(u.frames.get(),f=>f.p),[projects[0],projects[2],projects[3]])
  assert.equal(u.selection.get(),draft)
  assert.ok(u.frames.get().slice(1).every(f=>f.standby&&!f.s))
  const previous=u.frames.get()
  u.prepareDocument(projects[3])
  assert.equal(u.frames.get(),previous)
  const newer={...draft.p,generation:'two'}
  u.catalog.set([newer])
  assert.equal(u.prepareDocument(newer),false)
  assert.equal(u.frames.get(),previous)
})

test('skip preparations without a reusable blank on the latest ready workspace',()=>{
  const u=fixture(),p=project(1)
  for(const changes of [{sessions:[active]},{host:'local'},{status:'offline'},
    ...['archived','running','pending','reply','queued'].map(k=>({sessions:[{...blank,[k]:true}]}))]){
    const q={...p,...changes}
    u.catalog.set([q])
    assert.equal(u.prepareDocument(q),false)
  }
  u.catalog.set([p,{...p,workspaceId:'another',sessions:[{...active,updatedAt:3}]}])
  assert.equal(u.prepareDocument(p),false)
  assert.equal(u.frames.get().length,0)
})

test('only a confirmed session in the current document can skip navigation',()=>{
  const u=fixture(),p=project(1)
  u.selection.set({nav:'original',p,s:active})
  u.catalog.set([p])
  assert.equal(u.alreadyOpen(ctx,p,active),false)
  u.confirmedViews.set('original',sid=>sid===active.sessionId)
  assert.ok(u.alreadyOpen(ctx,p,active))
  for(const s of [blank,{},...['archived','selectedEvent','locator'].map(k=>({...active,[k]:'value'}))])
    assert.equal(u.alreadyOpen(ctx,p,s),false)
  for(const k of ['generation','profile','host','projectId','workspaceId'])
    assert.equal(u.alreadyOpen(ctx,{...p,[k]:'changed'},active),false)
  panel.activePanelId=null
  assert.equal(u.alreadyOpen(ctx,p,active),false)
  panel.activePanelId='local-project-tree'
  u.catalog.set([{...p,status:'offline'}])
  assert.equal(u.alreadyOpen(ctx,p,active),false)
})

function host(){
  let intent,url='about:blank',i=0
  const p=project(1),memo=[],layouts=[],effects=[],updates=[],timers=new Set()
  const acquire=Promise.withResolvers(),frames=[],urls=[]
  const web=Object.assign(new EventTarget(),{
    setAttribute(){},getURL:()=>url,remove(){},loadURL(next){urls.push(next);return Promise.resolve()}
  })
  const region={querySelector:()=>({append(){}}),style:{}}
  const hook=jobs=>(fn,deps)=>{
    const j=i++,old=memo[j]
    if(!old||deps.some((v,k)=>old.deps[k]!==v))jobs.push(()=>{
      old?.clean?.()
      memo[j]={deps,clean:fn()}
    })
  }
  const bridge={acquire:()=>acquire.promise,release:async()=>{}}
  const ui=runInNewContext(code+'\n;({HostView,selection,catalog,alreadyOpen})',{
    crypto,URL,performance,window:{dshDesktop:{browser:bridge}},
    document:{createElement:()=>web,body:{style:{getPropertyValue:()=>''}}},
    MutationObserver:class{observe(){}disconnect(){}},
    h:()=>null,button:()=>null,confirmVisit:()=>updates.push('visit'),
    call(data){const d=Promise.withResolvers();frames.push({data,...d});return d.promise},
    setTimeout(fn){timers.add(fn);return fn},clearTimeout(fn){timers.delete(fn)},
    useState(initial){
      const j=i++,ref=memo[j]??={value:initial}
      return [ref.value,v=>{ref.value=typeof v==='function'?v(ref.value):v}]
    },
    useRef(){const j=i++;return memo[j]??={current:j===0?region:null}},
    require:()=>({useLayoutEffect:hook(layouts),useEffect:hook(effects)})})
  ui.catalog.set([p])
  const render=(s,changes={})=>{
    i=0
    const q={...p,...changes}
    if(changes.workspaceId)ui.catalog.set([p,q])
    intent={nav:crypto.randomUUID(),p:q,...(s?{s}:{standby:true})}
    if(s)ui.selection.set(intent)
    ui.HostView({ctx,intent,active:false})
    for(const job of [...layouts.splice(0),...effects.splice(0)])job()
  }
  const dispatch=(type,where)=>{url=where;web.dispatchEvent(new Event(type))}
  const close=()=>{for(const ref of memo)ref.clean?.();assert.equal(timers.size,0)}
  return {ui,frames,urls,render,dispatch,close,acquire,updates,p}
}
const settle=()=>new Promise(r=>setImmediate(r))
const origin='http://127.0.0.1:12345',channel=crypto.randomUUID(),src=origin+'/open/'+crypto.randomUUID()
async function attach(f){
  f.acquire.resolve({lease:'fixture',partition:'test'})
  await settle()
  f.dispatch('dom-ready','about:blank')
  assert.equal(f.frames.length,1)
  assert.equal(f.frames[0].data.reuse,false)
}

test('rapid cold navigation joins the original login and visits only the last mounted target',async()=>{
  const f=host()
  f.render()
  await attach(f)
  f.render(blank)
  f.frames[0].resolve({origin,channel,src})
  await settle()
  f.render(active)
  assert.deepEqual(f.urls,[src])
  f.dispatch('dom-ready',origin+'/')
  await settle()
  assert.equal(f.frames.length,1)
  assert.equal(f.urls.length,2)
  assert.ok(decodeURIComponent(f.urls[1]).includes(active.sessionId))
  assert.equal(f.updates.length,0)
  f.dispatch('did-navigate-in-page',origin+'/#dsh-open/'+channel+'/'+active.sessionId)
  assert.equal(f.updates.length,1)
  assert.equal(f.ui.alreadyOpen(ctx,f.p,active),true)
  f.dispatch('render-process-gone',origin+'/')
  assert.equal(f.ui.alreadyOpen(ctx,f.p,active),false)
  f.close()
})

test('a parked page cannot navigate or acknowledge on its own and a different workspace requires a new pairing',async()=>{
  const f=host()
  f.render()
  await attach(f)
  f.frames[0].resolve({origin,channel,src})
  await settle()
  f.dispatch('dom-ready',origin+'/')
  assert.deepEqual(f.urls,[src])
  assert.equal(f.updates.length,0)
  f.render(active,{workspaceId:'other'})
  assert.equal(f.frames[1].data.workspaceId,'other')
  assert.equal(f.frames[1].data.reuse,true)
  f.render(blank)
  f.frames[1].resolve({origin,channel:crypto.randomUUID(),src:''})
  await settle()
  assert.equal(f.urls.length,2)
  assert.ok(decodeURIComponent(f.urls[1]).includes(blank.sessionId))
  assert.equal(f.updates.length,0)
  f.close()
})

test('skipped standby never navigates and the last explicit click still opens normally',async()=>{
  const f=host()
  f.render()
  await attach(f)
  assert.equal(f.frames[0].data.standby,true)
  f.render(blank)
  f.render(active)
  f.frames[0].resolve({skipped:true})
  await settle()
  assert.equal(f.frames.length,2)
  assert.equal(f.frames[1].data.standby,undefined)
  assert.deepEqual(f.urls,[])
  f.frames[1].resolve({origin,channel,src})
  await settle()
  f.dispatch('dom-ready',origin+'/')
  await settle()
  assert.deepEqual(f.urls.slice(0,1),[src])
  assert.ok(decodeURIComponent(f.urls[1]).includes(active.sessionId))
  assert.equal(f.updates.length,0)
  f.close()
})

test('only a fresh unattended handoff may receive a skipped response',async()=>{
  const {RemoteProfile}=await import('../src/tree.mjs')
  const p=project(1)
  const profile=new RemoteProfile({},{host:p.host,profile:p.profile})
  profile.state='ready'
  profile.active={generation:p.generation,origin}
  profile.entries=[p]
  const requests=[]
  profile.call=async(_conn,data)=>{requests.push(data);return {skipped:true}}
  const args={action:'frame',generation:p.generation,workspaceId:p.workspaceId,projectId:p.projectId}
  assert.deepEqual(await profile.dispatch({...args,standby:true}),{skipped:true})
  assert.equal(requests[0].standby,true)
  assert.equal(profile.tickets.size,0)
  await assert.rejects(()=>profile.dispatch({...args,standby:true,reuse:true}))
  await assert.rejects(()=>profile.dispatch(args))
  assert.equal(profile.tickets.size,0)
})
