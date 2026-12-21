import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const kinds = new Map([
  ['image/png',['png', b=>b.subarray(0,8).toString('hex')==='89504e470d0a1a0a']],
  ['image/jpeg',['jpg', b=>b.subarray(0,3).toString('hex')==='ffd8ff']],
  ['image/webp',['webp', b=>b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WEBP']],
  ['image/gif',['gif', b=>/^GIF8[79]a$/.test(b.toString('ascii',0,6))]],
])
export function sideInput(body, adapterId, platform=process.platform) {
  const permission=body.permission??'conversation'
  if (!['question','conversation','project-read','full-access'].includes(permission) ||
      (permission==='full-access' && !['codex','antigravity','deepseek'].includes(adapterId)) ||
      (permission==='project-read' && (platform!=='linux'||!['codex','antigravity'].includes(adapterId))))
    throw Error('Side permission unavailable')
  const files=body.images??[]
  if (!Array.isArray(files)||files.length>4) throw Error('Side image count')
  let size=0
  const images=files.map((f,i)=>{
    const kind=kinds.get(f?.mediaType)
    if (!kind || Object.keys(f).some(k=>!['mediaType','data'].includes(k)) ||
      typeof f.data!=='string' || f.data.length>11200000) throw Error('Side image type')
    const b=Buffer.from(f.data,'base64')
    size+=b.length
    if (size>8*1024*1024 || b.length<12 || !kind[1](b) || b.toString('base64')!==f.data)
      throw Error('Side image rejected')
    return {type:'image',mediaType:f.mediaType,name:'image-'+(i+1)+'.'+kind[0],data:f.data}
  })
  return {permission,images}
}

// Browser requests cannot name files. Every image is a fresh, private regular file
// for the lifetime of this single driver call, including abort and error paths.
export async function withCliImages(images, run) {
  if (!images.length) return run([])
  const dir=await mkdtemp(join(tmpdir(),'dsh-side-'))
  try {
    const attachments=[]
    for (const image of images) {
      const path=join(dir,image.name)
      await writeFile(path,Buffer.from(image.data,'base64'),{flag:'wx',mode:0o600})
      attachments.push({kind:'image',name:image.name,mimeType:image.mediaType,path})
    }
    return await run(attachments)
  } finally { await rm(dir,{recursive:true,force:true}) }
}
