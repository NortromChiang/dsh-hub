import { isAbsolute, join } from 'node:path'
import { openUsageLedger, readPrivateJson } from './store.mjs'
import { nativeKeyEvent, readKeySettlements } from './native-key.mjs'
import { augmentUsage } from './ordinary-usage.mjs'
import { usageReport, sharedReport } from './report.mjs'
import { crossUsageBatch } from './cross-usage.mjs'
import { macActivity } from './activity-service.mjs'

export const name = '@local/dsh-usage-ledger'
export const inject = ['connection', 'webServer', 'sessionPersistence']
const route = '/api/dsh-usage-ledger'
const localhost = new Set(['127.0.0.1', '::1', '[::1]'])
const reply = (payload, status = 200) => Response.json(payload, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
})

function readSources(directory) {
  let sources
  try { sources = readPrivateJson(join(directory, 'sources.json')).nativeKeySessions }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
  if (!Array.isArray(sources) || sources.length > 64) throw new Error('Invalid native API source registry')
  const fields = ['sessionId', 'cwd', 'taskId', 'workspaceId', 'provider', 'vendor', 'accountId', 'sourceScope', 'hostId']
  if (sources.some(row => !row || fields.some(field => typeof row[field] !== 'string' || !row[field].trim())
      || !isAbsolute(row.cwd) || row.provider.startsWith('codingns-cli-'))
      || new Set(sources.map(row => row.sessionId)).size !== sources.length) throw new Error('Invalid native API session scope')
  return sources
}

export async function apply(ctx) {
  const directory = process.env.DSH_USAGE_LEDGER_DIRECTORY
  const isLocal = () => ctx.connection.allowsRemoteAuthorities === false && localhost.has(ctx.webServer.host)
  if (!isAbsolute(directory ?? '') || !isLocal()) return
  let ledger, sources
  try {
    sources = readSources(directory)
    ledger = openUsageLedger(directory)
  } catch {
    ctx.logger.warn('Usage ledger configuration is unavailable.')
    return
  }

  const bySession = new Map(sources.map(source => [source.sessionId, source]))
  function record(receipt) {
    if (receipt.completedAt == null || receipt.status === 'unknown') return
    const prior = receipt.adapterId === 'codex' && receipt.nativeTurnId && receipt.supersededUsage
      ? crossUsageBatch({ ...receipt, usage: receipt.supersededUsage }).events : []
    return ledger.ingest(crossUsageBatch(receipt), { validate: true, superseded: prior })
  }
  async function replayReceipts() {
    const history = ctx.get('historyImport')
    const read = history?.crossReconciledReceipts ?? history?.crossReceipts
    if (!read) return
    const receipts = await read.call(history)
    for (const receipt of receipts) record(receipt)
  }
  const report = sharedReport(async () => {
    await replayReceipts()
    return usageReport(ledger, directory, (bundle, folder) =>
      augmentUsage(bundle, folder, { persistence: ctx.sessionPersistence }))
  })
  const activity = macActivity(directory, (message) => ctx.logger.warn(message))
  let closed = false
  function closeLedger() {
    if (closed) return
    closed = true
    activity?.close()
    ledger.close()
  }
  try {
    ctx.provide('crossUsage', { record })
    ctx.effect(() => {
      let unsubscribe, unregister
      try {
        // Native API settlements carry vendor usage. Context attempts from external adapters are excluded.
        unsubscribe = ctx.on('session/event', (session, event) => {
          const scope = bySession.get(session.id)
          if (!scope || session.header?.cwd !== scope.cwd || session.header?.isSeeded) return
          const observation = nativeKeyEvent(event, scope)
          if (!observation) return
          try { ledger.ingest({ events: [observation] }) }
          catch { ctx.logger.warn('A usage settlement could not be recorded.') }
        })
        unregister = ctx.connection.fetch.register({
          path: route, methods: ['POST'], requestBody: 'buffered',
          async fetch(request) {
            if (!isLocal()) return reply({ error: 'local-only' }, 403)
            if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
              return reply({ error: 'json-required' }, 415)
            }
            let body
            try {
              const bytes = await request.text()
              if (bytes.length > 256) return reply({ error: 'amount' }, 400)
              body = JSON.parse(bytes)
            } catch { return reply({ error: 'invalid' }, 400) }
            if (Object.keys(body ?? {}).length !== 1) return reply({ error: 'invalid' }, 400)
            if (body.action === 'available') return reply({ available: true })
            if (body.action === 'activity' || body.action === 'activity-refresh' || body.action === 'activity-sync') {
              if (!activity) return reply({ error: 'activity-unavailable' }, 503)
              try {
                return reply(await (body.action === 'activity' ? activity.read() : activity.refresh(body.action === 'activity-sync')))
              } catch {
                return reply({ error: 'activity-unavailable' }, 503)
              }
            }
            if (body.action !== 'report') return reply({ error: 'invalid' }, 400)
            try {
              return reply(await report())
            }
            catch (error) {
              ctx.logger.warn('Usage ledger report could not be built.', error)
              return reply({ error: 'ledger-unavailable' }, 503)
            }
          },
        })
      } catch (error) {
        try { unsubscribe?.() } finally { closeLedger() }
        throw error
      }
      return async () => {
        try { unsubscribe() } finally {
          try { await unregister() } finally { closeLedger() }
        }
      }
    }, 'local usage ledger')
  } catch (error) {
    closeLedger()
    throw error
  }

  // Replay the same authorized native API sessions if the Host stopped before a settlement was recorded.
  for (const scope of sources) {
    try { ledger.ingest({ events: await readKeySettlements(ctx.sessionPersistence, scope) }) }
    catch { ctx.logger.warn('A registered native API history could not be read.') }
  }
}
