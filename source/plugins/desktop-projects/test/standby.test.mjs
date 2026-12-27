import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {standbyBootstrap} from '../src/guest.mjs'

const channel=crypto.randomUUID()
const origin='http://127.0.0.1:12345/'
const hash='#dsh-standby/'+channel
const client=['common','guest'].map(file=>readFileSync(new URL('../ui/'+file+'.js',import.meta.url),'utf8')).join('\n')
function bootstrap(url,carrier){
  const calls=[]
  const context={location:new URL(url),URL,DOMException,__DSH_TRANSPORT__:carrier,
    fetch:async(...args)=>{calls.push(args);return 'response'}}
  const original=context.fetch
  runInNewContext('('+standbyBootstrap+')()',context)
  assert.equal(context.fetch,original)
  return {transport:context.__DSH_TRANSPORT__,calls}
}
test('the boot hook ignores ordinary clients, unrelated URLs and existing transports',()=>{
  for(const url of [origin,origin+'#dsh-tree/'+channel,origin+'#dsh-standby/no',origin+hash+'/extra',
    origin+'?test=1'+hash,origin+'plugins/'+hash,'http://example.org/'+hash,'https://127.0.0.1/'+hash])
    assert.equal(bootstrap(url).transport,undefined)
  const worker={ownsHost:false}
  assert.equal(bootstrap(origin+hash,worker).transport,worker)
})

test('the idle Web document can read lists but never sends or defers session creation',async()=>{
  const {transport,calls}=bootstrap(origin+hash)
  assert.equal(transport.projectStandby.channel,channel)
  assert.equal(transport.ownsHost,undefined)
  assert.equal(transport.createWebSocket,undefined)
  const init={method:'POST',signal:new AbortController().signal}
  for(const url of ['api/session/create',origin+'api/session/create','/api/workspace/initializeDefault'])
    await assert.rejects(transport.fetch(url,init),{name:'AbortError'})
  assert.equal(await transport.fetch('api/session/list',init),'response')
  transport.projectStandby.release()
  assert.deepEqual(calls,[['api/session/list',init]])
  assert.equal(await transport.fetch('api/session/create',init),'response')
  assert.deepEqual(calls,[['api/session/list',init],['api/session/create',init]])
})

function fixture(){
  const calls=[],listeners=new Set(),location=new URL(origin+hash),controller=new AbortController()
  const store=()=>({phase:'loading',getSnapshot(){return this},subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)}})
  const workspaces=store(),sessions=store()
  const ctx={get:key=>({workspaces:{list:workspaces},sessions:{list:sessions},uiWorkspace:{}})[key],
    layout:{beginNavigation:()=>calls.push('cancel-restoration')}}
  const park=runInNewContext(client+'\n;parkGuest',{location,require:()=>({}),setTimeout,clearTimeout})
  const done=park(ctx,{channel,release:()=>assert.fail('no navigation')},controller.signal,tag=>calls.push(tag))
  const ready=store=>{store.phase='ready';for(const notify of listeners)notify()}
  return {calls,done,controller,listeners,location,workspaces,sessions,ready}
}
test('standby is ready only after both native lists, without selecting a session',async()=>{
  const f=fixture()
  f.ready(f.workspaces)
  await Promise.resolve()
  assert.deepEqual(f.calls,[])
  f.ready(f.sessions)
  await f.done
  assert.deepEqual(f.calls,['cancel-restoration','dsh-parked/'+channel])
  assert.equal(f.listeners.size,0)
})
test('a replaced target and an unmounted guest cannot publish a late ready signal',async()=>{
  for(const cancel of [f=>f.controller.abort(),f=>{f.location.hash='#dsh-tree/other'}]){
    const f=fixture()
    f.ready(f.sessions)
    cancel(f)
    f.ready(f.workspaces)
    await f.done
    assert.equal(f.listeners.size,0)
    assert.deepEqual(f.calls,[])
  }
})
