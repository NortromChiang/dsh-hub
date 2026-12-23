import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openJournal} from '../src/journal.mjs'

const base = (id='r')=>({id,owner:'owner',workspaceId:'w',round:1,text:'demo',mode:'architect',version:0,
  phase:'running',messages:[],dispatches:[],outbox:[]})
function fixture(t){
  const folder=realpathSync(mkdtempSync(join(tmpdir(),'team-')))
  let db=openJournal(folder)
  t.after(()=>{db.close();rmSync(folder,{recursive:true,force:true})})
  return {team:db.team,reopen(){db.close();db=openJournal(folder);return db.team}}
}

test('snapshot, session bindings and pending deliveries survive a cold reopen',t=>{
  const {team,reopen}=fixture(t)
  team.create(base(),'first')
  team.edit('r',1,{type:'dispatch'},r=>{
    team.bindingFor(r,'worker',{kind:'worker',dispatch:'first'})
    r.outbox.push({id:'one',sessionId:'worker',phase:'sent'},{id:'two',sessionId:'owner',phase:'queued'})
  })
  const after=reopen()
  assert.equal(after.forSession('worker').outbox[0].phase,'sent')
  assert.equal(after.events('r').length,2)
  assert.equal(after.create(base('another'),'first').id,'r')
  assert.throws(()=>after.create({...base(),text:'changed'},'first'),/已使用/u)
  assert.throws(()=>after.edit('r',1,{},()=>{}),/已更新/u)
  assert.throws(()=>after.unbind('owner','r'),/结束/u)
})
test('two sessions can run in parallel but one session may not have two senders',t=>{
  const {team}=fixture(t)
  team.create(base(),'first')
  team.edit('r',1,{type:'sent'},r=>r.outbox.push({id:'one',sessionId:'a',phase:'sent'},{id:'two',sessionId:'b',phase:'sending'}))
  assert.throws(()=>team.edit('r',2,{type:'collision'},r=>{
    team.bindingFor(r,'third',{kind:'worker'})
    r.outbox.push({id:'three',sessionId:'a',phase:'unknown'})
  }),/UNIQUE/u)
  assert.equal(team.binding('third'),null)
  assert.equal(team.read('r').version,2)
  assert.equal(team.events('r').length,2)
})
test('a coordinator retains its session between rounds until explicit exit',t=>{
  const {team}=fixture(t)
  team.create(base(),'one')
  assert.throws(()=>team.create(base('r2'),'two'),/已有运行/u)
  team.edit('r',1,{type:'complete'},r=>{r.phase='completed'})
  team.create({...base('r2'),round:2},'two')
  assert.equal(team.forSession('owner').round,2)
  assert.deepEqual(team.summaries('w').map(r=>r.id),['r2','r'])
  team.edit('r2',1,{type:'stop'},r=>{r.phase='cancelled'})
  team.unbind('owner','r2')
  assert.equal(team.binding('owner'),null)
})
