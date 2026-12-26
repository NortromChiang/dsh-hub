import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {snapshotSkills} from '../src/skills.mjs'
import {openJournal} from '../src/journal.mjs'
import {invokeAction} from '../src/team-actions.mjs'
import {acknowledge,batch,control,settle} from '../src/team-mailbox.mjs'
import {deliveryGrant,dispatchById,makeDelivery,round,mail} from '../src/team-plan.mjs'

function fixture(t,{mode='architect',write=true,text='调查材料',skills=snapshotSkills()}={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'team-actions-')))
  const root=join(dir,'repo')
  mkdirSync(root)
  const store=openJournal(join(dir,'journal'))
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})})
  const book=store.team
  const r=round({owner:'boss',workspaceId:'w',mode,text,authority:{write},skills,
    selection:{provider:'agy',model:'example',effort:'low'}})
  makeDelivery(r,{kind:'owner',sessionId:'boss',phase:'sent',prompt:r.text,binding:r.selection})
  book.create(r,'first')
  const read=()=>book.read(r.id)
  const edit=fn=>book.edit(r.id,null,{type:'test'},fn)
  const call=(action,data={},s='boss')=>invokeAction(book,root,s,r.id,{action,data})
  const done=(s='boss',status='completed')=>edit(run=>settle(run,run.outbox.find(o=>o.sessionId===s&&o.phase==='sent'),{status,text:'done'}))
  function enter(id){
    return edit(run=>{
      const d=id&&dispatchById(run,id)
      const sessionId=id?d.sessionId||'window-'+d.id:'boss'
      const o=run.outbox.find(o=>o.dispatchId===id&&o.phase==='queued')||batch(run,sessionId)
      assert.ok(o,'one queued request for '+sessionId)
      o.phase='sent'
      o.sessionId=sessionId
      if(id){
        d.sessionId=sessionId
        d.phase='running'
        book.bindingFor(run,sessionId,{kind:'worker',dispatch:d.id})
      }
      acknowledge(run,o)
      return sessionId
    })
  }
  const give=(task,worker,params={})=>call('dispatch',{worker,task,goal:'check',...params}).dispatch
  const report=(id,extra={})=>{
    const session=enter(id)
    call('complete',{summary:'OK',...extra},session)
    assert.notEqual(dispatchById(read(),id).phase,'completed')
    done(session)
    enter()
    return session
  }
  return {book,root,read,edit,call,done,enter,give,report}
}

test('natural language runs, dependency cycles, role restrictions and repeated commands',t=>{
  const h=fixture(t,{write:false})
  h.call('create_run',{workflow:'investigation',tasks:[{id:'材料'}]})
  h.call('create_task',{id:'对照',dependsOn:['材料']})
  assert.throws(()=>h.call('update_task',{task:'材料',dependsOn:['对照']}),/循环/u)
  assert.throws(()=>h.give('材料','developer'),/未授权/u)
  assert.throws(()=>h.give('对照','investigator'),/前置/u)
  const one=h.give('材料','investigator')
  assert.equal(h.give('材料','investigator'),one)
  assert.equal(h.read().dispatches.length,1)
  h.done()
  const s=h.enter(one)
  assert.throws(()=>h.call('create_task',{id:'extra'},s),/无权/u)
  assert.throws(()=>h.call('submit_patch',{},s),/无权/u)
  h.call('send',{text:'进度'},s)
  assert.equal(h.edit(r=>batch(r,'boss')),undefined)
  h.call('ask',{text:'取样范围？'},s)
  h.done(s)
  assert.equal(h.read().dispatches[0].phase,'waiting')
  h.enter()
  const q=h.call('inspect').messages.find(m=>m.kind==='ask')
  h.call('reply',{question:q.id,text:'取前十项'})
  assert.throws(()=>h.call('reply',{question:q.id,text:'第二个答复'}))
  h.done()
  assert.equal(h.enter(one),s)
  h.call('complete',{summary:'交付'},s)
  h.done(s)
  h.enter()
  h.call('update_task',{task:'材料',status:'completed'})
  assert.ok(h.give('对照','investigator'))
})

test('two distinct reviewers, a single merged notification, late input and cancellation',t=>{
  const h=fixture(t)
  h.call('create_run',{workflow:'independent-review',tasks:[{id:'evidence'}]})
  const first=h.give('evidence','reviewer')
  const second=h.give('evidence','reviewer',{binding:{provider:'agy',model:'another',effort:'low'}})
  h.done()
  const sessions=[h.enter(first),h.enter(second)]
  assert.notEqual(...sessions)
  for(const s of sessions){
    h.call('complete',{summary:'独立检查',verdict:'pass'},s)
    h.done(s)
  }
  assert.equal(h.edit(r=>batch(r,'boss')).messages.length,2)
  h.edit(r=>mail(r,'issue','host','boss','late'))
  assert.equal(h.edit(r=>batch(r,'boss')),undefined)
  h.enter()
  h.done()
  assert.equal(h.edit(r=>batch(r,'boss')).messages.length,1)
  h.edit(r=>control(r,'stop'))
  assert.equal(h.read().phase,'cancelled')
  assert.throws(()=>h.call('complete',{summary:'late'},sessions[0]))
})

for(const mode of ['architect','dispatcher'])test(mode+' gates feedback, limits repairs and preserves producer context',t=>{
  const h=fixture(t,{mode})
  h.call('create_run',{workflow:'standard-development',tasks:[{id:'work',group:'phase'}]})
  const producer=h.give('work','developer')
  h.done()
  const dev=h.report(producer)
  for(const role of ['reviewer','acceptor']){
    const gate=h.give('work',role)
    h.done()
    const other=h.report(gate,{verdict:'return',findings:[{id:'a',text:'fix this',hard:true},{id:'b',text:'DO_NOT_SEND'}]})
    assert.notEqual(other,dev)
    assert.throws(()=>h.give('work','developer'),/裁决/u)
    const items=[{id:'a',adopt:true,reason:'required'},{id:'b',adopt:false,reason:'not applicable'}]
    if(mode==='architect'){
      assert.throws(()=>h.call('record_decision',{dispatch:gate,items:items.slice(1)}),/全部/u)
      assert.throws(()=>h.call('record_decision',{dispatch:gate,items:[{...items[0],adopt:false},items[1]]}),/硬条件/u)
    }
    assert.equal(h.call('inspect').tasks[0].status,'decision')
    const decision=h.call('record_decision',{dispatch:gate,items})
    assert.equal(decision.accepted,mode==='architect'?1:2)
    assert.equal(h.read().tasks[0].status,'repair-required')
    assert.equal(h.call('inspect').tasks[0].status,'repair-required')
    assert.equal(h.call('list_tasks').tasks[0].status,'repair-required')
    const supplied=role==='reviewer'
    const response=h.call('dispatch',{task:'work',worker:'developer',repairOf:gate,...(supplied?{goal:'DO_NOT_SEND'}:{})})
    const repair=response.dispatch
    if(mode==='architect'&&supplied)assert.match(response.notice,/只传递采纳项/u)
    else assert.equal(response.notice,undefined)
    assert.equal(h.read().tasks[0].status,'running')
    const prompt=h.read().outbox.at(-1).prompt
    assert.ok(prompt.includes('fix this'))
    if(mode==='architect'){
      assert.ok(prompt.includes('required'))
      assert.ok(!prompt.includes('not applicable'))
    }
    assert.equal(prompt.includes('DO_NOT_SEND'),mode==='dispatcher')
    h.done()
    assert.equal(h.report(repair),dev)
    assert.throws(()=>h.give('work','developer',{repairOf:gate}),/修复/u)
    assert.throws(()=>h.give('work',role),/重复/u)
  }
  h.call('update_task',{task:'work',status:'completed'})
  h.call('finish',{summary:'complete'})
  h.done()
  const run=h.read()
  assert.equal(run.phase,'completed')
  assert.deepEqual(run.tasks[0].checks.map(x=>x.state),['repaired','repaired'])
  assert.equal(run.tasks[0].revision,3)
})

test('a dismissed review stops waiting for a ruling before the next action',t=>{
  const h=fixture(t)
  h.call('create_run',{workflow:'standard-development',tasks:[{id:'work',group:'phase'}]})
  const dev=h.give('work','developer')
  h.done()
  h.report(dev)
  for(const worker of ['reviewer','acceptor']){
    const gate=h.give('work',worker)
    h.done()
    h.report(gate,{verdict:'return',findings:[{id:'suggestion',text:'out of scope'}]})
    assert.equal(h.read().tasks[0].status,'decision')
    const request={dispatch:gate,items:[{id:'suggestion',adopt:false,reason:'separate task'}]}
    const result=h.call('record_decision',request)
    assert.equal(result.state,'released')
    assert.equal(h.call('inspect').tasks[0].status,'reported')
    assert.equal(h.read().tasks[0].checks.at(-1).state,'released')
    assert.deepEqual(h.call('record_decision',request),result)
  }
  h.call('update_task',{task:'work',status:'completed'})
  assert.equal(h.read().tasks[0].status,'completed')
})

test('a late independent observation cannot clear an outstanding repair',t=>{
  const h=fixture(t)
  h.call('create_run',{workflow:'standard-development',tasks:[{id:'work'}]})
  const dev=h.give('work','developer')
  h.done()
  h.report(dev)
  const check=h.give('work','reviewer')
  const reader=h.give('work','investigator')
  h.done()
  const readerSession=h.enter(reader)
  h.report(check,{verdict:'return',findings:[{id:'fix',text:'update result'}]})
  h.call('record_decision',{dispatch:check,items:[{id:'fix',adopt:true,reason:'verified'}]})
  h.call('complete',{summary:'notes'},readerSession)
  h.done(readerSession)
  assert.equal(h.read().tasks[0].status,'repair-required')
  assert.throws(()=>h.call('update_task',{task:'work',status:'completed'}),/检查/u)
})

test('a local grant uses the entire branch and distinguishes sentence punctuation from a version',()=>{
  assert.equal(deliveryGrant('commit patch to local develop. One patch per task.'),'develop')
  assert.equal(deliveryGrant('commit to local feature/v1.2.'),'feature/v1.2')
  assert.equal(deliveryGrant('提交补丁到本地 “release/v2.1”（不推送）'),'release/v2.1')
  assert.equal(deliveryGrant('提交到本地 `develop`。提交到本地 develop'),'develop')
  assert.equal(deliveryGrant('提交到本地 develop+feat'),'develop+feat')
})

test('incomplete, conflicting or ambiguous branch names cannot arm a commit on a matching prefix',t=>{
  for(const target of ['develop@work','develop_分支','develop..x','develop...','develop/','develop//x',
    '“develop', '"develop."', 'develop 或 release','develop 或提交到本地 release','a'.repeat(128)])
    assert.equal(deliveryGrant('提交到本地 '+target),null,target)
  assert.equal(deliveryGrant('commit to local development or release'),null)
  assert.equal(deliveryGrant('commit to locality'),null)
  assert.equal(deliveryGrant('do not commit to local develop.'),null)
  const h=fixture(t,{text:'提交到本地 develop+feat'})
  assert.throws(()=>h.call('create_run',{workflow:'standard-development',tasks:[{id:'A1'}],delivery:{branch:'develop'}}),/目标分支/u)
  assert.equal(h.read().delivery,undefined)
})

test('an accepted repair carries coordinator verification details without exposing the review transcript',t=>{
  const h=fixture(t)
  const developer=develop(h)
  const gate=h.give('one','reviewer')
  h.done()
  h.report(gate,{summary:'private review',verdict:'return',evidence:['private details'],
    findings:[{id:'e',text:'字节比对缺少证据',hard:true}]})
  h.call('record_decision',{dispatch:gate,items:[{id:'e',adopt:true,reason:'核对精确字节'}]})
  const goal='请补齐精确命令、退出码及十六进制序列。\n正确文件无需修改。'
  const repair=h.give('one','developer',{repairOf:gate,goal})
  const run=h.read()
  const d=dispatchById(run,repair)
  assert.equal(d.sessionId,developer)
  assert.ok(d.goal.includes(goal))
  assert.match(d.goal,/仅处理本次采纳/u)
  assert.ok(run.outbox.at(-1).prompt.includes(goal))
  assert.doesNotMatch(run.outbox.at(-1).prompt,/private review|private details/u)
  assert.equal(run.tasks[0].checks[0].repairsLeft,0)
})

test('five goals keep their stage gates, model effort and one patch each across interrupted submissions',t=>{
  const h=fixture(t,{text:'评审与验收均用 GPT-6.2 Sol ultra。图册的每个任务单独提交补丁到本地 develop，采用开发者写的提交说明。'})
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:h.root,encoding:'utf8'}).trim()
  git('init','-q','-b','develop')
  git('config','user.name','Demo')
  git('config','user.email','demo@example.invalid')
  git('config','commit.gpgsign','false')
  git('commit','--allow-empty','-qm','Start')
  const ids=['L0a','L0b','L0c','L1a','L1b']
  const tasks=ids.map((id,i)=>({id,group:id.slice(0,2),dependsOn:i?[ids[i-1]]:[]}))
  h.call('create_run',{workflow:'standard-development',tasks})
  function recoverSubmission(dispatch,worker){
    const head=git('rev-parse','HEAD')
    h.done(worker,'cancelled')
    h.enter()
    const failed=h.read()
    assert.equal(dispatchById(failed,dispatch).phase,'failed')
    assert.throws(()=>h.call('recover_worker',{dispatch,text:'请顺便修改代码'}),/提交派工/u)
    assert.deepEqual(h.read(),failed)
    assert.equal(h.call('recover_worker',{dispatch}).queued,true)
    h.done()
    assert.equal(h.enter(dispatch),worker)
    assert.equal(h.call('inspect',{},worker).readOnly,true)
    assert.equal(git('rev-parse','HEAD'),head)
  }
  for(const id of ids){
    const dev=h.give(id,'developer')
    h.done()
    writeFileSync(join(h.root,id),id)
    const worker=h.report(dev,{files:[id],commitMessage:'Deliver '+id,evidence:['Verified '+id]})
    for(const role of ['reviewer',...(['L0c','L1b'].includes(id)?['acceptor']:[])]){
      assert.throws(()=>h.give(id,'developer',{commit:true}),role==='reviewer'?/任务.*reviewer/u:/阶段.*acceptor/u)
      assert.throws(()=>h.give(id,role,{binding:{provider:'agy',model:'other',effort:'low'}}))
      const gate=h.give(id,role)
      assert.equal(dispatchById(h.read(),gate).binding.model,'GPT-6.2 Sol')
      h.done()
      const reader=h.enter(gate)
      const prompt=h.read().outbox.find(x=>x.dispatchId===gate).prompt
      const data=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{')))
      const proof=h.call('read_result',{dispatch:data.candidate.dispatch},reader)
      assert.deepEqual(proof.result.evidence,['Verified '+id])
      if(role==='acceptor'){
        assert.deepEqual(data.groupEvidence.map(x=>x.task),ids.filter(x=>x.slice(0,2)===id.slice(0,2)))
        for(const item of data.groupEvidence){
          const result=h.call('read_result',{dispatch:item.producer},reader).result
          assert.deepEqual(result.evidence,['Verified '+item.task])
          if(item.task===id)assert.equal(item.commit,undefined)
          else assert.ok(h.call('read_project',{git:'show',commit:item.commit},reader).text.includes('+'+item.task))
        }
      }else assert.equal(data.groupEvidence,undefined)
      h.call('complete',{summary:'checked',verdict:'pass'},reader)
      h.done(reader)
      h.enter()
    }
    const goal='提交前核对最终长度，回报完整字节序列。'
    const commit=h.give(id,'developer',{commit:true,goal})
    const order=JSON.parse(h.read().outbox.at(-1).prompt.split('\n').find(l=>l.startsWith('{')))
    assert.ok(order.goal.includes(goal))
    assert.match(order.goal,/禁止推送/u)
    assert.match(order.rights,/只读.*submit_patch/u)
    assert.throws(()=>h.call('send',{dispatch:commit,text:'请顺便修改'},'boss'),/提交派工/u)
    h.done()
    assert.equal(h.enter(commit),worker)
    if(id==='L0c')recoverSubmission(commit,worker)
    assert.equal(h.call('read_result',{dispatch:dev},worker).result.candidate.commitMessage,'Deliver '+id)
    assert.throws(()=>h.call('read_project',{git:'show',commit:h.read().delivery.base},worker),/本轮已确认/u)
    const receipt=h.call('submit_patch',{},worker)
    if(id==='L1b'){
      // Git already wrote the patch, but the worker did not report completion.
      recoverSubmission(commit,worker)
      assert.equal(h.call('submit_patch',{},worker).commit,receipt.commit)
      assert.equal(git('rev-parse','HEAD'),receipt.commit)
    }
    assert.ok(h.call('read_project',{git:'show',commit:receipt.commit},worker).text.includes('+'+id))
    assert.equal(h.read().patches.length,ids.indexOf(id))
    assert.equal(h.call('inspect',{},worker).readOnly,true)
    assert.throws(()=>h.call('read_project',{git:'show',commit:h.read().delivery.base},worker),/本轮已确认/u)
    assert.equal(h.call('submit_patch',{},worker).commit,receipt.commit)
    h.call('complete',{summary:'submitted',commit:receipt.commit},worker)
    h.done(worker)
    h.enter()
    h.call('update_task',{task:id,status:'completed'})
  }
  h.call('finish',{summary:'OK'})
  h.done()
  assert.deepEqual(h.read().patches.map(p=>p.task),ids)
  assert.equal(git('rev-list','--count',h.read().delivery.base+'..HEAD'),'5')
  assert.equal(git('status','--porcelain'),'')
  assert.equal(h.read().phase,'completed')
  assert.equal(deliveryGrant('不要提交到本地 develop'),null)
})

test('non-development skill and two new roles install after runtime import',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'drop-in-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  for(const [kind,name] of [['workflows','print'],['workers','editor'],['workers','indexer']]){
    const folder=join(dir,kind,name)
    mkdirSync(folder,{recursive:true})
    writeFileSync(join(folder,'SKILL.md'),['---','name: '+name,'title: '+name,'version: 1.0.0','description: proof',
      ...(kind==='workers'?['access: read']:[]),'---','check notes'].join('\n'))
  }
  const h=fixture(t,{skills:snapshotSkills({user:dir})})
  h.call('create_run',{workflow:'print',tasks:[{id:'pamphlet'}]})
  for(const worker of ['editor','indexer']){
    const d=h.give('pamphlet',worker)
    h.done()
    h.report(d)
  }
  h.call('update_task',{task:'pamphlet',status:'completed'})
  h.call('finish',{summary:'checked'})
  h.done()
  assert.equal(h.read().phase,'completed')
})

test('an unrelated blocked delivery does not discard an already running read-only result',t=>{
  const h=fixture(t)
  h.call('create_run',{workflow:'investigation',tasks:[{id:'材料'}]})
  const d=h.give('材料','investigator')
  h.done()
  const s=h.enter(d)
  h.edit(r=>{r.phase='blocked'})
  h.call('complete',{summary:'measured'},s)
  h.done(s)
  assert.equal(h.read().dispatches[0].result.summary,'measured')
  assert.equal(h.read().phase,'blocked')
})

test('reading a second result during a wake consumes precisely that pending notification',t=>{
  const h=fixture(t)
  h.call('create_run',{workflow:'independent-review',tasks:[{id:'inspect'}]})
  const jobs=['first','second'].map(goal=>h.give('inspect','reviewer',{goal}))
  h.done()
  const sessions=jobs.map(id=>h.enter(id))
  for(const [n,s] of sessions.entries()){
    h.call('complete',{summary:'pass',verdict:'pass'},s)
    h.done(s)
    if(!n)h.enter()
  }
  assert.equal(h.read().messages.filter(m=>m.state==='pending').length,1)
  h.call('read_result',{dispatch:jobs[0]})
  assert.equal(h.read().messages.filter(m=>m.state==='pending').length,1)
  h.call('read_result',{dispatch:jobs[1]})
  assert.equal(h.read().messages.filter(m=>m.state==='pending').length,0)
  h.call('update_task',{task:'inspect',status:'completed'})
  h.call('finish',{summary:'both results read'})
  h.done()
  assert.equal(h.read().phase,'completed')
})

test('repair inherits the producer actual provider-specific model ID instead of the catalog display name',t=>{
  const h=fixture(t)
  h.call('create_run',{workflow:'standard-development',tasks:[{id:'item'}]})
  const dev=h.give('item','developer')
  h.edit(r=>{dispatchById(r,dev).binding.model='gemini-4-neon'})
  h.done()
  const original=h.report(dev)
  const check=h.give('item','reviewer')
  h.done()
  h.report(check,{verdict:'return',findings:[{id:'one',text:'issue'}]})
  h.call('record_decision',{dispatch:check,items:[{id:'one',adopt:true,reason:'confirmed'}]})
  const repair=h.give('item','developer',{repairOf:check})
  assert.equal(dispatchById(h.read(),repair).sessionId,original)
  assert.equal(dispatchById(h.read(),repair).binding.model,'gemini-4-neon')
})

function change(h,options){
  const {version,changeSource:source}=h.call('inspect')
  return {version,source,reason:'按用户最新指令调整',...options}
}
function ownerInput(h,prompt){
  h.done()
  h.edit(r=>{
    const item=makeDelivery(r,{kind:'user',sessionId:r.owner,prompt,binding:r.selection,phase:'sent'})
    mail(r,'user',r.owner,r.owner,prompt,{wake:false})
    item.observed=true
    r.phase='running'
  })
}
const repairLimit=(target,repairs,rule='accept')=>({target,repairs,rule})
const develop=(h,options={})=>{
  h.call('create_run',{workflow:'standard-development',tasks:[{id:'one',group:'A'},...options.more??[]]})
  const work=h.give('one','developer')
  h.done()
  return h.report(work)
}
function inspectWork(h,role,pass=false){
  const id=h.give('one',role)
  h.done()
  const session=h.report(id,pass?{verdict:'pass'}:{verdict:'return',findings:[{id:'fail',hard:true,text:'broken baseline'}]})
  if(!pass)h.call('record_decision',{dispatch:id,items:[{id:'fail',adopt:true,reason:'violates contract'}]})
  return {id,session}
}
function repairWork(h,id,dev){
  const fix=h.give('one','developer',{repairOf:id})
  h.done()
  assert.equal(h.report(fix),dev)
}

for(const finalPass of [true,false])test('live scope and a second repair require a fresh independent group check, pass='+finalPass,t=>{
  const h=fixture(t)
  const dev=develop(h,{more:[{id:'later',group:'B',dependsOn:['one']}]})
  inspectWork(h,'reviewer',true)
  const first=inspectWork(h,'acceptor')
  repairWork(h,first.id,dev)
  ownerInput(h,'仅完成 A，阶段上限改两次，首次返工后独立复验')
  const before=h.read()
  const params=change(h,{keep:['one'],stopAfter:'A',limits:[repairLimit('A',2)]})
  assert.equal(params.source,before.messages.at(-1).id)
  const res=h.call('adjust_run',params)
  assert.deepEqual(h.call('adjust_run',params),res)
  assert.deepEqual(h.read().dispatches,before.dispatches)
  assert.deepEqual(h.read().scopeChanges.at(-1).deferred,[before.tasks[1]])
  assert.deepEqual(h.read().tasks.map(x=>x.id),['one'])
  assert.throws(()=>h.call('create_task',{id:'later'}),/延期|范围/u)
  assert.throws(()=>h.give('later','developer'))
  assert.throws(()=>h.call('update_task',{task:'one',status:'completed'}),/检查/u)
  assert.throws(()=>h.give('one','reviewer'),/重复/u)
  assert.equal(h.read().tasks[0].checks.at(-1).state,'recheck-required')
  assert.throws(()=>h.give('one','acceptor',{binding:{provider:'agy',model:'different',effort:'high'}}))
  const second=inspectWork(h,'acceptor',finalPass)
  assert.notEqual(first.session,second.session)
  if(!finalPass)repairWork(h,second.id,dev)
  assert.throws(()=>h.give('one','acceptor'),/重复/u)
  assert.throws(()=>h.give('one','developer',{repairOf:first.id}))
  const end=h.call('update_task',{task:'one',status:'completed'})
  assert.equal(end.stopReached,true)
  assert.throws(()=>h.call('create_task',{id:'leak'}))
  h.call('finish',{summary:'已按要求停止，列出未满足条件'})
  h.done()
  const after=h.read()
  assert.equal(after.phase,'completed')
  assert.equal(after.tasks[0].checks.length,3)
  assert.equal(after.tasks[0].checks.at(-1).repairsLeft,finalPass?1:0)
  assert.equal(after.tasks[0].checks.at(-1).state,finalPass?'passed':'repaired')
  assert.equal(after.dispatches.filter(d=>d.repairOf).length,finalPass?1:2)
})
test('scope edits are atomic and preserve active work, dependency closure, permissions and user provenance',t=>{
  const h=fixture(t)
  h.call('create_run',{workflow:'standard-development',tasks:[{id:'one',group:'A'},{id:'next',group:'B'},{id:'end',group:'B',dependsOn:['next']}]})
  const job=h.give('one','developer')
  const before=h.read()
  for(const data of [{source:'untrusted'},{version:0},{stopAfter:'other'},{keep:['next','end']},{keep:['one','end']},
    {keep:['one','one']},{limits:[repairLimit('A',6)]},{limits:[repairLimit('other',2)]},{limits:[repairLimit('one',1.5,'review')]},
    {limits:[repairLimit('A',1),repairLimit('A',2)]},{stopAfter:'A',delivery:{branch:'wrong'}},{append:[{id:'cycle',dependsOn:['cycle']}]}]){
    assert.throws(()=>h.call('adjust_run',change(h,{keep:['one','next'],...data})))
    assert.deepEqual(h.read(),before)
  }
  const good=change(h,{stopAfter:'A',limits:[repairLimit('one',2,'review')]})
  h.call('adjust_run',good)
  assert.throws(()=>h.give('next','investigator'),/停点/u)
  assert.throws(()=>h.call('adjust_run',change(h,{stopAfter:'B'})),/指令/u)
  h.done()
  const sid=h.enter(job)
  assert.throws(()=>h.call('adjust_run',good,sid),/无权/u)
  h.call('complete',{summary:'done'},sid)
  h.done(sid);h.enter()
  const review=inspectWork(h,'reviewer')
  repairWork(h,review.id,sid)
  assert.throws(()=>h.give('one','acceptor'),/检查/u)
  ownerInput(h,'只需一次任务修复，保留阶段停点')
  assert.throws(()=>h.call('adjust_run',change(h,{limits:[repairLimit('one',0,'review')]})))
  h.call('adjust_run',change(h,{limits:[repairLimit('one',1,'review')]}))
  inspectWork(h,'acceptor',true)
  h.call('update_task',{task:'one',status:'completed'})
  h.done()
  assert.equal(h.read().phase,'paused')
  h.edit(r=>control(r,'resume'))
  h.enter()
  assert.ok(h.give('next','investigator'))
})
test('zero repairs block adoption until a new user adjustment, adding later scope never reopens a finished check',t=>{
  const h=fixture(t)
  const dev=develop(h)
  h.call('adjust_run',change(h,{limits:[repairLimit('one',0,'review')]}))
  const review=inspectWork(h,'reviewer')
  assert.throws(()=>h.give('one','developer',{repairOf:review.id}),/上限/u)
  assert.throws(()=>h.give('one','acceptor'))
  ownerInput(h,'允许本次修复并增加下一阶段')
  h.call('adjust_run',change(h,{append:[{id:'next',dependsOn:['one'],group:'B'}],limits:[repairLimit('one',1,'review')]}))
  repairWork(h,review.id,dev)
  inspectWork(h,'acceptor',true)
  ownerInput(h,'核对现有检查')
  assert.throws(()=>h.call('adjust_run',change(h,{limits:[repairLimit('one',2,'review')]})))
  assert.throws(()=>h.call('adjust_run',change(h,{append:[{id:'tail',group:'A'}]})))
  assert.equal(h.read().tasks[0].checks.length,2)
})
