import test from 'node:test'
import assert from 'node:assert/strict'
import {aggregate} from '../dsh_f1/report.mjs'
import {activityService} from '../../source/plugins/usage-ledger/mac/src/activity-service.mjs'
import {activityView,updateProfile} from '../../source/plugins/usage-ledger/mac/src/activity.mjs'
const empty=tasks=>({events:[],tasks,sourceCoverage:[]})
const names=['Mac',...Array.from({length:6},(_,i)=>'remote-'+(i+1))]
const rows=names.map((name,stage)=>({
  stage,name,checkedAt:'2026-12-19T01:00:00Z',profiles:{},quotas:[],unavailable:[]}))
const task={id:'session-00000000-0000-4000-8000-000000000001',kind:'main'}
const sampleEvents=[{vendor:'google',billing:'subscription',accountId:'test',sourceScope:'source',source:'agy',origin:'dsh',hostId:'test',nativeSessionId:'one',nativeTurnId:'one',occurredAt:rows[1].checkedAt,quality:'increment',taskId:task.id,model:'test',eventId:'evt',metrics:{total:31}}]
function combine(other) {
  const input=structuredClone(rows)
  input[1].profiles={r1:empty([{...task,label:'主任务 · 00000001'}]),'retired-validation':empty([other])}
  input[1].profiles['retired-validation'].events=sampleEvents
  return aggregate(input,{includeActivity:true},names)
}
test('a redacted R1 receipt and its empty live placeholder describe a single task',()=>{
  assert.equal(combine(task).tasks.length,1)
  assert.equal(combine(task).activity.series.agy.lifetime.tokens,"31")
  assert.throws(()=>combine({...task,kind:'side'}))
  assert.throws(()=>combine({...task,label:'different'}))
  assert.throws(()=>combine({...task,parentId:'different'}))
})
test('Codex weekly estimates a second apart share one live window, other accounts and weeks stay separate',()=>{
  const input=structuredClone(rows)
  input[0].profiles={desktop:{...empty([task]),events:sampleEvents}}
  const add=(index,accountId,resetsAt,remainingPercent)=>input[index].quotas.push({
    vendor:'openai',accountId,groupId:'codex',windowId:'weekly',remainingPercent,resetsAt,
    observedAt:'2026-12-19T01:00:0'+index+'Z'})
  add(0,'A','2026-12-22T00:31:10Z',55)
  add(1,'A','2026-12-22T00:31:09Z',54)
  add(2,'B','2026-12-22T00:31:10Z',60)
  add(3,'A','2026-12-29T00:31:10Z',83)
  const {quotas,rawWindows}=aggregate(input,{},names)
  assert.equal(rawWindows,4)
  assert.equal(quotas.length,3)
  const latest=quotas.find(r=>r.remainingPercent===54)
  assert.deepEqual(latest.hosts,names.slice(0,2))
  assert.equal(latest.resetsAt,'2026-12-22T00:31:09.000Z')
  assert.deepEqual(aggregate(input.toReversed(),{},names).quotas,quotas)
})

test('manual refresh revalidates Codex identity even during the automatic cooldown',async()=>{
  let account='a'.repeat(64), profiles=0, ledgers=0
  const cache=new Map()
  const observedAt='2026-12-20T08:00:00Z'
  const service=activityService({
    now:()=>new Date(observedAt),
    load:key=>cache.get(key),save:entry=>cache.set(entry.account,entry),
    refreshLedger:async()=>{ledgers++},readLedger:()=>null,
    async run(mode,flag,key){
      if(mode==='profile'){
        profiles++
        if(!account)throw Error('signed out')
        return {account,observedAt,status:'available',lifetimeTokens:String(100*profiles),daily:[]}
      }
      assert.deepEqual([mode,flag,key],['provisional','--account',account])
      return {account,sources:[]}
    },
  })
  const initial=service.refresh()
  assert.equal(service.refresh(),initial)
  assert.equal((await initial).series.codex.lifetime.tokens,'100')
  account='b'.repeat(64)
  await service.refresh()
  assert.equal(profiles,1)
  const manual=service.refresh(true)
  assert.equal(service.refresh(true),manual)
  assert.equal((await manual).series.codex.lifetime.tokens,'200')
  assert.equal(cache.size,2)
  account=''
  const signedOut=await service.refresh(true)
  assert.equal(signedOut.series.codex.lifetime.tokens,null)
  assert.equal(signedOut.coverage.profileStale,true)
  assert.equal(ledgers,3)
})

test('only estimates of the verified account are used and a settled UTC day replaces its estimate',()=>{
  const account='a'.repeat(64)
  const current={account,observedAt:'2026-12-20T11:00:00Z',status:'available',lifetimeTokens:'1234',
    daily:[{date:'2026-12-19',tokens:'15'}]}
  const profile=updateProfile(null,current)
  const provisional={account,sources:names.map((host,i)=>({host,status:'available',
    daily:[{date:'2026-12-19',tokens:'2'},{date:'2026-12-20',tokens:String(i)}]}))}
  const view=(changes={})=>activityView({profile,account,provisional,...changes},new Date(current.observedAt)).series.codex
  assert.deepEqual(view().days.slice(-2).map(d=>[d.status,d.tokens]),[['profile','15'],['provisional','21']])
  assert.deepEqual(view().lifetime,{tokens:'1234',partial:false,provisionalTokens:'21'})
  assert.equal(view({account:'b'.repeat(64)}).lifetime.tokens,null)
  assert.equal(view({account:'b'.repeat(64)}).lifetime.provisionalTokens,null)
})

for (const role of ['mac','web']) test(role+' ledger releases session listener and database on host lifecycle errors',async t=>{
  const {mkdtempSync,rmSync,existsSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {apply}=await import('../../source/plugins/usage-ledger/'+role+'/src/host.mjs')
  const directory=mkdtempSync(join(tmpdir(),'usage-life-'))
  const original=process.env.DSH_USAGE_LEDGER_DIRECTORY
  t.after(()=>{
    if(original===undefined) delete process.env.DSH_USAGE_LEDGER_DIRECTORY
    else process.env.DSH_USAGE_LEDGER_DIRECTORY=original
    rmSync(directory,{recursive:true,force:true})
  })
  process.env.DSH_USAGE_LEDGER_DIRECTORY=directory
  let mode='register',dispose,live=0
  const ctx={
    webServer:{host:'127.0.0.1'},connection:{allowsRemoteAuthorities:false,fetch:{
      register(){
        if(mode==='register')throw Error('failed register')
        return async()=>{if(mode==='unregister')throw Error('failed unregister')}
      },
    }},
    provide(){},on(){live++;return ()=>{live--}},
    effect(mount){dispose=mount()},
  }
  await assert.rejects(apply(ctx),/failed register/u)
  assert.equal(live,0)
  assert.equal(existsSync(join(directory,'events.sqlite-wal')),false)
  mode='unregister'
  await apply(ctx)
  assert.equal(live,1)
  await assert.rejects(dispose(),/failed unregister/u)
  assert.equal(live,0)
  assert.equal(existsSync(join(directory,'events.sqlite-wal')),false)
  mode='ok'
  await apply(ctx)
  await dispose()
  assert.equal(live,0)
})

test('a new desktop or any number of registered Hosts can start with empty ledgers',()=>{
  for(const count of [1,2,4,7,12]){
    const labels=['Mac',...Array.from({length:count-1},(_,i)=>'lab-'+i)]
    const input=labels.map((name,stage)=>({...rows[0],name,stage,profiles:{fresh:empty([])}}))
    const report=aggregate(input.toReversed(),{includeActivity:true},labels)
    assert.deepEqual(report.hosts.map(row=>row.name),labels)
    assert.equal(report.totals.known,null)
    assert.throws(()=>aggregate(input.slice(1),{},labels))
    assert.throws(()=>aggregate([...input,input[0]],{},labels))
  }
})
