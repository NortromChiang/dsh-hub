import {createServer} from 'node:net'
import {randomBytes} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {parseCall} from './collaboration-tool.mjs'

const entry = fileURLToPath(new URL('./collaboration-stdio.mjs', import.meta.url))
const nonce = () => randomBytes(32).toString('hex')
const deny = {error:'工作流权限无效或已过期'}
const modeMatches=(query,scope)=>scope.plan===true
  ? query.plan===true&&scope.readOnly===true
  : !query.plan&&(scope.plan!==false||query.plan===false)

// The server offers one bounded local operation. It has no file paths, shell
// or session selection API. Recheck live membership for every tool call.
export function collaborationBridge(lookup) {
  const sessions = new Map(), grants = new Map(), sockets = new Set()
  const opening = new Set()
  let listening, closed = false
  const server = createServer(socket=>{
    if (closed) return socket.destroy()
    sockets.add(socket)
    socket.on('error',()=>socket.destroy())
    socket.on('close',()=>sockets.delete(socket))
    socket.setTimeout(30000,()=>socket.destroy())
    let text = '', received = false
    socket.setEncoding('utf8')
    socket.on('data',chunk=>{
      if (received || text.length + chunk.length > 400000) return socket.destroy()
      text += chunk
      if (!text.includes('\n')) return
      received = true
      socket.pause()
      void request(text).then(body=>{
        if (!socket.destroyed) socket.end(JSON.stringify(body)+'\n')
      },()=>socket.destroy())
    })
  })
  async function request(line) {
    let message
    try { message = JSON.parse(line) } catch { return deny }
    const grant = grants.get(message?.token)
    if (!grant || closed) return deny
    try {
      const current = lookup(grant.query)
      if (!current || current.epoch !== grant.epoch || !current.active ||
          !modeMatches(grant.query,current) || current.readOnly !== grant.readOnly || current.adapterId !== grant.query.adapterId) return deny
      const value = await current.invoke(parseCall(message.args))
      return {value}
    } catch (err) {
      return {error:String(err.message || '协作失败').slice(0,500)}
    }
  }
  function retire(sessionId) {
    const old = sessions.get(sessionId)
    if (old) grants.delete(old.token)
    sessions.delete(sessionId)
  }
  function revoke(sessionId) {
    for (const item of opening) if (item.sessionId === sessionId) item.revoked = true
    retire(sessionId)
  }
  async function open(query) {
    if (closed) throw Error('协作服务已停止')
    const scope = lookup(query)
    if (!scope) { revoke(query.sessionId); return undefined }
    if (!scope.active || scope.adapterId !== query.adapterId || !['codex','antigravity'].includes(scope.adapterId) ||
        !modeMatches(query,scope) || query.sideSnapshot || query.automatic || query.cwd !== scope.root)
      throw Error('当前轮次无法使用项目协作工具')
    listening ??= new Promise((resolve,reject)=>{
      server.once('error',reject)
      server.listen(0,'127.0.0.1',()=>{server.unref();resolve(server.address().port)})
    })
    const item = {sessionId:query.sessionId}
    opening.add(item)
    let port
    try { port = await listening } finally { opening.delete(item) }
    if (closed || item.revoked) throw Error('工作流身份已变更')
    const check = lookup(query)
    if (!check?.active || check.adapterId !== query.adapterId || check.root !== query.cwd ||
        !modeMatches(query,check) || check.epoch !== scope.epoch || check.readOnly !== scope.readOnly)
      throw Error('工作流身份已变更')
    // Codex can keep the same app-server thread across user turns. Reuse only
    // while its binding and permission generation are exactly the same.
    const {sessionId} = query
    let grant = sessions.get(sessionId)
    if (!grant || grant.epoch !== scope.epoch || grant.readOnly !== scope.readOnly ||
        grant.query.adapterId !== query.adapterId || grant.query.plan !== query.plan) {
      retire(sessionId)
      grant = {query:{...query},token:nonce(),epoch:scope.epoch,readOnly:scope.readOnly,id:nonce().slice(0,16)}
      grants.set(grant.token,grant)
      sessions.set(sessionId,grant)
    }
    return {instructions:scope.instructions,readOnly:scope.readOnly,
      server:{entry,port,token:grant.token,id:grant.id,...(scope.plan!==undefined?{plan:scope.plan}:{})}}
  }
  async function close() {
    closed = true
    sessions.clear()
    grants.clear()
    for (const socket of sockets) socket.destroy()
    if (listening) {
      await listening.catch(()=>{})
      if (server.listening) await new Promise(resolve=>server.close(resolve))
    }
  }
  return {version:1,open,revoke,close}
}
