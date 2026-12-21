import assert from 'node:assert/strict'
import {appendFile, mkdir, mkdtemp, readdir, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import test from 'node:test'
const root=resolve(process.env.DSH_GUARD_SOURCE,process.env.DSH_GUARD_ROLE==='linux'?'history-web':'history-mac','src')
const {createSearchProbe}=await import(join(root,'agy-recovery.mjs'))
const log=name=>'I1219 12:11:11.111 123 server_oauth.go:7] applyAuthResult: email='+name+'@test.invalid, authMethod=consumer\n'
async function fixture(t,idleMs) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'query-scope-')))
  const dir=join(home,'.gemini','antigravity-cli')
  await mkdir(dir,{recursive:true})
  const token=join(dir,'antigravity-oauth-token')
  const m={start:0,end:0,reads:0,account:'A',token,home}
  const probe=createSearchProbe({hostId:'h',home,directory:async()=>home,idleMs,connect:async file=>{
    m.start++
    await writeFile(file,log(m.account))
    return {list:async()=>{m.reads++;await m.change?.(file)},close:async()=>{m.end++}}
  }})
  t.after(async()=>{await probe.close();await rm(home,{recursive:true,force:true})})
  return Object.assign(m,probe)
}
test('each search revalidates via ACP and a credential or store change forces a new login', async t=>{
  const p=await fixture(t)
  await writeFile(p.token,'fixture')
  const [a,b]=await Promise.all([p.inspect('db'),p.inspect('db')])
  assert(a&&a===b)
  assert.deepEqual([p.start,p.reads,p.end],[1,2,0])
  p.account='B'
  await appendFile(p.token,'+')
  const c=await p.inspect('db')
  assert.notEqual(c,a)
  assert.notEqual(await p.inspect('db2'),c)
  assert.deepEqual([p.start,p.reads,p.end],[3,4,2])
  await p.close()
  assert.equal(p.end,3)
  assert.deepEqual(await readdir(p.home),['.gemini'])
  await assert.rejects(p.inspect('db'))
})
test('credential race, ambiguous login and transport errors never reuse a previous identity',async t=>{
  const p=await fixture(t)
  await writeFile(p.token,'fixture')
  await p.inspect('db')
  for(const action of [()=>appendFile(p.token,'+'),file=>appendFile(file,log('B')),()=>{throw Error('disconnected')}]){
    p.change=action
    await assert.rejects(p.inspect('db'))
    assert.equal(p.start,p.end)
  }
  assert.equal(p.reads,4)
})
test('without credential metadata use only fresh ACP, and idle connections are released',async t=>{
  const p=await fixture(t,20)
  await p.inspect('db');await p.inspect('db')
  assert.deepEqual([p.start,p.reads,p.end],[2,2,2])
  await writeFile(p.token,'fixture')
  await p.inspect('db')
  await delay(90)
  assert.equal(p.end,3)
})
