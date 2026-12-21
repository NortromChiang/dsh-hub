import { copyFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { git, oid, sha, check, stale, optionalStat, fileName, inspectFile, MAX_FILE } from './git-runtime.mjs'

export const lines = data => data.split('\n').filter(Boolean)
export const nul = data => data.split('\0').filter(Boolean)
export const gitHash = async (cwd,args,env) => {
  const result=(await git(cwd,args,env)).trim()
  check(oid(result),'repository','无法核对 Git 对象。')
  return result
}

export async function refs(repo) {
  const head = await gitHash(repo.cwd, ['rev-parse','--verify','HEAD^{commit}'])
  const result=await git(repo.cwd,['symbolic-ref','-q','--short','HEAD'],{allow:[1]})
  return {head,branch:result.code===0?result.output.trim():null}
}

export async function indexDigest(index) {
  return (await optionalStat(index)) ? sha(await readFile(index)) : 'missing'
}
export async function scratch(repo,copy,work) {
  const file=join(repo.dir,'index-'+randomUUID())
  try {
    if (copy && await optionalStat(repo.index)) await copyFile(repo.index,file)
    return await work(file)
  } finally {
    await rm(file,{force:true})
    await rm(file+'.lock',{force:true})
  }
}
const numLimit=2500, byteLimit=48*1024*1024
// Only materialize changed regular files. Unchanged repository objects are
// borrowed read-only via the alternate object directory. No stash, refs or
// index writes occur in the project on a status/round/diff request.
export async function snapshot(repo) {
  const {cwd,common,objects,index}=repo
  const {head,branch}=await refs(repo)
  const indexHash=await indexDigest(index)
  const rows=nul(await git(cwd,['status','--porcelain=v1','-z','--no-renames','--untracked-files=all',
    '--ignore-submodules=none'],{max:3*1024*1024}))
  check(rows.length<=numLimit,'limit','改动文件超过 2500 个，请先缩小工作区范围。')
  const files=[], changed=[]
  let total=0
  for(const row of rows) {
    const status=row.slice(0,2)
    // Git reports a pre-existing nested worktree as an untracked directory.
    // Never read or stage its files as part of the main task.
    if(status==='??' && row.endsWith('/')){
      const child=fileName(row.slice(3,-1))
      const tree=await repo.authorize(join(cwd,child))
      check(tree.common===common,'nested','嵌套仓库不属于当前项目。')
      continue
    }
    const path=fileName(row.slice(3))
    check(row[2]===' ' && !/U|AA|DD/.test(status),'conflict','存在未解决的冲突，请先在原工作区处理。')
    const untracked=status==='??', staged=!untracked && status[0]!==' ', unstaged=status[1]!==' '
    const file={path,status,staged,unstaged,untracked}
    files.push(file)
    if (!unstaged) continue
    const {st}=await inspectFile(cwd,path)
    check(!st||st.isFile(),'special','改动包含链接、子模块或特殊文件，无法安全生成快照。')
    total+=st?.size??0
    check((st?.size??0)<=MAX_FILE && total<=byteLimit,'limit','单个改动超过 8 MiB 或总改动超过 48 MiB，未生成不完整快照。')
    changed.push(path)
  }
  const env={common,objects}
  const {tree,work}=await scratch(repo,true,async index=>{
    const shadow={...env,index}
    const tree=await gitHash(cwd,['write-tree'],shadow)
    if(!changed.length)return {tree,work:tree}
    await git(cwd,['update-index','--add','--remove','-z','--stdin'],{
      ...shadow,input:changed.join('\0')+'\0'})
    return {tree,work:await gitHash(cwd,['write-tree'],shadow)}
  })
  const latest=await refs(repo)
  stale(head===latest.head && branch===latest.branch && indexHash===await indexDigest(index))
  const version=sha(JSON.stringify([repo.key,cwd,branch,head,tree,work,indexHash,files]))
  return {head,branch,version,tree,work,indexHash,files,dirty:files.length!==0}
}

export async function ensureSnapshot(repo,previous) {
  stale((await snapshot(repo)).version===previous.version)
}

const diffArgs = ['diff','--no-ext-diff','--no-textconv','--no-renames','--no-color','--ignore-submodules=none']
const viewEnv = repo => ({common:repo.common,objects:repo.objects,alternates:repo.alternates})
export async function diffFiles(repo,from,to) {
  const env=viewEnv(repo)
  const names=nul(await git(repo.cwd,[...diffArgs,'--name-status','-z',from,to,'--'],env))
  const counts=nul(await git(repo.cwd,[...diffArgs,'--numstat','-z',from,to,'--'],env))
  check(counts.length<=numLimit,'limit','变更文件过多，无法完整展示。')
  check(names.length===counts.length*2)
  const files=counts.map((row,i)=>{
    const [added,removed,path]=row.split('\t')
    check(names[i*2+1]===path)
    const binary=added==='-'||removed==='-'
    return {path:fileName(path),status:names[i*2],added:binary?0:Number(added),removed:binary?0:Number(removed),binary}
  })
  if(files.some(f=>f.status==='A')&&files.some(f=>f.status==='D')) {
    // Keep the actual Git paths independently selectable for writes. Annotate
    // detected renames instead of silently staging/deleting both together.
    const pairs=nul(await git(repo.cwd,[...diffArgs,'--find-renames','--name-status','-z',from,to,'--'],env))
    const byPath=new Map(files.map(f=>[f.path,f]))
    for(let i=0;i<pairs.length;){
      const code=pairs[i++],old=pairs[i++]
      if(!/^[RC]/.test(code))continue
      const next=pairs[i++]
      if(code[0]==='R'&&byPath.has(old)&&byPath.has(next)){
        byPath.get(old).renamedTo=next
        byPath.get(next).renamedFrom=old
      }
    }
  }
  return files
}

export async function diffHunks(repo,from,to,path) {
  const args=[...diffArgs,'--patch','--full-index','--unified=3','--no-indent-heuristic',from,to,'--',fileName(path)]
  const patch=await git(repo.cwd,args,{...viewEnv(repo),raw:true,max:16*1024*1024})
  let data
  try { data=new TextDecoder('utf8',{fatal:true}).decode(patch) }
  catch { return {binary:true,hunks:[]} }
  if (patch.length>2*1024*1024)return {truncated:true,hunks:[]}
  const parts=data.split(/^(?=@@ -\d+)/m)
  const prefix=parts.shift()
  const hunks=parts.map(part=>{
    const [header,...body]=part.slice(0,-1).split('\n')
    const match=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header)
    check(match)
    let old=Number(match[1]),next=Number(match[2])
    const lines=body.map(line=>{
      const kind=({'+':'add','-':'del',' ':'context'})[line[0]]??'meta'
      const oldLine=kind==='del'||kind==='context'?old++:null
      const newLine=kind==='add'||kind==='context'?next++:null
      return {kind,text:kind==='meta'?line:line.slice(1),oldLine,newLine}
    })
    const id=sha(JSON.stringify([from,to,path,part]))
    return {id,header,lines,patch:prefix+part}
  })
  return {hunks}
}

export async function resolveView(repo,state,body,history) {
  let from,to
  const {view='worktree'}=body
  if (view==='workspace') [from,to]=[state.head,state.work]
  else if (view==='worktree') [from,to]=[state.tree,state.work]
  else if (view==='staged') [from,to]=[state.head,state.tree]
  else if (view==='task') {
    const saved=history.baseline
    check(saved || oid(repo.scope.baseCommit),'baseline','此任务尚无可靠基线。')
    from=saved?.work??repo.scope.baseCommit
    to=state.work
  } else if (view==='turn') {
    check(Number.isSafeInteger(body.turn) && body.turn>=0)
    const item=history.turns.find(row=>row.turn===body.turn)
    check(item?.before && item.after,'turn','本轮尚无完整的前后快照。')
    from=item.before.work
    to=item.after.work
  } else if (view==='commit') {
    check(oid(body.commit))
    check((await git(repo.cwd,['merge-base','--is-ancestor',body.commit,state.head],{allow:[1]})).code===0,
      'commit','该提交不在当前分支历史中。')
    to=body.commit
    const parents=(await git(repo.cwd,['rev-list','-1','--parents',to])).trim().split(' ')
    from=parents[1]??await gitHash(repo.cwd,['mktree'],{...viewEnv(repo),input:''})
  } else check(false)
  check(oid(from)&&oid(to))
  return {from,to,view}
}

export async function diff(repo,state,body,history) {
  const {from,to,view}=await resolveView(repo,state,body,history)
  const files=await diffFiles(repo,from,to)
  const result={version:state.version,files,view,from,to,hunks:[],concurrent:view==='task'||view==='turn'}
  if(body.path===undefined)return result
  const selected=files.find(item=>item.path===fileName(body.path))
  stale(selected)
  if(selected.binary)return {...result,binary:true}
  const info=await diffHunks(repo,from,to,body.path)
  return {...result,...info,hunks:info.hunks.map(({id,header,lines})=>({id,header,lines}))}
}

export async function stagePatch(repo,state,path,op,hunk,index) {
  const [from,to]=op==='unstage' ? [state.head,state.tree] : [state.tree,state.work]
  const info=await diffHunks(repo,from,to,path)
  const part=info.hunks.find(item=>item.id===hunk)
  stale(part)
  check(!/^old mode /m.test(part.patch),'mode','文件权限有变化，请按整个文件操作。')
  const env=op==='revert'?viewEnv(repo):{}
  const args=['apply','--cached','--whitespace=nowarn',...(op==='stage'?[]:['--reverse'])]
  await git(repo.cwd,[...args,'--check','-'],{...env,index,input:part.patch})
  await git(repo.cwd,[...args,'-'],{...env,index,input:part.patch})
}
