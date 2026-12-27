/**
 * Cache only the anonymous immutable client scripts attested by this SSH
 * connection. The boot HTML, credentials, accounts and API are never cached.
 */
import {createHash, randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {open, mkdir, lstat, realpath, rename, unlink, writeFile} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {get,createServer as httpServer} from 'node:http'
import {createServer,connect} from 'node:net'
import {once} from 'node:events'
import {gzip,gunzip} from 'node:zlib'
import {promisify} from 'node:util'

const unzip=promisify(gunzip),zip=promisify(gzip)
const loopback='127.0.0.1'
const mib=1024*1024
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value)
const transfers=new Map()
export const clientBatch=/^\/plugins\/\?\?(?:[@a-zA-Z0-9/._-]+\/client\.js,)*[@a-zA-Z0-9/._-]+\/client\.js&rev=[a-f0-9]{8,64}$/

function describe(paths,proofs){
  let size=0
  if(!Array.isArray(paths)||!Array.isArray(proofs)||paths.length!==proofs.length||
     !paths.length||paths.length>6||new Set(paths).size!==paths.length)return
  const rows=[]
  for(const [i,path] of paths.entries()){
    const proof=proofs[i]
    if(typeof path!=='string'||path.length>4096||path.includes('..')||!clientBatch.test(path)||
       !Number.isInteger(proof?.size)||proof.size>12*mib||!digest(proof.sha256)||!digest(proof.prefix))return
    const trailer=Buffer.from(path.slice(path.lastIndexOf('&rev='))+'\n')
    if(proof.size<=trailer.length||(size+=proof.size)>24*mib)return
    rows.push({path,trailer,proof})
  }
  return rows
}

async function readCache(file,size){
  const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const st=await fd.stat()
    if(!st.isFile()||st.uid!==process.getuid()||st.nlink!==1||(st.mode&0o077)||st.size!==size)return
    const buf=Buffer.alloc(size)
    if((await fd.read(buf,0,size,0)).bytesRead===size)return buf
  }finally{await fd.close()}
}

async function download(port,{path,proof,trailer},signal){
  const req=get({host:loopback,port,path,agent:false,signal,headers:{'Accept-Encoding':'gzip'}})
  const [res]=await once(req,'response')
  req.on('error',()=>res.destroy())
  try{
    const h=res.headers
    if(res.statusCode!==200||h['set-cookie']||h['cache-control']!=='public, max-age=31536000, immutable'||
       !/^(?:text|application)\/javascript(?:;|$)/i.test(h['content-type'])||
       ![undefined,'gzip'].includes(h['content-encoding']))return
    const chunks=[]
    let size=0
    for await(const part of res){
      if((size+=part.length)>12*mib)return
      chunks.push(part)
    }
    const raw=Buffer.concat(chunks)
    const body=h['content-encoding']==='gzip'?await unzip(raw,{maxOutputLength:proof.size}):raw
    if(body.length!==proof.size||sha(body)!==proof.sha256||!body.subarray(-trailer.length).equals(trailer))return
    return body.subarray(0,-trailer.length)
  }finally{res.destroy()}
}

// Keep one bounded slot per batch in the private cache. Different installations
// can share the exact prefix, never the final check for the target revision.
async function prefixFor(dir,slot,port,row,signal){
  const {proof,trailer}=row
  const file=join(dir,'client-'+slot+'.bin')
  const size=proof.size-trailer.length
  const cached=await readCache(file,size).catch(()=>null)
  if(cached&&sha(cached)===proof.prefix)return cached
  const body=await download(port,row,signal)
  if(!body||sha(body)!==proof.prefix)return
  const tmp=file+'.'+randomUUID()
  try{
    await writeFile(tmp,body,{flag:'wx',mode:0o600})
    await rename(tmp,file)
  }catch{await unlink(tmp).catch(()=>{})}
  return body
}

export async function verifiedScripts(dir,port,paths,proofs,signal){
  if(!Number.isInteger(port)||port<1024||port>65535)return
  const rows=describe(paths,proofs)
  if(!rows||signal.aborted)return
  try{
    const parent=dirname(dir)
    const base=await lstat(parent)
    if(!base.isDirectory()||base.uid!==process.getuid()||(base.mode&0o022)||await realpath(parent)!==parent)return
    await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e})
    const info=await lstat(dir)
    if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o077)||await realpath(dir)!==dir)return
    const capable=AbortSignal.any([signal,AbortSignal.timeout(10_000)])
    const result=await Promise.all(rows.map(async(row,i)=>{
      const {proof,trailer,path}=row
      const key=dir+'/'+proof.prefix
      let pending=transfers.get(key)
      if(!pending){
        pending=prefixFor(dir,i,port,row,capable).finally(()=>transfers.delete(key))
        transfers.set(key,pending)
      }
      const prefix=await pending
      if(!prefix||capable.aborted||prefix.length+trailer.length!==proof.size)return
      const bytes=Buffer.concat([prefix,trailer])
      // Match the Web carrier's gzip representation. Uncompressed large
      // scripts exceed Chromium's per-entry in-memory cache on this Host.
      if(sha(bytes)===proof.sha256)return [path,await zip(bytes,{level:1})]
    }))
    if(result.every(Boolean))return new Map(result)
  }catch{} // Missing, mismatched or unavailable assets use the normal Web launch.
}

// Learn only the fixed HTTP/1.1 switching-protocols status at the start
// of a response. No request data, headers, frames or bodies are retained.
// The Host invalidates its temporary Peer when the Mux socket goes away.
const switching=Buffer.from('HTTP/1.1 101 ')
function watchUpgrade(peer,accepted){
  let offset=0
  const observe=chunk=>{
    const length=Math.min(chunk.length,switching.length-offset)
    if(!chunk.subarray(0,length).equals(switching.subarray(offset,offset+length)))
      return peer.off('data',observe)
    offset+=length
    if(offset===switching.length){peer.off('data',observe);accepted()}
  }
  peer.on('data',observe)
}

// Before login, serve only verified static GETs with Connection: close.
// After activation, pipe bytes to the original SSH forward. The static
// HTTP server never receives a DSH login, API request, upload or WebSocket.
export async function bootEndpoint(port,requested,scripts,valid){
  const validPort=n=>Number.isInteger(n)&&n>=1024&&n<=65535
  if(!validPort(port)||requested!==0&&(!validPort(requested)||requested===port))throw Error('Invalid forward')
  let live=!scripts,closed=false,authority,owner,mux,lost
  const sockets=new Set()
  const local=httpServer({requestTimeout:2500,headersTimeout:2500},(req,res)=>{
    res.setHeader('Connection','close')
    const bytes=!live&&valid()&&req.headers.host===authority&&req.method==='GET'&&
      req.headers['sec-fetch-dest']==='script'&&req.headers['sec-fetch-site']!=='cross-site'&&
      /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'])&&scripts?.get(req.url)
    if(!bytes)return res.writeHead(404,{'Cache-Control':'no-store'}).end()
    res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Content-Encoding':'gzip','Content-Length':bytes.length,
      'X-Content-Type-Options':'nosniff','Cache-Control':'public, max-age=31536000, immutable'}).end(bytes)
  })
  const server=createServer(socket=>{
    if(closed||!valid()||socket.remoteAddress!==loopback||sockets.size>=64)return socket.destroy()
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
    if(!live){
      socket.on('error',()=>socket.destroy())
      socket.setTimeout(2500,()=>socket.destroy())
      local.emit('connection',socket)
      return
    }
    const peer=connect({host:loopback,port})
    const stop=()=>{socket.destroy();peer.destroy()}
    // Pipe both directions with backpressure. Let a normal EOF flush
    // the other side's buffered bytes before closing.
    for(const side of [socket,peer]){
      side.on('error',stop)
      side.once('close',()=>{if(!side.readableEnded)stop()})
    }
    const started=owner
    if(started)watchUpgrade(peer,()=>{
      if(closed||!valid()||started!==owner)return
      mux=peer
      lost=undefined
      peer.once('close',()=>{
        if(!closed&&valid()&&owner===started&&mux===peer){
          mux=undefined
          lost=randomUUID()
        }
      })
    })
    socket.pipe(peer)
    peer.pipe(socket)
  })
  const drain=()=>{for(const socket of sockets)socket.destroy()}
  function close(){
    closed=true
    scripts=null
    owner=mux=lost=undefined
    drain()
    server.close()
  }
  server.listen(requested,loopback)
  try{await once(server,'listening')}catch(e){close();throw e}
  if(!valid()){close();throw Error('Stale forward')}
  const bound=server.address().port
  authority=loopback+':'+bound
  return {
    port:bound,origin:'http://'+authority,close,
    get priming(){return !live},
    get lost(){return lost},
    owns(channel){return !!channel&&channel===owner&&!closed&&valid()},
    activate(channel){
      if(closed||!valid())return false
      // A fresh full document supersedes the previous operator. Pairing
      // another session in an existing document never calls activate.
      owner=channel
      mux=lost=undefined
      if(!live){live=true;scripts=null;drain()}
      return true
    }
  }
}
