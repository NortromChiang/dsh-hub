import { parseArgs } from 'node:util'
import { createConfiguredCatalog } from './pilot.mjs'

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'max-pages': { type: 'string' },
      restart: { type: 'boolean' },
    },
  })
  if (positionals.length !== 1 || !['scan', 'summary'].includes(positionals[0])
      || (positionals[0] === 'summary' && (values['max-pages'] !== undefined || values.restart))) {
    throw new Error('Invalid history catalog command')
  }
  const runner = await createConfiguredCatalog(values.config ?? process.env.DSH_HISTORY_CATALOG_CONFIG)
  try {
    const summary = positionals[0] === 'scan'
      ? await runner.catalog.scan({
        maxPages: values['max-pages'] === undefined ? undefined : Number(values['max-pages']),
        restart: values.restart,
      })
      : runner.catalog.sourcesSummary()
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  } finally { await runner.close() }
} catch {
  process.stderr.write('History catalog unavailable. Usage: node src/cli.mjs scan|summary --config <private-config.json> [--max-pages <n>] [--restart]\n')
  process.exitCode = 1
}
