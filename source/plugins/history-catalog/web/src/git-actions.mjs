import { open, readFile, rename, unlink, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, stale, git, fileName, branchName, readCurrent, fail, safeString, sha, oid, optionalStat, MAX_FILE } from './git-runtime.mjs'
import { snapshot, ensureSnapshot, refs, gitHash, indexDigest, scratch, stagePatch } from './git-snapshot.mjs'

export async function writable(repo) {
  for (const path of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','BISECT_START','rebase-merge','rebase-apply','sequencer','index.lock'])
    check(!await optionalStat(join(repo.gitDir,path)),'busy','仓库处于合并、变基或写入状态，请先在原工作区处理。')
}

function selection(state,body) {
  const path=fileName(body.path)
  const row=state.files.find(item=>item.path===path)
  stale(row && (body.op==='unstage'?row.staged:row.unstaged))
  if(body.hunk!==undefined)check(typeof body.hunk==='string' && /^[0-9a-f]{64}$/.test(body.hunk))
  return path
}

async function withIndexLock(repo,state,work) {
  const path=repo.index+'.lock'
  const handle=await open(path,'wx',0o600)
  let published=false
  try {
    await ensureSnapshot(repo,state)
    return await work(async index=>{
      const bytes=await readFile(index)
      await handle.writeFile(bytes)
      await handle.sync()
      await ensureSnapshot(repo,state)
      await rename(path,repo.index)
      published=true
    })
  } finally {
    await handle.close()
    if(!published)await rm(path,{force:true})
  }
}

export async function stage(repo,state,body) {
  const path=selection(state,body)
  await readCurrent(repo.cwd,path)
  return withIndexLock(repo,state,publish=>scratch(repo,true,async index=>{
    if(body.hunk)await stagePatch(repo,state,path,body.op,body.hunk,index)
    else if(body.op==='stage') await git(repo.cwd,['add','--',path],{index})
    else await git(repo.cwd,['restore','--staged','--source='+state.head,'--',path],{index})
    await publish(index)
    return {ok:true,path}
  }))
}

async function targetContents(repo,state,path,hunk) {
  const env={common:repo.common,objects:repo.objects}
  const tree=await scratch(repo,false,async index=>{
    if(!hunk)return state.tree
    await git(repo.cwd,['read-tree',state.work],{...env,index})
    await stagePatch(repo,state,path,'revert',hunk,index)
    return gitHash(repo.cwd,['write-tree'],{...env,index})
  })
  const record=await git(repo.cwd,['ls-tree','-z',tree,'--',path],env)
  if(!record)return {data:null,mode:null}
  const match=/^(100644|100755) blob ([0-9a-f]+)\t/.exec(record)
  check(match&&oid(match[2]),'special','无法回退链接、子模块或特殊文件。')
  // Refuse implicit encoding/filter conversion when restoring the raw blob.
  const attributes=await git(repo.cwd,['check-attr','-z','filter','eol','working-tree-encoding','text','ident','--',path])
  check(attributes.split('\0').filter((_,i)=>i%3===2).every(v=>['unset','unspecified'].includes(v)),
    'conversion','此文件使用内容转换，请在 Git 客户端恢复。')
  const data=await git(repo.cwd,['cat-file','blob',match[2]],{...env,raw:true,max:MAX_FILE})
  return {data,mode:match[1]==='100755'?0o755:0o644}
}

export async function revert(repo,state,body,db) {
  const original=body.op==='restore'?db.find(repo.key,body.id):null
  const path=original?fileName(original.path):selection(state,body)
  const before=await readCurrent(repo.cwd,path)
  if(original)stale(original.expected===before.digest && original.branch===(state.branch??''))
  const target=original?{data:original.contents,mode:original.mode}:await targetContents(repo,state,path,body.hunk)
  const mode=target.data===null?null:original?target.mode:before.mode===null?target.mode:
    (before.mode & ~0o111) | ((target.mode & 0o111)?(before.mode&0o444)>>2:0)
  const expected=target.data===null?'absent':sha(target.data)+':'+mode
  check(expected!==before.digest,'empty','文件内容没有变化。')
  // Save exact original bytes privately before any replacement, even when
  // restoring a previous recovery point or removing an untracked file.
  const recoveryId=db.remember(repo.key,state.branch,path,before,expected)
  const temp=join(dirname(before.file),'.dsh-restore-'+randomUUID())
  await ensureSnapshot(repo,state)
  let prepared=false
  try {
    if(target.data!==null){
      const handle=await open(temp,'wx',0o600)
      prepared=true
      try {
        await handle.writeFile(target.data)
        await handle.chmod(mode)
        await handle.sync()
      } finally {await handle.close()}
    }
    const current=await refs(repo)
    stale(current.head===state.head && current.branch===state.branch && await indexDigest(repo.index)===state.indexHash)
    stale((await readCurrent(repo.cwd,path)).digest===before.digest)
    if(prepared){await rename(temp,before.file);prepared=false}
    else await unlink(before.file)
    if(original)db.forget(repo.key,original.id)
    return {ok:true,recoveryId,path}
  } finally {
    if(prepared)await rm(temp,{force:true})
  }
}

export async function commit(repo,state,body) {
  stale(oid(body.tree) && body.tree===state.tree)
  check(state.branch && state.files.some(row=>row.staged),'empty','需要检出明确的分支并先暂存改动。')
  check(typeof body.message==='string' && body.message.trim() && !body.message.includes('\0') && body.message.length<65536)
  const identity = []
  for (const key of ['user.name','user.email']) {
    const configured=await git(repo.cwd,['config','--local','--get',key],{allow:[1]})
    if(configured.code===0)continue
    const global=await git(repo.cwd,['config','--file',join(process.env.HOME,'.gitconfig'),'--no-includes','--get',key],{allow:[1,128]})
    check(global.code===0 && safeString(global.output.trim()),'author','请先在仓库配置 Git 提交身份。')
    identity.push('-c',key+'='+global.output.trim())
  }
  return withIndexLock(repo,state,async()=>{
    // write-tree is re-read from the actual index under its native lock.
    // commit-tree never stages other files. Publish only against the observed
    // parent and the named branch, never HEAD after a branch switch.
    const tree=await scratch(repo,true,index=>gitHash(repo.cwd,['write-tree'],{index}))
    stale(tree===state.tree)
    const commit=await gitHash(repo.cwd,[...identity,'commit-tree',tree,'-p',state.head,'-F','-'],{input:body.message.trim()+'\n'})
    await ensureSnapshot(repo,state)
    await git(repo.cwd,['update-ref','-m','DSH commit','refs/heads/'+branchName(state.branch),commit,state.head])
    return {ok:true,commit,tree}
  })
}

export async function log(repo,{limit=40},revision='HEAD') {
  check(Number.isInteger(limit) && limit>0 && limit<=150)
  const raw=await git(repo.cwd,['log','--no-show-signature','--no-decorate','--format=%H%x00%at%x00%an%x00%s','-z','-n',String(limit),revision,'--'])
  const data=raw.split('\0'),items=[]
  for(let i=0;i+3<data.length;i+=4){
    check(oid(data[i]))
    items.push({commit:data[i],at:1000*Number(data[i+1]),author:data[i+2].slice(0,160),subject:data[i+3].slice(0,500)})
  }
  return {items}
}

async function remoteTarget(repo,body,options) {
  const {remote,branch}=body
  branchName(branch)
  check(typeof remote==='string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,100}$/.test(remote))
  const list=(await git(repo.cwd,['remote','get-url','--push','--all',remote])).trimEnd().split('\n')
  check(list.length===1 && safeString(list[0]),'remote','必须且只能指定一个可核对的远端。')
  const url=list[0]
  // File protocol is available only to a caller provisioning an explicit
  // test bare repository, never to the installed workflow or its request.
  const local=Array.isArray(options.localRemotes)&&options.localRemotes.includes(url)&&url.startsWith('/')
  check(local || /^(?:https:\/\/|ssh:\/\/(?:[a-zA-Z0-9_.-]+@)?)[a-zA-Z0-9][a-zA-Z0-9.-]*(?::\d+)?\/[a-zA-Z0-9_./~-]+$/.test(url) ||
    /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*:[a-zA-Z0-9_./~-]+$/.test(url),
    'remote','远端只支持有明确目标的 HTTPS 或 SSH 仓库。')
  return {url,transport:true,local,timeout:45000}
}

export async function push(repo,state,body,options) {
  stale(body.head===state.head)
  check(state.branch,'detached','请先检出本地分支。')
  const {remote,branch,head}=body
  const transport=await remoteTarget(repo,body,options)
  const target='refs/heads/'+branch
  let result
  try {result=await git(repo.cwd,['ls-remote','--heads','--refs','--',transport.url,target],transport)}
  catch {fail('push','无法读取远端分支。本地提交保留，请检查网络和权限。')}
  const base=result?result.split('\t')[0]:null
  if(base) {
    check(oid(base))
    const ancestor=await git(repo.cwd,['merge-base','--is-ancestor',base,head],{allow:[1,128]})
    check(ancestor.code===0,'diverged','远端已变化或提交未在本地，请先手动同步。不会强制推送。')
  }
  const revision=base?base+'..'+head:head
  const range=sha(JSON.stringify([transport.url,remote,branch,base,head]))
  if(body.op==='push-preview'){
    const count=Number((await git(repo.cwd,['rev-list','--count',revision,'--'])).trim())
    const {items}=await log(repo,{limit:50},revision)
    return {range,count,items,version:state.version,head,base,remote,branch}
  }
  stale(range===body.range)
  await ensureSnapshot(repo,state)
  stale((await remoteTarget(repo,body,options)).url===transport.url)
  try {
    await git(repo.cwd,['push','--porcelain','--no-follow-tags','--recurse-submodules=no','--',transport.url,head+':'+target],transport)
  } catch {fail('push','推送未确认，本地提交保留。请核对远端分支和权限后再操作。')}
  return {ok:true,head,remote,branch}
}
