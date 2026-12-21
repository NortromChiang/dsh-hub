import {createHash} from 'node:crypto'
import {authorizedWorkspace} from './access.mjs'
import {openPrivateHistoryStore} from './catalog.mjs'

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu
function check(ok){if(!ok)throw Error('Unverified submission')}
const rejection=new Set(['session/agent-busy','session/attachment-invalid','session/model-unavailable',
  'session/not-found','session/invalid-time-zone','gateway/bad-request'])

// A request receipt proves admission only. Even a removed prompt remains
// admitted; no part of recovery requeues, executes or infers completion.
export async function findAdmission(persistence,ws,id,rpcId,signal){
  const handle=await persistence.open(id,'read',{signal})
  try{
    check(handle.header.id===id&&handle.header.cwd===ws.path)
    let found
    const seen=new Set()
    for(let i=0;i<524288;i+=256){
      signal?.throwIfAborted()
      const {events}=await handle.read(i,256,{signal})
      for(const {seq,type,data} of events){
        if(type==='session/end-seed'&&data.inherited===true){found=undefined;continue}
        const added=type==='agent/inbox/spliced'?data.inserted:type==='user/message'?[data]:[]
        for(const msg of added??[]){
          if(!msg.id||seen.has(msg.id))continue
          seen.add(msg.id)
          if(['user','retry'].includes(msg.source?.kind)&&msg.source.rpcId===rpcId)found={id:msg.id,seq}
        }
      }
      if(events.length<256)return found
    }
    throw Error('Incomplete submission log')
  }finally{await handle.close()}
}

export function submissionService({file,projects,getWorkspace,isLocal,persistence,importer,catalog,prompt,
  receipt,verifyPlan,verifyReview,acknowledge,allowDispatch}){
  const db=openPrivateHistoryStore(file)
  db.exec(`
    PRAGMA synchronous=FULL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS submissions(
      id TEXT PRIMARY KEY, slot TEXT NOT NULL UNIQUE, project TEXT NOT NULL, workspace TEXT NOT NULL,
      host TEXT NOT NULL, entry TEXT, session TEXT, identity TEXT NOT NULL, content TEXT, digest TEXT NOT NULL,
      phase TEXT NOT NULL, rev INTEGER NOT NULL, stamp INTEGER NOT NULL, updated INTEGER NOT NULL,
      message TEXT, activity TEXT, admission INTEGER);
    CREATE INDEX IF NOT EXISTS submissions_session ON submissions(session,updated);
  `)
  const byId=db.prepare('SELECT * FROM submissions WHERE id=?')
  const byEntry=db.prepare('SELECT * FROM submissions WHERE slot=?')
  const bySession=db.prepare("SELECT * FROM submissions WHERE session=? ORDER BY (phase!='accepted') DESC,updated DESC LIMIT 1")
  const active=new Set()
  const projectFor=id=>projects.find(p=>getWorkspace(p.workspaceId)?.sessionIds?.includes(id))
  function reconnect(id){
    // The importer and this journal have separate transactions. Repair only
    // an exact, ready owner binding left by a crash between the two commits.
    const p=projectFor(id),link=importer.sideScope?.(id)
    if(!p||!link||p.projectId!==link.projectId)return
    const r=byEntry.get(hash([p.hostId,p.projectId,p.workspaceId,'first',link.entryKey]))
    if(r&&!r.session&&!active.has(r.id)&&r.phase==='prepared')
      db.prepare("UPDATE submissions SET session=?,rev=rev+1 WHERE id=? AND session IS NULL AND phase='prepared'").run(id,r.id)
  }
  async function checkRow(r) {
    const p=projects.find(x=>x.projectId===r.project)
    check(p&&isLocal()&&p.hostId===r.host&&p.workspaceId===r.workspace)
    const ws=await authorizedWorkspace(p,getWorkspace)
    check(ws&&(!r.session||ws.sessionIds.includes(r.session)))
    if(r.entry){
      check(await identity(p,r.entry)===r.identity)
      if(r.session){
        const linked=await importer.resolveBoundSource({projectId:p.projectId,entryKey:r.entry})
        check(linked?.link?.sessionId===r.session&&linked.link.cwd===ws.path)
      }
    }else check(hash([p.hostId,p.workspaceId,ws.path,r.session])===r.identity)
    return ws
  }
  async function identity(p,entryKey){
    const {record:r,project,taskOwner}=await catalog.resolveImport({projectId:p.projectId,entryKey})
    check(r?.accountScope&&r.hostId===p.hostId&&r.entryKey===entryKey&&r.cwd===p.roots[0]&&
      project.workspaceId===p.workspaceId&&taskOwner?.()?.taskRole!=='side')
    return hash([r.hostId,r.storeId,r.accountScope,r.nativeId,r.cwd,r.entryKey])
  }
  function view(row,b){
    const result={state:row.phase==='sending'&&!active.has(row.id)?'uncertain':row.phase,
      sessionId:row.session||undefined,submissionId:row.id,revision:row.rev,updated:row.updated}
    if (row.content!==null)result.text=row.content
    if (b.text!=null&&row.digest!==hash(b.text))result.conflict=true
    if (row.entry)result.first=true
    if(row.activity)result.executionId=row.activity
    return result
  }
  function accepted(row,witness){
    const proof=receipt?.(row.session,{rpcId:row.id,dshMessageId:witness?.id})
    db.prepare(`UPDATE submissions SET phase='accepted',content=NULL,message=coalesce(?,message),
      admission=coalesce(?,admission),activity=coalesce(?,activity),updated=?,rev=rev+1
      WHERE id=? AND phase IN ('sending','uncertain','accepted')`)
      .run(witness?.id??null,witness?.seq??null,proof?.requestId??null,Date.now(),row.id)
    acknowledge?.(row.session,row.id)
  }
  async function inspect(r,b,signal){
    const ws=await checkRow(r)
    if(r.session&&['uncertain','sending'].includes(r.phase)&&!active.has(r.id)){
      const found=await findAdmission(persistence,ws,r.session,r.id,signal)
      if(found)accepted(r,found)
    }
    const latest=byId.get(r.id)
    await checkRow(latest)
    return view(latest,b)
  }
  async function request(b,signal){
    check(isLocal()&&['first','inspect','resume','discard','plan','review'].includes(b.op))
    const first=b.op==='first', plan=b.op==='plan',review=b.op==='review'
    const entry=b.entryKey??null
    const p=entry?projects.find(x=>x.projectId===b.projectId):projectFor(b.sessionId)
    check(p&&(!entry||(/^[a-f0-9]{64}$/u.test(entry)&&p.workspaceId===b.workspaceId)))
    const ws=await authorizedWorkspace(p,getWorkspace)
    check(ws&&(!b.sessionId||ws.sessionIds.includes(b.sessionId)))
    if(b.submissionId!==undefined)check(uuid.test(b.submissionId))
    const slot=hash([p.hostId,p.projectId,p.workspaceId,entry?'first':review?'review':'plan',entry??b.submissionId])
    if(b.op==='inspect'||b.op==='discard'||b.op==='resume'){
      if(b.sessionId)reconnect(b.sessionId)
      const r=b.submissionId?byId.get(b.submissionId):entry?byEntry.get(slot):bySession.get(b.sessionId)
      if(!r)return {state:'empty'}
      if(b.sessionId&&!b.submissionId&&r.phase==='accepted')return {state:'empty'}
      check(r.project===p.projectId&&(!b.sessionId||r.session===b.sessionId)&&(!entry||r.entry===entry))
      await checkRow(r)
      if(b.op==='inspect'||!r.entry||active.has(r.id)||r.rev!==b.revision||!['rejected','prepared'].includes(r.phase))
        return inspect(r,b,signal)
      if(b.op==='discard'){
        check(db.prepare("DELETE FROM submissions WHERE id=? AND rev=? AND phase IN ('prepared','rejected')").run(r.id,b.revision).changes===1)
        return {state:'empty'}
      }
      return dispatch(r,b,signal)
    }
    check(uuid.test(b.submissionId)&&typeof b.text==='string'&&b.text.trim()&&b.text.length<=524288&&!b.text.includes('\0'))
    if(first)check(entry&&!b.sessionId&&!/^\/btw(?:\s|$)/iu.test(b.text.trim()))
    if(review)check(!entry&&b.sessionId&&await verifyReview?.(b))
    if(plan)check(!entry&&b.sessionId&&await verifyPlan?.(b))
    const key=first?await identity(p,entry):hash([p.hostId,p.workspaceId,ws.path,b.sessionId])
    const time=Date.now()
    const inserted=db.prepare(`INSERT OR IGNORE INTO submissions
      (id,slot,project,workspace,host,entry,session,identity,content,digest,phase,rev,stamp,updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,'prepared',1,?,?)`)
      .run(b.submissionId,slot,p.projectId,p.workspaceId,p.hostId,entry,b.sessionId??null,key,b.text,hash(b.text),time,time)
    const row=byEntry.get(slot)
    check(row&&row.identity===key)
    if(!inserted.changes){
      if((plan||review)&&row.digest===hash(b.text)&&b.revision===row.rev&&['prepared','rejected'].includes(row.phase))
        return dispatch(row,b,signal)
      return inspect(row,b,signal)
    }
    return dispatch(row,b,signal)
  }
  async function dispatch(row,b,signal){
    if(active.has(row.id))return view(row,b)
    active.add(row.id)
    try{
      if(row.entry&&!row.session){
        const args={projectId:row.project,entryKeys:[row.entry],signal}
        const {results:[item]}=await importer.importBatch(args)
        check(item?.sessionId&&item.mode==='continue'&&item.entryKey===row.entry&&['existing','imported','ready'].includes(item.status))
        check(db.prepare("UPDATE submissions SET session=?,updated=? WHERE id=? AND rev=? AND session IS NULL")
          .run(item.sessionId,Date.now(),row.id,row.rev).changes===1)
        row=byId.get(row.id)
      }
      await checkRow(row)
      if(allowDispatch)check(await allowDispatch(row.session,row.entry))
      if(b.op==="plan")check(await verifyPlan?.(b))
      if(b.op==="review")check(await verifyReview?.(b))
      signal?.throwIfAborted()
      const start=db.prepare(`UPDATE submissions SET phase='sending',updated=?,rev=rev+1
        WHERE id=? AND rev=? AND phase IN ('prepared','rejected')`).run(Date.now(),row.id,row.rev)
      if(!start.changes)return view(byId.get(row.id),b)
      try {
        const ack=await prompt({sessionId:row.session,requestId:row.id,mode:'queue',
          content:[{type:'text',text:row.content}],clientTimeZone:b.zone||Intl.DateTimeFormat().resolvedOptions().timeZone},signal)
        if(ack?.accepted!==true)throw Error('Unconfirmed admission')
        accepted(row)
      }catch(error){
        // Only a documented, definitive rejection may be retried. A read
        // error, load cancellation, or lost response leaves the original id.
        db.prepare("UPDATE submissions SET phase=?,updated=?,rev=rev+1 WHERE id=? AND phase='sending'")
          .run(rejection.has(error?.code)?'rejected':'uncertain',Date.now(),row.id)
      }
    }catch{
      const updated=byId.get(row.id)
      if(!updated)throw Error('Submission changed')
      if(updated.phase==='prepared')db.prepare("UPDATE submissions SET rev=rev+1 WHERE id=? AND rev=?").run(row.id,updated.rev)
    }finally{active.delete(row.id)}
    return inspect(byId.get(row.id),b,signal)
  }
  function observe(id,event) {
    const messages=event.type==='agent/inbox/spliced'?event.data.inserted:event.type==='user/message'?[event.data]:[]
    for(const message of messages??[]){
      const key=message?.source?.rpcId
      if(!key||!['user','retry'].includes(message.source.kind))continue
      const row=byId.get(key)
      if(row?.session===id&&['sending','uncertain','accepted'].includes(row.phase))
        accepted(row,{id:message.id,seq:event.seq})
    }
  }
  return {request,observe,
    pending:()=>{
      if(db.prepare("SELECT 1 FROM submissions WHERE session IS NULL AND phase='prepared' LIMIT 1").get())
        for(const p of projects)for(const id of getWorkspace(p.workspaceId)?.sessionIds??[])reconnect(id)
      return db.prepare("SELECT session,entry,project,id,phase,stamp FROM submissions WHERE phase!='accepted'").all()
      .map(r=>({...r,phase:r.phase==='sending'&&!active.has(r.id)?'uncertain':r.phase}))},
    close(){db.close()}}
}
