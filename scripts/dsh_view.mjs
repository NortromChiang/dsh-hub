import { openDesktop } from './dsh_stage_guest.mjs'
import { setTimeout as pause } from 'node:timers/promises'
import { createInterface } from 'node:readline'
const scoped=process.argv.includes('--tree')
const check=process.argv.includes('--check')
const view=await openDesktop()
let input
// rc.5 only registers the Account settings section when the owning Host is
// signed in. Its portal can close during guest activation, so pick the exact
// native menu item on mount. Never type credentials, auto-login or sign out.
async function accountMenu(signedOut){
  const trigger=()=>document.querySelector('button[aria-label="账号菜单"],button[aria-label="Account menu"]')
  const panel=()=>document.querySelector('[data-shortcut-modal="settings"]')
  if(!signedOut && panel())return true
  const a=trigger()
  if(!a?.offsetWidth || a.dataset.signedOut!==String(signedOut))return false
  const previous=document.querySelector('dialog[data-remote-account]')
  if(previous){
    if(signedOut && previous.open)return true
    previous.close()
    previous.remove()
  }
  const focus=document.querySelector('dialog[open],[role=dialog][aria-modal=true]')
  if(focus){
    // rc.5 may show its one-page release notice at first login. Never
    // dismiss consent, approval, configuration or other user dialogs.
    const buttons=focus.querySelectorAll('button')
    const text=focus.textContent
    if(!text.includes('预览版说明')||!text.includes('DeepSeek Harness 目前的 0.2 版本仍处于预览阶段')||
      !text.includes('与社区一起丰富插件生态')||focus.querySelector('input,textarea,a,[data-approval-key]')||
      buttons.length!==1||buttons[0].textContent.trim()!=='继续'||buttons[0].disabled)return false
    buttons[0].click()
    for(let i=0;i<80&&focus.isConnected;i++)await new Promise(resolve=>setTimeout(resolve,50))
    if(focus.isConnected||document.querySelector('dialog[open],[role=dialog][aria-modal=true]'))return false
  }
  const choose=async labels=>{
    if(!a.isConnected||a.dataset.signedOut!==String(signedOut))return false
    if(a.ariaExpanded!=='true'&&document.querySelector('[role=menu]'))return false
    const button=await new Promise(resolve=>{
      let timer
      const done=b=>{clearTimeout(timer);watch.disconnect();resolve(b)}
      const find=()=>{
        if(a.getAttribute('aria-expanded')!=='true')return
        const items=[...document.querySelectorAll('button[role="menuitem"]')]
        const matches=items.filter(b=>!b.disabled&&[...b.querySelectorAll(':scope > span:not([aria-hidden="true"])')].some(
          e=>labels.includes(e.textContent.trim())))
        if(matches.length===1)done(matches[0])
      }
      const watch=new MutationObserver(find)
      timer=setTimeout(()=>done(null),2200)
      watch.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-expanded']})
      if(a.getAttribute('aria-expanded')!=='true')a.click()
      else find()
    })
    if(!button?.isConnected||a.ariaExpanded!=='true'||a.dataset.signedOut!==String(signedOut))return false
    button.click()
    return true
  }
  if(!signedOut){
    if(!await choose(['设置','Settings']))return false
    for(let i=0;i<80&&!panel();i++)await new Promise(resolve=>setTimeout(resolve,50))
    return !!panel()
  }
  const modal=document.createElement('dialog')
  modal.dataset.remoteAccount='signed-out'
  modal.setAttribute('aria-labelledby','dsh-remote-login-title')
  modal.style.cssText='color:CanvasText;background:Canvas;border:1px solid #8883;border-radius:18px;width:min(360px,86vw);padding:22px;margin:auto;box-shadow:0 16px 80px #0002;font:14px/1.6 system-ui'
  const title=document.createElement('strong')
  title.id='dsh-remote-login-title'
  title.style.fontSize='17px'
  title.textContent='此远端尚未登录 DeepSeek'
  const text=document.createElement('p')
  text.style.cssText='margin:10px 0 22px;opacity:.75'
  text.textContent='授权只用于当前远端。请在 DeepSeek 官方页面完成登录。'
  const line=document.createElement('div')
  line.style.cssText='display:flex;gap:8px;justify-content:flex-end'
  const cancel=document.createElement('button'),login=document.createElement('button')
  for(const b of [cancel,login]){
    b.type='button'
    b.style.cssText='font:inherit;border-radius:20px;padding:6px 16px;cursor:pointer;border:0'
  }
  cancel.textContent='取消'
  login.textContent='前往官方登录'
  login.style.background='#3569e7'
  login.style.color='white'
  cancel.onclick=()=>modal.close()
  modal.addEventListener('close',()=>modal.remove(),{once:true})
  login.onclick=async event=>{
    if(!event.isTrusted||login.disabled)return
    login.disabled=true
    modal.close()
    if(!await choose(['登录','Sign in'])){
      text.textContent='账号状态已改变，请关闭后重新打开项目菜单。'
      line.replaceChildren(cancel)
      modal.remove()
      document.body.append(modal)
      modal.showModal()
    }
  }
  line.append(cancel,login)
  modal.append(title,text,line)
  document.body.append(modal)
  modal.showModal()
  return modal.open && login.offsetWidth>0
}
async function showAccount(signedOut){
  const ok=await view.evaluate('('+accountMenu.toString()+')('+JSON.stringify(signedOut)+')')
  if(!ok)throw Error('远端账号入口不可用')
}
async function navigate(line) {
  const {channel,page}=JSON.parse(line)
  if(typeof channel!=='string'||!/^[a-f0-9-]{36}$/.test(channel)||!['account','workspace'].includes(page))throw Error('无效的打开请求。')
  try{
    let signedOut=false
    if(page==='account'){
      // A cold guest paints a signed-out placeholder even for signed-in users.
      // Return just the official Host state, never a URL or an identity.
      const status=await view.evaluate(`(async()=>{
        const method='account/getState'
        const r=await fetch('/api/'+method,{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method,payload:{args:{}}})})
        return r.ok?(await r.json()).result?.value?.status:null
      })()`)
      if(!['signed-out','credential-stored'].includes(status))throw Error('账号状态未确认')
      signedOut=status==='signed-out'
      await view.until(()=>view.evaluate(`(()=>{const b=document.querySelector('button[aria-label="账号菜单"],button[aria-label="Account menu"]')
        return !!b?.offsetWidth && b.dataset.signedOut===${JSON.stringify(String(signedOut))}})()`),'账号入口未就绪',7000)
    }
    if(page==='account'&&!signedOut)await showAccount(false)
    const hash='#dsh-tree/'+channel+'/'+encodeURIComponent(JSON.stringify({window:signedOut?'workspace':page}))
    await view.evaluate('void location.replace(location.pathname+'+JSON.stringify(hash)+')')
    const ack=await view.until(async()=>{
      const value=await view.evaluate('location.hash')
      return value==='#dsh-window/'+channel||value==='#dsh-failed/'+channel ? value : false
    },'工作区未确认',23500)
    if(ack!=='#dsh-window/'+channel)throw Error()
    if(signedOut)await showAccount(true)
    console.log('DSH_TREE_OPEN '+channel)
  }catch{
    console.log('DSH_TREE_FAILED '+channel)
  }
}
try {
  const {projects}=view
  if (!Array.isArray(projects) || !projects.length ||
      projects.some(p=>typeof p?.projectId!=='string'||!p.projectId.trim()) ||
      new Set(projects.map(p=>p.projectId)).size!==projects.length) throw new Error('远端工作区登记无效或重复')
  if (process.env.DSH_PROJECT_MENU==='1') {
    console.log('DSH_PROJECT_READY '+process.env.DSH_STAGE)
  }
  if(!scoped)console.log('已打开签名 Mac App 内的远端工作台。请在右侧远端页面点击「选择工作区」。退出该窗口会断开本地入口。')
  if(scoped){
    input=createInterface({input:process.stdin,terminal:false})
    const handle=async()=>{
      for await(const line of input){
        await navigate(line)
        if(check)return
      }
    }
    if(check)await handle()
    else void handle().catch(()=>input.close())
  }
  if (check&&!scoped) console.log('Registered workspaces',projects.length)
  let missedUpdates=0
  while (!check && missedUpdates<2) {
    await pause(3000)
    try {
      await view.refreshDisplay()
      missedUpdates=0
    } catch { missedUpdates++ }
  }
} finally {
  input?.close()
  await view.close().catch(()=>{})
}

