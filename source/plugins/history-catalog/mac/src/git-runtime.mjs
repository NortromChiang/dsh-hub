// Host-only Git transport. Never forward environment options, caller-supplied
// commands, rev expressions, URLs, pathspecs or stderr through the RPC boundary.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const sha = value => createHash('sha256').update(value).digest('hex')
export const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
export function fail(code, message) {
  throw Object.assign(new Error(message), { code: 'git-' + code })
}
export function check(ok, code = 'invalid', message = '参数无效或超出授权范围。') {
  if (!ok) fail(code, message)
}
export const stale = ok => check(ok, 'stale', '工作树、分支或暂存区已变化，请刷新后重试。')
export const optionalStat = path => lstat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return null
})
export const safeString = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
  !/[\x00-\x1f\x7f\ufffd]/u.test(value)

export function fileName(path) {
  check(safeString(path) && !isAbsolute(path) && !path.includes('\\') &&
    !path.split('/').some(s => !s || /^\.{1,2}$/.test(s) || /^\.git[. ]*$/i.test(s)) &&
    !/^\.dsh\/worktrees(?:\/|$)/i.test(path), 'path', '仅支持当前工作树中的普通相对路径。')
  return path
}
export function branchName(branch) {
  check(safeString(branch) && branch.length <= 240 && branch !== 'HEAD' &&
    /^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]*$/u.test(branch) &&
    !branch.split('/').some(s => !s || s.startsWith('.') || s.endsWith('.') || s.endsWith('.lock') || s.includes('..')),
    'branch', '请输入有效的 Git 分支名。')
  return branch
}

export async function exactDir(path) {
  check(safeString(path) && isAbsolute(path) && path !== '/' && resolve(path) === path && !path.includes(':'))
  check(await realpath(path) === path && (await lstat(path)).isDirectory(), 'path', '工作区路径已改变或包含链接。')
  return path
}

export async function privateDir(path) {
  check(safeString(path) && isAbsolute(path) && path === resolve(path))
  try { await mkdir(path, { mode:0o700 }) } catch (err) { if (err.code !== 'EEXIST') throw err }
  const st = await lstat(await exactDir(path))
  check(st.uid === process.getuid() && !(st.mode & 0o077), 'storage', '任务存储目录必须私有。')
  return path
}

export async function inspectFile(cwd, path) {
  const file = join(cwd, fileName(path))
  let dir = cwd
  for (const segment of path.split('/').slice(0,-1)) {
    dir = join(dir,segment)
    const st = await optionalStat(dir)
    if (!st) return {file,missingParent:true}
    check(st.isDirectory() && !st.isSymbolicLink(), 'path', '文件路径经过链接或其他文件。')
    check(!(await optionalStat(join(dir,'.git'))), 'nested', '嵌套仓库需在独立工作区操作。')
  }
  const st = await optionalStat(file)
  return {file,st}
}

export const MAX_FILE = 8*1024*1024
export async function readCurrent(cwd,path) {
  const {file, st, missingParent} = await inspectFile(cwd,path)
  check(!missingParent, 'path', '父目录不存在，请先在工作区恢复目录。')
  if (!st) return { file, digest:'absent', mode:null, data:null }
  check(st.isFile() && st.size <= MAX_FILE && st.nlink === 1, 'special', '链接、特殊文件或超过 8 MiB 的文件不支持此操作。')
  const fd = await open(file,constants.O_NOFOLLOW | constants.O_RDONLY)
  try {
    const current = await fd.stat()
    stale(current.ino===st.ino && current.dev===st.dev && current.size===st.size)
    const data=await fd.readFile()
    return {file, data, mode:st.mode & 0o777, digest:sha(data)+':'+(st.mode & 0o777)}
  } finally { await fd.close() }
}

const text = data => {
  try { return new TextDecoder('utf8',{fatal:true}).decode(data) }
  catch { fail('encoding','文件包含非 UTF-8 数据，无法安全预览。') }
}
export function git(cwd,args,{input, index,objects,common,alternates=[],raw=false,allow=[],timeout=20000,
  max=12*1024*1024,transport=false,local=false}={}) {
  const env = {
    PATH:'/usr/bin:/bin:/usr/local/bin', HOME:process.env.HOME, LANG:'C', LC_ALL:'C',
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_NO_REPLACE_OBJECTS:'1',
    GIT_TERMINAL_PROMPT:'0', GIT_OPTIONAL_LOCKS:'0', GIT_LITERAL_PATHSPECS:args[0]==='check-ignore'?'0':'1',
    GIT_ALLOW_PROTOCOL:transport ? (local ? 'file' : 'ssh:https') : '',
    GIT_CEILING_DIRECTORIES:dirname(cwd),
    ...(index ? {GIT_INDEX_FILE:index} : {}),
    ...(objects ? {GIT_OBJECT_DIRECTORY:objects,GIT_ALTERNATE_OBJECT_DIRECTORIES:[join(common,'objects'),...alternates].join(':')} : {}),
    ...(transport && !local ? {SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK,
      GIT_SSH_COMMAND:'/usr/bin/ssh -oBatchMode=yes -oStrictHostKeyChecking=yes'} : {}),
  }
  const flags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.untrackedCache=false',
    '-c','submodule.recurse=false','-c','core.quotePath=true','-c','gc.auto=0','-c','maintenance.auto=false',
    '-c','credential.helper=','-c','core.pager=cat','-c','color.ui=false']
  return new Promise((resolve,reject)=>{
    const child = spawn('/usr/bin/git',[...flags,...args],{cwd,env,shell:false,stdio:['pipe','pipe','pipe']})
    const chunks=[]
    let size=0, stopped
    const stop = code => { stopped=code; child.kill('SIGKILL') }
    const timer=setTimeout(()=>stop('timeout'),timeout)
    child.stderr.resume()
    child.stdout.on('data',data=>{
      size+=data.length
      if (size>max) stop('limit')
      else chunks.push(data)
    })
    child.on('error',()=>{stopped='unavailable'})
    child.stdin.on('error',()=>{})
    child.stdin.end(input)
    child.on('close',code=>{
      clearTimeout(timer)
      try {
        if(stopped==='limit')fail('limit','结果过大，请缩小范围。')
        if(stopped)fail(stopped,'Git 不可用或执行超时。请先核对实际结果。')
        if(code!==0 && !allow.includes(code))fail('command','Git 操作失败，请核对仓库权限、分支和工作区状态。')
        const output=Buffer.concat(chunks)
        if(allow.length)resolve({code,output:text(output)})
        else resolve(raw?output:text(output))
      } catch(error) {reject(error)}
    })
  })
}

export async function repository(root,cwd) {
  await exactDir(root)
  await exactDir(cwd)
  const common=join(root,'.git')
  const dirStat=await optionalStat(common)
  check(dirStat?.isDirectory() && !dirStat.isSymbolicLink(), 'repository','当前项目不是独立 Git 仓库根目录。')
  await exactDir(join(common,'objects'))
  check(!(await optionalStat(join(common,'objects/info/alternates'))), 'repository','不支持引用外部对象目录的仓库。')
  if (cwd!==root) {
    const gitFile=join(cwd,'.git')
    const managed=await optionalStat(gitFile)
    check(managed?.isFile() && managed.size<8192)
    const pointer=(await readFile(gitFile,'utf8')).trimEnd()
    check(pointer.startsWith('gitdir: '+join(common,'worktrees')+'/'))
    const path=await exactDir(pointer.slice(8))
    check(dirname(path)===join(common,'worktrees') &&
      (await readFile(join(path,'gitdir'),'utf8')).trimEnd()===gitFile)
  }
  const config=join(common,'config')
  check((await lstat(config)).isFile(),'config','无法核对仓库配置。')
  // Reject local config capable of redirecting commands or invoking a filter.
  // Run before any command which consults attributes, the index or the network.
  const names=(await git(cwd,['config','--local','--no-includes','--name-only','--list','-z'])).split('\0')
  for(const key of names) check(!/^(?:filter\.|include(?:if)?\.|url\.|core\.(?:worktree|sshcommand|gitproxy)$|extensions\.worktreeconfig|remote\..+\.(?:proxy|receivepack|uploadpack|mirror|vcs)|protocol\.|diff\..+\.command|http\..*extraheader)/i.test(key),
    'config','仓库含外部过滤器或重定向配置，请通过受信任的 Git 客户端操作。')
  const roots=(await git(cwd,['rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir','--absolute-git-dir'])).trimEnd().split('\n')
  check(roots.length===3 && roots[0]===cwd && roots[1]===common,'repository','仓库或工作树位置已改变。')
  const gitDir=await exactDir(roots[2])
  check(cwd===root ? gitDir===common : dirname(gitDir)===join(common,'worktrees'))
  const index=join(gitDir,'index')
  for(const file of [index,join(gitDir,'HEAD'),join(gitDir,'config.worktree')]) {
    const st=await optionalStat(file)
    check(!st || st.isFile(),'config','仓库索引或指针不是普通文件。')
  }
  return {root,cwd,common,gitDir,index}
}
