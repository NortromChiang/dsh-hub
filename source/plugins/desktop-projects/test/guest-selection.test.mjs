import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'

const code=['common','guest','view'].map(file=>readFileSync(new URL('../ui/'+file+'.js',import.meta.url),'utf8')).join('\n')
const id=n=>'session-00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const first=id(1),second=id(2),other=id(3)
const channel='00000000-0000-4000-8000-000000000001'
const origin='http://127.0.0.1:12345'
const frame={host:'fixture',profile:'test',projectId:'project',workspaceId:'a',status:'ready',generation:4}
function fixture(){
  const window=new EventTarget(),document=new EventTarget()
  const rows=new Set(),timers=new Set()
  const target={p:frame,nav:'original',s:{sessionId:first,title:'主控',locator:'private',selectedEvent:'prior'}}
  let visible=first
  const sessions={phase:'ready',byId:{}}
  const spaces={phase:'ready',items:[{workspaceId:'a',sessionIds:[first,second]},{workspaceId:'b',sessionIds:[other]}]}
  const active=(...ids)=>{
    sessions.byId=Object.fromEntries(ids.map(id=>[id,{id,retainedBy:{mainView:1}}]))
    for(const f of rows)f()
  }
  active(first)
  const store=data=>({list:{getSnapshot:()=>data,subscribe:f=>{rows.add(f);return ()=>rows.delete(f)}}})
  const panel={activePanelId:'local-project-tree'}
  const ctx={get:key=>({workspaces:store(spaces),sessions:store(sessions)})[key],
    layout:{panelInfo:{getSnapshot:()=>panel}}}
  document.querySelectorAll=()=>[{dataset:{conversationSession:visible},getClientRects:()=>[{}]}]
  const ui=runInNewContext(code+'\n;({followMain,observeVisit,catalog,selection,frames})',{
    document,window,require:()=>({}),URL,confirmVisit:()=>assert.fail('no implicit acknowledgment'),
    setTimeout:fn=>{timers.add(fn);return fn},clearTimeout:f=>timers.delete(f)})
  const request={target,origin,channel,visited:first}
  const tree=(sessions,generation=4)=>ui.catalog.set([{...frame,sessions,generation}])
  const visit=(n,to,update={})=>{
    const url=new URL(origin+'/#dsh-visit/'+channel+'/'+n+'/'+to)
    ui.observeVisit(ctx,request,{hash:url.hash,origin,pathname:'/',search:'',...update})
  }
  const show=to=>{visible=to;for(const f of [...timers])f()}
  ui.selection.set(target)
  ui.frames.set([target])
  return {ui,panel,request,tree,visit,active,show,ctx,document,window,spaces,timers,rows}
}

test('a paired renderer reports only the mounted, unambiguous main session and stops on detach',()=>{
  const f=fixture()
  const reports=[]
  let valid=true
  const off=f.ui.followMain(f.ctx,frame,first,()=>valid,(...v)=>reports.push(v))
  f.active(second)
  assert.equal(f.timers.size,1)
  f.show(second)
  f.active(second)
  assert.deepEqual(reports,[[second,1]])
  f.active(other)
  f.show(other)
  f.active(first,second)
  f.show(first)
  f.spaces.archivedSessionIds=[first]
  f.active(first)
  f.spaces.archivedSessionIds=[]
  f.spaces.items[1].sessionIds.push(first)
  f.active(first)
  f.spaces.items[1].sessionIds.pop()
  f.document.hidden=true
  f.active(first)
  f.document.hidden=false
  valid=false
  f.window.dispatchEvent(new Event('focus'))
  assert.equal(reports.length,1)
  valid=true
  f.document.dispatchEvent(new Event('visibilitychange'))
  assert.deepEqual(reports,[[second,1],[first,2]])
  f.active(second)
  off()
  f.show(second)
  f.window.dispatchEvent(new Event('focus'))
  assert.equal(reports.length,2)
  assert.equal(f.timers.size+f.rows.size,0)
})

test('desktop selection waits for membership and handles a return to the original session without remount',()=>{
  const f=fixture(),current=()=>f.ui.selection.get().s
  const sessions=[{sessionId:first,title:'主控'},{sessionId:second,title:'评议'}]
  f.tree(sessions.slice(0,1))
  f.visit(1,second)
  assert.equal(current().sessionId,first)
  f.tree(sessions,5)
  f.tree([sessions[0],{...sessions[1],archived:true}])
  assert.equal(current().sessionId,first)
  f.tree(sessions)
  assert.equal(current().title,'评议')
  assert.equal(current().selectedEvent,undefined)
  assert.equal(current().locator,undefined)
  f.visit(2,first)
  assert.equal(current().title,'主控')
  f.visit(1,second)
  assert.equal(current().title,'主控')
  assert.equal(f.ui.frames.get()[0],f.request.target)
  assert.equal(f.ui.selection.get().nav,'original')
})

test('a wrong origin, connection, prior intent, hidden panel or unconfirmed channel cannot retarget the tree',()=>{
  const f=fixture()
  f.tree([{sessionId:second,title:'评议'}])
  for(const invalid of [{origin:'https://example.org'},{pathname:'/wrong'},{search:'?wrong'},
    {hash:'#dsh-visit/'+channel.replace(/1$/,'2')+'/1/'+second}])f.visit(1,second,invalid)
  f.visit(1,'not-an-id')
  f.visit(0,second)
  f.request.visited=undefined
  f.visit(1,second)
  f.request.visited=first
  f.panel.activePanelId=null
  f.visit(1,second)
  f.panel.activePanelId='local-project-tree'
  f.tree([{sessionId:second}],5)
  f.visit(1,second)
  f.ui.selection.set({...f.request.target,nav:'newer'})
  f.tree([{sessionId:second}])
  f.visit(1,second)
  assert.equal(f.request.sequence,undefined)
  assert.equal(f.ui.selection.get().s.sessionId,first)
})

test('mount confirmation reacts to controller or DOM changes and cancels stale waits without a polling delay',async()=>{
  const timers=new Set(),callbacks=new Set()
  const ui=runInNewContext(code+'\n;({waitForGuest})',{
    require:()=>({}),setTimeout:fn=>{timers.add(fn);return fn},clearTimeout:f=>timers.delete(f)})
  const controller=new AbortController()
  const listen=fn=>{callbacks.add(fn);return ()=>callbacks.delete(fn)}
  let mounted=false
  const pending=ui.waitForGuest(()=>mounted,listen,controller.signal,5000)
  assert.equal(timers.size,1)
  for(const cb of callbacks)cb()
  assert.equal(callbacks.size,1)
  mounted=true
  for(const cb of callbacks)cb()
  await pending
  assert.equal(timers.size+callbacks.size,0)
  await ui.waitForGuest(()=>true,()=>assert.fail('already mounted'),controller.signal,5000)
  const stale=ui.waitForGuest(()=>false,listen,controller.signal,5000)
  controller.abort()
  await assert.rejects(stale)
  assert.equal(timers.size+callbacks.size,0)
  const timeout=ui.waitForGuest(()=>false,listen,new AbortController().signal,5000)
  for(const cb of timers)cb()
  await assert.rejects(timeout)
  assert.equal(timers.size+callbacks.size,0)
})
