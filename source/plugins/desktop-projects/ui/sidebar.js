    // Only local organization preferences and compact incident metadata survive
    // a restart. Never persist transcripts, original names, prompts or tickets.
    const shelfKey='dsh.task-shelf.v1'
    function readShelf(){
      try{
        const data=JSON.parse(localStorage.getItem(shelfKey))
        const pairs=items=>Array.isArray(items)&&items.every(row=>Array.isArray(row)&&
          typeof row[0]==='string'&&row[1]&&typeof row[1]==='object')
        if(pairs(data?.tasks)&&pairs(data.issues)&&Array.isArray(data.projects))
          return {tasks:new Map(data.tasks),issues:new Map(data.issues),projects:data.projects}
      }catch{}
      return {tasks:new Map(),issues:new Map(),projects:[]}
    }
    const shelf=observable(readShelf())
    function saveShelf(changes){
      const next={...shelf.get(),...changes}
      try{
        localStorage.setItem(shelfKey,JSON.stringify({...next,tasks:[...next.tasks],issues:[...next.issues]}))
      }catch{
        if(typeof localStorage!=='undefined')problem.set('无法保存本机设置。更改只保留到本次窗口关闭。')
      }
      shelf.set(next)
    }
    const taskKey=(p,s)=>JSON.stringify([...scope(p),s.sessionId])
    const taskMeta=(p,s)=>shelf.get().tasks.get(lineKey(p,s))||{}
    const taskTitle=(p,s)=>taskMeta(p,s).alias||s.title||(s.blank?'新会话':'未命名会话')
    function updateTask(p,s,change){
      const tasks=new Map(shelf.get().tasks),key=lineKey(p,s)
      const record={...tasks.get(key),...change}
      for(const k of Object.keys(record))if(!record[k])delete record[k]
      if(Object.keys(record).length)tasks.set(key,record)
      else tasks.delete(key)
      saveShelf({tasks})
    }
    const readyProjects=new Set(),seenTasks=new Map(),blueTasks=observable(new Map()),banners=observable([])
    const hints={submission:'发送待核对',done:'任务已完成',plan:'计划待确认',approval:'待审批',question:'待回复',failed:'任务失败',unknown:'回执待核实',blocked:'接手受阻',scheduled:'自动派发待核实',unread:'未读'}
    // Opening the conversation acknowledges terminal main alerts only.
    // A receipt must have an end from the same Host turn. Its native proof,
    // side requests, submissions, questions, plans and schedules stay intact.
    const visitEvent=e=>e.lane==='main'&&['done','failed'].includes(e.kind)||
      e.lane==='receipt'&&e.kind==='unknown'&&Number.isSafeInteger(e.sourceSeq)
    const confirmedReads=new Set()
    const hasRead=e=>e.readAt||confirmedReads.has(e.eventId)
    const activeEvent=e=>!e.archivedAt&&!e.resolvedAt&&!(hasRead(e)&&visitEvent(e))
    const activeEvents=s=>s.facts?.journal?.filter(activeEvent)
    const eventFocus=new Map(),notifying=new Set()
    async function taskEvent(p,s,eventId,op){
      const req={action:'task-event',eventId,sessionId:s.sessionId,op}
      const result=local(p)?await post(endpoint,{...req,projectId:p.projectId,workspaceId:p.workspaceId}):
        await call({...req,...route(p)})
      if(!result?.ok&&op!=='claim')throw Error('未能更新这条提醒。')
      return result
    }
    function ack(p,s,e,op){
      if(!e?.eventId)return
      return taskEvent(p,s,e.eventId,op).then(()=>{
        const k=taskKey(p,s)
        if(op==='read'||op==='archive')clearLane(k,e.eventId)
        // A remote snapshot can lag two polls behind a successful read.
        // Never clear an alert on intent alone, or if its write failed.
        if(op==='read'&&visitEvent(e)){
          confirmedReads.add(e.eventId)
          refreshAttention(k,eventFocus.get(k)||s.facts.journal)
        }
      }).catch(()=>{if(op==='read'||op==='archive')problem.set('未能保存这条提醒的状态，请连接所属工作区后再试。')})
    }
    function refreshAttention(k,all){
      const active=all.filter(activeEvent)
      const priority=['approval','question','blocked','unknown','submission','scheduled','failed','plan','done']
      const best=priority.find(kind=>active.some(e=>e.kind===kind))
      if(blueTasks.get().get(k)!==best){
        const next=new Map(blueTasks.get())
        if(best)next.set(k,best)
        else next.delete(k)
        blueTasks.set(next)
      }
    }
    function trackJournal(ctx,p,s,observed){
      const k=taskKey(p,s),all=s.facts.journal
      for(const e of eventFocus.get(k)||[]){
        if(confirmedReads.has(e.eventId)&&!all.some(x=>x.eventId===e.eventId&&!x.readAt))confirmedReads.delete(e.eventId)
      }
      refreshAttention(k,all)
      for(const e of all){
        if(!activeEvent(e)||hasRead(e)){clearLane(k,e.eventId);continue}
        if(e.notificationState!=='new'||notifying.has(e.eventId)||s.signalsMissing||!hints[e.kind])continue
        notifying.add(e.eventId)
        const recent=e.at>=s.facts.asOf-90000
        const pop=observed&&recent
        void taskEvent(p,s,e.eventId,'claim').then(result=>{
          if(!result.claimed)return
          const current=eventFocus.get(k)?.find(x=>x.eventId===e.eventId)
          if(pop&&current&&activeEvent(current)&&!hasRead(current))announce(ctx,p,s,e.kind,e.eventId,e)
          else ack(p,s,e,'suppressed')
        }).catch(()=>{}).finally(()=>notifying.delete(e.eventId))
      }
      eventFocus.set(k,all)
    }
    function journalRows(p,s,history){
      const facts=s.facts,rows=[]
      const labels={approval:'在原会话审批权限',question:'返回原问题回复',plan:'预览本版计划后决定',done:'查看本轮结果',
        submission:'上次发送尚未确认。原文已保留，未自动重发。'}
      for(const e of facts.journal){
        const ended=!activeEvent(e)
        if(ended&&!history||!hints[e.kind])continue
        const issue=issueKinds.has(e.kind)?incident(p,s,e.kind,e.lane):{}
        const detail=[e.linked?'已关联主执行回执':'',e.sourceSeq!=null?'会话事件 #'+e.sourceSeq:'',
          new Date(e.at).toLocaleString('zh-CN'),e.resolvedAt?'已处理':e.archivedAt?'已归档':hasRead(e)?'已读':'',
          s.signalsMissing||facts.sourceMissing?.length?'部分来源暂不可用':''].filter(Boolean).join(' · ')
        rows.push({...issue,p,s,kind:ended?'history':e.kind,previousKind:ended?e.kind:undefined,lane:e.lane,history:ended,
          stamp:e.eventId,id:e.eventId,event:e,at:e.at,archivable:!ended&&['scheduled','failed'].includes(e.kind),
          action:issue.action||labels[e.kind],evidence:[issue.evidence,detail].filter(Boolean).join(' · ')})
      }
      return rows
    }
    const viewedReceipt=s=>s.facts?.journal?.some(e=>e.lane==='receipt'&&!e.resolvedAt&&visitEvent(e)&&hasRead(e))
    function attention(p,s){
      if(s.pending)return 'approval'
      if(s.reply)return 'question'
      if(s.recovery&&!(s.recovery==='unknown'&&viewedReceipt(s)))return s.recovery
      return blueTasks.get().get(taskKey(p,s))
    }
    const mainPhaseLabel=s=>s.facts?.mainPhase==='uncertain'&&viewedReceipt(s)?'':
      s.facts?.mainPhase==='completed'?'回合已完成':phaseName(s.facts?.mainPhase)
    const readStamp=s=>s.pulse?'event:'+s.pulse.seq:'native:'+(s.updatedAt??'unread')
    function taskUnread(p,s){
      const meta=taskMeta(p,s)
      if(meta.unread)return true
      if(s.sessionId&&blueTasks.get().has(taskKey(p,s)))return true
      return !!s.unread&&meta.read!==readStamp(s)
    }
    const systemNotes=new Map()
    let noticeSequence=0
    function clearNote(k){
      const current=systemNotes.get(k)
      if(!current)return
      systemNotes.delete(k)
      try{current.close()}catch{}
    }
    function clearLane(k,lane){
      clearNote(k+'|'+lane)
      const rest=banners.get().filter(x=>x.k!==k||x.lane!==lane)
      if(rest.length!==banners.get().length)banners.set(rest)
    }
    async function markRead(p,s){
      const k=taskKey(p,s)
      if(s.facts?.journal){
        const events=activeEvents(s).filter(e=>!hasRead(e)&&(s.selectedEvent?
          e.eventId===s.selectedEvent:visitEvent(e)))
        // Keep a long unread history within the remote bridge's in-flight cap.
        for(const e of events)await ack(p,s,e,'read')
        return
      }
      for(const lane of ['main','side','handoff','schedule','approval','question','receipt'])clearLane(k,lane)
      const next=new Map(blueTasks.get())
      if(next.delete(k))blueTasks.set(next)
      const issues=new Map(shelf.get().issues)
      let changed=false
      for(const [id,item] of issues){
        if(item.key!==lineKey(p,s)||item.closed||item.kind!=='failed')continue
        issues.set(id,{...item,closed:Date.now()})
        changed=true
      }
      if(changed)saveShelf({issues})
    }
    function confirmVisit(p,s){
      const saved=markRead(p,s)
      updateTask(p,s,{visited:Date.now(),unread:false,read:readStamp(s)})
      return saved
    }
    function announce(ctx,p,s,kind,lane,event){
      const k=taskKey(p,s),summary=caption(p)+' · '+taskTitle(p,s)
      const open=()=>{
        const latest=catalog.get().find(x=>projectKey(x)===projectKey(p))
        if(!local(p)){
          const found=latest?.sessions.find(row=>row.sessionId===s.sessionId)
          if(latest?.status!=='ready'||!found){problem.set('工作区尚未连接或任务已移动。');return}
          navigate(ctx,latest,event?{...found,selectedEvent:event.eventId}:found)
        }else navigate(ctx,p,event?{...s,selectedEvent:event.eventId}:s)
      }
      const item={k,lane,summary,kind,open,dismiss:()=>event&&ack(p,s,event,'dismissed')}
      if(event)ack(p,s,event,'banner')
      banners.set([item,...banners.get().filter(x=>x.k!==k||x.lane!==lane)].slice(0,6))
      setTimeout(()=>{if(banners.get().includes(item))banners.set(banners.get().filter(x=>x!==item))},8500)
      try{
        if(typeof Notification==='function'&&Notification.permission==='granted'){
          const tag=k+'#'+kind+':'+(event?.sourceSeq??s.pulse?.seq??'live')+':'+(event?BigInt('0x'+event.eventId).toString():++noticeSequence)
          const note=new Notification(hints[kind],{body:summary,tag})
          if(event)ack(p,s,event,'submitted')
          const token=k+'|'+lane
          clearNote(token)
          systemNotes.set(token,note)
          const forget=()=>{if(systemNotes.get(token)===note)systemNotes.delete(token)}
          note.onclose=forget
          note.onerror=forget
          note.onclick=()=>{if(systemNotes.get(token)===note){window.focus();open()}}
        }
      }catch{}
    }
    function waitingOn(s){
      const facts=s.facts||{},pending=new Map()
      if(s.pending)pending.set('approval','approval')
      if(s.reply)pending.set('question','question')
      if(facts.main==='unknown')pending.set('receipt','unknown')
      if(facts.side==='unknown')pending.set('side','unknown')
      if(facts.handoff==='blocked'||s.recovery==='blocked')pending.set('handoff','blocked')
      if(s.recovery==='unknown'&&!pending.has('side'))pending.set('receipt','unknown')
      if(facts.scheduled)pending.set('schedule','scheduled')
      return pending
    }
    function trackTasks(ctx,all){
      const issues=new Map(shelf.get().issues),tasks=new Map(shelf.get().tasks)
      let changed=false,migrated=false
      for(const p of all){
        if(p.status!=='ready')continue
        const observed=readyProjects.has(projectKey(p))
        readyProjects.add(projectKey(p))
        for(const s of p.sessions){
          if(!s.sessionId)continue
          // The registered import binding is the only authority for promoting
          // preview preferences to the new live session. Never match by name.
          if(s.entryKey){
            const before=lineKey(p,{entryKey:s.entryKey}),after=lineKey(p,s)
            if(tasks.has(before)){
              tasks.set(after,{...tasks.get(before),...tasks.get(after)})
              tasks.delete(before);migrated=true
            }
          }
          if(s.facts?.journal){trackJournal(ctx,p,s,observed);continue}
          const k=taskKey(p,s),last=seenTasks.get(k)
          const delivered=last?.delivered||Object.create(null)
          const waiting=waitingOn(s)
          if(s.signalsMissing&&last){
            for(const [lane,kind] of last.waiting)if(!['approval','question'].includes(lane))waiting.set(lane,kind)
          }
          const scheduleAt=s.facts?.scheduleAt
          const state={running:!!s.running,waiting,scheduleAt,unread:!!s.unread,delivered,terminal:last?.terminal??-1}
          const pulse=s.pulse?.kind,seq=s.pulse?.seq
          const read=taskMeta(p,s).read===readStamp(s)
          const terminal=['done','plan','failed'].includes(pulse)
          const fresh=hints[pulse]&&Number.isSafeInteger(seq)&&seq>(delivered[pulse]??-1)&&
            (seq===0||seq>state.terminal)
          if(last)for(const lane of last.waiting.keys())if(!waiting.has(lane))clearLane(k,lane)
          // Control messages and terminal updates have independent lifetimes.
          for(const [lane,kind] of waiting){
            const newDispatch=lane==='schedule'&&scheduleAt&&scheduleAt!==last?.scheduleAt
            if((newDispatch||last?.waiting.get(lane)!==kind)&&(observed||kind!=='scheduled'))announce(ctx,p,s,kind,lane)
          }
          if(fresh&&(!terminal||!state.running)){
            delivered[pulse]=seq
            if(terminal){
              state.terminal=seq
              if(!read&&(observed||pulse!=='done'))blueTasks.set(new Map(blueTasks.get()).set(k,pulse))
              if(!read&&observed)announce(ctx,p,s,pulse,'main')
            }else if(!waiting.has(pulse)&&!last?.waiting.has(pulse)&&observed)announce(ctx,p,s,pulse,pulse)
          }
          if(!read&&!pulse&&s.failed&&s.unread&&(!last?.failed||!last.unread)&&!state.running){
            blueTasks.set(new Map(blueTasks.get()).set(k,'failed'))
            // The event poll may still deliver its sequence. Only the native
            // client without a pulse service uses this fallback for banners.
            if(!p.localPulses&&observed)announce(ctx,p,s,'failed','main')
          }
          state.failed=!!s.failed
          if(!read&&last&&!state.running&&!last.unread&&state.unread&&local(p)&&!p.localPulses&&!pulse&&!s.failed)
            announce(ctx,p,s,'done','main')
          if(last&&state.running&&!last.running){
            const next=new Map(blueTasks.get())
            if(next.delete(k))blueTasks.set(next)
            clearLane(k,'main')
          }
          seenTasks.set(k,state)
          if(!s.signalsMissing&&syncIssues(issues,p,s,waiting))changed=true
        }
      }
      if(changed||migrated)saveShelf({issues,tasks})
    }
    function TaskNotices(){
      const notices=banners.use()
      return h('div',{className:'dt-notices','aria-live':'polite'},notices.map(item=>h('div',{key:item.k+'|'+item.lane},
        h('button',{onClick:item.open},h('strong',null,hints[item.kind]),h('span',null,item.summary)),
        h('button',{'aria-label':'关闭提示',onClick:()=>{item.dismiss?.();banners.set(banners.get().filter(i=>i!==item))}},'×'))))
    }
    const noticeStyle=`
      .dt-tree .dt-line[data-attention=true] .dt-host,.dt-tree button[data-attention=true] .dt-name,
      .dt-tree button[data-attention=true] .dt-attention{color:light-dark(#1261be,#79b7ff);font-weight:550}
      .dt-tree .dt-line[data-attention=true] .dt-host:before{content:"";display:inline-block;width:7px;height:7px;margin:0 6px 1px 0;background:#418ef4;border-radius:50%}
      .dt-notices{position:fixed;right:16px;top:48px;z-index:2147483640;display:grid;gap:8px;pointer-events:none;-webkit-app-region:no-drag}
      .dt-notices>div{width:min(328px,90vw);display:flex;pointer-events:auto;background:light-dark(#fff,#24262b);border:1px solid #7894b83b;border-radius:14px;box-shadow:0 6px 26px #0002;overflow:hidden}
      .dt-notices button{border:0;background:none;cursor:pointer;text-align:left;display:grid;gap:4px;min-width:0;padding:12px 14px;font:var(--hub-ui-13,13px)/1.4 -apple-system,sans-serif;color:inherit}
      .dt-notices button:hover{background:#8095ac16}.dt-notices button:first-child{flex:1}
      .dt-notices strong{color:light-dark(#1261be,#79b7ff)}.dt-notices span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    `
    const hues=['#249dd6','#a762d6','#25a689','#d28748','#697ce7','#ab69cc']
    const caption=p=>local(p)?(p.primary?p.path.split('/').pop():p.title||p.path.split('/').pop()):
      p.primary?(p.multiple?p.host+' · '+p.projectId:p.host):p.host+' · '+p.profile.toUpperCase()+' · '+(p.title||p.projectId)
    // Display names can collide. Keep a single-host placeholder expanded when
    // its first snapshot arrives, while siblings retain separate identities.
    const branchKey=p=>!local(p)&&p.primary&&!p.multiple?JSON.stringify([p.host,p.profile]):projectKey(p)
    const sortName=p=>Number.isSafeInteger(p.displayOrder)?p.displayOrder:0
    const labelStatus={ready:'工作区就绪',connecting:'连接中',offline:'连接已断开',conflict:'登记不匹配'}
    const selectionVendor=choice=>{
      const provider=choice?.provider
      return provider==='codingns-cli-codex'?'codex':provider==='codingns-cli-antigravity'?'agy':
        ['deepseek-account','deepseek-official'].includes(provider)?'dsh':undefined
    }
    function localItems(locals,spaces,list,statuses){
      const map=new Map(locals.map(p=>[p.workspaceId,p]))
      const archived=new Set(spaces.archivedSessionIds)
      return spaces.items.map(ws=>{
        const p=map.get(ws.workspaceId)||{host:'local',profile:'desktop',workspaceId:ws.workspaceId,
          title:ws.title,path:ws.path,generation:'desktop',primary:false,status:'ready',providers:{}}
        const bindings=new Map((p.bindings||[]).map(x=>[x.sessionId,x]))
        const sessions=ws.sessionIds.flatMap(id=>{
          const item=list.byId[id],status=statuses.get(id)
          if(!item||archived.has(id))return []
          const models=item.projectionValues?.modelSelection
          const lastVendor=selectionVendor(models?.lastUsed),nextVendor=selectionVendor(models?.next)
          const binding=bindings.get(id)
          const facts=p.localStates?.[id]||{}
          const prompt=status?.pendingInteraction
          const approval=prompt?.kind==='approval'||(prompt&&!prompt.kind&&
            (p.localPulses?.[id]?.kind==='approval'||facts.approvals))
          const event=p.localPulses?.[id]
          // The unread flag can precede the host poll. Never turn a native
          // failure into a success because an older pulse is still cached.
          const pulse=status?.completionFailed&&status.completionUnread&&event?.kind==='done'?undefined:event
          return [{...binding,sessionId:id,title:item.title||item.projectionValues?.title||item.displayTitle,
            vendor:lastVendor||nextVendor||selectionVendor(models)||binding?.vendor,
            sourceVendor:binding?.vendor,lastVendor,nextVendor,
            updatedAt:item.updatedAt,blank:item.blank,running:status?.running??item.running,
            hasActivity:Boolean(item.projectionValues?.sessionListMetadata?.lastPromptAt),
            recovery:['unknown','blocked'].includes(p.localRecovery?.[id])?p.localRecovery[id]:undefined,
            queued:facts.queued??status?.queue?.length??0,facts,signalsMissing:p.signalsMissing,
            pulse,reply:Boolean(facts.questions||(prompt&&!approval)),
            pending:Math.max(facts.approvals||0,approval?1:0),
            unread:!!status?.completionUnread,failed:!!status?.completionFailed}]
        })
        return {...p,sessions}
      })
    }
    function projectGroups(all){
      const preferred=shelf.get().projects
      const rank=p=>preferred.includes(projectKey(p))?preferred.indexOf(projectKey(p)):preferred.length+Math.max(0,sortName(p))
      const primary=all.filter(p=>p.primary).sort((a,b)=>rank(a)-rank(b))
      const others=all.filter(p=>!p.primary&&p.workspaceId)
      const other=others.filter(p=>!p.hiddenValidation)
      const alerts=others.filter(p=>p.hiddenValidation&&p.status==='ready')
        .flatMap(p=>p.sessions.filter(s=>s.pending&&s.sessionId).map(s=>({p,s})))
      return {primary,other,alerts}
    }
    const css=previewStyle+noticeStyle+
      '.dt-tree .dt-context input{font:inherit;max-width:100%;box-sizing:border-box;background:transparent;color:inherit;border:1px solid #8885;padding:7px;border-radius:6px;user-select:text}.dt-tree .dt-manage{display:flex;align-items:center}.dt-tree .dt-manage .dt-hit{min-width:0;flex:1}.dt-tree .dt-context button:disabled{opacity:.45}'+
      '.dt-tree dialog.dt-context{position:fixed;margin:0;inset:auto;width:max(202px,15.5em);max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;padding:6px;border-radius:13px;border:1px solid #8883;color:light-dark(#22252b,#f3f4f6);background:light-dark(#fff,#282a2f);color-scheme:light dark;box-shadow:0 8px 30px #0002;font-size:var(--hub-ui-13,13px)}'+
      '.dt-tree .dt-context::backdrop{background:transparent}.dt-tree .dt-context small{display:block;padding:5px 9px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dt-tree .dt-context button,.dt-tree button.dt-return{width:100%;padding:5px 9px}.dt-tree .dt-context button:hover,.dt-tree .dt-context button:focus-visible,.dt-tree .dt-return:hover{background:var(--hover)}.dt-tree button.dt-return span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}.dt-tree button.dt-return{height:auto;min-height:31px}'+
      '.dt-tree{font:var(--hub-ui-14,14px)/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;user-select:none;min-width:0;width:100%;padding:6px 7px 12px;box-sizing:border-box;--muted:color-mix(in srgb,currentColor 61%,transparent);--hover:rgba(130,135,142,.115);--focus:rgba(114,139,164,.18)}'+
      '.dt-tree *{box-sizing:border-box}.dt-tree button{display:flex;align-items:center;border:none;margin:0;background:transparent;min-width:0;font:inherit;color:inherit;padding:0;text-align:left;cursor:pointer;border-radius:7px;gap:8px;min-height:31px}.dt-tree button:disabled{cursor:default}'+
      '.dt-line{display:flex;align-items:center;gap:3px;border-radius:8px;padding:0 7px;min-width:0}.dt-line:hover,.dt-tree button.dt-session:hover{background:var(--hover)}.dt-line button:first-child{flex:1}.dt-tree button.dt-label{color:var(--muted);font-size:var(--hub-ui-13,13px);font-weight:550;gap:5px;padding:0 7px}.dt-label:hover{color:inherit}.dt-tree .dt-host{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}.dt-tree .dt-tag,.dt-tree time{color:var(--muted);font-size:var(--hub-ui-12,12px);flex-shrink:0}.dt-tree .dt-tag{max-width:43%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dt-icon{flex-shrink:0;color:inherit}.dt-dot{width:9px;height:9px;border-radius:50%;display:block;background:#9998;flex-shrink:0}.dt-dot[data-status=ready]{background:#51ae99}.dt-dot[data-status=connecting]{background:#d8ae60}.dt-dot[data-status=conflict]{background:#d26655}.dt-dot[data-status=offline]{background:transparent;box-shadow:inset 0 0 0 1.5px #959595}'+
      '.dt-tree button.dt-add,.dt-tree button.dt-reload{display:none;justify-content:center;min-width:19px;font-size:var(--hub-ui-17,17px);color:var(--muted);min-height:24px;line-height:1.15}.dt-line:hover button.dt-add,.dt-line:focus-within button.dt-add,.dt-line:hover button.dt-reload,.dt-line:focus-within button.dt-reload,.dt-line[data-expanded=true] button.dt-add{display:flex}.dt-line:hover .dt-tag,.dt-line:focus-within .dt-tag{display:none}.dt-tree .dt-attention{font-size:var(--hub-ui-12,12px);color:light-dark(#994e0a,#ffbc77);font-weight:550;white-space:nowrap;gap:0}.dt-tree .dt-state{font-size:var(--hub-ui-12,12px);flex-shrink:0;color:var(--muted)}.dt-tree .dt-off{display:block;font-size:var(--hub-ui-12,12px);color:var(--muted);padding:5px 5px 6px 26px;overflow-wrap:anywhere}.dt-tree .dt-more{margin-left:28px;color:var(--muted);font-size:var(--hub-ui-12,12px)}.dt-tree button.dt-session{padding:4px 7px 4px 27px;font-size:var(--hub-ui-13,13px);gap:6px;width:100%;min-height:35px}.dt-tree .dt-session[aria-current=true]{background:var(--focus)}.dt-tree .dt-session .dt-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dt-tree .dt-meta{color:var(--muted);font-size:var(--hub-ui-10-5,10.5px);display:block;line-height:1.24;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dt-tree button.dt-session:has(.dt-meta){min-height:45px}.dt-tree .dt-unread{width:6px;height:6px;background:#538ad3;border-radius:50%;flex-shrink:0}.dt-tree .dt-live{width:9px;height:9px;border:1.5px solid #529cd4;border-right-color:transparent;animation:dt-spin 1s linear infinite;border-radius:50%;flex-shrink:0}@keyframes dt-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.dt-live{animation:none!important}}'+
      '.dt-main{display:flex;flex:1;min-width:0;min-height:0;flex-direction:column}.dt-head{min-height:46px;display:flex;align-items:center;padding:0 16px;gap:9px;white-space:nowrap;font-size:var(--hub-ui-13,13px);-webkit-app-region:drag}.dt-head span{overflow:hidden;text-overflow:ellipsis;opacity:.68}.dt-guest{position:fixed;pointer-events:auto;overflow:hidden;background:var(--dsw-alias-background-base,light-dark(#fff,#222))}@keyframes dt-wait{from,to{opacity:0}}.dt-load[data-opening=true]{animation:dt-wait .2s}.dt-load{display:flex;align-items:center;justify-content:center;position:absolute;inset:0;gap:8px;font-size:var(--hub-ui-14,14px)}.dt-mount,.dt-mount webview{display:flex;width:100%;height:100%;border:none}.dt-views{pointer-events:none}'
    function Folder({p,open}){
      const remote=!local(p)
      const color=hues[sortName(p)%hues.length]
      return h('svg',{className:'dt-icon',width:18,height:18,viewBox:'0 0 22 22',fill:'none',stroke:'currentColor',strokeWidth:1.55,strokeLinejoin:'round','aria-hidden':true},
        h('path',{d:'M2.5 16V6a2 2 0 0 1 2-2h4l2 2H17a2 2 0 0 1 2 2v1H3m0 0v7a2 2 0 0 0 2 2h'+(remote?'5':'12a2 2 0 0 0 2-2V9')}),
        open?h('path',{d:'M3 17l2-7h15l-.5 2'}):null,
        remote?h('g',{stroke:color,strokeWidth:1.35},h('circle',{cx:16.4,cy:16.4,r:4.25}),h('ellipse',{cx:16.4,cy:16.4,rx:1.65,ry:4.25}),h('path',{d:'M12.5 16.4h8'})):null)
    }
    const dayText=at=>{
      if(!at)return '未知'
      const seconds=Math.floor(Math.max(0,Date.now()-at)/1000)
      if(seconds<60)return '刚刚'
      if(seconds<3600)return Math.floor(seconds/60)+'分'
      if(seconds<86400)return Math.floor(seconds/3600)+'时'
      return new Date(at).toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'})
    }
    function Branch({p,ctx,target,current,open,toggle,siblings}){
      const [pages,save]=useState([]),[limit,more]=useState(15),[serial,reload]=useState(0)
      const [phase,set]=useState('idle'),rescan=useRef(false)
      const ready=p.status==='ready'
      const key=projectKey(p)
      const rows=visibleTasks(p,mergeSessions(p,pages))
      const approvals=rows.filter(s=>s.pending)
      const running=rows.some(s=>s.running||s.facts?.side==='active'||s.facts?.main==='active')
      const count=approvals.reduce((n,s)=>n+Number(s.pending),0)
      const staleRoutes=Object.entries(p.providers||{}).filter(([kind,ok])=>!ok&&!p.disabledProviders?.includes(kind)).map(([k])=>k==='codex'?'Codex':'AGY')
      const selected=s=>local(p)&&current!==undefined?s.sessionId===current:target&&key===projectKey(target.p)&&
        (target.s.sessionId?s.sessionId===target.s.sessionId:target.s.entryKey&&s.entryKey===target.s.entryKey)
      const selectedIndex=open?rows.findIndex(selected):-1
      const activeRow=useRef(null)
      useEffect(()=>{
        if(selectedIndex>=limit)more(selectedIndex+1)
        else if(selectedIndex>=0)activeRow.current?.scrollIntoView({block:'nearest'})
      },[selectedIndex,selectedIndex>=limit,target?.nav,current])
      const name=caption(p)
      const [menu,showMenu]=useState(null),[notice,notify]=useState(''),opening=useRef(false)
      useEffect(()=>{
        if(!notice||opening.current)return
        const timer=setTimeout(()=>notify(''),6500)
        return ()=>clearTimeout(timer)
      },[notice])
      const context=(e,task)=>{
        if(!ready||!task&&local(p)&&!p.primary)return
        e.preventDefault();e.stopPropagation()
        const pos=e.currentTarget.getBoundingClientRect()
        showMenu({x:e.clientX||pos.left+28,y:e.clientY||pos.bottom,generation:p.generation,task})
      }
      async function openWindow(page){
        if(opening.current||!ready||!menu||menu.generation!==p.generation)return
        opening.current=true
        notify('正在打开 '+p.host+'…')
        try{
          const result=await call({action:'window',...route(p),page})
          const text=page==='account'?'账号设置':'独立窗口'
          notify(p.host+' '+text+'已打开。'+(result.existing?'可在「窗口」菜单切换。':''))
        }catch{notify('未能确认目标工作区。请检查连接及远端插件版本后重试。')}
        finally{opening.current=false}
      }
      useEffect(()=>{
        if(!open||!ready||!p.projectId)return
        const controller=new AbortController()
        const signal=controller.signal
        set('loading')
        void allPages(cursor=>{
          const request={action:'list',projectId:p.projectId,cursor,limit:50,refresh:!cursor&&rescan.current}
          if(signal.aborted)throw Error('aborted')
          return local(p)?post(endpoint,request,signal):post('/api/dsh-desktop-projects',{action:'history',...route(p),request},signal)
        },partial=>{if(!signal.aborted)save(partial)}).then(list=>{if(!signal.aborted){save(list);rescan.current=false;set('ready')}}).catch(()=>{if(!signal.aborted)set('failed')})
        return ()=>controller.abort()
      },[key,open,ready,p.generation,serial])
      const pending=()=>{
        if(!open)toggle()
        const s=approvals[0]
        more(Math.max(limit,rows.indexOf(s)+1))
        navigate(ctx,p,s)
      }
      return h('section',{'data-project':p.projectId||p.host,'data-profile':p.profile},
        h('div',{className:'dt-line','data-expanded':open,'data-attention':ready&&p.sessions.some(s=>attention(p,s)),onContextMenu:context,
          onPointerEnter:()=>prepareRemote(p),onFocus:()=>prepareRemote(p),
          onKeyDown:e=>{if(e.key==='ContextMenu'||e.key==='F10'&&e.shiftKey)context(e)}},
          h('button',{onClick:toggle,'aria-expanded':open,'aria-label':name,title:[name,p.path,labelStatus[p.status]].filter(Boolean).join(' · ')},
            h(Folder,{p,open}),h('span',{className:'dt-host'},name),
            !local(p)&&p.primary&&!count?h('span',{className:'dt-tag'},p.host):null,
            running?h('span',{className:'dt-live',title:'运行中'}):null,
            rows.some(s=>taskUnread(p,s))?h('span',{className:'dt-unread',title:'未读'}):null,
            !local(p)?h('span',{className:'dt-dot','data-status':p.status,role:'img','aria-label':labelStatus[p.status],title:labelStatus[p.status]}):null),
          count?h('button',{className:'dt-attention',onClick:pending,'aria-label':name+' '+count+' 待审批'},count+' 待审批'):null,
          ready&&open&&p.projectId?h('button',{className:'dt-reload',disabled:phase==='loading',onClick:()=>{rescan.current=true;reload(serial+1)},'aria-label':'刷新 '+name,title:'重新扫描 Codex 和 AGY 历史'},'↻'):null,
          ready?h('button',{className:'dt-add','aria-label':'新建 '+name+' 会话',title:'新建会话',onClick:()=>{if(!open)toggle();navigate(ctx,p,{})}},'＋'):null),
        menu&&ready&&menu.generation===p.generation?h(menu.task?TaskMenu:ProjectMenu,
          {p,s:menu.task,siblings,anchor:menu,close:()=>showMenu(null),run:openWindow,notify}):null,
        notice?h('span',{className:'dt-off',role:'status'},notice):null,
        !ready&&open?h('span',{className:'dt-off'},labelStatus[p.status]+' · 上次确认 '+(p.sessions[0]?.facts?.asOf?new Date(p.sessions[0].facts.asOf).toLocaleTimeString():'时间未知')):null,
        ready&&(p.signalsMissing||p.sessions.some(s=>s.signalsMissing||s.facts?.sourceMissing?.length))?h('span',{className:'dt-off'},'部分状态暂未更新，请回到会话核对'):null,
        ready&&staleRoutes.length?h('span',{className:'dt-off'},staleRoutes.join('、')+' 代理异常'):null,
        open?h('div',null,
          rows.slice(0,limit).map(s=>{
            const flag=limitation(s)||(!s.sessionId?'未接入':'')
            const title=taskTitle(p,s),meta=taskMeta(p,s)
            return h('button',{className:'dt-session','data-attention':ready&&!!attention(p,s),key:lineKey(p,s),'aria-current':!!selected(s),ref:selected(s)?activeRow:null,
              disabled:!ready,'data-dsh-session':s.sessionId||undefined,'data-source':vendor(s),'data-entry':s.entryKey||undefined,
              onClick:()=>navigate(ctx,p,s),onContextMenu:e=>context(e,s),
              title:[title,meta.alias&&s.title,vendorDetail(s),flag,s.at?new Date(s.at).toLocaleString('zh-CN'):'时间未知','右键管理'].filter(Boolean).join(' · ')},
              s.running||s.facts?.side==='active'?h('span',{className:'dt-live',title:s.running?'运行中':'侧聊中'}):taskUnread(p,s)?h('span',{className:'dt-unread',title:'未读'}):null,
              h('span',{className:'dt-name'},meta.favorite?'★ ':'',title,h('span',{className:'dt-meta'},
                [meta.pinned?'已置顶':'',vendorLabel(s),flag,!s.sessionId&&s.archived?'归档':'',s.appCopy?'副本':'',
                 s.facts?.worktree?'独立工作树':'',mainPhaseLabel(s),visibleQueue(s)?'队列 '+visibleQueue(s):'',s.facts?.side==='active'?'侧聊中':''].filter(Boolean).join(' · '))),
              attention(p,s)?h('span',{className:'dt-attention'},attention(p,s)==='done'?'回合已完成':hints[attention(p,s)]):h('time',null,dayText(s.at)))
          }),
          phase==='loading'?h('span',{className:'dt-off',role:'status'},'正在汇集历史…'):null,
          phase==='ready'&&pages.partial?h('span',{className:'dt-off'},'部分历史源暂不可用 · 可重试刷新'):null,
          phase==='failed'?h('button',{className:'dt-more',onClick:()=>reload(serial+1)},'历史未完整加载 · 重试'):null,
          ready&&!rows.length&&(phase==='ready'||!p.projectId)?h('span',{className:'dt-off'},'暂无会话'):null,
          limit<rows.length?h('button',{className:'dt-more',onClick:()=>more(limit+30)},'显示更多 · 还有 '+(rows.length-limit)+' 条'):null):null)
    }
    function Sidebar({ctx,wide,useWorkspaces,useSessions,useSessionStatus,usePanelInfo}){
      const items=catalog.use(),target=selection.use(),error=problem.use()
      const spaces=useWorkspaces(x=>x),list=useSessions(x=>x),statuses=useSessionStatus(x=>x)
      const panel=usePanelInfo(x=>x.activePanelId)
      const current=panel===null?Object.values(list.byId).find(s=>s.retainedBy?.mainView>0)?.id:undefined
      const [expanded,expand]=useState(()=>new Set()),[shown,show]=useState(true),[more,showMore]=useState(false)
      blueTasks.use()
      shelf.use()
      const all=[...items.filter(p=>!local(p)),...localItems(items.filter(local),spaces,list,statuses)]
      useEffect(()=>trackTasks(ctx,all),[ctx,items,spaces,list,statuses])
      if(!wide)return null
      const {primary,other,alerts}=projectGroups(all)
      const othersPending=other.some(p=>p.sessions.some(s=>s.pending))
      function row(p){
        const key=branchKey(p)
        const toggle=()=>expand(prev=>{const copy=new Set(prev);if(!copy.delete(key))copy.add(key);return copy})
        return h(Branch,{p,key,ctx,siblings:primary,target:panel===nativePanel?target:null,current,open:expanded.has(key),toggle})
      }
      const label=(title,open,fn)=>h('button',{className:'dt-label','aria-expanded':open,onClick:()=>fn(!open)},title,h('span',{'aria-hidden':true},open?'⌄':'›'))
      const jump=(p,s)=>{
        if(!p.hiddenValidation){
          const key=branchKey(p)
          if(p.primary)show(true);else showMore(true)
          expand(prev=>new Set([...prev,key]))
        }
        navigate(ctx,p,s)
      }
      return h('div',{className:'dt-tree'},h(HubTools,{projects:[...primary,...other,...all.filter(p=>p.hiddenValidation)],jump}),
        label('项目',shown,show),error?h('small',{role:'alert'},error):null,
        shown?primary.map(row):null,
        alerts.map(({p,s})=>h('button',{type:'button',className:'dt-return dt-attention',key:lineKey(p,s),
          title:caption(p)+' · '+(s.title||'未命名会话'),'aria-label':caption(p)+' 待审批，回到原会话',
          onClick:()=>navigate(ctx,p,s)},h('span',null,p.host+' · '+(s.title||'未命名会话')),'待审批')),
        other.length?label('其他工作区'+(othersPending?' · 待审批':''),more,showMore):null,
        more?other.map(row):null)
    }
    const finderFields={all:'全部内容',title:'标题',text:'正文',side:'侧聊',branch:'分支',file:'文件'}
    const phaseName=phase=>({preparing:'准备中',dispatching:'发送中',accepted:'已接收',running:'运行中',stopping:'停止中',
      'waiting-input':'等你回复',uncertain:'待核对',cancelled:'已停止',failed:'执行失败',completed:'已完成','not-dispatched':'未发送'})[phase]||''
    const triageOrder=['approval','question','submission','blocked','unknown','scheduled','failed','plan','queued','running','side','handoff','unread','done','history']
    const triageNames={queued:'队列中',running:'运行中',side:'侧聊中',handoff:'交接中',history:'历史异常',...hints}
    const taskTime=s=>s.at||normalTime(s.updatedAt||s.createdAt)
    const resultKey=(p,s)=>JSON.stringify([...scope(p),s.sessionId||s.entryKey])
    const shouldCount=row=>['approval','question','submission','blocked','unknown','scheduled','failed','plan'].includes(row.kind)
    const issueKinds=new Set(['scheduled','unknown','failed','blocked'])
    function incident(p,s,kind,lane){
      const facts=s.facts||{}
      const [reason,evidence,action]={
        main:['主任务执行失败',s.pulse?.kind==='failed'?'会话结束事件 #'+s.pulse.seq:'宿主未读失败标记','查看该轮错误与文件变化'],
        receipt:[facts.mainReason||'主任务缺少终态回执','主任务执行记录','在状态中核对主回执'],
        side:[facts.sideReason||'侧聊缺少终态回执','侧聊请求记录','打开侧聊，刷新并核对原请求'],
        handoff:[facts.handoffReason||'未能确认可安全交接','交接请求状态','检查订阅菜单，可撤销交接'],
        schedule:[facts.scheduleReason||'缺少自动派发回执','自动投递账本 · '+facts.scheduled+' 条','在原任务核对该时段消息，避免重发']
      }[lane]
      const stamp=lane==='main'?readStamp(s):lane==='schedule'?String(facts.scheduleAt||0):lane
      const at=lane==='schedule'?facts.scheduleAt:undefined
      return {key:lineKey(p,s),lane,stamp,kind,reason,evidence,action,at:at||Date.now(),observed:!at}
    }
    function syncIssues(issues,p,s,waiting){
      const key=lineKey(p,s)
      const active=new Map()
      for(const [lane,kind] of waiting)if(issueKinds.has(kind))active.set(lane,incident(p,s,kind,lane))
      if(blueTasks.get().get(taskKey(p,s))==='failed')active.set('main',incident(p,s,'failed','main'))
      let changed=false
      for(const [id,record] of issues){
        if(record.key!==key||record.closed)continue
        const row=active.get(record.lane)
        if(row&&record.lane==='main'&&s.pulse?.kind==='failed'&&record.stamp?.startsWith('native:')){
          active.delete(record.lane)
          issues.set(id,{...record,stamp:row.stamp,evidence:row.evidence});changed=true
        }else if(row&&record.lane==='main'&&!s.pulse&&record.stamp?.startsWith('event:')){
          active.delete(record.lane)
        }else if(row&&row.stamp===record.stamp){
          active.delete(record.lane)
          if(record.reason!==row.reason||record.evidence!==row.evidence){
            issues.set(id,{...record,reason:row.reason,evidence:row.evidence});changed=true
          }
        }else{
          issues.set(id,{...record,closed:Date.now()});changed=true
        }
      }
      for(const row of active.values()){
        const root=JSON.stringify([key,row.lane,row.stamp,row.at])
        let id=root,suffix=0
        while(issues.has(id))id=root+':'+(++suffix)
        issues.set(id,{...row,id})
        changed=true
      }
      return changed
    }
    function archiveIssue(row){
      if(row.event&&row.archivable){ack(row.p,row.s,row.event,'archive');return}
      const issues=new Map(shelf.get().issues)
      const prior=issues.get(row.id)
      if(!row.archivable||!prior||prior.closed||prior.key!==lineKey(row.p,row.s))return
      issues.set(row.id,{...prior,archived:Date.now()})
      saveShelf({issues})
      clearLane(taskKey(row.p,row.s),prior.lane)
      if(prior.kind==='failed'){
        const k=taskKey(row.p,row.s),next=new Map(blueTasks.get())
        if(next.get(k)==='failed'){next.delete(k);blueTasks.set(next)}
        updateTask(row.p,row.s,{read:readStamp(row.s)})
      }
    }
    // The physical inbox also protects host shutdown and handoff. Only
    // subtract verified notices in the display, never from those guards.
    function visibleQueue(s){
      const q=s.queued??0,f=s.facts,n=f?.scheduleNotices
      return Number.isSafeInteger(n)&&n>0&&n<=f.context&&f.context<=f.nextStep&&
        f.nextStep<=q&&f.queued===q&&!f.sourceMissing?.includes('queue')?q-n:q
    }
    function triage(projects,includeHistory=false){
      const entries=[]
      const grouped=new Map()
      for(const record of shelf.get().issues.values()){
        if(!grouped.has(record.key))grouped.set(record.key,[])
        grouped.get(record.key).push(record)
      }
      for(const p of projects){
        if(p.status!=='ready')continue
        for(const s of p.sessions){
          if(!s.sessionId)continue
          const live=s.pulse?.kind,seen=blueTasks.get().get(taskKey(p,s))
          const waiting=waitingOn(s),facts=s.facts||{}
          const related=grouped.get(lineKey(p,s))||[]
          const add=(kind,lane=kind)=>{
            if((p.hiddenValidation||taskMeta(p,s).test)&&!['approval','question','unknown','blocked','scheduled','failed'].includes(kind))return
            const saved=related.find(row=>!row.closed&&row.lane===lane&&row.kind===kind)
            if(saved?.archived)return
            const issue=saved||(issueKinds.has(kind)?incident(p,s,kind,lane):{})
            const when=issue.at?(issue.observed?'首次发现 ':'派发 ')+new Date(issue.at).toLocaleString('zh-CN'):''
            entries.push({...issue,p,s,kind,lane,stamp:saved?.id||lane,history:false,
              evidence:[issue.evidence,when].filter(Boolean).join(' · '),
              archivable:!!saved&&['failed','scheduled'].includes(kind)})
          }
          if(facts.journal){
            entries.push(...journalRows(p,s,includeHistory))
            const active=activeEvents(s)
            if(s.pending&&!active.some(x=>x.kind==='approval'))add('approval')
            if(s.reply&&!active.some(x=>x.kind==='question'))add('question')
            if(visibleQueue(s)>(facts.linkedQueue||0))add('queued')
            if(s.running||facts.main==='active')add('running')
            if(facts.side==='active')add('side')
            if(['waiting','checking'].includes(facts.handoff))add('handoff')
            if(!active.length&&taskUnread(p,s)&&!facts.journal.length)add(s.failed?'failed':'unread','main')
            continue
          }
          for(const [lane,kind] of waiting)add(kind,lane)
          if(!waiting.has(live)&&['approval','question'].includes(live)&&
              s.pending===undefined&&s.reply===undefined)add(live)
          if(seen==='failed'||s.failed&&taskUnread(p,s))add('failed','main')
          else if(live==='plan'||seen==='plan')add('plan')
          else if(seen==='done'||taskUnread(p,s)&&!s.failed&&live!=='failed'){
            const confirmed=seen==='done'||live==='done'||(!p.localPulses&&!s.running)
            add(taskMeta(p,s).unread||!confirmed?'unread':'done')
          }
          if(visibleQueue(s))add('queued')
          if(s.running||facts.main==='active')add('running')
          if(facts.side==='active')add('side')
          if(['waiting','checking'].includes(facts.handoff))add('handoff')
          if(includeHistory)for(const row of related){
            if(!row.closed&&!row.archived)continue
            entries.push({...row,p,s,previousKind:row.kind,kind:'history',history:true,stamp:row.id,
              evidence:[row.evidence,(row.observed?'首次发现 ':'派发 ')+new Date(row.at).toLocaleString('zh-CN'),
                row.archived?'仅本机归档':'已离开当前异常列表'].join(' · ')})
          }
        }
      }
      return entries.sort((a,b)=>triageOrder.indexOf(a.kind)-triageOrder.indexOf(b.kind)||(b.at||taskTime(b.s))-(a.at||taskTime(a.s)))
    }
    const finderText=t=>String(t||'').normalize('NFC').toLowerCase()
    const finderRank={title:0,branch:1,file:2,text:3,side:4}
    function rankResults(rows){
      const unique=new Map()
      for(const row of rows){
        const key=resultKey(row.p,row.s)+(row.matchId?'|'+row.matchId:'')
        if(!unique.has(key)||finderRank[row.kind]<finderRank[unique.get(key).kind])unique.set(key,row)
      }
      return [...unique.values()].sort((a,b)=>finderRank[a.kind]-finderRank[b.kind]||taskTime(b.s)-taskTime(a.s))
    }
    function finderGroups(rows,expanded){
      const groups=new Map(),visible=[]
      for(const row of rows){
        const id=resultKey(row.p,row.s)
        if(!groups.has(id))groups.set(id,[])
        groups.get(id).push(row)
      }
      for(const [id,list] of groups){
        visible.push({...list[0],group:id,others:list.length-1})
        if(expanded.has(id))for(let i=1;i<list.length;i++)visible.push(list[i])
      }
      return visible
    }
    // Leave one observer slot available for opening a conversation while the
    // search is running. Several workspaces can share the same remote Host.
    const finderQueues=new Map()
    function finderPost(p,signal,request){
      const work=()=>{
        signal.throwIfAborted()
        const timeout=AbortSignal.any([signal,AbortSignal.timeout(68000)])
        return local(p)?post(endpoint,{...request,projectId:p.projectId,workspaceId:p.workspaceId},timeout)
          :post('/api/dsh-desktop-projects',{action:'history',...route(p),request},timeout)
      }
      if(local(p))return work()
      const key=JSON.stringify([p.host,p.profile,p.generation])
      const queued=(finderQueues.get(key)||Promise.resolve()).then(work,work)
      finderQueues.set(key,queued)
      return queued.finally(()=>{if(finderQueues.get(key)===queued)finderQueues.delete(key)})
    }
    async function findProject(p,{field,query,messages=false,records=new Map(),resume=false,checkOnly=false},signal,publish,progress=()=>{},retract=()=>{}){
      signal.throwIfAborted()
      let partial=false
      const needle=finderText(query),hitIds=new Set()
      const add=(s,kind,snippet,locator,meta)=>{
        if(signal.aborted)return
        hitIds.add(s.sessionId||s.entryKey)
        publish({p,s,kind,snippet,locator,...meta})
      }
      function byName(s,title=s.title,native=false){
        if(field!=='all'&&field!=='title')return
        const alias=taskTitle(p,s)
        if(finderText(alias).includes(needle))add(s,'title',null,null,{native})
        else if(finderText(title).includes(needle))add(s,'title',title,null,{native})
      }
      const send=request=>finderPost(p,signal,request)
      for(const s of mergeSessions(p,[]))byName(s)
      if(!p.projectId)return field!=='title'
      const cacheKey=key=>JSON.stringify([projectKey(p),p.generation,p.path,key])
      async function scan(rows,phase){
        if(field==='title')return
        const remaining=messages?rows.slice():rows.filter(([key,s])=>!hitIds.has(s.sessionId||s.entryKey))
        const total=remaining.length
        let complete=0
        progress(phase,0,total)
        while(remaining.length){
          // Keep slower account sources independent so their proof failure or
          // invalidation cannot discard already verified results from another.
          const split=remaining.findIndex(row=>row[2]!==remaining[0][2])
          const group=new Map(remaining.splice(0,Math.min(split>0?split:remaining.length,messages?128:16)))
          const cached=resume?[...group.keys()].filter(key=>records.has(cacheKey(key))):[]
          const revoke=keys=>{
            const sessions=new Set()
            for(const key of keys){
              records.delete(cacheKey(key))
              if(group.has(key))sessions.add(group.get(key))
            }
            retract(sessions,phase==='原生历史')
          }
          const draw=hit=>{
            const s=group.get(hit.key)
            if(!s||!Object.hasOwn(finderRank,hit.field)||typeof hit.snippet!=='string')throw Error('Invalid match')
            if(hit.owner&&s.sessionId!==hit.owner)throw Error('Owner changed')
            add(s,hit.field,hit.snippet,hit.locator,{matchId:hit.matchId,source:hit.source,native:hit.source==='native'})
          }
          if(cached.length){
            try{
              // The memo contains no authority. Before painting cached text,
              // check the current account, owner, activity and side revision.
              const verify=await send({action:'search',query:'?',field,keys:cached,locate:true,messages:true,verify:true})
              signal.throwIfAborted()
              for(const key of cached){
                const id=cacheKey(key),saved=records.get(id)
                if(!saved?.proof||saved.until<=Date.now()||verify.proofs?.[key]!==saved.proof){
                  if(verify.failed?.includes(key))revoke([key])
                  else records.delete(id)
                  continue
                }
                for(const row of saved.hits)draw(row)
                group.delete(key);complete++
              }
            }catch{
              signal.throwIfAborted()
              revoke(cached)
              if(checkOnly)partial=true
            }
          }
          if(group.size&&checkOnly)partial=true
          if(group.size&&!checkOnly){
            const keys=[...group.keys()],seen=new Set(),buffer=new Map(keys.map(k=>[k,[]]))
            const failed=new Set()
            let cursor,processed=0
            try{
              do{
                const result=await send({action:'search',query,field,keys,cursor,locate:true,...(messages?{messages:true}:{})})
                signal.throwIfAborted()
                if(result.skipped)partial=true
                if(result.failed?.length)revoke(result.failed)
                for(const key of result.failed||[])failed.add(key)
                for(const hit of result.hits){draw(hit);buffer.get(hit.key).push(hit)}
                cursor=result.nextCursor
                if(cursor&&seen.has(cursor))throw Error('Search stalled')
                seen.add(cursor)
                const frontier=result.processed??(cursor?processed:keys.length)
                for(;processed<frontier;processed++){
                  const key=keys[processed]
                  if(failed.has(key))continue
                  complete++
                  const proof=result.proofs?.[key]
                  if(proof)records.set(cacheKey(key),{proof,until:Date.now()+270000,hits:buffer.get(key)})
                }
                progress(phase,complete,total)
              }while(cursor)
            }catch{
              signal.throwIfAborted()
              revoke(keys.slice(processed))
              partial=true
            }
          }
          progress(phase,complete,total)
        }
      }
      async function directory(){
        let list
        try{list=await allPages(cursor=>send({action:'list',cursor,limit:50,...(messages?{finder:true}:{})}))}
        catch{signal.throwIfAborted();partial=true;return}
        signal.throwIfAborted()
        if(list.partial)partial=true
        const live=new Map(p.sessions.map(s=>[s.sessionId,s]))
        const bindings=new Map(p.bindings?.map(b=>[b.entryKey,b.sessionId]))
        const native=[]
        for(const item of list){
          if(item.taskRole==='side')continue
          const ownerId=bindings.get(item.entryKey)||item.ownerSessionId
          const owner=live.get(ownerId)
          if(ownerId&&!owner&&!item.archived){partial=true;continue}
          const s=owner||{...item,readonly:item.readonly||!!ownerId,at:normalTime(item.updatedAt||item.createdAt)}
          byName(s,item.title,true)
          if((field==='branch'||field==='all')&&finderText(item.branch).includes(needle)&&(!messages||item.readable===false))
            add(s,'branch',item.branch,null,{native:true})
          if(item.readable===false){if(field!=='title')partial=true;continue}
          native.push([item.entryKey,s,item.vendor])
        }
        native.sort((a,b)=>Number(a[2]==='agy')-Number(b[2]==='agy'))
        await scan(native,'原生历史')
      }
      // The two producers start together. A slow transcript must not delay
      // already-authorized task titles or initial directory matches.
      await Promise.all([scan(p.sessions.filter(s=>s.sessionId).map(s=>[s.sessionId,s]),'任务'),field!=='side'&&directory()])
      return partial
    }
    // A search belongs to this mounted desktop window, not to the modal. No
    // keyword, snippet, locator or progress is written to browser persistence.
    function runFinder(scope,query,field,records,notify,{resume=false,checkOnly=false}={}){
      const controller=new AbortController(),signal=controller.signal
      const job={controller,notify,records,scope,query,field}
      const partial=[],failed=[],hits=[],progress=new Map()
      let finished=0,scheduled=false
      const render=()=>{
        if(signal.aborted)return
        const counts=[...progress.values()]
        job.state={hits:rankResults(hits),partial:[...partial],failed:[...failed],
          progress:counts.filter(v=>v.n<v.total).map(v=>v.label+' '+v.n+'/'+v.total),
          checked:counts.reduce((sum,v)=>sum+v.n,0),known:counts.reduce((sum,v)=>sum+v.total,0),
          finished,total:scope.length,active:finished<scope.length,scope}
        job.notify?.(job.state)
      }
      const schedule=()=>{
        if(scheduled||signal.aborted)return
        scheduled=true
        queueMicrotask(()=>{scheduled=false;render()})
      }
      render()
      job.settled=Promise.all(scope.map(async p=>{
        let incomplete=true
        try{
          incomplete=await findProject(p,{query,field,messages:true,records,resume,checkOnly},signal,
            hit=>{hits.push(hit);schedule()},(phase,n,total)=>{
              progress.set(projectKey(p)+phase,{label:caption(p)+' · '+phase,n,total})
              schedule()
            },(sessions,native)=>{
              // A previously returned title or match can lose its proof
              // between pages. Retire it together with any cached excerpt.
              for(let i=hits.length-1;i>=0;i--){
                const row=hits[i]
                if(row.p===p&&sessions.has(row.s)&&!!row.native===native&&(native||row.kind!=='title'))hits.splice(i,1)
              }
              schedule()
            })
        }catch{}
        if(incomplete){partial.push(caption(p));failed.push(projectKey(p))}
        finished++
        schedule()
      })).then(()=>{render()})
      return job
    }
    const finderCss=`
      .dt-tree .dt-tools{display:flex;align-items:center;gap:4px;padding:0 1px 6px;flex-wrap:wrap}
      .dt-tree .dt-tools>button{padding:0 7px;font-size:var(--hub-ui-13,13px);white-space:nowrap;gap:5px}
      .dt-tree .dt-tools>button:hover,.dt-tree .dt-find button:hover:not(:disabled){background:var(--hover)}
      .dt-tools svg{width:16px;height:16px;flex-shrink:0}
      .dt-tools b,.dt-find .dt-kind{font-size:var(--hub-ui-12,12px);color:light-dark(#205da6,#92c5ff);font-weight:550}
      .dt-tree .dt-find{position:fixed;inset:0;margin:auto;padding:0;width:min(650px,95vw);max-height:min(750px,87vh);border:1px solid #8884;border-radius:17px;color:light-dark(#22252b,#f3f4f6);background:light-dark(#fff,#282a2f);box-shadow:0 16px 75px #0003;font:var(--hub-ui-14,14px)/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;-webkit-app-region:no-drag}
      .dt-find::backdrop{background:#09101740}
      .dt-find>div{display:flex;flex-direction:column;max-height:min(744px,86vh)}
      .dt-find header,.dt-find form,.dt-find .dt-filters,.dt-find footer{display:flex;gap:7px;align-items:center;padding:12px 17px;flex-wrap:wrap}
      .dt-find form{padding-block:0}.dt-find header{justify-content:space-between;padding-bottom:10px}
      .dt-find header strong{font-size:var(--hub-ui-16,16px)}.dt-tree .dt-find button{padding:5px 10px;min-height:0;height:auto}
      .dt-find select,.dt-find input{min-width:0;font:inherit;border:1px solid #8885;color:inherit;background:transparent;padding:7px 9px;border-radius:9px}
      .dt-find select{max-width:42%;font-size:var(--hub-ui-13,13px)}.dt-find input{flex:1;min-width:155px;user-select:text}
      .dt-find small,.dt-find footer,.dt-find .dt-note{color:var(--muted);font-size:var(--hub-ui-12,12px)}
      .dt-find .dt-note{padding:0 17px 9px}
      .dt-find footer{border-top:1px solid #8883;justify-content:space-between}
      .dt-tree .dt-find .dt-primary{background:light-dark(#1762bd,#8bbcff);color:light-dark(#fff,#131d2e);padding-inline:17px}
      .dt-tree .dt-find .dt-primary:hover:not(:disabled){background:light-dark(#1553a1,#a4ceff)}
      .dt-find button:disabled{opacity:.5}.dt-find .dt-results{overflow-y:auto;min-height:142px;padding:4px 7px;overscroll-behavior:contain;border-top:1px solid #8883}
      .dt-tree .dt-find button.dt-hit{display:grid;width:100%;grid-template-columns:minmax(0,1fr) auto;gap:2px 14px;padding:9px 11px}
      .dt-hit>span:first-child,.dt-hit>small{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
      .dt-hit .dt-snippet{grid-column:1/-1;font-size:var(--hub-ui-13,13px);white-space:normal;overflow-wrap:anywhere;opacity:.84}
      .dt-find mark{color:inherit;background:#f4bc514d;border-radius:3px}
      .dt-find .dt-result{display:flex;align-items:center;gap:2px}
      .dt-find .dt-result>.dt-hit{flex:1;min-width:0}
      .dt-find .dt-scope{overflow-y:auto;max-height:110px}
      .dt-find .dt-hit .dt-fact{grid-column:1/-1;white-space:normal;overflow-wrap:anywhere;font-size:var(--hub-ui-12,12px)}
      .dt-find .dt-hit .dt-reason{font-weight:550}
      .dt-find .dt-hit .dt-advice{color:light-dark(#1762bd,#8bbcff)}
      .dt-find .dt-note button{display:inline-flex;color:inherit;text-decoration:underline}
      .dt-find details>summary{cursor:pointer}
      .dt-find .dt-empty{text-align:center;margin:46px 12px;color:var(--muted)}
    `
    function HubTools({projects,jump}){
      const [page,open]=useState(null)
      const memo=useRef(null)
      const entries=triage(projects,true)
      const count=entries.filter(shouldCount).length
      const icon=path=>h('svg',{viewBox:'0 0 20 20',stroke:'currentColor',strokeWidth:1.6,fill:'none',strokeLinecap:'round','aria-hidden':true},h('path',{d:path}))
      return h('div',{className:'dt-tools'},
        h('style',null,finderCss),
        h('button',{type:'button',onClick:()=>open('search')},icon('M14.5 8.5a6 6 0 1 1-12 0 6 6 0 1 1 12 0M13 13l5 5'),'全局搜索'),
        h('button',{type:'button',onClick:()=>open('inbox')},icon('M3 4h14v12H3z M3 11h4l1 2h4l1-2h4'),'待处理',count?h('b',null,count):null),
        h(TaskManager,{projects,jump}),
        page&&h(HubPanel,{page,projects,entries,jump,memo,close:()=>open(null)}))
    }
    function HubPanel({page,projects,entries,jump,memo,close}){
      const inbox=page==='inbox',title=inbox?'待处理中心':'全局搜索'
      const cached=!inbox&&memo?.current?.until>Date.now()?memo.current:null
      const ref=useRef(null),flight=useRef(null),viewport=useRef(null),restore=useRef(cached?.scroll||0)
      const [query,type]=useState(cached?.query||''),[field,choose]=useState(cached?.field||'all'),[project,pick]=useState(cached?.project||'')
      // Only currently visible, local title metadata can be shown immediately.
      const safe=cached?.state&&cached.state.hits.every(hit=>hit.kind==='title'&&!hit.native)&&cached.field==='title'&&!cached.state.active
      const [vendorName,filter]=useState(cached?.vendorName||''),[state,update]=useState(safe?cached.state:null),[category,setCategory]=useState(''),[limit,more]=useState(cached?.limit||60)
      const [expanded,expand]=useState(cached?.expanded||new Set())
      const scopeList=projects.filter(p=>!p.hiddenValidation)
      const selected=scopeList.filter(p=>project==='*'||(!project?(inbox||p.primary):projectKey(p)===project))
      const ready=selected.filter(p=>p.status==='ready')
      const offline=selected.filter(p=>p.status!=='ready')
      const lookup=new Map(projects.map(p=>[projectKey(p),p]))
      const fresh=p=>{const current=lookup.get(projectKey(p));return current?.status==='ready'&&(inbox||!current.hiddenValidation)&&
        current.generation===p.generation&&current.path===p.path}
      const currentScope=useRef(null)
      currentScope.current=scope=>scope.filter(fresh).map(p=>lookup.get(projectKey(p)))
      function dismiss(){
        const job=flight.current
        if(job)job.notify=null
        if(memo&&!inbox)memo.current=query?{query,field,project,vendorName,limit,expanded,until:Date.now()+270000,
          scroll:viewport.current?.scrollTop||0,state:job?.state||state,job}:null
        else job?.controller.abort()
        flight.current=null
        close()
      }
      function stop(){
        const job=flight.current
        if(job){job.controller.abort();job.notify=null;job.state={...job.state,active:false,stopped:true,progress:[]}}
        update(value=>value&&{...value,active:false,stopped:true,progress:[]})
      }
      function reset(){
        stop()
        flight.current=null
        if(memo)memo.current=null
        restore.current=0
        expand(new Set())
        update(null)
        more(60)
        if(viewport.current)viewport.current.scrollTop=0
      }
      function start(e,retry=false){
        e.preventDefault()
        if(!query.trim()||!ready.length)return
        const records=retry?flight.current?.records||new Map():new Map()
        reset()
        flight.current=runFinder(ready,query.trim(),field,records,update,{resume:retry})
      }
      useLayoutEffect(()=>{
        const port=viewport.current
        if(restore.current&&port){
          port.scrollTop=restore.current
          if(port.scrollTop===restore.current)restore.current=0
        }
      },[state?.hits?.length,state?.active])
      useLayoutEffect(()=>{
        const dialog=ref.current
        let present=true
        dialog.showModal()
        dialog.querySelector('input')?.focus()
        if(cached&&viewport.current)viewport.current.scrollTop=cached.scroll
        // Resume only connections that the user actually selected. Never
        // resubmit a keyword to another generation as part of revalidation.
        function verify(previous){
          if(!present||flight.current!==previous)return
          const scope=currentScope.current(previous.scope)
          if(!scope.length){update({...previous.state,hits:[],active:false});return}
          const checked=runFinder(scope,previous.query,previous.field,previous.records,update,{resume:true,checkOnly:true})
          flight.current=checked
          if(previous.state?.stopped)checked.settled.then(()=>{
            if(flight.current===checked)update(value=>({...value,stopped:true}))
          })
        }
        if(cached?.job){
          const prior=cached.job
          flight.current=prior
          if(!safe){
            update({...prior.state,hits:[],active:true})
            prior.notify=value=>update({...value,hits:[],active:true})
            prior.settled.then(()=>{prior.notify=null;verify(prior)})
          }
        }
        // Invalidate when the same authorized client clears its side history.
        // A detached guest cannot share this event: reopening always verifies
        // the proof with that guest's own Host before displaying its matches.
        function invalidate(){
          const job=flight.current
          if(!job)return
          if(job.state?.stopped){
            job.records.clear()
            job.state={...job.state,hits:[]}
            update(job.state)
            return
          }
          job.notify=value=>update({...value,hits:[],active:true})
          update(value=>value&&{...value,hits:[],active:true})
          job.settled.then(()=>{job.notify=null;verify(job)})
        }
        globalThis.addEventListener?.('dsh-search-invalidated',invalidate)
        globalThis.addEventListener?.('focus',invalidate)
        return ()=>{
          present=false;flight.current?.controller.abort();dialog.close()
          globalThis.removeEventListener?.('dsh-search-invalidated',invalidate)
          globalThis.removeEventListener?.('focus',invalidate)
        }
      },[])
      function go({p,s,locator,event}){
        if(!fresh(p))return
        const current=lookup.get(projectKey(p))
        const session=s.sessionId?current.sessions.find(x=>x.sessionId===s.sessionId):s
        if(!session){problem.set('该会话已移动或归档，请刷新。');dismiss();return}
        dismiss()
        jump(current,locator?{...session,locator}:event?{...session,selectedEvent:event.eventId}:session)
      }
      function highlight(text){
        const at=finderText(text).indexOf(finderText(query.trim()))
        if(at<0)return text
        const end=at+query.trim().length
        return h('span',{className:'dt-snippet'},text.slice(0,at),h('mark',null,text.slice(at,end)),text.slice(end))
      }
      function select(name,value,onChange,choices){
        return h('select',{'aria-label':name,value,onChange:e=>{more(60);onChange(e.target.value)}},
          choices.map(([key,text])=>h('option',{key,value:key},text)))
      }
      const instant=[]
      if(!inbox&&!state&&query.trim()&&['title','all'].includes(field)){
        const needle=finderText(query.trim())
        for(const p of ready)for(const s of mergeSessions(p,[])){
          const name=finderText(taskTitle(p,s))
          if(name.includes(needle)||finderText(s.title).includes(needle))instant.push({p,s,kind:'title',snippet:name.includes(needle)?'':s.title})
        }
      }
      const included=(inbox?entries.filter(({p,kind,history})=>(!project||project===projectKey(p))&&(category?kind===category:!history)):state?.hits||instant)
        .filter(({p,s})=>fresh(p)&&(!vendorName||vendor(s)===vendorName)&&
          (inbox||!s.sessionId||lookup.get(projectKey(p)).sessions.some(row=>row.sessionId===s.sessionId)))
      const rows=inbox?included:finderGroups(included,expanded)
      const resumed=state&&ready.some(p=>!state.scope.some(q=>fresh(q)&&projectKey(q)===projectKey(p)))
      const changed=resumed||state?.scope.some(p=>!fresh(p))
      const busy=state?.active
      const summary=inbox?'需操作 '+rows.filter(shouldCount).length+' · 其他 '+rows.filter(r=>!shouldCount(r)).length:!state?(instant.length?'本机已匹配标题，点击搜索可核对全部来源。':''):
        (state.stopped?'已停止 · ':busy?'搜索中 · ':'')+'已完成 '+(state.finished-state.partial.length)+'/'+selected.length+' 个工作区 · '+
        (state.known?state.checked+'/'+state.known+' 份记录 · ':'')+included.length+' 条命中'
      const empty=inbox?'暂无相关任务':!state?'输入关键词，查找会话及其引用的文件和分支':busy?'正在搜索已连接的工作区…':
        state.stopped||state.partial.length||changed||offline.length?'已查记录中没有匹配，仍有内容未核对':'没有匹配的会话'
      return h('dialog',{className:'dt-find',ref,'aria-label':title,
        'data-finder-state':inbox?undefined:!state?'idle':state.stopped?'stopped':busy?'running':
          changed||state.partial.length||offline.length?'partial':'complete',
        'data-finder-scope':inbox?undefined:selected.length,'data-finder-ready':inbox?undefined:ready.length,
        'data-finder-checked':state?.checked||0,'data-finder-known':state?.known||0,
        'data-finder-hits':inbox?undefined:included.length,'data-finder-partial':state?.partial.length||0,
        onCancel:dismiss,onClick:e=>{if(e.target===ref.current)dismiss()}},
        h('div',null,
          h('header',null,h('strong',null,title),h('button',{type:'button',onClick:dismiss,'aria-label':'关闭'+title},'关闭')),
          !inbox&&h('form',{onSubmit:start},h('input',{type:'search','aria-label':'搜索关键词',placeholder:'输入标题、正文、侧聊、分支或文件名',maxLength:128,value:query,
            onChange:e=>{reset();type(e.target.value)}}),
            busy?h('button',{type:'button',onClick:stop},'停止搜索'):h('button',{type:'submit',className:'dt-primary',disabled:!query.trim()||!ready.length},'搜索')),
          h('div',{className:'dt-filters'},
            select('工作区筛选',project,v=>{reset();pick(v)},[
              ...(inbox?[['','所有工作区']]:[['','日常工作区（'+scopeList.filter(p=>p.primary).length+'）'],['*','所有可见工作区']]),
              ...scopeList.map(p=>[projectKey(p),caption(p)])]),
            inbox?select('任务状态筛选',category,setCategory,[['','所有状态'],...triageOrder.map(k=>[k,triageNames[k]])]):
              select('搜索范围',field,v=>{reset();choose(v)},Object.entries(finderFields)),
            select('订阅筛选',vendorName,filter,[['','所有订阅'],...['Codex','AGY','AGY App','DSH'].map(k=>[k,k])])),
          !inbox&&h('div',{className:'dt-note dt-scope'},
            field==='title'?'仅在本机匹配标题，不发送关键词。':
              '点击搜索后，关键词将发送至 '+(ready.filter(p=>p.projectId).map(caption).join('、')||'无可用工作区')+'。订阅仅筛选结果。',
            h('div',null,'按消息展示命中，正文含侧聊。文件和分支只查会话引用与元数据。'),
            state?.progress?.length>0&&h('div',null,state.progress.join('　'))),
          offline.length>0&&h('div',{className:'dt-note'},'未连接 · '+offline.map(p=>caption(p)+'（'+labelStatus[p.status]+'）').join('、')),
          changed&&h('div',{className:'dt-note'},'连接已变化，已隐藏过期结果，请重新搜索。'),
          (state?.partial.length>0||state?.stopped||resumed)&&h('div',{className:'dt-note'},state.partial.length?'部分记录不可用 · '+state.partial.join('、'):'',
            !busy&&h('button',{type:'button',onClick:e=>start(e,true)},'继续查找未完成的记录')),
          h('div',{className:'dt-results',ref:viewport},rows.length?rows.slice(0,limit).map(row=>{
            const {p,s,kind,snippet}=row
            const key=resultKey(p,s)+'|'+kind+'|'+(row.stamp||row.matchId||'')
            const name=taskTitle(p,s)
            const label=inbox?triageNames[row.previousKind||kind]:(row.source==='review'?'审查 · ':row.source==='native'?'原生 · ':row.source==='side'&&kind!=='side'?'侧聊 · ':'')+finderFields[kind]
            return h('div',{className:'dt-result',key},
              h('button',{type:'button',className:'dt-hit','data-finder-kind':inbox?undefined:kind,onClick:()=>go(row),title:caption(p)+' · '+name},
                h('span',null,!inbox&&kind==='title'?highlight(name):name),h('span',{className:'dt-kind'},label),
                h('small',null,[caption(p),vendorLabel(s),limitation(s),s.archived?'归档':'',visibleQueue(s)?'排队 '+visibleQueue(s)+' 条':''].filter(Boolean).join(' · ')),
                h('small',null,dayText(row.at||taskTime(s))),snippet&&highlight(snippet),
                row.reason&&h('span',{className:'dt-fact dt-reason'},row.reason),
                row.evidence&&h('small',{className:'dt-fact'},row.evidence),
                row.action&&h('span',{className:'dt-fact dt-advice'},row.action)),
              row.others>0&&h('button',{type:'button','aria-expanded':expanded.has(row.group),onClick:()=>expand(value=>{
                const next=new Set(value)
                if(next.has(row.group))next.delete(row.group)
                else next.add(row.group)
                return next
              })},expanded.has(row.group)?'收起':'另有 '+row.others+' 条'),
              row.archivable&&h('button',{type:'button',onClick:()=>archiveIssue(row),title:'仅归档这一条提醒，不更改任务或其他提醒'},'归入历史'))
          }):h('div',{className:'dt-empty'},empty),
          rows.length>limit&&h('button',{type:'button',onClick:()=>more(limit+60)},'显示更多 · 还有 '+(rows.length-limit)+' 条')),
          h('footer',{role:'status'},summary,inbox&&h('small',null,'点击任务回到对应会话'))))
    }
    const quotaGroups=[
      {id:'codex',label:'Codex',color:'light-dark(#118975,#5ecdb7)'},
      {id:'gemini',label:'Gemini',color:'light-dark(#4373db,#8eb3ff)'},
      {id:'claude',label:'Claude',color:'light-dark(#bb6236,#efa47d)'},
    ]
    const quotaCss=`
      [data-mac-quota]{
        --mq-muted:var(--dsw-alias-label-secondary,color-mix(in srgb,currentColor 68%,transparent));
        --mq-line:color-mix(in srgb,currentColor 11%,transparent);
        --mq-hover:color-mix(in srgb,currentColor 6%,transparent);
        width:100%;min-width:0;padding:0 9px 5px;box-sizing:border-box;
        font:var(--hub-ui-12,12px)/1.35 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
        font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit);
        container-type:inline-size;-webkit-app-region:no-drag;
      }
      [data-mac-quota] *{box-sizing:border-box}
      [data-mac-quota] button{
        border:none;background:none;color:inherit;cursor:pointer;font:inherit;
        margin:0;min-width:0;padding:6px 8px;border-radius:8px;
      }
      [data-mac-quota] button:hover:not(:disabled){background:var(--mq-hover)}
      [data-mac-quota] button:disabled{opacity:.6;cursor:default}
      [data-mac-quota] button:focus-visible{outline:2px solid var(--dsw-alias-button-info-fill,#3979f3);outline-offset:1px}
      [data-mac-quota] [data-quota-open]{display:block;width:100%;padding:8px 3px;border-radius:12px}
      [data-mac-quota] .mq-top,[data-mac-quota] .mq-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
      [data-mac-quota] .mq-top{margin:0 5px 8px;color:var(--mq-muted);font-size:var(--hub-ui-12,12px);font-weight:500}
      [data-mac-quota] .mq-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:center}
      [data-mac-quota] .mq-gauge{display:grid;justify-items:center;gap:4px;min-width:0}
      [data-mac-quota] .mq-label{max-width:100%;overflow:hidden;text-overflow:ellipsis;color:var(--mq-muted);font-size:var(--hub-ui-11,11px);white-space:nowrap}
      [data-mac-quota] .mq-ring{width:max(42px,3.5em);max-width:100%;aspect-ratio:1;display:grid;place-items:center;position:relative;font-weight:550;letter-spacing:-.25px;font-size:min(9cqi,var(--hub-ui-12,12px))}
      [data-mac-quota] .mq-ring svg{position:absolute;inset:0;width:100%;height:100%;transform:rotate(-90deg)}
      [data-mac-quota] .mq-ring small{font-size:.72em;font-weight:500;margin-left:.5px}
      [data-mac-quota] .mq-ring[data-unknown]{color:var(--mq-muted)}
      [data-mac-quota] dialog{
        position:fixed;inset:auto;margin:0;padding:16px;width:min(334px,calc(100vw - 20px));
        max-height:calc(100vh - 20px);overflow:auto;border:1px solid var(--mq-line);border-radius:17px;
        background:var(--dsw-alias-bg-primary,Canvas);color:var(--dsw-alias-label-primary,CanvasText);
        box-shadow:0 8px 34px #0002;font-size:var(--hub-ui-13,13px);
      }
      [data-mac-quota] dialog::backdrop{background:transparent}
      [data-mac-quota] dialog .mq-title{font-size:var(--hub-ui-15,15px);font-weight:600}
      [data-mac-quota] dialog .mq-item{padding:11px 0;border-bottom:1px solid var(--mq-line)}
      [data-mac-quota] dialog .mq-name{display:flex;align-items:center;gap:7px}
      [data-mac-quota] dialog .mq-name i{border-radius:50%;height:8px;width:8px}
      [data-mac-quota] dialog .mq-detail{color:var(--mq-muted);font-size:var(--hub-ui-12,12px);padding-top:4px}
      [data-mac-quota] dialog .mq-footer{padding-top:12px}
      [data-mac-quota] dialog [data-quota-refresh]{background:var(--mq-hover);min-width:64px}
      [data-mac-quota][data-rail]{padding:0 0 4px;width:44px}
      [data-mac-quota][data-rail] .mq-grid{grid-template-columns:1fr;gap:6px}
      [data-mac-quota][data-rail] .mq-top,[data-mac-quota][data-rail] .mq-label{display:none}
      [data-mac-quota][data-rail] .mq-ring{width:clamp(33px,3.3em,42px);font-size:min(12px,var(--hub-ui-10,10px))}
      @container (max-width:215px){
        [data-mac-quota] .mq-label{font-size:var(--hub-ui-10,10px);letter-spacing:-.25px}
        [data-mac-quota] .mq-ring{width:max(37px,3.4em);font-size:min(9cqi,var(--hub-ui-11,11px))}
      }
      @container (max-width:165px){
        [data-mac-quota] .mq-label{font-size:var(--hub-ui-9,9px);letter-spacing:-.5px}
      }
    `
    function quotaNumber(value){
      if(value>0&&value<1)return '<1'
      if(value<100&&value>99)return '>99'
      return String(Math.round(value))
    }
    function quotaTime(time,reset=false){
      return new Date(time).toLocaleString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23',
        ...(reset?{month:'numeric',day:'numeric'}:{})})
    }
    function timeLeft(ms){
      if(!(ms>0))return null
      const minutes=Math.floor(ms/60000),hours=Math.floor(minutes/60)
      if(hours>=24)return Math.floor(hours/24)+'d'+hours%24+'h'
      if(hours)return hours+'h'+minutes%60+'m'
      return minutes?minutes+'m':'<1m'
    }
    function quotaRows(data,now){
      return quotaGroups.map(group=>{
        const raw=data?.[group.id]
        const valid=Number.isFinite(raw?.usedPercent)&&raw.usedPercent>=0&&raw.usedPercent<=100&&
          (raw.resetsAt===null||Date.parse(raw.resetsAt)>now)
        const remaining=valid?100-raw.usedPercent:null
        return {...group,remaining,countdown:valid?timeLeft(Date.parse(raw.resetsAt)-now):null,
          reset:valid&&raw.resetsAt?quotaTime(raw.resetsAt,true):null,
          used:valid?quotaNumber(raw.usedPercent)+'%':'—',left:valid?quotaNumber(remaining)+'%':'—'}
      })
    }
    function Gauge({group}){
      const {id,label,remaining,color,left}=group
      const known=remaining!==null
      return h('span',{className:'mq-gauge',title:label+' · '+(known?'周额度剩余 '+left:'暂无周额度')},
        h('span',{className:'mq-ring','data-quota-ring':id,'data-unknown':known?undefined:'',
          'data-remaining-percent':remaining??undefined},
          h('svg',{viewBox:'0 0 44 44',fill:'none','aria-hidden':true},
            h('circle',{cx:22,cy:22,r:19.5,stroke:'var(--mq-line)',strokeWidth:3.25,
              strokeDasharray:known?undefined:'3 4'}),
            known&&remaining>0?h('circle',{cx:22,cy:22,r:19.5,pathLength:100,stroke:color,strokeWidth:3.25,
              strokeDasharray:remaining+' 100',strokeLinecap:remaining<3?'butt':'round'}):null),
          known?h('span',null,quotaNumber(remaining),h('small',null,'%')):'—'),
        h('span',{className:'mq-label'},label))
    }
    function MacQuota({wide}){
      const anchor=useRef(null),dialog=useRef(null),reload=useRef(null)
      const [data,display]=useState(null),[busy,working]=useState(true),[open,expand]=useState(false)
      const [cooldown,cool]=useState(false)
      const [,tick]=useState(0)
      useEffect(()=>{
        if(!open)return
        // The clock is local. It never polls a subscription service.
        const clock=setInterval(()=>tick(Date.now()),15000)
        return ()=>clearInterval(clock)
      },[open])
      useEffect(()=>{
        let stopped=false,inflight=false,next=0,timer,unlock
        function schedule(){
          clearTimeout(timer)
          if(stopped||inflight||document.hidden||next===Infinity)return
          timer=setTimeout(()=>void refresh(false),Math.max(0,next-Date.now()))
        }
        async function refresh(manual){
          if(stopped||inflight)return
          inflight=true
          clearTimeout(timer)
          working(true)
          display(null)
          let result
          try{result=await call({action:'mac-weekly',refresh:manual})}
          catch{result={}}
          if(stopped)return
          inflight=false
          const now=Date.now()
          next=result.disabled?Infinity:Number.isFinite(result.nextAt)?Math.max(now+1000,result.nextAt):now+60_000
          clearTimeout(unlock)
          cool(result.manualAt>now)
          if(result.manualAt>now)unlock=setTimeout(()=>cool(false),result.manualAt-now)
          display(result);working(false)
          schedule()
        }
        reload.current=()=>void refresh(true)
        document.addEventListener('visibilitychange',schedule)
        schedule()
        return ()=>{
          stopped=true;reload.current=null
          clearTimeout(timer);clearTimeout(unlock)
          document.removeEventListener('visibilitychange',schedule)
        }
      },[])
      useLayoutEffect(()=>{
        if(!open||!dialog.current)return
        const modal=dialog.current
        const place=()=>{
          const rect=anchor.current?.getBoundingClientRect()
          if(!rect)return
          const size=modal.getBoundingClientRect()
          modal.style.left=Math.max(10,Math.min(rect.left,window.innerWidth-size.width-10))+'px'
          modal.style.top=Math.max(10,Math.min(rect.top-size.height-6,window.innerHeight-size.height-10))+'px'
        }
        modal.showModal()
        place()
        const observer=new ResizeObserver(place)
        observer.observe(modal)
        window.addEventListener('resize',place)
        return ()=>{observer.disconnect();window.removeEventListener('resize',place);modal.close()}
      },[open])
      if(data?.disabled)return null
      const groups=quotaRows(data,Date.now())
      const description='Mac 周额度剩余 · '+groups.map(g=>g.label+' '+g.left).join(' · ')
      return h('div',{'data-mac-quota':'','data-rail':wide===false?'':undefined},
        h('button',{ref:anchor,'data-quota-open':'',type:'button','aria-haspopup':'dialog',
          'aria-label':description,'aria-expanded':open,'aria-busy':busy,onClick:()=>expand(true)},
          h('span',{className:'mq-top'},h('span',null,'Mac · 周额度剩余'),
            h('svg',{width:14,height:14,viewBox:'0 0 16 16','aria-hidden':true,fill:'none'},
              h('path',{d:'M4 10l4-4 4 4',stroke:'currentColor',strokeWidth:1.5,strokeLinecap:'round',strokeLinejoin:'round'}))),
          h('span',{className:'mq-grid'},...groups.map(g=>h(Gauge,{key:g.id,group:g})))),
        open?h('dialog',{ref:dialog,'aria-label':'Mac 周额度',onCancel:()=>expand(false),
          onClick:e=>{if(e.target===dialog.current)expand(false)}},
          h('div',{className:'mq-row'},h('span',{className:'mq-title'},'Mac 周额度'),
            h('button',{type:'button','aria-label':'关闭额度详情',onClick:()=>expand(false)},'×')),
          ...groups.map(g=>h('div',{className:'mq-item',key:g.id},
            h('div',{className:'mq-row'},h('span',{className:'mq-name'},h('i',{style:{background:g.color}}),g.label),
              h('span',null,g.remaining===null?'—':'剩余 '+g.left)),
            h('div',{className:'mq-row mq-detail'},h('span',null,g.remaining===null?(busy?'正在读取…':'暂无周额度'):'已用 '+g.used),
              h('span',null,g.reset?g.reset+' 重置 · '+g.countdown:g.remaining===null?'':'重置时间未知')))),
          h('div',{className:'mq-row mq-footer'},
            h('span',{className:'mq-detail',role:'status'},busy?'正在读取 Mac 订阅…':
              data?.checkedAt?'上次检查 '+quotaTime(data.checkedAt):'读取失败，稍后重试'),
            h('button',{type:'button','data-quota-refresh':'',disabled:busy||cooldown,onClick:()=>reload.current?.()},
              busy?'刷新中':cooldown?'稍后刷新':'刷新')),
          h('div',{className:'mq-detail'},'已切换 CLI 账号？刷新后显示新账号的周额度。')):null)
    }
    function apply(ctx){
      if(!window.dshDesktop?.browser)return
      installTypography(ctx)
      ctx.effect(()=>{
        let stopped=false,timer,registered=false
        const warmer=remoteWarmup()
        prepareRemote=warmer.schedule
        const style=document.createElement('style')
        style.textContent=css+quotaCss+editStyle
        const disposers=[]
        disposers.push(listenLinks(openChrome),installEdit(ctx))
        const newConversation=e=>{
          const button=e.target.closest?.('button[aria-keyshortcuts]')
          if(!button||!inPanel(ctx)||!/^新(建)?(会话|对话)$|^New (session|chat)$/i.test(button.ariaLabel||''))return
          const current=selection.get()
          if(!current)return
          e.preventDefault();e.stopPropagation()
          const project=catalog.get().find(p=>projectKey(p)===projectKey(current.p))
          if(project?.status==='ready')navigate(ctx,project,{})
          else problem.set('工作区尚未连接。')
        }
        document.addEventListener('click',newConversation,true)
        disposers.push(()=>document.removeEventListener('click',newConversation,true))
        function register(name,options,component){
          disposers.push(ctx.slots.inject(name,()=>ctx.slots.register({name,...options,inject:()=>({ctx})},component)))
        }
        register('sidebar.footer.action',{id:'dsh-mac-quota',order:-45},MacQuota)
        // The Host starts SSH immediately. Sample only its cached snapshots
        // during startup so a ready profile does not wait a full polling cycle.
        const startupUntil=performance.now()+8000
        let localUpdate=0,signals=null
        const readSignals=async()=>{
          if(performance.now()<localUpdate)return signals
          signals=await post(endpoint,{action:'hub-pulses'},AbortSignal.timeout(2500)).catch(()=>null)
          localUpdate=performance.now()+2500
          return signals
        }
        const poll=async()=>{
          try{
            const [result,localEvents]=await Promise.all([call({action:'tree'}),readSignals()])
            if(stopped||!Array.isArray(result.projects))return
            const changes=result.projects
            for(const p of changes){
              if(local(p)){
                const old=catalog.get().find(x=>projectKey(p)===projectKey(x))
                p.localPulses=localEvents?.events||old?.localPulses||{}
                p.localRecovery=localEvents?.recovery||old?.localRecovery||{}
                p.localStates=localEvents?.states||old?.localStates||{}
                p.signalsMissing=!localEvents
              }
              const prev=catalog.get().find(f=>projectKey(f)===projectKey(p))
              if(!prev||prev.generation!==p.generation||p.status!=='ready')continue
              const previous=new Map(prev.sessions.map(s=>[s.sessionId,s]))
              for(const s of p.sessions){
                const before=previous.get(s.sessionId)
                if(s.signalsMissing&&before){
                  s.facts=before.facts
                  s.pulse=before.pulse
                  s.recovery=before.recovery
                }
                s.unread=Boolean(before&&blueTasks.get().has(taskKey(p,s)))
              }
            }
            catalog.set(changes)
            warmer.initial(changes)
            if(!registered){
              document.head.append(style)
              register('shell.overlay',{id:'dsh-task-banners',order:3},TaskNotices)
              register('main',{key:nativePanel},Main)
              register('shell.overlay',{id:'dsh-tree-views',order:1},GuestLayer)
              register('sidebar.workspaces',{priority:-90},Sidebar)
              registered=true
            }
          }catch(error){
            if(!registered)console.error('project tree registration',error.message)
            if(registered&&!stopped)catalog.set(catalog.get().map(p=>local(p)?p:{...p,status:'offline',sessions:p.sessions.map(s=>({...s,running:null,pending:null}))}))
          }
          const starting=performance.now()<startupUntil&&catalog.get().some(p=>!local(p)&&p.status==='connecting')
          if(!stopped)timer=setTimeout(poll,starting?200:registered?3000:8000)
        }
        void poll()
        return ()=>{stopped=true;clearTimeout(timer);warmer.close();prepareRemote=()=>{};style.remove();for(const dispose of disposers.reverse())dispose?.()}
      },'multi-host project tree')
    }
