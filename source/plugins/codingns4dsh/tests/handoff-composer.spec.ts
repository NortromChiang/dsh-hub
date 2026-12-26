import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { registerCodingNsLocale, resolveCodingNsTranslator } from '../src/client/locale.js'
import { canDraftPass, HandoffSlot, slotId } from '../src/client/handoff.js'

test('pending transfer admits only the text /btw command, not normal prompts',()=>{
  for(const text of ['/btw','  /btw 测试','/btw\n问题','/BTW question'])assert(canDraftPass(text))
  for(const text of ['/btws','请 /btw','/plan','/goal','继续',''])assert(!canDraftPass(text))
})
test('the account model uses the DSH native slot, while each CLI keeps its adapter',()=>{
  assert.equal(slotId('deepseek'),'dsh')
  for(const name of ['codex','antigravity'] as const)assert.equal(slotId(name),name)
})

test('handoff trigger uses the active language and preserves the owner name', () => {
  let en: Record<string, string> = {}
  registerCodingNsLocale({ locale: { register(_ns: string, dict: { en: Record<string, string> }) {
    en = dict.en
    return () => {}
  } } } as never)
  const slot = (t: ReturnType<typeof resolveCodingNsTranslator>) => renderToStaticMarkup(createElement(HandoffSlot, {
    id: 'test', label: 'Codex', adapter: 'codex', running: false, changed: () => {}, t,
  }))
  const zh = slot(resolveCodingNsTranslator())
  assert.ok(zh.includes('切换订阅，当前为 Codex'))
  const english = slot((key, params) => en[key]!.replace('{name}', String(params?.name)))
  assert.ok(english.includes('Switch subscription, currently Codex'))
  assert.ok(!english.includes('切换订阅'))
})
