import { constants, lstatSync, realpathSync } from 'node:fs'
import { open, realpath, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// Only discovery calls. Never treat a general JS tool, shell or script as
// finished because an RPC was cancelled. Do not persist JS or its arguments.
export function desktopGetter(code) {
  return typeof code==='string' && code.length<512 &&
    /^\s*(?:(?:var|let|const)\s+[A-Za-z_$][\w$]*\s*=\s*)?await\s+cua\.(?:getState\(\)|getApp\((['"])[\w. -]{1,160}\1\))\s*;?\s*$/u.test(code)
}
export function getterId(chunk) {
  if(chunk.toolName!=='cua_repl.js'||!/^call_[\w-]{1,128}$/u.test(chunk.callId))return
  try { if(desktopGetter(JSON.parse(chunk.input).code))return chunk.callId } catch {}
}
async function snapshot(path,info,limit,tail=false){
  if(await realpath(path)!==path)return
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const first=info??await file.stat()
    const same=s=>s.isFile()&&s.uid===process.getuid()&&s.ino===first.ino&&s.dev===first.dev&&
      s.size===first.size&&s.mtimeMs===first.mtimeMs
    if(!same(await file.stat())||!first.size||(!tail&&first.size>limit))return
    const bytes=Buffer.alloc(Math.min(limit,first.size))
    if((await file.read(bytes,0,bytes.length,first.size-bytes.length)).bytesRead!==bytes.length||
        bytes.at(-1)!==10||!same(await file.stat()))return
    return bytes.toString('utf8',first.size>limit?bytes.indexOf(10)+1:0,bytes.length-1).split('\n').map(JSON.parse)
  }finally{await file.close()}
}
export async function desktopAbort(path,info,thread,turn,call){
  const rows=await snapshot(path,info,1024*1024,true)
  const end=rows?.at(-1)
  if(end?.type!=='event_msg'||end.payload.type!=='turn_aborted'||end.payload.reason!=='interrupted'||
      end.payload.turn_id!==turn||end.payload.root_turn_id!==turn)return
  const index=rows.findLastIndex(e=>e.type==='response_item'&&e.payload.type==='function_call')
  if(index<0)return
  const item=rows[index].payload
  if(item.internal_chat_message_metadata_passthrough?.turn_id!==turn||item.call_id!==call||item.namespace!=='mcp__cua_repl'||item.name!=='js'||
      !desktopGetter(JSON.parse(item.arguments).code))return
  let found=false
  for(const {type,payload:p} of rows.slice(index+1,-1)){
    if(p.thread_id&&p.thread_id!==thread||p.turn_id&&p.turn_id!==turn)return
    if(type==='token_usage_record'||type==='event_msg'&&p.type==='token_count')continue
    if(type==='response_item'&&p.type==='message'&&p.role==='developer'&&found)continue
    if(found||type!=='response_item'||p.type!=='function_call_output'||p.call_id!==call||
       !/^aborted by user after [0-9]+(?:\.[0-9]+)?s$/u.test(p.output)||
       p.internal_chat_message_metadata_passthrough?.turn_id!==turn)return
    found=true
  }
  if(found)return call
}

// Validate the actual Plan transition inside the dispatch. Text alone,
// user cancellation outside Plan and the Host end alone are insufficient.
const planServer=run=>'dsp_'+createHash('sha256').update(run.taskId).digest('hex').slice(0,16)
export function planExitTracker(run){
  let active=false,started=false,cmd=false,off=false,user,ended=false,invalid=false
  const calls=new Map(),results=new Set()
  return {
    feed({seq,type,data:d}){
      if(ended||invalid)return
      if(seq<run.dshStartSeq){if(type==='plan/mode')active=d.active===true;return}
      if(seq===run.dshStartSeq){
        started=active&&type==='turn/start'&&d.turn===run.dshTurn
        return
      }
      if(!started)return
      if(type==='turn/start')invalid=true
      if(type==='user/message'&&d.source?.kind==='user'){
        if(user||d.id!==run.dshMessageId||d.content?.length!==1||d.content[0].type!=='text')invalid=true
        else user=d.content[0].text?.trim()
      }
      if(type==='command/run'&&d.name==='plan'){
        if(cmd||!user||d.source?.kind!=='user'||d.args?.trim()!=='off')invalid=true
        cmd=true
      }
      if(type==='plan/mode'){
        if(off||!cmd||d.active!==false)invalid=true
        off=true
      }
      if(type==='tool/call'){
        if(off||d.turn!==run.dshTurn||!d.callId||calls.has(d.callId)||calls.size>=100||d.name!=='call_mcp_tool')invalid=true
        try{
          const arg=JSON.parse(d.arguments)
          if(arg.ServerName!==planServer(run)||arg.ToolName!=='read_only_command'||typeof arg.Arguments?.command!=='string')invalid=true
          calls.set(d.callId,arg.Arguments.command)
        }catch{invalid=true}
      }
      if(type==='tool/result'){
        const id=d.message?.toolCallId
        if(!calls.has(id)||results.has(id)||d.error||d.message?.isError||d.turn!==run.dshTurn)invalid=true
        results.add(id)
      }
      if(type==='turn/end'){
        ended=true
        if(d.turn!==run.dshTurn||d.reason?.kind!=='error'||d.reason.error?.code!=='ABORTED')invalid=true
      }
    },
    result(){if(started&&user&&off&&ended&&!invalid&&calls.size===results.size)return {user,commands:[...calls.values()]}}
  }
}
export async function stoppedPlanTranscript(home,run,{user,commands}){
  if(!/^[a-f0-9-]{36}$/u.test(run.nativeSessionId)||!Number.isSafeInteger(run.startedAt)||!Number.isSafeInteger(run.lastObservedAt))return false
  const root=join(home,'.gemini','antigravity-cli','brain',run.nativeSessionId,'.system_generated')
  const children=await readdir(join(root,'subagents')).catch(e=>{if(e.code==='ENOENT')return [];throw e})
  if(children.length)return false
  const rows=await snapshot(join(root,'logs','transcript.jsonl'),null,16*1024*1024)
  const index=rows?.findLastIndex(r=>r.type==='USER_INPUT')
  if(!(index>=0))return false
  const current=rows.slice(index)
  const prompt=current[0].content?.split('\n</USER_REQUEST>')[0]
  const marker='调查完成后给出计划，等待用户确认。\n\n'
  const offset=prompt?.indexOf(marker)
  if(!prompt?.startsWith('<USER_REQUEST>\n/plan ')||offset<0||prompt.slice(offset+marker.length).trim()!==user||
     JSON.parse(prompt.split('\n')[2]).ServerName!==planServer(run))return false
  let n=0,done=0
  for(const r of current){
    const at=Date.parse(r.created_at)
    if(!(at>=run.startedAt-1000&&at<=run.lastObservedAt+1000)||r.status!=='DONE'||
      !['USER_INPUT','SYSTEM_MESSAGE','PLANNER_RESPONSE','GENERIC'].includes(r.type))return false
    if(r.type==='GENERIC'&&++done>n)return false
    for(const c of r.tool_calls??[]){
      if(c.name!=='call_mcp_tool'||JSON.parse(c.args.ServerName)!==planServer(run)||JSON.parse(c.args.ToolName)!=='read_only_command'||
         n>=commands.length||JSON.parse(c.args.Arguments).command!==commands[n++])return false
    }
  }
  return done===n&&n===commands.length
}

// Match the interrupted dispatch even if a subsequent, rejected retry
// has become the last Host turn. The native latest turn must still match.
export function desktopStopTracker(run) {
  let active=false,user=false,called=false,failed=false,ended=false,invalid=false
  return {
    feed({seq,type,data:d}){
      if(ended||invalid||seq<run.dshStartSeq)return
      if(type==='turn/start'){
        if(active||seq!==run.dshStartSeq||d.turn!==run.dshTurn)invalid=true
        active=true
      }
      if(!active)return
      if(type==='user/message'&&d.id===run.dshMessageId)user=true
      if(type==='tool/call'&&d.callId===run.desktopGetter){
        if(called||!user||d.turn!==run.dshTurn||getterId({callId:d.callId,input:d.arguments,toolName:d.name})!==d.callId)invalid=true
        called=true
      }
      if(type==='tool/result'&&d.message?.toolCallId===run.desktopGetter){
        if(failed||!called||d.turn!==run.dshTurn||!d.message.isError)invalid=true
        failed=true
      }
      if(type==='turn/end'){
        ended=true
        if(d.turn!==run.dshTurn||d.reason?.kind!=='aborted')invalid=true
      }
    },
    result:()=>!!(run.dshMessageId&&Number.isSafeInteger(run.dshTurn)&&active&&ended&&failed&&!invalid)
  }
}

// UX27 exposes an immutable automatic journal view. Keep the original
// deduplication key and only close the exact interrupted occurrence in its
// existing private DB. Never turn a cancellation into a successful delivery.
export function closeInterruptedSchedule(path,rows,run){
  if(!path||run?.role!=='main'||run.adapterId!=='codex'||!run.accepted||!run.authoritative||
    run.conflict||run.nativeOutcome!=='cancel'||run.status!=='cancel'||run.openTools||!run.nativeTurnId||
    !run.dshMessageId||!Number.isSafeInteger(run.dshTurn)||!run.nativeSessionId)return 0
  const matching=rows.filter(r=>r.phase==='uncertain'&&r.eventKind==='schedule'&&r.hostId===run.hostId&&
    r.dshSessionId===run.taskId&&r.dshMessageId===run.dshMessageId&&r.dshTurn===run.dshTurn&&
    r.nativeTurnId===run.nativeTurnId&&r.nativeSessionId===run.nativeSessionId&&r.adapterId===run.adapterId)
  if(!matching.length)return 0
  const f=lstatSync(path)
  if(realpathSync(path)!==path||!f.isFile()||f.nlink!==1||f.uid!==process.getuid()||(f.mode&0o077))return 0
  const db=new DatabaseSync(path)
  try{
    db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE')
    const update=db.prepare("UPDATE automatic_turns SET phase='cancel' WHERE phase='uncertain' AND key=? AND batch=? AND dshSessionId=? AND hostId=? AND adapterId=? AND nativeSessionId=? AND dshMessageId=? AND dshTurn=? AND nativeTurnId=? AND eventKind='schedule' AND occurrence=? AND eventId=? AND promptDigest=?")
    for(const r of matching)if(update.run(r.key,r.batch,r.dshSessionId,r.hostId,r.adapterId,r.nativeSessionId,
        r.dshMessageId,r.dshTurn,r.nativeTurnId,r.occurrence,r.eventId,r.promptDigest).changes!==1)throw Error('Schedule receipt changed')
    db.exec('COMMIT')
    return matching.length
  }finally{db.close()}
}

// ACP does not expose a native turn ID. A previously completed receipt
// additionally needs an idle owned thread and exactly one matching input
// window. A cancelled, empty planner response proves no delivery.
export async function agyWorkflow(home,target,run,empty){
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(run.nativeSessionId))return false
  const file=join(home,'.gemini','antigravity-cli','brain',run.nativeSessionId,'.system_generated','logs','transcript.jsonl')
  const rows=await snapshot(file,null,32*1024*1024)
  const index=rows?.findLastIndex(r=>r.type==='USER_INPUT')
  if(!(index>=0)||rows[index].status!=='DONE')return false
  const start=run.startedAt-1000,end=run.completedAt+1000,last=rows.at(-1)
  if(rows.slice(0,index).some(r=>r.type==='USER_INPUT'&&!(Date.parse(r.created_at)<start)))return false
  if(rows.slice(index).some(r=>!(Date.parse(r.created_at)>=start&&Date.parse(r.created_at)<=end)))return false
  return last.type==='PLANNER_RESPONSE'&&!last.tool_calls?.length&&
    (last.model===run.model||target.effortId&&last.model===run.model+'-'+target.effortId)&&
    (last.status==='DONE'||last.status==='CANCELED'&&empty&&!last.content)
}

// The native last-turn anchor and the DSH stream are independent. A response
// to the outer exec/wait is only structural pairing, never a process exit.
export async function codexWorkflow(path,info,{event,view,effort}){
  const rows=await snapshot(path,info,48*1024*1024,true)
  const index=rows?.findLastIndex(r=>r.type==='event_msg'&&r.payload.type==='task_started')
  if(!(index>=0))return false
  const start=rows[index].payload,turn=event.nativeTurnId,thread=event.nativeSessionId
  if(start.turn_id!==turn||start.root_turn_id!==turn||!Number.isSafeInteger(start.started_at)||
     start.started_at*1000<event.startedAt-1000)return false
  const pending=new Map(view.calls),seen=new Set(),outer=new Map()
  let context=false,user=false,complete=false
  for(const {type,payload:p} of rows.slice(index+1)){
    if(p.turn_id&&p.turn_id!==turn||p.thread_id&&p.thread_id!==thread||p.root_turn_id&&p.root_turn_id!==turn)return false
    if(type==='token_usage_record'||type==='event_msg'&&p.type==='token_count')continue
    if(complete)return false
    if(type==='world_state'||type==='event_msg'&&p.type==='thread_settings_applied')continue
    if(type==='turn_context'){
      if(context||p.turn_id!==turn||p.cwd!==event.executionRoot||p.model!==event.model||effort&&p.effort!==effort)return false
      context=true
    }else if(type==='response_item'){
      if(['message','reasoning','additional_tools'].includes(p.type))continue
      if(p.type==='custom_tool_call'&&p.name==='exec'||p.type==='function_call'&&p.name==='wait'){
        if(!user||!p.call_id||outer.has(p.call_id))return false
        outer.set(p.call_id,p.type+'_output')
      }else if(p.type&&outer.get(p.call_id)===p.type)outer.set(p.call_id,null)
      else return false
    }else if(type==='event_msg'&&p.type==='item_completed'&&p.turn_id===turn&&p.thread_id===thread){
      const item=p.item
      if(item.type==='UserMessage'&&context&&!user){user=true;continue}
      if(!user)return false
      if(['AgentMessage','Reasoning','Plan'].includes(item.type))continue
      const name=item.server+'.'+item.tool
      if(item.type!=='McpToolCall'||!['dsh_plan_readonly.read_only_command','dsh_collaboration.dsh_collaborate'].includes(name)||
        !item.id||seen.has(item.id)||!['completed','failed'].includes(item.status)||
        pending.has(item.id)&&pending.get(item.id)!==name)return false
      seen.add(item.id)
      pending.delete(item.id)
    }else if(type==='event_msg'&&p.type==='task_complete'&&user&&p.turn_id===turn&&p.root_turn_id===turn&&
      p.started_at===start.started_at&&Number.isSafeInteger(p.completed_at)&&p.completed_at>=start.started_at&&
      p.completed_at*1000<=event.lastObservedAt+1000&&p.last_agent_message?.trim()===view.answer)complete=true
    else return false
  }
  if(event.openRead)pending.delete(event.openRead.callId)
  return complete&&!pending.size&&[...outer.values()].every(value=>value===null)
}
