#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { usageReport } from './report.mjs'
import { openUsageLedger, readPrivateJson } from './store.mjs'

const [command, directory, file] = process.argv.slice(2)
if (!['import', 'report', 'backup'].includes(command) || !directory
    || (command === 'report' ? file !== undefined : !file || !isAbsolute(file))) {
  throw new Error('Usage: dsh-usage-ledger import|backup /private/ledger-directory /absolute/file.json, or report /private/ledger-directory')
}
const ledger = openUsageLedger(directory)
try {
  if (command === 'import') console.log(JSON.stringify(ledger.ingest(readPrivateJson(file), { validate: true })))
  if (command === 'report') console.log(JSON.stringify(await usageReport(ledger, directory), null, 2))
  if (command === 'backup') {
    writeFileSync(file, JSON.stringify(ledger.sourceEvents()) + '\n', { flag: 'wx', mode: 0o600 })
  }
} finally { ledger.close() }
