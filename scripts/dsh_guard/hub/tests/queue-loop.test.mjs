import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, globSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { zstdDecompressSync } from 'node:zlib'
import { test } from 'node:test'

const runtime = process.env.CODINGNS_STAGE0_RUNTIME_DIR
const source = process.env.DSH_GUARD_SOURCE
const temp = process.env.TMPDIR
assert.ok(runtime && source && temp)
const entry = join(runtime, 'dsh', 'lib/index.js')
const audit = join(import.meta.dirname,'../queue/queue-audit.mjs')
const {installQueueGuard} = await import(join(source, 'history-mac/src/queue-guard.mjs'))
const [{Context}, {AgentRegistry}, {SessionStore}, {PersistedSessionDataService}, {AgentLoop},
  {SessionProjectionRegistry}, persistence] = await Promise.all([
  'cordis', 'dsh-agent', 'dsh-session-store', 'dsh-session-data-persisted',
  'dsh-agent-loop', 'dsh-session-projection', 'dsh-session-persistence-jsonl',
].map(name => import(join(runtime, name, 'lib/index.js'))))

function fixture(t) {
  const root = mkdtempSync(join(temp, 'queue-040-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  return root
}

const message = (id, kind = 'user') => ({ id, role:'user', content:[{type:'text',text:'private-input-' + id}],
  source: kind === 'user' ? {kind,rpcId:randomUUID()} : {kind} })
const sid = () => 'session-' + randomUUID()
const keys = agent => [agent.inbox.nextTurn.map(m=>m.id), agent.inbox.nextStep.map(m=>m.id)]
const files = root => globSync(join(root,'*/*/session.v4.jsonl.zstd')).sort()
const raw = root => { const rows=files(root); assert.equal(rows.length,1); return readFileSync(rows[0]) }
const log = root => zstdDecompressSync(raw(root)).toString().trim().split('\n').map(row => JSON.parse(row))
const canceled = root => log(root).filter(e => e.type === 'agent/inbox/spliced' && e.data.outcome === 'canceled')
function inspect(root) {
  const result = spawnSync(process.execPath,[audit,root],{encoding:'utf8'})
  assert.equal(result.stderr,'')
  assert.doesNotMatch(result.stdout,/private-input|session-[0-9a-f]/)
  const report = JSON.parse(result.stdout)
  assert.equal(result.status,report.clear?0:1)
  return report
}

// Real Cordis lifetimes, AgentLoop, event store, projections and v4 zstd
// backend. No provider installed. A pending claim can stall before step/start.
async function host(root, {guarded=true, assemble, anchor=entry} = {}) {
  const ctx = new Context()
  await ctx.plugin(persistence,{root,compression:'zstd'}).await()
  await ctx.plugin(PersistedSessionDataService).await()
  new SessionStore(ctx)
  ctx.provide('llm', {})
  ctx.provide('tools',{getAll:()=>[]})
  ctx.provide('systemPrompt',{variable(){},assemble:assemble??(()=>{throw Error('unexpected wake')})})
  for (const service of [SessionProjectionRegistry, AgentRegistry, AgentLoop]) await ctx.plugin(service).await()
  let guard
  const attach = () => ctx.plugin({ name:'queue-guard-fixture', inject:['agentLoop','agents'],
    apply(plugin) { guard = installQueueGuard(plugin,anchor) } })
  const fiber = guarded ? attach() : null
  await fiber?.await()
  return { ctx, fiber, attach, status:()=>guard?.status(),
    create:(sessionId=sid(),extra={})=>ctx.agents.create({meta:{cwd:root},sessionId,...extra}),
    resume:resumeSessionId=>ctx.agents.resume({resumeSessionId}),
    close:()=>ctx.fiber.dispose() }
}

test('exact unpatched 0.4.0-rc.1 loses both queues on a normal root shutdown', async t=>{
  const root = fixture(t), instance = await host(root,{guarded:false})
  const {agent} = await instance.create()
  agent.inject(message('notice','schedule'))
  agent.inbox.append('next-turn',message('queued'))
  await instance.close()
  assert.deepEqual(canceled(root).map(e=>e.data.target),['next-step','next-turn'])
  assert.deepEqual(keys(agent),[[],[]])
})

test('30 independent 0.4.0-rc.1 shutdown/reopen cycles preserve exact order, IDs and bytes, without a wake', async t=>{
  const root = fixture(t), sessionId = sid()
  let stable
  for(let i=0;i<=30;i++){
    const instance = await host(root)
    assert.equal(instance.status().verified,true)
    const {agent} = i ? await instance.resume(sessionId) : await instance.create(sessionId)
    if(!i){
      agent.inject(message('notice','schedule'))
      agent.inbox.append('next-step',message('steer'))
      agent.inbox.append('next-turn',message('first'))
      agent.inbox.append('next-turn',message('second'))
    }
    assert.equal(instance.status().attached,1)
    assert.deepEqual(keys(agent),[['first','second'],['notice','steer']])
    assert.equal(agent.status,'idle')
    await instance.ctx.parallel('session/flush',agent.session)
    const before=raw(root)
    if(i===1){
      // The first true resume of an unsealed log adds the one 0.4.0-rc.1 seed
      // marker. Check the full byte prefix and exact delta before shutdown.
      assert.deepEqual(before.subarray(0,stable.length),stable)
      const seal=JSON.parse(zstdDecompressSync(before.subarray(stable.length)).toString())
      assert.equal(seal.type,'session/end-seed')
      assert.equal(seal.seq,4)
      assert.deepEqual(seal.data,{})
    } else if(i>1) assert.deepEqual(before,stable)
    await instance.close()
    assert.equal(instance.status().preserved,1)
    assert.equal(canceled(root).length,0)
    assert.equal(log(root).filter(e=>e.type==='turn/start').length,0)
    assert.deepEqual(raw(root),before)
    stable=before
  }
  const report=inspect(root)
  assert.deepEqual([report.queued,report.scheduledContext,report.claimed,report.unknown],[4,1,0,0])
})

test('user stop, replacement, explicit removal, clear and archive preserve upstream semantics', async t=>{
  const root=fixture(t), instance=await host(root)
  const {agent}=await instance.create()
  agent.inject(message('a'))
  agent.cancel({kind:'user'},{keepInbox:true})
  assert.deepEqual(keys(agent),[[],['a']])
  agent.inbox.replace('a',message('b'))
  agent.inbox.remove('b')
  agent.inject(message('c'))
  agent.inbox.clear()
  agent.inject(message('d'))
  agent.cancel({kind:'user'})
  agent.inject(message('e'))
  agent.cancel({kind:'disposed'},{keepInbox:false}) // no lifecycle abort
  assert.equal(instance.status().preserved,0)
  await instance.close()
  assert.equal(canceled(root).length,5)
  assert.equal(inspect(root).clear,true)
})

test('already attached agents, repeated catalog mount, then plugin-first teardown and owner disposal', async t=>{
  const root=fixture(t), instance=await host(root,{guarded:false})
  const {agent,dispose}=await instance.create()
  const first=instance.attach()
  await first.await()
  agent.inject(message('notice','schedule'))
  const cancel=agent.cancel
  await first.dispose()
  const second=instance.attach()
  await second.await()
  assert.equal(agent.cancel,cancel)
  assert.equal(instance.status().verified,true)
  await second.dispose()
  await dispose()
  await instance.close()
  assert.equal(canceled(root).length,0)
  assert.equal(inspect(root).queued,1)
})

test('a failed publication leaves its queued data parked through the original keepInbox path',async t=>{
  const root=fixture(t), instance=await host(root)
  instance.ctx.on('agent/created',({agent})=>{agent.inject(message('seed')); throw Error('publication failed')},{global:true})
  await assert.rejects(instance.create())
  await instance.close()
  assert.equal(instance.status().preserved,0)
  assert.equal(canceled(root).length,0)
  assert.equal(inspect(root).queued,1)
})

test('an unopened claim returns to the front once, later queued inputs survive and no step starts', {timeout:10000}, async t=>{
  const root=fixture(t), reached=Promise.withResolvers()
  const instance=await host(root,{assemble:({signal})=>new Promise((_,reject)=>{
    reached.resolve()
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  })})
  const sessionId=sid()
  const {agent,dispose}=await instance.create(sessionId,{agentOptions:{provider:'fixture',model:'never'}})
  agent.followup(message('claim'))
  await Promise.race([reached.promise, agent.whenIdle().then(()=>{throw Error('did not claim')})])
  agent.followup(message('late'))
  agent.steer(message('steer'))
  assert.deepEqual(keys(agent),[['late'],['steer']])
  await dispose()
  await instance.close()
  assert.equal(canceled(root).length,0)
  assert.equal(log(root).some(e=>e.type==='step/start'),false)
  const reopened=await host(root)
  const h=await reopened.resume(sessionId)
  assert.deepEqual(keys(h.agent),[['claim','late'],['steer']])
  await reopened.close()
  assert.equal(inspect(root).claimed,0)
})

test('a drifted host entry is reported unverified and never receives a wrapper',async t=>{
  const root=fixture(t), instance=await host(root,{anchor:join(root,'unknown-entry.js')})
  assert.equal(instance.status().verified,false)
  const {agent}=await instance.create()
  assert.equal(Object.hasOwn(agent,'cancel'),false)
  await instance.close()
})

test('ten sessions with fourteen old schedule contexts survive a mixed cold and live shutdown',async t=>{
  const root=fixture(t), sessions=Array.from({length:10},sid)
  const initial=await host(root)
  const expected=[]
  for(const [n,id] of sessions.entries()){
    const {agent}=await initial.create(id)
    const entries=Array.from({length:n<4?2:1},(_,i)=>message('schedule-'+n+'-'+i,'schedule'))
    for(const input of entries)agent.inject(input)
    expected.push(entries)
  }
  await initial.close()
  const baseline=inspect(root)
  assert.deepEqual([baseline.files,baseline.locations,baseline.queued,baseline.scheduledContext,baseline.canceled],
    [10,10,14,14,0])
  const mixed=await host(root)
  for(const i of [0,7]){
    const {agent}=await mixed.resume(sessions[i])
    assert.deepEqual(agent.inbox.nextStep,expected[i])
    await mixed.ctx.parallel('session/flush',agent.session)
  }
  const before=inspect(root)
  await mixed.close()
  assert.equal(mixed.status().preserved,2)
  const closed=inspect(root)
  assert.equal(closed.queueDigest,baseline.queueDigest)
  assert.equal(closed.filesDigest,before.filesDigest)
  assert.equal(closed.canceled,0)
  const reopened=await host(root)
  for(const [i,id] of sessions.entries()){
    const {agent}=await reopened.resume(id)
    assert.deepEqual(agent.inbox.nextStep,expected[i])
    assert.equal(agent.status,'idle')
  }
  await reopened.close()
  assert.equal(inspect(root).queueDigest,baseline.queueDigest)
})

test('already admitted user, steering, scheduled and Goal work at lifetime abort parks without waking',async t=>{
  const root=fixture(t), instance=await host(root)
  const id=sid(), {agent}=await instance.create(id)
  agent.inject(message('schedule-in-context','schedule'))
  agent.lifetimeSignal.addEventListener('abort',()=>{
    agent.followup(message('accepted'))
    agent.followup(message('goal-resume','goal'))
    agent.steer(message('steering'))
    agent.inject(message('newly-due','schedule'))
  },{once:true})
  await instance.close()
  assert.equal(canceled(root).length,0)
  assert.equal(log(root).some(row=>row.type==='turn/start'),false)
  const fresh=await host(root)
  const recovered=await fresh.resume(id)
  assert.deepEqual(keys(recovered.agent),[['accepted','goal-resume'],['schedule-in-context','steering','newly-due']])
  await fresh.close()
  assert.equal(inspect(root).queued,5)
})

test('restart from the exact committed crash prefix of a pre-step claim, without a transport or a provider',async t=>{
  const root=fixture(t), copy=fixture(t), reached=Promise.withResolvers()
  const instance=await host(root,{assemble:({signal})=>new Promise((_,reject)=>{
    reached.resolve()
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  })})
  const id=sid()
  const {agent}=await instance.create(id,{agentOptions:{provider:'fixture',model:'never'}})
  agent.followup(message('crash-claim'))
  await Promise.race([reached.promise,agent.whenIdle().then(()=>{throw Error('no open claim')})])
  await instance.ctx.parallel('session/flush',agent.session)
  const copyFile=join(copy,relative(root,files(root)[0]))
  mkdirSync(dirname(copyFile),{recursive:true})
  writeFileSync(copyFile,raw(root))
  await instance.close()
  const suspended=inspect(copy)
  assert.deepEqual([suspended.active,suspended.claimed,suspended.queued,suspended.clear],[1,1,0,false])
  for(let i=0;i<2;i++){
    const resumed=await host(copy)
    const h=await resumed.resume(id)
    assert.deepEqual(keys(h.agent),[['crash-claim'],[]])
    await resumed.close()
    assert.equal(log(copy).filter(e=>e.type==='turn/start').length,1)
    assert.equal(log(copy).filter(e=>e.type==='step/start').length,0)
    assert.equal(canceled(copy).length,0)
  }
})
