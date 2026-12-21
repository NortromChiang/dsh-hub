import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
const root=resolve(process.env.DSH_GUARD_SOURCE)
for(const role of ['mac','web']){
  const file=name=>join(root,'history-'+role,'src',name)
  const {sideInput}=await import(file('side-input.mjs'))
  test(role+' full side access is explicit and independent from history-only and read-only requests',()=>{
    for(const adapter of ['codex','antigravity','deepseek']){
      assert.equal(sideInput({permission:'full-access'},adapter).permission,'full-access')
      assert.equal(sideInput({},adapter).permission,'conversation')
      assert.equal(sideInput({permission:'question'},adapter).permission,'question')
    }
    assert.throws(()=>sideInput({permission:'full-access'},'unregistered'))
    assert.throws(()=>sideInput({permission:'project-read'},'codex','darwin'))
  })
  test(role+' side replies use the native Markdown renderer and the picker preserves a narrower selection',()=>{
    const source=readFileSync(file('client.js'),'utf8')
    let factory
    runInNewContext(source.replace('return { apply, inject:', 'return {sidePermission,sideAnswer,apply,inject:'),
      {window:{__ModuleLoader__:{load:m=>factory=m.factory}}})
    const MarkdownText=()=>null
    const ui=factory(id=>id==='react'?{createElement:(type,props)=>({type,props})}:id==='@deepseek-ai/dsh-client-ui-primitives/client'?{MarkdownText}:{})
    const text='### 一\n\n- **测试** `a`\n\n<script>alert(1)</script>'
    assert.equal(ui.sideAnswer(text).type,MarkdownText)
    assert.equal(ui.sideAnswer(text).props.text,text)
    assert.ok(ui.sideAnswer(text).props.omitHtml)
    assert.equal(ui.sidePermission({fullAccess:true}),'full-access')
    for(const p of ['question','conversation','project-read']) assert.equal(ui.sidePermission({fullAccess:true,projectRead:true},p),p)
    assert.equal(ui.sidePermission({},'full-access'),'conversation')
    assert.equal(ui.sidePermission({fullAccess:true},'project-read'),'conversation')
    assert.match(source,/font-size:var\(--dsh-content-font-size/)
  })
}

test('content size propagates to an already mounted remote, drops malformed CSS, and removes old rules',async()=>{
  const view=readFileSync(join(root,'tree/ui/view.js'),'utf8')
  const all=[],removed=[]
  let update,disconnected
  const document={body:{style:{getPropertyValue:k=>sizes[k]}}}
  const sizes={'--dsh-content-font-size':'18px','--dsh-code-font-size':'13px','--dsh-terminal-font-size':'15px'}
  class MutationObserver {constructor(fn){update=fn} observe(){} disconnect(){disconnected=true}}
  const src=view.slice(view.indexOf('function syncGuestFonts('),view.indexOf('function projectWebview('))
  const sync=runInNewContext(src+'\n;syncGuestFonts',{document,MutationObserver})
  const web={insertCSS:async style=>{all.push(style);return 'css-'+all.length},removeInsertedCSS:async key=>removed.push(key)}
  let trusted=true
  const dispose=sync(web,()=>trusted)
  const settle=()=>new Promise(r=>setImmediate(r))
  await settle()
  assert.match(all[0],/--dsh-content-font-size:18px!important/)
  assert.match(all[0],/--dsh-code-font-size:13px!important/)
  sizes['--dsh-content-font-size']='21px'
  sizes['--dsh-code-font-size']='12px;display:none'
  update();await settle()
  assert.match(all.at(-1),/21px/);assert.doesNotMatch(all.at(-1),/display/)
  assert.ok(removed.includes('css-1'))
  trusted=false;sizes['--dsh-content-font-size']='12px';update();await settle()
  assert.equal(all.length,2)
  dispose();await settle()
  assert.ok(disconnected)
})

for(const role of ['mac','web'])test(role+' native side has its own authorized agent, ignores other sessions and disposes its tools',async()=>{
  const {runNativeSide}=await import(join(root,'history-'+role+'/src/deepseek.mjs'))
  let handler,permission,selected,disposed=false,setup=false
  const agent={model:{select:s=>{selected=s},current:()=>selected},
    ctx:{on:(key,fn)=>{handler=fn;return ()=>{handler=null}}},
    followup:()=>{handler(agent.session,{type:'turn/start',data:{turn:13}})
      for(const [s,text] of [[agent.session,'**answer**'],[{id:'parent'},'unrelated']])
        handler(s,{type:'assistant/message',data:{message:{content:[{type:'text',text}]}}})
      handler(agent.session,{type:'turn/end',data:{turn:13,reason:{kind:'completed'}}})},
    whenIdle:async()=>{},cancel:()=>assert.fail()}
  const ctx={get:name=>({
    agents:{create:async options=>{
      agent.session={id:options.sessionId,header:options.meta}
      await options.setup({})
      return {agent,dispose:async()=>{disposed=true}}
    }},
    permissionPresets:{set:(s,p)=>{assert.notEqual(s.id,'parent');permission=p},current:()=>permission}
  })[name]}
  let checked=false
  const receipts=[]
  const result=await runNativeSide(ctx,{verifyExecutionRoot:async()=>{checked=true},onSideEvent:e=>receipts.push(e),parentId:'parent',target:{cwd:'/work'},selection:{provider:'deepseek-account',model:'fixture'},
    signal:new AbortController().signal,content:[]},{createUserMessage:x=>x,installModelSelection:()=>{setup=true}})
  assert.equal(receipts.find(r=>r.type==='accepted').nativeTurnId,'13')
  if (readFileSync(join(root,'history-'+role+'/src/deepseek.mjs'),'utf8').includes('verifyExecutionRoot')) assert.ok(checked)
  assert.equal(permission,'danger-full-access')
  assert.equal(agent.session.header.origin,'side')
  assert.equal(result.text,'**answer**')
  assert.ok(setup&&disposed&&!handler)
})
