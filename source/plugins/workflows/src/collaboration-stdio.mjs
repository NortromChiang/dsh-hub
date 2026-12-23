// Dedicated stdio MCP child. No cwd-based imports, shell or filesystem RPC.
import {createConnection} from 'node:net'
import manifest from '../package.json' with {type:'json'}
import {toolName,description,parameters} from './collaboration-tool.mjs'
const port = Number(process.env.DSH_COLLAB_PORT), token = process.env.DSH_COLLAB_TOKEN
delete process.env.DSH_COLLAB_TOKEN
if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[0-9a-f]{64}$/u.test(token ?? '')) process.exit(2)

function invoke(args) {
  return new Promise((resolve,reject)=>{
    const socket = createConnection({host:'127.0.0.1',port})
    let body=''
    socket.on('connect',()=>socket.write(JSON.stringify({token,args})+'\n'))
    socket.setTimeout(32000,()=>socket.destroy(Error('协作请求超时，请先核对状态')))
    socket.on('error',reject)
    socket.setEncoding('utf8')
    socket.on('data',chunk=>{
      body+=chunk
      if (body.length>2000000) socket.destroy(Error('协作结果过长，请分页查询'))
    })
    socket.on('end',()=>{
      try { resolve(JSON.parse(body)) } catch { reject(Error('未收到完整的协作结果')) }
    })
  })
}
const send = body=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n')
async function reply(line) {
  let msg
  try { msg = JSON.parse(line) } catch { return send({id:null,error:{code:-32700,message:'Invalid JSON'}}) }
  const {id,method,params} = msg ?? {}
  if (id === undefined) return
  let result
  switch (method) {
    case 'initialize':
      result = {protocolVersion:['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params?.protocolVersion)
        ? params.protocolVersion : '2025-06-18',capabilities:{tools:{}},serverInfo:{name:'dsh-collaboration',version:manifest.version}}
      break
    case 'ping': result = {}; break
    case 'tools/list': result = {tools:[{name:toolName,description,inputSchema:parameters}]}; break
    case 'resources/list': result = {resources:[]}; break
    case 'prompts/list': result = {prompts:[]}; break
    case 'tools/call': {
      if (params?.name !== toolName) return send({id,error:{code:-32602,message:'Unknown tool'}})
      const response = await invoke(params.arguments).catch(e=>({error:e.message}))
      result = {isError:!!response.error,content:[{type:'text',text:response.error || JSON.stringify(response.value)}]}
      break
    }
    default: return send({id,error:{code:-32601,message:'Unsupported method'}})
  }
  send({id,result})
}
process.stdin.setEncoding('utf8')
let buffer = ''
for await (const chunk of process.stdin) {
  buffer+=chunk
  let newline
  while ((newline=buffer.indexOf('\n'))>=0) {
    if (newline>390000) process.exit(2)
    const line=buffer.slice(0,newline)
    buffer=buffer.slice(newline+1)
    if (line.trim()) await reply(line)
  }
  if (buffer.length>390000) process.exit(2)
}
