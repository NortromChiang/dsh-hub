import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile,writeFile,symlink,unlink,chmod,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer,request} from 'node:http'
import {once} from 'node:events'
import {createHash,randomBytes} from 'node:crypto'
import {gzipSync,gunzipSync} from 'node:zlib'
import {bootEndpoint,verifiedScripts} from '../src/web-batches.mjs'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const script='boot();\n//# sourceMappingURL=??example/client.js.map'
const point=rev=>{
  const raw=Buffer.from(script+'&rev='+rev+'\n')
  return {url:'/plugins/??example/client.js&rev='+rev,raw,proof:{sha256:sha(raw),size:raw.length,prefix:sha(script)}}
}
const a=point('0123456789ab'),b=point('abcdef123456')
async function fixture(t,serve){
  const base=await mkdtemp(join(tmpdir(),'standby-'))
  const server=createServer(serve)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    server.close()
    server.closeAllConnections()
    await rm(base,{recursive:true,force:true})
  })
  const storage=join(base,'scripts')
  const port=server.address().port
  const verify=({url,proof},signal=new AbortController().signal)=>verifiedScripts(storage,port,[url],[proof],signal)
  return {port,storage,verify}
}
function send(res,raw,extra={}){
  res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Content-Encoding':'gzip',
    'Cache-Control':'public, max-age=31536000, immutable',...extra}).end(gzipSync(raw))
}
test('coalesced cold and disk-warm scripts exactly match each Host including its own revision',async t=>{
  const calls=[]
  const {verify,storage}=await fixture(t,(req,res)=>{
    calls.push([req.url,req.headers.authorization,req.headers.cookie])
    setTimeout(()=>send(res,req.url===a.url?a.raw:b.raw),30)
  })
  const hosts=[a,b,b,a,b,a]
  const results=await Promise.all(hosts.map(item=>verify(item)))
  for(const [index,row] of hosts.entries())assert.deepEqual(gunzipSync(results[index].get(row.url)),row.raw)
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].slice(1),[undefined,undefined])
  assert.deepEqual(gunzipSync((await verify(b)).get(b.url)),b.raw)
  const path=join(storage,'client-0.bin')
  assert.equal((await stat(storage)).mode&0o077,0)
  assert.equal((await stat(path)).mode&0o077,0)
  assert.equal((await readFile(path)).toString(),script)
  assert.equal(await verify({...a,proof:{...a.proof,sha256:b.proof.sha256}}),undefined)
  assert.equal(calls.length,1)
  await writeFile(path,Buffer.alloc(script.length))
  assert.deepEqual(gunzipSync((await verify(a)).get(a.url)),a.raw)
  assert.equal(calls.length,2)
  const outside=join(storage,'sentinel')
  await writeFile(outside,'keep')
  await unlink(path)
  await symlink(outside,path)
  assert.deepEqual(gunzipSync((await verify(b)).get(b.url)),b.raw)
  assert.equal(await readFile(outside,'utf8'),'keep')
  assert.equal(calls.length,3)
  await chmod(storage,0o755)
  assert.equal(await verify(b),undefined)
})
test('cache cannot request arbitrary resources, follow redirects, cache cookies or accept partial proof',async t=>{
  let count=0,mode
  const {verify,port,storage}=await fixture(t,(req,res)=>{
    count++
    if(mode==='redirect')return res.writeHead(302,{Location:'/api/connection'}).end()
    if(mode==='private')return send(res,a.raw,{'Cache-Control':'private'})
    if(mode==='cookie')return send(res,a.raw,{'Set-Cookie':'test=value'})
    if(mode==='compressed')return send(res,Buffer.alloc(10000))
    if(mode==='html')return send(res,a.raw,{'Content-Type':'text/html'})
    send(res,b.raw)
  })
  for(const url of ['/','/api/connection',a.url+'&secret=1',a.url.replace('example','../example'),'http://example.invalid'+a.url])
    assert.equal(await verify({...a,url}),undefined)
  for(const proof of [null,{...a.proof,prefix:'../'}, {...a.proof,size:0}, {...a.proof,size:64*1024*1024}])
    assert.equal(await verify({...a,proof}),undefined)
  assert.equal(await verify(a,AbortSignal.abort()),undefined)
  assert.equal(await verifiedScripts(storage,port,[a.url,a.url],[a.proof,a.proof],new AbortController().signal),undefined)
  assert.equal(count,0)
  for(mode of ['redirect','private','cookie','compressed','html','different'])assert.equal(await verify(a),undefined)
  assert.equal(count,6)
})

const sendRequest=(url,options={},payload)=>new Promise((resolve,reject)=>{
  const req=request(url,{...options,agent:false},r=>{
    const chunks=[]
    r.on('data',part=>chunks.push(part))
    r.on('error',reject)
    r.on('end',()=>resolve({bytes:Buffer.concat(chunks),status:r.statusCode,headers:r.headers}))
  })
  req.on('error',reject)
  req.end(payload)
})
test('the script listener seals before forwarding and leaves binary uploads and normal responses intact',async t=>{
  let live=true
  const seen=[]
  const {port}=await fixture(t,(req,res)=>{
    seen.push([req.method,req.url,req.headers.host])
    req.pipe(res)
  })
  const endpoint=await bootEndpoint(port,0,new Map([[a.url,gzipSync(a.raw)]]),()=>live)
  t.after(()=>endpoint.close())
  const target=endpoint.origin+a.url
  const headers={'Sec-Fetch-Dest':'script','Accept-Encoding':'gzip, deflate, br, zstd'}
  const hit=await sendRequest(target,{headers})
  assert.equal(hit.status,200)
  assert.deepEqual(gunzipSync(hit.bytes),a.raw)
  for(const url of ['/',b.url,'/api/connection'])assert.equal((await sendRequest(endpoint.origin+url,{headers})).status,404)
  for(const changed of [{Host:'unlisted'},{'Sec-Fetch-Site':'cross-site'},{'Accept-Encoding':'identity'},{'Sec-Fetch-Dest':'document'}])
    assert.equal((await sendRequest(target,{headers:{...headers,...changed}})).status,404)
  assert.equal((await sendRequest(target,{method:'POST',headers})).status,404)
  assert.deepEqual(seen,[])
  assert.ok(endpoint.priming&&endpoint.activate()&&!endpoint.priming)
  assert.ok(endpoint.activate())
  assert.equal((await sendRequest(target,{headers})).bytes.length,0)
  const file=randomBytes(3*1024*1024)
  const response=await sendRequest(endpoint.origin+'/example',{method:'POST'},file)
  assert.equal(response.bytes.length,file.length)
  assert.equal(sha(response.bytes),sha(file))
  const authority=new URL(endpoint.origin).host
  assert.deepEqual(seen,[['GET',a.url,authority],['POST','/example',authority]])
  live=false
  assert.equal(endpoint.activate(),false)
  await assert.rejects(sendRequest(target,{headers}))
  assert.equal(seen.length,2)
})
test('a stale or occupied port cannot become a replacement for an existing origin',async t=>{
  const {port}=await fixture(t,(_req,res)=>res.end())
  await assert.rejects(bootEndpoint(port,port,null,()=>true))
  await assert.rejects(bootEndpoint(port,0,null,()=>false))
  const first=await bootEndpoint(port,0,null,()=>true)
  try{await assert.rejects(bootEndpoint(port,first.port,null,()=>true))}
  finally{first.close()}
  const next=await bootEndpoint(port,first.port,null,()=>true)
  assert.equal(first.origin,next.origin)
  next.close()
})

test('only a lost current upgrade can request a new Peer, independent of HTTP traffic',async t=>{
  const {connect,createServer}=await import('node:net')
  const peers=[]
  let reply='HTTP/1.1 101 Switching Protocols\r\n\r\n'
  const server=createServer(socket=>{
    peers.push(socket)
    socket.on('error',()=>socket.destroy())
    socket.once('data',()=>{
      socket.write(reply.slice(0,9))
      setImmediate(()=>socket.write(reply.slice(9)))
    })
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const endpoint=await bootEndpoint(server.address().port,0,null,()=>true)
  t.after(()=>{endpoint.close();for(const socket of peers)socket.destroy();server.close()})
  const attach=async()=>{
    const socket=connect(endpoint.port,'127.0.0.1')
    let data=''
    socket.write('fixture')
    for await(const chunk of socket.iterator({destroyOnReturn:false})){
      data+=chunk
      if(data.endsWith('\r\n\r\n'))break
    }
    assert.equal(data,reply)
    const peer=peers.at(-1)
    return async()=>{
      const closed=once(socket,'close')
      socket.resume()
      peer.end()
      await closed
      await new Promise(r=>setImmediate(r))
    }
  }
  endpoint.activate('first')
  assert.equal(endpoint.owns('other'),false)
  assert.equal(endpoint.owns('first'),true)
  const previous=await attach(),current=await attach()
  reply='HTTP/1.1 200 OK\r\n\r\n'
  await (await attach())()
  await previous()
  assert.equal(endpoint.lost,undefined)
  await current()
  const loss=endpoint.lost
  assert.match(loss,/^[a-f0-9-]{36}$/)
  await (await attach())()
  assert.equal(endpoint.lost,loss)
  reply='HTTP/1.1 101 Switching Protocols\r\n\r\n'
  const next=await attach()
  assert.equal(endpoint.lost,undefined)
  endpoint.activate('second')
  assert.equal(endpoint.owns('first'),false)
  await next()
  assert.equal(endpoint.lost,undefined)
  await (await attach())()
  assert.match(endpoint.lost,/^[a-f0-9-]{36}$/)
  assert.notEqual(endpoint.lost,loss)
  endpoint.close()
  assert.equal(endpoint.owns('second'),false)
})
