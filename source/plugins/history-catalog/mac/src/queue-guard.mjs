/**
 * 0.4.0-rc.1 disposes a ready Agent with keepInbox: !ready, even if idle. Once
 * clear() appends a canceled splice, its discarded notification is too late.
 * Interpose only at this version's per-instance lifecycle cancellation.
 * Do not patch a shared prototype, re-enqueue inputs or rewrite session logs.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const VERSION = '0.4.0-rc.1'
const LOOP_SHA = 'cdaa75fcde86dc1e6b7380862b8d38257114bef24338096434b9c570e4058b6c'
const marker = Symbol.for('@local/dsh-history-catalog.040rc1-queue-guard-v1')
const hash = value => createHash('sha256').update(value).digest('hex')
const matches = (method, digest) => typeof method === 'function' &&
  hash(Function.prototype.toString.call(method)) === digest

// Compare the installed package *and* the loaded implementation. In 0.4.0-rc.1
// initializeAgent aborts lifetimeSignal before cancel. wakeDriver checks that
// signal before any new turn, and turn returns an unopened claim on abort.
function checkHost(ctx, entry) {
  const file = createRequire(entry).resolve('@deepseek-ai/dsh-agent-loop/package.json')
  const { name, version } = JSON.parse(readFileSync(file, 'utf8'))
  const loop = ctx.get('agentLoop')?.[Symbol.for('cordis.original')]
  return name === '@deepseek-ai/dsh-agent-loop' && version === VERSION &&
    hash(readFileSync(join(dirname(file), 'lib/index.js'))) === LOOP_SHA &&
    matches(loop?.initializeAgent, 'ca321b7af6ffbf03a08b6c6bba73832dcaa6911a0e39aeec458153c63e7897ab')
}

function compatible(agent) {
  return agent?.lifetimeSignal instanceof AbortSignal &&
    matches(agent.cancel, '7ba9c1650a42bf5c9f9b4152c83da7a52016e9fadfb27440cee9b1b418b56fff') &&
    matches(agent.wakeDriver, 'd1156a4a23b1fc171e2517430acc5876ca7540229299e8e91ce277ee329eb3d9') &&
    matches(agent.turn, '04ad6d9cb8a503da5068dfe9266f31dce670a8650e6006b79c9d952d979b6a5e') &&
    matches(agent.inbox?.clear, 'a4a840e47a5b3bc046fc519e3befe5f29336b2b982c9c5d948bad2e9e1f5ac1d')
}

function protect(agent, counters) {
  // A profile reload can encounter the same live instance. Its hook must
  // outlive the catalog fiber: Cordis can unload it before the loop drains.
  if (agent.cancel?.[marker] === agent) return true
  if (!Object.isExtensible(agent) || Object.hasOwn(agent, 'cancel') || !compatible(agent)) return false
  const original = agent.cancel
  const lifetime = agent.lifetimeSignal
  function cancel(cause, options) {
    if (this === agent && cause?.kind === 'disposed' && options?.keepInbox === false &&
        lifetime.aborted && lifetime === agent.lifetimeSignal) {
      // Only the completed publication has keepInbox=false. Setup failures
      // already preserve. An explicit user stop, clear, remove or archive
      // never matches this condition, even when a shutdown is in progress.
      counters.preserved++
      return original.call(this, cause, { ...options, keepInbox: true })
    }
    return original.apply(this, arguments)
  }
  Object.defineProperty(cancel, marker, { value: agent })
  Object.defineProperty(agent, 'cancel', { value: cancel, writable: true, configurable: true })
  return true
}

export function installQueueGuard(ctx, entry = process.argv[1]) {
  let verified = false
  const counters = { attached: 0, unsupported: 0, preserved: 0 }
  const status = () => ({ version: VERSION, verified: verified && counters.unsupported === 0, ...counters })
  const warn = () => ctx.logger?.warn?.('DSH queue preservation unavailable. Do not stop with pending work.')
  try { verified = checkHost(ctx, entry) } catch { /* No assumptions on another host layout. */ }
  if (!verified) {
    warn()
    return { status }
  }
  const seen = new WeakSet()
  const attach = ({ agent }) => {
    if (seen.has(agent)) return
    try {
      seen.add(agent)
      if (protect(agent, counters)) {
        counters.attached++
        return
      }
    } catch { /* Incompatible agents retain their original contract. */ }
    if (++counters.unsupported === 1) warn()
  }
  ctx.on('agent/created', attach, { global: true, prepend: true })
  for (const agent of ctx.get('agents').list()) attach({ agent })
  return { status }
}
