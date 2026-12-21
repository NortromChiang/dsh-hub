// One cache per running desktop Host. No project, profile or workspace argument
// reaches the command. Only a normalized weekly percentage and reset leave here.
const minute=60_000
const interval=15*minute
const empty=()=>({codex:null,gemini:null,claude:null})

function bucket(row,now){
  if(!row||!Number.isFinite(row.usedPercent)||row.usedPercent<0||row.usedPercent>100)return null
  if(row.resetsAt===null)return {usedPercent:row.usedPercent,resetsAt:null}
  if(typeof row.resetsAt!=='string'||!/^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/u.test(row.resetsAt))return null
  const reset=Date.parse(row.resetsAt)
  if(!Number.isFinite(reset)||reset<=now)return null
  return {usedPercent:row.usedPercent,resetsAt:new Date(reset).toISOString()}
}

export function weeklyCache(read,clock=Date.now){
  let saved,active,failures=0
  const controller=new AbortController()
  async function update(manual){
    let data
    try{data=await read(controller.signal)}catch{/* No stale values after a failed check. */}
    const checkedAt=clock()
    const result=empty()
    for(const name of Object.keys(result))result[name]=bucket(data?.[name],checkedAt)
    const available=Object.values(result).filter(Boolean)
    failures=available.length?0:Math.min(5,failures+1)
    const lifetime=failures?Math.min(interval,minute*2**(failures-1)):interval
    const nextAt=Math.min(checkedAt+lifetime,...available.filter(x=>x.resetsAt).map(x=>Date.parse(x.resetsAt)))
    // One explicit check can bypass the regular cache after a CLI account switch.
    // Never allow repeated clicks to drive requests faster than this limit.
    const manualAt=checkedAt+(failures?lifetime:manual?30_000:0)
    saved={...result,checkedAt,nextAt,manualAt}
    return saved
  }
  return {
    get(manual=false){
      if(controller.signal.aborted)return Promise.resolve(empty())
      if(active)return active
      const now=clock()
      if(saved&&now>=saved.checkedAt&&now<saved.nextAt&&(!manual||now<saved.manualAt))return Promise.resolve(saved)
      active=update(manual).finally(()=>{active=null})
      return active
    },
    close(){controller.abort();saved=null},
  }
}

export function weeklySource(settings,launch){
  return signal=>new Promise((resolve,reject)=>{
    if(!settings.weekly||signal.aborted){resolve(null);return}
    const proc=launch('/usr/bin/python3',['-B',settings.weekly,'0','--weekly'],{
      cwd:settings.repo,env:settings.child,stdio:['ignore','pipe','ignore'],signal,
      timeout:85_000,killSignal:'SIGTERM',
    })
    let buffer=''
    proc.once('error',reject)
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('error',reject)
    proc.stdout.on('data',part=>{
      if(buffer===null)return
      if((buffer+=part).length>8192){buffer=null;proc.kill();resolve(null)}
    })
    proc.once('close',code=>{
      if(code!==0||!buffer)return resolve(null)
      try{resolve(JSON.parse(buffer))}catch{resolve(null)}
    })
  })
}
