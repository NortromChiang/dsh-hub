// Replay the released ModelSlot without a provider, network, DOM or active session.
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { registerCliConversationSlots } from '../src/client/cli-slots.js'
import { resolveCodingNsTranslator } from '../src/client/locale.js'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'

function find(node, matches) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const result = find(child, matches)
      if (result) return result
    }
  } else if (node?.props) {
    return matches(node) ? node : find(node.props.children, matches)
  }
}

for (const [adapterId, modelId] of [['codex', 'gpt-6.1-terra'], ['antigravity', 'gemini-4-hydrogen']]) {
  for (const cached of [true, false]) {
    test(adapterId + (cached ? ' keeps verified choices' : ' recovers from default only') + ' after timeout', async t => {
      const selection = {adapterId, modelId, effortId: 'low'}
      const models = (name, efforts) => ({
        currentModel: null, currentEffort: null, groups: [{id: 'native', name: 'Native',
          models: [{id: efforts.length ? modelId : 'provider-default', name, efforts}]}],
      })
      const fallback = cached ? {...models('Saved', ['low','medium']), fallback: true, nativeCatalogState: 'cached'}
        : {...models('Default', []), fallback: true}
      let probes = 0
      const rpc = {call: async (_, method, args) => {
        if (method === 'cli/session/get') return {ok:true, value:selection}
        if (method === 'cli/catalog') return {ok:true, value:[{id:adapterId, enabled:true, installed:true}]}
        assert.equal(method, 'cli/models')
        if (args.adapterId === 'dsh') return {ok:true, value:models('Default', [])}
        assert.equal(args.adapterId,adapterId)
        if (args.stage === 'base') probes++
        if (probes > 1) return {ok:true, value:models('Recovered', ['low','medium'])}
        return {ok:true, value:args.stage === 'base' ? {...fallback, nativeRefreshPending:true} : fallback}
      }}
      let slot
      const slots = {
        inject: (_, callback) => callback(),
        register: (entry, component) => {
          if (entry.id === 'codingns4dsh-model') slot={component, props:entry.inject('isolated-' + adapterId + cached)}
          return () => {}
        },
      }
      const locale = {bind:()=>resolveCodingNsTranslator(), getSnapshot:()=>({revision:0}), subscribe:()=>()=>{}}
      const dispose = registerCliConversationSlots(slots, rpc, locale, undefined, {}, true)
      const renderer = createHookRenderer(slot.component, slot.props, {checkHookOrder:true})
      const timers = new Map()
      const win = Object.assign(new EventTarget(), {navigator:{onLine:true},
        setTimeout: (fn,delay) => {timers.set(fn,delay); return fn}, clearTimeout: id=>timers.delete(id)})
      Object.assign(globalThis, {window:win, document:Object.assign(new EventTarget(), {visibilityState:'visible'})})
      t.after(() => {
        renderer.dispose()
        dispose()
        Reflect.deleteProperty(globalThis, 'document')
        Reflect.deleteProperty(globalThis, 'window')
      })
      const settle = async () => {for (let i=0;i<5;i++){renderer.render(); await flush()}}
      const button = () => find(renderer.render(), el=>el.props['aria-haspopup']==='menu')
      const item = key => find(renderer.render(), el=>el.key===key)
      const now = Date.now()
      let clock = now
      t.mock.method(Date,'now',()=>clock)
      await settle()
      assert.equal(probes,1)
      assert.equal(button().props.disabled,false)
      if (cached) assert.match(button().props['aria-label'],/Saved/)
      assert.deepEqual([...timers.values()], [6000])
      clock += 6000
      const [retry] = timers.keys()
      retry()
      await settle()
      assert.equal(probes,2)
      assert.equal(timers.size,0)
      assert.match(button().props['aria-label'],/Recovered/)
      button().props.onClick()
      item('effort').props.onClick()
      assert.equal(item('low').props['aria-checked'],true)
      assert.equal(item('medium').props['aria-checked'],false)
    })
  }
}
