    const base={background:'none',border:0,color:'inherit',borderRadius:8,padding:'8px 10px',cursor:'pointer',font:'inherit',textAlign:'left'}
    const button=(title,onClick,props={})=>h('button',{type:'button',style:base,onClick,...props},title)
    async function call(data){
      const r=await fetch('/api/dsh-desktop-projects',{method:'POST',credentials:'same-origin',cache:'no-store',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
      if(!r.ok)throw Error('Unavailable')
      return r.json()
    }
    function MenuBox({name,anchor,close,children}){
      const ref=useRef(null)
      useLayoutEffect(()=>{
        const menu=ref.current
        menu.showModal()
        const place=()=>{
          const bounds=menu.getBoundingClientRect()
          menu.style.left=Math.max(6,Math.min(anchor.x,window.innerWidth-bounds.width-8))+'px'
          menu.style.top=Math.max(6,Math.min(anchor.y,window.innerHeight-bounds.height-8))+'px'
        }
        place()
        const observer=new ResizeObserver(place)
        observer.observe(menu)
        window.addEventListener('resize',place)
        menu.querySelector('input,button:enabled')?.focus()
        return ()=>{observer.disconnect();window.removeEventListener('resize',place);menu.close()}
      },[])
      function move(event){
        if(event.target.tagName==='INPUT'||!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return
        event.preventDefault()
        const buttons=[...ref.current.querySelectorAll('button:enabled')]
        const pos=buttons.indexOf(document.activeElement)
        const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:
          (pos+buttons.length+(event.key==='ArrowDown'?1:-1))%buttons.length
        buttons[next]?.focus()
      }
      return h('dialog',{ref,onKeyDown:move,role:'menu','aria-label':name,className:'dt-context',
        onCancel:close,onClick:e=>{if(e.target===ref.current)close()}},
        h('small',null,name),children)
    }
    const menuAction=(title,fn,disabled=false)=>h('button',{key:title,type:'button',role:'menuitem',disabled,onClick:fn},title)
    function moveProject(projects,p,step){
      const keys=projects.map(projectKey)
      const index=keys.indexOf(projectKey(p)),next=index+step
      if(index<0||next<0||next>=keys.length)return
      keys.splice(next,0,...keys.splice(index,1))
      saveShelf({projects:keys})
    }
    function ProjectMenu({p,anchor,close,run,siblings=[]}){
      const index=siblings.indexOf(p)
      const move=step=>{moveProject(siblings,p,step);close()}
      return h(MenuBox,{name:caption(p)+' 项目菜单',anchor,close},
        !local(p)&&[['workspace','在独立窗口中打开'],['account','远端账号设置']].map(([page,label])=>
          h('button',{type:'button',role:'menuitem',key:page,'data-tree-window':page,onClick:()=>{close();void run(page)}},label)),
        p.primary&&menuAction('上移项目',()=>move(-1),index<=0),
        p.primary&&menuAction('下移项目',()=>move(1),index===siblings.length-1),
        p.primary&&menuAction('恢复默认顺序',()=>{saveShelf({projects:[]});close()}))
    }
    function visibleTasks(p,rows){
      return rows.filter(s=>{
        const meta=taskMeta(p,s)
        // A presentation preference must never hide a live request.
        return (!meta.archived&&!meta.test)||s.pending||s.reply||s.recovery||s.facts?.scheduled||s.pulse?.kind==='plan'
      }).sort((a,b)=>Number(!!taskMeta(p,b).pinned)-Number(!!taskMeta(p,a).pinned))
    }
    function setRead(p,s,read){
      if(read)markRead(p,s)
      updateTask(p,s,{unread:!read,read:read&&readStamp(s)})
    }
    function taskLink(p,s){
      return 'dsh-task://open/'+encodeURIComponent(lineKey(p,s))
    }
    function parseTaskLink(link,projects){
      if(typeof link!=='string'||link.length>3000||!link.startsWith('dsh-task://open/'))return
      try{
        const parts=JSON.parse(decodeURIComponent(link.slice('dsh-task://open/'.length)))
        if(!Array.isArray(parts)||parts.length!==6)return
        const [kind,id]=parts.slice(4)
        if(typeof id!=='string'||(kind==='session'?!realSessionId(id):kind!=='entry'||!/^([a-f0-9]{64})$/.test(id)))return
        const p=projects.find(item=>item.status==='ready'&&projectKey(item)===JSON.stringify(parts.slice(0,4)))
        if(!p)return
        if(kind==='entry')return {p,entryKey:id}
        const s=p.sessions.find(item=>item.sessionId===id)
        if(s)return {p,s}
      }catch{}
    }
    async function nativeTasks(p,signal){
      return allPages(cursor=>{
        const request={action:'list',cursor,limit:50,projectId:p.projectId}
        return local(p)?post(endpoint,request,signal):post('/api/dsh-desktop-projects',{action:'history',...route(p),request},signal)
      })
    }
    async function followLink(link,projects,signal){
      const parsed=parseTaskLink(link.trim(),projects())
      if(!parsed)throw Error('链接无效，或目标工作区、会话已不可用。')
      if(parsed.s)return parsed
      const {p,entryKey}=parsed
      const entries=await nativeTasks(p,signal)
      signal.throwIfAborted()
      const current=projects().find(item=>projectKey(item)===projectKey(p)&&item.generation===p.generation&&item.status==='ready')
      const entry=entries.find(row=>row.entryKey===entryKey&&row.taskRole!=='side')
      if(!current||current.path!==p.path||!entry)throw Error('目录已变化，无法确认链接归属。')
      const s=mergeSessions(current,[entry]).find(row=>row.entryKey===entryKey)
      if(!s)throw Error('原记录已不可见。')
      return {p:current,s}
    }
    function TaskMenu({p,s,anchor,close,notify}){
      const [mode,set]=useState('actions'),[name,edit]=useState(taskTitle(p,s))
      const meta=taskMeta(p,s),unread=taskUnread(p,s)
      const toggle=key=>{updateTask(p,s,{[key]:!meta[key]});close()}
      const copy=async()=>{
        try{await navigator.clipboard.writeText(taskLink(p,s));close();notify('已复制任务链接，在任务管理中粘贴打开。')}
        catch{set('copy')}
      }
      return h(MenuBox,{name:taskTitle(p,s),anchor,close},
        mode==='copy'?h('div',null,h('small',null,'选中并复制链接'),h('input',{readOnly:true,value:taskLink(p,s),
          onFocus:e=>e.target.select(),'aria-label':'任务链接'}),menuAction('完成',close)):
        mode==='rename'?h('form',{onSubmit:e=>{e.preventDefault();updateTask(p,s,{alias:name.trim()});close()}},
          h('input',{value:name,maxLength:100,autoFocus:true,'aria-label':'任务名称',placeholder:'留空恢复原名',
            onChange:e=>edit(e.target.value),onFocus:e=>e.target.select()}),
          menuAction('恢复原名',()=>{updateTask(p,s,{alias:''});close()}),
          h('button',{type:'submit'},'保存名称')):
        [menuAction(meta.pinned?'取消置顶':'置顶',()=>toggle('pinned')),
         menuAction(meta.favorite?'取消收藏':'收藏',()=>toggle('favorite')),
         menuAction('重命名',()=>set('rename')),
         menuAction(unread?'标记已读':'标记未读',()=>{setRead(p,s,unread);close()}),
         menuAction('复制任务链接',copy),
         menuAction(meta.test?'移出测试分组':'移到测试分组',()=>toggle('test'),p.hiddenValidation),
         menuAction(meta.archived?'取消归档':'在本机归档',()=>toggle('archived')),
         h('small',{key:'scope'},'仅限本机，不改原始会话')])
    }
    function TaskManager({projects,jump}){
      const [open,toggle]=useState(false)
      return [h('button',{key:'manage',type:'button',title:'管理任务、分组和链接','aria-label':'任务管理',onClick:()=>toggle(true)},'管理'),
        open&&h(ManageTasks,{key:'tasks',projects,jump,close:()=>toggle(false)})]
    }
    function ManageTasks({projects,jump,close}){
      const ref=useRef(null),latest=useRef(projects),controller=useRef(null)
      latest.current=projects
      const [group,select]=useState('recent'),[link,edit]=useState(''),[notice,notify]=useState('')
      const [menu,show]=useState(null),[dirs,save]=useState(new Map()),[project,pick]=useState('')
      const [loading,busy]=useState(false)
      useLayoutEffect(()=>{
        const dialog=ref.current
        dialog.showModal()
        return ()=>{controller.current?.abort();dialog.close()}
      },[])
      // Only request provider directories for projects where the user has
      // previously organized or visited a native preview. Recheck on each open.
      const generation=JSON.stringify(projects.map(p=>[projectKey(p),p.status,p.generation]))
      useEffect(()=>{
        const job=new AbortController()
        for(const p of projects){
          if(p.status!=='ready'||!p.projectId)continue
          const prefix=JSON.stringify([...scope(p),'entry']).slice(0,-1)+','
          if(![...shelf.get().tasks.keys()].some(k=>k.startsWith(prefix)))continue
          nativeTasks(p,job.signal).then(entries=>{
            if(!job.signal.aborted)save(prev=>new Map(prev).set(projectKey(p),{entries,generation:p.generation}))
          }).catch(()=>{if(!job.signal.aborted)notify('部分原生目录读取失败，请检查连接。')})
        }
        return ()=>job.abort()
      },[generation])
      const go=(p,s)=>{close();jump(p,s)}
      async function open(e){
        e.preventDefault()
        if(loading)return
        notify('');busy(true)
        const job=controller.current=new AbortController()
        try{
          const target=await followLink(link,()=>latest.current,job.signal)
          if(!job.signal.aborted)go(target.p,target.s)
        }catch(err){if(!job.signal.aborted)notify(err.message)}
        finally{if(!job.signal.aborted)busy(false)}
      }
      const rows=[]
      for(const p of projects){
        if(p.status!=='ready'||project&&project!==projectKey(p))continue
        const dir=dirs.get(projectKey(p))
        const merged=mergeSessions(p,dir&&dir.generation===p.generation?dir.entries:[])
        for(const s of merged){
          const meta=taskMeta(p,s),test=!!(meta.test||p.hiddenValidation)
          if(group==='test'?!test:group==='archived'?!meta.archived:test||meta.archived)continue
          if(group==='unread'?!taskUnread(p,s):group==='recent'?!meta.visited:
            group==='favorite'?!meta.favorite:group==='pinned'?!meta.pinned:false)continue
          rows.push({p,s,meta})
        }
      }
      rows.sort((a,b)=>group==='recent'?b.meta.visited-a.meta.visited:taskTime(b.s)-taskTime(a.s))
      const anchor=menu&&rows.find(r=>lineKey(r.p,r.s)===menu.key&&r.p.generation===menu.generation)
      return h('dialog',{className:'dt-find',ref,'aria-label':'任务管理',onCancel:close,onClick:e=>{if(e.target===ref.current)close()}},
        h('div',null,h('header',null,h('strong',null,'任务管理'),h('button',{onClick:close},'关闭')),
          h('form',{onSubmit:open},h('input',{type:'text',maxLength:3000,placeholder:'粘贴任务链接，回到原会话','aria-label':'任务链接',value:link,onChange:e=>edit(e.target.value)}),
            h('button',{className:'dt-primary',disabled:loading||!link.trim()},loading?'正在核对…':'打开链接')),
          h('div',{className:'dt-filters'},
            h('select',{'aria-label':'任务分组',value:group,onChange:e=>select(e.target.value)},
              Object.entries({recent:'最近访问',favorite:'收藏',pinned:'置顶',unread:'未读',archived:'本机归档',test:'测试',all:'全部任务'}).map(([id,label])=>h('option',{key:id,value:id},label))),
            h('select',{'aria-label':'项目',value:project,onChange:e=>pick(e.target.value)},
              h('option',{value:''},'已连接项目'),projects.filter(p=>p.status==='ready').map(p=>h('option',{key:projectKey(p),value:projectKey(p)},caption(p))))),
          h('div',{className:'dt-note'},notice||'右键任务或点「更多」整理。仅更改本机显示，不影响任务运行。'),
          h('div',{className:'dt-results'},rows.length?rows.map(({p,s,meta})=>{
            const key=lineKey(p,s),title=taskTitle(p,s)
            const context=e=>{
              e.preventDefault()
              const box=e.currentTarget.getBoundingClientRect()
              show({key,generation:p.generation,x:e.clientX||box.left,y:e.clientY||box.bottom})
            }
            return h('div',{className:'dt-manage',key,onContextMenu:context},
              h('button',{className:'dt-hit',onClick:()=>go(p,s)},
                h('span',null,meta.favorite?'★ ':'',title),h('small',null,caption(p)),
                h('small',null,[meta.pinned?'已置顶':'',vendorLabel(s),taskUnread(p,s)?'未读':'',meta.alias&&s.title].filter(Boolean).join(' · ')),
                h('small',null,dayText(group==='recent'?meta.visited:taskTime(s)))),
              h('button',{'aria-label':title+' 更多',onClick:context},'更多'))
          }):h('div',{className:'dt-empty'},'此分组暂无任务')),
          h('footer',null,rows.length+' 项',h('small',null,'未连接项目暂不显示'))),
        anchor&&h(TaskMenu,{...anchor,anchor:menu,close:()=>show(null),notify}))
    }
