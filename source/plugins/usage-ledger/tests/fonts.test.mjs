import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { browserOptions, checkSizes, panelPage } from '../../../../tests/panel-browser.mjs'

for (const role of ['mac', 'web']) test(role + ' ledger scales without overflowing its dialog', browserOptions, async t => {
  const page = await panelPage(t)
  await page.route('**/api/dsh-usage-ledger', route => {
    const { action } = route.request().postDataJSON()
    const days = Array.from({ length: 62 }, (_, i) => ({
      date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), tokens: i,
    }))
    const json = action === 'available' ? { available: true } :
      action.startsWith('activity') ? { timezone: 'UTC', series: { all: { days, lifetime: { tokens: 24000 } } } } :
      { tasks: [{ id: 'sample', title: '评审', own: { metrics: { total: { known: 100, complete: false } } } }] }
    return route.fulfill({ json })
  })
  await page.addScriptTag({ path: fileURLToPath(new URL('../' + role + '/src/client.js', import.meta.url)) })
  await page.evaluate(() => {
    libs['@local/dsh-usage-ledger'].apply({ slots: {
      inject: (_, init) => init(),
      register: (_, View) => libs['react-dom-client'].createRoot(document.querySelector('main'))
        .render(libs.react.createElement(View, { wide: true })),
    } })
  })
  await page.getByRole('button', { name: '用量账本' }).click()
  await checkSizes(page, { 'dialog h2': 21, '[data-usage-view]': 14 })
  if (role === 'mac') {
    await checkSizes(page, { '.activity-month': 10 })
    await page.evaluate(() => document.body.style.setProperty('--dsh-content-font-size', '22px'))
    assert.ok(await page.locator('.activity-month').evaluateAll(nodes =>
      nodes.length > 1 && nodes.every((node, i) => !i || nodes[i - 1].getBoundingClientRect().left +
        nodes[i - 1].scrollWidth <= node.getBoundingClientRect().left)))
    await page.getByRole('button', { name: '历史总量' }).click()
    await checkSizes(page, { '[data-activity-lifetime]': 21 })
    await page.setViewportSize({ width: 730, height: 760 })
    await checkSizes(page, { '[data-activity-lifetime]': 29.2 })
    await page.setViewportSize({ width: 350, height: 760 })
  }
  await page.locator('[data-usage-view=tasks]').click()
  await checkSizes(page, { '.ledger-section h3': 15, '.ledger-task-cell button': 13, '[data-usage-metric] small': 11 })
  await page.evaluate(() => document.body.style.setProperty('--dsh-content-font-size', '22px'))
  assert.ok(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
})
