import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { CodingNsAgentEvent, CodingNsCliTurnInput } from '../../shared/contracts/cli-adapter.js'

export interface AntigravityPlanIsolation {
  readonly geminiDir: string
  dispose(): Promise<void>
}

/** Keep the account and native history, but do not load user MCP/plugin configuration in Plan. */
export async function createAntigravityPlanIsolation(): Promise<AntigravityPlanIsolation> {
  if (process.platform === 'win32') throw new Error('Antigravity Plan 只读工具当前不支持 Windows 隔离')
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  if (!isAbsolute(dshHome)) throw new Error('DSH 数据目录必须是绝对路径')
  const base = join(dshHome, 'codingns-plan-isolation')
  try { await mkdir(base, { mode: 0o700 }) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const info = await lstat(base)
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
    || (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
    throw new Error('Antigravity Plan 隔离目录不是当前用户的私有目录')
  }
  const geminiDir = await mkdtemp(join(base, 'turn-'))
  try {
    const userHome = homedir()
    const realGemini = join(userHome, '.gemini')
    const config = join(geminiDir, 'config')
    await mkdir(config, { mode: 0o700 })
    for (const name of ['antigravity', 'antigravity-cli', 'jetski-standalone-oauth-token']) {
      await linkIfPresent(join(realGemini, name), join(geminiDir, name))
    }
    await linkIfPresent(join(realGemini, 'config', 'skills'), join(config, 'skills'))
    await includeSharedSkills(join(userHome, '.agents', 'skills'), config)
    return { geminiDir, dispose: async () => { await rm(geminiDir, { recursive: true, force: true }) } }
  } catch (error) {
    await rm(geminiDir, { recursive: true, force: true })
    throw error
  }
}

async function includeSharedSkills(path: string, config: string): Promise<void> {
  let directory
  try { directory = await stat(path) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return
    throw error
  }
  if (directory.isDirectory()) {
    // An isolated Gemini directory does not inherit the CLI's user-global skill discovery.
    await writeFile(join(config, 'skills.json'), JSON.stringify({ entries: [{ path }] }), { mode: 0o600, flag: 'wx' })
  }
}

async function linkIfPresent(target: string, destination: string): Promise<void> {
  try { await lstat(target) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  await symlink(target, destination)
}

type TextDelta = Extract<CodingNsAgentEvent, { type: 'text-delta' }>
const defaultPlanName = 'implementation_plan.md'
const markdownName = '[A-Za-z0-9][A-Za-z0-9_-]{0,127}\\.md'
const incompleteName = /^[A-Za-z0-9_-]{0,128}(?:\.(?:m(?:d)?)?)?$/u

function planDirectory(root: string, id: string | undefined): string | undefined {
  return id !== undefined && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
    ? join(root, 'brain', id) : undefined
}

async function verifiedPlan(directory: string, name: string): Promise<string | undefined> {
  const file = join(directory, name)
  try {
    if (await realpath(file) !== file || !(await lstat(file)).isFile()) return undefined
    if (name === defaultPlanName) return file

    // Native AGY marks custom feedback artifacts with a JSON sidecar next to the Markdown file.
    const metadata = await open(`${file}.metadata.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await metadata.stat()
      if (!info.isFile() || info.size > 16 * 1024) return undefined
      const bytes = Buffer.alloc(info.size + 1)
      const { bytesRead } = await metadata.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== info.size) return undefined
      const value = JSON.parse(bytes.toString('utf8', 0, bytesRead))
      return value?.userFacing === true && value.requestFeedback === true ? file : undefined
    } finally { await metadata.close() }
  } catch { return undefined }
}

export async function antigravityPlanContinuation(input: CodingNsCliTurnInput, root = join(homedir(), '.gemini', 'antigravity-cli')):
  Promise<{ file: string; directory: string } | undefined> {
  if (input.plan !== false || input.providerSessionId === undefined || input.sideSnapshot === true
    || input.forkSession === true || input.peerInput === true || input.resumeSegmentedTurn === true) return undefined
  let latestReply: unknown
  for (let i = input.messages.length - 1; i >= 0; i -= 1) {
    const message = input.messages[i]
    if (message?.role === 'assistant') {
      latestReply = message.content
      break
    }
  }
  const text = typeof latestReply === 'string' ? latestReply : Array.isArray(latestReply)
    ? latestReply.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : ''
  if (!text.includes('.md')) return undefined
  try {
    const directory = planDirectory(await realpath(root), input.providerSessionId)
    if (directory === undefined) return undefined
    const routes = planLinkRoutes(directory, directory)
    const names = new Set(Array.from(text.matchAll(planDestinationPattern(routes)), match => match[2]!))
    let file: string | undefined
    for (const name of names) {
      const candidate = await verifiedPlan(directory, name)
      if (candidate === undefined) continue
      if (file !== undefined) return undefined
      file = candidate
    }
    return file === undefined ? undefined : { file, directory }
  } catch { return undefined }
}

/** Publish the native plan link through the persistent store before the temporary alias disappears. */
export async function* publishAntigravityPlanLinks(
  events: AsyncIterable<CodingNsAgentEvent>,
  isolation: AntigravityPlanIsolation,
  providerSessionId?: string,
  record?: CodingNsCliTurnInput['onNativeReceipt'],
): AsyncGenerator<CodingNsAgentEvent> {
  const alias = join(isolation.geminiDir, 'antigravity-cli')
  const native = await realpath(alias).catch(() => undefined)
  const privatePath = await realpath(isolation.geminiDir).catch(() => undefined)
  if (native === undefined || privatePath === undefined || !relative(privatePath, native).startsWith(`..${sep}`)) {
    yield* events
    return
  }

  const planRoutesFor = (id: string | undefined) => {
    const from = planDirectory(alias, id)
    const directory = planDirectory(native, id)
    return from === undefined || directory === undefined ? undefined
      : { directory, routes: planLinkRoutes(from, directory, true) }
  }
  const began = Date.now()
  // A link to a previous native plan is useful history, never new authority.
  // Capture the existing file before releasing session-binding to the prompt.
  const snapshot = async (directory: string | undefined): Promise<string | undefined> => {
    if (!directory) return
    try {
      const meta = await lstat(join(directory, defaultPlanName), { bigint: true })
      return [meta.dev,meta.ino,meta.size,meta.ctimeNs,meta.mtimeNs].join(':')
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : undefined }
  }
  let plan = planRoutesFor(providerSessionId)
  let before = record ? await snapshot(plan?.directory) : undefined
  let text = ''
  const publish = async (): Promise<void> => {
    if (!record || !plan || !before || !providerSessionId || !text.includes(defaultPlanName)) return
    const path = await verifiedPlan(plan.directory,defaultPlanName)
    if (!path || before === await snapshot(plan.directory)) return
    const fd = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const meta = await fd.stat()
      if (!meta.isFile() || meta.size>262144 || meta.ctimeMs < began-1 || meta.uid !== process.getuid?.()) return
      const markdown = (await fd.readFile('utf8')).trim()
      const after = await fd.stat()
      if (markdown && meta.ctimeMs === after.ctimeMs && meta.size === after.size) {
        record({ kind:'plan',nativeSessionId:providerSessionId,itemId:defaultPlanName,markdown })
      }
    } finally { await fd.close() }
  }
  let pending: TextDelta | undefined
  for await (const event of events) {
    const interleaved = event.type === 'usage' || event.type === 'reasoning-delta' || event.type === 'reasoning-snapshot'
    if (!interleaved && (event.type !== 'text-delta' || pending?.messageId !== event.messageId)) {
      if (pending !== undefined) yield pending
      pending = undefined
    }
    if (event.type === 'session-binding' && event.providerSessionId !== providerSessionId) {
      providerSessionId = event.providerSessionId
      plan = planRoutesFor(providerSessionId)
      before = record ? await snapshot(plan?.directory) : undefined
    }
    if (event.type === 'text-snapshot') text = event.text.slice(-8192)
    if (event.type === 'text-delta') text = (text + event.text).slice(-8192)
    if (event.type === 'finish' && event.reason === 'stop') await publish().catch(() => undefined)
    if (plan !== undefined && event.type === 'text-snapshot') {
      yield { ...event, text: await rewritePlanDestinations(event.text, plan.routes, plan.directory) }
    } else if (event.type !== 'text-delta' || plan === undefined) {
      yield event
    } else {
      const combined = (pending?.text ?? '') + event.text
      const incomplete = planDestinationSuffix(combined, plan.routes)
      const complete = combined.slice(0, combined.length - incomplete)
      pending = incomplete === 0 ? undefined : { ...event, text: combined.slice(-incomplete) }
      const text = await rewritePlanDestinations(complete, plan.routes, plan.directory)
      if (text !== '') yield { ...event, text }
    }
  }
  if (pending !== undefined) yield pending
}

function planLinkRoutes(from: string, to: string, includeRelative = false): ReadonlyMap<string, string> {
  const fromUrl = pathToFileURL(from + sep).href
  const toUrl = pathToFileURL(to + sep).href
  const routes = new Map<string, string>()
  for (const marker of ['(', '<']) {
    routes.set(marker + fromUrl, marker + toUrl)
    routes.set(marker + from + sep, marker + to + sep)
  }
  if (includeRelative) {
    for (const marker of ['](', '](<']) {
      routes.set(marker, marker + toUrl)
      routes.set(marker + './', marker + toUrl)
    }
  }
  return routes
}

function planDestinationPattern(routes: ReadonlyMap<string, string>): RegExp {
  const alternatives = Array.from(routes.keys(), path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  return new RegExp(`(${alternatives})(${markdownName})(?=[)>"'\\s#?])`, 'gu')
}

async function rewritePlanDestinations(text: string, routes: ReadonlyMap<string, string>, directory: string): Promise<string> {
  let cursor = 0, result = ''
  for (const match of text.matchAll(planDestinationPattern(routes))) {
    const [, route, name] = match
    if (await verifiedPlan(directory, name!) === undefined) continue
    result += text.slice(cursor, match.index) + routes.get(route!) + name
    cursor = match.index + match[0].length
  }
  return result + text.slice(cursor)
}

/** Retain only a possible partial destination across ACP text chunks. */
function planDestinationSuffix(text: string, routes: ReadonlyMap<string, string>): number {
  let suffix = 0
  for (const prefix of routes.keys()) {
    const fullPrefix = text.lastIndexOf(prefix)
    if (fullPrefix >= 0 && incompleteName.test(text.slice(fullPrefix + prefix.length))) {
      suffix = Math.max(suffix, text.length - fullPrefix)
    }
    for (let length = Math.min(prefix.length, text.length); length > suffix; length--) {
      if (text.endsWith(prefix.slice(0, length))) {
        suffix = length
        break
      }
    }
  }
  return suffix
}
