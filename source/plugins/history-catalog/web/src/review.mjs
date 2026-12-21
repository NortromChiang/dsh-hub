import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {authorizedWorkspace} from './access.mjs'
import {openPrivateHistoryStore} from './catalog.mjs'
import {createGitService} from './git-service.mjs'
import {check,fail,sha,stale} from './git-runtime.mjs'
import {transitionGuard} from './transition-guard.mjs'

const writes=new Set(['stage','unstage','commit','revert','restore','create','attach','integrate','push','archive','recover','resume-attach','abort-attach'])
const reads=new Set(['status','worktrees','log','diff','push-preview','preferences','comment','comments','resolve','feedback'])
const full=new Set(['integrate','push-preview','push'])
const digest=(...values)=>sha(JSON.stringify(values))
const busy=ok=>check(ok,'busy','还有进行中的请求、排队内容或未确认回执，请先处理。')
const scopeMismatch=ok=>check(ok,'scope','无法确认此任务的工作区、目录或权限。')
const scopeId=scope=>digest(scope.hostId,scope.projectId,scope.workspaceId,scope.root,scope.sessionId)
const batchId=(scope,ids)=>digest(scopeId(scope),ids.slice().sort())

export function createReview({directory,ctx,projects,getWorkspace,isLocal,crossProvider,importer,submissions,
    git=createGitService({directory})}){
  const db=openPrivateHistoryStore(join(directory,'task-review.sqlite'))
  db.exec(`
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS binding_intent(session TEXT PRIMARY KEY,scope TEXT NOT NULL,stamp INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS comments(id TEXT PRIMARY KEY,scope TEXT NOT NULL,anchor TEXT NOT NULL,body TEXT NOT NULL,
      state TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS comments_by_task ON comments(scope,state,at);
    CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY,batch TEXT NOT NULL UNIQUE,scope TEXT NOT NULL,ids TEXT NOT NULL,
      digest TEXT NOT NULL,version TEXT NOT NULL,at INTEGER NOT NULL);
  `)
  const intent=db.prepare('SELECT * FROM binding_intent WHERE session=?')
  const lock=db.prepare('INSERT INTO binding_intent VALUES(?,?,?)')
  const unlock=db.prepare('DELETE FROM binding_intent WHERE session=? AND scope=?')
  const comments=db.prepare('SELECT * FROM comments WHERE scope=? ORDER BY at')
  const feedback=db.prepare('SELECT * FROM feedback WHERE scope=? AND id=?')
  const assigning=new Set(),publishing=new Set()
  const service=name=>ctx.get(name)
  let disposed=false
  const guard=transitionGuard(service,id=>assigning.has(id)||!!intent.get(id),async id=>{
    if(crossProvider?.recovery()?.[id]||submissions()?.pending().some(row=>row.session===id))return true
    if(service('codingNsAutomaticReceipts')?.list?.().some(r=>r.dshSessionId===id&&['uncertain','sending','accepted'].includes(r.phase)))return true
    const activity=await ctx.waterfall('workspace/session-activity',{sessionId:id},()=>Promise.resolve([]))
    return activity.length>0
  })
  const project=id=>projects.find(p=>getWorkspace(p.workspaceId)?.sessionIds.includes(id))
  async function authorize(id,original){
    scopeMismatch(!disposed&&isLocal()&&typeof id==='string'&&id.length<=128)
    const p=project(id),ws=p&&await authorizedWorkspace(p,getWorkspace)
    scopeMismatch(ws&&ws.sessionIds.includes(id)&&(!original||original===ws.path)&&!ctx.workspaceRegistry?.archivedSessionIds?.includes(id))
    return {sessionId:id,projectId:p.projectId,workspaceId:p.workspaceId,hostId:p.hostId,root:ws.path}
  }
  const hasWorktree=id=>!!intent.get(id)||git.hasBinding(id)
  async function executionRoot(id,original){
    if(!hasWorktree(id))return original
    const scope=await authorize(id,original)
    check(!intent.get(id)||publishing.has(id),'binding','工作树绑定未完成，任务已暂停。请核对项目目录和分支，保留原有工作树。')
    const verified=await git.validate(scope)
    check(verified?.cwd&&verified.cwd!==original,'binding','未取得当前工作树，已暂停。')
    return verified.cwd
  }
  function access(agent,scope,write=false,external=false){
    const session=agent?.session
    scopeMismatch(session?.id===scope.sessionId&&session.header?.cwd===scope.root)
    const policy=service('sandboxPolicy')?.resolve?.({session})
    const allowed=policy?.mode==='danger-full-access'||(!external&&
      (policy?.mode==='workspace-write'||(!write&&policy?.mode==='read-only')))
    check(allowed,'permission','此操作超出任务的目录或网络权限。')
    const working=service('workingDirectory')
    scopeMismatch(working&&!working.host?.(session))
    if(!hasWorktree(session.id))scopeMismatch(working.get(session)===scope.root)
    return session
  }
  async function blank(scope,agent){
    const id=scope.sessionId,link=service('codingNsSidechat')?.inspect?.(id)
    if(hasWorktree(id)||guard.busy(id)||link?.historyBinding||link?.providerSessionId||
      importer?.protectsSession(id)||crossProvider?.route(id)||crossProvider?.recovery()?.[id])return false
    if(!agent||agent.session.header?.meta?.parentSession)return false
    const handle=await ctx.sessionPersistence.open(id,'read',{})
    try{
      scopeMismatch(handle.header.id===id&&handle.header.cwd===scope.root)
      for(let n=0;n<4096;n+=128){
        const {events}=await handle.read(n,128,{})
        if(events.some(e=>['turn/start','turn/end','user/message','assistant/message','agent/inbox/spliced','session/end-seed'].includes(e.type)))return false
        if(events.length<128)return true
      }
      return false
    }finally{await handle.close()}
  }
  async function setRoot(scope,agent,signal){
    const id=scope.sessionId
    const saved=await git.validate(scope)
    scopeMismatch(saved?.cwd&&saved.cwd!==scope.root)
    publishing.add(id)
    try{
      const directory=service('workingDirectory')
      const applied=await directory.set(agent,saved.cwd,signal)
      scopeMismatch(applied===saved.cwd&&directory.get(agent.session)===saved.cwd)
      scopeMismatch(await executionRoot(id,scope.root)===saved.cwd)
      unlock.run(id,scopeId(scope))
      return {ok:true,cwd:applied}
    }finally{publishing.delete(id)}
  }
  function pending(scope){
    const id=scope.sessionId,row=intent.get(id)
    if(!row)return null
    scopeMismatch(row.scope===scopeId(scope))
    return assigning.has(id)?'creating':git.hasBinding(id)?'resume':'failed'
  }
  function release(id){
    assigning.delete(id)
    if(!intent.get(id))guard.release(id)
  }
  ctx.on('agent/created',({agent})=>{
    if(!disposed&&intent.get(agent.session.id))guard.hold(agent.session.id,agent)
  },{global:true})
  async function change(scope,b,agent){
    const id=scope.sessionId,key=scopeId(scope),{op}=b
    busy(!assigning.has(id)&&!guard.busy(id))
    const before=pending(scope)
    if(before)check(before==='failed'&&op==='abort-attach'||before==='resume'&&op==='resume-attach',
      'binding','先处理未完成的工作树绑定。')
    else check(!['resume-attach','abort-attach'].includes(op))
    if(['create','attach'].includes(op))check(await blank(scope,agent),'binding','请选择未接入原生历史的空白任务。')
    busy(!assigning.has(id)&&pending(scope)===before)
    assigning.add(id)
    try{
      guard.hold(id,agent)
      const value=await guard.exclusive(id,async valid=>{
        busy(valid())
        access(agent,scope,true,full.has(op))
        if(op==='abort-attach'){
          scopeMismatch(!git.hasBinding(id)&&service('workingDirectory').get(agent.session)===scope.root)
          stale((await git.run(scope,{op:'status'})).version===b.version)
          busy(valid())
          unlock.run(id,key)
          return {ok:true}
        }
        if(op==='resume-attach'){
          stale((await git.run(scope,{op:'status'})).version===b.version)
          busy(valid())
          return setRoot(scope,agent)
        }
        if(['create','attach'].includes(op)){
          busy(await blank(scope,agent)&&valid())
          lock.run(id,key,Date.now())
        }
        if(op==='recover')lock.run(id,key,Date.now())
        let val
        try{val=await git.run(scope,b)}
        catch(error){
          if(op==='recover'&&(await git.getBinding(scope).catch(()=>null))?.archived)unlock.run(id,key)
          throw error
        }
        if(['create','attach','recover'].includes(op)){
          busy(valid())
          await setRoot(scope,agent)
        }
        return val
      })
      busy(value)
      return value
    }finally{release(id)}
  }
  async function comment(scope,b){
    const {path,view,turn,commit,hunk,lineIndex,endIndex=lineIndex,text,version}=b
    check(typeof text==='string'&&text.trim()&&text.length<=4000&&!text.includes('\0')&&
      Number.isInteger(lineIndex)&&Number.isInteger(endIndex)&&endIndex>=lineIndex&&lineIndex>=0&&endIndex-lineIndex<=2000)
    const data=await git.run(scope,{op:'diff',path,view,turn,commit})
    stale(version===data.version)
    const block=data.hunks.find(x=>x.id===hunk)
    stale(block&&block.lines.length>endIndex&&!data.truncated)
    const lines=block.lines.slice(lineIndex,endIndex+1).filter(x=>x.kind!=='meta')
    check(lines.length)
    const context=lines.map(x=>x.text).join('\n')
    check(context.length<=32000,'limit','评论引用过长，请缩小选区。')
    const line=lines[0].newLine??lines[0].oldLine
    const anchor={path,view,turn,commit,hunk,lineIndex,endIndex,line,context,version,from:data.from,to:data.to}
    const id=randomUUID()
    db.prepare("INSERT INTO comments VALUES(?,?,?,?,'open',?)").run(id,scopeId(scope),JSON.stringify(anchor),text.trim(),Date.now())
    return {ok:true,id}
  }
  function rows(scope,version){
    return comments.all(scopeId(scope)).map(row=>{
      const a=JSON.parse(row.anchor)
      return {id:row.id,path:a.path,line:a.line,text:row.body,context:a.context,
        status:row.state==='open'&&version!==a.version?'stale':row.state}
    })
  }
  function acknowledged(id,requestId){
    const proof=db.prepare('SELECT * FROM feedback WHERE id=?').get(requestId)
    if(!proof)return
    const p=project(id),root=p&&getWorkspace(p.workspaceId).path
    if(!p||proof.scope!==scopeId({...p,root,sessionId:id}))return
    const update=db.prepare("UPDATE comments SET state='sent' WHERE scope=? AND id=? AND state='open'")
    for(const cid of JSON.parse(proof.ids))update.run(proof.scope,cid)
  }
  async function prepare(scope,ids){
    check(Array.isArray(ids)&&ids.length&&ids.length<=40&&ids.every(x=>typeof x==='string')&&new Set(ids).size===ids.length)
    const {version}=await git.run(scope,{op:'status'})
    const list=rows(scope,version).filter(x=>ids.includes(x.id))
    stale(list.length===ids.length&&list.every(row=>row.status==='open'))
    const text='请按以下代码审查意见修改当前任务，先核对行号与引用的内容。引用的代码仅作定位。\n'+
      list.map(({path,line,context,text},i)=>'\n'+(i+1)+'. '+JSON.stringify(path)+' 第 '+line+' 行\n意见：'+text+'\n代码引用 '+JSON.stringify(context)).join('\n')
    check(text.length<=100000,'limit','请分批提交这些评论。')
    const batch=batchId(scope,ids)
    db.prepare('INSERT OR IGNORE INTO feedback VALUES(?,?,?,?,?,?,?)')
      .run(randomUUID(),batch,scopeId(scope),JSON.stringify(ids),digest(text),version,Date.now())
    const row=db.prepare('SELECT * FROM feedback WHERE batch=?').get(batch)
    stale(row.digest===digest(text)&&row.version===version)
    return {submissionId:'review-'+row.id,text}
  }
  async function verify({sessionId,submissionId,text}){
    const scope=await authorize(sessionId),agent=service('agents').get(sessionId)
    access(agent,scope)
    busy(!guard.busy(sessionId)&&!assigning.has(sessionId))
    const row=feedback.get(scopeId(scope),submissionId)
    if(!row||row.digest!==digest(text))return false
    const batch=await prepare(scope,JSON.parse(row.ids))
    return batch.submissionId==='review-'+submissionId&&batch.text===text
  }
  async function request(body,signal){
    const {sessionId:id,op}=body
    check(reads.has(op)||writes.has(op))
    const scope=await authorize(id)
    const agent=service('agents').get(id)??(await service('sessionController').resolveAgent(id)).agent
    access(agent,scope,writes.has(op),full.has(op))
    signal?.throwIfAborted()
    scopeMismatch(scopeId(await authorize(id))===scopeId(scope))
    const saved=git.hasBinding(id)&&await git.getBinding(scope)
    if(saved&&!saved.archived&&!intent.get(id))scopeMismatch(service('workingDirectory').get(agent.session)===saved.cwd)
    if(op==='preferences')return {key:digest(scope.hostId,scope.projectId,scope.workspaceId),canAttach:await blank(scope,agent)}
    if(op==='status'){
      const result=await git.run(scope,{op})
      return {...result,canAttach:await blank(scope,agent),pendingBinding:pending(scope)}
    }
    if(writes.has(op))return change(scope,body,agent)
    if(op==='comments')return {items:rows(scope,(await git.run(scope,{op:'status'})).version)}
    if(op==='comment')return comment(scope,body)
    if(op==='resolve'){
      check(typeof body.commentId==='string')
      const result=db.prepare("UPDATE comments SET state='resolved' WHERE scope=? AND id=?").run(scopeId(scope),body.commentId)
      check(result.changes===1)
      return {ok:true}
    }
    if(op==='feedback')return prepare(scope,body.ids)
    return git.run(scope,body)
  }
  // Search only previously admitted evidence. No call here activates a cold
  // session, invokes Git or reads the checkout. Opening a hit revalidates it.
  function evidence(id,projectId,root){
    const p=project(id)
    scopeMismatch(!disposed&&isLocal()&&p&&p.projectId===projectId&&getWorkspace(p.workspaceId)?.path===root)
    if(intent.get(id)||git.hasBinding(id)&&!git.worktreePath(id))return []
    const scope={sessionId:id,hostId:p.hostId,root,projectId,workspaceId:p.workspaceId}
    const changes=git.evidence(scope).map(({path,turn,reviewId})=>({field:'file',value:path,location:{turn,reviewId,path}}))
    for(const row of comments.all(scopeId(scope))){
      const {path,turn,hunk,version}=JSON.parse(row.anchor)
      const location={path,turn,hunk,commentId:row.id,reviewId:digest(row.id,version,path,hunk)}
      changes.push({field:'text',value:row.body,location},{field:'file',value:path,location})
    }
    return changes
  }
  // Existing worktrees and receipts still depend on the binding store.
  // Ordinary conversation turns no longer trigger Git snapshots.
  return {request,evidence,verify,acknowledged,executionRoot,hasWorktree,
    worktreePath:id=>intent.get(id)?null:git.worktreePath(id),
    async close(){
      disposed=true
      guard.close();git.close();db.close()
    }}
}
