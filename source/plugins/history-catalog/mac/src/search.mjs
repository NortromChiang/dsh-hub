// Queries stay on the selected authenticated hosts. Only authorized visible
// matches leave their Host. Never index model traces, raw tool
// output, environment values, system messages or attachment contents.
import { randomUUID } from 'node:crypto'
import { digest, fold, privateIndex } from './search-index.mjs'
import { classifyHistory, itemSource, historyEvent } from './history-projection.mjs'

const sid = /^session-[a-f0-9]{8}-[a-f0-9]{4}-[45][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu
const entry = /^[a-f0-9]{64}$/u
const glob = /[^\s\x00-\x1f\x7f]/u
const historical = /^\[(?:历史工具记录|历史系统消息|原生内容缺失|历史附件)\]/u

export function validSearch(body) {
  return Object.keys(body).every(key => ['action','projectId','workspaceId','query','field','keys','cursor','locate','messages','verify'].includes(key))
    && (body.messages===undefined || body.messages===true&&body.locate===true&&body.field!=='location')
    && (body.verify===undefined || body.verify===true&&body.messages===true&&!body.cursor&&body.query==='?')
    && (body.locate === undefined || body.locate === true)
    && typeof body.query === 'string' && body.query.length <= 128 && glob.test(body.query)
    && !/[\x00-\x1f\x7f]/u.test(body.query)
    && (['all','text','file','branch','side'].includes(body.field)
      || body.field === 'location' && /^[a-f0-9-]{36}$/u.test(body.query) && body.keys?.length === 1 && !body.cursor)
    && Array.isArray(body.keys) && body.keys.length > 0 && body.keys.length <= (body.messages ? 128 : 16)
    && body.keys.every(key => typeof key === 'string' && (sid.test(key) || entry.test(key)))
    && new Set(body.keys).size === body.keys.length
    && (body.cursor === undefined || typeof body.cursor === 'string' && /^[0-9a-f-]{36}$/u.test(body.cursor))
}

function matcher(query, filter, collect) {
  const needle = fold(query.trim())
  function match(field, value) {
    if (typeof value !== 'string' || (filter !== 'all' && field !== filter && !(filter === 'text' && field === 'side'))) return
    if (collect) { collect(field,value); return }
    const text = value.normalize('NFC')
    const i = text.toLowerCase().indexOf(needle)
    if (i < 0) return
    const start = Math.max(0, i - 34), end = i + needle.length + 45
    const snippet = text.slice(start,end).replace(/[\s\x00-\x1f\x7f]+/gu,' ').trim()
    return {field, snippet: (start ? '…' : '') + snippet + (end < text.length ? '…' : '')}
  }
  function references(value, shell = false) {
    if (typeof value !== 'string' || filter === 'text' || (!collect && !fold(value).includes(needle))) return
    // Never tokenize arbitrary shell arguments, which can contain credentials.
    // Accept only the branch operand of an explicit git operation in tool calls.
    const branches = shell
      ? /(?:^|[;&|\n])\s*git\s+(?:checkout|switch|branch|merge|rebase)\s+(?:-[\w-]+\s+)*["']?([\w.\-/\p{L}]+)/giu
      : /(?:\bgit\s+(?:checkout|switch|branch|merge|rebase)\s+(?:-[\w-]+\s+)*|\brefs\/heads\/|(?:分支|branch)\s*(?:[：:=]\s*)?)["'`]?([\w.\-/\p{L}]+)/giu
    for (const m of value.matchAll(branches)) {
      const result = match('branch', m[1])
      if (result) return result
    }
    if (shell) return
    for (const token of value.split(/[\s`"'=<>:,()\[\]{};|，。]+/u)) {
      if (token.length > 1024 || !/[/.]/u.test(token) || token.startsWith('//')) continue
      const result = match('file', token)
      if (result) return result
    }
  }
  function paths(data) {
    if (!data || typeof data !== 'object') return
    for (const value of [data.file_path, data.filePath, data.path, data.target_file, data.filename]) {
      const result = match('file', value)
      if (result) return result
    }
    for (const change of Array.isArray(data.changes) ? data.changes : []) {
      const result = match('file', change?.path ?? change?.file_path)
      if (result) return result
    }
    return match('branch', data.branch) || references(data.command, true)
  }
  function message(value,meta,native=false) {
    if (!value || !['user','assistant'].includes(value.role)) return
    for (const part of Array.isArray(value.content) ? value.content : []) {
      if (part?.type !== 'text') continue
      const text = part.text
      if (typeof text !== 'string' || historical.test(text)) continue
      const allowed=native
        ? ['human','assistant'].includes(classifyHistory({...value,text,imported:true}))
        : itemSource(meta,value,text).share
      if(!allowed)continue
      const result = match('text', text) || references(text)
      if (result) return result
    }
  }
  return {
    row({field,value}) {
      return match(field,value)
    },
    event({type, data},meta) {
      if (type === 'assistant/message') return message(data?.message,meta)
      if (type === 'user/message' && !data?.source?.form) return message(data,meta)
      if (type === 'tool/call') {
        let args = data?.arguments
        if (typeof args === 'string') {
          try { args = JSON.parse(args) } catch { return }
        }
        return paths(args)
      }
      if (type === 'workspace/changes') return paths(data)
    },
    item(row) {
      const item = row?.item ?? row
      if (['commandExecution','fileChange'].includes(item?.type)) return paths(item)
      if (!['userMessage','agentMessage'].includes(item?.type)) return
      return message({role:item.type === 'userMessage' ? 'user' : 'assistant',
        source:item.source,content: Array.isArray(item.content) ? item.content : [{type:'text', text:item.text}]},null,true)
    },
    branch: value => match('branch', value),
    side(value){match('side',value);references(value)},
  }
}

// Every row must have an exact provenance anchor. Link paths extracted from a
// message to that message, not to the first DOM node containing the filename.
function projectPage(render) {
  const rows=[]
  let location={},cost=0,seen=new Set()
  const collect=matcher('', 'all', (field,value) => {
    if(!value||seen.has(field+value)||field!=='text'&&field!=='side'&&value.length>4096)return
    seen.add(field+value)
    rows.push({field,value,location})
    cost+=value.length+128
  })
  render(collect,where=>{location=where;seen=new Set()})
  return {rows,cost}
}

function memoryIndex(limit) {
  const records=new Map()
  let total=0
  const drop=key=>{total-=records.get(key)?.cost??0; records.delete(key)}
  return {
    drop,
    read(key,revision){
      const record=records.get(key)
      if(!record)return
      drop(key)
      if(record.revision!==revision||record.until<Date.now())return
      records.set(key,record);total+=record.cost
      return record.rows
    },
    write(key,revision,rows,ttl){
      if(!revision)return
      const cost=rows.reduce((n,x)=>n+x.value.length+128,128)
      if(cost>limit)return
      drop(key)
      while(records.size&&total+cost>limit)drop(records.keys().next().value)
      records.set(key,{rows,revision,cost,until:Date.now()+ttl});total+=cost
    },
    clear(){records.clear();total=0},
  }
}

function appendable(old,next) {
  // The DSH jsonl append/truncate contract uses dev:ino:size:mtime:ctime.
  // Other storage providers and migration tokens must rebuild this record.
  const a=/^(\d+:\d+):(\d+):\d+:\d+$/u.exec(old)
  const b=/^(\d+:\d+):(\d+):\d+:\d+$/u.exec(next)
  return a&&b&&a[1]===b[1]&&BigInt(b[2])>BigInt(a[2])
}
const revisionOf=({record,sourceRevision},owner)=>record.updatedAt&&record.accountScope?
  digest([record.accountScope,record.storeId,record.nativeId,record.updatedAt,record.archived,
    record.branch,record.cwd,record.vendor,sourceRevision,owner?.ownerSessionId,owner?.taskRole]):undefined
const sideStamp=page=>page?digest([page.sideRevision,page.sideBefore,page.sideTurns.map(t=>[t.requestId,t.status,t.question,t.text])]):''
const putRows=(state,page)=>{
  state.rows??=[]
  state.cost=(state.cost??0)+page.cost
  if(state.cost>64_000_000)throw Error('Oversized conversation')
  for(const row of page.rows)state.rows.push(row)
}
const later=()=>new Promise(resolve=>setImmediate(resolve))
const check=(state,key,value)=>{
  if(Object.hasOwn(state,key)&&state[key]!==value)throw Error('Search source changed')
  state[key]=value
}

export function createSessionSearch({persistence,catalog,sidePage,reviewRows,indexPath,budgetMs=6500,indexLimit=16_000_000}) {
  const disk=privateIndex(indexPath)
  const index=memoryIndex(indexLimit)
  const pages=new Map(),locations=new Map()
  async function snapshot(id,cwd,signal) {
    if(!persistence?.stat)return
    const stat=await persistence.stat(id,{signal})
    if(!stat||stat.header?.id!==id||stat.header.cwd!==cwd)throw Error('Session changed')
    return stat.revision
  }
  async function mainRows(key,id,cwd,revision,state,signal,expired) {
    const handle=await persistence.open(id,'read',{signal})
    try {
      if(handle.header.id!==id||handle.header.cwd!==cwd)throw Error('Session changed')
      if(!state.offset&&revision&&indexPath){
        const old=disk.info(key)
        if(old?.state.offset&&appendable(old.revision,revision)){
          const {offset,boundary}=old.state
          const probe=await handle.read(offset-1,1,{signal})
          if(probe.events.length===1&&digest(probe.events[0])===boundary){
            Object.assign(state,old.state,{previous:old.revision})
          }
        }
      }
      do {
        signal.throwIfAborted()
        const {events}=await handle.read(state.offset??0,128,{signal})
        putRows(state,projectPage((select,at)=>{
          if(!state.offset)select.branch(handle.header.gitInfo?.branch??handle.header.branch)
          for(const event of events){
            const {type,data}=event
            const meta=state.meta
            state.meta=undefined
            if(type===historyEvent+'/item'){
              // No raw tool details or telemetry in continuations.
              state.meta={itemId:data?.itemId,type:data?.type,role:data?.role,origin:data?.origin}
              continue
            }
            if(type==='turn/start')state.turn=data?.turn
            const msg=type==='user/message'?data:data?.message
            at({seq:event.seq,turn:data?.turn??state.turn,step:data?.step,
              messageId:msg?.id,role:msg?.role,event:type,importedId:meta?.itemId,
              callId:type==='tool/call'?data?.callId:undefined})
            select.event(event,meta)
          }
        }))
        state.offset=(state.offset??0)+events.length
        if(events.length)state.boundary=digest(events.at(-1))
        if(events.length<128){
          if(revision&&await snapshot(id,cwd,signal)!==revision)throw Error('Log changed')
          if(revision){
            const {offset,boundary,turn,meta}=state
            const committed=disk.commit(key,revision,{offset,boundary,turn,meta},state.rows,state.previous)
            if(state.previous){
              if(!committed)throw Error('Rebuild required')
              return null
            }
            if(!committed)index.write(key,revision,state.rows,600000)
          }
          return state.rows
        }
        await later()
      }while(!expired())
    } finally {await handle.close()}
  }
  async function nativeRows(scoped,state,signal,expired) {
    const agy=scoped.record.vendor==='agy'
    if(!state.rows)putRows(state,projectPage(select=>select.branch(scoped.record.branch)))
    do {
      signal.throwIfAborted()
      if((state.steps=(state.steps??0)+1)>20000)throw Error('Session too long')
      if(agy&&!state.turns?.length){
        const page=await scoped.readPage({kind:'turns',cursor:state.turnCursor,limit:50})
        state.turns=page.items.map(item=>item.id)
        if(page.nextCursor&&page.nextCursor===state.turnCursor)throw Error('Cursor stalled')
        state.turnCursor=page.nextCursor
        if(!state.turns.length){
          if(state.turnCursor)continue
          if(page.limitation)throw Error('Unavailable transcript')
          break
        }
      }
      const turnId=state.turns?.[0]
      const page=await scoped.readPage({kind:'items',turnId,cursor:state.cursor,limit:50})
      const cursor=agy?{turns:state.turns.slice(),items:state.cursor,directory:state.turnCursor}:state.cursor
      putRows(state,projectPage((select,at)=>{
        if(page.branch&&page.branch!==scoped.record.branch&&!state.branch){
          select.branch(page.branch);state.branch=true
        }
        for(const row of page.items){
          if(turnId&&row.item&&row.turnId!==turnId)throw Error('Turn changed')
          const item=row.item??row
          at({itemId:item.id,turnId:row.turnId??turnId,cursor,event:item.type})
          select.item(row)
        }
      }))
      if(!page.items.length&&page.limitation&&!page.nextCursor)throw Error('Unavailable transcript')
      if(!page.nextCursor){
        state.turns?.shift()
        if(!state.turns?.length&&!state.turnCursor)break
      }else if(state.cursor===page.nextCursor)throw Error('Cursor stalled')
      state.cursor=page.nextCursor??undefined
      if(expired())return
    }while(true)
    return state.rows
  }
  async function sideRows(key,id,projectId,first,stamp,signal,expired,state) {
    const cached=index.read(key,stamp)
    if(cached)return cached
    do {
      signal.throwIfAborted()
      const side=state.before?await sidePage(id,projectId,state.before):first
      if(side.sideRevision!==first.sideRevision)throw Error('Side history changed')
      putRows(state,projectPage((select,at)=>{
        for(const turn of side.sideTurns)for(const part of ['question','text']){
          const value=turn[part]
          if(typeof value!=='string')continue
          at({requestId:turn.requestId,part,sideRevision:first.sideRevision})
          select.side(value)
        }
      }))
      if(!side.sideBefore){
        index.write(key,stamp,state.rows,60000)
        return state.rows
      }
      if(side.sideBefore>=(state.before??Number.MAX_SAFE_INTEGER))throw Error('Side cursor stalled')
      state.before=side.sideBefore
    }while(!expired())
  }
  function remember(scope,key,owner,revision,sideRev,point) {
    const locator=randomUUID()
    while(locations.size>=16384)locations.delete(locations.keys().next().value)
    locations.set(locator,{scope,key,owner,revision,sideRev,point,until:Date.now()+600000})
    return locator
  }
  async function locate(body,scope,workspace,signal) {
    const saved=locations.get(body.query)
    if(!saved||saved.until<Date.now()||saved.scope!==scope||![saved.key,saved.owner].includes(body.keys[0]))
      throw Error('Stale match')
    const {key,owner,point}=saved
    if(entry.test(key)){
      const batch=catalog.searchBatch?.(body.projectId)
      const source=batch?await batch.resolve(key):await catalog.resolveImport({projectId:body.projectId,entryKey:key})
      const active=source.taskOwner?.()
      if(active?.taskRole==='side'||active?.ownerSessionId!==owner||saved.revision!==revisionOf(source,active)||
          (owner&&workspace.sessionIds&&!workspace.sessionIds.includes(owner)))throw Error('Owner changed')
      await batch?.verify()
    }else{
      if(saved.revision!==undefined&&saved.revision!==await snapshot(key,workspace.path,signal))throw Error('Session changed')
      if(point.reviewId&&!reviewRows?.(key,body.projectId,workspace.path).some(row=>
        row.location.reviewId===point.reviewId&&row.field===point.field&&row.location.path===point.path))
        throw Error('Review expired')
      if(point.requestId&&sideStamp(await sidePage(key,body.projectId))!==saved.sideRev)throw Error('Side history changed')
    }
    signal.throwIfAborted()
    return point
  }
  async function search(body,workspace,signal) {
    const {query,keys,field,projectId,workspaceId,cursor,messages,verify}=body
    const scope=JSON.stringify([projectId,workspaceId,workspace.path])
    if(field==='location')return locate(body,scope,workspace,signal)
    // Keep a bounded amount of private native data until the final proof.
    // Legacy clients still receive at most 64 matches per response.
    let held=0
    const capacity=messages&&keys.length>16?256:64
    const expires=Date.now()+budgetMs,expired=()=>Date.now()>=expires||held>=4_000_000
    const stamp=digest([scope,keys,query,field,body.locate,messages,verify])
    const job=cursor?pages.get(cursor):{stamp,index:0,state:{}}
    if(!job||job.stamp!==stamp||job.until<Date.now())throw Error('Stale search')
    if(cursor)pages.delete(cursor)
    const finder=matcher(query,field),needle=fold(query.trim())
    const hits=[],proofs={},failed=[],confirm=[],commit=[]
    const batch=keys.some(k=>entry.test(k))?catalog.searchBatch?.(projectId):undefined
    // JSONL stat reads the generation header as well as file metadata.
    // Overlap those reads only within this authorized request. All returned
    // DSH hits and client-side cache proofs still get a fresh final check.
    const pending=new Map()
    async function revisionAt(at){
      if(!pending.has(at)){
        const end=Math.min(at+(messages?8:1),keys.length)
        for(let i=at;i<end;i++){
          if(entry.test(keys[i]))continue
          pending.set(i,snapshot(keys[i],workspace.path,signal).then(value=>({value}),error=>({error})))
        }
      }
      const result=await pending.get(at)
      pending.delete(at)
      if('error' in result)throw result.error
      return result.value
    }
    let skipped=0
    do {
      signal.throwIfAborted()
      const id=keys[job.index],state=job.state,start=hits.length,key=digest([scope,id])
      try {
        const native=entry.test(id)
        const source=native?(batch?await batch.resolve(id):await catalog.resolveImport({projectId,entryKey:id})):undefined
        const owner=source?.taskOwner?.()
        const hidden=owner?.taskRole==='side'||(owner?.ownerSessionId&&workspace.sessionIds&&!workspace.sessionIds.includes(owner.ownerSessionId))
        const revision=native?revisionOf(source,owner):field!=='side'?await revisionAt(job.index):undefined
        if(!native&&field==='side'&&!sidePage)throw Error('Side history unavailable')
        const first=!native&&sidePage?await sidePage(id,projectId):undefined
        const sideRev=sideStamp(first)
        const review=!native&&field!=='side'&&reviewRows?reviewRows(id,projectId,workspace.path):[]
        const reviewDigest=digest(review)
        const proof=digest([scope,id,revision,sideRev,reviewDigest,owner?.ownerSessionId,owner?.taskRole,hidden])
        check(state,'proof',proof)
        proofs[id]=proof
        if(hidden){index.drop(key);disk.drop(key)}
        if(!hidden){
          if(review.length)confirm.push(()=>{if(digest(reviewRows(id,projectId,workspace.path))!==reviewDigest)throw Error('Review changed')})
          if(first)confirm.push(async()=>{if(sideStamp(await sidePage(id,projectId))!==sideRev)throw Error('Side history changed')})
          if(!native&&revision!==undefined)confirm.push(async()=>{if(await snapshot(id,workspace.path,signal)!==revision)throw Error('Session changed')})
        }
        if(!hidden&&!verify){
          const lanes=native?(field==='side'?[]:['native']):[...(field==='side'?[]:['main']),...(first?['side']:[]),...(review.length?['review']:[])]
          for(let lane=state.lane??0;lane<lanes.length;lane++){
            const which=lanes[lane]
            const part=state.part??={}
            let rows,direct=false
            const read=()=>disk.query(key,revision,needle,part.after??0,256)
            if(part.complete)rows=part.rows
            else if(which==='review')rows=review
            else if(which==='side')rows=await sideRows(key+':side',id,projectId,first,sideRev,signal,expired,part)
            else {
              if(revision&&indexPath){rows=read();direct=!!rows}
              if(!rows)rows=index.read(key,revision)
              if(!rows){
                if(which==='native'){
                  rows=await nativeRows(source,part,signal,expired)
                  if(rows&&revision){
                    held+=part.cost
                    const fresh=rows
                    commit.push(()=>{if(!disk.commit(key,revision,{},fresh))index.write(key,revision,fresh,60000)})
                  }
                }else rows=await mainRows(key,id,workspace.path,revision,part,signal,expired)
                if(rows===null){rows=read();direct=true}
                else if(rows&&revision&&indexPath){
                  const warm=read()
                  if(warm){rows=warm;direct=true}
                }
              }
            }
            if(!rows)break
            let more=false
            do {
              more=false
              for(let i=direct?0:part.next??0;i<rows.length;i++){
                const row=rows[i],hit=finder.row(row)
                if(hit){
                  const loc=row.location??{}
                  const ref=(row.field==='file'||row.field==='branch')?row.value:undefined
                  const anchor=loc.reviewId?[loc.reviewId]:loc.requestId?[loc.requestId,loc.part]:loc.itemId?[loc.turnId,loc.itemId]:
                    loc.seq!==undefined?[loc.seq,loc.messageId]:['meta',i]
                  const repeated=field==='all'&&(loc.messageId||loc.role||loc.requestId||['userMessage','agentMessage'].includes(loc.event))
                  const matchId=digest([scope,id,anchor,repeated?null:ref]).slice(0,24)
                  if(part.last!==matchId){
                    if(messages&&hits.length>=capacity){more=true;break}
                    const result={key:id,...hit}
                    if(messages){
                      result.matchId=matchId
                      result.source=which
                      if(which==='native'&&owner?.ownerSessionId)result.owner=owner.ownerSessionId
                    }
                    if(body.locate)result.locator=remember(scope,id,owner?.ownerSessionId,revision,sideRev,{
                      query,...hit,...loc,...(native?{entryKey:id,vendor:source.record.vendor}:{}),...(ref?{reference:ref}:{}),
                    })
                    part.last=matchId
                    hits.push(result)
                    if(!messages)break
                  }
                }
                if(direct)part.after=row.rowid
                else part.next=i+1
              }
              if(more||!messages&&hits.length>start||!direct||rows.length<256)break
              rows=read()
              if(!rows)throw Error('Index changed')
            }while(true)
            if(more){
              if(!direct){part.rows=rows;part.complete=true}
              break
            }
            state.lane=lane+1
            delete state.part
            if(!messages&&hits.length>start)break
          }
          if(state.part)break
        }
      }catch{
        signal.throwIfAborted()
        hits.length=start
        delete proofs[id]
        failed.push(id);skipped++
        index.drop(key);index.drop(key+':side')
      }
      job.index++
      job.state={}
    }while(job.index<keys.length&&!expired()&&hits.length<capacity)
    await Promise.all(confirm.map(fn=>fn()))
    await batch?.verify()
    signal.throwIfAborted()
    for(const write of commit)write()
    const result={hits,skipped,...(messages?{proofs,failed,processed:job.index}:{})}
    if(job.index===keys.length)return result
    result.nextCursor=randomUUID()
    job.until=Date.now()+120000
    for(const [k,v] of pages)if(v.until<Date.now()||pages.size>=32)pages.delete(k)
    pages.set(result.nextCursor,job)
    return result
  }
  search.close=()=>{disk.close();pages.clear();locations.clear();index.clear()}
  return search
}
