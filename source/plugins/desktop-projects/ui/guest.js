    // An approved Electron guest has no Node API. Only a navigation intent can cross
    // the fragment boundary. Sending and approval remain inside the owning Host.
    async function openRemoteAccount(valid){
      // This is the remote DSH renderer. Use the normal settings launcher and
      // select its account section. Never start login, sign out or read account data.
      const find=async lookup=>{
        for(let n=0;n<35&&valid();n++){
          const node=lookup()
          if(node)return node
          await sleep(75)
        }
        throw Error('远端账号设置不可用。')
      }
      const panel=()=>document.querySelector('[data-shortcut-modal="settings"]')
      // Ignore the localized keyboard shortcut and decorative icon.
      const named=(node,labels)=>labels.includes(node.textContent.trim())||
        [...node.querySelectorAll(':scope > span:not([aria-hidden="true"])')].some(s=>labels.includes(s.textContent.trim()))
      if(!panel()){
        const launcher=await find(()=>document.querySelector('button[aria-label="账号菜单"],button[aria-label="Account menu"]'))
        if(launcher.getAttribute('aria-expanded')!=='true')launcher.click()
        const settings=await find(()=>[...document.querySelectorAll('[role="menuitem"],[role="menu"] button')].find(
          item=>item.offsetWidth&&named(item,['设置','Settings'])))
        settings.click()
      }
      const account=()=>[...panel()?.querySelectorAll('nav button')||[]].find(
        item=>named(item,['账号与余额','账号','Account','Account and balance']))
      const item=await find(account)
      if(item.getAttribute('aria-current')!=='true')item.click()
      await find(()=>account()?.getAttribute('aria-current')==='true')
    }
    // The renderer may open another native task without a tree click. Only
    // acknowledge the actual, mounted main view in this paired workspace.
    function followMain(ctx,p,initial,valid,report){
      const sessions=ctx.get('sessions').list,spaces=ctx.get('workspaces').list
      let seen=initial,serial=0,timer,stopped=false
      function sync(attempt=0){
        clearTimeout(timer)
        if(stopped||!valid()||document.hidden)return
        const list=sessions.getSnapshot(),projects=spaces.getSnapshot()
        if(list.phase!=='ready'||projects.phase!=='ready')return
        const current=Object.values(list.byId).filter(s=>s.retainedBy?.mainView>0)
        if(current.length!==1)return
        const id=current[0].id
        if(id===seen||!realSessionId(id)||projects.archivedSessionIds?.includes(id)||
            !workspace(ctx,p)?.sessionIds.includes(id)||projects.items.filter(w=>w.sessionIds.includes(id)).length!==1)return
        const views=[...document.querySelectorAll('[data-conversation-session]')].filter(node=>node.getClientRects().length)
        if(views.length===1&&views[0].dataset.conversationSession===id){
          seen=id
          report(id,++serial)
        }else if(attempt<80)timer=setTimeout(()=>sync(attempt+1),100)
      }
      const update=()=>sync()
      const release=[sessions.subscribe(update),spaces.subscribe(update)]
      document.addEventListener('visibilitychange',update)
      window.addEventListener('hashchange',update)
      window.addEventListener('focus',update)
      update()
      return ()=>{
        stopped=true
        clearTimeout(timer)
        for(const off of release)off()
        document.removeEventListener('visibilitychange',update)
        window.removeEventListener('hashchange',update)
        window.removeEventListener('focus',update)
      }
    }
    // A hidden renderer can throttle timers to whole seconds. An active
    // navigation waits on the actual controller changes and DOM commit.
    async function waitForGuest(ready,subscribe,signal,ms){
      signal.throwIfAborted()
      if(ready())return
      let off,timer,abort
      try{
        await new Promise((resolve,reject)=>{
          abort=()=>reject(signal.reason)
          signal.addEventListener('abort',abort,{once:true})
          timer=setTimeout(()=>reject(Error('Remote view timed out')),ms)
          const check=()=>{try{if(ready())resolve()}catch(e){reject(e)}}
          off=subscribe(check)
          check()
        })
      }finally{
        clearTimeout(timer)
        signal.removeEventListener('abort',abort)
        off?.()
      }
    }
    function waitForLists(ctx,signal){
      const spaces=ctx.get('workspaces').list,sessions=ctx.get('sessions').list
      return waitForGuest(()=>spaces.getSnapshot().phase==='ready'&&sessions.getSnapshot().phase==='ready'&&
        ctx.get('uiWorkspace'),check=>{
          const stop=spaces.subscribe(check)
          try{
            const off=sessions.subscribe(check)
            return ()=>{off();stop()}
          }catch(e){stop();throw e}
        },signal,20000)
    }
    // A parked document has authenticated and subscribed to both lists. It
    // must not select a conversation, issue a visit or consume a pairing.
    async function parkGuest(ctx,standby,signal,setHash){
      const channel=standby.channel
      const unchanged=()=>!signal.aborted&&location.hash==='#dsh-standby/'+channel
      try{
        await waitForLists(ctx,signal)
        if(!unchanged())return
        // Supersede the native restoration before we allow foreground
        // operations. A later list refresh must not retry it in the background.
        ctx.layout.beginNavigation()
        setHash('dsh-parked/'+channel)
      }catch{if(unchanged())setHash('dsh-failed/'+channel)}
    }
    function guest(ctx){
      installTypography(ctx)
      installEdit(ctx)
      let navigation,live=true,lastChannel,unfollow
      let standby=globalThis.__DSH_TRANSPORT__?.projectStandby
      const css=document.createElement('style')
      const setHash=value=>{location.replace(location.pathname+'#'+value)}
      const enter=async()=>{
        const m=/^#dsh-tree\/([a-f0-9-]{36})\/(.{1,12288})$/.exec(location.hash)
        if(!m||lastChannel===m[1])return
        unfollow?.()
        unfollow=undefined
        lastChannel=m[1]
        navigation?.abort()
        navigation=new AbortController()
        const {signal}=navigation,valid=()=>live&&!signal.aborted
        try{
          const p=await post(guestApi,{action:'take',channel:m[1]},AbortSignal.any([signal,AbortSignal.timeout(20000)]))
          const requested=JSON.parse(decodeURIComponent(m[2]))
          if(!valid())return
          if(!p.workspaceId||!p.projectId)throw Error('Missing workspace identity')
          const s={}
          const standalone=['workspace','account'].includes(requested.window)
          if(standalone){
            if(Object.keys(requested).length!==1)throw Error('Unexpected window intent')
          }else if(typeof requested.sessionId==='string'&&requested.sessionId)s.sessionId=requested.sessionId
          else if(typeof requested.entryKey==='string'&&requested.entryKey){
            let cursor,found
            const seen=new Set()
            do{
              if(!valid())return
              const page=await post(endpoint,{action:'list',projectId:p.projectId,cursor,limit:50},
                AbortSignal.any([signal,AbortSignal.timeout(60000)]))
              found=page.entries.find(x=>x.entryKey===requested.entryKey)
              cursor=page.nextCursor
              if(cursor&&seen.has(cursor))throw Error('Invalid history cursor')
              seen.add(cursor)
            }while(!found&&cursor)
            if(!found||found.taskRole==='side')throw Error('History entry absent')
            Object.assign(s,found)
            if(found.ownerSessionId)s.readonly=true
          }else if(requested.create!==true)throw Error('Unknown target')
          // DOM-ready precedes the host's workspace and session restoration.
          // Wait on the same two controller phases as DSH's own navigator.
          await waitForLists(ctx,signal)
          if(!valid())return
          if(standby){
            await requireScope(ctx,p,s.sessionId)
            if(!valid())return
            standby.release()
            standby=undefined
          }
          if(standalone){
            const workspace=await requireScope(ctx,p)
            if(!valid())return
            delete document.documentElement.dataset.treeGuest
            if(requested.window==='account'){
              await openRemoteAccount(valid)
              if(valid())setHash('dsh-window/'+m[1])
              return
            }
            // Opening the same project again must not discard a user's draft
            // or move an approval into a different project.
            const current=document.querySelector('[data-conversation-session]')?.dataset.conversationSession
            const spaces=ctx.get('workspaces').list.getSnapshot()
            const list=ctx.get('sessions').list.getSnapshot()
            const active=workspace.sessionIds.filter(id=>list.byId[id]&&!spaces.archivedSessionIds?.includes(id))
            s.sessionId=active.includes(current)?current:active.sort((a,b)=>
              normalTime(list.byId[b].updatedAt)-normalTime(list.byId[a].updatedAt))[0]
          }
          if(!standalone&&requested.locator&&searchToken(requested.locator))s.locator=requested.locator
          let selected=s.sessionId,confirmed=false
          const report=()=>{
            if(!valid())return
            const suffix=!standalone&&requested.replyIdentity&&realSessionId(selected)?'/'+selected:''
            setHash((standalone?'dsh-window/':'dsh-open/')+m[1]+suffix)
          }
          await openTarget(ctx,{p,s,opened:id=>{
            selected=id
            if(confirmed)report() // initial send from a native history preview
          }},valid)
          await waitForGuest(()=>selected?
            document.querySelector('[data-conversation-session]')?.dataset.conversationSession===selected:
            Boolean(document.querySelector('.dt-preview')),check=>{
              const observer=new MutationObserver(check)
              observer.observe(document.body,{subtree:true,childList:true,attributes:true,
                attributeFilter:['data-conversation-session','class']})
              return ()=>observer.disconnect()
            },signal,14000)
          if(!valid())return
          if(selected&&!workspace(ctx,p)?.sessionIds.includes(selected))throw Error('Workspace changed')
          confirmed=true
          report()
          if(valid()&&!standalone&&requested.replyIdentity===true&&requested.followMain===true&&realSessionId(selected)){
            const paired=()=>valid()&&[ '#dsh-open/'+m[1], '#dsh-visit/'+m[1] ].some(prefix=>
              location.hash===prefix||location.hash.startsWith(prefix+'/'))
            unfollow=followMain(ctx,p,selected,paired,(id,n)=>setHash('dsh-visit/'+m[1]+'/'+n+'/'+id))
          }
          if(valid()&&s.sessionId&&requested.selectedEvent)focusTaskEvent(s.sessionId,requested.selectedEvent)
          if(valid()&&s.sessionId&&s.locator)void revealSearchHit(ctx,{p,s},valid)
        }catch{if(valid())setHash('dsh-failed/'+m[1])}
      }
      ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:nativePanel,inject:()=>({})},()=>showPreview(ctx,preview.use())))
      ctx.effect(()=>{
        css.textContent=editStyle+previewStyle+
          'html[data-tree-guest] div:has(>[data-shell-overlay])>div:has([data-sidebar-scrollport]),'+
          'html[data-tree-guest] [data-shell-leading],html[data-tree-guest] [data-sidebar-mask],'+
          'html[data-tree-guest] [data-side="sidebar"],html[data-tree-guest] [data-side="left"]{display:none!important}'+
          'html[data-tree-guest] div:has(>[data-shell-overlay])>div:has(>[data-global-panel]),'+
          'html[data-tree-guest] div:has(>[data-shell-overlay])>div:has([data-conversation-session],[data-global-panel]){grid-column:1/3!important;min-width:0}'+
          'html[data-tree-guest] div:has(>[data-shell-overlay])>div:first-of-type:not(:has([data-conversation-session],[data-global-panel])){display:none!important}'
        document.head.append(css)
        const activate=()=>{
          if(location.hash.startsWith('#dsh-tree/'))void enter()
          if(/^#dsh-open\//.test(location.hash))document.documentElement.dataset.treeGuest='1'
        }
        const detach=listenLinks(href=>{
          if(!live||!lastChannel||!['#dsh-open/'+lastChannel,'#dsh-link/'+lastChannel+'/','#dsh-visit/'+lastChannel+'/'].some(value=>location.hash.startsWith(value)))return false
          const relay='dsh-link/'+lastChannel+'/'+crypto.randomUUID()+'/'+encodeURIComponent(href)
          setHash(relay)
          setTimeout(()=>{if(live&&location.hash==='#'+relay)setHash('dsh-open/'+lastChannel)},350)
        })
        if(standby&&location.hash==='#dsh-standby/'+standby.channel){
          navigation=new AbortController()
          void parkGuest(ctx,standby,navigation.signal,setHash)
        }
        window.addEventListener('hashchange',activate)
        activate()
        return ()=>{live=false;navigation?.abort();unfollow?.();detach();window.removeEventListener('hashchange',activate);css.remove();delete document.documentElement.dataset.treeGuest}
      },'navigation for paired desktop')
    }
