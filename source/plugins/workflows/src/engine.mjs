import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readFileSync,realpathSync} from 'node:fs'
import {openGuard} from '../guard/index.mjs'
import {openJobs} from '../guard/jobs.mjs'
import {createHostAdapter} from '../adapter/index.mjs'
import {normalize,defaultDraft,activeRoles,readPlan,check,digest,names} from './plan.mjs'
import {profileFor,mediated} from './adjudication.mjs'
import {advance,makeRun,roleHash,sessionFor,control,validateReply,view,message,activateStep} from './flow.mjs'
import {openJournal} from './journal.mjs'
import {synthetic,verifySynthetic,syntheticTask} from './smoke.mjs'
import {offline} from './isolated.mjs'
import {evidence,material} from './evidence.mjs'

const validId=x=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<256&&!/[\0-\x1f]/u.test(x)
const errorText=e=>e?.code||String(e.message).slice(0,220)
function blocked(r,text){r.phase='blocked';r.reason=text;return {type:'blocked',text}}
const localCheck=fileURLToPath(new URL('./check-sample.mjs',import.meta.url))
const done=['completed','failed','blocked','cancelled']
export function openEngine({directory,profile,ctx,delay,providerFactory,auto=true,now=Date.now}) {
  const {root,workspaceId,hostId}=profile
  check(profile.isolated===true && validId(workspaceId)&&validId(hostId)&&realpathSync(root)===root,'要求独立的受管工作区')
  const execution=profile.execution
  check(['isolated','live'].includes(execution),'未指定执行环境')
  const script=execution==='isolated'?localCheck:profile.checker
  check(script && (execution==='isolated'||Array.isArray(profile.outputs)&&profile.outputs.length>0),'缺少可信检查器或授权工件清单')
  const profileHash=digest([profile,digest(readFileSync(script,'utf8')),roleHash])
  const db=openJournal(directory)
  const guard=openGuard({directory,hostId})
  const jobs=openJobs({directory,checks:{verify:{command:profile.node||process.execPath,args:[script],timeoutMs:profile.timeoutMs||30000}}})
  const active=new Map(), previews=new Map(),scheduled=new Map()
  let closing=false
  function current(action){
    const r=db.read(action.runId)
    return !closing && r?.phase==='running'&&r.actionId===action.id&&db.load(action.id)?.phase==='sent'
      && r.profileHash===profileFor(r,profileHash) && r.workspaceId===workspaceId && r.revision===action.controlVersion
  }
  const options={directory:join(directory,'adapter'),guard,profile,verify:current}
  const provider=providerFactory?providerFactory(options):execution==='isolated'?offline({guard,delay}):createHostAdapter(ctx,options)
  const binding=(d,role,id)=>({...d.roles[role],account:d.roles[role].account||profile.routes?.[d.roles[role].provider]?.account||'',
    hostId,role,root,workspaceId,sessionId:id})
  function scope(r){
    check(r?.workspaceId===workspaceId&&r.hostId===hostId,'没有此运行')
    return r
  }
  function integrity(r){
    scope(r)
    verifySynthetic(profile,r)
    check(r.profileHash===profileFor(r,profileHash)&&r.roleHash===roleHash&&r.execution===execution,'运行配置已变化，停止并核对')
    check(realpathSync(root)===root && digest(readPlan(root,r))===r.planHash,'计划或工作区已变化，请重新确认')
  }
  async function preview(input,owner){
    const draft=normalize(input),issues=[]
    let plan=''
    try{verifySynthetic(profile,draft);plan=readPlan(root,draft)}catch(e){issues.push(errorText(e))}
    if(execution==='live'&&plan.length>35000)issues.push('计划超出当前已验证的单轮资料范围，请拆分')
    const probes=new Map()
    for(const role of activeRoles(draft)){
      const b=binding(draft,role,'preview-'+role)
      if(execution==='live'&&b.provider==='api'&&(!draft.budgetCents||!Number.isSafeInteger(profile.maxCostCents)||profile.maxCostCents<1))issues.push('需要明确的 API 预算与每轮硬上限')
      if(execution==='live' && b.provider==='api' && !profile.routes?.api?.hardLimit)issues.push('提供方未验证费用硬上限')
      const key=digest(draft.roles[role])
      if(!probes.has(key))probes.set(key,provider.preflight(b))
      const answer=await probes.get(key)
      if(!answer.ok)issues.push(names[role]+' · '+answer.code)
    }
    return {draft,issues,ready:!issues.length,execution:issues.length?'blocked':execution,plan,
      key:digest([draft,owner,digest(plan),profileHash])}
  }
  function queue(r){
    integrity(r)
    material(r,directory)
    return db.edit(r.id,r.version,(r,tx)=>{
      if(r.calls>=Math.min(3000,profile.maxCalls||r.stages.flatMap(s=>s.tasks).length*18+24))return blocked(r,'已达回合上限')
      if(now()-r.createdAt>(profile.maxDurationMs||30*86400_000))return blocked(r,'已达运行时限')
      const {role,taskId,stageId}=r.current
      const session=sessionFor(r)
      guard.claim({workspaceId,runId:r.id,sessionId:session.id,role:session.role,root})
      const b={...binding(r,role,session.id),sessionRole:session.role}
      if(execution==='live'&&b.provider==='api'&&r.usedCents+profile.maxCostCents>r.budgetCents)return blocked(r,'API 余额不足，不切换提供方')
      session.status='active'
      activateStep(r)
      const payload=message(r,session,role==='dispatcher'?{}:material(r,directory))
      if(synthetic(profile))check(r.calls<5,'合成验收达到 5 回合上限')
      tx.enqueue({binding:b,sessionRole:session.role,prompt:payload,stageId,taskId,controlVersion:r.revision})
      return {type:'queued',text:session.title+' 待派发'}
    })
  }
  const running=(r,id)=>r.actionId===id&&r.phase==='running'
  async function transact(id){
    let r=scope(db.read(id))
    if(closing||!['running','stopping'].includes(r.phase))return r
    if(!r.actionId) r=queue(r)
    if(!r.actionId)return r
    const record=db.load(r.actionId)
    const a=record.data
    const controller=new AbortController()
    const entry=active.get(id)
    if(entry)entry.controller=controller
    let receipt,proof,result,error
    function stopUnknown(text){
      return db.edit(id,undefined,(current,tx)=>{
        if(current.actionId!==a.id)return
        tx.mark('sent','unknown',receipt)
        return blocked(current,text)
      })
    }
    if(record.phase==='queued'){
      integrity(r)
      material(r,directory)
      r=db.edit(id,r.version,(r,tx)=>{
        check(r.revision===a.controlVersion&&running(r,a.id),'控制版本失效')
        tx.mark('queued','sent'); r.calls++
        return {type:'sent',text:names[a.binding.role]+' 正在执行'}
      })
      try{receipt=await provider.dispatch({...a,signal:controller.signal},r)}catch{return stopUnknown('投递中断，结果待核对')}
    }else if(record.phase==='sent'){
      // A previous process may have crossed the side-effect boundary.
      // Never replay dispatch, even if its receipt is missing.
      try {receipt=await provider.reconcile(a)} catch {return stopUnknown('无法取得原回执')}
    }else return r
    const exact=receipt?.id===a.id&&receipt.runId===id&&receipt.version===a.version&&receipt.sessionId===a.binding.sessionId
    if(!exact||!done.includes(receipt.status))return stopUnknown('回执不明，禁止重发 '+a.id)
    if(receipt.status==='completed'&&current(a)){
      try {
        integrity(r)
        check(receipt.provider===a.binding.provider&&receipt.model===a.binding.model&&receipt.effort===a.binding.effort,'实际提供方、模型或思考档不符')
        if(receipt.nativeSessionId)guard.bindAlias(a.binding.sessionId,receipt.nativeSessionId)
        result=validateReply(a.binding.role,receipt.text)
        if(mediated(r)&&(result.kind==='return'||r.adjudication))material(r,directory)
        if(synthetic(profile))check(!['return','question'].includes(result.kind),'当前合成验收已停止，不自动追加回合')
        if(record.phase==='sent'&&['submit','pass'].includes(result.kind)){
          // File creation and checking are a second side effect. Never repeat
          // an interrupted checker unless an exact persisted proof is present.
          return stopUnknown('原生回合已完成，候选与检查作业需核对')
        }
        proof=await evidence({r,a,result,provider,scope:directory,jobs,profile,signal:controller.signal})
      }catch(e){error=errorText(e)}
    }
    return db.edit(id,undefined,(r,tx)=>{
      if(r.actionId!==a.id)return
      tx.mark('sent','done',receipt)
      r.actionId=null
      const session=r.sessions.find(s=>s.id===a.binding.sessionId)
      session.status='done'
      r.usage.push({actionId:a.id,role:a.binding.role,provider:receipt.provider,model:receipt.model,
        effort:receipt.effort,requestRef:receipt.requestRef,usage:receipt.usage??null,status:receipt.status})
      if(execution==='live'&&a.binding.provider==='api'&&receipt.status!=='blocked'){
        const fee=receipt.usage?.costCents
        r.usedCents+=Number.isSafeInteger(fee)&&fee>=0?fee:profile.maxCostCents
        if(!Number.isSafeInteger(fee)||fee<0||fee>profile.maxCostCents)error='费用待核对'
      }
      if(r.phase==='stopping'||r.revision!==a.controlVersion){
        if(error || (receipt.status==='completed'&&['develop','review','accept'].includes(a.binding.role)))
          return blocked(r,'停令后收到结果，工件需核对')
        r.phase=r.afterStop||'paused';r.reason='已核对在途终态，保留记录'
        return {type:'stopped',text:r.reason}
      }
      if(error||receipt.status!=='completed'){
        if(result)session.transcript.push({role:a.binding.role,text:result.text,reason:result.reason,at:Date.now(),kind:result.kind})
        return blocked(r,result?error+'。'+result.text:error||receipt.code||'回合未正常完成')
      }
      try{
        const next=structuredClone(r)
        const event=advance(next,result,proof)
        Object.assign(r,next)
        return event
      }catch(e){return blocked(r,errorText(e))}
    })
  }
  function schedule(r){
    if(!auto||closing||r?.phase!=='running'||scheduled.has(r.id))return
    scheduled.set(r.id,setTimeout(()=>{scheduled.delete(r.id);void tick(r.id)},profile.intervalMs??40))
  }
  function tick(id){
    if(active.has(id))return active.get(id).promise
    const entry={}
    active.set(id,entry)
    entry.promise=Promise.resolve().then(()=>transact(id)).catch(e=>{
      const r=db.read(id)
      if(!r)throw e
      return db.edit(id,r.version,cur=>blocked(cur,errorText(e)))
    }).finally(()=>{
      active.delete(id)
      if(!closing)schedule(db.read(id))
    })
    return entry.promise
  }
  async function rpc(method,p){
    check(!closing && p.workspaceId===workspaceId&&validId(p.sessionId),'工作区或会话身份不符')
    const owner=p.sessionId
    const actor=guard.authorize({workspaceId,sessionId:owner,operation:'read'})
    check(!actor.managed&&actor.reason==='unclaimed','执行角色只读，请回到总会话')
    const readView=r=>{
      check(r.sessions.every(s=>guard.authorize({workspaceId,runId:r.id,sessionId:s.id,operation:'read'}).allowed),'角色归属不明')
      return view(r)
    }
    if(method==='workflows/lead')return {lead:null,run:null}
    if(method==='workflows/submit')throw Error('此演练使用模拟角色，请点“工作台”启动隔离演练。')
    if(method==='workflows/list')return {runs:db.list(workspaceId).filter(r=>r.ownerSessionId===owner).map(readView)}
    if(method==='workflows/draft'){
      if(synthetic(profile)){
        const preset=defaultDraft()
        preset.text=syntheticTask;preset.requirePlan=true
        for(const k of activeRoles(preset)){
          const provider=preset.roles[k].provider
          const route=profile.routes[provider]
          preset.roles[k]={provider,model:route.testModel,effort:route.testEffort}
        }
        return {draft:preset}
      }
      return {draft:db.draft(workspaceId,owner)||defaultDraft()}
    }
    if(method==='workflows/saveDraft'){
      const draft=normalize(p.draft)
      db.save(workspaceId,owner,draft)
      return {draft}
    }
    if(method==='workflows/preview'){
      const {key,plan,...value}=await preview(p.draft,owner)
      const previewId=randomUUID()
      if(previews.size>100)previews.delete(previews.keys().next().value)
      if(value.ready)previews.set(previewId,{key,at:now()})
      return {...value,previewId}
    }
    if(method==='workflows/start'){
      check(validId(p.previewId),'缺少预检')
      const creation=synthetic(profile)?digest([workspaceId,'sum-v1',roleHash]):digest([workspaceId,owner,p.previewId])
      const old=db.find(creation)
      if(old){
        const previous=scope(db.read(old))
        check(previous.ownerSessionId===owner&&previous.draftHash===digest(normalize(p.draft)),'同一启动请求不能改变草案')
        return {run:readView(previous)}
      }
      if(synthetic(profile))check(db.list(workspaceId).every(r=>r.phase==='blocked'&&!r.actionId&&r.roleHash!==roleHash),'此验收项目已经启动过，拒绝重复发起')
      const token=previews.get(p.previewId)
      const {draft,key,plan,ready}=await preview(p.draft,owner)
      check(ready&&token?.key===key&&now()-token.at<=600_000,'预检已失效，请重新确认')
      const run=db.create(makeRun({draft,workspaceId,owner,plan,execution,hostId,profileHash}),creation)
      previews.delete(p.previewId)
      schedule(run)
      return {run:readView(run)}
    }
    const run=scope(db.read(p.runId))
    check(owner===run.ownerSessionId,'请回到启动工作流的总会话')
    if(method==='workflows/get')return {run:readView(run)}
    check(method==='workflows/control'&&Number.isSafeInteger(p.version),'未知操作或缺少控制版本')
    if(synthetic(profile))check(['pause','cancel','resume','approve','stopAfter'].includes(p.command)&&!p.text,'当前只允许控制固定验收输入')
    const updated=db.edit(run.id,p.version,(r,tx)=>control(r,p,tx))
    if(updated.revision!==run.revision&&run.sessions.length){
      guard.fence(run.id)
      active.get(run.id)?.controller?.abort()
    }
    schedule(updated)
    return {run:readView(updated)}
  }
  function recover(){
    for(const r of db.list(workspaceId)){
      if(!['running','stopping'].includes(r.phase))continue
      if(r.profileHash!==profileFor(r,profileHash)){db.edit(r.id,r.version,r=>blocked(r,'配置变化，等待核对'));continue}
      if(auto&&r.actionId)void tick(r.id)
      else schedule(r)
    }
  }
  return {rpc,tick,recover,async close(){
    closing=true
    for(const timer of scheduled.values())clearTimeout(timer)
    for(const e of active.values())e.controller?.abort()
    await Promise.allSettled([...active.values()].map(e=>e.promise))
    provider.close?.();guard.close();db.close()
  }}
}
