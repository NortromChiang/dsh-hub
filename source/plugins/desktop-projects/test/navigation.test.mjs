import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const code=['common','view'].map(file=>readFileSync(new URL('../ui/'+file+'.js',import.meta.url),'utf8')).join('\n')
const id='session-00000000-0000-4000-8000-000000000000'
const blank={blank:true,updatedAt:1,sessionId:id}
const active={sessionId:id.replace(/0$/,'1'),updatedAt:2}
const project=(n,changes={})=>({host:'test'+n,profile:'test'+n,workspaceId:'w'+n,
  projectId:'p'+n,primary:true,status:'ready',generation:'one',sessions:[active,blank],...changes})
const panel={activePanelId:'local-project-tree'}
const ctx={layout:{panelInfo:{getSnapshot:()=>panel}}}
function fixture(){
  return runInNewContext(code+'\n;({lineKey,frames,catalog,selection,prepareDocument,remoteWarmup,alreadyOpen,confirmedViews,frameId})',
    {crypto,require:()=>({}),AbortController,clearTimeout})
}

test('preparing documents never selects a session or displaces a mounted draft',()=>{
  const u=fixture(),projects=[1,2,3,4,5,6].map(n=>project(n))
  const draft={p:projects[0],nav:'draft',s:{}}
  u.selection.set(draft)
  u.frames.set([draft])
  u.catalog.set(projects)
  for(const p of projects)assert.ok(u.prepareDocument(p))
  assert.deepEqual(Array.from(u.frames.get(),f=>f.p),projects)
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

test('all six primaries start once as they become ready, including Hosts without blanks',()=>{
  const u=fixture(),w=u.remoteWarmup()
  const projects=[1,2,3,4,5,6].map(n=>project(n,{sessions:n===4?[]:[active]}))
  const first=projects.map((p,i)=>i<2?p:{...p,status:'connecting'})
  const ignored=[project(7,{primary:false}),project(8,{host:'local'}),project(9,{status:'offline'})]
  const update=rows=>{u.catalog.set(rows);w.initial(rows)}
  update([...first,...ignored])
  const before=u.frames.get()
  assert.equal(before.length,2)
  update([...projects,...ignored])
  const all=u.frames.get()
  assert.deepEqual(Array.from(all,f=>f.p),projects)
  assert.equal(all[0],before[0])
  const extra=project(10)
  update([...projects,extra])
  assert.equal(u.frames.get(),all)
  assert.equal(u.selection.get(),null)
  assert.ok(all.every(f=>f.standby&&!f.s))
  // A skipped older Host does not retry on every roster poll.
  u.frames.set(all.slice(1))
  update(projects)
  assert.equal(u.frames.get().length,5)
  const connected={...projects[0],generation:'second'}
  update([connected,...projects.slice(1)])
  assert.equal(u.frames.get().at(-1).p,connected)
  w.close()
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

function host(overrides={}){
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
  const ui=runInNewContext(code+'\n;if(globalThis.testRenew){post=testRenew;hiddenTicket=testLease};({HostView,selection,catalog,alreadyOpen})',{
    crypto,URL,performance,AbortController,AbortSignal,window:{dshDesktop:{browser:bridge}},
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
    ...overrides,require:()=>({useLayoutEffect:hook(layouts),useEffect:hook(effects)})})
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
  const dispatch=(type,where,props)=>{url=where;web.dispatchEvent(Object.assign(new Event(type),props))}
  const close=()=>{for(const ref of memo)ref.clean?.();assert.equal(timers.size,0)}
  return {ui,frames,urls,render,dispatch,close,acquire,updates,p,timers}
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

const primer='http://127.0.0.1:12346/open/'+crypto.randomUUID()
async function primeFixture(){
  const f=host()
  f.render()
  await attach(f)
  f.frames[0].resolve({origin,channel,src,prime:primer})
  await settle()
  assert.deepEqual(f.urls,[primer])
  f.dispatch('dom-ready',primer)
  return f
}
for(const event of ['ready','failed','timeout','network']){
  test('static primer '+event+' cannot consume or duplicate the latest foreground navigation',async()=>{
    const f=await primeFixture()
    f.render(blank)
    f.dispatch('did-navigate-in-page',primer+'#unknown')
    f.render(active)
    assert.deepEqual(f.urls,[primer])
    assert.equal(f.frames.length,1)
    assert.equal(f.updates.length,0)
    if(event==='network')f.dispatch('did-fail-load',primer,{isMainFrame:true,errorCode:-2})
    else if(event==='timeout')[...f.timers].at(-1)()
    else f.dispatch('did-navigate-in-page',primer+'#'+event)
    await settle()
    f.dispatch('dom-ready',primer+'#ready')
    f.dispatch('did-navigate-in-page',primer+'#ready')
    f.dispatch('dom-ready',origin+'/#dsh-standby/'+channel)
    assert.deepEqual(f.urls,[primer,src])
    f.dispatch('did-navigate-in-page',origin+'/#dsh-parked/'+channel)
    assert.equal(f.urls.length,3)
    assert.ok(decodeURIComponent(f.urls[2]).includes(active.sessionId))
    assert.equal(f.updates.length,0)
    f.dispatch('did-navigate-in-page',origin+'/#dsh-open/'+channel+'/'+active.sessionId)
    assert.equal(f.updates.length,1)
    f.close()
  })
}
test('disposing or changing generation during static preload cannot redeem a launch',async()=>{
  for(const disposed of [true,false]){
    const f=await primeFixture()
    if(disposed)f.close()
    else f.ui.catalog.set([{...f.p,generation:'replacement'}])
    f.dispatch('did-navigate-in-page',primer+'#ready')
    await settle()
    assert.deepEqual(f.urls,[primer])
    assert.equal(f.updates.length,0)
    if(!disposed)f.close()
  }
})

test('rapid cold navigation joins the original login and visits only the last mounted target',async()=>{
  const f=host()
  f.render()
  await attach(f)
  f.render(blank)
  f.frames[0].resolve({origin,channel,src})
  await settle()
  f.render(active)
  assert.deepEqual(f.urls,[src])
  f.dispatch('dom-ready',origin+'/#dsh-standby/'+channel)
  await settle()
  assert.equal(f.urls.length,1)
  f.dispatch('did-navigate-in-page',origin+'/#dsh-parked/'+channel)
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
  f.dispatch('dom-ready',origin+'/#dsh-parked/'+channel)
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
  assert.equal(requests[0].syncLists,true)
  assert.equal(profile.tickets.size,0)
  await assert.rejects(()=>profile.dispatch({...args,standby:true,reuse:true}))
  await assert.rejects(()=>profile.dispatch(args))
  assert.equal(profile.tickets.size,0)
})

test('a click before the blank WebView attaches still joins the guarded handoff',async()=>{
  const f=host()
  f.render()
  f.render(active)
  await attach(f)
  assert.equal(f.frames[0].data.standby,true)
  f.frames[0].resolve({origin,channel,src})
  await settle()
  f.dispatch('dom-ready',origin+'/#dsh-standby/'+channel)
  assert.deepEqual(f.urls,[src])
  f.dispatch('did-navigate-in-page',origin+'/#dsh-parked/'+channel)
  assert.ok(decodeURIComponent(f.urls[1]).includes(active.sessionId))
  assert.equal(f.updates.length,0)
  f.close()
})

test('a stale or untrusted readiness signal never forwards the pending session',async()=>{
  for(const url of [origin+'/',origin+'/#dsh-parked/'+crypto.randomUUID(),
    origin+'/other#dsh-parked/'+channel,'http://127.0.0.1:45678/#dsh-parked/'+channel]){
    const f=host()
    f.render()
    await attach(f)
    f.frames[0].resolve({origin,channel,src})
    await settle()
    f.render(active)
    f.dispatch('dom-ready',url)
    f.dispatch('did-navigate-in-page',origin+'/#dsh-parked/'+channel)
    assert.deepEqual(f.urls,[src])
    assert.equal(f.updates.length,0)
    f.close()
  }
})

const loopback='127.0.0.1'
async function operatorHost(t,serve){
  const {createServer}=await import('node:http')
  const {once}=await import('node:events')
  const server=createServer(serve)
  server.listen(0,loopback)
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const host=loopback+':'+server.address().port
  const {createHash}=await import('node:crypto')
  const name='dsh-auth-'+createHash('sha256').update(host).digest('base64url')
  return {origin:'http://'+host,cookie:name+'=sample; Max-Age=60; Path=/; Expires=Mon, 28 Dec 2026 01:01:01 GMT; HttpOnly; SameSite=Strict'}
}

test('a cold standby ticket opens one answering operator in the private WebView',async t=>{
  const {RemoteProfile}=await import('../src/tree.mjs')
  const requests=[]
  const {origin,cookie}=await operatorHost(t,(req,res)=>{
    requests.push([req.url,req.headers.origin,req.headers.cookie])
    res.writeHead(302,{Location:'./api/remote.mux','Set-Cookie':cookie}).end()
  })
  const p=project(1),profile=new RemoteProfile({},{host:p.host,profile:p.profile})
  profile.state='ready'
  profile.active={generation:p.generation,origin}
  profile.entries=[p]
  const args={action:'frame',generation:p.generation,workspaceId:p.workspaceId,projectId:p.projectId,standby:true}
  profile.call=async()=>({launch:'token=fixture'})
  assert.deepEqual(await profile.dispatch(args),{skipped:true})
  assert.equal(profile.tickets.size,0)
  profile.call=async()=>({launch:'token=fixture',standby:'lists-v1'})
  await assert.rejects(()=>profile.dispatch({...args,workspaceId:undefined}))
  p.primary=false
  await assert.rejects(()=>profile.dispatch(args))
  p.primary=true
  const ticket=await profile.dispatch(args)
  try{
    assert.deepEqual(Object.keys(ticket).sort(),['channel','origin','src'])
    assert.equal(JSON.stringify(ticket).includes('token='),false)
    assert.ok(!ticket.src.includes('#'))
    const {get}=await import('node:http')
    const request=mode=>new Promise((resolve,reject)=>{
      get(ticket.src,{headers:{'Sec-Fetch-Mode':mode}},r=>{r.resume();resolve(r)}).on('error',reject)
    })
    assert.equal((await request('cors')).statusCode,404)
    assert.equal(requests.length,0)
    const response=await request('navigate')
    assert.equal(response.statusCode,303)
    assert.equal(response.headers.location,origin+'/#dsh-standby/'+ticket.channel)
    assert.equal(response.headers['cache-control'],'no-store')
    assert.deepEqual(response.headers['set-cookie'],[cookie])
    assert.deepEqual(requests,[['/connect?token=fixture&interactions=answer',origin,undefined]])
    assert.equal(profile.tickets.size,0)
  }finally{for(const close of profile.tickets)close()}
})

test('only the exact Host response can establish a temporary operator',async t=>{
  const {handoff}=await import('../src/tree.mjs')
  let mode,valid=true,count=0
  const {origin,cookie}=await operatorHost(t,(req,res)=>{
    count++
    if(mode==='changed')valid=false
    res.writeHead(mode==='denied'?401:302,{
      Location:mode==='foreign'?'https://example.invalid/':'./api/remote.mux',
      'Set-Cookie':mode==='attribute'?cookie.replace('; HttpOnly',''):mode==='duplicate'?[cookie,cookie]:
        mode==='scope'?cookie.replace(/^dsh-auth-[^=]+/,'dsh-auth-'+'a'.repeat(43)):cookie
    }).end()
  })
  const {get}=await import('node:http')
  for(mode of ['denied','foreign','attribute','scope','duplicate','changed']){
    const tickets=new Set()
    const ticket=await handoff(origin,'token=fixture',()=>valid,tickets,5000,channel)
    const response=await new Promise((resolve,reject)=>{
      get(ticket,r=>{r.resume();resolve(r)}).on('error',reject)
    })
    assert.equal(response.statusCode,503)
    assert.equal(response.headers['set-cookie'],undefined)
    assert.equal(response.headers.location,undefined)
    assert.equal(tickets.size,0)
  }
  assert.equal(count,6)
})

test('a renewal is bound to one lost socket, never navigates or opens a second DSH page',async t=>{
  const {RemoteProfile}=await import('../src/tree.mjs')
  const {get}=await import('node:http')
  const {origin,cookie}=await operatorHost(t,(_req,res)=>{
    res.writeHead(302,{Location:'./api/remote.mux','Set-Cookie':cookie}).end()
  })
  const p=project(1),profile=new RemoteProfile({},{host:p.host,profile:p.profile})
  const endpoint={origin,owns:id=>id===channel}
  profile.active={generation:p.generation,origin,endpoint}
  profile.state='ready'
  profile.entries=[p]
  const calls=[]
  profile.call=async(_conn,data)=>{
    calls.push(data)
    return {launch:'token=fixture',standby:'lists-v1'}
  }
  const args={action:'frame',generation:p.generation,workspaceId:p.workspaceId,projectId:p.projectId,standby:true,renew:channel}
  const skipped=async args=>assert.deepEqual(await profile.dispatch(args),{skipped:true})
  const visit=url=>new Promise((resolve,reject)=>get(url,res=>{res.resume();resolve(res)}).on('error',reject))
  try{
    await skipped(args)
    endpoint.lost=crypto.randomUUID()
    assert.equal(profile.snapshot()[0].operatorLoss,endpoint.lost)
    await skipped({...args,renew:crypto.randomUUID()})
    await skipped({...args,standby:false})
    await assert.rejects(()=>profile.dispatch({...args,generation:'old'}))
    assert.equal(calls.length,0)
    const [ticket,concurrent]=await Promise.all([profile.dispatch(args),profile.dispatch(args)])
    assert.deepEqual(concurrent,{skipped:true})
    assert.deepEqual(Object.keys(ticket),['src'])
    assert.ok(!JSON.stringify(ticket).includes('token='))
    const reply=await visit(ticket.src)
    assert.equal(reply.statusCode,200)
    assert.equal(reply.headers.location,undefined)
    assert.equal(reply.headers['cache-control'],'no-store')
    assert.deepEqual(reply.headers['set-cookie'],[cookie])
    await skipped(args)
    assert.equal(calls.length,1)
    assert.notEqual(calls[0].channel,channel)
    assert.equal(calls[0].standby,true)
    endpoint.lost=crypto.randomUUID()
    const stale=await profile.dispatch(args)
    endpoint.lost=undefined
    assert.equal((await visit(stale.src)).statusCode,404)
    assert.equal(profile.snapshot()[0].operatorLoss,undefined)
  }finally{for(const dispose of profile.tickets)dispose()}
})

async function recoveryFixture(){
  const renewals=[],leases=[]
  const gate=Promise.withResolvers()
  const f=host({
    testRenew:async(path,request)=>{renewals.push([path,request]);return {src:primer}},
    testLease:(_p,ticket,signal,partition)=>{leases.push({ticket,signal,partition});return gate.promise}
  })
  f.render()
  await attach(f)
  f.frames[0].resolve({origin,channel,src})
  await settle()
  f.dispatch('dom-ready',origin+'/#dsh-parked/'+channel)
  return {f,gate,leases,renewals}
}

test('background renewal keeps the original partition and only the latest pending click',async()=>{
  const {f,gate,leases,renewals}=await recoveryFixture()
  const loss={...f.p,operatorLoss:'lost-1'}
  f.ui.catalog.set([loss])
  f.ui.catalog.set([loss])
  f.render(blank)
  f.render(active)
  await settle()
  assert.equal(renewals.length,1)
  assert.equal(renewals[0][1].renew,channel)
  assert.equal(leases.length,1)
  assert.equal(leases[0].partition,'test')
  assert.equal(leases[0].ticket,primer)
  assert.deepEqual(f.urls,[src])
  gate.resolve(true)
  await settle()
  assert.equal(f.urls.length,2)
  assert.ok(decodeURIComponent(f.urls[1]).includes(active.sessionId))
  f.ui.catalog.set([loss])
  assert.equal(renewals.length,1)
  assert.equal(f.updates.length,0)
  f.close()
  assert.ok(leases[0].signal.aborted)
})

test('a loss before the next poll can re-pair an existing session, never create, import or replay a visit',async()=>{
  for(const target of [active,{}, {entryKey:'private'},blank]){
    const {f,gate,renewals}=await recoveryFixture()
    f.render(target)
    if(target===blank)f.dispatch('did-navigate-in-page',origin+'/#dsh-open/'+channel+'/'+blank.sessionId)
    for(let i=0;i<2;i++)f.dispatch('did-navigate-in-page',origin+'/#dsh-failed/'+channel)
    gate.resolve(true)
    await settle()
    assert.equal(renewals.length,target===active?1:0)
    assert.equal(f.frames.length,target===active?2:1)
    if(target===active){
      assert.equal(f.frames[1].data.reuse,true)
      assert.equal(f.frames[1].data.standby,undefined)
      f.frames[1].resolve({origin,channel:crypto.randomUUID(),src:''})
      await settle()
      assert.ok(decodeURIComponent(f.urls.at(-1)).includes(active.sessionId))
    }
    f.close()
  }
})

test('sibling projects retain distinct sidebar keys but share one standby document per Host',()=>{
  const text=['menu','common','view','sidebar'].map(file=>readFileSync(new URL('../ui/'+file+'.js',import.meta.url),'utf8')).join('\n')
  const u=runInNewContext(text+'\n;({branchKey,caption,frames,catalog,remoteWarmup})',
    {crypto,require:()=>({}),AbortController,clearTimeout})
  const local=[1,2].map(i=>project(i,{host:'local',path:'/mount/'+i+'/repo',profile:'desktop'}))
  assert.equal(u.caption(local[0]),u.caption(local[1]))
  assert.notEqual(u.branchKey(local[0]),u.branchKey(local[1]))
  const remote=[1,2].map(i=>project(i,{host:'box',profile:'r1',multiple:true}))
  assert.notEqual(u.caption(remote[0]),u.caption(remote[1]))
  assert.notEqual(u.branchKey(remote[0]),u.branchKey(remote[1]))
  const warmer=u.remoteWarmup()
  u.catalog.set(remote)
  warmer.initial(remote)
  assert.equal(u.frames.get().length,1)
  warmer.close()
})

test('project links distinguish stable hosts and survive slot changes',()=>{
  const {lineKey}=fixture()
  const row=project(1,{registryHostId:'compute'})
  assert.equal(lineKey(row,active),lineKey({...row,host:'rename',profile:'r12'},active))
  assert.notEqual(lineKey(row,active),lineKey({...row,registryHostId:'another'},active))
  assert.notEqual(lineKey(row,active),lineKey(project(1),active))
})
