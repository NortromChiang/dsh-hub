import {randomUUID} from 'node:crypto'
import {check,controlFromText,digest,names,readPlan} from './plan.mjs'
import {leadPlan,intentOf} from './lead-plan.mjs'
import {makeRun,sessionFor,control} from './flow.mjs'
import {lastDelivery} from './native-contract.mjs'
import {outcomeContext} from './adjudication.mjs'

const terminal=r=>['completed','cancelled'].includes(r.phase)
const active=l=>l&&!l.archived?l:null
const stale='当前会话或轮次已经变化，请刷新后重试'
const hint=r=>['第 '+r.round+' 轮',r.current?.stageId,r.current?.taskId,names[r.current?.role],
  ({running:'运行中',stopping:'停止中',waiting:'等待确认',paused:'暂停',blocked:'待核对',completed:'已完成',cancelled:'已结束'})[r.phase],
  r.reason].filter(Boolean).join(' · ')
// The owner keeps its native thread. Give it a bounded recap, without
// turning a partial sentence into an apparently complete decision.
function excerpt(text,limit){
  if(!text||text.length<=limit)return text
  const mark='…（摘录，全文见上轮记录）'
  return text.slice(0,limit-mark.length).replace(/[\uD800-\uDBFF]$/u,'')+mark
}
function previousDecisions(all){
  const items=all.length<=12?all:[all[0],...all.slice(-11)]
  // Share the original 12 x (600 + 400) budget. Let short entries
  // donate space to the opening dispatch, then to the newest decisions.
  let spare=12000-items.reduce((sum,d)=>sum+Math.min(d.text.length,600)+Math.min(d.reason?.length??0,400),0)
  const fit=(s,base)=>{
    const extra=Math.min(spare,Math.max(0,(s?.length??0)-base))
    spare-=extra
    return excerpt(s,base+extra)
  }
  const summarize=d=>({id:d.id,task:d.taskId,stage:d.stageId,text:fit(d.text,600),reason:fit(d.reason,400)})
  const decisions=[]
  if(items.length)decisions.push(summarize(items[0]))
  decisions.push(...items.slice(1).reverse().map(summarize).reverse())
  return {decisions,...(all.length>items.length?{omittedDecisions:all.length-items.length}:{})}
}
function summary(r,root,next) {
  // Only host-verified data from the immediately preceding round. Never copy
  // a return, pending approval, live instruction or a grant into the next one.
  const proof=lastDelivery(root,r)
  const answers=r.sessions.find(s=>s.id===r.ownerSessionId)?.transcript??[]
  return {run:r.id,round:r.round,phase:r.phase,planPath:r.planPath,planHash:r.planHash,
    planChanged:!!r.planPath&&r.planHash!==next,order:r.stages.map(s=>[s.id,s.status,s.tasks.map(t=>[t.id,t.status])]),
    ...outcomeContext(r),...previousDecisions(r.decisions),report:excerpt(answers.findLast(x=>x.kind==='report')?.text,3000),
    delivery:proof&&{hash:proof.hash,files:proof.manifest.slice(0,40).map(f=>f.name.slice(0,200)),count:proof.manifest.length}}
}
export function leadService({db,workspaceId,root,hostId,driver,profileHash,preflight,scope,schedule,view,pinned,open}) {
  const current=session=>active(db.lead(session))
  const forRun=r=>{
    if(!r?.leadId)return null
    const lead=current(r.ownerSessionId)
    return lead?.id===r.leadId&&lead.runId===r.id?lead:null
  }
  function show(sessionId,kind,message){
    const l=current(sessionId)
    if(!l)return {lead:null,run:null,kind,message}
    const r=db.read(l.runId)
    check(l.workspaceId===workspaceId&&r?.leadId===l.id&&r.ownerSessionId===sessionId,stale)
    const {version,mode,round,runId,trial,chat}=l
    return {lead:{version,sessionId,mode,round,runId,trial,
      chat:chat&&{phase:chat.phase,reason:chat.reason}},run:view(r),kind,message}
  }
  function match(p){
    const l=current(p.sessionId)
    check((l?.runId??null)===p.runId&&(l?.version??0)===p.leadVersion,stale)
    return l
  }
  function changeState(r,state){
    const l=forRun(r)
    check(l&&state,stale)
    db.saveLead({...l,state})
  }
  async function begin(p,l,prior){
    const {sessionId,text}=p
    check(prior||/^\/workflow\s+\S/iu.test(text.trim()),'请选择 /workflow 并输入任务')
    check(!prior||terminal(prior),'上一轮仍未结束，不能并行开始下一轮')
    check(!db.list(workspaceId).some(r=>!terminal(r))&&!db.leads().some(x=>x.chat),'本项目已有工作流或总角色讨论尚未结束')
    check(!db.lead(sessionId)?.archived,'请在新的空白会话中启动工作流')
    if(!prior)check(!db.list(workspaceId).some(r=>r.sessions.some(s=>s.id===sessionId)),'不能接管工作流角色窗口')
    const trial=l?.trial??p.trial??false
    check([false,true,'terra'].includes(trial)&&(!prior||p.trial===undefined||trial===p.trial),'验收配置不符')
    const selection=prior||trial||/(?:调度员?|经理)模式|dispatcher-led/iu.test(text)?undefined:
      await driver.selection({workspaceId,sessionId})
    const input=leadPlan({text,previous:prior,selection,root,trial})
    check(!l||input.mode===l.mode,'请在新会话中选择另一种工作流模式')
    if(prior){
      const done=new Set(prior.stages.flatMap(s=>s.tasks.filter(t=>['passed','repaired','overruled'].includes(t.status)).map(t=>t.id)))
      check(!input.stages.some(s=>s.tasks.some(t=>done.has(t)))||/重新执行|重做/u.test(text),'任务与上一轮重复，请核对范围。确需重做时请明确写出“重新执行”。')
    }
    const {plan,draft,ready,actual,issues}=await preflight(input,sessionId)
    check(ready,issues.join(' · '))
    check(open(),stale)
    scope(sessionId)
    match(p)
    const r=makeRun({draft,owner:sessionId,workspaceId,plan,execution:'native',hostId,profileHash})
    const id=l?.id??randomUUID(), round=(l?.round??0)+1
    Object.assign(r,{originSessionId:sessionId,actual,round,leadId:id,rawInput:text,previousRunId:prior?.id??null})
    if(prior)r.previousSummary=summary(prior,root,r.planHash)
    const binding=pinned(r,r.mode)
    const authorize=()=>{
      check(open(),stale)
      scope(sessionId)
      match(p)
      check(!db.list(workspaceId).some(x=>!terminal(x))&&!db.leads().some(x=>x.chat),'本项目已有工作流或讨论')
      check(digest(readPlan(root,r))===r.planHash,'计划在预检期间已变化，请核对后重试')
    }
    const state=await driver.ownerState({workspaceId,sessionId,binding,expected:l?.state,bind:!prior,authorize})
    authorize()
    if(prior)lastDelivery(root,prior)
    const s=sessionFor(r)
    Object.assign(s,{native:true,id:sessionId,lastRequestId:state.lastRequestId,title:names[r.mode]})
    return {r,l:{id,workspaceId,sessionId,version:(l?.version??0)+1,runId:r.id,round,mode:r.mode,trial,state}}
  }
  const submitting=new Map()
  async function submit(p){
    const {submissionId:id,sessionId,text}=p
    check(typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id)&&typeof text==='string'&&text.trim()&&text.length<=24000,'请提供有效的提交编号与指令')
    const signature=digest([workspaceId,sessionId,p.leadVersion,p.runId,p.trial,text])
    const old=db.input(id)
    if(old){
      check(old.signature===signature,'同一提交编号不能更换指令')
      return {...show(sessionId,old.kind,old.message),acceptedRunId:old.runId}
    }
    const inflight=submitting.get(id)
    if(inflight){
      check(inflight.signature===signature,'同一提交编号不能更换指令')
      return inflight.job
    }
    const l=match(p),prior=l&&db.read(l.runId)
    const kind=intentOf(text)
    check(l||kind==='start','请选择 /workflow 并给出明确的执行范围')
    check(kind!=='clarify','请明确是讨论方案还是执行任务，并列出阶段或任务编号')
    if(kind==='status')return show(sessionId,kind,hint(prior))
    if(kind==='discussion')check(!text.trimStart().startsWith('/'),'请使用工作流指令或侧聊入口')
    check(!l?.chat||kind==='control'||kind==='exit','当前总角色讨论尚未结束，请先核对回执')
    const item={sessionId,id,signature,kind,text,at:Date.now(),runId:prior?.id}
    const job=(async()=>{
      let started
      if(kind==='start'){
        check(![...submitting.values()].some(s=>s.start),'工作流正在启动，请等待本次结果')
        started=await begin(p,l,prior)
      }
      if(kind==='exit'){
        check(terminal(prior)&&!l.chat&&!prior.actionId&&await driver.idle(sessionId),'请先结束本轮并核实在途回执')
      }
      check(open(),stale)
      scope(sessionId)
      const r=db.tx(()=>{
        let lead=match(p),run=lead&&db.read(lead.runId)
        if(started){
          lead=started.l
          run=db.create(started.r,'lead:'+id)
          item.runId=run.id
          item.message=names[run.mode]+' · 第 '+run.round+' 轮已登记'
        }else{
          lead.version++
          if(kind==='exit'){
            check(!lead.chat&&terminal(run)&&!run.actionId,stale)
            lead.archived=true
            item.message='已退出工作流模式'
          }else if(kind==='discussion'){
            check(!db.list(workspaceId).some(r=>r.id!==run.id&&!terminal(r))&&!lead.chat,'请先核对项目中的在途任务')
            check(text.length<=8000,'讨论内容过长')
            const prompt=['工作流讨论（只读）','你是'+names[run.mode]+'。只回答本次问题，禁止派工、修改文件或代替审批。不要输出工作流回执。',
              '当前状态 '+hint(run),'用户原文',text].join('\n')
            lead.chat={phase:'queued',inputId:id,id:randomUUID(),prompt,sessionId,binding:pinned(run,run.mode)}
            item.message='已登记讨论，将在当前动作结束后回答'
          }else{
            check(kind==='control'&&!terminal(run),'本轮已结束，请明确下一轮任务')
            const c=controlFromText(text)
            if(c.command==='cancel'&&lead.chat?.phase==='queued'){
              db.settleInput(lead.chat.inputId,{status:'cancelled',at:Date.now()})
              delete lead.chat
            }
            if(c.command==='instruct'){
              check(!['blocked','stopping'].includes(run.phase)&&text.length<=4000,'请先核对当前状态和补充要求')
              run=db.edit(run.id,run.version,r=>{
                r.instructions.push(text)
                return {type:'instruction',text:'已登记补充要求，下次交接时生效'}
              })
            }else{
              run=db.edit(run.id,run.version,(r,tx)=>control(r,c,tx))
            }
            item.message=run.events.at(-1).text
          }
        }
        db.saveLead(lead)
        db.receive(item)
        return run
      })
      if(started&&!prior&&driver.nameOwner){
        const topic=r.planPath?.split('/').slice(-2).join('/')||r.stages.map(s=>s.id).join('、')
        // Renaming is presentational. It cannot revoke a committed submission.
        try{await driver.nameOwner(sessionId,names[r.mode]+' · '+topic.slice(0,60))}catch{}
      }
      schedule(r,0)
      return {...show(sessionId,kind,item.message),acceptedRunId:r.id}
    })()
    submitting.set(id,{job,signature,start:kind==='start'})
    try{return await job}finally{submitting.delete(id)}
  }
  // Discussion has its own durable outbox. Never reopen a completed round to
  // ask its lead a question. A queued question waits for the step boundary.
  async function discuss(r){
    const l=forRun(r),a=l?.chat
    if(!a||r.actionId)return
    const update=fn=>db.tx(()=>{
      const lead=forRun(r)
      check(lead?.chat?.id===a.id&&lead.chat.phase===a.phase,stale)
      fn(lead)
      db.saveLead(lead)
    })
    try{
      const ownerState=l.state
      if(a.phase==='queued'){
        update(lead=>Object.assign(lead.chat,{phase:'sent',at:Date.now()}))
        await driver.send({...a,requestId:a.id,ownerState,previousRequestId:ownerState.lastRequestId,
          authorize(){scope(a.sessionId);check(open()&&forRun(r)?.chat?.id===a.id,stale)}})
        return
      }
      const got=await driver.inspect(a.sessionId,a.id,a.binding,a.prompt,ownerState)
      if(['waiting','queued','running'].includes(got.status)||got.status==='unknown'&&Date.now()-a.at<10000)return
      check(got.ownerState&&!got.interference&&['completed','failed','cancelled'].includes(got.status),'讨论回执未确认')
      update(lead=>{
        db.settleInput(a.inputId,{status:got.status,requestId:a.id,at:Date.now()})
        lead.state=got.ownerState
        delete lead.chat
      })
    }catch(e){
      db.tx(()=>{
        const lead=forRun(r)
        if(lead?.chat?.id===a.id){
          Object.assign(lead.chat,{phase:'unknown',reason:String(e.code||e.message).slice(0,200)})
          db.saveLead(lead)
        }
      })
    }
  }
  function admits(sessionId,messages){
    const l=current(sessionId)
    if(!l)return true
    const run=db.read(l.runId),out=run?.actionId&&db.load(run.actionId)
    const a=l.chat?.phase==='sent'?l.chat:out?.phase==='sent'?out.data:null
    const users=messages.filter(m=>['user','retry'].includes(m.source?.kind))
    if(!users.length)return true
    const [m]=users
    return users.length===1&&a?.sessionId===sessionId&&m.source.kind==='user'&&
      (m.source.rpcId||m.rpcId||m.id)===a.id&&m.content.every(p=>p.type==='text')&&m.content.map(p=>p.text).join('')===a.prompt
  }
  return {current,forRun,show,submit,changeState,discuss,admits,closing:()=>Array.from(submitting.values(),s=>s.job)}
}
