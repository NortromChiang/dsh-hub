'use strict'
const $=id=>document.getElementById(id)
const el=(kind,text,cls)=>{const e=document.createElement(kind);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e}
const nf=new Intl.NumberFormat('zh-CN')
const count=o=>o.known==null?'未知':((o.missing??0)>0?'≥':'')+nf.format(o.known)
const date=v=>v?new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'未知'
const vendor={openai:'OpenAI',google:'Google',deepseek:'DeepSeek',codex:'Codex',antigravity:'AGY',agy:'AGY'}
const route=x=>{
 const sample=state?.examples?.find(v=>v.vendor===x.vendor)
 const key=state?.vendors.find(v=>v.vendor===x.vendor&&v.billing==='key')
 const mock=sample&&sample.units===key?.units
 return (vendor[x.vendor]||x.vendor)+({subscription:' 订阅',key:mock?' · 模拟 Key':' · API Key',account:' 登录'}[x.billing]||'')
}
let state
const btn=(text,fn)=>{const b=el('button',text);b.type='button';b.onclick=fn;return b}
const makeTable=(parent,titles,rows)=>{
 const table=el('table'),head=el('tr')
 for(const s of titles)head.append(el('th',s))
 table.append(head)
 for(const fields of rows){
   const tr=el('tr')
   for(const s of fields)tr.append(el('td',s))
   table.append(tr)
 }
 parent.append(table)
}
function drawReport(d){
 state=d
 const box=$('totals'),hosts=$('hosts')
 hosts.replaceChildren()
 {
   $('refresh').hidden=true
   $('usage').textContent='查看全部环境'
   document.querySelector('#sidebar .hint').textContent='只读快照。点工作区筛选每日用量与任务。双击 open_dsh_usage.command 可同步最新数据。'
 }
 for(const h of d.hosts){
  const b=btn(h.name,()=>{
    filter.value=h.name;daily();usage.scrollIntoView({block:'start'})
  })
  b.append(el('i'));hosts.append(b)
 }
 const top=el('div',null,'row')
 top.append(el('h1','用量与额度'))
 const total=el('div',null,'sheet')
 total.append(el('small','验收账本 · 全部环境已覆盖 token'),el('div',count(d.totals),'big'),el('small',d.hosts.length+' 个环境 · '+d.totals.units+' 个计量单元 · '+d.totals.missing+' 条数值不全'))
 const mock=(d.examples||[]).reduce((n,e)=>n+e.known,0)
 box.replaceChildren(top,el('p','北京时间 '+date(d.asOf)+' 同步。包含历史试验，未覆盖原客户端全量用量。','hint'),total)
 if(mock)total.append(el('small','其中模拟 Key '+nf.format(mock)+' · 扣除模拟后 '+count({...d.totals,known:d.totals.known-mock})))
 const grid=el('div',null,'grid')
 for(const v of d.vendors){const cell=el('div',null,'sheet');cell.append(el('small',route(v)),el('strong',count(v)));grid.append(cell)}
 box.append(grid,el('h2','订阅剩余额度'),el('p','采集时间 '+date(d.hosts.map(x=>x.quotaAt).sort()[0])+' 起 · 同账号同窗口只列一次','hint'))
 if(d.hosts.some(x=>x.unavailable.length))box.append(el('p','部分主机额度未返回。','hint'))
 const windows=el('div',null,'grid'),groups=new Map()
 for(const row of [...d.quotas].sort((a,b)=>a.account-b.account||String(b.groupId).localeCompare(String(a.groupId)))){
   const label=row.groupId==='codex'?'Codex':row.groupId||vendor[row.vendor]
   const k=JSON.stringify([row.account,row.vendor,label])
   if(!groups.has(k)){
     const panel=el('div',null,'sheet')
     panel.append(el('b',label),el('small','账户 '+row.account))
     groups.set(k,panel);windows.append(panel)
   }
   const cell=groups.get(k),bar=el('progress')
   const period={weekly:'每周','5h':'5 小时'}[row.windowId]||row.windowId
   bar.setAttribute('aria-label',label+' '+period+'剩余额度')
   bar.max=100;if(row.remainingPercent!=null)bar.value=row.remainingPercent
   const head=el('div',null,'row')
   head.append(el('small',period),el('strong',row.remainingPercent==null?'未知':row.remainingPercent.toFixed(1)+'%'))
   cell.append(head,bar,el('small','重置 '+date(row.resetsAt)+' · '+row.hosts.length+' 个来源'))
 }
 box.append(windows)
 const usage=el('div',null,'sheet')
 const filter=el('select');filter.setAttribute('aria-label','按主机查看日期与厂商')
 filter.append(new Option('全部环境',''))
 for(const h of d.hosts)filter.append(new Option(h.name,h.name))
 const table=el('div')
 const daily=()=>{
   const name=filter.value
   table.replaceChildren()
   makeTable(table,['日期','渠道','Token'],(name?d.matrix.filter(v=>v.host===name):d.daily).slice().sort((a,b)=>b.date.localeCompare(a.date)).map(v=>[v.date,route(v),count(v)]))
   let shown=0
   for(const e of tasks.querySelectorAll('details')){
     e.hidden=!!name&&e.dataset.host!==name||!e.dataset.search.includes(search.value.trim().toLowerCase())
     if(!e.hidden)shown++
   }
   tasks.querySelector('summary').textContent='任务明细 · '+(name||'全部环境')+' · '+shown+' 条'
   for(const b of hosts.children)b.classList.toggle('selected',b.textContent===name)
 }
 filter.onchange=daily
 usage.append(filter,table)
 box.append(el('h2','每日用量'),usage)
 const env=el('div',null,'sheet')
 makeTable(env,['工作区','计量单元','已知 token'],d.hosts.map(h=>[h.name,h.units,count({known:h.known,missing:h.profiles.reduce((s,p)=>s+p.missing,0)})]))
 box.append(el('h2','执行环境'),env)
 const tasks=el('details')
 const search=el('input')
 search.type='search';search.placeholder='搜索任务、日期、厂商或模型';search.setAttribute('aria-label',search.placeholder)
 search.oninput=daily
 tasks.append(el('summary','任务明细 · '+d.tasks.length+' 条'),el('p','标题旁是任务自身用量。含子任务的合计已包括侧聊，日报只计算一次。','hint'),search)
 const byKey=new Map(d.tasks.map(t=>[t.key,t.label]))
 for(const t of d.tasks){
   const one=el('details')
   one.dataset.host=t.host
   one.dataset.search=[t.host,t.label,byKey.get(t.parent),...(t.daily||[]).map(b=>b.date+' '+route(b)),...t.segments.map(s=>s.model)].join(' ').toLowerCase()
   one.append(el('summary',t.host+' / '+t.label+' · '+count(t.own)),el('small','自身 '+count(t.own)+' · 含子任务 '+count(t.inclusive)))
   if(t.parent)one.append(el('small','归属主任务 · '+byKey.get(t.parent)))
   if(t.daily?.length)makeTable(one,['日期','自身渠道','Token'],t.daily.map(b=>[b.date,route(b),count(b)]))
   if(t.segments.length)makeTable(one,['阶段','厂商与模型','Token'],t.segments.map(s=>[(s.epoch+1)+' · '+(s.role==='side'?'侧聊':s.role==='main'?'主线':'子任务'),[vendor[s.vendor],s.model].filter(Boolean).join(' / '),count(s)]))
   tasks.append(one)
 }
 box.append(tasks)
 const origins=el('details')
 origins.append(el('summary','数据来源与覆盖范围'),el('p','已挂接的原客户端样本与 DSH 事件统一去重。未同步的客户端直跑、未接入的会话与账单费用均不在表内。','hint'))
 makeTable(origins,['来源','渠道','Token'],d.origins.map(o=>[o.origin==='native-app'?'原客户端样本':o.origin.toUpperCase(),route(o),count(o)]))
 box.append(origins)
 daily()
 $('state').textContent='只读快照'
}
$('usage').onclick=()=>drawReport(state)
drawReport(window.DSH_USAGE_SNAPSHOT)
