    const {useEffect,useLayoutEffect,useSyncExternalStore}=require('react')
    // ThemePresenter writes to body. Resolve aliases here, including when a paired
    // document gets a desktop size via insertCSS instead of an inline mutation.
    const hubTypeScale=[9,10,10.5,11,12,13,14,15,16,17,18,19,20,21,22]
    const hubTypeCss='body{'+hubTypeScale.map(px=>
      '--hub-ui-'+String(px).replace('.','-')+':calc(var(--dsh-content-font-size,14px) / 14 * '+px+')'
    ).join(';')+'}'
    // Target Host UI only. CSS Modules have different generated prefixes on Mac
    // and Web, but the local class names and semantic ancestors are the same.
    // Never change the global Markdown, code, editor or terminal font variables.
    function nativeTypography(){
      const local=name=>':is([class$="_'+name+'"],[class*="_'+name+' "])'
      const font=(px,leading=1.5)=>'font-size:var(--hub-ui-'+px+');line-height:'+leading
      const rules=[]
      function group(scope,px,names,extra=''){
        const selector=names.split(' ').map(name=>scope+' '+local(name)).join(',')
        rules.push(selector+'{'+font(px)+';'+extra+'}')
      }
      const settings='[data-shortcut-modal="settings"]'
      const tasks='[data-testid="task-manager-page"]'
      const menu='[data-menu-material]'
      const sidebar=local('root')+':has(> div [data-sidebar-toggle])'
      group(settings,14,'title value unit name linkButton signedOutTitle')
      group(settings,14,'navCell','min-height:40px;height:auto')
      group(settings,16,'navTitle')
      group(settings,13,'groupTitle label accountInfo')
      group(settings,12,'desc description hint help error invalid signedOutDescription')
      group(sidebar,14,'newSession panelRow')
      group(sidebar,12,'panelTrailing key')
      // The standalone Web workspace tree and the empty-session hero live
      // outside both the custom project tree and the composer card.
      group(sidebar,14,'sectionLabel')
      group(sidebar,14,'sessionRow projectRow','height:auto;min-height:32px')
      group(sidebar+' [role=treeitem]',14,'title')
      group(sidebar+' [role=treeitem]',10,'timestamp')
      const hero=local('composerHero')
      group(hero,13,'workspace seat','height:auto;min-height:28px')
      group(hero,12,'previewBadge')
      const option='[role=option][id^="dsh-slash-option-"]'
      rules.push(option+'{'+font(13)+';height:auto;min-height:34px}')
      group(option,12,'itemAlias itemDescription')
      group('[data-composer-card]',13,'trigger chip select','min-height:28px;height:auto')
      group('[data-composer-card]',12,'notice retry')
      group('[data-model-menu]',13,'cell modelName')
      group('[data-model-menu]',12,'status empty')
      group(menu,11,'label heading shortcutKeys')
      group(menu,13,'searchStatus')
      group('[data-plan-card]',13,'cardTitle')
      group('[data-plan-card]',12,'cardOpen')
      group('[data-plan-preview]',14,'message')
      group(tasks,20,'readonlyName')
      group(tasks,14,'editorField empty ruleLabel ruleValue delivery deliveryTime')
      group(tasks,13,'headerAction rowSummary metadata nextRun detailTab savedPrompt confirmPrompt recommendationsHeading recommendationDescription recommendationWhen')
      group(tasks,12,'notice retentionEnd saveNotice saveFailure detailNotice')
      group('[data-activity-row]',13,'text')
      group('[data-activity-row]',12,'time')
      group('[data-session-panel-details]',12,'line status facts')
      return rules.join('\n')+`
        ${settings} h2${local('title')}{${font(18)}}
        ${settings} ${local('navLabel')}{white-space:normal;overflow-wrap:anywhere}
        ${settings} ${local('stepper')}{min-height:36px;height:auto}
        ${settings} :is(input,select,textarea):not([type=checkbox],[type=radio],[type=range]){${font(14)}}
        ${settings} button${local('button')},${tasks} button${local('button')}{${font(14)};height:auto;min-height:2em}
        ${settings} button${local('sm')},${tasks} button${local('sm')}{${font(12)}}
        ${sidebar} ${local('newSession')}{height:auto;min-height:38px}
        [data-slot="sidebar.settings"] ${local('trigger')}{${font(14)}}
        [data-conversation-tabs] ${local('tab')}{${font(13)}}
        [data-window-drag] ${local('crumb')}{${font(14)}}
        [data-session-panel-row]{${font(13)}}
        [data-session-panel-row] [data-row-part="detail"]{${font(12)}}
        [data-files-row],[data-files-search-status],[data-files-search-hint]{${font(12)}}
        [data-files-search-settings] ${local('settingsDescription')}{${font(12)}}
        ${menu}:is([role=menu],[data-menu-popup]){--dsh-menu-row-height:max(34px,calc(var(--hub-ui-13) * 1.5 + 12px))}
        ${menu} [role=menuitem],${menu} [role=menuitemradio]{${font(13)}}
        ${menu}${local('compactList')} [role=menuitem],[data-menu-group-heading]{${font(11)}}
        ${menu} input[role=searchbox],[data-model-menu] input{${font(12)}}
        ${tasks}{${font(14,1.6)}}
        ${tasks} h1{${font(20,1.4)}}
        ${tasks} :is(input,select,textarea){${font(14)}}
        ${tasks} :is(${local('headerAction')},${local('detailTab')}){height:auto;min-height:32px}
        [role=tooltip]${local('bubble')}{${font(13)}}
        [role=dialog][data-shortcut-modal] h2${local('title')}:not(${settings} h2){${font(16)}}
      `
    }
    function installTypography(ctx){
      const name='settings.general.item'
      ctx.slots.inject(name,()=>ctx.slots.register({name,id:'hub-typography',order:12,inject:()=>({})},
        ()=>h('div',{style:{fontSize:'var(--hub-ui-12,12px)',lineHeight:1.5,paddingBlock:8,opacity:.75}},
          'DSH Hub 的项目列表、菜单和面板跟随会话字号。代码和终端可单独调整。')))
      ctx.effect(()=>{
        const sheet=document.createElement('style')
        sheet.dataset.hubTypography=''
        sheet.textContent=hubTypeCss+nativeTypography()
        document.head.append(sheet)
        return ()=>sheet.remove()
      },'desktop and guest typography')
    }
    const nativePanel='local-project-tree'
    const guestApi='/api/dsh-project-guest'
    const endpoint='/api/dsh-history-catalog'
    const local=p=>p.host==='local'
    function focusTaskEvent(sessionId,eventId){
      if(!/^[0-9a-f]{64}$/.test(eventId))return
      window.dispatchEvent(new CustomEvent('dsh-focus-task',{detail:{sessionId,eventId}}))
    }
    const scope=p=>p.registryHostId?['@host-v2',p.registryHostId,p.workspaceId,p.projectId]:
      [p.host,p.profile,p.workspaceId,p.projectId]
    const projectKey=p=>JSON.stringify(scope(p))
    const lineKey=(p,s)=>JSON.stringify([...scope(p),s.sessionId?'session':'entry',s.sessionId||s.entryKey])
    const realSessionId=id=>typeof id==='string'&&/^session-[a-f0-9]{8}-[a-f0-9]{4}-[45][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)
    const route=p=>({host:p.host,profile:p.profile,projectId:p.projectId,generation:p.generation,workspaceId:p.workspaceId})
    function webAddress(href){
      if(typeof href!=='string'||href.length>8192||!/^(https?):\/\/[^\s\\]+$/iu.test(href)||/[\x00-\x1f\x7f]/u.test(href))return
      try{
        const u=new URL(href)
        if(!u.username&&!u.password&&u.hostname)return u.href
      }catch{}
    }
    function listenLinks(sendLink){
      const clicked=event=>{
        if(!event.isTrusted||event.button!==0||event.defaultPrevented||event.altKey||event.shiftKey||event.metaKey||event.ctrlKey)return
        const link=event.composedPath().find(x=>x?.matches?.('a[href]:not([download])'))
        if(!link?.closest('[data-chat-flow],[data-conversation-session],[data-plan-review],.hub-plan,[data-dsh-btw],[data-sidebar-right]'))return
        const href=webAddress(link.getAttribute('href'))
        if(href&&sendLink(href)!==false){event.preventDefault();event.stopImmediatePropagation()}
      }
      document.addEventListener('click',clicked,true)
      return ()=>document.removeEventListener('click',clicked,true)
    }
    const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
    function observable(initial){
      let value=initial
      const watchers=new Set()
      const get=()=>value
      const subscribe=f=>{watchers.add(f);return ()=>watchers.delete(f)}
      return {get,subscribe,use:()=>useSyncExternalStore(subscribe,get),set(next){
        value=next;for(const watcher of watchers)watcher()
      }}
    }
    async function post(path,body,signal){
      const response=await fetch(path,{method:'POST',credentials:'same-origin',cache:'no-store',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:signal||AbortSignal.timeout(60000)})
      if(!response.ok)throw Error('服务暂不可用，请检查工作区连接。')
      return response.json()
    }
    async function rpc(method,request){
      const body=await post('/api/'+method,{type:'client-request',rpcId:crypto.randomUUID(),method,payload:{args:{request}}})
      if(!body.result?.ok){
        const error=Error('工作区未确认请求。')
        error.code=body.result?.error?.code
        throw error
      }
      return body.result.value
    }
    function workspace(ctx,p){
      return ctx.get('workspaces').list.getSnapshot().items.find(w=>w.workspaceId===p.workspaceId&&(!p.path||w.path===p.path))
    }
    async function requireScope(ctx,p,id){
      for(let n=0;n<80;n++){
        const ws=workspace(ctx,p)
        if(ws&&(!id||ws.sessionIds.includes(id)))return ws
        await sleep(100)
      }
      throw Error('工作区或会话归属已变更，已停止切换。')
    }
    function normalTime(value){
      const n=typeof value==='number'?value:Date.parse(value)
      return Number.isFinite(n)?n:0
    }
    function mergeSessions(p,history){
      const bindings=new Map((p.bindings||[]).map(row=>[row.entryKey,row]))
      const live=new Map((p.sessions||[]).map(s=>[s.sessionId,s]))
      const joined=new Map()
      for(const item of history){
        if(item.taskRole==='side')continue
        const bind=bindings.get(item.entryKey)
        const owner=bind?.sessionId||(item.taskRole==='main'?item.ownerSessionId:undefined)
        const s=live.get(owner)
        const row={...item,...s,sessionId:s?.sessionId,
          readonly:item.readonly||Boolean(owner&&!s),sourceVendor:bind?.vendor||item.vendor,
          vendor:s?.vendor||bind?.vendor||item.vendor,entryKey:item.entryKey,
          title:s?.title||item.title,at:normalTime(item.updatedAt||item.createdAt)}
        if(s?.running||s?.hasActivity)row.at=Math.max(row.at,normalTime(s.updatedAt))
        const k=row.sessionId?'s:'+row.sessionId:'e:'+item.entryKey
        if(!joined.has(k)||joined.get(k).at<row.at)joined.set(k,row)
      }
      for(const s of live.values()){
        const k='s:'+s.sessionId
        if(!joined.has(k)&&(!s.blank||s.pending||s.running||s.facts?.worktree||s.facts?.submission||openedDrafts.has(k+projectKey(p))))joined.set(k,{...s,at:normalTime(s.updatedAt)})
      }
      return [...joined.values()].sort((a,b)=>b.at-a.at||lineKey(p,a).localeCompare(lineKey(p,b)))
    }
    async function allPages(getPage,progress){
      const rows=[],seen=new Set()
      let cursor
      do{
        const page=await getPage(cursor)
        if(!Array.isArray(page?.entries))throw Error('无法读取该项目的历史列表。')
        if(page.refreshPartial||page.sources?.some(s=>s.status!=='complete'&&s.origin!=='app-other'))rows.partial=true
        rows.push(...page.entries)
        cursor=page.nextCursor
        if(cursor&&seen.has(cursor))throw Error('目录已更新，请刷新。')
        if(cursor)progress?.(rows.slice())
        seen.add(cursor)
      }while(cursor)
      return rows
    }
    // No project contents are written to the Mac's settings or shared across origins.
    const drafts=new Map(),inflight=new Map(),openedDrafts=new Set()
    const preview=observable(null)
    const vendor=s=>s.vendor==='codex'?'Codex':s.vendor==='agy'?(s.origin==='app-other'?'AGY App':'AGY'):'DSH'
    const vendorLabel=s=>s.lastVendor&&s.nextVendor&&s.lastVendor!==s.nextVendor
      ? vendor({vendor:s.lastVendor})+' → '+vendor({vendor:s.nextVendor}):vendor(s)
    function vendorDetail(s){
      return [s.sourceVendor&&'来源 '+vendor({vendor:s.sourceVendor}),
        s.lastVendor&&'最近使用 '+vendor({vendor:s.lastVendor}),
        s.nextVendor&&'下次使用 '+vendor({vendor:s.nextVendor})].filter(Boolean).join(' · ')||vendor(s)
    }
    function limitation(item){
      if(item.readable===false)return '仅目录'
      if(!item.sessionId&&(item.archived||item.readonly||item.continuable===false||item.origin==='app-other'))return '只读'
      return ''
    }
    function textOf(record){
      const item=record.item??record
      const parts=Array.isArray(item.content)?item.content.map(x=>x.text):[]
      const files=item.type==='fileChange'&&Array.isArray(item.changes)?item.changes.map(x=>x.path??x.file_path):[]
      const text=[item.text,...parts,...files,item.command,item.aggregatedOutput].filter(x=>typeof x==='string'&&x).join('\n')
      const user=record.historyLabel?record.historyLabel==='我':['userMessage','user','user/message','user-message'].includes(item.type)||item.role==='user'
      const label=record.historyLabel||(user?'你':item.type==='agentMessage'?'助手':item.type||item.role||'消息')
      return {user,label,collapsed:['历史工具','历史附件','来源待确认','系统记录','自动任务','目标续轮'].includes(label),
        text:text||item.limitation||'没有可显示的文本'}
    }
    const uncertainKey=k=>'tree.pending.v1.'+k
    function currentPreview(ctx,target){
      return preview.get()===target&&target.isSelected?.()===true&&ctx.layout.panelInfo.getSnapshot().activePanelId===nativePanel
    }
    // Match the Host's own acceptance evidence. Tool parameters, inherited
    // conversation text and unrelated request IDs are not prompt receipts.
    async function admitted({sessionId,requestId}){
      if(!realSessionId(sessionId)||typeof requestId!=='string'||!requestId)return false
      const {cursor}=await rpc('session/state',{sessionId})
      if(!Number.isSafeInteger(cursor))return false
      let beforeSeq=cursor+1
      while(beforeSeq>0){
        const page=await rpc('session/events',{address:{kind:'session',sessionId},throughSeq:cursor,beforeSeq,maxMessages:100})
        for(const {event} of page.records){
          const messages=event.type==='agent/inbox/spliced'?event.data.inserted:event.type==='user/message'?[event.data]:[]
          if(messages?.some(m=>['user','retry'].includes(m.source?.kind)&&m.source.rpcId===requestId))return true
        }
        const first=page.records[0]?.event?.seq
        if(!page.hasMore||!Number.isSafeInteger(first)||first>=beforeSeq)break
        beforeSeq=first
      }
      return false
    }
    function clearPending(k,value){
      if(localStorage.getItem(uncertainKey(k))===value)localStorage.removeItem(uncertainKey(k))
    }
    function sideQuestion(text){
      const match=/^\/btw(?:\s+([\s\S]*))?$/iu.exec(text.trim())
      return match?(match[1]||''):null
    }
    function firstSubmission(p,s,fields) {
      return post(endpoint,{action:'hub-submit',projectId:p.projectId,workspaceId:p.workspaceId,
        entryKey:s.entryKey,zone:Intl.DateTimeFormat().resolvedOptions().timeZone,...fields})
    }
    async function sendFirst(ctx,target,text,bindOnly=false,recovery){
      const {p,s}=target,k=lineKey(p,s)
      if(!bindOnly&&sideQuestion(text)!==null)throw Error('请在侧聊中发送。')
      if(inflight.has(k)){
        const existing=inflight.get(k)
        if(existing.side!==bindOnly||existing.text!==text)throw Error('正在接入原会话，稍后再试。')
        return existing.work
      }
      const work=(async()=>{
        const pending=localStorage.getItem(uncertainKey(k))
        if(pending){
          if(bindOnly)throw Error('请先核对主消息回执。')
          const rec=JSON.parse(pending)
          await requireScope(ctx,p,rec.sessionId)
          if(!await admitted(rec))throw Error('尚未查到已接收回执。请打开原会话检查排队和执行状态，保留原文且不自动重发。')
          clearPending(k,pending)
          return rec.sessionId
        }
        if((!bindOnly&&!recovery&&!text.trim())||limitation(s)||p.providers?.[s.vendor]===false)throw Error('暂时不能续聊，草稿已保留。')
        await requireScope(ctx,p)
        if(!bindOnly){
          const result=await firstSubmission(p,s,recovery?
            {op:['prepared','rejected'].includes(recovery.state)?'resume':'inspect',submissionId:recovery.submissionId,revision:recovery.revision}:
            {op:'first',submissionId:crypto.randomUUID(),text})
          if(result.conflict)throw Error('原会话已有另一条提交，当前草稿已保留。')
          if(result.state!=='accepted'||!realSessionId(result.sessionId)){
            if(result.state==='rejected'||result.state==='prepared')throw Error('尚未发送。请核对工作区，原文已保留。')
            throw Error('接收结果待核对。已保留原文，未自动重发。')
          }
          await ctx.get('sessions').refresh()
          await requireScope(ctx,p,result.sessionId)
          return result.sessionId
        }
        const data={projectId:p.projectId,entryKeys:[s.entryKey]}
        const results=await post(endpoint,{action:'import',...data})
        const row=results.results?.[0]
        if(!row?.sessionId||row.entryKey!==s.entryKey||row.mode!=='continue'||!['existing','imported','ready'].includes(row.status)){
          const busy=['active-session','agy-session-active','codex-thread-busy'].includes(row?.reason)
          throw Error(busy?'原会话正在使用，请稍后再发。':'当前记录暂不支持原会话续聊，未发送。')
        }
        const {sessionId}=row
        await ctx.get('sessions').refresh()
        await requireScope(ctx,p,sessionId)
        const {results:[status]}=await post(endpoint,{action:'status',...data})
        if(status?.sessionId!==sessionId||status.status!=='ready'||status.mode!=='continue'||status.entryKey!==s.entryKey)throw Error('绑定状态已变化，原文已保留。')
        return sessionId
      })()
      inflight.set(k,{side:bindOnly,text,work})
      try{return await work}finally{inflight.delete(k)}
    }
    // AGY exposes per-turn items and a separate directory cursor (including
    // the optional App copy prefix). Codex allows a single thread-wide cursor.
    async function previewPage(p,s,cursor,signal){
      const page=opts=>post(endpoint,{action:'read',projectId:p.projectId,entryKey:s.entryKey,limit:50,...opts},signal)
      if(s.vendor!=='agy')return page({kind:'items',cursor})
      let {turns=[],directory,items}=cursor||{}
      const seen=new Set()
      while(!turns.length){
        if(seen.has(directory))throw Error('History changed')
        seen.add(directory)
        const list=await page({kind:'turns',cursor:directory})
        turns=list.items.map(item=>item.id)
        directory=list.nextCursor
        if(!directory&&!turns.length)return {items:[],nextCursor:null}
      }
      const part=await page({kind:'items',turnId:turns[0],cursor:items})
      if(!part.nextCursor)turns=turns.slice(1)
      return {items:part.items,nextCursor:turns.length||directory?{turns,directory,items:part.nextCursor}:null}
    }
    const searchToken=token=>typeof token==='string'&&/^[a-f0-9-]{36}$/.test(token)
    function searchLocation({p,s},signal){
      if(!searchToken(s.locator))return
      return post(endpoint,{action:'search',field:'location',query:s.locator,projectId:p.projectId,
        workspaceId:p.workspaceId,keys:[s.sessionId||s.entryKey]},signal)
    }
    // A DOM Range spans Markdown nodes without rewriting React's text nodes.
    // Keep the highlight in the owning document, scoped to one visible turn.
    function highlightQuote(root,point){
      if(!root||!point?.query)return false
      const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
      const nodes=[]
      let text='',node
      while((node=walker.nextNode())){
        if(!node.data||node.parentElement?.closest('button,style,script,textarea,[hidden],[aria-hidden=true]'))continue
        nodes.push([text.length,node]);text+=node.data
      }
      const lower=text.normalize('NFC').toLowerCase(),needle=point.query.trim().normalize('NFC').toLowerCase()
      const context=point.snippet?.replace(/^…|…$/gu,'').toLowerCase()
      const offset=context?lower.indexOf(context):-1
      let at=lower.indexOf(needle,Math.max(0,offset))
      if(at<0)return false
      let end=at+needle.length
      if(lower.length!==text.length){
        // Map normalized offsets back to the real DOM including decomposed accents.
        let count=0,first,last
        for(const {segment,index} of new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text)){
          count+=segment.normalize('NFC').toLowerCase().length
          if(count>at&&first===undefined)first=index
          if(count>=end){last=index+segment.length;break}
        }
        if(first===undefined||last===undefined)return false
        at=first;end=last
      }
      const [startIndex,first]=nodes.findLast(([i])=>i<=at)
      const [endIndex,last]=nodes.findLast(([i])=>i<end)
      const range=document.createRange()
      range.setStart(first,at-startIndex);range.setEnd(last,end-endIndex)
      const rect=range.getBoundingClientRect()
      if(!rect.height)return false
      first.parentElement.scrollIntoView({block:'center',inline:'nearest'})
      const scroller=root.closest('[data-conversation-scroll],.dt-body,[role=log]')
      if(scroller){
        const frame=scroller.getBoundingClientRect()
        scroller.scrollTop+=range.getBoundingClientRect().top-frame.top-frame.height/2
      }
      if(globalThis.CSS?.highlights&&globalThis.Highlight){
        if(!document.querySelector('style[data-dsh-match]')){
          const style=document.createElement('style')
          style.dataset.dshMatch=''
          style.textContent='::highlight(dsh-match){background:#ffd880;color:#312100}'
          document.head.append(style)
        }
        const match=new Highlight(range)
        CSS.highlights.set('dsh-match',match)
        setTimeout(()=>{if(CSS.highlights.get('dsh-match')===match)CSS.highlights.delete('dsh-match')},20000)
      }
      return true
    }
    function matchNotice(point,valid){
      if(!valid())return
      const box=document.createElement('div')
      box.setAttribute('role','status')
      box.style.cssText='position:fixed;z-index:2147483646;top:56px;left:50%;transform:translateX(-50%);padding:9px 16px;border-radius:10px;background:#28364c;color:white;box-shadow:0 3px 12px #0003;max-width:min(70vw,520px);overflow-wrap:anywhere;font-size:var(--hub-ui-13,13px)'
      box.textContent=point?'匹配内容未在当前视图展开，请重新搜索。':'定位信息已失效，请重新搜索。'
      document.body.append(box)
      const until=Date.now()+8000
      const timer=setInterval(()=>{if(Date.now()>=until||!valid()){box.remove();clearInterval(timer)}},200)
    }
    // An imported task may have lost the original fileChange or tool event.
    // Show its authorized source item, never another occurrence in the chat.
    function searchEvidence(point,valid,text=point.reference||point.snippet){
      if(!valid()||!text)return
      const box=document.createElement('aside')
      box.setAttribute('role','region')
      box.setAttribute('aria-label','搜索命中原文')
      box.dataset.dshSearchEvidence=''
      box.style.cssText='position:fixed;z-index:2147483646;top:64px;left:50%;transform:translateX(-50%);padding:16px 20px;max-height:50vh;width:min(600px,76vw);overflow:auto;overflow-wrap:anywhere;background:Canvas;color:CanvasText;border:1px solid #8885;border-radius:12px;box-shadow:0 4px 30px #0003;font:var(--hub-ui-14,14px)/1.65 -apple-system,sans-serif'
      const title=document.createElement('strong'),close=document.createElement('button'),body=document.createElement('div')
      const source=point.itemId?'原生记录':Number.isSafeInteger(point.seq)?'会话记录 #'+point.seq:'会话元数据'
      title.textContent=[source,Number.isSafeInteger(point.turn)?'第 '+point.turn+' 轮':'',
        point.field==='file'?'文件':point.field==='branch'?'分支':'消息'].filter(Boolean).join(' · ')
      close.type='button';close.textContent='关闭';close.style.float='right';close.style.font='inherit'
      body.textContent=text;body.style.whiteSpace='pre-wrap'
      box.append(close,title,body)
      const remove=()=>{clearInterval(timer);box.remove()}
      const timer=setInterval(()=>{if(!valid()||!box.isConnected)remove()},200)
      close.onclick=remove
      document.querySelector('[data-dsh-search-evidence]')?.remove()
      document.body.append(box)
      if(!highlightQuote(body,point))remove()
    }
    function exactHistoryRow(row,point){
      return Boolean(point?.itemId&&point.itemId===(row.item??row).id&&
        (!point.turnId||row.turnId===point.turnId||!row.turnId&&point.cursor?.turns?.[0]===point.turnId))
    }
    function searchRows(main,point){
      const items=[...main.querySelectorAll('[data-chat-node-key]')]
      const key=(kind,id)=>kind.length+':'+kind+id
      const canonical=point.role==='assistant'&&Number.isSafeInteger(point.turn)&&Number.isSafeInteger(point.step)
        ?key('assistant-step',point.turn+':'+point.step):point.messageId?key('input-message',point.messageId):null
      if(canonical)return items.filter(row=>row.dataset.chatNodeKey===canonical||row.dataset.chatNodeKey===point.messageId)
      if(!Number.isSafeInteger(point.turn))return []
      const matching=items.filter(row=>Number(row.dataset.chatTurn)===point.turn)
      return matching.length===1?matching:[]
    }
    async function revealSearchHit(ctx,target,selected){
      const id=target.s.sessionId
      const conversation=()=>document.querySelector('[data-conversation-session]')
      const valid=()=>selected()&&conversation()?.dataset.conversationSession===id
      let point
      try{
        if(!valid())return
        point=await searchLocation(target,AbortSignal.timeout(10000))
        if(!valid()||!point)return
        // Locators issued by an older Host must not focus an unrelated turn.
        if(point.reviewId)throw Error('请刷新搜索结果。')
        if(point.requestId){
          ctx.get('sidebarRight').openTabIn(id,'dsh-history-snapshot')
          let page
          for(let i=0;i<120&&valid();i++){
            const side=document.querySelector('[data-btw-session="'+id+'"]')
            const selector=point.part==='question'?'.btw-user':'.btw-reply'
            const row=[...side?.querySelectorAll(selector)||[]].find(node=>node.dataset.btwRequest===point.requestId)
            if(row&&point.sideRevision!==undefined&&String(point.sideRevision)!==side.dataset?.btwRevision){
              point=null;break
            }
            if(row&&highlightQuote(row,point))return
            const older=side?.querySelector('[data-btw-older]')
            if(!row&&older&&!older.disabled&&page!==older.dataset.btwOlder){
              page=older.dataset.btwOlder
              older.click()
            }
            await sleep(100)
          }
        }else if(point.itemId&&point.entryKey){
          const source={entryKey:point.entryKey,vendor:point.vendor}
          const page=await previewPage(target.p,source,point.cursor,AbortSignal.timeout(12000))
          const row=page.items.find(item=>exactHistoryRow(item,point))
          if(row){
            const item=row.item??row
            const text=point.reference||textOf(row).text
            const matches=t=>typeof t==='string'&&t.normalize('NFC').toLowerCase().includes(point.query.normalize('NFC').toLowerCase())
            const pathMatch=point.field!=='file'||!point.reference||item.type!=='fileChange'||
              item.changes?.some(c=>(c.path??c.file_path)===point.reference)
            if(matches(text)&&pathMatch&&(!point.reference||textOf(row).text.includes(point.reference))){
              searchEvidence(point,valid,text);return
            }
          }
          point=null
        }else if(point.reference&&!point.messageId){
          searchEvidence(point,valid);return
        }else{
          if(Number.isSafeInteger(point.seq)){
            try{await ctx.get('sessions').binding?.(id)?.session?.loadThrough?.(point.seq)}
            catch{} // A visible exact result remains usable.
          }
          for(let i=0;i<24&&valid();i++){
            const nodes=searchRows(conversation(),point)
            if(i===0&&nodes.length)nodes[0].scrollIntoView({block:'center'})
            if(nodes.some(row=>highlightQuote(row,point)))return
            await sleep(100)
          }
          if(Number.isSafeInteger(point.seq)&&point.snippet){searchEvidence(point,valid);return}
        }
      }catch{point=null}
      matchNotice(point,valid)
    }
    function HistoryPreview({ctx,target}){
      const {p,s}=target,key=lineKey(p,s)
      const [side,mountSide]=useState(null),bound=useRef(null)
      const [content,show]=useState([]),[state,set]=useState('loading'),[hint,warn]=useState('')
      const [text,edit]=useState(drafts.get(key)||''),cursor=useRef(null),bottom=useRef(null)
      const [uncertain,mark]=useState(()=>Boolean(localStorage.getItem(uncertainKey(key))))
      const [point,locate]=useState(null),marker=useRef(null)
      const [recovery,restore]=useState(null)
      async function checkFirst(signal){
        const row=await firstSubmission(p,s,{op:'inspect'})
        if(signal?.aborted)return
        if(!['prepared','sending','uncertain','rejected','accepted'].includes(row.state))return
        restore(row)
        if(row.text&&!drafts.has(key))edit(row.text)
        mark(true)
        warn(row.state==='accepted'?'已有已接收的消息，打开原会话查看。':
          row.state==='prepared'||row.state==='rejected'?'上次未发送，可继续接入并发送原文。':'上次发送结果待核对，未自动重发。')
      }
      useEffect(()=>{
        if(limitation(s))return
        const check=new AbortController()
        void checkFirst(check.signal).catch(()=>{})
        return ()=>check.abort()
      },[key])
      const load=async signal=>{
        set('loading');warn('')
        try{
          const page=await previewPage(p,s,cursor.current,signal)
          if(signal?.aborted)return
          cursor.current=page.nextCursor
          show(prev=>[...prev,...page.items]);set('idle')
        }catch{if(!signal?.aborted){warn('无法读取历史，请检查来源或稍后重试。');set('failed')}}
      }
      useEffect(()=>{
        const controller=new AbortController()
        if(s.readable!==false&&searchToken(s.locator)){
          const signal=controller.signal
          void (async()=>{
            let match
            try{match=await searchLocation(target,signal)}catch{}
            if(signal.aborted||!currentPreview(ctx,target))return
            cursor.current=match?.cursor??null
            locate(match)
            await load(signal)
            if(!signal.aborted&&!match)warn('定位信息已失效，请重新搜索。')
          })()
        }
        else if(s.readable!==false)load(controller.signal)
        else set('idle')
        return ()=>controller.abort()
      },[])
      useLayoutEffect(()=>{
        if(!point||state!=='idle'||!currentPreview(ctx,target))return
        if(point.entryKey&&point.entryKey!==s.entryKey){warn('历史归属已变化，请重新搜索。');return}
        if(point.reference&&!point.itemId)warn('匹配的元数据 · '+point.reference)
        else if(!highlightQuote(marker.current,point))warn('该记录已变化或无法展开，请重新搜索。')
      },[state,point])
      const send=async()=>{
        if(state!=='idle'||blocked)return
        const question=sideQuestion(text)
        if(!uncertain&&question!==null){
          let accepted=false
          const active=()=>currentPreview(ctx,target)
          const importSession=async()=>{
            if(!active())throw Error('原预览已关闭。')
            const id=await sendFirst(ctx,target,'',true)
            if(!active())throw Error('已切换会话，未发送侧聊。')
            bound.current=id
            return id
          }
          window.dispatchEvent(new CustomEvent('dsh-btw-preview',{detail:{
            key,question,projectId:p.projectId,sessionId:bound.current,adapterId:s.vendor==='agy'?'antigravity':s.vendor,importSession,
            mount:node=>mountSide(()=>node),close:()=>mountSide(null),accept:()=>{accepted=true}
          }}))
          if(!accepted)return warn('此工作区尚未启用侧聊，未发送。')
          drafts.delete(key);edit('');warn('')
          return
        }
        set('sending');warn('')
        try{
          if(recovery?.text&&text!==recovery.text)throw Error('本窗口草稿与上次提交不同，请先打开原会话检查。')
          const id=await sendFirst(ctx,target,text,false,recovery)
          drafts.delete(key)
          if(!currentPreview(ctx,target))return
          ctx.get('uiWorkspace').openSession(id)
          target.opened?.(id)
        }catch(e){
          warn(e.message);set('idle');mark(Boolean(localStorage.getItem(uncertainKey(key))))
          if(currentPreview(ctx,target))await checkFirst().catch(()=>{})
        }
      }
      async function inspectPending(){
        const pending=localStorage.getItem(uncertainKey(key))
        try{
          const id=recovery?.sessionId||JSON.parse(pending)?.sessionId
          if(!realSessionId(id))throw Error()
          await requireScope(ctx,p,id)
          if(!currentPreview(ctx,target)||pending!==localStorage.getItem(uncertainKey(key)))return
          ctx.get('uiWorkspace').openSession(id)
          target.opened?.(id)
        }catch{warn('无法打开原会话，请检查项目连接。')}
      }
      const empty=state==='idle'&&!cursor.current&&content.length===0
      const blocked=limitation(s)||empty||p.providers?.[s.vendor]===false
      const history=h('section',{className:'dt-preview','aria-label':'历史预览'},
        h('header',null,h('strong',null,s.title||'未命名会话'),h('small',null,vendor(s)+' · '+(limitation(s)||'历史预览'))),
        point?.cursor&&button('从开头查看',()=>{cursor.current=null;locate(null);show([]);void load()},{disabled:state==='loading'||state==='sending'}),
        h('div',{className:'dt-body'},s.readable===false||empty?h('p',null,'来源只提供了目录信息，暂时不能查看正文或续聊。'):null,
          content.map((item,i)=>{
            const a=textOf(item),match=exactHistoryRow(item,point)
            const text=h('div',{ref:match?marker:null},a.text)
            return h('article',{key:i,'data-user':a.user||undefined},a.collapsed?
              h('details',{open:!!match},h('summary',null,a.label,' · 历史详情'),text):
              h('div',null,h('small',null,a.label),text))
          }),
          state==='loading'?h('p',{role:'status'},'正在读取历史…'):cursor.current||state==='failed'?button('继续读取',()=>load()):null,h('div',{ref:bottom})),
        hint?h('p',{role:'alert'},hint):null,
        uncertain&&(!recovery||recovery.sessionId)&&button('查看原会话',inspectPending,{disabled:state==='sending'}),
        recovery&&['prepared','rejected'].includes(recovery.state)&&button('撤回到草稿',async()=>{
          try{
            const result=await firstSubmission(p,s,{op:'discard',submissionId:recovery.submissionId,revision:recovery.revision})
            if(result.state!=='empty')throw Error()
            drafts.set(key,text);restore(null);mark(false);warn('')
          }catch{warn('状态已变化，请重新核对。')}
        },{disabled:state!=='idle'}),
        blocked?h('footer',null,empty?'仅目录 · 暂无可读取的正文':typeof blocked==='string'?'该来源仅支持浏览。':'订阅代理暂不可用。'):
        h('form',{onSubmit:e=>{e.preventDefault();void send()}},
          h('textarea',{'aria-label':'继续原会话',placeholder:'首次发送将接入原会话 · /btw 侧聊',value:text,
            readOnly:uncertain||state==='sending',onChange:e=>{edit(e.target.value);drafts.set(key,e.target.value)},
            onKeyDown:e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&state==='idle'&&(uncertain||text.trim())){e.preventDefault();void send()}}}),
          h('button',{type:'submit',disabled:state!=='idle'||(!uncertain&&!text.trim())},uncertain?(recovery?.state==='accepted'?'打开会话':['rejected','prepared'].includes(recovery?.state)?'继续发送原文':'核对回执'):state==='sending'?'正在接入…':'发送')))
      return h('div',{style:{display:'flex',flex:1,minWidth:0,minHeight:0,position:'relative',containerType:'inline-size'}},
        history,side?h('aside',{'aria-label':'历史侧聊',className:'dt-preview-side'},side):null)
    }
    async function openTarget(ctx,target,stillCurrent){
      const {p,s}=target
      target.isSelected=stillCurrent
      await requireScope(ctx,p,s.sessionId)
      if(!stillCurrent())return
      if(s.sessionId)ctx.get('uiWorkspace').openSession(s.sessionId)
      else if(s.entryKey){preview.set(target);ctx.layout.selectPanel(nativePanel)}
      else {
        const id=await ctx.get('uiWorkspace').connectWorkspace(p.workspaceId)
        if(!id)throw Error('没有收到新会话标识。')
        await requireScope(ctx,p,id)
        openedDrafts.add('s:'+id+projectKey(p))
        if(stillCurrent()){ctx.get('uiWorkspace').openSession(id);target.opened?.(id)}
      }
    }
    function showPreview(ctx,value){
      return value?h(HistoryPreview,{key:lineKey(value.p,value.s)+(value.s.locator||''),ctx,target:value}):null
    }
    const previewStyle='.dt-preview-side{display:flex;flex-direction:column;width:clamp(340px,40%,560px);border-inline-start:1px solid #8884;min-width:0;min-height:0}@container(max-width:680px){.dt-preview-side{position:absolute;inset:0;background:var(--background,Canvas);width:100%;z-index:2}}.dt-preview{display:flex;flex:1;min-width:0;min-height:0;flex-direction:column;max-width:920px;width:100%;margin:0 auto;padding:24px;box-sizing:border-box;font:var(--dsh-content-font-size,14px)/1.6 -apple-system,sans-serif}.dt-preview button{font:inherit}.dt-preview header,.dt-preview form{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}.dt-preview strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dt-preview small{opacity:.66;white-space:nowrap}.dt-preview article{margin:16px 0;white-space:pre-wrap;overflow-wrap:anywhere}.dt-preview [data-user]{margin-inline-start:10%;background:rgba(128,128,128,.11);border-radius:16px;padding:12px 18px}.dt-body{min-height:0;overflow:auto;flex:1;padding:10px}.dt-preview form{border:1px solid #8885;border-radius:18px;padding:12px}.dt-preview textarea{min-width:0;resize:vertical;flex:1;background:none;color:inherit;min-height:58px;border:0;font:inherit}.dt-preview form button{background:#216b59;color:white;border-radius:18px;padding:8px 17px;border:none;cursor:pointer}.dt-preview form button:disabled{opacity:.55;cursor:default}.dt-preview [role=alert]{color:light-dark(#964800,#ffbe7b)}'


    // Session logs are append-only. Keep the original workspace, native binding,
    // permissions and draft. Editing submits a new prompt on that same session.
    function editScope(ctx,sessionId){
      const matches=ctx.get('workspaces').list.getSnapshot().items.filter(w=>w.sessionIds.includes(sessionId))
      const w=matches[0]
      if(matches.length!==1||!w.workspaceId||!w.path)throw Error('无法确认原会话所属的工作区，未发送。')
      return JSON.stringify([w.workspaceId,w.path])
    }
    function assertEditable(state,cursor){
      if(state?.running!==false||!Number.isSafeInteger(state.cursor)||state.cursor!==cursor||
         !Array.isArray(state.pendingInput)||state.pendingInput.length||
         !(state.queue===null||Array.isArray(state.queue)&&!state.queue.length))
        throw Error('会话有新进展或待处理操作，请停止任务并清空队列后重新编辑。')
    }
    function editCut(events,messageId){
      const index=events.findIndex(e=>e.type==='user/message'&&e.data.id===messageId)
      const message=events[index]?.data
      if(!messageId||message?.role!=='user'||message.source?.kind!=='user')
        throw Error('只能编辑自己发出的消息。')
      const prior=events.slice(0,index)
      const start=prior.findLastIndex(e=>e.type==='turn/start')
      const insert=prior.findIndex(e=>e.type==='agent/inbox/spliced'&&
        e.data.inserted?.some(m=>m.id===messageId&&m.source?.kind==='user'))
      if(insert<0||prior[insert].seq<1||start<=insert||prior.slice(insert,start).some(e=>e.type==='turn/end')||
          prior.slice(start).some(e=>e.type==='user/message'&&e.data.source?.kind==='user'))
        throw Error('无法独立定位这条消息的起点，未发送。')
      const parts=Array.isArray(message.content)?message.content:[{type:'text',text:message.content}]
      if(!parts.every(p=>p.type==='text'&&typeof p.text==='string'||p.type==='image'&&p.attachment))
        throw Error('这条消息含有无法复用的附件，请在新消息中重新添加。')
      return {atSeq:prior[insert].seq-1,text:parts.filter(p=>p.type==='text').map(p=>p.text).join('\n'),
        images:parts.filter(p=>p.type==='image').map(p=>p.attachment)}
    }
    async function editConfig(sessionId){
      const method='cli/session/get'
      const {result}=await post('/api/codingns/'+method,{type:'client-request',rpcId:crypto.randomUUID(),method,payload:{sessionId}})
      if(!result?.ok||!result.value?.adapterId)throw Error('订阅配置不可用，未发送。')
      const {adapterId,modelId,effortId,nativeApprovalMode,serviceTierId}=result.value
      return {adapterId,modelId,effortId,nativeApprovalMode,serviceTierId}
    }
    async function readEdit(sessionId,messageId,ctx){
      const origin=editScope(ctx,sessionId)
      const state=await rpc('session/state',{sessionId})
      const {cursor}=state
      assertEditable(state,cursor)
      const config=await editConfig(sessionId)
      let beforeSeq=cursor+1,events=[]
      while(beforeSeq>0){
        const page=await rpc('session/events',{address:{kind:'session',sessionId},throughSeq:cursor,beforeSeq,maxMessages:80})
        const rows=page.records.map(r=>r.event)
        if(!rows.length||rows[0].seq>=beforeSeq||rows.some((e,i)=>e.seq!==beforeSeq-rows.length+i))
          throw Error('会话记录已变化，请重新打开。')
        events=rows.concat(events)
        if(!page.hasMore||events.some(e=>e.type==='agent/inbox/spliced'&&e.data.inserted?.some(m=>m.id===messageId)))break
        beforeSeq=rows[0].seq
      }
      return {...editCut(events,messageId),sessionId,messageId,cursor,config,origin}
    }
    const editingSessions=new Set()
    async function sendEdit(ctx,cut,text,active){
      const {sessionId,cursor,images,config,origin}=cut
      if(!text.trim()||cut.submitted||editingSessions.has(sessionId))throw Error('请输入消息并等待上次发送结束。')
      const sameTarget=()=>{
        if(!active()||editScope(ctx,sessionId)!==origin)throw Error('会话或工作区已切换，未发送。')
      }
      sameTarget()
      editingSessions.add(sessionId)
      try{
        const content=[{type:'text',text}]
        for(const attachment of images){
          const image=await rpc('session/attachment',{sessionId,attachment})
          if(!image.data||image.attachment?.id!==attachment.id)throw Error('原图片不可用，未发送。')
          content.push({type:'image',data:image.data,mediaType:image.attachment.mediaType})
        }
        const [state,now]=await Promise.all([rpc('session/state',{sessionId}),editConfig(sessionId)])
        assertEditable(state,cursor)
        if(JSON.stringify(now)!==JSON.stringify(config))throw Error('订阅、模型或权限已变化，请重新编辑。')
        sameTarget()
        // An ambiguous receipt must not trigger another prompt or a fallback fork.
        cut.submitted=true
        const receipt=await rpc('session/prompt',{sessionId,requestId:crypto.randomUUID(),mode:'queue',
          content,clientTimeZone:Intl.DateTimeFormat().resolvedOptions().timeZone})
        if(!receipt?.accepted)throw Error('未收到发送回执。')
        return sessionId
      } finally { editingSessions.delete(sessionId) }
    }
    function EditUserMessage({ctx,sessionId,messageId,useAccess,useSession}){
      const prompt=useAccess('session/prompt')
      const idle=useSession(s=>!s.running&&!s.subagent&&!s.removed&&!s.pendingSubmissions?.length)
      const [cut,show]=useState(null),[value,write]=useState(''),[error,fail]=useState(''),[busy,wait]=useState(false)
      const dialog=useRef(null),busyRef=useRef(false),mounted=useRef(false)
      useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false}},[sessionId,messageId])
      useLayoutEffect(()=>{
        const node=dialog.current
        if(!node||!cut)return
        node.showModal()
        return ()=>node.close()
      },[cut])
      if(!prompt||!messageId||(!idle&&!cut))return null
      const act=async send=>{
        if(busyRef.current)return
        busyRef.current=true;wait(true);fail('')
        try{
          if(!send){
            const data=await readEdit(sessionId,messageId,ctx)
            if(mounted.current){write(data.text);show(data)}
          }else{
            await sendEdit(ctx,cut,value,()=>mounted.current&&!!dialog.current?.open&&
              dialog.current.closest('[data-conversation-session]')?.dataset.conversationSession===sessionId)
            show(null)
          }
        }catch(e){
          if(!send)show({invalid:true})
          fail(cut?.submitted?'发送结果待核对，请查看当前会话。不会自动重发。':e.message)
        }finally{busyRef.current=false;wait(false)}
      }
      const close=()=>{if(!busyRef.current){show(null);write('');fail('')}}
      return h('span',{className:'dt-edit'},
        h('button',{type:'button',disabled:busy,'aria-label':'编辑消息',title:'编辑消息',onClick:e=>{e.stopPropagation();void act(false)}},
          h('svg',{width:16,height:16,viewBox:'0 0 24 24',stroke:'currentColor',strokeWidth:1.7,strokeLinecap:'round',strokeLinejoin:'round',fill:'none','aria-hidden':true},
            h('path',{d:'M15 5l4 4M4 16L16.7 3.3a2.1 2.1 0 0 1 3 0l1 1a2.1 2.1 0 0 1 0 3L8 20l-5 1z'}))),
        cut&&h('dialog',{ref:dialog,'aria-label':'编辑消息',onCancel:e=>{e.preventDefault();close()},onClick:e=>e.stopPropagation(),
          onKeyDown:e=>{e.stopPropagation();if((e.ctrlKey||e.metaKey)&&e.key==='Enter'&&!e.nativeEvent.isComposing&&!busy&&idle&&value.trim()&&!cut.invalid&&!cut.submitted){e.preventDefault();void act(true)}}},
          h('strong',null,'编辑消息'),
          !cut.invalid&&h('textarea',{'aria-label':'修改消息',autoFocus:true,value,readOnly:busy||cut.submitted,onChange:e=>write(e.target.value)}),
          !cut.invalid&&h('p',null,(cut.images.length?'保留 '+cut.images.length+' 张图片。':'')+'在当前会话继续发送修改后的内容。原消息和后续记录会保留，文件不会回滚。'),
          error&&h('p',{role:'alert'},error),
          h('footer',null,h('button',{type:'button',disabled:busy,onClick:close},cut.invalid||cut.submitted?'关闭':'取消'),
            !cut.invalid&&!cut.submitted&&h('button',{type:'button',disabled:busy||!idle||!value.trim(),onClick:()=>void act(true)},busy?'正在发送…':'在当前会话发送'))))
    }
    function installEdit(ctx){
      const name='conversation.chat.user-actions'
      return ctx.slots.inject(name,()=>ctx.slots.register({name,id:'dsh-edit-message',order:20,
        inject:sessionId=>({ctx,sessionId})},EditUserMessage))
    }
    const editStyle=`
      .dt-edit{display:inline-flex;align-items:center}
      .dt-edit button{display:inline-flex;align-items:center;justify-content:center;cursor:pointer;background:transparent;border:0;color:inherit;font:inherit;border-radius:7px;padding:4px}
      .dt-edit button:hover{background:#8882}
      .dt-edit button:disabled{opacity:.5;cursor:default}
      .dt-edit dialog{margin:auto;padding:20px;border:1px solid #8884;border-radius:18px;background:var(--dsw-alias-bg-primary,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font:var(--hub-ui-14,14px)/1.6 -apple-system,sans-serif;white-space:normal;text-align:left;width:min(570px,88vw);max-height:88vh;box-sizing:border-box;box-shadow:0 12px 50px #0003}
      .dt-edit dialog::backdrop{background:#0005}
      .dt-edit strong{font-size:var(--hub-ui-16,16px)}
      .dt-edit textarea{display:block;resize:vertical;box-sizing:border-box;background:#8881;color:inherit;font:inherit;width:100%;height:clamp(115px,22vh,270px);padding:12px;margin:14px 0 10px;border-radius:12px;border:1px solid #8884}
      .dt-edit p{font-size:var(--hub-ui-13,13px);color:var(--dsw-alias-label-secondary,CanvasText);margin:8px 0}
      .dt-edit [role=alert]{color:light-dark(#a64222,#ffad89)}
      .dt-edit footer{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:10px;margin-top:16px}
      .dt-edit footer button{padding:6px 14px;border:1px solid #8885;border-radius:20px}
      .dt-edit footer button+button{background:var(--dsw-alias-label-primary,CanvasText);color:var(--dsw-alias-bg-primary,Canvas)}
    `
