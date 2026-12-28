// Offline layout tests use the same React libraries as the signed-host contract suite.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

const { DSH_CODINGNS_MODULES: modules, WORKFLOW_PLAYWRIGHT: playwright } = process.env
const executablePath = process.env.WORKFLOW_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export const browserOptions = {
  skip: [modules, playwright, executablePath].every(path => path && existsSync(path)) ? false :
    'requires Codingns dependencies, Playwright and Chrome',
  timeout: 35000,
}

export async function panelPage(t, { width = 350, height = 760, react = true } = {}) {
  const { chromium } = await import(playwright)
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height }, serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(() => assert.deepEqual(errors, []))
  page.setDefaultTimeout(4000)
  await page.route('**/*', route => route.request().url() === 'http://127.0.0.1/' ? route.fulfill({
    contentType: 'text/html', body: '<!doctype html><body style="margin:0"><main style="height:100vh"></main></body>',
  }) : route.abort())
  await page.goto('http://127.0.0.1/')
  await page.evaluate(() => {
    window.libs = {}
    window.__ModuleLoader__ = { load: ({ id, factory }) => { window.libs[id] = factory(key => window.libs[key]) } }
  })
  if (react) {
    const dom = realpathSync(join(modules, 'react-dom'))
    for (const [name, path] of [['react', join(modules, 'react')], ['scheduler', join(dirname(dom), 'scheduler')],
      ['react-dom', dom], ['react-dom-client', dom]]) {
      const source = readFileSync(join(path, 'cjs', name + '.production.js'), 'utf8')
      await page.addScriptTag({ content: '((exports,require)=>{' + source +
        '\n})(window.libs["' + name + '"]={},key=>window.libs[key])' })
    }
  }
  return page
}

// Observe live changes on mounted elements. Restore the original body preference afterwards.
export async function checkSizes(page, sizes, bases = [14, 17, 20, 22, 10, 14]) {
  for (const selector of Object.keys(sizes)) await page.locator(selector).first().waitFor({ state: 'attached' })
  const observations = await page.evaluate(({ selectors, bases }) => {
    const style = document.body.style
    const property = '--dsh-content-font-size'
    const old = style.getPropertyValue(property)
    const priority = style.getPropertyPriority(property)
    try {
      return bases.map(base => {
        style.setProperty(property, base + 'px')
        return selectors.map(selector => [base, selector, parseFloat(getComputedStyle(document.querySelector(selector)).fontSize)])
      }).flat()
    } finally {
      if (old) style.setProperty(property, old, priority)
      else style.removeProperty(property)
    }
  }, { selectors: Object.keys(sizes), bases })
  for (const [base, selector, actual] of observations) {
    const expected = base * sizes[selector] / 14
    assert.ok(Math.abs(actual - expected) < 0.01, selector + ' at ' + base + 'px: ' + actual + ' vs ' + expected)
  }
}
