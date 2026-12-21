import { executionRoot } from './worktree-access.mjs'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, realpath, lstat, link, unlink, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { authorizedWorkspace } from './access.mjs'

export function planFold(onVersion) {
  let active=false, current=null, last=null, latest=0, blocked=false, wanted, commandId, startSeq, ambiguous
  function push({type,data,seq}) {
    if(type==='command/run' && data.name==='plan'){commandId=data.commandId;wanted=data.args?.trim()!=='off'}
    if(type==='command/done' && commandId===data.commandId && data.kind==='success' && wanted===false){active=false;if(last)last.revoked=true;current=null}
    if(type==='plan/mode') {
      if(!data.active){if(last)last.revoked=true;current=null}
      if(data.active && last?.revoked)last.reopened=true
      active=data.active===true
      if(current)current.active=active
    }
    if(type==='turn/start'){
      latest=data.turn
      blocked=true
      current={turn:latest,startSeq:seq,active,text:'',frames:0}
    }
    if(!current)return
    if(type==='assistant/message'&&data.turn===current.turn){
      const parts=data.message?.content
      if(Array.isArray(parts)){
        const text=parts.filter(x=>x.type==='text'&&typeof x.text==='string').map(x=>x.text).join('\n')
        // A completed native Codex item is framed by the driver. Ignore quoted
        // examples, unfinished streams, ordinary replies and trailing chatter.
        let fence=''
        const lines=[]
        for(const line of text.split('\n')){
          const mark=/^ {0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(line)
          if(fence){
            if(mark?.[1].startsWith(fence)&&/^[ \t\r]*$/u.test(mark[2]))fence=''
            lines.push('')
            continue
          }
          if(mark){fence=mark[1];lines.push('');continue}
          lines.push(line)
        }
        const visible=lines.join('\n')
        // The CLI opens and closes on separate lines. Embedded tag names
        // belong to the proposal body. Never guess between ambiguous frames.
        const starts=[], ends=[]
        let malformed=false
        for (const [n,line] of lines.entries()) {
          // Four spaces or a leading tab denotes a Markdown code sample.
          if (!/^ {0,3}<\/?proposed_plan>/u.test(line)) continue
          const marker=line.trim()
          if (marker==='<proposed_plan>') starts.push(n)
          else if (marker==='</proposed_plan>') ends.push(n)
          else if (/^<\/?proposed_plan>/u.test(marker)) malformed=true
        }
        if (starts.length || ends.length || malformed) {
          current.frames++
          current.text=''
          current.reference=false
          if (!fence && !malformed && starts.length===1 && ends.length===1 && starts[0]<ends[0]) {
            current.text=text.split('\n').slice(starts[0]+1,ends[0]).join('\n').trim()
          }
        }else if(!current.text&&visible.includes('/implementation_plan.md')){
          // A file reference is only a candidate until we verify its ownership.
          current.text=visible;current.reference=true
        }
      }
    }
    // DSH's own ExitPlanMode already includes a native approval card.
    if(type==='tool/call' && (data.name==='exit_plan_mode'||data.toolName==='exit_plan_mode')) current.native=true
    if(type==='turn/end'&&data.turn===current.turn){
      blocked=false
      if(current.active && !current.native && current.text && data.reason?.kind==='completed') {
        const markdown=current.text
        if(markdown.length<=262144) {
          startSeq=current.startSeq
          ambiguous=current.frames>1
          last={turn:current.turn,seq,markdown,reference:!!current.reference}
          onVersion?.({...last,startSeq,ambiguous})
        }
      }
      current=null
    }
  }
  return {push,details:()=>({startSeq,ambiguous,active,latest:!!last&&!blocked&&last.turn===latest}),result:()=>last&&{...last,eligible:!last.revoked&&!blocked&&last.turn===latest&&active,actionable:!last.revoked&&!last.reference&&!blocked&&last.turn===latest&&active}}
}

async function agyText(review, choice) {
  if (choice?.adapterId!=='antigravity' || !/^[a-f0-9-]{36}$/iu.test(choice.providerSessionId)) return
  const file=join(homedir(),'.gemini/antigravity-cli/brain',choice.providerSessionId,'implementation_plan.md')
  if (!review.markdown.includes(file))return
  const meta=await lstat(file)
  if (!meta.isFile()||await realpath(file)!==file||meta.uid!==process.getuid()||meta.size>262144)return
  const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const actual=await fd.stat()
    if(actual.dev!==meta.dev||actual.ino!==meta.ino)return
    return (await fd.readFile('utf8')).trim()
  } finally {await fd.close()}
}

const planHash=(id,seq,markdown)=>createHash('sha256').update(id+'\0'+seq+'\0'+markdown).digest('hex')
const planDirectory=(folder,id)=>join(folder,'plans',createHash('sha256').update(id).digest('hex').slice(0,32))

// AGY normally overwrites one native filename on revision. An old link must
// never display today's contents as yesterday's plan. A verified local copy
// is immutable and identified by the owning session, sequence and full text.
async function archivedPlan(folder,id,version) {
  const dir=planDirectory(folder,id)
  if (await realpath(dir)!==dir) return
  const names=(await readdir(dir)).filter(n=>n.startsWith('plan-'+version.turn+'-') && /^plan-\d+-[a-f0-9]{12}\.md$/u.test(n))
  if (names.length!==1) return
  const fd=await open(join(dir,names[0]),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=await fd.stat()
    if (!stat.isFile()||stat.size>1048577||stat.uid!==process.getuid()||(stat.mode&0o077)!==0)return
    const markdown=(await fd.readFile('utf8')).trim()
    if(names[0]==='plan-'+version.turn+'-'+planHash(id,version.seq,markdown).slice(0,12)+'.md')return markdown
  } finally {await fd.close()}
}

async function writePlan(folder,review,sessionId) {
  const hash=planHash(sessionId,review.seq,review.markdown)
  const directory=planDirectory(folder,sessionId)
  for(const part of [dirname(directory),directory]){
    await mkdir(part,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error})
    const stat=await lstat(part)
    if(!stat.isDirectory() || stat.uid!==process.getuid() || (stat.mode&0o077)!==0 || await realpath(part)!==part)throw Error('Plan location unavailable')
  }
  const name='plan-'+review.turn+'-'+hash.slice(0,12)+'.md'
  const path=join(directory,name), scratch=join(directory,randomUUID()+'.part')
  const fd=await open(scratch,'wx',0o600)
  try{
    try{await fd.writeFile(review.markdown+'\n');await fd.sync()}finally{await fd.close()}
    await link(scratch,path).catch(error=>{if(error.code!=='EEXIST')throw error})
  }finally{await unlink(scratch)}
  const read=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const meta=await read.stat()
    if(!meta.isFile()||meta.uid!==process.getuid()||meta.size>1048577||await read.readFile('utf8')!==review.markdown+'\n')
      throw Error('Plan copy mismatch')
  }finally{await read.close()}
  return {...review,name,path,hash}
}

// All paths and markdown originate from the owning session. Renderer arguments are IDs only.
export function planService(ctx,configured,getWorkspace,isLocal,onPulse) {
  const pulses=new Map(), records=new Map(), ongoing=new Map(), epochs=new Map()
  const projectOf=id=>configured.projects.find(p=>getWorkspace(p.workspaceId)?.sessionIds?.includes(id))
  async function authorize(id){
    const project=projectOf(id)
    const ws=project && isLocal() && await authorizedWorkspace(project,getWorkspace)
    if(!ws||!ws.sessionIds.includes(id))throw Error('Invalid project for review')
    return ws
  }
  async function scan(id,version) {
    const ws=await authorize(id)
    // rc.4 batches live writes. A read handle alone is not a barrier to
    // turn/end or the notice emitted immediately after /plan off.
    const sessions=ctx.get('sessions')
    const live=sessions?.get?.(id)
    if(live && sessions.flush)await sessions.flush(live)
    const generation=epochs.get(id)
    const versions=new Set()
    let selected
    const state=planFold(item=>{
      versions.add(item.turn)
      if (item.turn===version)selected=item
    })
    const handle=await ctx.sessionPersistence.open(id,'read',{})
    try {
      if(handle.header.id!==id||handle.header.cwd!==ws.path)throw Error('Session changed')
      for(let offset=0;offset<524288;offset+=256){
        const {events}=await handle.read(offset,256,{})
        for(const event of events) state.push(event)
        if(events.length<256)break
        if(offset===524032)throw Error('Session too long')
      }
    }finally{await handle.close()}
    if(version!==undefined && !selected)throw Error('Unknown plan version')
    const result=selected ?? state.result()
    if(!result){
      if(epochs.get(id)===generation)records.set(id,null)
      if(records.size>64)records.delete(records.keys().next().value)
      return null
    }
    if (selected) Object.assign(result,{actionable:false,eligible:false,latest:false})
    else Object.assign(result,state.details(),{versions:[...versions].filter(n=>n!==result.turn)})
    const folder=dirname(configured.importStatePath)
    if(result.reference){
      const original=result.latest && await agyText(result,ctx.get('codingNsSidechat')?.inspect(id)).catch(()=>null)
      const markdown=original || await archivedPlan(folder,id,result).catch(()=>null)
      if(!markdown)return null
      result.markdown=markdown
      result.actionable=!!original && result.eligible
    }
    if((await authorize(id)).path!==ws.path)throw Error('Workspace changed')
    const plan=await writePlan(folder,result,id)
    if(selected)return {...plan,verified:false,historical:true}
    plan.executionRoot=await executionRoot(key=>ctx.get(key),id,ws.path)
    // XML and file links are presentation only. Only a matching native record
    // can authorize this exact, still-current plan. Legacy cards remain readable.
    const proof=ctx.get('historyImport')?.crossProvider?.planProof?.(id,plan)
    plan.verified=!!proof
    plan.actionable=!!(result.actionable && proof && !proof.claim)
    if (proof?.claim) {
      const {submissionId,mode,text}=proof.claim
      plan.claim={submissionId,mode,text}
    }
    if(epochs.get(id)===generation)records.set(id,plan)
    if(records.size>64)records.delete(records.keys().next().value)
    return plan
  }
  function load(id){
    if(!ongoing.has(id)) ongoing.set(id,scan(id).finally(()=>ongoing.delete(id)))
    return ongoing.get(id)
  }
  const running=new Map(), pendingReviews=new Map()
  function publish(id,event){
    pulses.set(id,event)
    onPulse?.(id,event)
  }
  ctx.on('session/event',(session,event)=>{
    const id=session.id
    if(!event||!['turn/start','plan/mode','turn/end','approval/asked','approval/decided','question/asked','user/asked','command/done'].includes(event.type))return
    if(!projectOf(id))return
    const {type,data,seq}=event
    if(['turn/start','turn/end','plan/mode','command/done'].includes(type)){
      epochs.set(id,seq)
      records.delete(id)
    }
    if(type==='turn/start'||type==='plan/mode'||type==='command/done'){
      pendingReviews.delete(id)
      if(type==='turn/start')pulses.delete(id)
      if(type==='plan/mode'&&!data.active&&pulses.get(id)?.kind==='plan')pulses.delete(id)
      if(type==='plan/mode')running.set(id,data.active)
      return
    }
    if(type==='approval/decided'){if(pulses.get(id)?.kind==='approval')pulses.delete(id);return}
    let kind=type==='approval/asked'?'approval':'question'
    if(type==='turn/end'){
      if(data.reason?.kind!=='completed'){
        if(['failed','error'].includes(data.reason?.kind))publish(id,{kind:'failed',seq})
        else pulses.delete(id)
        return
      }
      let active=running.get(id)
      try{active=ctx.get('planMode')?.selectedActive?.(session)??active}catch{}
      kind='done'
      if(active){
        pendingReviews.set(id,seq)
        pulses.delete(id)
        setTimeout(async()=>{
          if(pendingReviews.get(id)!==seq)return
          let plan
          try{plan=await scan(id)}catch{ctx.logger.warn('Plan review unavailable. Reopen to verify.')}
          if(pendingReviews.get(id)!==seq)return
          pendingReviews.delete(id)
          publish(id,{kind:plan?.actionable&&plan.seq===seq?'plan':'done',seq})
        },300).unref?.()
        return
      }
    }
    publish(id,{kind,seq})
  },{global:true})
  return async body=>{
    if(!isLocal())throw Error('Local access only')
    if(body.action==='hub-pulses'){
      const events=Object.fromEntries([...pulses].filter(([id])=>projectOf(id)))
      // Interaction, queue and side execution may overlap a terminal event.
      // Send independent facts, never queued prompts, responses or raw errors.
      const states=Object.create(null)
      const facts=id=>states[id]??=(Object.create(null))
      const agents=ctx.get('agents')
      for(const project of configured.projects){
        for(const id of getWorkspace(project.workspaceId)?.sessionIds??[]){
          const inbox=agents?.get?.(id)?.inbox
          if(!inbox)continue
          const count=(inbox.nextTurn?.length??0)+(inbox.nextStep?.length??0)
          if(count)facts(id).queued=count
        }
      }
      try {
        const pending=ctx.get('typertGateway')?.getPendingRemoteEvents?.()??[]
        for(const {event,agentId} of pending){
          const id=String(agentId)
          if(!projectOf(id))continue
          const row=facts(id)
          if(event==='approval/request')row.approvals=(row.approvals??0)+1
          if(event==='user-questions/request')row.questions=(row.questions??0)+1
        }
      }catch{}
      const recovery={}
      const current=ctx.get('historyImport')?.crossProvider?.recovery?.()||{}
      for(const [id,state] of Object.entries(current)){
        if(!projectOf(id))continue
        for(const key of ['side','main','handoff','mainReason','sideReason','handoffReason']){
          if(typeof state[key]==='string')facts(id)[key]=state[key].slice(0,160)
        }
        if(state.side==='unknown'||state.main==='unknown')recovery[id]='unknown'
        else if(state.handoff==='blocked')recovery[id]='blocked'
        else if(state.side==='active'||state.main==='active'||state.handoff)recovery[id]='active'
      }
      try{
        for(const item of ctx.get('codingNsAutomaticReceipts')?.list?.()??[]){
          const id=item.dshSessionId
          if(!projectOf(id)||!['sending','accepted','uncertain'].includes(item.phase))continue
          if(item.phase!=='uncertain'&&agents?.get?.(id)?.status==='running')continue
          const row=facts(id)
          row.scheduled=(row.scheduled??0)+1
          // The journal may have several unresolved occurrences per task.
          // The newest stamp prevents acknowledging tomorrow's issue today.
          if(!row.scheduleAt||item.startedAt>row.scheduleAt){
            row.scheduleAt=item.startedAt
            row.scheduleReason=item.phase==='accepted'?'已接收，缺少终态':item.phase==='sending'?'发送后缺少接收确认':'自动派发结果未确认'
          }
        }
      }catch{ /* Recovery and the last terminal event remain independently usable. */ }
      return {events,recovery,states}
    }
    const id=body.sessionId
    if(typeof id!=='string'||id.length>128)throw Error('Invalid session')
    await authorize(id)
    if (!body.op) {
      if(body.version!==undefined){
        if (!Number.isSafeInteger(body.version)||body.version<0) throw Error('Invalid plan version')
        return {plan:await scan(id,body.version)}
      }
      const generation=epochs.get(id)
      const plan=body.refresh===true?await scan(id):records.has(id)?records.get(id):await load(id)
      const pending=pendingReviews.get(id)
      const changed=generation!==epochs.get(id)
      if(changed || (pending!==undefined && (plan?.seq!==pending || !plan.verified)))return {plan:null,pending:true}
      return {plan}
    }
    const {op,submissionId,mode,feedback}=body
    if (!['claim','verify','check'].includes(op) || typeof submissionId!=='string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(submissionId)) throw Error('Invalid plan submission')
    const plan=await scan(id)
    const gate=ctx.get('historyImport')?.crossProvider
    const agent=ctx.get('agents')?.get?.(id)
    const inbox=agent?.inbox
    const prompts=ctx.get('typertGateway')?.getPendingRemoteEvents?.()??[]
    if (prompts.some(p=>String(p.agentId)===id && ['approval/request','user-questions/request'].includes(p.event)))
      throw Error('请先处理当前会话的待确认事项。')
    if (!plan?.verified || !plan.latest || plan.reopened || !gate || agent?.status==='running' ||
      inbox?.nextTurn?.length) throw Error('Plan changed')
    const active=ctx.get('planMode')?.selectedActive?.(agent?.session)??plan.active
    // rc.4 injects exactly one non-waking context notice on /plan off.
    // It must travel with the execution prompt. Never remove it or permit a
    // queued user message, another notification or an unclaimed transition.
    if (inbox?.nextStep?.length) {
      const [notice]=inbox.nextStep
      const expected='The user switched this session back to the default mode.'
      if (inbox.nextStep.length!==1 || active || op==='claim' || plan.claim?.mode!=='execute' ||
        plan.claim.submissionId!==submissionId || notice?.role!=='user' ||
        notice.source?.kind!=='plan-mode' || notice.source.form!=='notice' ||
        notice.source.summary!==expected || notice.content?.length!==1 ||
        notice.content[0]?.type!=='text' || notice.content[0].text!==expected) throw Error('Plan changed')
    }
    const live=agent?.session?.snapshotEvents?.()
    if (Array.isArray(live)) {
      const tail=live.findLast(e=>e.type==='turn/start'||e.type==='turn/end')
      if (tail?.type!=='turn/end'||tail.seq!==plan.seq||tail.data?.turn!==plan.turn ||
        live.some(e=>e.seq>tail.seq&&['user/message','approval/asked','question/asked'].includes(e.type))) throw Error('Plan changed')
    }
    if (op==='claim') {
      if (plan.hash!==body.hash || !plan.actionable || !active || !['execute','revise'].includes(mode)) throw Error('Stale plan')
      if (mode==='revise' && (typeof feedback!=='string'||!feedback.trim()||feedback.length>16000||feedback.includes('\0'))) throw Error('Invalid feedback')
      const text=mode==='execute'?'请执行我刚刚确认的上一版计划。计划文件为 '+plan.path+'。'
        :'请继续保持 Plan 模式，按以下要求修改计划。\n'+feedback.trim()
      const receipt=gate.planProof(id,plan,{submissionId,mode,text})
      if (receipt?.claim?.submissionId!==submissionId) throw Error('Plan claim failed')
      records.delete(id)
      return {claim:{submissionId,mode,text},active}
    }
    const claim=gate.planProof(id,plan)?.claim
    if (!claim||claim.submissionId!==submissionId) throw Error('Invalid plan claim')
    const committed=claim.mode==='execute' ? !active && !plan.active && !!plan.revoked : active && plan.active && !plan.revoked
    if (op==='check') return body.afterExit ? {active,committed} : {active}
    if (claim.text!==body.text || !committed) throw Error('Invalid plan dispatch')
    return {authorized:true}
  }
}
