import assert from 'node:assert/strict'
import test from 'node:test'
import {
  hostBrowserText,
  readDshLocalePreference,
  resolveAcceptLanguageLocale,
  resolveHostPushLocale,
} from '../data/build/dist/host/browser-text.js'

test('Accept-Language 只认 DSH 支持的 zh/en，其它语言回退中文', () => {
  assert.equal(resolveAcceptLanguageLocale('zh-CN,zh;q=0.9,en;q=0.8'), 'zh')
  assert.equal(resolveAcceptLanguageLocale('en-US,en;q=0.9'), 'en')
  assert.equal(resolveAcceptLanguageLocale('fr-FR,fr;q=0.9,en;q=0.8'), 'en')
  assert.equal(resolveAcceptLanguageLocale('de-DE'), 'zh')
  assert.equal(resolveAcceptLanguageLocale(undefined), 'zh')
})

test('Host 词典按语言取词并支持 {name} 插值', () => {
  assert.equal(hostBrowserText('zh', 'login.submit'), '登录 DSH Web')
  assert.equal(hostBrowserText('en', 'login.submit'), 'Sign in to DSH Web')
  assert.equal(hostBrowserText('zh', 'login.rateLimited', { seconds: 30 }), '登录尝试过于频繁，请 30 秒后重试')
})

test('DSH locale 设置的显式偏好优先于默认语言', () => {
  const direct = { get: (namespace: string) => (namespace === 'locale' ? { preference: 'en' } : undefined) }
  assert.equal(readDshLocalePreference(direct as never), 'en')
  assert.equal(resolveHostPushLocale(direct as never), 'en')

  // get 不可用时回退 describe()，字段缺失时视为未选择。
  const described = { describe: () => [{ ns: 'locale', value: { revision: 3 }, revision: 3, writable: false }] }
  assert.equal(readDshLocalePreference(described as never), null)
  assert.equal(resolveHostPushLocale(described as never), 'zh')
  assert.equal(resolveHostPushLocale(undefined), 'zh')
})
