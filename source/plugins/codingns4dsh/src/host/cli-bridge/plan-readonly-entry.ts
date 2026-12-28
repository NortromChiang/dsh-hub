import { trackReadHelper } from './readonly-proof.js'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { open, opendir, realpath, type FileHandle } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

type Operation = readonly ['status' | 'status-short' | 'pwd' | 'diff' | 'show-head']
  | readonly ['bytes', string, 'bytes', string, string]
  | readonly ['lines', string, string, string]
  | readonly ['log' | 'cat' | 'echo', string] | readonly ['ls', string, boolean] | readonly ['grep', string, string]

/** Parse a deliberately small command language; no input is passed to a shell. */
export function parsePlanCommand(command: string): readonly Operation[] | null {
  if (command.length > 512) return null
  const pieces: string[] = []
  let start = 0, quote = ''
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === "'" || char === '"') quote = char
    else if (char === '&' && command[i + 1] === '&') {
      pieces.push(command.slice(start, i))
      if (pieces.length >= 8) return null
      i += 1
      start = i + 1
    }
  }
  if (quote) return null
  pieces.push(command.slice(start))
  const result: Operation[] = []
  for (const raw of pieces) {
    const part = raw.trim()
    if (part === 'pwd') result.push(['pwd'])
    else if (/^cat\s+[A-Za-z0-9_./][A-Za-z0-9_./-]*$/u.test(part)) result.push(['cat', part.split(/\s+/u)[1]!])
    else if (/^ls(?:\s+-a)?(?:\s+[A-Za-z0-9_./-]+)?$/u.test(part)) {
      const tokens = part.split(/\s+/u).slice(1)
      result.push(['ls', tokens.find(token => token !== '-a') ?? '.', tokens.includes('-a')])
    }
    else if (/^git\s+status$/u.test(part)) result.push(['status'])
    else if (/^git\s+status\s+(?:--short|-s)$/u.test(part)) result.push(['status-short'])
    else if (part === 'git diff') result.push(['diff'])
    else if (part === 'git show HEAD') result.push(['show-head'])
    else {
      const chunk = /^read_bytes ([A-Za-z0-9_./][A-Za-z0-9_./-]*) (0|[1-9][0-9]{0,7}) ([1-9][0-9]{0,5})$/u.exec(part)
      if (chunk) {
        const count = Number(chunk[3])
        if (count > limit || Number(chunk[2]) + count > 16 * 1024 * 1024) return null
        result.push(['bytes', chunk[1]!, 'bytes', chunk[2]!, chunk[3]!])
        continue
      }
      const lines = /^sed -n (['"]?)([1-9][0-9]{0,7}),([1-9][0-9]{0,7})p\1 ([A-Za-z0-9_./][A-Za-z0-9_./-]*)$/u.exec(part)
      if (lines) {
        const count = Number(lines[3]) - Number(lines[2]) + 1
        if (count < 1 || count > 512) return null
        result.push(['lines', lines[4]!, lines[2]!, lines[3]!])
        continue
      }
      const log = /^git\s+log\s+--oneline(?:\s+-n\s+(\d{1,3}))?$/u.exec(part)
      const grep = /^grep -R -l -F (?:'([^'\p{Cc}]{1,128})'|"([^"\p{Cc}]{1,128})") ([A-Za-z0-9_./-]+)$/u.exec(part)
      const echo = /^echo (['"])([\p{L}\p{N} _./:=-]{1,128})\1$/u.exec(part)
      if (log) {
        const count = Number(log[1] ?? '50')
        if (count < 1 || count > 100) return null
        result.push(['log', String(count)])
      } else if (grep) result.push(['grep', (grep[1] ?? grep[2])!, grep[3]!])
      else if (echo) result.push(['echo', echo[2]!])
      else return null
    }
  }
  return result
}

const cwd = process.env.CODINGNS_PLAN_CWD
const binary = fileURLToPath(new URL('./plan-sandbox/dsh-plan-sandbox', import.meta.url))
const catBinary = fileURLToPath(new URL('./plan-sandbox/dsh-plan-cat', import.meta.url))
const limit = 128 * 1024
const instructions = "计划阶段调查工作区时直接调用 read_only_command。用 pwd && ls 确认根目录，用 grep -R -l -F '字面文本' 相对目录 查找匹配的文本文件，用 cat 读取普通文件。大文件可用 sed -n '1,120p' 相对文件 分段读取。超长单行用 read_bytes 相对文件 0 4096，偏移量从 0 起，长度按字节。使用相对路径。该工具不接受 shell 管道、重定向或写入命令。"

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
// Linux O_PATH opens a reference without opening a device or waiting on a FIFO.
const linuxPathFlags = 0x200000 | constants.O_NOFOLLOW

function descriptorPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`
}

async function confinedSearchPath(handle: FileHandle, root: string): Promise<string> {
  const path = relative(root, await realpath(descriptorPath(handle)))
  if (isAbsolute(path) || path.split(sep).some(part => part.startsWith('.'))) throw new Error('只允许搜索工作区内的可见目录和文件。')
  return path
}

async function searchFiles(root: string, directory: string, literal: string, maxBytes: number, deadline: number): Promise<string> {
  const parts = directory.split('/').filter(part => part && part !== '.')
  if (isAbsolute(directory) || parts.some(part => part.startsWith('.'))) throw new Error('请使用工作区内的可见相对目录搜索。')
  if (parts.length > 24) throw new Error('搜索目录过深，请缩小搜索范围。')

  const fileLimit = 256 * 1024
  const scanLimit = 32 * 1024 * 1024
  const buffer = Buffer.alloc(fileLimit + 1)
  const needle = Buffer.from(literal)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const matches: string[] = []
  let entries = 0, scannedBytes = 0, outputBytes = 0, oversized = 0

  const visit = async (directoryHandle: FileHandle, depth: number): Promise<void> => {
    if (depth > 24) throw new Error('搜索目录过深，请缩小搜索范围。')
    await confinedSearchPath(directoryHandle, root)
    const parent = descriptorPath(directoryHandle)
    const listings = await opendir(parent)
    for await (const item of listings) {
      if (performance.now() >= deadline || ++entries > 12_000) throw new Error('搜索达到时间或目录条目限制，请缩小搜索范围。')
      if (item.name.startsWith('.') || (!item.isDirectory() && !item.isFile())) continue

      const handle = await open(`${parent}/${item.name}`, linuxPathFlags).catch(error => {
        if (error?.code === 'ENOENT') return null
        throw error
      })
      if (!handle) continue
      try {
        const info = await handle.stat()
        if (info.isDirectory()) {
          await visit(handle, depth + 1)
          continue
        }
        if (!info.isFile()) continue
        const path = await confinedSearchPath(handle, root)
        if (info.size > fileLimit) { oversized += 1; continue }

        const file = await open(descriptorPath(handle), constants.O_RDONLY | constants.O_NONBLOCK)
        let length = 0
        try {
          while (length < buffer.length) {
            const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
            if (!bytesRead) break
            length += bytesRead
            scannedBytes += bytesRead
            if (scannedBytes > scanLimit) throw new Error('搜索读取量超过限制，请缩小搜索范围。')
            if (performance.now() >= deadline) throw new Error('搜索超过时间限制，请缩小搜索范围。')
          }
        } finally { await file.close() }

        if (length > fileLimit) { oversized += 1; continue }
        const contents = buffer.subarray(0, length)
        if (!contents.includes(needle)) continue
        let text: string
        try { text = decoder.decode(contents) } catch { continue }
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) continue
        const displayPath = /\p{Cc}/u.test(path) ? JSON.stringify(path) : path
        outputBytes += Buffer.byteLength(displayPath) + 1
        if (outputBytes > maxBytes) throw new Error('搜索输出超过限制，请缩小搜索范围。')
        matches.push(displayPath)
      } finally { await handle.close() }
    }
  }

  let directoryHandle = await open(root, directoryFlags)
  try {
    for (const part of parts) {
      if (performance.now() >= deadline) throw new Error('搜索超过时间限制，请缩小搜索范围。')
      const parent = directoryHandle
      directoryHandle = await open(`${descriptorPath(parent)}/${part}`, directoryFlags)
      await parent.close()
    }
    await visit(directoryHandle, parts.length)
  } finally { await directoryHandle.close() }
  matches.sort()
  if (oversized) matches.push(`（跳过 ${oversized} 个大于 256 KiB 的文件）`)
  return matches.length ? `${matches.join('\n')}\n` : ''
}

async function execute(operation: Operation, maxBytes: number, deadline: number, command?: string): Promise<string> {
  const remainingTime = deadline - performance.now()
  if (remainingTime <= 0) throw new Error('只读命令超过时间限制。')
  if (maxBytes <= 0) throw new Error('只读命令输出超过限制。')
  if (!cwd || !cwd.startsWith('/')) throw new Error('只读工具缺少有效的工作区路径。')
  if (operation[0] === 'pwd') return `${await realpath(cwd)}\n`
  if (operation[0] === 'echo') return `${operation[1]}\n`
  if (operation[0] === 'grep') return await searchFiles(await realpath(cwd), operation[2], operation[1], maxBytes, deadline)
  if (operation[0] === 'ls') {
    const root = await realpath(cwd)
    const requested = operation[1]
    if (isAbsolute(requested)) throw new Error('只允许列出工作区内的目录。')
    const target = await realpath(resolve(root, requested))
    const rel = relative(root, target)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('只允许列出工作区内的目录。')
    const handle = await open(target, directoryFlags)
    try {
      // Verify the opened directory, then enumerate that same descriptor; a
      // concurrent rename or symlink replacement cannot redirect the lookup.
      const descriptor = `/proc/self/fd/${handle.fd}`
      const opened = await realpath(descriptor)
      const actual = relative(root, opened)
      if (actual === '..' || actual.startsWith(`..${sep}`) || isAbsolute(actual)) throw new Error('只允许列出工作区内的目录。')
      const entries: string[] = []
      const dir = await opendir(descriptor)
      for await (const entry of dir) {
        if (!operation[2] && entry.name.startsWith('.')) continue
        entries.push(entry.name)
        if (entries.length > 5000) throw new Error('目录条目超过限制。')
      }
      return `${entries.sort().join('\n')}\n`
    } finally { await handle.close() }
  }
  return await new Promise((resolve, reject) => {
    const fileRead = operation[0] === 'cat' || operation[0] === 'lines' || operation[0] === 'bytes'
    const child = spawn(fileRead ? catBinary : binary, [cwd, ...(fileRead ? operation.slice(1) : operation)], {
      cwd,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stopped = trackReadHelper(process.env.CODINGNS_PLAN_TRACE, command, child.pid)
    const chunks: Buffer[] = []
    let errors = '', bytes = 0, finished = false
    const finish = (error?: Error): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (error) reject(error)
      else if (operation[0] === 'bytes') {
        try {
          resolve(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)))
        } catch {
          reject(new Error('字节范围内的 UTF-8 文本不完整，请调整偏移量或长度。'))
        }
      } else resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error('只读命令超过时间限制。')) }, remainingTime)
    child.on('error', () => finish(new Error('只读沙箱不可用，命令未执行。')))
    child.stdout.on('data', (data: Buffer) => {
      bytes += data.length
      if (bytes > maxBytes) { child.kill('SIGKILL'); finish(new Error('只读命令输出超过限制。')); return }
      chunks.push(data)
    })
    child.stderr.on('data', (data: Buffer) => { if (errors.length < 8192) errors += data.toString('utf8').slice(0, 8192 - errors.length) })
    child.on('close', (code, signal) => {
      stopped?.(code, signal)
      finish(code === 0 ? undefined : new Error(errors.trim() || '只读沙箱执行失败。'))
    })
  })
}

function reply(id: unknown, result: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}

let busy = false
async function handle(value: unknown): Promise<void> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const request = value as Record<string, unknown>
  if (request.id === undefined) return
  if (request.method === 'initialize') {
    reply(request.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dsh-plan-readonly', version: '1.0.0' }, instructions })
  } else if (request.method === 'tools/list') {
    const description = "执行限定的只读查询：pwd、ls [-a] [相对目录]、grep -R -l -F '字面文本' 相对目录、cat 相对文件、sed -n '1,120p' 相对文件、read_bytes 相对文件 起始偏移 字节数、git status、git status --short、git log --oneline -n N、git diff、git show HEAD；echo '标题' 只输出简单字面标题。最多用 && 连接 8 条。输出合计不超过 128 KiB，sed 只支持固定行范围，每次至多 512 行，单个文件至多 16 MiB。read_bytes 读取 UTF-8 文本，偏移从 0 起，长度 1 到 131072 字节，遇到多字节字符需对齐边界。grep 只返回匹配的文本文件路径，跳过隐藏文件、符号链接、二进制及超过 256 KiB 的文件。"
    reply(request.id, { tools: [{ name: 'read_only_command', description, inputSchema: { type: 'object', properties: { command: { type: 'string', maxLength: 512 } }, required: ['command'], additionalProperties: false } }] })
  } else if (request.method === 'tools/call') {
    const params = request.params as { name?: unknown, arguments?: unknown } | undefined
    const args = params?.arguments
    const command = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>).command : undefined
    const ops = typeof command === 'string' && args && Object.keys(args).length === 1 ? parsePlanCommand(command) : null
    if (params?.name !== 'read_only_command' || ops === null || busy) {
      reply(request.id, { isError: true, content: [{ type: 'text', text: busy ? '只读工具正忙。' : '请选择工具说明中支持的查询，最多用 && 连接 8 条。' }] })
      return
    }
    busy = true
    try {
      const deadline = performance.now() + 15_000
      let output = ''
      for (const op of ops) {
        if (output) output += '\n'
        output += await execute(op, limit - Buffer.byteLength(output), deadline,
          ops.length === 1 && op[0] === 'cat' && typeof command === 'string' ? command : undefined)
        if (Buffer.byteLength(output) > limit) throw new Error('只读命令输出超过限制。')
      }
      reply(request.id, { content: [{ type: 'text', text: output || '(无输出)' }] })
    } catch (error) {
      reply(request.id, { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '只读命令失败。' }] })
    } finally { busy = false }
  } else {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } })}\n`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('line', (line) => { try { void handle(JSON.parse(line)) } catch { /* Ignore malformed input. */ } })
}
