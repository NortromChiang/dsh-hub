import {execFileSync} from 'node:child_process'
import {closeSync,constants,existsSync,fstatSync,lstatSync,openSync,readSync,readdirSync,realpathSync} from 'node:fs'
import {isAbsolute,join,resolve,sep} from 'node:path'
import {check,digest} from './plan.mjs'

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const split=out=>out.split('\0').filter(Boolean)
const compare=(a,b)=>a<b?-1:a>b?1:0
function relative(path) {
  check(typeof path==='string' && path && path.length<4096 && !isAbsolute(path) && !/[\0\r\n]/u.test(path) &&
    !path.split('/').some(s=>!s||s==='.'||s==='..'||s.toLowerCase()==='.git'),'路径必须在项目内')
  return path
}
function bounded(root,path){
  check(realpathSync(root)===root,'项目位置已改变')
  const abs=path==='.'?root:resolve(root,relative(path))
  check((abs===root||abs.startsWith(root+sep))&&realpathSync(abs)===abs,'拒绝越界路径或符号链接')
  return abs
}
function git(root,args,input,write=false) {
  check(realpathSync(root)===root,'项目路径已改变')
  const env={PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',
    GIT_LITERAL_PATHSPECS:'1',...(process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{})}
  try {
    return execFileSync('/usr/bin/git',['--no-pager',...(write?[]:['--no-optional-locks','-c','core.hooksPath=/dev/null']),
      '-c','core.fsmonitor=false','-c','core.untrackedCache=false',...args],
    {cwd:root,env,input,timeout:write?120000:30000,encoding:'utf8',stdio:['pipe','pipe','pipe'],maxBuffer:16777216})
  } catch (e) {
    throw Error('Git '+args[0]+' 未成功，请核对工作区与原生记录（'+(e.status??'超时')+'）')
  }
}
// File and Git pages use byte offsets. Finish a split code point on the next
// page, unless even the first character would not fit into a tiny page.
function page(raw,offset,limit,total){
  let size=Math.min(limit,raw.length)
  const continuation=i=>i<raw.length&&(raw[i]&0xc0)===0x80
  check(!continuation(0),'offset 必须是 UTF-8 字符的起点，请使用上一页的 next')
  while(size&&continuation(size))size--
  if(!size&&raw.length){
    size=1
    while(continuation(size))size++
  }
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw.subarray(0,size))
  return {text,offset,next:offset+size,more:offset+size<total}
}

export function readProject(root,{path='.',git:kind,offset=0,limit=16000,commit,stat},patches=[]){
  check(Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(limit)&&limit>0&&limit<=48000,'读取范围无效')
  if (kind) {
    if(kind==='show'){
      check(typeof commit==='string'&&oid.test(commit)&&patches.some(p=>p.commit===commit),'只可核对本轮已确认的完整提交号')
    }
    const diff=['--no-ext-diff','--no-textconv','--no-color','--no-renames',...(stat===true?['--stat']:[])]
    const choices={status:['status','--short','--branch','--no-renames','-uall'],diff:['diff',...diff,'HEAD'],
      log:['log','-20','--format=%H %s'],show:['show',...diff,'--format=%H%n%P%n%B',commit]}
    check(Object.hasOwn(choices,kind),'只允许查询 status、diff、log 或 show')
    const paths=path==='.'?[]:[relative(path)]
    const out=Buffer.from(git(root,['-c','core.quotePath=false',...choices[kind],'--',...paths]))
    return page(out.subarray(offset,offset+limit+4),offset,limit,out.length)
  }
  const abs=bounded(root,path)
  const st=lstatSync(abs)
  if(st.isDirectory()){
    const names=readdirSync(abs).filter(name=>name!=='.git').sort()
    const count=Math.min(limit,300)
    const entries=names.slice(offset,offset+count)
    return {entries,offset,next:offset+entries.length,more:names.length>offset+entries.length}
  }
  check(st.isFile()&&st.nlink===1,'只允许读取普通文件')
  const fd=openSync(abs,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const checkStat=fstatSync(fd)
    check(checkStat.isFile()&&checkStat.dev===st.dev&&checkStat.ino===st.ino,'文件身份已变更')
    const buffer=Buffer.alloc(Math.min(limit+4,Math.max(0,checkStat.size-offset)))
    const size=readSync(fd,buffer,0,buffer.length,offset)
    return page(buffer.subarray(0,size),offset,limit,checkStat.size)
  } finally {closeSync(fd)}
}

export function validBranchName(branch){
  return typeof branch==='string'&&/^\w[\w+./-]{0,126}$/u.test(branch)&&
    !branch.includes('..')&&!branch.endsWith('.')&&branch.split('/').every(s=>s&&!s.startsWith('.')&&!s.endsWith('.lock'))
}
export function branchHead(root,branch){
  check(validBranchName(branch),'分支名称无效')
  check(git(root,['rev-parse','--show-toplevel']).trim()===root&&
    git(root,['symbolic-ref','--short','HEAD']).trim()===branch,'工作区或当前分支不匹配')
  const gitDir=git(root,['rev-parse','--absolute-git-dir']).trim()
  for (const entry of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','index.lock'])
    check(!existsSync(join(gitDir,entry)),'工作区正在进行其他 Git 操作')
  const head=git(root,['rev-parse','HEAD']).trim()
  check(oid.test(head),'无法确认实际 HEAD')
  return head
}
const changed=root=>split(git(root,['status','--porcelain=v1','--no-renames','-uall','-z']))
export function baseline(root,branch) {
  const head=branchHead(root,branch)
  check(!changed(root).length,'逐任务提交需要干净的初始索引和工作树')
  return {branch,base:head,head}
}

function paths(files) {
  check(Array.isArray(files)&&files.length&&files.length<=2048&&new Set(files).size===files.length,'请明确列出全部候选路径')
  return files.map(relative).sort(compare)
}
function fileEntries(root,files) {
  return files.map(path=>{
    const full=join(root,path)
    if(!existsSync(full)){
      try {lstatSync(full);throw Error('候选路径是失效链接')}catch(e){if(e.code!=='ENOENT')throw e}
      return [path,null]
    }
    const st=lstatSync(bounded(root,path))
    check(st.isFile()&&st.nlink===1,'候选必须是项目内独立的普通文件')
    const hash=git(root,['hash-object','--no-filters','--',path]).trim()
    check(oid.test(hash),'无法核对文件内容')
    return [path,hash,(st.mode&0o111)?'100755':'100644']
  })
}
export function candidate(root,delivery,files,commitMessage){
  const {head,branch}=delivery
  check(branchHead(root,branch)===head,'候选父提交已变化')
  check(typeof commitMessage==='string'&&commitMessage.trim()&&commitMessage.length<=16000&&!commitMessage.includes('\0'),'需要开发者的完整提交信息')
  const names=paths(files)
  const status=changed(root)
  check(status.every(s=>['??',' M',' D'].includes(s.slice(0,2))),'存在暂存、冲突或不支持的变更')
  check(same(status.map(s=>s.slice(3)).sort(compare),names),'工作树与开发者列出的候选路径不一致')
  const entries=fileEntries(root,names)
  return {head,branch,files:names,commitMessage:commitMessage.trim(),hash:digest(entries)}
}
export function checkCandidate(root,c){
  const current=candidate(root,c,c.files,c.commitMessage)
  check(current.hash===c.hash,'候选内容已变化，需重新核对')
}
function treeHash(root,ref,files){
  const out=ref?git(root,['ls-tree','-r','-z',ref,'--',...files]):git(root,['ls-files','--stage','-z','--',...files])
  const entries=new Map(split(out).map(line=>{
    const at=line.indexOf('\t'),key=line.slice(at+1)
    const [mode,type,object]=line.slice(0,at).split(' ')
    check(['100644','100755'].includes(mode)&&(!ref||type==='blob'),'不支持的提交文件类型')
    return [key,[key,ref?object:type,mode]]
  }))
  return digest(files.map(file=>entries.get(file)??[file,null]))
}
export function verifyPatch(root,c,expected) {
  const head=branchHead(root,c.branch)
  check(head!==c.head&&(!expected||head===expected),'未确认目标提交')
  const history=git(root,['show','--no-patch','--format=%P%x00%B',head]).split('\0')
  const actualMessage=history[1]?.trim()
  // Gerrit's commit-msg hook appends one trailer to a message without a
  // Change-Id. Keep the original message separately for end-to-end auditing.
  const trailer=actualMessage?.startsWith(c.commitMessage)&&!/^Change-Id:/imu.test(c.commitMessage)?
    /^\n\n?Change-Id: (I[0-9a-f]{40})$/u.exec(actualMessage.slice(c.commitMessage.length)):null
  check(history[0]===c.head&&(actualMessage===c.commitMessage||trailer),'父提交或提交信息不匹配')
  const actual=split(git(root,['diff-tree','--no-renames','--name-only','-r','-z',c.head,head])).sort(compare)
  check(same(actual,c.files)&&treeHash(root,head,c.files)===c.hash,'实际补丁与候选内容不一致')
  check(!changed(root).length,'提交后仍有未处理的工作区改动')
  return {commit:head,parent:c.head,branch:c.branch,files:actual,message:c.commitMessage,
    ...(trailer?{changeId:trailer[1],actualMessage}:{})}
}

// The worker can invoke this only for a previously authorized, exact candidate.
// If the client lost a reply, accepting an existing matching commit is safe.
export function submitPatch(root,c) {
  if(branchHead(root,c.branch)!==c.head)return verifyPatch(root,c)
  checkCandidate(root,c)
  git(root,['add','--',...c.files],undefined,true)
  const staged=split(git(root,['diff','--cached','--no-renames','--name-only','-z'])).sort(compare)
  check(same(staged,c.files)&&treeHash(root,null,c.files)===c.hash&&branchHead(root,c.branch)===c.head,
    '索引与候选不一致，已停止提交，请核对暂存区')
  git(root,['commit','--cleanup=verbatim','-F','-','--only','--',...c.files],c.commitMessage+'\n',true)
  return verifyPatch(root,c)
}
