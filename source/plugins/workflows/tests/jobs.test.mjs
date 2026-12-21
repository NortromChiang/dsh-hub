import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { openJobs } from '../guard/jobs.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'checks-'))
  const cwd = join(dir,'work')
  const directory = join(dir,'profile')
  const script = join(dir,'check.mjs')
  mkdirSync(cwd)
  writeFileSync(join(cwd,'numbers.json'),'[2,3]')
  writeFileSync(script,`
    import {readFileSync,writeFileSync} from 'node:fs'
    import {spawnSync} from 'node:child_process'
    import assert from 'node:assert/strict'
    assert.throws(()=>readFileSync('../profile/jobs'), {code:'ERR_ACCESS_DENIED'})
    assert.throws(()=>writeFileSync('changed','bad'), {code:'ERR_ACCESS_DENIED'})
    assert.throws(()=>spawnSync(process.execPath,['--version']), {code:'ERR_ACCESS_DENIED'})
    const answer = JSON.parse(readFileSync('numbers.json','utf8')).reduce((x,y)=>x+y)
    if (process.argv[2] === 'wait') {
      process.on('SIGTERM',()=>{})
      console.log('in progress')
      await new Promise(resolve=>setTimeout(resolve,8000))
    }
    console.log(answer)
    console.error('X'.repeat(18000))
    if (answer !== 5) process.exitCode = 1
  `)
  const command = process.execPath
  const programs = {
    sum:{command,args:[script],timeoutMs:5000},
    waiting:{command,args:[script,'wait'],timeoutMs:15000},
    deadline:{command,args:[script,'wait'],timeoutMs:400},
  }
  const open = () => openJobs({directory,checks:programs})
  const request = {jobId:'test',check:'sum',cwd}
  const root = join(directory,'jobs',createHash('sha256').update(request.jobId).digest('hex'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return {open,jobs:open(),request,root,script}
}

test('P1 fixed sum check, read-only data, bounded logs, replay never launches twice',async t=>{
  const {open,jobs,request} = setup(t)
  const first = jobs.start(request)
  assert.equal(first.state,'starting')
  assert.equal(open().start(request).instance,first.instance)
  const result = await open().wait(request.jobId)
  assert.equal(result.state,'passed',JSON.stringify({...result,stderr:result.stderr.slice(0,420)}))
  assert.equal(result.exitCode,0)
  assert.equal(result.stdout.trim(),'5')
  assert.equal(result.stderr.length,16384)
  assert.ok(result.stderrBytes > 16384)
  assert.ok(result.pid && result.monitorPid && result.finishedAt)
  assert.deepEqual(jobs.cancel(request.jobId),result)
  assert.deepEqual(open().start(request), result)
  assert.throws(()=>jobs.start({...request,check:'waiting'}),{code:'JOB_CONFLICT'})
  writeFileSync(join(request.cwd,'numbers.json'),'[2,4]')
  jobs.start({...request,jobId:'bad'})
  const failed = await jobs.wait('bad')
  assert.equal(failed.state,'failed')
  assert.equal(failed.exitCode,1)
})

test('recovered supervisor reports progress, stop waits for the live child, timeout is distinct',async t=>{
  const {open,request,jobs} = setup(t)
  jobs.start({...request,check:'waiting'})
  jobs.start({...request,check:'deadline',jobId:'slow'})
  const recovered = open()
  for (let n=0;n<60 && !recovered.status('test').stdout;n++) await sleep(100)
  const active = recovered.status('test')
  assert.equal(active.state,'running')
  assert.match(active.stdout,/in progress/)
  assert.equal(recovered.cancel('test').state,'stopping')
  const stopped = await recovered.wait('test')
  assert.equal(stopped.state,'cancelled')
  assert.equal(stopped.signal,'SIGKILL')
  assert.throws(()=>process.kill(stopped.pid,0),{code:'ESRCH'})
  const timed = await recovered.wait('slow')
  assert.equal(timed.state,'timed-out')
  assert.ok(timed.finishedAt)
})

test('unverified state freezes duplicate submission without process signalling',async t=>{
  const {open,request,jobs,root} = setup(t)
  jobs.start(request)
  await jobs.wait('test')
  const target = join(root,'receipt.json')
  const state = JSON.parse(readFileSync(target))
  writeFileSync(target,JSON.stringify({...state,pid:process.pid,state:'running',heartbeatAt:0}))
  assert.equal(open().start(request).state,'unknown')
  assert.equal(jobs.cancel('test').state,'unknown')
  writeFileSync(target,'{bad')
  assert.equal(jobs.start(request).state,'unknown')
  assert.equal(jobs.status('absent'),null)
})

test('refuses arbitrary commands, script changes and checker inside writable tree', t=>{
  const {script,jobs,request} = setup(t)
  assert.throws(()=>jobs.start({...request,check:'constructor'}),{code:'CHECK_NOT_ALLOWED'})
  assert.throws(()=>jobs.start({...request,cwd:join(request.cwd,'..')}),{code:'CHECK_INSIDE_WORKTREE'})
  writeFileSync(script,'throw new Error()')
  assert.throws(()=>jobs.start(request),{code:'CHECK_CHANGED'})
  assert.equal(jobs.status('test'),null)
})
