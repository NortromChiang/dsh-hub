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
    installTypography({slots:{inject(){}},effect(fn){window.dispose=fn()}})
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

test('native shell adapts without re-scaling conversation, Markdown, terminal or editor content', browserOptions, async t=>{
  const page=await panelPage(t,{react:false})
  await page.locator('main').evaluate(el=>el.innerHTML=`
    <div data-shortcut-modal="settings">
      <button class="a9_navCell xx_active">通用</button><div class="w3_desc">字体说明</div>
    </div>
    <div class="shell_root"><div><button data-sidebar-toggle></button></div>
      <span class="nav_sectionLabel nav_wide">工作区</span>
      <div role="treeitem" class="web_sessionRow web_selected">
        <span class="scroll_text web_title"><span class="scroll_travel">隔离验收</span></span>
        <span class="web_time web_timestamp">5分钟</span>
      </div>
    </div>
    <div class="root_composerHero">
      <div class="hero_headline"><span class="hero_previewBadge">预览版</span></div>
      <div class="root_heroWorkspaceRow">
        <button class="a_workspace"><span class="a_workspaceLabel">工作区</span></button>
        <button class="b_seat"><span class="b_seatLabel">标准模式</span></button>
      </div>
    </div>
    <button role="option" id="dsh-slash-option-inline-0" class="cmd_item">
      <span class="cmd_itemName">计划</span><span class="cmd_itemAlias">plan</span>
      <span class="cmd_itemDescription">进入计划模式</span>
    </button>
    <div data-composer-card><button class="b1_trigger">权限</button><textarea>正文</textarea></div>
    <div data-menu-material role="menu"><button role="menuitem">打开</button></div>
    <div data-files-row>读取中</div><div data-testid="task-manager-page"><h1>任务</h1></div>
    <div data-chat-flow><span class="x_desc">Markdown</span><code>code</code></div><pre>terminal</pre>`)
  await page.addStyleTag({content:`
    .a9_navCell{font-size:14px;height:40px;padding:9px 0}
    .w3_desc,.cmd_itemAlias,.cmd_itemDescription,.hero_previewBadge{font-size:12px}
    .nav_sectionLabel,.web_title{font-size:14px}
    .web_time{font-size:10px}
    .cmd_item,.a_workspace,.b_seat{font-size:13px;height:28px}
    .web_sessionRow{height:32px}
    body{--dsh-code-font-size:11px;--dsh-terminal-font-size:15px}
    textarea,.x_desc{font-size:var(--dsh-content-font-size,14px)}
    code{font-size:var(--dsh-code-font-size)}pre{font-size:var(--dsh-terminal-font-size)}`})
  await page.addScriptTag({content:script(['common'],`
    installTypography({slots:{inject(){}},effect(fn){window.dispose=fn()}})
  `)})
  await checkSizes(page,{'.a9_navCell':14,'.w3_desc':12,'.b1_trigger':13,'[role=menuitem]':13,
    '.nav_sectionLabel':14,'.scroll_travel':14,'.web_time':10,
    '.a_workspaceLabel':13,'.b_seatLabel':13,'.hero_previewBadge':12,
    '.cmd_itemName':13,'.cmd_itemAlias':12,'.cmd_itemDescription':12,
    '[data-files-row]':12,h1:20,textarea:14,'.x_desc':14})
  await page.evaluate(()=>document.body.style.setProperty('--dsh-content-font-size','22px'))
  assert.deepEqual(await page.evaluate(()=>['code','pre'].map(q=>getComputedStyle(document.querySelector(q)).fontSize)),['11px','15px'])
  for(const selector of ['.a9_navCell','.web_sessionRow','.a_workspace','.b_seat','.cmd_item'])
    assert.ok(await page.locator(selector).evaluate(el=>el.scrollHeight<=el.clientHeight),selector)
  await page.evaluate(()=>window.dispose())
  assert.equal(await page.locator('.a9_navCell').evaluate(el=>getComputedStyle(el).fontSize),'14px')
})
