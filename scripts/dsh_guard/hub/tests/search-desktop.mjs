// Call only from an already authorized desktop-pipe harness. This module does
// not start an app, open a remote, switch a profile, or contact any model.
// No hit text, title, user input or path leaves the client. All queries below
// are fixed test words. Do not interpolate text from an actual task.
export const searchTerms=Object.freeze([
  '工作树','测试用例','目录结构','检索','权限','提交记录','变更','性能','审查','回退',
  'README.md','src/index.ts','package.json','git status','import ','version','workspace','mock','python','branch',
  'i1','x9','k0','v2','test/', 'macOS','node_modules','/btw','sessionId','main.js',
])
const p95=rows=>rows.length?rows.slice().sort((a,b)=>a-b)[Math.ceil(rows.length*.95)-1]:null

async function once(term,cold,timeout) {
  const dialog=document.querySelector('dialog.dt-find[open]')
  if(!dialog||dialog.dataset.finderScope!=='8'||dialog.dataset.finderReady!=='8')throw Error('Eight primary workspaces are required')
  const input=dialog.querySelector('form input[type=search]')
  const tick=()=>new Promise(resolve=>requestAnimationFrame(resolve))
  const set=(node,prototype,value,event)=>{
    Object.getOwnPropertyDescriptor(prototype,'value').set.call(node,value)
    node.dispatchEvent(new Event(event,{bubbles:true}))
  }
  const field=dialog.querySelector('[aria-label="搜索范围"]')
  const select=async value=>{set(field,HTMLSelectElement.prototype,value,'change');await tick()}
  await select('title')
  const begin=performance.now()
  set(input,HTMLInputElement.prototype,term,'input')
  await tick()
  const title=performance.now()-begin,titleHits=Number(dialog.dataset.finderHits)
  await select('text')
  const go=dialog.querySelector('form button[type=submit]')
  if(!go||go.disabled||dialog.dataset.finderState!=='idle')throw Error('Finder not idle')
  const start=performance.now()
  go.click()
  let first=null,progress=null
  for(;;) {
    await tick()
    const elapsed=Math.round(performance.now()-start)
    const {finderState:state,finderHits:hits,finderChecked:checked,finderKnown:known,finderPartial:partial}=dialog.dataset
    if(state!=='idle')progress??=elapsed
    if(Number(hits)>0)first??=elapsed
    if(state==='complete'||state==='partial'){
      return {cold,title:Math.round(title),titleHits,first,progress,elapsed,state,
        hits:Number(hits),checked:Number(checked),known:Number(known),partial:Number(partial)}
    }
    if(state==='stopped'||!dialog.open)throw Error('Finder interrupted')
    if(elapsed>timeout){
      const stop=dialog.querySelector('form button[type=button]')
      if(!stop)throw Error('No stop control')
      const at=performance.now()
      stop.click();await tick()
      return {cold,state:'timeout',progress,first,elapsed,stop:Math.round(performance.now()-at)}
    }
  }
}
export async function measureFinder(d,{trials=30,timeout=120000,onSample=()=>{}}={}){
  if(!Number.isInteger(trials)||trials<1||trials>30||!Number.isInteger(timeout)||timeout<1000||timeout>150000)
    throw Error('Invalid benchmark limits')
  const evalPage=d.evaluate
  const ready=await evalPage(`(()=>{
    if(document.querySelector('dialog[open]'))return false
    const button=Array.from(document.querySelectorAll('.dt-tools>button')).find(b=>b.textContent.trim()==='全局搜索')
    if(!button)return false
    button.click();return true
  })()`)
  if(!ready)throw Error('Close the active dialog or load the candidate desktop first')
  const samples=[]
  try{
    await d.until(()=>evalPage(`(()=>{
      const dlg=document.querySelector('dialog.dt-find[open]')
      return dlg?.dataset.finderState==='idle'&&dlg.dataset.finderScope==='8'&&dlg.dataset.finderReady==='8'&&
        !dlg.querySelector('[aria-label="工作区筛选"]')?.value&&!dlg.querySelector('[aria-label="订阅筛选"]')?.value
    })()`),'Eight default workspaces were not ready or an existing search was open',30000)
    for(const [i,word] of ['dsh-performance-initial-probe',...searchTerms.slice(0,trials)].entries()){
      const result=await evalPage('('+once.toString()+')('+JSON.stringify(word)+','+(i===0)+','+timeout+')')
      samples.push(result)
      await onSample(i,result)
      if(result.state==='timeout')break
    }
    const warm=samples.slice(1),full=warm.filter(r=>r.state==='complete')
    return {
      initial:samples[0],trials:warm.length,complete:full.length,partial:warm.length-full.length,
      titleP95:p95(warm.map(r=>r.title).filter(Number.isFinite)),
      titleHitP95:p95(warm.filter(r=>r.titleHits>0).map(r=>r.title)),
      bodyFirstP95:p95(warm.map(r=>r.first).filter(Number.isFinite)),
      bodyHitQueries:warm.filter(r=>r.first!=null).length,
      allEightP95:p95(full.map(r=>r.elapsed)),samples,
    }
  }finally{
    await evalPage(`(()=>{
      const dlg=document.querySelector('dialog.dt-find[open]')
      if(!dlg)return
      if(dlg.dataset.finderState==='running')dlg.querySelector('form button[type=button]')?.click()
      dlg.querySelector('header button')?.click()
    })()`)
  }
}
