// Classify only source metadata issued by the Host. In old imports the envelope
// itself was discarded. An apparent frame there is ambiguous, not a command.
const machine = new Map([
  ['schedule','schedule'], ['goal','goal'], ['session-auto-resume','system'],
  ['system-prompt','system'], ['hook','system'], ['system','system'],
  ['tool','tool'], ['tool-result','tool'], ['heartbeat','system'],
])
const suspicious = /^\s*(?:<system-reminder(?:\s|>)|<heartbeat(?:\s|>)|\[SCHEDULE (?:REMINDER(?: BATCH)?|CHANGE)\](?:\s|$)|\[GOAL (?:REMINDER|UPDATE)\])/iu
const kinds=new Set(['human','assistant','schedule','goal','system','tool','attachment','unknown'])
export function classifyHistory({role,text,source,imported=false,type}) {
  if (type==='attachment'||type==='tool') return type
  if (type==='unavailable') return 'unknown'
  if (source?.form || role==='system') return 'system'
  if (machine.has(source?.kind)) return machine.get(source.kind)
  if (role==='assistant') return 'assistant'
  if (role!=='user') return 'unknown'
  if (['user','retry'].includes(source?.kind) && (!imported||source.rpcId||source.author==='human')) return 'human'
  if (imported && suspicious.test(text||'')) return 'unknown'
  if (source?.kind && !['user','retry'].includes(source.kind)) return 'unknown'
  return 'human'
}
export const historyLabel = {
  human:'我', assistant:'助手', schedule:'自动任务', goal:'目标续轮', system:'系统记录',
  tool:'历史工具', attachment:'历史附件', unknown:'来源待确认',
}
export const nativeStatus = value => ({
  failed:'失败', error:'失败', interrupted:'中断', cancelled:'取消', canceled:'取消',
  aborted:'中止', blocked:'受阻', completed:'完成', success:'完成',
})[value] || '未知'
export const historyEvent='plugin:local/history-import'
export function itemSource(meta, message, text) {
  const origin = meta && kinds.has(meta.origin) ? meta.origin : classifyHistory({
    role:meta?.role??message.role, text, source:message.source, imported:Boolean(meta), type:meta?.type,
  })
  return { origin, label:historyLabel[origin], share:origin==='human'||origin==='assistant' }
}

// Historical provenance is inert. Never reconstruct commands/approvals from a
// display row. Tool text is returned only on an explicit, scoped detail read.
export function historyView({importer,persistence,authorize}){
  return async ({sessionId,detailSeq},signal)=>{
    const scope=importer.sideScope(sessionId)
    if(!scope)return {turns:{}}
    const ws=await authorize(sessionId)
    if(!ws||!await importer.resolveBoundSource(scope))throw Error('Unavailable history source')
    const handle=await persistence.open(sessionId,'read',{signal})
    const turns=Object.create(null)
    let current,meta,detail,done=false
    try{
      if(handle.header.id!==sessionId||handle.header.cwd!==ws.path)throw Error('Moved session')
      for(let off=0;off<524288&&!done;off+=256){
        signal?.throwIfAborted()
        const {events}=await handle.read(off,256,{signal})
        for(const event of events){
          const {type,data,seq}=event
          if(!off&&seq===0&&type!==historyEvent){done=true;break}
          if(type==='turn/start')current={turn:data.turn,items:[]}
          if(!current)continue
          if(type===historyEvent+'/turn'){
            current.status=nativeStatus(data.status)
            turns[current.turn]=current
          }else if(type==='step/start'&&!current.status){done=true;break}
          else if(type===historyEvent+'/item')meta=data
          else if(meta && (type==='user/message'||type==='assistant/message')){
            const m=type==='user/message'?data:data.message
            const text=m.content?.find(x=>x.type==='text')?.text
            const info=itemSource(meta,m,text)
            if(!info.share){
              const tool=info.origin==='tool'
              current.items.push({seq,label:info.label,tool,origin:info.origin,
                ...(type==='user/message'?{messageId:m.id}:{})})
              if(tool&&seq===detailSeq)detail=String(meta.detail??'无详情').slice(0,30000)
            }
            meta=undefined
          }
        }
        if(events.length<256)break
      }
      if((await authorize(sessionId))?.path!==ws.path||importer.sideScope(sessionId)?.entryKey!==scope.entryKey)
        throw Error('Source changed')
      return detailSeq===undefined?{turns}:{detail}
    }finally{await handle.close()}
  }
}
