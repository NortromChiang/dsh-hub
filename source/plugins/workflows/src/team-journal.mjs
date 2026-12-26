import {check} from './plan.mjs'

export const terminal = run=>['completed','cancelled'].includes(run.phase)
export const pending = entry=>!['settled','cancelled','closedByOwner'].includes(entry.phase)
const serialize=JSON.stringify
const rows = result=>result.map(r=>JSON.parse(r.data))

// Its own tables allow the previous Host to read its existing history without
// discovering new requests to execute. Both use the same workspace write lock.
export function teamJournal(db,tx){
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const set=(sql,...args)=>db.prepare(sql).run(...args)
  tx(()=>{
    db.exec(`
      CREATE TABLE IF NOT EXISTS collab_meta (version INTEGER PRIMARY KEY);
      INSERT OR IGNORE INTO collab_meta VALUES (1);
      CREATE TABLE IF NOT EXISTS collab_runs (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, owner TEXT NOT NULL,
        creation TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, phase TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collab_bindings (
        session TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES collab_runs(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collab_outbox (
        id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES collab_runs(id),
        session TEXT NOT NULL, phase TEXT NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS collab_active_session ON collab_outbox(session)
        WHERE session != '' AND phase IN ('sending','sent','unknown');
      CREATE TABLE IF NOT EXISTS collab_log (
        run TEXT REFERENCES collab_runs(id), version INTEGER, data TEXT NOT NULL, PRIMARY KEY(run,version));
    `)
    check(!get('SELECT 1 FROM collab_meta WHERE version<>1'),'协作账本版本过新')
  })
  const list=(table,clause,...args)=>rows(db.prepare('SELECT data FROM '+table+' WHERE '+clause).all(...args))
  const binding=session=>JSON.parse(get('SELECT data FROM collab_bindings WHERE session=?',session)?.data??'null')
  function read(id){
    const r=JSON.parse(get('SELECT data FROM collab_runs WHERE id=?',id)?.data??'null')
    if(r)r.outbox=list('collab_outbox','run=? ORDER BY rowid',id)
    return r
  }
  function bindingFor(run,session,member){
    check(db.isTransaction&&session,'缺少原生会话')
    const current=binding(session)
    check(!current||current.runId===run.id||(session===run.owner&&current.kind==='owner'&&
      terminal(read(current.runId))),'会话已有其他运行')
    const data={...member,session,workspaceId:run.workspaceId,runId:run.id}
    set('INSERT OR REPLACE INTO collab_bindings VALUES(?,?,?)',session,run.id,serialize(data))
  }
  function save(run,event){
    const at=Date.now(),version=run.version+1
    const {outbox,...data}=run
    check(outbox.length<=4096,'本轮投递过多，请在新一轮继续')
    const changed=set('UPDATE collab_runs SET data=?,phase=?,version=? WHERE id=? AND version=?',
      serialize({...data,updatedAt:at,version}),run.phase,version,run.id,run.version)
    check(changed.changes===1,'工作流版本已变化')
    const prior=new Map(db.prepare('SELECT id,data FROM collab_outbox WHERE run=?').all(run.id).map(r=>[r.id,r.data]))
    for(const item of outbox){
      const raw=serialize(item)
      if(prior.get(item.id)===raw)continue
      if(prior.has(item.id))set('UPDATE collab_outbox SET session=?,phase=?,data=? WHERE id=? AND run=?',
        item.sessionId||'',item.phase,raw,item.id,run.id)
      else set('INSERT INTO collab_outbox VALUES(?,?,?,?,?)',item.id,run.id,item.sessionId||'',item.phase,raw)
    }
    set('INSERT INTO collab_log VALUES(?,?,?)',run.id,version,serialize({...event,at,version}))
    run.version=version
    run.updatedAt=at
  }
  const find=creation=>get('SELECT id FROM collab_runs WHERE creation=?',creation)?.id
  const summaries=workspace=>list('collab_runs','workspace=? ORDER BY rowid DESC',workspace)
  const live=workspace=>list('collab_runs',"workspace=? AND phase NOT IN ('completed','cancelled') ORDER BY rowid",workspace)
  return {
    read,find,live,summaries,binding,bindingFor,
    events:id=>list('collab_log','run=? ORDER BY version',id),
    forSession:session=>read(binding(session)?.runId??''),
    members:id=>list('collab_bindings','run=?',id),
    unbind(session,id){
      return tx(()=>{check(terminal(read(id)),'请先结束当前运行')
        check(set('DELETE FROM collab_bindings WHERE session=? AND run=?',session,id).changes,'会话已变化')})
    },
    create(run,creation){
      return tx(()=>{
        const known=find(creation)
        if(known){
          const old=read(known)
          check(old.owner===run.owner&&old.text===run.text&&old.mode===run.mode&&
            old.outbox[0]?.activationKey===run.outbox[0]?.activationKey,'请求标识已使用')
          return old
        }
        check(!get("SELECT 1 FROM collab_runs WHERE owner=? AND phase NOT IN ('cancelled','completed')",run.owner),'本会话已有运行')
        for(const table of ['runs','lead_runs']){
          check(list(table,'workspace=?',run.workspaceId).every(r=>terminal(r)&&!r.actionId),'旧工作流仍在执行')
        }
        check(!list('lead_bindings','1').some(v=>v.chat),'旧会话仍有在途回复')
        set('INSERT INTO collab_runs VALUES(?,?,?,?,?,?,?)',run.id,run.workspaceId,run.owner,creation,0,run.phase,serialize(run))
        bindingFor(run,run.owner,{kind:'owner',mode:run.mode,round:run.round})
        save(run,{type:'created',text:'已绑定原生主会话'})
        return run
      })
    },
    edit(id,expected,event,operation){
      return tx(()=>{
        const r=read(id)
        check(r&&(expected==null||r.version===expected),'工作流已更新，请重新核对')
        const result=operation(r)
        check(!result?.then,'事务内不能等待模型或网络')
        if(event)save(r,event)
        return result
      })
    }
  }
}
