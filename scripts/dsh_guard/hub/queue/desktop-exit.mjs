/**
 * Launch only our own official Mac Desktop Host via signed Electron's Node
 * mode. Reproduce the signed shell's startup and shutdown IPC. No UI, daily
 * state, provider calls or prompt endpoint. Synthetic header and empty /plan
 * command only. Accept a pre-staged plugin profile, never an actual home.
 */
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { readFileSync, realpathSync, mkdtempSync, mkdirSync, cpSync, globSync, writeFileSync, rmSync, existsSync, lstatSync, readlinkSync } from 'node:fs'
import { join, resolve, dirname, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'

const ok=(test,label)=>{if(!test)throw Error(label)}
const sha=value=>createHash('sha256').update(value).digest('hex')
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const ROOT=resolve(import.meta.dirname,'../../../../..')
const tmp=join(ROOT,'_tmp')
process.umask(0o077)
ok(process.platform==='darwin'&&process.versions.node.startsWith('24.'),'requires macOS and Node 24')
ok(process.argv.length===3||process.argv.length===4,'usage: desktop-exit.mjs <staged desktop profile> [cycles]')
const requested=resolve(process.argv[2])
ok(requested.startsWith(tmp+'/dsh-')&&requested.endsWith('/stage/dsh-home/profiles/desktop'),'staged profile only')
const profile=realpathSync(requested)
ok(realpathSync(tmp)===tmp&&requested===profile,'seed must be a real directory under the project')
const seed=dirname(dirname(profile))
for(const name of ['sessions','storages','desktop-projects','desktop','plugins'])
  ok(!existsSync(join(seed,name)),'seed profile must not contain operational state')
const cycles=Number(process.argv[3]??1)
ok(Number.isInteger(cycles)&&cycles>=1&&cycles<=30,'cycles 1..30')
process.env.TMPDIR=tmp
const base=mkdtempSync(join(tmp,'dsh-guard-mac-exit-'))
const home=join(base,'home'), dsh=join(base,'dsh-home'), cwd=join(base,'workspace')
const desktop=join(dsh,'profiles/desktop')
const folder=join(dsh,'desktop-projects')
const workspaceId=randomUUID()
const app='/Applications/DeepSeek Harness.app/Contents'
const binary=join(app,'MacOS/DeepSeek Harness')
const runtime=join(app,'Resources/app.asar/dsh')
const entry=join(runtime,'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js')
const report={tested:'Desktop Host IPC',cycles:0,shutdown:0,planCommands:0,modelTurns:0,canceled:0,byteMatches:0,verified:false,clean:false}
function setup(){
  for(const name of [home,dsh,cwd,folder,join(folder,'catalog'),join(folder,'ledger'),join(dsh,'storages'),
    ...['tmp','config','cache','data','state'].map(p=>join(base,p))])mkdirSync(name,{mode:0o700,recursive:true})
  execFileSync('/usr/bin/codesign',['--verify','--deep','--strict','-R',
    '=anchor apple generic and certificate leaf[subject.OU] = "NAN929V4UM" and identifier "com.deepseek.dsh"',dirname(app)])
  const packages=new Set(['node_modules','package.json','cordis.yml','pnpm-lock.yaml','pnpm-workspace.yaml'])
  cpSync(profile,desktop,{recursive:true,verbatimSymlinks:true,filter:path=>{
    if(path!==profile&&!packages.has(path.slice(profile.length+1).split('/')[0]))return false
    const stat=lstatSync(path)
    if(stat.isSymbolicLink()){
      ok(!isAbsolute(readlinkSync(path))&&realpathSync(path).startsWith(profile+'/'),'unsafe package link')
    }else ok(stat.isDirectory()||stat.isFile(),'unsafe package file')
    return true
  }})
  // No saved CLI sessions, account settings, projects or schedules.
  writeFileSync(join(desktop,'cordis.patch.yml'),'- id: session-title-llm\n  disabled: true\n')
  const save=(path,value)=>writeFileSync(path,JSON.stringify(value))
  save(join(folder,'installation.json'),{version:1,verifyOnly:true,macWeekly:false,repo:ROOT,
    tree:{localOnly:true,hosts:[],showValidation:true,startIfAbsent:false}})
  save(join(folder,'catalog/config.json'),{version:1,enableImport:true,hostId:'queue-isolated',
    projects:[{workspaceId,projectId:'queue-check',crossProvider:{},title:'Queue fixture',roots:[cwd]}],
    sources:[{id:'offline',kind:'agy-app-other'}]})
  const date=new Date().toISOString()
  save(join(dsh,'storages/workspace.json'),{unit:{name:'workspace',version:2},
    global:{initialized:true,defaultWorkspaceId:workspaceId,workspaceIds:[workspaceId],archivedSessionIds:[],pinnedSessionIds:[]},
    tables:{workspaces:{[workspaceId]:{path:cwd,title:'Queue isolation',sessionIds:[],createdAt:date,updatedAt:date}}}})
  const plugin=join(desktop,'node_modules/@local/dsh-history-catalog')
  report.plugin=JSON.parse(readFileSync(join(plugin,'package.json'))).version
  report.guardHash=sha(readFileSync(join(plugin,'src/queue-guard.mjs')))
  if(process.env.DSH_GUARD_SOURCE)ok(report.guardHash===sha(readFileSync(join(process.env.DSH_GUARD_SOURCE,'history-mac/src/queue-guard.mjs'))),'guard source mismatch')
}
function launch(){
  const secret=randomBytes(32).toString('base64url')
  const connected=Promise.withResolvers(), exited=Promise.withResolvers()
  let origin,ack=false,stopping=false,started=false
  // Incoming HTTP is only from the launcher to our ephemeral 127.0.0.1
  // listener. Deny external network and access to the user's actual stores.
  const quote=JSON.stringify
  const deny=['.dsh','.codex','.gemini','.config','.ssh','.agents'].map(name=>'(subpath '+quote(join(process.env.HOME,name))+')').join(' ')
  const policy='(version 1)(allow default)(deny network-outbound)(deny file-read* '+deny+')'+
    '(deny file-write* (subpath '+quote(process.env.HOME)+'))(allow file-write* (subpath '+quote(base)+'))'
  const child=spawn('/usr/bin/sandbox-exec',['-p',policy,binary,'--expose-internals',entry,runtime,desktop,
    join(app,'Resources/runtime/primary-runtime')],{
    cwd:desktop,stdio:['ignore','pipe','pipe','ipc'],env:{
      HOME:home,USER:process.env.USER,LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin:/usr/sbin:/sbin',
      ELECTRON_RUN_AS_NODE:'1',DSH_HOME:dsh,DSH_TELEMETRY_DISABLED:'1',TMPDIR:join(base,'tmp'),
      XDG_CONFIG_HOME:join(base,'config'),XDG_CACHE_HOME:join(base,'cache'),XDG_DATA_HOME:join(base,'data'),
      XDG_STATE_HOME:join(base,'state'),CODEX_HOME:join(home,'.codex'),
    },
  })
  const diagnostics=new Set()
  for(const stream of [child.stderr,child.stdout])stream.on('data',data=>{
    for(const text of data.toString().split('\n')) {
      if(/queue preservation unavailable/.test(text))diagnostics.add('guard-unsupported')
      if(/History import is unavailable/.test(text))diagnostics.add('import-unavailable')
      if(/History catalog configuration is unavailable/.test(text))diagnostics.add('catalog-unavailable')
      if(/Cannot find module/.test(text))diagnostics.add('missing-module')
      for(const code of text.match(/\b(?:ERR_[A-Z_]+|EPERM|EACCES|ENOENT|ENOTDIR)\b/g)||[])diagnostics.add(code)
    }
  })
  child.on('message',evt=>{
    if(evt?.type==='starting'&&!started){started=true;child.send({type:'desktop-auth',secret})}
    if(evt?.type==='ready'&&started&&/^http:\/\/127\.0\.0\.1:[0-9]+\/$/.test(evt.url)){
      origin=new URL(evt.url).origin
      connected.resolve()
    }
    if(evt?.type==='shutdown-complete'&&stopping)ack=true
    if(evt?.type==='fatal'){
      connected.reject(Error('host startup'))
    }
  })
  child.once('error',()=>connected.reject(Error('spawn')))
  child.once('exit',(code,signal)=>{
    connected.reject(Error('early exit'))
    exited.resolve({code,signal})
  })
  async function post(path,body) {
    const response=await fetch(origin+'/api/'+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
      headers:{Origin:origin,'Content-Type':'application/json',Cookie:'dsh-desktop-session='+secret},
      body:JSON.stringify(body)})
    ok(response.ok,path+' HTTP '+response.status)
    return response.json()
  }
  async function rpc(method,args){
    ok(['session/create','session/state','session/rename','session/events','session/projections','commands/execute'].includes(method),'unsupported test RPC')
    if(method==='commands/execute')ok(args.line==='/plan'&&!args.submittedAttachments.length,'only empty plan command')
    const response=await post(method,{type:'client-request',rpcId:randomUUID(),method,payload:{args}})
    ok(response.result?.ok,method+' refused')
    return response.result.value
  }
  return {
    ready:()=>Promise.race([connected.promise,delay(50000,null,{ref:false}).then(()=>{throw Error('startup timeout')})]),
    rpc,post,
    async close(){
      stopping=true
      if(child.connected)child.send({type:'shutdown'},()=>{})
      const result=await Promise.race([exited.promise,delay(25000,null,{ref:false})])
      if(!result && child.exitCode===null){
        child.kill('SIGTERM') // only the isolated child; never counts as successful closure
        if(!await Promise.race([exited.promise,delay(5000,null,{ref:false})])){
          child.kill('SIGKILL')
          await exited.promise
        }
      }
      if(diagnostics.size)report.diagnostics=[...diagnostics]
      report.lastExit=result?.code
      if(ack&&result?.code===0&&!result.signal)report.shutdown++
      else throw Error('no clean shutdown')
    },
  }
}
function bytes(){
  const files=globSync(join(dsh,'sessions/*/*/session.v4.jsonl.zstd'))
  if(files.length!==1)return null
  const raw=readFileSync(files[0])
  const events=zstdDecompressSync(raw).toString().trim().split('\n').map(row=>JSON.parse(row))
  return {digest:sha(raw),events,cursor:events.at(-1).seq}
}
async function main(){
  setup()
  let sessionId, queue
  for(let i=0;i<=cycles;i++){
    const child=launch()
    let before, failure
    try{
      await child.ready()
      const {rpc,post}=child
      if(!sessionId){
        sessionId=(await rpc('session/create',{request:{workspaceId}})).sessionId
        ok(typeof sessionId==='string','no test session')
      } else {
        const cold=await rpc('session/projections',{request:{sessionId}})
        ok(cold.kind==='sequenced'&&same(cold.values.inbox,queue),'cold inbox drift')
      }
      await rpc('session/rename',{request:{sessionId,title:'Isolated queue '+i}})
      const pulses=await post('dsh-history-catalog',{action:'hub-pulses'})
      const {queueGuard}=pulses
      report.guard=queueGuard
      ok(queueGuard?.verified && queueGuard.attached>0 && queueGuard.unsupported===0,'guard inactive')
      report.verified=true
      if(i===0) {
        const plan=await rpc('commands/execute',{agentId:sessionId,line:'/plan',submittedAttachments:[]})
        ok(plan.result?.kind==='success','plan command')
        report.planCommands++
      }
      const state=await rpc('session/state',{request:{sessionId}})
      const projected=await rpc('session/projections',{request:{sessionId}})
      // Exercise the same cold-page wire method used by SSH and edit recovery.
      const page=await rpc('session/events',{request:{address:{kind:'session',sessionId},throughSeq:state.cursor,
        beforeSeq:state.cursor+1,maxMessages:80}})
      ok(page.cursor===state.cursor&&page.records.at(-1)?.event?.seq===state.cursor,'history page mismatch')
      ok(state.active && !state.running && !state.pendingInput.length && state.queue?.length===1 &&
        state.queue[0].placement==='context' && projected.asOfSeq===state.cursor,'runtime mismatch')
      const known=(await post('dsh-history-catalog',{action:'hub-pulses'})).states?.[sessionId]
      ok(known?.queued===1 && known.nextStep===1 && !known.claimed,'journal queue mismatch')
      const inbox=projected.values.inbox
      ok(inbox['next-step'].length===1 && !inbox['next-turn'].length &&
         inbox['next-step'][0].source?.kind==='plan-mode','wrong fixture')
      if(queue)ok(same(queue,inbox),'queue order or content drift')
      else queue=inbox
      for(let n=0;n<100;n++){
        try{before=bytes()}catch{}
        if(before?.cursor===state.cursor)break
        await delay(50)
      }
      ok(before?.cursor===state.cursor,'persistence lag')
    } catch(error){failure=error}
    try {await child.close()} catch(error){failure??=error}
    if(failure)throw failure
    const after=bytes()
    report.modelTurns=after.events.filter(e=>e.type==='turn/start').length
    report.canceled=after.events.filter(e=>e.type==='agent/inbox/spliced'&&e.data.outcome==='canceled').length
    ok(after?.digest===before.digest,'exit wrote log changes')
    report.byteMatches++
    ok(!report.modelTurns&&!report.canceled&&!after.events.some(e=>e.type==='step/start'),'turn or canceled inbox')
    if(i)report.cycles++
  }
  report.clean=true
}
try {await main()}
catch(error){
  const reason=String(error.message)
  report.failure=/^[\w /-]{1,72}$/.test(reason)?reason:'isolation or runtime error'
  process.exitCode=1
} finally {
  console.log(JSON.stringify(report))
  rmSync(base,{force:true,recursive:true})
}
