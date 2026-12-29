import {realpathSync} from 'node:fs'
import {check,defaultDraft,digest,scopeText,stopClause} from './plan.mjs'
import {openJournal} from './journal.mjs'
import {snapshotSkills,describeSkills} from './skills.mjs'
import {coordinatorInstructions,workerInstructions} from './briefing.mjs'
import {dispatchById,explicitMode,inactive,mail,makeDelivery,round,text} from './team-plan.mjs'
import {pending,terminal} from './team-journal.mjs'
import {acknowledge,control} from './team-mailbox.mjs'
import {invokeAction} from './team-actions.mjs'
import {itemById,runner,sessionLease} from './team-runner.mjs'
import {inPlan,readOnlyTurn} from './team-design.mjs'
import {summary,projectRun} from './team-view.mjs'
import {readProject} from './project.mjs'

const same=(a,b)=>a.provider===b.provider&&a.model===b.model&&a.effort===b.effort
const adapter={agy:'antigravity',codex:'codex',deepseek:'dsh'}
const user=m=>['user','retry'].includes(m?.source?.kind)
const input=m=>({id:m.source.rpcId||m.rpcId||m.id,text:(m.content??[]).filter(p=>p.type==='text').map(p=>p.text).join('')})
const idOf=p=>text(p.requestId,'命令请求号',128)
function content(parts=[]){
  check(Array.isArray(parts)&&parts.length<=20,'附件数量过多')
  return parts.map(p=>{
    if(p?.type==='file')return {type:'file',receiptId:text(p.receiptId,'文件回执',256)}
    check(p?.type==='image'&&/^image\/(?:jpeg|png|webp|gif)$/u.test(p.mediaType)&&
      typeof p.data==='string'&&/^[A-Za-z0-9+/]+=*$/u.test(p.data),'无效附件')
    return {type:'image',data:p.data,mediaType:p.mediaType,...(p.name?{name:text(p.name,'附件名',256)}:{})}
  })
}
function userRights(driver,session,prompt){
  const original=driver.authority(session)
  const policy=prompt.replace(/(?:独立)?(?:评审|验收|验证)(?:员|者|角色)?(?:均|都|仅|只需)?只读(?:分析|检查|调查)/gu,'')
  const write=!!original.write&&!/(?:仅限只读|全程只读|禁止(?:所有)?(?:写入|改动)|只读(?:分析|检查|调查)|不要(?:修改|改动)任何文件)/u.test(policy)
  return {write,full:write&&original.full===true}
}
function hostStamp(workspaceId,root,hostId){
  return digest([workspaceId,root,hostId,'workflow-collaboration-v1'])
}

export function teamEngine({directory,workspaceId,root,hostId,driver,workspace,skills={},models={},bind=()=>{},release=()=>{},
  auto=true,delay,archived=()=>false}){
  const db=openJournal(directory),book=db.team
  const stamp=hostStamp(workspaceId,root,hostId)
  function member(id){
    const w=workspace()
    return w?.id===workspaceId&&w.path===root&&w.sessionIds?.includes(id)&&!archived(id)&&realpathSync(root)===root
  }
  const actor=id=>book.binding(id)
  const allowed=b=>!models.allows||models.allows(b)
  const checked=async b=>{
    if(!allowed(b))return {ok:false,code:'PROFILE_MODEL_DENIED'}
    const actual=await driver.preflight(b)
    return actual.ok&&!allowed(actual)?{ok:false,code:'PROFILE_MODEL_DENIED'}:actual
  }
  const clock=runner({book,workspaceId,root,driver:{...driver,preflight:checked},member,bind,release,auto,delay})
  const update=(r,event,fn)=>book.edit(r.id,r.version,event,fn)
  function active(id){
    const binding=actor(id)
    if(!binding)return
    const run=book.read(binding.runId)
    check(member(id)&&run?.workspaceId===workspaceId&&run.stamp===stamp,'已绑定的会话、项目或运行环境变化')
    return {binding,run,dispatch:dispatchById(run,binding.dispatch)}
  }
  function make(session,selection,mode,prompt,previous,stopAfter){
    check(allowed(selection),'PROFILE_MODEL_DENIED')
    const spec=round({owner:session,roles:models.roles,workspaceId,selection,mode,text:prompt,skills:snapshotSkills(skills),
      previous:previous?.id,round:(previous?.round||0)+1,authority:userRights(driver,session,prompt),
      stopAfter:stopAfter||stopClause(scopeText(prompt)).target})
    check(spec.overrides.every(k=>allowed(spec.roles[k])),'PROFILE_MODEL_DENIED')
    spec.stamp=stamp
    return spec
  }
  const activations=new Map()
  async function activate(p){
    const session=p.sessionId,creation=digest([workspaceId,session,idOf(p)])
    const prompt=text(p.text,'任务说明',64000),attachments=content(p.attachments)
    const known=book.find(creation),r=known&&book.read(known),flight=activations.get(session)
    const old=r||flight?null:active(session)
    const mode=explicitMode(prompt,p.mode||r?.mode||flight?.mode||old?.run.mode||'architect')
    // The live stop point can change after a user decision. Bind retries to
    // the original request, including concurrent retries during preflight.
    const key=digest([prompt,attachments,mode,p.stopAfter||''])
    if(r){
      const first=r.outbox[0]
      check(r.owner===session&&(first.activationKey?first.activationKey===key:
        r.text===prompt&&r.mode===mode&&digest(first.attachments||[])===digest(attachments)),'重复请求的内容不一致')
      return summary(r)
    }
    if(flight){
      check(flight.creation===creation&&flight.key===key,'重复请求的内容不一致')
      return flight.result
    }
    check(!old||(old.binding.kind==='owner'&&terminal(old.run)),'当前会话已有协作任务，请直接对话')
    const result=start(session,creation,prompt,attachments,mode,old?.run,p.stopAfter,key)
    activations.set(session,{creation,key,mode,result})
    try{return await result}finally{activations.delete(session)}
  }
  async function start(session,creation,prompt,attachments,mode,prior,stopAfter,key){
    const selection=await driver.selection({workspaceId,sessionId:session})
    const r=make(session,selection,mode,prompt,prior,stopAfter)
    const previous=await driver.latest(session)
    const checks=await Promise.all([selection,...r.overrides.map(k=>r.roles[k])].map(checked))
    for(const result of checks)check(result.ok,result.code||'所选模型或档位不可用')
    check(member(session)&&await driver.idle(session),'请等待当前原生会话空闲')
    check(same(selection,driver.currentSelection(workspaceId,session)),'主控模型已变化')
    if(!previous.requestId)await driver.nameOwner(session,r.skills.coordinators[mode].title+' · '+
      (r.plan?.split('/').slice(-2).join('/')||prompt.replace(/^\/workflow\s*/iu,'').slice(0,36)))
    const first=makeDelivery(r,{kind:'owner',sessionId:session,prompt:r.text,binding:selection,attachments})
    first.activationKey=key
    first.previousRequestId=previous.requestId??null
    const result=book.create(r,creation)
    clock.schedule()
    return summary(result)
  }
  function scope({sessionId,adapterId,modelId,effortId}){
    const affiliation=active(sessionId)
    if(!affiliation)return
    const {run:r,dispatch:d}=affiliation
    const o=sessionLease(r,sessionId)
    const b=o?.binding||d?.binding||r.selection
    const current=adapter[b.provider]
    const sameModel=(!adapterId||adapterId===current)&&(!modelId||modelId===b.model)&&(!effortId||effortId===b.effort)
    const followUp=d&&(!o||o.kind==='intervention')&&!!d.manual
    const plan=o?.plan??(inPlan(d)?true:undefined)
    const verified=plan===undefined||driver.planMatches?.(sessionId,plan,d?.nativeHash)
    const enabled=verified&&allowed(b)&&sameModel&&((!!o&&['sending','sent'].includes(o.phase)&&!terminal(r)&&
      r.phase!=='stopping')||followUp)
    const readOnly=!!followUp||!!d?.commit||(!o?(d?readOnlyTurn(d):!r.authority.coordinatorWrites):!o.write)
    const epoch=[r.id,d?.id||'owner',followUp?d.manual:o?.id,readOnly,plan].join('/')
    return {root,epoch,plan,active:!!enabled,adapterId:current,readOnly,
      instructions:followUp?'用户正在独立询问本窗口。只读答复，不能重做原任务或变更工作流。':
        [d?workerInstructions(r,d):coordinatorInstructions(r),
          readOnly?'本次调用仅可使用只读项目查询及已授权的协作操作。':''].join('\n'),
      invoke(call){
        const fresh=scope({sessionId,adapterId,modelId,effortId})
        check(fresh?.active&&fresh.epoch===epoch,'原生任务权限已过期')
        if(followUp){
          if(call.action==='read_project')return readProject(root,call.data)
          check(call.action==='inspect','用户询问不能改变派工')
          return {role:d.worker,dispatch:d.id,phase:d.phase,readOnly:true}
        }
        if(o.write)check(driver.authority(sessionId).write,'当前任务授权已收回')
        if(['dispatch','recover_worker','submit_patch','decide_plan'].includes(call.action)&&r.authority.write)
          check(driver.authority(r.owner).write,'当前主控会话不再允许委托写入')
        const result=invokeAction(book,root,sessionId,r.id,call)
        clock.schedule()
        return result
      }}
  }
  // A bound conversation still uses the native composer. A user message has
  // already been claimed by DSH at this hook and must never be resubmitted.
  function observe(session,messages){
    const affiliation=active(session)
    if(!affiliation)return
    const entries=messages.filter(user).map(input)
    if(!entries.length)return
    const {run:r,binding,dispatch:d}=affiliation
    const delivery=sessionLease(r,session)??r.outbox.find(o=>o.sessionId===session&&o.phase==='queued'&&o.retryOf)
    const last=entries.at(-1)
    check(last.id,'缺少原生请求号')
    if(delivery&&entries.length===1&&last.id===delivery.id){
      check(['sending','sent'].includes(delivery.phase)&&(!delivery.prompt||last.text===delivery.prompt),
        '投递时指令或状态已变化')
      if(delivery.phase==='sending')update(r,{type:'observed',session,request:last.id},next=>{
        const item=itemById(next,last.id)
        item.phase='sent'
        acknowledge(next,item)
      })
      return
    }
    if(r.outbox.some(o=>o.id===last.id))throw Error('不能重放已结算的请求')
    const selection=driver.currentSelection(workspaceId,session)
    const prompt=last.text||'请查看本次附带的内容'
    if(d)check(same(selection,d.binding),'协作者模型或档位已变化')
    if(!d&&terminal(r)){
      const next=make(session,selection,binding.mode,prompt,r)
      const item=makeDelivery(next,{id:last.id,kind:'owner',sessionId:session,phase:'sent',prompt,binding:selection})
      item.write=clock.canWrite(next,item)
      item.observed=true
      book.create(next,digest([workspaceId,session,last.id]))
    }else{
      check(d||same(selection,r.selection),'运行中请保持当前主控模型和档位')
      check(r.phase!=='stopping'&&delivery?.phase!=='unknown','请先核对在途请求')
      update(r,{type:'user_input',session,request:last.id},next=>{
        const job=dispatchById(next,binding.dispatch)
        const note=mail(next,'user',session,r.owner,prompt,{wake:false,dispatch:job?.id})
        if(job&&(inactive(job)||job.phase==='waiting')){
          job.manual=last.id
          note.state='delivered'
          return
        }
        if(delivery){
          const slot=itemById(next,delivery.id)
          slot.phase='closedByOwner'
          slot.supersededBy=last.id
          if(slot.retryOf&&!slot.startedAt){
            for(const m of next.messages)if(m.delivery===slot.id&&m.state==='claimed')m.state='stale'
          }else acknowledge(next,slot)
        }
        if(job){
          next.reason='用户介入协作者窗口，请先核对该任务的范围和结果'
          job.intervention=last.id
          job.proposed=undefined
          delete job.submission
          delete job.redesign
          if(job.question){
            const q=next.messages.find(m=>m.id===job.question)
            if(q)q.state='stale'
            job.question=undefined
          }
          job.phase='running'
          if(!job.readOnly)next.phase='paused'
        }else if(next.phase==='blocked'&&!next.outbox.some(o=>o.phase==='unknown'||o.phase==='queued'&&o.awaitResume)){
          next.phase='running'
          next.reason=''
        }
        const item=makeDelivery(next,{id:last.id,kind:'user',dispatchId:job?.id,sessionId:session,
          phase:'sent',prompt,binding:selection})
        item.observed=true
        item.write=job?!!delivery?.write:clock.canWrite(next,item)
        if(job?.design||job?.nativeHash){
          item.plan=inPlan(job)
          item.nativeHash=job.nativeHash
          if(item.plan)item.write=false
        }
      })
    }
    clock.schedule()
  }

  // Follow the durable owner chain only across rounds without actual work.
  // A cancelled workflow is a boundary, even if an older one succeeded.
  function lastWorkflow(run){
    const hasWork=r=>r.workflow||r.tasks.length||r.dispatches.length||r.patches.length
    if(hasWork(run))return
    let cursor=run
    while(cursor.previous&&Number.isSafeInteger(cursor.round)&&cursor.round>1){
      const prior=book.read(cursor.previous)
      if(!prior||prior.id!==cursor.previous||prior.round!==cursor.round-1||prior.owner!==run.owner||
        prior.workspaceId!==workspaceId||prior.stamp!==stamp||!terminal(prior))return
      if(hasWork(prior)){
        return prior.phase==='completed'?projectRun(book,prior):undefined
      }
      cursor=prior
    }
  }

  function team(p) {
    const binding=actor(p.sessionId)
    const id=p.runId||binding?.runId
    const run=id?book.read(id):null
    check(!run||run.workspaceId===workspaceId,'工作区不符')
    const unchanged=!!run&&run.version===p.after
    const showPrior=run&&!unchanged&&!p.runId&&binding?.kind==='owner'&&binding.runId===run.id&&
      run.owner===p.sessionId&&run.stamp===stamp
    return {binding,run:run&&!unchanged?projectRun(book,run):undefined,unchanged,
      ...(showPrior?{displayRun:lastWorkflow(run)}:{}),
      ...(p.includeSkills?{skills:describeSkills(snapshotSkills(skills)),roles:{...defaultDraft().roles,...models.roles}}:{})}
  }
  async function rpc(action,p){
    const session=p.sessionId
    check(member(session)&&p.workspaceId===workspaceId,'工作区或会话不符')
    if(action==='workflows/activate')return activate(p)
    if(action==='workflows/team')return team(p)
    if(action==='workflows/list')return {runs:book.summaries(workspaceId).map(summary),
      history:db.list(workspaceId).map(({id,phase,mode,createdAt,owner,ownerSessionId,sessions,text})=>
        ({id,phase,mode,createdAt,owner:ownerSessionId||owner,text,sessions:sessions?.map(s=>({id:s.id,role:s.role}))}))}
    if(action==='workflows/preview'){
      const roles={...defaultDraft().roles,...models.roles}
      const results=await Promise.all(Object.entries(roles).map(async([k,v])=>[k,await checked(v)]))
      return {models:Object.fromEntries(results),skills:describeSkills(snapshotSkills(skills))}
    }
    const r=book.read(p.runId)
    check(r&&r.workspaceId===workspaceId&&r.owner===session&&actor(session)?.runId===r.id,'请在当前主控会话操作')
    check(p.version===r.version,'状态已变化，请刷新重试')
    if(action==='workflows/exit'){
      book.unbind(session,r.id)
      release(session,true)
      return {exited:true}
    }
    check(action==='workflows/control','该操作已停用')
    if(p.command==='recheck'){
      const o=itemById(r,p.requestId)
      check(o?.phase==='unknown','该请求无需核对')
      await clock.watch(r.id,o.id,true)
    }else if(p.command==='closeUnknown'){
      const o=itemById(r,p.requestId)
      check(o?.phase==='unknown'&&p.confirm===true&&(!o.sessionId||(member(o.sessionId)&&
        await driver.idle(o.sessionId))),'请先确认原生请求已结束并核对工作区')
      update(r,{type:'owner_closed',request:o.id},next=>{
        itemById(next,o.id).phase='closedByOwner'
        const d=dispatchById(next,o.dispatchId)
        if(d)d.phase='cancelled'
        control(next,'stop')
      })
      if(o.sessionId)release(o.sessionId)
    }else update(r,{type:'control',command:p.command},next=>control(next,p.command))
    clock.schedule()
    return team({sessionId:session})
  }
  function recover(){
    for(const r of book.live(workspaceId))if(r.stamp!==stamp||!member(r.owner)){
      update(r,{type:'suspended'},next=>{next.phase='blocked';next.reason='项目或主会话身份变化'})
    }
    clock.schedule()
  }
  function health(){
    const live=book.live(workspaceId)
    const old=db.list(workspaceId).filter(r=>!terminal(r)||r.actionId)
    return {workspaceId,active:live.length+old.length,unsettled:live.reduce((n,r)=>
      n+book.read(r.id).outbox.filter(pending).length+r.messages.filter(m=>['pending','claimed','waiting'].includes(m.state)).length,0)+
      old.filter(r=>r.actionId).length+db.leads().filter(x=>x.chat).length}
  }
  return {recover,health,rpc,scope,actor,observe,step:clock.step,
    async close(){await clock.close();db.close()}}
}
