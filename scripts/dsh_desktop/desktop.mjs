import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const stage=process.env.DSH_STAGE
assert.match(stage??'',/^[1-9][0-9]{0,2}$/)
const slots=JSON.parse(execFileSync('python3',['-B',join(import.meta.dirname,'../hub_config.py'),'guest-slots'],{encoding:'utf8'}))
assert.ok(Number(stage)<slots.length,'Unregistered remote project')
const slot=slots[Number(stage)]
assert.ok(slot==='r'+stage||/^host-[0-9a-f]{64}$/.test(slot))
export const root = join(import.meta.dirname, '../../../_tmp/dsh-runtime',slot, 'desktop-profile')
export const workspace = join(root, 'workspace')
for (const path of [root, workspace, join(root, 'tmp'), join(root, 'dsh-home')]) {
  mkdirSync(path, {recursive:true,mode:0o700})
}
const executable = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
export async function openDesktop() {
  const app = spawn(executable, [`--user-data-dir=${join(root, 'electron-user-data')}`, '--remote-debugging-pipe'], {
    cwd: workspace,
    env: {
      ...process.env, DSH_HOME: join(root, 'dsh-home'), TMPDIR: join(root, 'tmp'),
      DSH_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  })
  const exited = new Promise(resolve => {
    app.once('exit', resolve)
    app.once('error', resolve)
  })
  let origin
  for (const stream of [app.stdout, app.stderr]) {
    createInterface({ input: stream }).on('line', line => {
      const match = line.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)?.[1]
      if (match) origin = new URL(match).origin
    })
  }
  let requestId = 0
  let buffer = ''
  let attachedId
  const pending = new Map()
  app.stdio[4].setEncoding('utf8')
  app.stdio[4].on('data', data => {
    buffer += data
    const parts = buffer.split('\0')
    buffer = parts.pop()
    for (const text of parts) {
      const result = JSON.parse(text)
      const accept = pending.get(result.id)
      if (accept) accept(result)
    }
  })

  function cdp(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++requestId
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Desktop CDP timed out (${method})`))
      }, method === 'Runtime.evaluate' ? 45_000 : 3_000)
      pending.set(id, response => {
        pending.delete(id)
        clearTimeout(timer)
        if (response.error) reject(new Error(`Desktop CDP denied (${method})`))
        else resolve(response.result)
      })
      app.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }) + '\0')
    })
  }

  async function evaluate(expression) {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, attachedId)
    if (result.exceptionDetails) throw new Error('Desktop renderer operation failed')
    return result.result.value
  }

  async function until(check, label, timeout = 25_000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline && app.exitCode === null) {
      const result = await check()
      if (result) return result
      await delay(250)
    }
    throw new Error(label)
  }

  function browserPost(path, payload) {
    return evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(path)}, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(payload))},
      });
      return { status: response.status, value: response.ok ? await response.json() : null };
    })()`)
  }

  async function rpc(method, args = {}) {
    assert.match(method, /^[a-z-][a-zA-Z-]*\/[a-z-][a-zA-Z-]*$/)
    const response = await browserPost('/api/' + method, {
      type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args },
    })
    if (response.status !== 200) throw new Error(`Desktop API failed (${method}, HTTP ${response.status})`)
    const result = response.value?.result
    if (!result?.ok) {
      const code = typeof result?.error?.code === 'string' && /^[a-z0-9_./-]+$/i.test(result.error.code) ? result.error.code : 'unknown'
      throw new Error(`Desktop API refused (${method}, ${code})`)
    }
    return result.value
  }

  async function clickButton(label, scope = 'body') {
    const found = await evaluate(`(() => {
      const element = Array.from(document.querySelector(${JSON.stringify(scope)})?.querySelectorAll('button') ?? [])
        .find(node => !node.disabled && (node.textContent.trim() === ${JSON.stringify(label)} || node.getAttribute('aria-label') === ${JSON.stringify(label)}));
      element?.click();
      return Boolean(element);
    })()`)
    assert.ok(found, `Desktop control unavailable (${label})`)
  }

  async function close() {
    if (app.exitCode === null && !app.signalCode) app.kill('SIGTERM')
    await Promise.race([exited, delay(20_000, undefined, { ref: false })])
    if (app.exitCode === null && !app.signalCode) throw new Error('A6 test Desktop did not close')
  }

  try {
    await until(() => origin, 'A6 desktop Host did not start')
    const targets = async () => (await cdp('Target.getTargets')).targetInfos.filter(target => target.type === 'page')
    const first = await until(async () => (await targets()).find(target => target.url.startsWith('dsh-app://app/')
      || target.url.includes('/renderer/welcome.html')), 'A6 desktop did not expose its renderer')
    if (first.url.includes('/renderer/welcome.html')) {
      attachedId = (await cdp('Target.attachToTarget', { targetId: first.targetId, flatten: true })).sessionId
      await until(() => evaluate(`Boolean(document.querySelector('#api-key'))`), 'A6 onboarding did not render')
      await evaluate(`void document.querySelector('#api-key').click()`)
      await evaluate(`void document.querySelector('#skip-key').click()`)
    }
    const target = await until(async () => (await targets()).find(candidate => candidate.url.startsWith('dsh-app://app/')), 'A6 Desktop did not enter its workspace')
    attachedId = (await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId
    return { origin, cdp, attachedId, evaluate, until, browserPost, rpc, clickButton, close }
  } catch (error) {
    await close()
    throw error
  }
}
