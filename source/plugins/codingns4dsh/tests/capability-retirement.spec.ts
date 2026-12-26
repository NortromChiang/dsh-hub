import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DSH_CAPABILITY_MATRIX } from '../src/dsh-capabilities/matrix.js'

test('0.2 能力矩阵不再保留已退休的旧路由', async () => {
  const matrix = await readFile(new URL('../src/dsh-capabilities/matrix.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(matrix, /'no-peer-context'/u)
  assert.match(matrix, /'connection.peer-021'/u)
  assert.match(matrix, /'session-format-v4'/u)
  assert.match(matrix, /'agent-team-native-020'/u)
})

test('能力报告和退休脚本不应写入秘密配置字段', async () => {
  const script = fileURLToPath(new URL('../scripts/generate-capability-report.mjs', import.meta.url))
  const report = execFileSync(process.execPath, [script, '--stdout'], { encoding: 'utf8' })
  assert.ok(DSH_CAPABILITY_MATRIX.length > 0)
  for (const route of DSH_CAPABILITY_MATRIX) assert.ok(report.includes('`' + route.routeId + '`'), route.routeId)
  assert.doesNotMatch(report, /token|password|secret|credential/iu)
})
