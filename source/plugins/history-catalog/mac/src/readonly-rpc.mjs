import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

/** A separate stdio connection with no prompt, approval, or session mutation methods. */
export function startReadonlyRpc({ command, args = [], cwd, env, allowedMethods, timeoutMs = 15_000, onNotification }) {
  const allowed = new Set(allowedMethods)
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], shell: false })
  const decoder = new StringDecoder('utf8')
  const pending = new Map()
  const exited = new Promise(resolve => child.once('close', resolve))
  let nextId = 1
  let buffer = ''
  let closed = false

  function close() {
    if (!closed) {
      closed = true
      for (const entry of pending.values()) entry.reject(new Error('History provider disconnected'))
      child.stdin.destroy()
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 500)
      force.unref()
      void exited.then(() => clearTimeout(force))
    }
    return exited.then(() => undefined)
  }

  function send(message) {
    if (closed) throw new Error('History provider disconnected')
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  function receive(line) {
    if (!line.trim()) return
    let message
    try { message = JSON.parse(line) } catch { return }
    if (typeof message?.method === 'string') {
      if (message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: 'Unavailable in history reader' } })
      } else {
        onNotification?.(message)
      }
      return
    }
    const entry = pending.get(message?.id)
    if (!entry) return
    if (message.error) {
      const error = new Error('History provider rejected a read')
      if (typeof message.error.code === 'number') error.code = message.error.code
      entry.reject(error)
    } else {
      entry.resolve(message.result)
    }
  }

  child.stdout.on('data', chunk => {
    if (closed) return
    buffer += decoder.write(chunk)
    if (buffer.length > 32 * 1024 * 1024) { void close(); return }
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    try {
      for (const line of lines) receive(line)
    } catch {
      void close()
    }
  })
  child.once('error', () => { void close() })
  child.once('close', () => { void close() })
  child.stdin.on('error', () => { void close() })
  child.stdout.on('error', () => { void close() })

  function check(method) {
    if (!allowed.has(method)) throw new Error('Method unavailable in history reader')
  }

  return {
    async request(method, params = {}) {
      check(method)
      const id = nextId++
      let timer
      const reply = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        timer = setTimeout(() => {
          reject(new Error('History provider read timed out'))
          void close()
        }, timeoutMs)
      })
      try {
        send({ id, method, params })
        return await reply
      } finally {
        clearTimeout(timer)
        pending.delete(id)
      }
    },
    notify(method, params = {}) {
      check(method)
      send({ method, params })
    },
    close,
  }
}
