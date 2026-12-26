import {registeredWorkspace} from './workspace.mjs'
import { readFile, realpath } from 'node:fs/promises'
import { connect } from 'node:net'

const routeKeys = new Map([
  ['codingns-cli-codex', ['codex','CODINGNS_CODEX_PROXY']],
  ['codingns-cli-antigravity', ['agy','CODINGNS_ANTIGRAVITY_PROXY']],
])

function listening(port) {
  return new Promise(resolve => {
    const socket=connect({port,host:'127.0.0.1'})
    const finish=ok=>{socket.destroy();resolve(ok)}
    socket.setTimeout(900)
    socket.once('error',()=>finish(false))
    socket.once('timeout',()=>finish(false))
    socket.once('connect',()=>finish(true))
  })
}

// Per-step check for this Host only. A normal DSH provider has no subscription route.
// codexPort / agyPort originate in the SSH supervisor's two independent registrations.
export function routeGuard({env=process.env, load=readFile, probe=listening}={}) {
  return async function guard({modelSelection},next) {
    const route=routeKeys.get(modelSelection?.provider)
    if(!route)return next()
    const [kind,key]=route
    try {
      const port=Number(env[kind+'Port'])
      const target='http://127.0.0.1:'+port
      if(!Number.isInteger(port)||port<1024||port>65535||env[key]!==target)return {kind:'reject'}
      const config=JSON.parse(await load(env.DSH_HISTORY_CATALOG_CONFIG,'utf8'))
      const sources=config.sources.filter(s=>s.kind===kind)
      if(sources.length!==1||sources[0].proxy!==target||!await probe(port))return {kind:'reject'}
    } catch {return {kind:'reject'}}
    return next()
  }
}

// One authenticated desktop navigation per pairing. No generic RPC or file access.
// The WebView receives only a short-lived correlation ID and navigation intent.
export function guestRoute({ allowed, resolveWorkspace, now = Date.now }) {
  const pending = new Map()
  const reply = (code, value = {}) => Response.json(value, { status:code, headers:{'Cache-Control':'no-store'} })
  return async request => {
    if (!allowed() || request.method !== 'POST' || request.headers.get('content-type')?.split(';')[0] !== 'application/json') return reply(403)
    const body = await request.json().catch(()=>null)
    const id = body?.channel
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)) return reply(400)
    for (const [key, item] of pending) if (item.expires <= now()) pending.delete(key)
    try {
      if (body.action === 'take') {
        const item = pending.get(id)
        if (!item) return reply(410)
        pending.delete(id)
        const scope = await resolveWorkspace(item.projectId,item.workspaceId)
        return scope ? reply(200,scope) : reply(409)
      }
      if (body.origin !== 'dsh-app://app' || pending.has(id) || pending.size >= 64) return reply(403)
      const {projectId,workspaceId} = body
      if (!projectId || !workspaceId || !await resolveWorkspace(projectId,workspaceId)) return reply(409)
      pending.set(id,{projectId,workspaceId,expires:now()+60_000})
      return reply(200,{ok:true})
    } catch { return reply(409) }
  }
}

export function applyGuest(ctx) {
  ctx.inject(['connection','webServer','workspaceRegistry'], c => {
    const allowed = () => c.connection.allowsRemoteAuthorities === false && c.webServer.host === '127.0.0.1'
    if (!allowed() || !process.env.DSH_HISTORY_CATALOG_CONFIG) return
    c.on('agent/pre-step',routeGuard(),{prepend:true,global:true})
    async function resolveWorkspace(projectId,workspaceId) {
      const config = JSON.parse(await readFile(process.env.DSH_HISTORY_CATALOG_CONFIG,'utf8'))
      const project = config.projects.find(p=>p.projectId===projectId && p.workspaceId===workspaceId)
      const ws = registeredWorkspace(c.workspaceRegistry,workspaceId)
      if (!project || !ws || project.roots.length!==1 || ws.path!==project.roots[0] ||
          await realpath(ws.path)!==ws.path) return null
      return {projectId,workspaceId}
    }
    c.effect(()=>c.connection.fetch.register({path:'/api/dsh-project-guest',methods:['POST'],
      requestBody:'buffered',fetch:guestRoute({allowed,resolveWorkspace})}), 'DSH tree navigation')
  })
}
