import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
const {submissionService}=await import(process.env.DSH_GUARD_SOURCE+'/history-mac/src/submissions.mjs')
function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'resume-')), entryKey='a'.repeat(64), sessionId='session-'+randomUUID()
  const project={hostId:'m',workspaceId:'w',projectId:'p',roots:[base]}
  const ws={id:'w',path:base,sessionIds:[]}
  const record={hostId:'m',storeId:'s',entryKey,accountScope:'account',nativeId:'alpha',cwd:base}
  const events=[]
  let mode='loss',sent=0,closed=false
  const deps={file:join(base,'draft.sqlite'),projects:[project],getWorkspace:()=>ws,isLocal:()=>true,
    catalog:{resolveImport:async()=>({project:{workspaceId:'w'},record})},
    importer:{sideScope:()=>ws.sessionIds.length?{projectId:'p',entryKey}:null,
      resolveBoundSource:async()=>({link:{...record,nativeSessionId:record.nativeId,sessionId}}),
      async importBatch(){
        if(mode==='bind-error')throw Error('disconnect')
        if(!ws.sessionIds.length)ws.sessionIds.push(sessionId)
        return {results:[{entryKey,sessionId,status:'ready',mode:'continue'}]}
      }},
    persistence:{async open(id,access){assert.equal(id,sessionId);assert.equal(access,'read')
      return {header:{id,cwd:base},async read(i,n){return {events:events.slice(i,i+n)}},async close(){closed=true}}}},
    async prompt(request){
      sent++
      if(mode==='reject')throw Object.assign(Error(),{code:'session/agent-busy'})
      if(mode==='loss')throw Error('connection reset')
      events.push({type:'agent/inbox/spliced',seq:events.length,data:{inserted:[
        {id:'m',source:{kind:'user',rpcId:request.requestId}}]}})
      return {accepted:true}
    }}
  let api=submissionService(deps)
  t.after(()=>{api.close();rmSync(base,{recursive:true,force:true})})
  const body={op:'first',projectId:'p',workspaceId:'w',entryKey,text:'保留原文',submissionId:randomUUID()}
  return {deps,body,record,events,sessionId,entryKey,ws,request:args=>api.request(args,new AbortController().signal),
    reload(){api.close();api=submissionService(deps)},mode:m=>{mode=m},sent:()=>sent,closed:()=>closed}
}
test('first prompt survives lost RPC, merged navigation, duplicate click and reload',async t=>{
  const f=fixture(t), b=f.body
  const results=await Promise.all([f.request(b),f.request({...b,submissionId:randomUUID()})])
  assert.equal(f.sent(),1);assert.ok(results.some(x=>x.state==='uncertain'))
  f.reload()
  const inspect={op:'inspect',sessionId:f.sessionId}
  const r=await f.request(inspect)
  assert.equal(r.text,b.text);assert.equal(r.state,'uncertain')
  assert.equal((await f.request({...b,op:'inspect',submissionId:undefined})).submissionId,r.submissionId)
  assert.ok(results.every(response=>response.submissionId===r.submissionId))
  assert.equal((await f.request(b)).state,'uncertain')
  assert.equal(f.sent(),1)
  f.events.push({type:'user/message',seq:1,data:{id:'x',source:{kind:'schedule',rpcId:r.submissionId}}})
  assert.equal((await f.request(inspect)).state,'uncertain')
  f.record.accountScope='changed'
  await assert.rejects(f.request(inspect))
  f.record.accountScope='account'
  f.events.push(...Array.from({length:260},(_,i)=>({seq:i+2,type:'tool/result',data:{}})),
    {seq:262,type:'agent/inbox/spliced',data:{inserted:[{id:'m',source:{kind:'user',rpcId:r.submissionId}}]}})
  const accepted=await f.request(inspect)
  assert.equal(accepted.state,'accepted');assert.equal(accepted.text,undefined)
  assert.ok(f.closed());assert.equal(f.sent(),1)
  await f.request({...b,submissionId:randomUUID()})
  assert.equal(f.sent(),1)
})
test('pre-bind failure is recoverable, definitive rejection requires explicit retry',async t=>{
  const f=fixture(t);f.mode('bind-error')
  const r=await f.request(f.body);assert.equal(r.state,'prepared');assert.equal(f.sent(),0)
  f.reload();f.mode('reject')
  const retry={...f.body,op:'resume',revision:r.revision}
  const rejected=await f.request(retry);assert.equal(rejected.state,'rejected')
  f.mode('ok');await f.request(retry);assert.equal(f.sent(),1)
  assert.equal((await f.request({...retry,revision:rejected.revision})).state,'accepted')
  assert.equal(f.sent(),2)
})
test('workspace changes cannot claim or read another project',async t=>{
  const f=fixture(t)
  await assert.rejects(f.request({...f.body,workspaceId:'moved'}))
  const r=await f.request(f.body)
  f.ws.sessionIds=[]
  await assert.rejects(f.request({op:'inspect',sessionId:r.sessionId}))
})
test('conflicting second window keeps its draft and cannot send over the first',async t=>{
  const f=fixture(t);f.mode('ok')
  assert.equal((await f.request(f.body)).state,'accepted')
  const r=await f.request({...f.body,text:'separate question',submissionId:randomUUID()})
  assert.equal(r.conflict,true)
  assert.equal(f.sent(),1)
  assert.equal(r.text,undefined)
})

for(const op of ['plan','review'])test(op+' is revalidated after the asynchronous dispatch gate',async t=>{
  const f=fixture(t)
  f.ws.sessionIds.push(f.sessionId)
  f.mode('ok')
  let valid=true
  f.deps[op==='plan'?'verifyPlan':'verifyReview']=()=>valid
  f.deps.allowDispatch=async()=>{valid=false;return true}
  f.reload()
  const result=await f.request({op,sessionId:f.sessionId,submissionId:randomUUID(),text:'old action'})
  assert.equal(result.state,'prepared')
  assert.equal(f.sent(),0)
})
