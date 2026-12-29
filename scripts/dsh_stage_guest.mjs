import {connectDesktopGuest} from './dsh_desktop/browser-tab.mjs'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
export const stage=Number(process.env.DSH_STAGE)
// desktop.mjs checks the selected stage against the actual registration before creating a window.
assert.ok(Number.isInteger(stage)&&stage>=1)
assert.equal(process.argv[2],'view')
const historyApi='/api/dsh-history-catalog'
const port=Number(process.env.DSH_VIEW_PORT)
assert.ok(Number.isInteger(port)&&port>=1024&&port<=65535)
const origin='http://127.0.0.1:'+port
export const remote=(script)=>execFileSync('python3',['-B',join(import.meta.dirname,'dsh_remote.py'),String(stage),'shell'],{input:'cd "$base"\n'+script+'\n',encoding:'utf8',timeout:20000}).trim()
export function eventNodes(value, events = []) {
  if (Array.isArray(value)) {
    for (const event of value) eventNodes(event, events)
  } else if (value && typeof value === 'object') {
    if (Number.isSafeInteger(value.seq) && typeof value.type === 'string' && Object.hasOwn(value, 'data')) events.push(value)
    else for (const item of Object.values(value)) eventNodes(item, events)
  }
  return events
}


export async function openDesktop(){
 const d=await connectDesktopGuest(origin+'/')
 const {evalGuest:evaluate,until,close}=d
 let projects
 try{
   const url=remote(`python3 - <<'PY'
import re
from pathlib import Path
print(re.findall(r'^dsh web: (http://127[.]0[.]0[.]1:${port}/[?]\\S+)',Path('runtime/web-startup.private.log').read_text(),re.M)[-1])
PY`)
   const dest=new URL(url)
   assert.ok(dest.origin===origin && dest.pathname==='/')
   await d.cdp('Page.navigate',{url},d.guestId)
   projects = await until(async () => {
     try {
       const { status, value } = await browserPost(historyApi, { action: 'projects' }, { waitForInit: true })
       return status === 200 && Array.isArray(value?.projects) && value.projects.length ? value.projects : false
     } catch { return false }
   }, 'Remote project catalog not ready', 40000)
   await refreshDisplay()
 }catch{await close();throw Error('Remote trial desktop not ready')}
  function refreshDisplay() {
    // Reapply after the browser reload button replaces the guest document.
    return evaluate(`(() => {
      if (window !== window.top || location.origin !== ${JSON.stringify(origin)} || location.pathname !== '/' || location.search !== '') return;
      const id = 'dsh-hide-legacy-history';
      if (!document.head || document.getElementById(id)) return;
      const style = document.createElement('style');
      style.id = id;
      style.textContent = 'button[aria-label="历史会话"][title="历史会话"] { display: none !important; }';
      document.head.append(style);
    })()`)
  }

  function browserPost(path, payload, { waitForInit = false } = {}) {
    return evaluate(`(async () => {
      if (${waitForInit} && (location.origin !== ${JSON.stringify(origin)} || location.pathname !== '/' || location.search !== '')) return {};
      const response = await fetch(${JSON.stringify(path)}, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(payload))},
        ${waitForInit ? 'signal: AbortSignal.timeout(5000),' : ''}
      });
      return { status: response.status, value: response.ok ? await response.json() : null };
    })()`)
  }

  async function rpc(method, args = {}) {
    assert.match(method, /^[a-z-][a-zA-Z-]*\/[a-z-][a-zA-Z-]*$/)
    const response = await browserPost('/api/' + method, {
      type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args },
    })
    if (response.status !== 200) throw new Error(`Desktop API failed (${method}, HTTP ${response.status})`)
    const result = response.value?.result
    if (!result?.ok) {
      const code = typeof result?.error?.code === 'string' && /^[a-z0-9_./-]+$/i.test(result.error.code) ? result.error.code : 'unknown'
      throw new Error(`Desktop API refused (${method}, ${code})`)
    }
    return result.value
  }

  const history = (action, payload = {}) => browserPost(historyApi, { action, ...payload })
  const sessionEvents = async (sessionId, maxMessages = 150) => eventNodes(await rpc('session/events', {
    request: { address: { kind: 'session', sessionId }, maxMessages },
  }))

  async function clickButton(label, scope = 'body') {
    const found = await evaluate(`(() => {
      const element = Array.from(document.querySelector(${JSON.stringify(scope)})?.querySelectorAll('button') ?? [])
        .find(node => !node.disabled && (node.textContent.trim() === ${JSON.stringify(label)} || node.getAttribute('aria-label') === ${JSON.stringify(label)}));
      element?.click();
      return Boolean(element);
    })()`)
    assert.ok(found, `Desktop control unavailable (${label})`)
  }

 return {evaluate,until,close,browserPost,rpc,history,sessionEvents,clickButton,projects,refreshDisplay}
}

