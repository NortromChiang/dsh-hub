// Read-only Mac preflight for an isolated workflow acceptance Host. No prompt,
// session creation, history continuation or profile writes. Never print raw CLI
// output, identity fields, account fingerprints, environment or native IDs.
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {homedir} from 'node:os'
import {basename,dirname,isAbsolute,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,
  rmSync,symlinkSync,writeFileSync} from 'node:fs'

const here = import.meta.dirname
const hub = resolve(here,'../..')
const project = dirname(hub)
const stage = join(project,'_tmp','wf-impl')
const workspace = join(stage,'live-work')
const configPath = join(homedir(),'.dsh','desktop-projects/catalog/config.json')
const target = join(stage,'live-bindings.json')
const hash = value => createHash('sha256').update(value).digest('hex')
function check(ok,code) {
  if(!ok) throw Object.assign(Error(code),{smokeCode:code})
}
const safe = err => err?.smokeCode ?? 'PROBE_UNAVAILABLE'
function privateOwned(file,dir=false) {
  const st = lstatSync(file)
  check(realpathSync(file) === file && (dir?st.isDirectory():st.isFile()&&st.nlink===1) &&
    st.uid===process.getuid() && !(st.mode&0o077),'UNSAFE_INPUT')
}
function workspacePath() {
  mkdirSync(workspace,{recursive:true,mode:0o700})
  privateOwned(stage,true)
  privateOwned(workspace,true)
  return workspace
}
function configured() {
  check(process.platform==='darwin','MAC_ONLY')
  privateOwned(configPath)
  const cfg = JSON.parse(readFileSync(configPath,'utf8'))
  check(typeof cfg.hostId==='string'&&cfg.hostId.trim()&&Array.isArray(cfg.sources),'NO_MAC_PROFILE')
  const items = ['codex','agy'].map(kind=>{
    const rows = cfg.sources.filter(row=>row.kind===kind)
    check(rows.length===1 && isAbsolute(rows[0].command) && basename(rows[0].command)===kind,'BAD_CLI_PATH')
    const {proxy} = rows[0]
    if(proxy){
      const url = URL.parse(proxy)
      check(url?.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname)
        && !url.username && !url.password && url.pathname==='/' && !url.search && !url.hash,'BAD_PROXY')
    }
    return [kind,rows[0]]
  })
  return {hostId:cfg.hostId,enableImport:cfg.enableImport,...Object.fromEntries(items)}
}

// Return an allowlisted environment for spawn(), not a copy of process.env.
// The caller provides its own isolated DSH_HOME and workflow config.
export function smokeEnvironment() {
  const {codex,agy} = configured()
  check(isAbsolute(codex.codexHome),'BAD_CODEX_HOME')
  const path = [...new Set([dirname(codex.command),dirname(agy.command),dirname(process.execPath),
    '/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'])].join(':')
  return {HOME:homedir(),PATH:path,TMPDIR:stage,LANG:'en_US.UTF-8',PYTHONDONTWRITEBYTECODE:'1',
    CODEX_HOME:codex.codexHome,AGY_CLI_DISABLE_AUTO_UPDATE:'true',DSH_TELEMETRY_DISABLED:'1',
    ...(codex.proxy ? {CODINGNS_CODEX_PROXY:codex.proxy} : {}),
    ...(agy.proxy ? {CODINGNS_ANTIGRAVITY_PROXY:agy.proxy} : {})}
}

function python(script, input) {
  return JSON.parse(execFileSync('python3',['-B','-c',script],{
    encoding:'utf8',cwd:here,env:smokeEnvironment(),input:JSON.stringify(input),
    stdio:['pipe','pipe','ignore'],timeout:10000
  }))
}
function baseline() {
  const m = python('from active_releases import CURRENT,manifest;import json;m=manifest();print(json.dumps(dict(root=str(CURRENT),host=m["host"],profile=m["profiles"]["mac"])))')
  check(m.root===join(hub,'release') && m.host==='0.4.0-rc.1' &&
    m.profile['@jingyi0605/codingns4dsh'].version==='0.2.3-beta.10.ux.35','BASELINE_CHANGED')
  return {...m,cli:JSON.parse(readFileSync(join(m.root,'acceptance.json'),'utf8')).mac.cli}
}
function releaseFile(spec) {
  const file=join(hub,'release/latest',spec.file)
  check(realpathSync(file)===file && hash(readFileSync(file))===spec.sha256,'PACKAGE_CHECKSUM')
  return file
}
export function codingnsRelease() {
  return releaseFile(baseline().profile['@jingyi0605/codingns4dsh'])
}
function unpack(root, spec, subpath) {
  const file = releaseFile(spec)
  execFileSync('/usr/bin/tar',['-xzf',file,'-C',root,'package/package.json','package/'+subpath],
    {env:smokeEnvironment(),stdio:'ignore',timeout:15000})
  check(JSON.parse(readFileSync(join(root,'package/package.json'),'utf8')).version===spec.version,'PACKAGE_VERSION')
  return join(root,'package',subpath)
}
function checkCli(kind,cfg,env,ref) {
  const team=kind==='codex'?'2DC432GLL2':'EQHXZ8M8AV'
  try {
    execFileSync('/usr/bin/codesign',['--verify','--strict',
      '-R=anchor apple generic and certificate leaf[subject.OU] = "'+team+'"',
      realpathSync(cfg[kind].command)],{env,timeout:15000,stdio:'ignore'})
  } catch { check(false,'CLI_SIGNATURE_CHANGED') }
  const version=execFileSync(cfg[kind].command,['--version'],{encoding:'utf8',cwd:workspace,
    env,timeout:12000,stdio:['ignore','pipe','ignore']}).trim().match(/\b\d+\.\d+\.\d+(?:-[a-z]+\.[\d.]+)?/u)?.[0]
  check(version && version===ref.cli[kind].version,'CLI_VERSION_CHANGED')
  return version
}

export async function readIdentity(kind) {
  check(['agy','codex'].includes(kind),'UNSUPPORTED_PROVIDER')
  const cwd=workspacePath(), cfg=configured(), env=smokeEnvironment(), ref=baseline()
  const temp=mkdtempSync(join(stage,'wf-identity-'))
  let src
  try {
    const item=cfg[kind]
    checkCli(kind,cfg,env,ref)
    const source=unpack(temp,ref.profile['@local/dsh-history-catalog'],'src')
    const options={cwd,hostId:cfg.hostId,env,command:item.command}
    if(kind==='codex'){
      // The accepted Mac version is newer than the catalog's static pin.
      // Let openCodexSource run its own protocol checks, just as cli-probe does.
      const {openCodexSource}=await import(pathToFileURL(join(source,'codex.mjs')))
      src=await openCodexSource({...options,codexHome:item.codexHome,pageSize:25})
    }else{
      check(cfg.enableImport===true && item.ownershipProofs?.length,'AGY_PROOF_UNAVAILABLE')
      const {createAgySource}=await import(pathToFileURL(join(source,'agy.mjs')))
      src=createAgySource({...options,ownershipProofs:item.ownershipProofs,proofTempDir:temp,
        cloneLogDirectory:dirname(dirname(configPath))})
    }
    const proof=await src.identity()
    check(proof?.hostId===cfg.hostId && proof.vendor===kind && proof.accountScope && proof.storeId,
      kind==='agy'?'AGY_LOGIN_UNCONFIRMED':'CODEX_LOGIN_UNCONFIRMED')
    return {account:proof.accountScope,storeId:proof.storeId}
  } catch(e) { throw Object.assign(Error(safe(e)),{smokeCode:safe(e)}) }
  finally {try{await src?.close?.()}finally{rmSync(temp,{recursive:true,force:true})}}
}

async function probe() {
  const cfg=configured(),env=smokeEnvironment(),ref=baseline(),cwd=workspacePath()
  check(readdirSync(cwd).length===0,'TEST_WORKSPACE_NOT_BLANK')
  const temp=mkdtempSync(join(stage,'wf-catalog-'))
  const routes={},choices={},report={}
  try {
    const build=unpack(temp,ref.profile['@jingyi0605/codingns4dsh'],'data/build/dist')
    const modules=python('import sys,json;sys.path.insert(0,"..");from hub_config import load;print(json.dumps(load()["desktop"]["node_modules"]))')
    check(realpathSync(modules)===modules && lstatSync(modules).isDirectory(),'MODULES_UNAVAILABLE')
    symlinkSync(modules,join(temp,'node_modules'),'dir')
    for (const kind of ['codex','agy']){
      let driver
      const result=report[kind]={ok:false}
      try {
        result.version=checkCli(kind,cfg,env,ref)
        result.signature=true
        if(kind==='codex')result.staticPin=ref.cli.codex.pinned===true
        const id=await readIdentity(kind)
        result.identity=true
        const module = kind==='codex' ? 'codex-driver.js' : 'antigravity-driver.js'
        const api=await import(pathToFileURL(join(build,'host/cli-adapters',module)))
        const Driver=kind==='codex'?api.CodexAppServerDriver:api.AntigravityDriver
        driver=new Driver({subscriptionOnly:true,binaries:[cfg[kind].command],codexHome:cfg.codex.codexHome})
        const detected=await driver.detect()
        check(detected.installed && realpathSync(detected.command)===realpathSync(cfg[kind].command),'CLI_PATH_CHANGED')
        const data=await driver.listModels()
        check(!data.fallback && !data.nativeCatalogState && !data.nativeRefreshPending &&
          (kind==='agy'||data.officialSubscription===true),'LIVE_MODELS_UNCONFIRMED')
        const models=data.groups.flatMap(group=>group.models).filter(m=>m.id!=='provider-default' && m.source!=='magpie')
          .map(({id,efforts})=>({id,efforts}))
        result.liveCatalog=true
        let pick
        try {
          pick=python('import json,sys;from verify import smoke_choice;print(json.dumps(smoke_choice(*json.load(sys.stdin))))',
            [kind==='agy'?'antigravity':kind,models])
        }catch{check(false,'NO_VERIFIED_LOW_MODEL')}
        check(models.filter(m=>m.id===pick.modelId).length===1,'AMBIGUOUS_MODEL')
        const again=await readIdentity(kind)
        check(id.account===again.account && id.storeId===again.storeId,'ACCOUNT_CHANGED')
        routes[kind]=id
        choices[kind]={provider:kind,model:pick.modelId,effort:pick.effortId}
        Object.assign(result,{ok:true,...choices[kind]})
      }catch(e){result.code=safe(e)}
      finally{await driver?.dispose?.()}
    }
    const ready = Object.values(report).every(item=>item.ok)
    const output={issuedAt:Date.now(),ready,hostId:cfg.hostId,root:cwd,routes,choices}
    const path=join(temp,'bindings-'+randomUUID())
    writeFileSync(path,JSON.stringify(output)+'\n',{flag:'wx',mode:0o600})
    renameSync(path,target)
    console.log(JSON.stringify({ready,report}))
    if(!ready)process.exitCode=1
  } finally {rmSync(temp,{recursive:true,force:true})}
}

if (process.argv[1] && resolve(process.argv[1])===import.meta.filename) {
  try {
    const cwd=workspacePath()
    if(process.argv[2]==='--probe'){
      // Running in a clean child keeps the adapter’s internal CLI detection isolated.
      await probe()
    }else{
      const {status,stdout}=await import('node:child_process').then(({spawnSync})=>spawnSync(process.execPath,
        [import.meta.filename,'--probe'],{env:smokeEnvironment(),cwd,encoding:'utf8',timeout:145000,stdio:['ignore','pipe','ignore']}))
      const data=JSON.parse(stdout)
      console.log(JSON.stringify(data))
      if(status!==0)process.exitCode=1
    }
  }catch(e){console.log(JSON.stringify({ready:false,code:safe(e)}));process.exitCode=1}
}
