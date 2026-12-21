import { basename, dirname } from 'node:path'
import { replayLedger } from './ledger.mjs'
import { augmentUsage } from './ordinary-usage.mjs'

// Overlay only settled, ordinary DSH usage missing from the cross-provider
// ledger. A report is a projection: it does not create or rewrite receipts.
export async function usageReport(ledger, directory, project = augmentUsage) {
  if (basename(directory) !== 'ledger') return ledger.report()
  const raw = ledger.sourceEvents()
  try {
    const data = await project(raw, dirname(directory))
    const report = replayLedger(data)
    return { ...report, ordinary: { added: data.events.length - raw.events.length,
      partial: !!data.ordinary?.unavailable } }
  } catch {
    // The ledger is still useful when the native store is busy or unreadable.
    // Do not show partial data as a complete measurement or leak file names.
    return { ...ledger.report(), ordinary: { added: 0, partial: true } }
  }
}

export function sharedReport(build) {
  let flight
  return () => {
    if (!flight) flight = Promise.resolve().then(build).finally(() => { flight = undefined })
    return flight
  }
}
