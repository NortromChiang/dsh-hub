import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canDraftPass, slotId } from '../src/client/handoff.js'

test('pending transfer admits only the text /btw command, not normal prompts',()=>{
  for(const text of ['/btw','  /btw 测试','/btw\n问题','/BTW question'])assert(canDraftPass(text))
  for(const text of ['/btws','请 /btw','/plan','/goal','继续',''])assert(!canDraftPass(text))
})
test('the account model uses the DSH native slot, while each CLI keeps its adapter',()=>{
  assert.equal(slotId('deepseek'),'dsh')
  for(const name of ['codex','antigravity'] as const)assert.equal(slotId(name),name)
})
