import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inspectHost, openGuard } from '../guard/index.mjs'

const claim = {runId:'run1', workspaceId:'w1', sessionId:'child', role:'review',root:'/work'}
const action = {...claim, actionId:'a1', operation:'dispatch', text:'test', version:3, model:{id:'model', effort:'low'}}
function setup(t) {
  const directory = mkdtempSync(join(tmpdir(),'roles-'))
  const handles = []
  t.after(() => {
    for (const g of handles) g.close()
    rmSync(directory,{recursive:true,force:true})
  })
  const open = (hostId='host') => {
    const guard = openGuard({directory,hostId})
    handles.push(guard)
    return guard
  }
  const g = open()
  g.claim(claim)
  return {open,g,directory}
}

test('private traces are immutable through user, automatic and native history addresses', t => {
  const {g,open} = setup(t)
  g.claim(claim)
  g.bindAlias('child','native')
  const resumed = open()
  for (const sessionId of ['native','child']) {
    const request = {workspaceId:'w1',sessionId,operation:'read'}
    assert.ok(resumed.authorize(request).allowed)
    assert.equal(resumed.authorize({...request,workspaceId:'other'}).allowed,false)
    for (const operation of ['prompt','steer','edit','resume','cancel','answer','bind','goal','schedule','fork','dispatch','stopActivity']) {
      const {managed,allowed} = resumed.authorize({...request,operation,source:'workflow'})
      assert.ok(managed && !allowed)
    }
  }
  assert.equal(resumed.authorize({...claim,sessionId:'ordinary',operation:'read'}).managed,false)
  assert.throws(() => resumed.issue({...action,sessionId:'native'}),{code:'WRONG_TARGET'})
  assert.throws(() => resumed.claim({...claim,sessionId:'native'}),{code:'CLAIM_CONFLICT'})
  assert.throws(() => resumed.claim({...claim,role:'control'}),{code:'CLAIM_CONFLICT'})
  assert.throws(() => resumed.claim({...claim,sessionId:'new',workspaceId:'w2'}),{code:'WORKSPACE_MISMATCH'})
  resumed.claim({...claim,sessionId:'new'})
  assert.throws(() => resumed.bindAlias('new','native'),{code:'CLAIM_CONFLICT'})
  assert.throws(() => open('wrong-host'),{code:'HOST_MISMATCH'})
})

test('only the bound action can use the one-use private grant', t => {
  const {g,open} = setup(t)
  assert.throws(() => g.issue({...action,workspaceId:'w2'}), {code:'WRONG_TARGET'})
  assert.throws(() => g.issue({...action,role:'dev'}), {code:'WRONG_TARGET'})
  assert.throws(() => g.issue({...action,operation:'prompt'}), {code:'INVALID_OPERATION'})
  const permit = g.issue(action)
  const race = g.issue(action)
  assert.throws(() => g.consume(JSON.parse(JSON.stringify(permit)),action), {code:'INVALID_GRANT'})
  for (const patch of [{text:'other'},{version:4},{model:{id:'model',effort:'high'}}]) {
    assert.throws(() => g.consume(g.issue(action),{...action,...patch}), {code:'INVALID_GRANT'})
    assert.throws(() => g.issue({...action,...patch}), {code:'ACTION_CONFLICT'})
  }
  assert.ok(g.consume(permit,{...action,model:{effort:'low',id:'model'}}))
  assert.throws(() => g.consume(permit,action), {code:'INVALID_GRANT'})
  assert.throws(() => g.consume(race,action), {code:'ACTION_ALREADY_USED'})
  assert.throws(() => open().issue(action), {code:'ACTION_ALREADY_USED'})
})

test('pause fences grants, reload rejects the old instance, uncertain storage never unlocks', t => {
  const {g,open,directory} = setup(t)
  const stale = g.issue(action)
  g.fence('run1')
  assert.throws(() => g.consume(stale,action), {code:'STALE_ACTION'})
  assert.throws(() => g.issue(action), {code:'STALE_ACTION'})
  const cancel = {...action,operation:'cancel',actionId:'a2'}
  const token = g.issue(cancel)
  const newer = open()
  assert.throws(() => g.consume(token,cancel), {code:'STALE_HOST'})
  assert.throws(() => newer.consume(token,cancel), {code:'INVALID_GRANT'})
  assert.ok(newer.consume(newer.issue(cancel),cancel))
  renameSync(join(directory,'guard','roles.sqlite'),join(directory,'detached'))
  assert.equal(newer.authorize({...claim,operation:'read'}).allowed,false)
  assert.throws(() => newer.issue(action))
  newer.close()
  assert.throws(() => open(),{code:'ENOENT'})
  assert.equal(newer.authorize({...claim,operation:'read'}).allowed,false)
})

test('only private projections are enabled with the unqualified host', () => {
  for (const ctx of [null, {get:() => ({independentWindows:true, supported:true})}]) {
    const status = inspectHost(ctx)
    assert.equal(status.independentWindows,false)
    assert.ok(status.blockers.length)
  }
})
