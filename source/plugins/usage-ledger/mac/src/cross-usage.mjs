import { createHash } from 'node:crypto'

const routes = {
  codex: { vendor: 'openai', billing: 'subscription' },
  antigravity: { vendor: 'google', billing: 'subscription' },
  'deepseek-account': { vendor: 'deepseek', billing: 'account' },
  'deepseek-official': { vendor: 'deepseek', billing: 'key' },
}
const id = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null

function readUsage(sample, adapterId) {
  const output = count(sample.outputTokens)
  const total = count(sample.totalTokens)
  const cachedInput = count(sample.cacheReadTokens)
  const cacheWriteInput = count(sample.cacheWriteTokens)
  // Codex reports inclusive input. ACP and DSH native DeepSeek counters can
  // report the uncached part separately. A context window is never a charge.
  let input = adapterId === 'codex' ? count(sample.inputTokens) : null
  let uncachedInput = count(sample.uncachedInputTokens)
  if (adapterId !== 'codex') {
    uncachedInput ??= count(sample.inputTokens)
    if (total !== null && output !== null && total >= output) input = total - output
    else if (uncachedInput !== null && cachedInput !== null && cacheWriteInput !== null) {
      input = uncachedInput + cachedInput + cacheWriteInput
    }
  }
  return { input, output, total, uncachedInput, cachedInput, cacheWriteInput,
    reasoningOutput: count(sample.reasoningOutputTokens) }
}

// A receipt is written by the project Host after a run. Only attribution and
// numeric evidence are retained here, never the supplied snapshot or answer.
export function crossUsageBatch(receipt) {
  const { taskId, workspaceId, hostId, requestId, epoch, role, adapterId, model,
    accountScope, storeId, nativeSessionId, nativeTurnId, completedAt, usage } = receipt
  const route = adapterId === 'deepseek' ? receipt.provider : adapterId
  if (!Object.hasOwn(routes, route) || !['main', 'side', 'subagent'].includes(role)
    || ![taskId, workspaceId, hostId, requestId, model, accountScope, storeId].every(field => typeof field === 'string' && field.trim())
    || count(epoch) === null || count(completedAt) === null || !Array.isArray(usage)) {
    throw new TypeError('Invalid cross-provider receipt')
  }
  const { vendor, billing } = routes[route]
  const run = id(hostId, workspaceId, taskId, requestId)
  const segment = id(hostId, workspaceId, taskId, epoch, role, route, accountScope, model, role === 'main' ? null : requestId)
  const child = role === 'main' ? null : `cross:${run}`
  const tasks = [{ id: taskId, kind: 'main', label: `主任务 · ${taskId.slice(-8)}` }]
  if (child) tasks.push({ id: child, kind: role, parentId: taskId, vendor, label: `${model} · ${requestId.slice(-8)}` })
  const samples = usage.filter(sample => sample?.type === 'usage'
    && (sample.totalTokens > 0 || sample.inputTokens > 0 || sample.outputTokens > 0 || sample.cacheReadTokens > 0))
  if (!samples.length) samples.push({})
  const events = samples.map((sample, index) => {
    const metrics = readUsage(sample, adapterId)
    const known = Object.values(metrics).some(value => value !== null)
    const eventId = `cross:${run}:${index}`
    return {
      eventId, vendor, billing, origin: 'dsh', hostId, workspaceId, taskId: child ?? taskId,
      segmentId: segment, epoch, role, model, source: 'DSH · ' + route,
      sourceScope: storeId, accountId: accountScope, nativeSessionId: nativeSessionId || run,
      nativeTurnId: nativeTurnId || requestId, nativeRequestId: sample.nativeRequestId || eventId,
      occurredAt: new Date(count(sample.occurredAt) ?? completedAt).toISOString(),
      quality: known ? 'increment' : 'unknown', metrics,
      context: { tokens: count(sample.contextTokens), window: count(sample.contextWindow) },
    }
  })
  return { tasks, events }
}
