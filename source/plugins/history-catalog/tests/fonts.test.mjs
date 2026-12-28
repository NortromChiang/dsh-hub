import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { browserOptions, checkSizes, panelPage } from '../../../../tests/panel-browser.mjs'

for (const role of ['mac', 'web']) test(role + ' side chat and Plan controls follow the body size once', browserOptions, async t => {
  const page = await panelPage(t)
  await page.route('**/api/dsh-history-catalog', route => {
    const { action } = route.request().postDataJSON()
    if (action === 'projects') return route.fulfill({ json: { projects: [{ projectId: 'sample', title: '示例'.repeat(20) }] } })
    if (action === 'list') return route.fulfill({ json: { entries: [{ entryKey: 'item', title: '长标题'.repeat(20) }] } })
    const json = action === 'cross-preview' ? {
      owner: 'codex', targets: [{ adapterId: 'codex', models: [{ id: 'sample', label: 'model'.repeat(16), efforts: ['low'] }] }],
      sideTurns: [{ requestId: 'one', question: '问题', text: '答复', status: 'completed' }], sideBefore: 'earlier',
    } : { plan: { turn: 1, verified: true, actionable: true, markdown: '## 核对' } }
    return route.fulfill({ json })
  })
  await page.evaluate(() => {
    libs['@deepseek-ai/dsh-client-ui-primitives/client'] = { MarkdownText: ({ text }) => text }
  })
  await page.addScriptTag({ path: fileURLToPath(new URL('../' + role + '/src/client.js', import.meta.url)) })
  await page.evaluate(() => {
    const views = {}
    const ctx = {
      slots: { inject: (_, init) => init(), register: ({ id, key }, View) => { views[id || key] = View } },
      sidebarRightTabs: { register() {} }, inputTriggers: { registerSource() {} },
      inject: (_, init) => init(ctx), effect: init => init(),
    }
    libs['@local/dsh-history-catalog'].apply(ctx)
    const h = libs.react.createElement
    const turn = { turn: 1, status: 'closed', end: { data: { reason: { kind: 'completed' } } } }
    libs['react-dom-client'].createRoot(document.querySelector('main')).render(h(libs.react.Fragment, null,
      h(views['dsh-history-snapshot'], { sessionId: 'sample' }),
      h(views['dsh-plan-ready'], { sessionId: 'sample', ctx, turn }),
      views['dsh-history-catalog'] && h(views['dsh-history-catalog'], { wide: true })))
  })
  await page.locator('[data-btw-target]').click()
  await checkSizes(page, {
    '.btw-tools button': 12, '.btw-user': 14, '.btw-reply': 14, '[data-btw-draft]': 14,
    '[data-btw-target]': 12, '.btw-menu button': 13, '.hub-plan button': 13,
  })
  await page.evaluate(() => document.body.style.setProperty('--dsh-content-font-size', '22px'))
  for (const selector of ['.btw-menu', '[data-dsh-btw] footer', '.hub-plan']) {
    assert.ok(await page.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1), selector)
  }
  await page.locator('[data-btw-draft]').fill('草稿')
  await page.setViewportSize({ width: 320, height: 440 })
  assert.ok(await page.locator('[role=log]').evaluate(el => el.clientHeight >= 120))
  await page.locator('[data-btw-send]').scrollIntoViewIfNeeded()
  assert.ok(await page.locator('[data-btw-send]').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight))
  await page.setViewportSize({ width: 350, height: 760 })
  await page.addStyleTag({ content: 'body { --hub-ui-12: 15px }' })
  assert.equal(await page.locator('[data-btw-target]').evaluate(el => getComputedStyle(el).fontSize), '15px')
  assert.equal(await page.locator('[data-btw-draft]').inputValue(), '草稿')
  if (role === 'web') {
    await page.getByRole('button', { name: '历史会话' }).click()
    await checkSizes(page, { 'dialog select': 14, 'dialog header button': 14, '[data-history-entry] strong': 14 })
    assert.ok(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  }
})
