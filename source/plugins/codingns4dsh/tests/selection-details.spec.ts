import assert from 'node:assert/strict'
import test from 'node:test'
import { CodingNsCliAdapterRegistry } from '../src/host/cli-adapters/registry.js'

test('selection details distinguish user choice from inheritance without exporting session IDs', () => {
  const registry = new CodingNsCliAdapterRegistry([{
    descriptor: { id: 'codex', name: 'Codex' },
    async detect() { return { installed: true, version: 'fixture', command: 'fixture' } },
    async listModels() { return { groups: [], currentModel: null, currentEffort: null } },
    async *executeTurn() { assert.fail('Inspecting selection must never dispatch') },
  }])
  assert.equal(registry.selectionDetails('fresh').origin, '宿主默认')
  registry.setSession('private-session', { adapterId: 'codex', modelId: 'terra', effortId: 'low', nativeApprovalMode: 'read-only' })
  const detail = registry.selectionDetails('private-session')
  assert.equal(detail.origin, '任务设置')
  assert.equal(detail.access, 'read-only')
  assert.equal(detail.last, undefined)
  assert.ok(!JSON.stringify(detail).includes('private-session'))
  registry.setSession('another', { adapterId: 'codex' })
  assert.equal(registry.selectionDetails('another').origin, '订阅默认偏好')
  assert.equal(registry.selectionDetails('another').model, 'terra')
})
