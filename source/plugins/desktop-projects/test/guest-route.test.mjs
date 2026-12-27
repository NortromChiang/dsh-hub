import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { guestRoute } from '../src/guest.mjs'

function fixture() {
  const channel = randomUUID()
  const scope = {projectId:'p',workspaceId:'w'}
  const state = {live:true, time:0, checks:0}
  const route = guestRoute({
    allowed: () => state.live, now: () => state.time,
    async resolveWorkspace(projectId,workspaceId) {
      state.checks++
      await state.gate
      return projectId===scope.projectId && workspaceId===scope.workspaceId ? scope : null
    },
  })
  const send = body => route(new Request('http://127.0.0.1/api/dsh-project-guest',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
  }))
  const pair = options => send({channel,...scope,origin:'dsh-app://app',...options})
  const take = () => send({channel,action:'take'})
  return {state,scope,channel,pair,take}
}

test('a concurrent registration reserves its slot before workspace resolution and has one consumer',async()=>{
  const {state,scope,pair,take} = fixture()
  const gate = Promise.withResolvers()
  state.gate = gate.promise
  const a = pair(), b = pair()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.checks,1)
  assert.equal((await take()).status,410)
  gate.resolve()
  assert.deepEqual((await Promise.all([a,b])).map(row=>row.status).sort(),[200,403])
  const [first,second] = await Promise.all([take(),take()])
  assert.deepEqual(await first.json(),scope)
  assert.equal(second.status,410)
  assert.equal((await take()).status,410)
})

test('registration cap includes pending lookups and failed registrations free their slots',async()=>{
  const {pair,state} = fixture()
  const pending = Array.from({length:65},()=>pair({channel:randomUUID()}))
  const responses = await Promise.all(pending)
  assert.equal(responses.filter(x=>x.ok).length,64)
  assert.equal(responses.filter(x=>x.status===403).length,1)
  assert.equal(state.checks,64)
  state.time+=60_000
  assert.equal((await pair({workspaceId:'missing'})).status,409)
  assert.equal((await pair()).status,200)
})

test('unknown actions, expired checks and revoked authority do not produce a navigation',async()=>{
  const {pair,take,state} = fixture()
  assert.equal((await pair({action:'other'})).status,403)
  assert.equal((await pair({workspaceId:42})).status,409)
  assert.equal(state.checks,0)
  assert.equal((await pair()).status,200)
  const gate = Promise.withResolvers()
  state.gate=gate.promise
  const stale=take()
  await new Promise(resolve=>setImmediate(resolve))
  state.time+=60_000
  gate.resolve()
  assert.equal((await stale).status,410)
  const held=Promise.withResolvers()
  state.gate=held.promise
  const first=pair()
  await new Promise(resolve=>setImmediate(resolve))
  state.live=false
  held.resolve()
  assert.equal((await first).status,403)
  state.live=true
  assert.equal((await take()).status,410)
  assert.equal((await pair()).status,200)
})

test('a late result cannot delete a replacement for the same expired id',async()=>{
  const {pair,take,state,channel,scope}=fixture()
  const delayed=Promise.withResolvers()
  state.gate=delayed.promise
  const old=pair()
  await new Promise(resolve=>setImmediate(resolve))
  state.time+=60_000
  state.gate=undefined
  assert.equal((await pair({channel:channel.toUpperCase()})).status,200)
  delayed.resolve()
  assert.equal((await old).status,410)
  assert.deepEqual(await (await take()).json(),scope)
})

test('standby capability still requires a live registered workspace and a single take',async()=>{
  const {pair,take,scope}=fixture()
  assert.equal((await pair({standby:'lists-v1',workspaceId:'wrong'})).status,409)
  assert.deepEqual(await (await pair({standby:'lists-v1'})).json(),{ok:true,standby:'lists-v1'})
  assert.deepEqual(await (await take()).json(),scope)
  assert.equal((await take()).status,410)
})
