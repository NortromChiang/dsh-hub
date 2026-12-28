import { createElement as h, useEffect, useRef, useState } from 'react'
import type { CodingNsTranslator } from './locale.js'
import type { CSSProperties, ReactElement } from 'react'
import { useDismissOnOutsidePointer } from './popup-dismiss.js'
import { dshPopupSurfaceStyle, dshThemeColor as color } from './theme.js'
import { uiFontSize } from './font-scale.js'
import { providerIconUrl } from './provider-icons.js'

export type Owner = 'codex' | 'antigravity' | 'deepseek'
export interface HandoffState {
  owner: Owner
  model: string
  effortId?: string
  epoch: number
  running: boolean
  pending: boolean
  pendingReason?: string
  transition?: { requestId: string; target: Owner; model: string; canStop?: boolean; reason?: string; status: 'waiting'|'checking'|'blocked' }
  targets?: Array<{ adapterId: Owner; canTakeOver: boolean; model: string; signInRequired?: boolean
    models?: Array<{ id: string; label: string; efforts?: string[] }> }>
}
const names = { codex: 'Codex', antigravity: 'Antigravity', deepseek: 'DeepSeek' }
export const slotId = (id: Owner): string => id === 'deepseek' ? 'dsh' : id
const field: CSSProperties = { borderRadius: 8, border: '1px solid color-mix(in srgb,currentColor 15%,transparent)', background: 'transparent', color: 'inherit', padding: '7px 9px', minWidth: 0, width: '100%', boxSizing: 'border-box', font: 'inherit' }
const action: CSSProperties = { border: 0, color: 'inherit', background: 'transparent', padding: '6px 8px', font: 'inherit', borderRadius: 8, cursor: 'pointer' }
const primary: CSSProperties = { ...action, background: color.accent, color: color.primaryForeground, paddingInline: 12 }
const muted: CSSProperties = { color: color.labelSecondary, fontSize: uiFontSize(12), lineHeight: 1.5 }
const menu: CSSProperties = { ...dshPopupSurfaceStyle, display:'grid', gridTemplateColumns:'minmax(0,1fr)', overflowWrap:'anywhere', gap:11, position:'absolute', zIndex:1101,
  bottom:'calc(100% + 9px)', right:0, width:'min(308px,calc(100vw - 40px))', padding:14, fontSize:uiFontSize(13), lineHeight:1.45, borderRadius:15,
  maxHeight:'min(410px,60vh)', overflowY:'auto', boxSizing:'border-box' }
const row: CSSProperties = { display:'flex', flexWrap:'wrap', alignItems:'center', justifyContent:'space-between', gap:6 }

async function post(sessionId:string, action:string, data:Record<string,unknown>): Promise<HandoffState> {
  const r = await fetch('/api/dsh-history-catalog', { method:'POST', credentials:'same-origin', cache:'no-store',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify({sessionId,action,...data}), signal:AbortSignal.timeout(24000) })
  if(!r.ok) throw Error('route unavailable')
  const state:HandoffState = await r.json()
  if(!Object.hasOwn(names,state.owner)||!Number.isSafeInteger(state.epoch)||!state.model) throw Error('unknown owner')
  return state
}

// Also protect the visible input while the Host independently owns admission.
// Leave the native stop action, approvals, IME, editing and /btw available.
export function canDraftPass(text:string):boolean {
  return /^\/btw(?:\s|$)/iu.test(text.trim())
}
function lockSending(root: HTMLElement): () => void {
  const card = root.closest<HTMLElement>('[data-composer-card]') ?? root.closest<HTMLElement>('[data-conversation-session]')
  if(!card)return ()=>{}
  const block = (event:Event):void => {
    const target = event.target as HTMLElement|null
    if(!target || root.contains(target)||target.closest('[data-dsh-btw],[data-approval-key]'))return
    const editor=card.querySelector<HTMLElement>('[contenteditable=true]')
    if(!editor||canDraftPass(editor.innerText))return
    if(event instanceof KeyboardEvent){
      if(event.key!=='Enter'||event.shiftKey||event.isComposing||event.keyCode===229||!editor.contains(target))return
    }else{
      const b=target.closest('button[aria-busy]')
      if(!b||b.querySelector('svg rect'))return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  card.addEventListener('keydown',block,true)
  card.addEventListener('click',block,true)
  return ()=>{card.removeEventListener('keydown',block,true);card.removeEventListener('click',block,true)}
}

interface Props {
  t:CodingNsTranslator
  id:string
  label:string
  adapter:string
  running:boolean
  changed:(state:HandoffState)=>void
}
export function HandoffSlot({t,id,label,adapter,running,changed}:Props):ReactElement {
  const ref=useRef<HTMLDivElement|null>(null)
  const seq=useRef(0)
  const writing=useRef(false)
  const onState=useRef(changed); onState.current=changed
  const last=useRef<HandoffState|null>(null)
  const [state,setState]=useState<HandoffState>()
  const [open,setOpen]=useState(false)
  const [waiting,setWaiting]=useState(false)
  const [notice,setNotice]=useState('')
  const [target,setTarget]=useState<Owner>()
  const [model,setModel]=useState('')
  const [effort,setEffort]=useState('')
  const [busy,setBusy]=useState(false)
  const transition=state?.transition
  const locked=Boolean(transition||state?.pending||waiting||busy)
  const selected=state?.targets?.find(t=>t.adapterId===target)
  const current=selected?.models?.find(m=>m.id===model)
  const showNotice=notice?t(notice):(!state?t('handoff.offline'):'')
  useDismissOnOutsidePointer(ref,open,()=>setOpen(false))
  useEffect(()=>{
    if(locked&&ref.current)return lockSending(ref.current)
    return undefined
  },[locked])
  function apply(value:HandoffState):void{
    const previous=last.current
    if(previous && value.epoch<previous.epoch)return
    last.current=value
    setWaiting(false)
    setState(old=>value.targets||!old?.targets||old.epoch!==value.epoch ? value : {...value,targets:old.targets})
    if(previous && previous.epoch!==value.epoch){
      setOpen(false);setTarget(undefined);setModel('');setEffort('')
    }
    if(!previous||value.epoch!==previous.epoch||value.model!==previous.model||value.owner!==previous.owner)onState.current(value)
    setNotice('')
  }
  async function read(models=false):Promise<void>{
    if(writing.current)return
    const n=++seq.current
    try{
      const result=await post(id,'cross-state',{models})
      if(n===seq.current)apply(result)
    }catch{
      if(seq.current===n)setNotice('handoff.connection')
    }
  }
  useEffect(()=>{
    let disposed=false
    let timer:ReturnType<typeof setTimeout>
    async function tick():Promise<void>{
      await read(open&&!last.current?.targets)
      if(!disposed)timer=setTimeout(()=>void tick(),locked?1400:open?5000:15000)
    }
    const refresh=():void=>{void read(false)}
    window.addEventListener('focus',refresh)
    void tick()
    return ()=>{disposed=true;clearTimeout(timer);seq.current++;window.removeEventListener('focus',refresh)}
  },[id,open,locked,running])
  const choose=(key:Owner):void=>{
    const item=state?.targets?.find(t=>t.adapterId===key)
    setTarget(key)
    setModel(item?.models?.find(m=>m.id===item.model)?.id??item?.models?.[0]?.id??'')
    setEffort('')
  }
  async function change(cancel=false,stop=false):Promise<void>{
    if(!state||writing.current||(!cancel&&(!current||!target||state.owner===target||locked))||(cancel&&!transition))return
    writing.current=true;seq.current++;setBusy(true)
    try{
      const next=await post(id,stop?'cross-stop':cancel?'cross-cancel':'cross-schedule',cancel?
        {requestId:transition!.requestId,epoch:state.epoch}:
        {requestId:crypto.randomUUID(),epoch:state.epoch,target,model,effortId:effort||undefined})
      if(!ref.current)return
      apply(next)
      if(!next.transition)setOpen(false)
    }catch{
      setWaiting(true)
      setNotice('handoff.uncertain')
    }finally{writing.current=false;setBusy(false)}
  }
  const name=state?names[state.owner]:label
  const icon=providerIconUrl(state?slotId(state.owner):adapter)
  const mode=transition?transition.status==='blocked'?t('handoff.blocked'):transition.status==='checking'?t('handoff.checking'):t('handoff.after'):state?.pending||waiting?t('handoff.pending'):name
  return h('div',{ref,style:{position:'relative',minWidth:0},'data-codingns-agent':state?slotId(state.owner):adapter,
    'data-handoff-state':transition?.status??(state?.pending||waiting?'pending':'idle'),'data-handoff-epoch':state?.epoch},
    h('button',{type:'button',className:'codingns4dsh-agent-trigger','data-handoff-open':'','aria-label':t('handoff.current', { name }),'aria-expanded':open,
      onClick:()=>{if(!open){setTarget(undefined);setModel('');setEffort('')}setOpen(!open)},
      title:transition?name+' → '+names[transition.target]:t('handoff.trigger', { name }),style:{...action,...row,flexWrap:'nowrap',whiteSpace:'nowrap',minHeight:30,paddingBlock:0,fontSize:uiFontSize(14),lineHeight:20/14,color:locked?color.accent:color.labelPrimary}},
      icon&&h('img',{src:icon,alt:'',style:{width:19,height:19,objectFit:'contain'}}),
      h('span',{className:locked?'':'codingns4dsh-agent-label'},mode),h('span',{style:muted,'aria-hidden':true},'⌄')),
    open&&h('div',{role:'dialog','aria-label':t('handoff.switch'),style:menu},
      h('div',{style:row},h('strong',null,transition?t('handoff.handoff'):t('handoff.switch')),
        h('button',{type:'button',style:action,'aria-label':t('handoff.close'),onClick:()=>setOpen(false)},'×')),
      h('div',{style:muted},name,state?' · '+state.model:''),
      transition?h('div',null,
        h('strong',null,'→ ',names[transition.target]),h('div',{style:muted},transition.model),
        h('p',{role:'status',style:muted},transition.reason || (transition.status==='blocked'?t('handoff.unknown'):
          state?.running?t('handoff.running'):t('handoff.waiting'))),
        h('div',{style:row},
          h('button',{type:'button','data-handoff-cancel':'',onClick:()=>void change(true),disabled:busy,style:action},t('handoff.cancel')),
          transition.canStop&&h('button',{type:'button','data-handoff-stop':'',onClick:()=>void change(true,true),disabled:busy,style:primary},t('handoff.stop')))):
      state?.pending?h('div',{style:muted,role:'status'},state.pendingReason||t('handoff.receipt')):
      state?.targets&&h('div',{style:{display:'grid',gridTemplateColumns:'minmax(0,1fr)',gap:10}},
        h('div',{style:row},...state.targets.map(candidate=>{
          const active=candidate.adapterId===state.owner
          const disabled=active||!candidate.canTakeOver||!candidate.models?.length||busy
          return h('button',{key:candidate.adapterId,type:'button','data-handoff-target':candidate.adapterId,disabled,'aria-pressed':target===candidate.adapterId,
            style:{...action,padding:'7px 6px',border:'1px solid transparent',borderColor:target===candidate.adapterId?color.accent:'transparent',
              color:target===candidate.adapterId?color.accent:disabled?color.labelTertiary:'inherit',cursor:disabled?'default':'pointer'},
            onClick:()=>choose(candidate.adapterId),title:active?t('handoff.active'):candidate.signInRequired?t('handoff.signIn'):disabled?t('handoff.unavailable'):names[candidate.adapterId]},names[candidate.adapterId])
        })),
        state.targets.some(t=>t.signInRequired)&&h('div',{style:muted},t('handoff.login')),
        selected&&h('select',{style:field,'aria-label':t('handoff.model'),'data-handoff-model':'',value:model,onChange:(e:{currentTarget:HTMLSelectElement})=>{setModel(e.currentTarget.value);setEffort('')}},
          ...selected.models?.map(m=>h('option',{key:m.id,value:m.id},m.label))??[]),
        current?.efforts?.length?h('select',{style:field,'aria-label':t('handoff.effort'),value:effort,onChange:(e:{currentTarget:HTMLSelectElement})=>setEffort(e.currentTarget.value)},
          h('option',{value:''},t('handoff.defaultEffort')),...current.efforts.map(v=>h('option',{key:v,value:v},v))):null,
        h('div',{style:muted},t('handoff.scope')),
        h('div',{style:row},h('button',{type:'button',style:action,onClick:()=>void read(true)},t('handoff.refresh')),
          h('button',{type:'button','data-handoff-submit':'',style:{...primary,opacity:!current||locked?0.5:1},disabled:!current||locked,
            onClick:()=>void change()},state.running?t('handoff.after'):t('handoff.confirm')))),
      showNotice&&h('div',{role:'status',style:muted},showNotice,h('button',{type:'button',style:action,onClick:()=>void read(true)},t('handoff.retry'))),
      state&&!state.targets&&!transition&&!state.pending&&!showNotice&&h('div',{style:muted},t('handoff.loading'))))
}
