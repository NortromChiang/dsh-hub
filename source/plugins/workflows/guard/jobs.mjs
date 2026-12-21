// POSIX, fixed Node 24 checks only. A detached supervisor owns the process
// handle; a recovered Host never signals a PID copied from a receipt.
// Check programs are trusted, outside the checkout, and must read data only.
// Node's permission flags are defense in depth, not a sandbox for untrusted code.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { basename, isAbsolute, join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const supervisor = fileURLToPath(import.meta.url)
const live = new Set(['starting','running','stopping'])
const heartbeatLimit = 10_000
const digest = x => createHash('sha256').update(x).digest('hex')
const within = (dir,file) => file === dir || file.startsWith(dir + sep)
function check(value, reason) {
  if (!value) throw Object.assign(new Error('Workflow job: ' + reason), {code:reason})
}
function syncDirectory(path) {
  const fd = openSync(path,'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function publish(dir,record) {
  const dest = join(dir,'receipt.json')
  const pending = dest + '.' + randomUUID()
  writeFileSync(pending,JSON.stringify(record),{flag:'wx',mode:0o600,flush:true})
  renameSync(pending,dest)
  syncDirectory(dir)
}
function checkPrivate(path) {
  const st = lstatSync(path)
  check(st.isDirectory() && !(st.mode & 0o077) && st.uid === process.getuid() &&
    realpathSync(path) === path, 'UNSAFE_JOB_DIR')
}
function fixedPath(path) {
  check(typeof path === 'string' && isAbsolute(path), 'ABSOLUTE_PATH_REQUIRED')
  const value = realpathSync(path)
  check(!/[*,\r\n]/.test(value) && value !== '/', 'INVALID_JOB_PATH')
  return value
}
function descriptor(config) {
  const {command,args,timeoutMs} = config
  const executable = fixedPath(command)
  check(basename(executable) === 'node' && statSync(executable).isFile(), 'EXPECTED_NODE')
  check(Array.isArray(args) && args.length >= 1 && args.every(x=>typeof x === 'string' && !x.includes('\0')), 'FIXED_CHECK_REQUIRED')
  const file = fixedPath(args[0])
  check(/\.[cm]?js$/.test(file) && statSync(file).isFile(), 'FIXED_SCRIPT_REQUIRED')
  check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30*86400000, 'INVALID_TIMEOUT')
  return {command:executable,args:[file,...args.slice(1)],timeoutMs,scriptSha256:digest(readFileSync(file))}
}
function verifyPaths(job,dir) {
  const {cwd,command,args,scriptSha256} = job
  check(fixedPath(cwd) === cwd && statSync(cwd).isDirectory(), 'INVALID_CWD')
  check(!within(cwd,dir) && !within(cwd,args[0]) && !within(cwd,command) &&
    !within(cwd,supervisor), 'CHECK_INSIDE_WORKTREE')
  check(realpathSync(command) === command && realpathSync(args[0]) === args[0] &&
    digest(readFileSync(args[0])) === scriptSha256, 'CHECK_CHANGED')
}

export function openJobs({directory, checks}) {
  check(isAbsolute(directory), 'ABSOLUTE_PATH_REQUIRED')
  const root = join(directory,'jobs')
  mkdirSync(root,{recursive:true,mode:0o700})
  checkPrivate(root)
  const programs = new Map(Object.entries(checks).map(([k,v])=>[k,descriptor(v)]))
  const slot = jobId => {
    check(typeof jobId === 'string' && jobId.trim() !== '' && jobId.length <= 256 && jobId.isWellFormed(), 'INVALID_JOB_ID')
    return join(root,digest(jobId))
  }

  function status(jobId) {
    const dir = slot(jobId)
    if (!existsSync(dir)) return null
    try {
      checkPrivate(dir)
      const job = JSON.parse(readFileSync(join(dir,'intent.json'),'utf8'))
      const value = JSON.parse(readFileSync(join(dir,'receipt.json'),'utf8'))
      check(job.jobId === jobId && value.jobId === jobId && value.instance === job.instance &&
        value.check === job.check && value.cwd === job.cwd && value.scriptSha256 === job.scriptSha256 &&
        value.host === hostname(), 'WRONG_RECEIPT')
      if (live.has(value.state)) {
        const age = Date.now()-value.heartbeatAt
        if (!(age >= -heartbeatLimit && age < heartbeatLimit)) return {...value,state:'unknown',reason:'heartbeat'}
      } else {
        check(['unknown','passed','failed','cancelled','timed-out'].includes(value.state), 'INVALID_STATE')
        if (value.state === 'passed') check(value.exitCode === 0 && !value.signal && value.finishedAt, 'NO_SUCCESS')
      }
      return value
    } catch { return {jobId,state:'unknown',reason:'unverified-receipt'} }
  }

  function start({jobId,check:name,cwd}) {
    const plan = programs.get(name)
    check(plan,'CHECK_NOT_ALLOWED')
    const dir = slot(jobId)
    const job = {...plan,check:name,jobId,cwd:fixedPath(cwd),host:hostname(),instance:randomUUID(),startedAt:Date.now()}
    verifyPaths(job,dir)
    try { mkdirSync(dir,{mode:0o700}) } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const prior = status(jobId)
      if (prior?.state === 'unknown') return prior
      check(prior && prior.check === name && prior.cwd === job.cwd && prior.scriptSha256 === job.scriptSha256 &&
        prior.definition === digest(JSON.stringify(plan)), 'JOB_CONFLICT')
      return prior
    }
    syncDirectory(root)
    const data = JSON.stringify(job)
    writeFileSync(join(dir,'intent.json'),data,{mode:0o600,flag:'wx',flush:true})
    const receipt = {
      jobId,check:name,cwd:job.cwd,host:job.host,instance:job.instance,startedAt:job.startedAt,
      heartbeatAt:job.startedAt,scriptSha256:job.scriptSha256,definition:digest(JSON.stringify(plan)),
      timeoutMs:job.timeoutMs,state:'starting',pid:null,finishedAt:null,exitCode:null,signal:null,
      stdout:'',stderr:'',stdoutBytes:0,stderrBytes:0,
    }
    publish(dir,receipt)
    const worker = spawn(plan.command,[supervisor,'--monitor',dir,digest(data)],{
      cwd:dir,env:{},shell:false,stdio:'ignore',detached:true,
    })
    worker.on('error',()=>publish(dir,{...receipt,state:'unknown',reason:'supervisor-start-failed'}))
    worker.unref()
    return receipt
  }

  function cancel(jobId) {
    const current = status(jobId)
    check(current,'JOB_NOT_FOUND')
    if (!live.has(current.state)) return current
    const dir = slot(jobId)
    try {
      writeFileSync(join(dir,'stop'),current.instance,{flag:'wx',mode:0o600,flush:true})
      syncDirectory(dir)
    } catch (e) { if (e.code !== 'EEXIST') throw e }
    return {...current,state:'stopping'}
  }

  async function wait(jobId) {
    for (;;) {
      const job = status(jobId)
      check(job,'JOB_NOT_FOUND')
      if (!live.has(job.state)) return job
      await sleep(100)
    }
  }
  return Object.freeze({start,status,cancel,wait})
}

function monitor(dir,expected) {
  checkPrivate(dir)
  const raw = readFileSync(join(dir,'intent.json'))
  check(digest(raw) === expected,'INTENT_MISMATCH')
  const job = JSON.parse(raw)
  const record = JSON.parse(readFileSync(join(dir,'receipt.json'),'utf8'))
  check(job.instance === record.instance && record.state === 'starting' && job.command === realpathSync(process.execPath),'STALE_MONITOR')
  // A supervisor restarted by mistake cannot start a second copy.
  writeFileSync(join(dir,'started'),record.instance,{flag:'wx',mode:0o600,flush:true})
  syncDirectory(dir)
  record.monitorPid = process.pid
  const send = () => {
    record.heartbeatAt = Date.now()
    publish(dir,record)
  }
  const stopFile = join(dir,'stop')
  const stopping = () => existsSync(stopFile) && readFileSync(stopFile,'utf8') === job.instance
  const expired = () => Date.now() - job.startedAt >= job.timeoutMs
  function finish(state) {
    record.state = state
    record.finishedAt = Date.now()
    send()
  }
  if (stopping()) return finish('cancelled')
  if (expired()) return finish('timed-out')
  verifyPaths(job,dir)
  const proc = spawn(job.command,[
    '--permission','--allow-fs-read='+job.cwd,'--allow-fs-read='+job.args[0],...job.args,
  ],{cwd:job.cwd,env:{},shell:false,stdio:['ignore','pipe','pipe']})
  record.pid = proc.pid ?? null
  record.state = 'running'
  let cause, timer, force
  function stop(reason) {
    if (cause || proc.exitCode !== null || proc.signalCode !== null) return
    cause = reason
    record.state = 'stopping'
    proc.kill('SIGTERM')
    force = setTimeout(()=>{
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    },2000)
    send()
  }
  process.on('SIGTERM',()=>stop('cancelled'))
  process.on('SIGINT',()=>stop('cancelled'))
  for (const channel of ['stdout','stderr']) {
    const pipe = proc[channel]
    pipe.setEncoding('utf8')
    pipe.on('data',text=>{
      record[channel+'Bytes'] += Buffer.byteLength(text)
      record[channel] = (record[channel] + text).slice(-16384)
    })
  }
  proc.on('error',error=>{record.reason = error.code || 'check-error'})
  proc.on('close',(exitCode,signal)=>{
    clearInterval(timer)
    clearTimeout(force)
    record.exitCode = exitCode
    record.signal = signal
    finish(record.reason ? 'unknown' : cause ?? (exitCode === 0 && !signal ? 'passed':'failed'))
  })
  timer = setInterval(()=>{
    if (stopping()) stop('cancelled')
    else if (expired()) stop('timed-out')
    if (Date.now() - record.heartbeatAt >= 1000) send()
  },100)
  send()
}

if (process.argv[1] === supervisor && process.argv[2] === '--monitor') {
  monitor(process.argv[3],process.argv[4])
}
