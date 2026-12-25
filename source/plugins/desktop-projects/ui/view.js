    const catalog=observable([]),selection=observable(null),frames=observable([]),problem=observable('')
    const frameId=p=>JSON.stringify([p.host,p.profile,p.generation])
    const epochOK=p=>catalog.get().some(f=>projectKey(f)===projectKey(p)&&f.generation===p.generation&&f.status==='ready')
    const browserWorkspace=p=>'dsh-project-tree/'+p.host+'/'+p.profile
    const warmTicket=/^http:\/\/127\.0\.0\.1:\d{4,5}\/open\/[a-f0-9-]{36}$/
    const recentRemoteKey='dsh-project-tree.recent-remote-profile'
    let prepareRemote=()=>{}

    // A remote chat lives in a separate document. Mirror only the three numeric
    // DSH typography settings, scoped to the embedded project, never its own window.
    function syncGuestFonts(web, trusted) {
      const roles = [['content',22],['code',16],['terminal',20]]
      let active=true, current, last='', seq=0
      const remove=async key=>{ if(key)try{await web.removeInsertedCSS(key)}catch{} }
      const sync=async()=>{
        if(!active||!trusted())return
        const rules=roles.map(([role,max])=>{
          const name='--dsh-'+role+'-font-size'
          const value=document.body.style.getPropertyValue(name).trim()
          return /^\d{2}px$/.test(value)&&parseInt(value)>=10&&parseInt(value)<=max
            ? name+':'+value+'!important;' : ''
        }).join('')
        if(rules===last)return
        last=rules
        const id=++seq
        try{
          const key=rules?await web.insertCSS('html[data-tree-guest] body{'+rules+'}'):undefined
          if(!active||id!==seq||!trusted()){await remove(key);return}
          const previous=current
          current=key
          await remove(previous)
        }catch{if(id===seq)last=''}
      }
      const observer=new MutationObserver(sync)
      observer.observe(document.body,{attributes:true,attributeFilter:['style']})
      void sync()
      return ()=>{active=false;observer.disconnect();void remove(current)}
    }

    function projectWebview({lease,partition}){
      const web=document.createElement('webview')
      web.setAttribute('name',lease)
      web.setAttribute('partition',partition)
      web.setAttribute('src','about:blank#'+lease)
      return web
    }

    async function warmProjectAssets(p,lifetime){
      const signal=AbortSignal.any([lifetime,AbortSignal.timeout(12000)])
      const request=await post('/api/dsh-desktop-projects',{action:'warm',...route(p)},signal)
      if(!warmTicket.test(request.src)||!epochOK(p)||signal.aborted)return
      const bridge=window.dshDesktop.browser
      const lease=await bridge.acquire(browserWorkspace(p))
      const web=projectWebview(lease)
      try{
        if(!epochOK(p)||signal.aborted)return
        web.setAttribute('aria-hidden','true')
        web.setAttribute('tabindex','-1')
        web.style.cssText='position:fixed;left:-2px;top:-2px;width:1px;height:1px;opacity:0;pointer-events:none'
        await new Promise(resolve=>{
          const done=()=>{signal.removeEventListener('abort',done);resolve()}
          signal.addEventListener('abort',done,{once:true})
          web.addEventListener('did-navigate-in-page',event=>{
            if(event.url===request.src+'#ready'||event.url===request.src+'#failed')done()
          })
          web.addEventListener('render-process-gone',done,{once:true})
          web.addEventListener('dom-ready',()=>{
            if(!epochOK(p)||signal.aborted)return done()
            void web.loadURL(request.src).catch(done)
          },{once:true})
          document.body.append(web)
        })
      }finally{
        web.remove()
        await bridge.release(lease.lease).catch(()=>{})
      }
    }

    function remoteWarmup(){
      const lifetime=new AbortController()
      const attempted=new Map()
      let pending,timer,busy=false,started=false
      function run(){
        if(busy||!pending||lifetime.signal.aborted)return
        const p=pending
        pending=null
        if(!epochOK(p)||attempted.get(p.profile)===p.generation)return
        attempted.set(p.profile,p.generation)
        busy=true
        void warmProjectAssets(p,lifetime.signal).catch(()=>{}).finally(()=>{busy=false;run()})
      }
      function schedule(p,delay=180){
        if(local(p)||p.status!=='ready'||!epochOK(p)||attempted.get(p.profile)===p.generation||
          frames.get().some(frame=>frameId(frame.p)===frameId(p)))return
        pending=p
        clearTimeout(timer)
        timer=setTimeout(run,delay)
      }
      function initial(projects){
        if(started)return
        let recent
        try{recent=localStorage.getItem(recentRemoteKey)}catch{}
        const ready=projects.filter(p=>!local(p)&&p.primary&&p.status==='ready')
        const p=ready.find(p=>p.profile===recent)||(!projects.some(p=>p.profile===recent&&p.status==='connecting')&&ready[0])
        if(!p)return
        started=true
        schedule(p,0)
      }
      function close(){lifetime.abort();clearTimeout(timer);pending=null}
      return {schedule,initial,close}
    }

    const resolveFrame=(p,s)=>({p,s,nav:crypto.randomUUID()})
    // The guest knows which draft the Host created (or reused) before the
    // Observer does. Wait for membership in this exact connection generation.
    // Updating the label and selection must not remount or renavigate the frame.
    let reported
    function refreshSelection(){
      const target=selection.get()
      if(!target||local(target.p))return
      const id=reported?.nav===target.nav?reported.id:target.s.sessionId
      if(!id)return
      const current=catalog.get().find(p=>p.status==='ready'&&p.generation===target.p.generation&&
        projectKey(p)===projectKey(target.p))
      const row=current?.sessions.find(s=>s.sessionId===id)
      const follow=reported?.nav===target.nav&&reported.follow
      if(!row||follow&&row.archived)return
      if(reported?.nav===target.nav&&!reported.confirmed){
        reported.confirmed=true
        confirmVisit(current,{...row,selectedEvent:target.s.selectedEvent})
      }
      const same=!follow||target.s.sessionId===id
      const title=row.title||(same?target.s.title:'')
      if(id===target.s.sessionId&&title===target.s.title)return
      if(row.blank)openedDrafts.add('s:'+id+projectKey(current))
      selection.set({...target,s:{...(same?target.s:{}),...row,title}})
    }
    catalog.subscribe(refreshSelection)
    function observeSession(target,id){
      if(!realSessionId(id)||selection.get()?.nav!==target.nav||!epochOK(target.p))return
      if(target.s.sessionId&&target.s.sessionId!==id)return
      if(reported?.nav===target.nav&&reported.id===id)return
      reported={nav:target.nav,id}
      refreshSelection()
    }
    // A visit can update selection only. Do not navigate again or resolve
    // the previous task's notification on a different native session.
    function observeVisit(ctx,request,url){
      const visit=/^#dsh-visit\/([a-f0-9-]{36})\/([1-9][0-9]{0,8})\/([^/]+)$/u.exec(url.hash)
      if(!visit||url.origin!==request.origin||url.pathname!=='/'||url.search||!realSessionId(request.visited)||
          visit[1]!==request.channel||!realSessionId(visit[3])||Number(visit[2])<=(request.sequence||0))return
      const {target}=request
      if(selection.get()?.nav!==target.nav||!inPanel(ctx)||!epochOK(target.p))return
      request.sequence=Number(visit[2])
      reported={nav:target.nav,id:visit[3],confirmed:true,follow:true}
      refreshSelection()
    }
    const inPanel=ctx=>ctx.layout.panelInfo.getSnapshot().activePanelId===nativePanel
    function openChrome(url){
      void call({action:'external',url}).catch(()=>problem.set('无法打开 Google Chrome，请检查应用是否可用。'))
    }
    async function confirmLocalVisit(ctx,next){
      for(let i=0;i<140;i++){
        const current=selection.get()
        if(current?.nav!==next.nav)return
        const id=current.s.sessionId
        if(id&&document.querySelector('[data-conversation-session]')?.dataset.conversationSession===id&&
            ctx.layout.panelInfo.getSnapshot().activePanelId===null&&workspace(ctx,current.p)?.sessionIds.includes(id)){
          confirmVisit(current.p,current.s)
          if(next.s.selectedEvent)focusTaskEvent(id,next.s.selectedEvent)
          if(next.s.locator)void revealSearchHit(ctx,next,()=>selection.get()?.nav===next.nav&&!inPanel(ctx))
          return
        }
        if(!id&&current.s.entryKey&&preview.get()===next&&inPanel(ctx)&&document.querySelector('.dt-preview')){
          confirmVisit(current.p,current.s)
          return
        }
        await sleep(100)
      }
      if(selection.get()?.nav===next.nav)problem.set('未能确认会话已打开，已保留提醒。')
    }
    function navigate(ctx,p,s){
      if(p.status!=='ready')return
      const next=resolveFrame(p,s)
      const valid=()=>selection.get()===next
      problem.set('')
      selection.set(next)
      if(local(p)){
        next.opened=id=>{if(valid())selection.set({...next,s:{...s,sessionId:id}})}
        openTarget(ctx,next,valid).then(()=>confirmLocalVisit(ctx,next)).catch(()=>{
          if(selection.get()?.nav===next.nav)problem.set('工作区暂不可用，请刷新后重试。')
        })
      }else{
        try{localStorage.setItem(recentRemoteKey,p.profile)}catch{}
        // Reordering keyed webviews detaches the previous Electron guest. Keep
        // the mount order stable when going from one remote back to another.
        const slots=frames.get().slice()
        const index=slots.findIndex(x=>x.p.host===p.host&&x.p.profile===p.profile)
        if(index<0)slots.push(next)
        else slots[index]=next
        frames.set(slots)
        ctx.layout.selectPanel(nativePanel)
      }
    }
    function Main({ctx}){
      const next=selection.use(),pending=preview.use()
      if(!next||local(next.p))return showPreview(ctx,pending)
      return h('div',{className:'dt-main','data-tree-host':next.p.host},
        h('div',{className:'dt-head'},h('strong',null,next.p.host),
          h('span',null,next.p.primary?'':next.p.title),h('span',null,next.s.title||(next.s.blank||!next.s.sessionId?'新会话':'未命名会话'))),
        h('div',{'data-tree-frame-area':'',style:{flex:1,minHeight:0}}))
    }
    function HostView({ctx,intent,active}){
      const container=useRef(null),current=useRef(null),send=useRef(null)
      const [status,setStatus]=useState('正在连接工作区…')
      const [retry,again]=useState(0)
      const {p}=intent
      const bridge=window.dshDesktop.browser
      const key=frameId(p)
      // Mount the native guest once per active profile, outside the keyed main slot.
      // Layout switches hide it without unloading its native drafts or attachment state.
      useLayoutEffect(()=>{
        if(!active)return
        const region=container.current
        let observer,raf,disposed=false
        function position(){
          if(disposed)return
          const panel=document.querySelector('[data-tree-frame-area]')
          if(!panel){region.style.visibility='hidden';raf=requestAnimationFrame(position);return}
          const {left,top,width,height}=panel.getBoundingClientRect()
          Object.assign(region.style,{visibility:width>0&&height>0?'visible':'hidden',left:left+'px',top:top+'px',width:width+'px',height:height+'px'})
          if(!observer){observer=new ResizeObserver(position);observer.observe(panel)}
        }
        position()
        window.addEventListener('resize',position)
        return ()=>{disposed=true;container.current.style.visibility='hidden';cancelAnimationFrame(raf);observer?.disconnect();window.removeEventListener('resize',position)}
      },[active,key])
      useEffect(()=>{
        let stopFonts,disposed=false,reservation,web,attached=false,ready=false,request,seq=0,timer
        const mount=container.current.querySelector('.dt-mount')
        const timeout=()=>{
          clearTimeout(timer)
          timer=setTimeout(()=>{if(!disposed)setStatus('无法打开指定会话，请重试。')},55000)
        }
        const release=()=>{if(reservation){bridge.release(reservation.lease).catch(()=>{});reservation=null}}
        const failed=()=>{clearTimeout(timer);if(!disposed)setStatus('连接中断或工作区不匹配，请重试。')}
        const navigateGuest=async()=>{
          if(disposed||!attached||!current.current)return
          const target=current.current,v=++seq
          if(!epochOK(target.p))return failed()
          setStatus('正在打开会话…');timeout()
          try{
            const result=await call({action:'frame',...route(target.p),reuse:ready})
            if(disposed||seq!==v||current.current!==target||!epochOK(target.p))return
            if(!/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(result.origin)||!/^[\da-f-]{36}$/.test(result.channel))throw Error()
            request={...result,target}
            if(ready)routeGuest()
            else{
              if(!/^http:\/\/127\.0\.0\.1:\d{4,5}\/open\/[\da-f-]+$/.test(result.src))throw Error()
              await web.loadURL(result.src)
            }
          }catch{if(v===seq)failed()}
        }
        function routeGuest(){
          if(!request||disposed||request.target!==current.current||!epochOK(request.target.p))return
          const url=new URL(web.getURL())
          if(url.origin!==request.origin||url.pathname!=='/'||url.search)return failed()
          const {sessionId,entryKey}=request.target.s
          const value=sessionId?{sessionId}:entryKey?{entryKey}:{create:true}
          if(request.target.s.selectedEvent)value.selectedEvent=request.target.s.selectedEvent
          if(request.target.s.locator&&searchToken(request.target.s.locator))value.locator=request.target.s.locator
          value.replyIdentity=true
          value.followMain=true
          const dest=request.origin+'/#dsh-tree/'+request.channel+'/'+encodeURIComponent(JSON.stringify(value))
          void web.loadURL(dest).catch(()=>{if(request?.target===current.current)failed()})
        }
        // Only the guest plugin talks to its own workspace controller. No script injection.
        let lastLink
        function observe(){
          if(!request||disposed||!ready)return
          const url=new URL(web.getURL())
          if(url.origin!==request.origin)return failed()
          if(request.target!==current.current)return
          if(url.hash.startsWith('#dsh-visit/'))return observeVisit(ctx,request,url)
          const relay=/^#dsh-link\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/([^/]{1,24576})$/u.exec(url.hash)
          if(relay&&url.pathname==='/'&&!url.search&&relay[1]===request.channel&&relay[2]!==lastLink&&
              selection.get()?.nav===request.target.nav&&inPanel(ctx)&&epochOK(request.target.p)){
            lastLink=relay[2]
            try{
              const href=webAddress(decodeURIComponent(relay[3]))
              if(href)openChrome(href)
            }catch{}
            return
          }
          const opened='#dsh-open/'+request.channel
          if(url.pathname==='/'&&!url.search&&(url.hash===opened||url.hash.startsWith(opened+'/'))){
            const id=url.hash.slice(opened.length+1)
            if(!id&&request.visited!==undefined)return
            if((id&&!realSessionId(id))||(request.target.s.sessionId&&request.target.s.sessionId!==id))return failed()
            clearTimeout(timer);setStatus('')
            if(selection.get()?.nav!==request.target.nav||!inPanel(ctx)||!epochOK(request.target.p)||request.visited===id)return
            request.visited=id
            if(id)observeSession(request.target,id)
            else if(request.target.s.entryKey)confirmVisit(request.target.p,request.target.s)
          }else if(url.hash==='#dsh-failed/'+request.channel)failed()
        }
        timeout()
        void (async()=>{
          const value=await bridge.acquire(browserWorkspace(p))
          reservation=value
          if(disposed){release();return}
          web=projectWebview(value)
          web.setAttribute('aria-label',p.host+' 远端会话')
          web.addEventListener('dom-ready',()=>{
            if(disposed)return
            if(!attached){attached=true;void navigateGuest();return}
            if(!ready&&request){
              const currentUrl=new URL(web.getURL())
              if(currentUrl.origin===request.origin&&currentUrl.pathname==='/'&&!currentUrl.search){
                ready=true
                stopFonts=syncGuestFonts(web,()=>{
                  if(disposed||!request||!epochOK(request.target.p))return false
                  const current=new URL(web.getURL())
                  return current.origin===request.origin&&current.pathname==='/'&&!current.search
                })
                routeGuest()
              }
            }
          })
          web.addEventListener('did-navigate-in-page',observe)
          web.addEventListener('did-navigate',()=>{if(ready)observe()})
          web.addEventListener('did-fail-load',e=>{if(e.isMainFrame&&e.errorCode!==-3)failed()})
          web.addEventListener('render-process-gone',failed)
          send.current=navigateGuest
          mount.append(web)
        })().catch(failed)
        return ()=>{disposed=true;clearTimeout(timer);seq++;send.current=null;stopFonts?.();web?.remove();release()}
      },[key,retry])
      useLayoutEffect(()=>{
        current.current=intent
        setStatus('正在打开会话…')
        void send.current?.()
      },[intent.nav])
      const online=epochOK(p)
      const message=online?status:'远端连接已中断。恢复后请重新选择会话。'
      return h('div',{className:'dt-guest',ref:container,'data-tree-profile':p.profile,'aria-hidden':!active,
          style:{visibility:'hidden',display:active?'block':'none'}},
        h('div',{className:'dt-mount',style:{visibility:message?'hidden':'inherit'}}),
        message?h('div',{className:'dt-load',role:'status'},message,
          online&&message.includes('重试')?button('重新连接',()=>{setStatus('正在连接…');again(n=>n+1)}):null):null)
    }
    function GuestLayer({ctx,usePanelInfo}){
      const mounted=frames.use(),target=selection.use(),panel=usePanelInfo(x=>x.activePanelId)
      catalog.use()
      return h('div',{className:'dt-views'},mounted.map(intent=>h(HostView,{key:frameId(intent.p),intent,ctx,
        active:target?.nav===intent.nav&&panel===nativePanel})))
    }
