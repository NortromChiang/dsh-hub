import assert from 'node:assert/strict'
import test from 'node:test'
import {registeredWorkspace,storedDirectory} from '../src/workspace.mjs'

test('workspace adapter reads the live record without overwriting the Host entity',()=>{
  const legacy = Object.freeze({id:'v2',path:'/old',sessionIds:[]})
  const row = Object.freeze({id:'w',get defaultEnvironmentId(){return 'e'},get sessionIds(){return ['s']}})
  let environment = {id:'e',resources:[{kind:'dir',path:'/qa'}]}
  const registry = {get:id=>id==='v2'?legacy:row,environments:{get:key=>key==='e'?environment:null}}
  assert.equal(registeredWorkspace(registry,'v2'),legacy)
  assert.equal(registeredWorkspace(registry,'w').path,'/qa')
  assert.deepEqual(registeredWorkspace(registry,'w').sessionIds,['s'])
  assert.equal(registeredWorkspace(registry,'stale'),undefined)
  assert.equal(row.path,undefined)
  environment = {...environment,id:'x'}
  assert.equal(registeredWorkspace(registry,'w'),undefined)
  environment = {id:'e',resources:[{kind:'dir',path:'/one'},{kind:'dir',path:'/extra'}]}
  assert.equal(registeredWorkspace(registry,'w'),undefined)
  environment = null
  assert.equal(registeredWorkspace(registry,'w'),undefined)
})

test('stored project refuses shared, ambiguous, missing, inherited and non-directory environments',()=>{
  const workspaces = {old:{path:'/old'},next:{defaultEnvironmentId:'e'}}
  const dir = {kind:'dir',path:'/qa'}
  const tables = {workspaces,environments:{e:{resources:[dir]}}}
  const get = ()=>storedDirectory(tables,'next')
  assert.equal(storedDirectory(tables,'old'),'/old')
  assert.equal(get(),'/qa')
  workspaces.x={defaultEnvironmentId:'e'}
  assert.equal(get(),undefined)
  delete workspaces.x
  workspaces.next.path='/old'
  assert.equal(get(),undefined)
  delete workspaces.next.path
  for (const resources of [[],[dir,dir],[null],[{...dir,kind:'file'}],[{...dir,path:'relative'}]]) {
    tables.environments.e.resources=resources
    assert.equal(get(),undefined)
  }
  tables.environments=Object.create({e:{resources:[dir]}})
  assert.equal(get(),undefined)
  delete tables.environments
  assert.equal(get(),undefined)
})
