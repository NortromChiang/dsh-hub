import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

// A command item ID is distinct from the response's call_id. The latter
// pairs a call with its output (possibly an interruption), never an exit.
export const isCommandId = id => typeof id === 'string' &&
  /^exec-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(id)

// As with the counter reader, bind to the creator-verified inode. Header
// streaming may have closed the original file descriptor.
// The complete last turn, including any late exits, must fit this snapshot.
export async function commandExits(path, info, { threadId, turnId, cwd, ids, reported }) {
  if (!Array.isArray(ids) || !ids.length || ids.length>100 || ids.some(id=>!isCommandId(id)) ||
      new Set(ids).size!==ids.length) return false
  const size=Math.min(info.size,4*1024*1024)
  const buf=Buffer.alloc(size)
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const same=stat=>stat.isFile() && info.dev===stat.dev && info.ino===stat.ino && info.uid===stat.uid &&
      info.size===stat.size && info.mtimeMs===stat.mtimeMs
    if (!same(await file.stat()) || (await file.read(buf,0,size,info.size-size)).bytesRead!==size ||
        buf[size-1]!==10 || !same(await file.stat())) return false
  } finally { await file.close() }
  const lines=buf.toString('utf8',info.size>size ? buf.indexOf(10)+1 : 0,size-1).split('\n')
  const pending=new Set(ids), calls=new Map()
  let start, context=false, user=false, interrupted=false, lastStart=0, lastExit=0
  for (const line of lines) {
    // Skip older turns without examining their conversation bodies.
    if (!start && !line.includes('"task_started"')) continue
    const {type,payload:p}=JSON.parse(line)
    if (type==='event_msg' && p.type==='task_started') {
      if (start) return false
      if (p.turn_id!==turnId) continue
      if (p.root_turn_id!==turnId || !Number.isSafeInteger(p.started_at) || p.started_at<=0) return false
      start=p.started_at
      continue
    }
    if (!start) continue
    if ((p.turn_id && p.turn_id!==turnId) || (p.thread_id && p.thread_id!==threadId)) return false
    if (type==='turn_context' && p.turn_id===turnId && p.cwd===cwd && !context && !interrupted) {
      context=true
    } else if (type==='token_usage_record' || type==='event_msg' && p.type==='token_count') {
      continue
    } else if (type==='response_item' && !interrupted) {
      if (['message','reasoning'].includes(p.type)) continue
      if ((p.type==='custom_tool_call' && p.name==='exec') ||
          (p.type==='function_call' && p.name==='exec_command')) {
        if (!user || typeof p.call_id!=='string' || !p.call_id || calls.has(p.call_id)) return false
        calls.set(p.call_id,p.type+'_output')
      } else if (p.type && calls.get(p.call_id)===p.type) {
        // Output is not an exit witness. Only check the structural pairing.
        calls.set(p.call_id,null)
      } else return false
    } else if (type==='event_msg' && p.type==='turn_aborted' && p.reason==='interrupted' &&
        p.turn_id===turnId && p.root_turn_id===turnId && p.started_at===start && !interrupted && user &&
        Number.isSafeInteger(p.completed_at) && p.completed_at>=start) {
      interrupted=p.completed_at
    } else if (type==='event_msg' && p.type==='item_completed' && p.thread_id===threadId && p.turn_id===turnId) {
      const item=p.item
      if (!interrupted && item.type==='UserMessage' && context && !user) {user=true; continue}
      if (!interrupted && ['AgentMessage','Reasoning','Plan'].includes(item.type)) continue
      if (!user || item.type!=='CommandExecution' || item.source!=='unified_exec_startup' ||
          !pending.delete(item.id) || item.cwd!==pathToFileURL(cwd).href ||
          (reported?.has(item.id) && reported.get(item.id)!==item.exit_code) ||
          !Number.isSafeInteger(p.started_at_ms) || !Number.isSafeInteger(p.completed_at_ms) ||
          p.started_at_ms<start*1000 || p.completed_at_ms<p.started_at_ms ||
          !Number.isSafeInteger(item.exit_code) || item.status!==(item.exit_code===0?'completed':'failed')) return false
      lastStart=Math.max(lastStart,p.started_at_ms)
      lastExit=Math.max(lastExit,p.completed_at_ms)
    } else return false
  }
  return interrupted && Math.floor(lastStart/1000)<=interrupted && !pending.size &&
    calls.size===ids.length && [...calls.values()].every(v=>v===null)
    ? lastExit : false
}
