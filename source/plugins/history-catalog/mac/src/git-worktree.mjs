import { randomUUID } from 'node:crypto'
import { writeFile, readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { branchName, check, exactDir, fail, git, oid, optionalStat, privateDir, safeString, sha, stale } from './git-runtime.mjs'
import { fingerprint } from './git-data.mjs'
import { ensureSnapshot, gitHash, nul, refs } from './git-snapshot.mjs'

const managedDir = repo => join(repo.root,'.dsh','worktrees')
const destination = (repo,id,archived=false) => join(managedDir(repo),(archived?'parked-':'dsh-')+id)
const ownership = (repo,item) => item?.sessionId===repo.scope.sessionId
const isAncestor = async (cwd,from,to) => (await git(cwd,['merge-base','--is-ancestor',from,to],{allow:[1]})).code===0

async function prepare(repo) {
  const parent=join(repo.root,'.dsh')
  if(await optionalStat(parent)) await exactDir(parent)
  else await privateDir(parent)
  const worktrees=managedDir(repo)
  check(!(await git(repo.root,['ls-files','-z','--','.dsh/worktrees'])),'tracked','受控目录已被仓库跟踪。')
  const exists=await optionalStat(worktrees)
  await privateDir(worktrees)
  const ignore=join(worktrees,'.gitignore')
  if(!exists)await writeFile(ignore,'*\n',{mode:0o600,flag:'wx'})
  check((await lstat(ignore)).isFile() && await readFile(ignore,'utf8')==='*\n','storage','工作树专用目录已改变。')
  check((await git(repo.root,['check-ignore','-q','--','.dsh/worktrees/.gitignore'],{allow:[1]})).code===0,
    'storage','工作树目录未被主项目忽略。')
}

export async function worktreeList(repo,records) {
  const data=await git(repo.root,['worktree','list','--porcelain','-z'])
  const items=[]
  for(const block of data.split('\0\0').filter(Boolean)) {
    const fields=block.split('\0')
    const get=key=>fields.find(line=>line.startsWith(key+' '))?.slice(key.length+1)
    const cwd=get('worktree'),commit=get('HEAD'),branch=get('branch')?.replace(/^refs\/heads\//,'')??null
    const main=cwd===repo.root
    const managed=records.find(r=>r.cwd===cwd)
    const owned=managed && ownership(repo,managed)
    const candidate=!managed && !!cwd && cwd.startsWith(repo.root+'/') && !cwd.startsWith(managedDir(repo)+'/') && !!branch
    let allowed=main||owned||candidate
    let dirty=null, proof
    if(allowed && (main || await optionalStat(cwd))) {
      try {
        const known = main ? repo : await repo.authorize(cwd)
        proof=await fingerprint(repo.root,cwd,known.gitDir)
        dirty=!!(await git(known.cwd,['status','--porcelain=v1','-z','--untracked-files=normal']))
      } catch { allowed=false /* Missing, moved or unverified trees are not clean. */ }
    }
    const attachable=!!(candidate && dirty===false && !fields.some(f=>/^(locked|prunable)(?: |$)/.test(f)))
    items.push({
      id:main?'main':managed?.id??sha(JSON.stringify([cwd,branch,commit,proof])), ...(allowed?{cwd}:{}), branch,commit,main,
      managed:!!managed,owned:!!owned,attachable,archived:!!managed?.archived,baseCommit:managed?.baseCommit,
      locked:fields.some(f=>/^locked(?: |$)/.test(f)),prunable:fields.some(f=>/^prunable(?: |$)/.test(f)),dirty,
    })
  }
  return {items}
}

export async function createTree(repo,body,save) {
  const branch=branchName(body.branch)
  const previous=await refs({...repo,cwd:repo.root})
  const base=body.baseCommit??previous.head
  const baseBranch=body.baseBranch ? branchName(body.baseBranch) : previous.branch
  check(oid(base),'base','基准提交必须是完整哈希。')
  if(body.baseBranch) stale(await gitHash(repo.root,['rev-parse','--verify','refs/heads/'+baseBranch])===base)
  check(!!(await git(repo.root,['branch','--format=%(refname)','--contains',base])).trim(),'base','基准提交不属于此仓库的本地分支。')
  check((await git(repo.root,['show-ref','--verify','--quiet','refs/heads/'+branch],{allow:[1]})).code===1,
    'branch','此分支已存在，请使用新的独立分支。')
  await prepare(repo)
  const id=randomUUID(), cwd=destination(repo,id)
  check(!await optionalStat(cwd))
  const record={id,cwd,branch,baseBranch,created:true,commit:base,baseCommit:base,sessionId:repo.scope.sessionId,archived:false}
  stale((await refs({...repo,cwd:repo.root})).head===previous.head)
  repo.recordIntent(record)
  repo.mutating=true
  await git(repo.root,['worktree','add','--quiet','--no-track','-b',branch,'--',cwd,base],{timeout:90000})
  const checked=await repo.authorize(cwd)
  const current=await refs(checked)
  stale(current.head===base && current.branch===branch)
  repo.recordIntent(record,await fingerprint(repo.root,cwd,checked.gitDir))
  await save(record)
  return {ok:true,id,cwd,branch,managed:true,commit:base,baseCommit:base}
}

// Archive by moving and locking, never deleting a worktree or its refs.
// A locked parked copy remains independently recoverable with native Git.
export async function parkTree(repo,state,records,body,save) {
  const restore=body.op==='recover'
  const item=records.find(r=>restore?r.id===body.id:r.cwd===repo.cwd)
  check(item?.created && ownership(repo,item) && item.archived===restore,'ownership','仅能操作此任务创建的工作树。')
  const row=(await worktreeList(repo,records)).items.find(i=>i.id===item.id)
  check(row?.owned && row.locked===restore && row.dirty===false && !row.prunable &&
    row.branch===item.branch,'dirty','工作树有改动、锁定或分支已变化，已停止。')
  check(item.cwd===destination(repo,item.id,restore))
  if(restore) stale(item.commit===row.commit)
  else {
    stale(state.head===row.commit && repo.cwd===item.cwd)
    const main=await refs({...repo,cwd:repo.root})
    check(await isAncestor(repo.root,row.commit,main.head),'unmerged','请先将工作树提交接回主项目。')
  }
  await prepare(repo)
  const cwd=destination(repo,item.id,!restore)
  check(!await optionalStat(cwd),'collision','目标工作树目录已存在。')
  await ensureSnapshot(repo,state)
  if(restore) await git(repo.root,['worktree','unlock',item.cwd])
  try {
    await git(repo.root,['worktree','move','--',item.cwd,cwd])
    if(!restore)await git(repo.root,['worktree','lock','--reason','DSH archived',cwd])
    const updated={...item,archived:!restore,cwd,commit:row.commit}
    await save(updated)
  } catch (error) {
    // A failed move (e.g. submodules) must not turn a parked tree into a
    // prunable tree. Never use --force and never remove the original.
    if(restore && await optionalStat(item.cwd))
      await git(repo.root,['worktree','lock','--reason','DSH archived',item.cwd]).catch(()=>{})
    throw error
  }
  return {ok:true,id:item.id,archived:!restore,cwd,branch:item.branch,commit:row.commit,baseCommit:item.baseCommit}
}

export async function integrate(repo,state,main,target,body) {
  check(repo.managed && !repo.managed.archived && ownership(repo,repo.managed) &&
    state.branch===repo.managed.branch,'ownership','仅支持把当前任务工作树接回主项目。')
  check(['ff','patch'].includes(body.mode))
  stale(target.branch && target.branch===branchName(body.targetBranch) && target.version===body.mainVersion)
  check(!target.dirty && !state.dirty,'dirty','两边都需先提交或处理未提交改动。')
  const base=repo.managed.baseCommit
  check(oid(base) && await isAncestor(main.cwd,base,state.head) && await isAncestor(main.cwd,base,target.head),
    'base','原工作树基准已改变。')
  const ff=body.mode==='ff'
  if(ff)check(await isAncestor(main.cwd,target.head,state.head),'conflict','分支已分叉，无法快进。')
  const paths=nul(await git(main.cwd,['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',ff?target.head:base,state.head,'--']))
  check(paths.length>0 || (ff && target.head!==state.head),'empty','没有可接回的变更。')
  check(paths.every(path=>safeString(path) && !/^\.dsh\/worktrees(?:\/|$)/i.test(path)),
    'path','变更涉及受保护目录。')
  const patch=ff?null:await git(main.cwd,['diff','--no-ext-diff','--no-textconv','--full-index','--binary',
    '--no-renames',base,state.head,'--'],{raw:true})
  if(!ff) {
    // Check the complete patch first. No three-way fallback, .rej files,
    // partial application, automatic merge commits or ignored file removal.
    const checked=await git(main.cwd,['apply','--index','--whitespace=nowarn','--check','-'],{input:patch,allow:[1,128]})
    check(checked.code===0,'conflict','补丁与主项目冲突，请在原项目手动处理。')
  }
  await ensureSnapshot(repo,state)
  await ensureSnapshot(main,target)
  if(ff) await git(main.cwd,['merge','--ff-only','--no-overwrite-ignore','--no-stat','--no-edit',state.head])
  else await git(main.cwd,['apply','--index','--whitespace=nowarn','-'],{input:patch})
  const current=await refs(main)
  stale(current.branch===target.branch && current.head===(ff?state.head:target.head))
  return {ok:true,mode:body.mode,head:current.head,staged:!ff}
}

export async function attachTree(repo,records,id,save) {
  const list=await worktreeList(repo,records)
  const row=list.items.find(r=>r.id===id)
  check(row?.attachable && !row.main && !row.managed && !row.locked && !row.prunable && !row.dirty,
    'ownership','此工作树已占用、未提交、锁定或不在授权范围。')
  const selected=await repo.authorize(row.cwd)
  const {branch,head}=await refs(selected)
  const proof=await fingerprint(repo.root,row.cwd,selected.gitDir)
  stale(branch && row.commit===head && row.branch===branch && sha(JSON.stringify([row.cwd,branch,head,proof]))===id)
  const record={id,cwd:row.cwd,branch,baseBranch:branch,commit:head,baseCommit:head,created:false,
    sessionId:repo.scope.sessionId,archived:false}
  await save(record)
  return {ok:true,id,cwd:row.cwd,branch,managed:true,commit:head,baseCommit:head}
}
