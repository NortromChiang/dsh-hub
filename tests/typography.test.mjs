// Render the actual desktop CSS and pair two documents with the production font bridge.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {panelPage, browserOptions, checkSizes} from './panel-browser.mjs'

const source = name => readFileSync(new URL('../source/plugins/desktop-projects/ui/' + name + '.js',import.meta.url), 'utf8')
const script = (names, tail) => '(() => {const require = () => ({});\n' +
  names.map(source).join('\n') + '\n' + tail + '\n})()'

test('project list and popups keep their hierarchy without clipping two-line titles', browserOptions, async t => {
  const page = await panelPage(t,{width:260,react:false})
  await page.addScriptTag({content:script(['menu','common','view','sidebar'],`
    installTypography({effect(fn){window.dispose=fn()}})
    const sheet=document.createElement('style')
    sheet.textContent=css+quotaCss+finderCss+editStyle
    document.head.append(sheet)
  `)})
  await page.locator('main').evaluate(el => el.innerHTML = `
    <div class="dt-tree">
      <div class="dt-line"><button><span class="dt-host">工程名</span></button></div>
      <button class="dt-session"><span class="dt-name">多行标题与省略号测试 · long title
        <span class="dt-meta">模型 · 队列 1 · 已完成</span></span><time>18:45</time></button>
      <dialog open class="dt-context"><button>工作区设置</button></dialog>
    </div>
    <div data-mac-quota><div class="mq-grid"><div class="mq-gauge">
      <div class="mq-ring"><span>100<small>%</small></span></div>
    </div></div></div>`)
  await checkSizes(page,{'.dt-host':14,'.dt-session':13,'.dt-meta':10.5,time:12,'.dt-context button':13,'.mq-ring':12})
  for (const size of [10,14,17,20,22]) {
    const clipped = await page.evaluate(size=>{
      document.body.style.setProperty('--dsh-content-font-size',size+'px')
      return [...document.querySelectorAll('.dt-session,.dt-name,.dt-meta,.mq-ring,.dt-context button')]
        .filter(el=>el.scrollHeight>el.clientHeight+1 || (el.matches('.mq-ring') && el.scrollWidth>el.clientWidth+1))
        .map(el=>el.className)
    },size)
    assert.deepEqual(clipped,[], 'clipped at '+size)
  }
  await page.evaluate(()=>window.dispose())
  assert.equal(await page.locator('[data-hub-typography]').count(),0)
})

test('paired guest tracks mounted and restored settings without changing its own preferences',browserOptions,async t=>{
  const page=await panelPage(t,{react:false})
  await page.addScriptTag({content:script(['common','view'],`
    const frame=document.createElement('iframe')
    document.body.append(frame)
    const doc=frame.contentDocument
    doc.body.style.setProperty('--dsh-content-font-size','16px')
    const sheet=doc.createElement('style')
    sheet.textContent=hubTypeCss
    doc.head.append(sheet)
    doc.body.innerHTML='<div style="font-size:var(--hub-ui-13)">任务</div>'
    doc.documentElement.dataset.treeGuest='1'
    window.frameDoc=doc
    window.stopFonts=syncGuestFonts({
      insertCSS(css){const el=doc.createElement('style'); el.textContent=css; doc.head.append(el);return el},
      removeInsertedCSS(el){el.remove()}
    },()=>true)
  `)})
  for (const size of [10,14,17,22,20]) {
    await page.evaluate(size=>document.body.style.setProperty('--dsh-content-font-size',size+'px'),size)
    await page.waitForFunction(size=>Math.abs(parseFloat(getComputedStyle(frameDoc.body.firstChild).fontSize)-size*13/14)<.01,size)
  }
  const values=await page.evaluate(()=>{
    const size=()=>parseFloat(getComputedStyle(frameDoc.body.firstChild).fontSize)
    delete frameDoc.documentElement.dataset.treeGuest
    const standalone=size()
    frameDoc.documentElement.dataset.treeGuest='1'
    stopFonts()
    return [standalone,size(),frameDoc.body.style.getPropertyValue('--dsh-content-font-size')]
  })
  assert.equal(values.pop(),'16px')
  for(const value of values) assert.ok(Math.abs(value-16*13/14)<.01)
})
