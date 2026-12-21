/**
 * The owner route supplies the authenticated project, workspace and session.
 * No execution path is accepted from a UI request. When bound, a changed
 * checkout is an error and can never select the main workspace by default.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { git,repository,privateDir,check,fail,oid,safeString,sha,stale } from './git-runtime.mjs'
import { fingerprint,scopeKey,store,saveCapture,retained } from './git-data.mjs'
import { snapshot,refs,diff,lines,ensureSnapshot } from './git-snapshot.mjs'
import { worktreeList,createTree,attachTree,integrate,parkTree } from './git-worktree.mjs'
import { writable,stage,revert,commit,log,push } from './git-actions.mjs'

const publicError = error => {
  if (typeof error?.code==='string' && /^git-[a-z-]+$/.test(error.code)) throw error
  fail('unavailable','无法核对工作树、仓库或存储目录。请检查权限及原始路径。')
}
const pending = new Map()
function serial(key,task) {
  const active=(pending.get(key)??Promise.resolve()).then(task,task)
  pending.set(key,active)
  return active.finally(()=>{if(pending.get(key)===active)pending.delete(key)}).catch(publicError)
}

export function createGitService(options) {
  const {directory}=options
  const db=store(directory)
  const authorize=(root,cwd)=>repository(root,cwd)
  async function inspectPending(scope) {
    const item=db.get(scope.sessionId)
    if(!item?.pending)return null
    try {
      const target=item.candidate
      check(item.key===scopeKey(scope) && target?.created && item.proof && target.sessionId===scope.sessionId)
      const repo=await authorize(scope.root,target.cwd)
      stale(await fingerprint(scope.root,target.cwd,repo.gitDir)===item.proof)
      const tip=await refs(repo)
      stale(tip.head===target.baseCommit && tip.branch===target.branch)
      const current=db.get(scope.sessionId)
      stale(current?.pending && current.proof===item.proof)
      return db.save(scope,{...target,fingerprint:item.proof})
    } catch {fail('binding','工作树创建结果未确认，请先核对原目录、仓库与分支。')}
  }
  async function binding(scope,allowArchived) {
    const saved=db.get(scope.sessionId)
    if(!saved)return null
    if(saved.pending)return inspectPending(scope)
    check(saved.key===scopeKey(scope),'binding','工作树创建未确认或项目身份已变化，已暂停。')
    check(allowArchived || !saved.archived,'archived','任务工作树已归档，请先恢复。')
    try {
      const repo=await authorize(scope.root,saved.cwd)
      check(saved.fingerprint===await fingerprint(scope.root,saved.cwd,repo.gitDir) &&
        (await refs(repo)).branch===saved.branch)
    } catch {fail('binding','工作树被移动、替换或切换分支。请恢复原目录及分支后继续。')}
    return saved
  }

  async function setup(scope,item,cwd) {
    const root=scope.root
    const info=await authorize(root,cwd)
    const stamp=await fingerprint(root,cwd,info.gitDir)
    const key=sha(JSON.stringify([scopeKey(scope),stamp,cwd]))
    const dir=await privateDir(join(directory,key))
    const folder='snapshot-'+randomUUID()
    const objects=await privateDir(join(dir,folder))
    return {...info,scope,managed:item,key,folder,objects,dir,stamp,authorize:path=>authorize(root,path)}
  }
  const cleanup=async repo=>{
    if(repo && !repo.keep)await rm(repo.objects,{recursive:true,force:true})
  }

  async function run(scope,body,capture=false) {
    check(scope && typeof body?.op==='string')
    scopeKey(scope)
    const {op}=body
    const saved=await binding(scope,true)
    if(saved?.archived)check(['status','worktrees','recover'].includes(op),'archived','工作树已归档，请先恢复。')
    const active=saved&&!saved.archived?saved:null
    const cwd=active?.cwd??scope.root
    check(!scope.cwd || scope.cwd===cwd,'binding','执行目录与任务记录不一致。')
    const repo=await setup(scope,active,cwd)
    let main, lock
    try {
      const records=db.trees(scope.root)
      const save=async record=>{
        const valid=await authorize(scope.root,record.cwd)
        const fingerprintValue=await fingerprint(scope.root,record.cwd,valid.gitDir)
        return db.save(scope,{...record,fingerprint:fingerprintValue})
      }
      if(op==='worktrees')return await worktreeList(repo,records)
      if(op==='log')return log(repo,body)
      const state=await snapshot(repo)
      const history=db.history(repo.key)
      repo.alternates=retained(repo,history)
      if(capture) {
        lock=db.lock(scope.root)
        return await saveCapture(repo,state,body.turn,body.phase,db)
      }
      if(op==='diff')return await diff(repo,state,body,history)
      let target
      if(op==='status'||op==='integrate') {
        if(active){
          main=await setup(scope,null,scope.root)
          target=await snapshot(main)
        } else target=state
      }
      if(op==='status'){
        const branches=lines(await git(cwd,['for-each-ref','--format=%(refname:strip=2)%00%(objectname)','refs/heads']))
        const branchTips=Object.fromEntries(branches.map(row=>row.split('\0')))
        const remotes=lines(await git(cwd,['remote'])).filter(safeString)
        return {
          cwd,branch:state.branch,head:state.head,tree:state.tree,version:state.version,
          baseCommit:saved?.baseCommit??history.baseline?.head??scope.baseCommit??state.head,
          baseBranch:saved?.baseBranch??state.branch,managed:!!saved,archived:!!saved?.archived,
          bindingId:saved?.id,created:!!saved?.created,dirty:state.dirty,files:state.files,
          branches:Object.keys(branchTips),branchTips,remotes,
          main:{branch:target.branch,head:target.head,dirty:target.dirty,version:target.version},
          turns:history.turns.map(row=>({turn:row.turn,before:!!row.before,after:!!row.after,
            at:row.after?.at??row.before?.at})),recoveries:db.available(repo.key),
        }
      }
      if(op==='push-preview')return await push(repo,state,body,options)
      check(['stage','unstage','revert','restore','create','attach','archive','recover','integrate','commit','push'].includes(op))
      stale(body.version===state.version)
      lock=db.lock(scope.root)
      await writable(repo)
      stale((await binding(scope,true))?.id===saved?.id)
      stale(await fingerprint(scope.root,cwd,repo.gitDir)===repo.stamp)
      if(['create','attach'].includes(op)){
        check(!saved,'ownership','此任务已绑定工作树。')
        db.begin(scope)
        repo.recordIntent=(candidate,proof)=>db.save(scope,{pending:true,candidate,proof})
        try {
          await ensureSnapshot(repo,state)
          return op==='create'?await createTree(repo,body,save):await attachTree(repo,records,body.id,save)
        } catch(error) {
          if(!repo.mutating)db.dropPending(scope)
          throw error
        }
      }
      if(op==='stage'||op==='unstage')return await stage(repo,state,body)
      if(op==='revert'||op==='restore')return await revert(repo,state,body,db)
      if(op==='commit')return await commit(repo,state,body)
      if(op==='push')return await push(repo,state,body,options)
      if(op==='archive'||op==='recover')return await parkTree(repo,state,records,body,save)
      check(main,'ownership','只能接回独立工作树。')
      await writable(main)
      return await integrate(repo,state,main,target,body)
    } finally {
      await lock?.()
      await cleanup(main)
      await cleanup(repo)
    }
  }
  return {
    hasBinding:sessionId=>!!db.get(sessionId),
    hasEvidence:scope=>db.hasEvidence(scope),
    evidence:scope=>db.evidence(scope),
    // Identity comparison only. Execution always goes through validate().
    worktreePath(sessionId) {
      const saved=typeof sessionId==='string'?db.get(sessionId):null
      return saved && !saved.pending && !saved.archived ? saved.cwd : null
    },
    inspectPending:scope=>inspectPending(scope).catch(publicError),
    getBinding:scope=>binding(scope,true).catch(publicError),
    validate:scope=>binding(scope,false).catch(publicError),
    run:(scope,body)=>serial(scope.root,()=>run(scope,body)),
    capture:(scope,{turn,phase})=>serial(scope.root,()=>run(scope,{op:'capture',turn,phase},true)),
    close:()=>db.close(),
  }
}
