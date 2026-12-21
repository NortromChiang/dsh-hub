import {mkdtemp,rm,writeFile,mkdir,appendFile} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {randomUUID} from 'node:crypto'
const lib=process.env.CODINGNS_STAGE0_RUNTIME_DIR
const {Context}=await import(lib+'/cordis/lib/index.js')
const {JsonlSessionPersistence}=await import(lib+'/dsh-session-persistence-jsonl/lib/index.js')
const {SESSION_FORMAT_VERSION}=await import(lib+'/dsh-session/lib/index.js')
export async function storage(t){
 const dir=await mkdtemp(join(process.env.TMPDIR,'seed-'))
 t.after(()=>rm(dir,{recursive:true,force:true}))
 const root=join(dir,'sessions')
 const persistence=new JsonlSessionPersistence(new Context(),{root,compression:'none'})
 async function create(cwd,messages){
   const id='session-'+randomUUID(),header={cwd,id,version:SESSION_FORMAT_VERSION,createdAt:Date.now(),isSeeded:false,delegationDepth:0}
   const path=persistence.locate(header).path
   await mkdir(dirname(path),{recursive:true})
   const format=persistence.generationFormat
   await writeFile(path,JSON.stringify(format.encodeHeader(header,0))+'\n')
   let seq=0
   const append=async texts=>{
     const events=texts.map(text=>({seq:seq++,type:'user/message',time:Date.now(),surfaceOp:'append',
        data:{id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]}}))
     await appendFile(path,events.map(event=>JSON.stringify(format.encodeEvent(event))).join('\n')+'\n')
     return events
   }
   const events=await append(messages)
   return {id,path,events,append}
 }
 return {persistence,create,dir,indexPath:join(dir,'local.search.sqlite')}
}
