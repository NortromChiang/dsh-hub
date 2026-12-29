// Read-only DSH deployment probe. Emits no credentials, native IDs, paths or transcript text.
import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [folder, file, routes] = process.argv.slice(2)
const modes = routes ? JSON.parse(routes) : {codex:'proxy',agy:'proxy'}
const source = name => import(pathToFileURL(join(folder,'src',name+'.mjs')).href)
const {openCodexSource, verifiedCodexVersion} = await source('codex')
const {checkHistory} = await source('compatibility')
const {createAgySource} = await source('agy')
const cfg=JSON.parse(readFileSync(file,'utf8'))
const report={platform:process.platform,disabled:[]}
const proxies=new Set()
for (const kind of ['codex','agy']) {
  const rows=cfg.sources.filter(s=>s.kind===kind)
  assert.ok(['disabled','proxy','direct'].includes(modes[kind]),'Unknown CLI mode')
  assert.equal(rows.length,modes[kind]==='disabled'?0:1,'CLI registration mismatch')
  if (modes[kind]==='proxy') {
    const proxy=rows[0].proxy
    assert.match(proxy,/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}\/?$/u)
    const origin=new URL(proxy).origin
    assert.ok(!proxies.has(origin),'Conflicting CLI proxies')
    proxies.add(origin)
  } else if (modes[kind]==='direct') assert.equal(rows[0].proxy,undefined,'Unexpected proxy')
}
for (const kind of ['codex','agy']) {
  if (modes[kind]==='disabled') {report.disabled.push(kind);continue}
  const item=cfg.sources.find(s=>s.kind===kind)
  const env={...process.env, AGY_CLI_DISABLE_AUTO_UPDATE:'true'}
  for (const key of Object.keys(env)) {
    if (/^(?:http|https|all|no|codingns_codex|codingns_antigravity)_proxy$/iu.test(key)) delete env[key]
  }
  if (item.proxy) env[kind==='codex'?'CODINGNS_CODEX_PROXY':'CODINGNS_ANTIGRAVITY_PROXY']=item.proxy
  const banner=execFileSync(item.command,['--version'],{env,encoding:'utf8',timeout:12000,stdio:['ignore','pipe','ignore']}).trim()
  const version=banner.match(/\b\d+\.\d+\.\d+(?:-[a-z]+\.[\d.]+)?/u)?.[0]
  assert.ok(version,'CLI version unavailable')
  const options={hostId:cfg.hostId,command:item.command,cwd:item.cwd,env}
  if(kind==='codex'){
    const src=await openCodexSource({...options,codexHome:item.codexHome,pageSize:25})
    try{
      const readonly = {}
      const audit = {...src, verifyContinuation:async entry=>{
        const result = await src.verifyContinuation(entry)
        if(result?.mode==='readonly'){
          const reason=result.reason
          assert.ok(['codex-archived','codex-agent-child','codex-provider-mismatch',
                     'codex-thread-busy','codex-unconfirmed-turn'].includes(reason),'Unexpected read-only reason')
          readonly[reason] = (readonly[reason]??0) + 1
        }
        return result
      }}
      report.codex={version,longStream:env.DSH_CODEX_LONG_STREAM==='1',pinned:!!verifiedCodexVersion(process.platform,banner),
        ...await checkHistory(audit,{samples:3,requireRecord:true}), readonly}
    }finally{await src.close()}
  }else{
    const src=createAgySource(options)
    try{
      const result=await src.listPage('sessions',null)
      assert.ok(Array.isArray(result.records))
      report.agy={version,acpList:true,records:result.records.length}
    }finally{await src.close?.()}
  }
}
console.log(JSON.stringify(report))
