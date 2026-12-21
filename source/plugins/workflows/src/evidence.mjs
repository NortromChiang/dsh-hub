import {mkdirSync,readdirSync,readFileSync,writeFileSync,lstatSync,realpathSync,chmodSync} from 'node:fs'
import {join} from 'node:path'
import {step} from './flow.mjs'
import {check,digest} from './plan.mjs'

function contents(path) {
  check(realpathSync(path)===path,'快照目录已变化')
  const entries=readdirSync(path).sort()
  check(entries.length<=256,'快照文件过多')
  return Object.fromEntries(entries.map(name=>{
    const file=join(path,name)
    const s=lstatSync(file)
    check(s.isFile() && s.nlink===1 && s.size<=64000,'工件越界或超限')
    return [name,readFileSync(file,'utf8')]
  }))
}
export const lastSnapshot=r=>r.evidence.findLast(p=>p.path)
export function material(r,scope) {
  const p=lastSnapshot(r)
  if(!p)return {}
  check(p.path===join(scope,'artifacts',r.id,p.snapshotId),'快照归属错误')
  const data=contents(p.path)
  check(digest(data)===p.hash,'候选文件已变化，请核对现场')
  return data
}
export async function evidence({r,a,result,provider,scope,jobs,profile,signal}){
  if(!['submit','pass'].includes(result.kind))return
  const [,t]=step(r)
  const prev=lastSnapshot(r)
  let dir=prev?.path,snapshotId=prev?.snapshotId
  const old=material(r,scope)
  if(result.kind==='submit'){
    const {files}=result
    check(files&&typeof files==='object'&&!Array.isArray(files)&&Object.keys(files).length,'未交付文件')
    if(r.execution==='isolated')provider.validate(r,files)
    const parent=join(scope,'artifacts',r.id)
    mkdirSync(parent,{recursive:true,mode:0o700})
    check(realpathSync(parent)===parent,'不允许重定向工件')
    snapshotId=a.id
    dir=join(parent,a.id)
    mkdirSync(dir,{mode:0o700})
    for(const [name,body] of Object.entries({...old,...files})){
      check(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name) && typeof body==='string'&&Buffer.byteLength(body)<=64000,'只允许小型单层文本工件')
      check(r.execution==='isolated'||profile.outputs.includes(name),'未获准写入该文件')
      writeFileSync(join(dir,name),body,{flag:'wx',mode:0o400})
    }
    chmodSync(dir,0o500)
  }
  check(dir,'没有可验收的版本')
  const files=contents(dir)
  const hash=digest(files)
  const manifest=Object.entries(files).map(([name,text])=>({name,bytes:Buffer.byteLength(text),sha256:digest(text)}))
  const jobId=a.id
  signal.throwIfAborted()
  jobs.start({jobId,check:'verify',cwd:dir})
  const cancel=()=>{try{jobs.cancel(jobId)}catch{/* never infer cancellation */}}
  signal.addEventListener('abort',cancel,{once:true})
  let job
  try{job=await jobs.wait(jobId)}finally{signal.removeEventListener('abort',cancel)}
  check(['passed','failed','timed-out','cancelled'].includes(job.state),'检查作业状态待核对')
  check(!signal.aborted && job.state!=='cancelled','检查已中断，保留候选待核对')
  check(digest(contents(dir))===hash,'检查期间文件发生变化')
  return {jobId,actionId:a.id,snapshotId,path:dir,hash,manifest,
    check:{source:'Host independent Node process',jobId,exitCode:job.exitCode,
      state:job.state,startedAt:job.startedAt,finishedAt:job.finishedAt,scriptSha256:job.scriptSha256,
      stdout:(job.stdout||'').slice(0,1024),stderr:(job.stderr||'').slice(0,512)},
    projectPlanHash:r.planHash,designHash:t?.design?.hash,designVersion:t?.design?.version,
    stageId:a.stageId,taskId:a.taskId,role:a.binding.role,exitCode:job.exitCode,
    ok:job.state==='passed'&&job.exitCode===0,summary:(job.stdout||job.stderr||job.state).trim().slice(0,750)}
}
