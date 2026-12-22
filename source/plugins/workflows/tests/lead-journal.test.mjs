import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openJournal} from '../src/journal.mjs'

const fixture=t=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'rounds-')))
  const db=openJournal(directory)
  const old=new DatabaseSync(join(directory,'runs.sqlite'),{readOnly:true})
  t.after(()=>{db.close();old.close();rmSync(directory,{recursive:true,force:true})})
  return {db,old}
}
const run=(id,phase='running')=>({workspaceId:'w',id,leadId:'s',execution:'native',version:0,createdAt:1,events:[],phase})

test('legacy readers cannot recover scoped rounds even during a partially sent delivery',t=>{
  const {db,old}=fixture(t)
  db.create({...run('historic','completed'),leadId:undefined},'old')
  db.tx(()=>{
    db.create(run('new'),'next')
    db.saveLead({sessionId:'s',runId:'new'})
    db.receive({id:'input',sessionId:'s',runId:'new',kind:'start'})
  })
  for(const phase of ['queued','sent','unknown']){
    db.edit('new',undefined,(r,tx)=>{
      if(phase==='queued')tx.enqueue({role:'architect'})
      else tx.mark(phase==='sent'?'queued':'sent',phase)
      return {type:phase}
    })
    assert.equal(db.load(db.read('new').actionId).phase,phase)
    assert.deepEqual(old.prepare('SELECT id FROM runs').all().map(r=>r.id),['historic'])
    assert.equal(old.prepare('SELECT count(*) AS n FROM outbox').get().n,0)
    assert.equal(old.prepare('PRAGMA user_version').get().user_version,1)
  }
  assert.deepEqual(db.list('w').map(r=>r.id),['new','historic'])
  assert.throws(()=>db.create({...run('other'),leadId:undefined},'other'),/已有工作流/)
})
test('input, owner and round rollback together on duplicate submission',t=>{
  const {db}=fixture(t)
  const input={id:'x',runId:'new',sessionId:'s',kind:'start'}
  assert.throws(()=>db.tx(()=>{
    db.create(run('new'),'key')
    db.saveLead({sessionId:'s',runId:'new'})
    db.receive(input)
    db.receive(input)
  }),/UNIQUE/)
  assert.equal(db.lead('s'),null)
  assert.equal(db.input('x'),null)
  assert.equal(db.read('new'),null)
  assert.equal(db.find('key'),undefined)
})
