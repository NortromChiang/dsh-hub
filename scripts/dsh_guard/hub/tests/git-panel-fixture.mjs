import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {setTimeout as wait} from 'node:timers/promises'
const src=join(process.env.DSH_GUARD_SOURCE,'history-mac/src')
// Exercise frozen 0.10.0–0.10.5 panels only for those historical releases.
// New versions must pass the absence checks even if the source is reintroduced.
export const legacyPanel=/^0\.10\.[0-5]$/.test(JSON.parse(readFileSync(join(src,'../package.json'))).version)
const code=legacyPanel?readFileSync(join(src,'git-panel.js'),'utf8'):null
const text=node=>typeof node==='string'?node:node?.children?.map(text).join('')??''
const visit=function*(node){
 if(!node||typeof node!=='object')return
 yield node
 for(const child of node.children)yield*visit(child)
}
export function renderApp(t,call,sessionId='task-a',submit=null){
 const storage=new Map(),root={},listeners=new Map(),requests=[],effects=[],values=[]
 let slot=0,sends=0
 const shell={state:{getSnapshot:()=>({phase:'plain'})}}
 const h=(tag,props,...children)=>({tag,props:props||{},children:children.flat(2)})
 const api=runInNewContext(code+';({GitPane,GitButton,openGit,registerGit})',{
   h,Fragment:'fragment',AbortController,console,
   request:(action,{op,sessionId:id,...payload},signal)=>{
     assert.equal(action,'hub-git');assert.equal(id,sessionId)
     requests.push({op,payload})
     return Promise.resolve(call(op,payload,signal))
   },
   shellFor:()=>({shell,state:shell.state.getSnapshot()}),
   submitWithId:submit|| (async(s,text,id,claim)=>{assert.equal(s,shell);assert.equal(text,'review ready');assert.equal(id,sessionId);assert.equal(claim,'review-demo');sends++}),
   useState:initial=>{const i=slot++;if(!(i in values))values[i]=initial
     return [values[i],v=>{values[i]=typeof v==='function'?v(values[i]):v}]},
   useRef:v=>values[slot++]??={current:v},
   useEffect:fn=>{const i=slot++;if(!values[i]){values[i]=true;effects.push(fn)}},
   localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
   window:{addEventListener:(kind,f)=>listeners.set(kind,f),removeEventListener:k=>listeners.delete(k)}
 })
 const ctx={get:()=>({list:{getSnapshot:()=>({byId:{[sessionId]:{}}})}})}
 function render(){
   slot=0
   const view=api.GitPane({sessionId,ctx})
   view.props.ref.current=root
   return [...visit(view)]
 }
 const nodes=()=>render()
 const clean=[]
 render()
 for (const effect of effects)clean.push(effect())
 t.after(()=>clean.forEach(f=>f?.()))
 async function settle(){
   for(let i=0;i<1000;i++){await wait(5);if(!nodes()[0].props['aria-busy'])return}
   assert.fail('panel did not settle')
 }
 const error=()=>text(nodes().find(v=>v.props.role==='alert'))
 function get(type,needle,n=0){
   const found=nodes().filter(v=>v.tag===type&&(typeof needle==='function'?needle(v):
     v.props['aria-label']===needle||text(v)===needle))[n]
   assert.ok(found,'missing '+String(needle)+' '+error()+' '+nodes().filter(v=>v.tag==='button').map(text).slice(0,24))
   assert.equal(Boolean(found.props.disabled),false,'disabled '+String(needle)+' '+error())
   return found
 }
 async function click(needle,n=0){
   const b=get('button',needle,n)
   b.props.onClick({shiftKey:false})
   await settle()
 }
 const change=(type,name,value)=>get(type,name).props.onChange({target:{value,checked:value}})
 return {click,change,nodes,get,error,settle,requests,storage,get sends(){return sends}}
}
