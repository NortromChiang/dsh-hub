import {DatabaseSync} from 'node:sqlite'
import {mkdirSync, realpathSync, chmodSync, existsSync,lstatSync} from 'node:fs'
import {join,isAbsolute} from 'node:path'
import {randomUUID} from 'node:crypto'
import {check} from './plan.mjs'
import {teamJournal} from './team-journal.mjs'

// Old Hosts recover every row in runs, even before verifying its profile.
// Keep the v1 tables and schema version intact. A rollback cannot discover or
// issue a turn for a managed round. Both formats share one workspace lock.
function schema(prefix) {
  const runs=prefix+'runs', outbox=prefix+'outbox', log=prefix+'log'
  return [
    `CREATE TABLE IF NOT EXISTS ${runs}(id TEXT PRIMARY KEY, workspace TEXT, version INTEGER, creation TEXT UNIQUE, data TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${outbox}(id TEXT PRIMARY KEY, run TEXT REFERENCES ${runs}(id), phase TEXT, data TEXT, receipt TEXT)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${prefix}one_inflight ON ${outbox}(run) WHERE phase IN ('queued','sent','unknown')`,
    `CREATE TABLE IF NOT EXISTS ${log}(run TEXT REFERENCES ${runs}(id), version INTEGER, at INTEGER, event TEXT, PRIMARY KEY(run,version))`,
  ]
}
export function openJournal(directory) {
  check(isAbsolute(directory),'账本目录必须使用绝对路径')
  mkdirSync(directory,{recursive:true,mode:0o700})
  const file=join(directory,'runs.sqlite')
  check(realpathSync(directory)===directory && !(lstatSync(directory).mode&0o077) &&
    (!existsSync(file)||lstatSync(file).isFile()),'账本路径必须私有且无符号链接')
  const db=new DatabaseSync(file)
  chmodSync(file,0o600)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;')
  check(db.prepare('PRAGMA user_version').get().user_version<=1,'账本版本过新，保持冻结')
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const set=(sql,...args)=>db.prepare(sql).run(...args)
  const tx=fn=>{
    if(db.isTransaction)return fn()
    db.exec('BEGIN IMMEDIATE')
    try { const v=fn();check(!v?.then,'账本事务不能等待外部操作');db.exec('COMMIT');return v }
    catch(e){ db.exec('ROLLBACK');throw e }
  }
  tx(()=>{
    db.exec([
      ...schema(''), ...schema('lead_'),
      'CREATE TABLE IF NOT EXISTS drafts(workspace TEXT, owner TEXT, data TEXT, PRIMARY KEY(workspace,owner))',
      'CREATE TABLE IF NOT EXISTS lead_meta(version INTEGER PRIMARY KEY)',
      'INSERT OR IGNORE INTO lead_meta VALUES(1)',
      'CREATE TABLE IF NOT EXISTS lead_bindings(session TEXT PRIMARY KEY, data TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS lead_inputs(id TEXT PRIMARY KEY, session TEXT NOT NULL, run TEXT REFERENCES lead_runs(id), kind TEXT NOT NULL, data TEXT NOT NULL)',
      'PRAGMA user_version=1'
    ].join(';'))
    check(!get('SELECT 1 FROM lead_meta WHERE version<>1'),'总角色账本版本过新')
  })
  const read=id=>JSON.parse(get('SELECT data FROM lead_runs WHERE id=? UNION ALL SELECT data FROM runs WHERE id=?',id,id)?.data??'null')
  const load=id=>{
    const entry=get('SELECT * FROM lead_outbox WHERE id=? UNION ALL SELECT * FROM outbox WHERE id=?',id,id)
    return entry&&{...entry,data:JSON.parse(entry.data),receipt:JSON.parse(entry.receipt)}
  }
  const prefix=r=>r.leadId?'lead_':''
  function record(r,event) {
    const at=Date.now(), p=prefix(r)
    r.version++
    r.updatedAt=at
    const entry={at,version:r.version,...event}
    r.events.push(entry)
    set('INSERT INTO '+p+'log VALUES(?,?,?,?)',r.id,r.version,at,JSON.stringify(entry))
    set('UPDATE '+p+'runs SET version=?,data=? WHERE id=?',r.version,JSON.stringify(r),r.id)
    return r
  }
  const list=workspace=>db.prepare('SELECT data FROM runs WHERE workspace=? UNION ALL SELECT data FROM lead_runs WHERE workspace=?')
    .all(workspace,workspace).map(row=>JSON.parse(row.data)).reverse().sort((a,b)=>b.createdAt-a.createdAt)
  const find=key=>get('SELECT id FROM lead_runs WHERE creation=? UNION ALL SELECT id FROM runs WHERE creation=?',key,key)?.id
  const lead=session=>JSON.parse(get('SELECT data FROM lead_bindings WHERE session=?',session)?.data??'null')
  const leads=()=>db.prepare('SELECT data FROM lead_bindings').all().map(row=>JSON.parse(row.data))
  function saveLead(value){
    check(db.isTransaction,'必须在事务中记录总角色')
    set('INSERT OR REPLACE INTO lead_bindings VALUES(?,?)',value.sessionId,JSON.stringify(value))
  }
  function input(id){return JSON.parse(get('SELECT data FROM lead_inputs WHERE id=?',id)?.data??'null')}
  function receive(value){
    check(db.isTransaction,'必须在事务中记录用户指令')
    set('INSERT INTO lead_inputs VALUES(?,?,?,?,?)',value.id,value.sessionId,value.runId,value.kind,JSON.stringify(value))
  }
  return {
    team:teamJournal(db,tx),
    read,load,list,find,tx,lead,leads,saveLead,input,receive,
    settleInput(id,receipt){
      const prior=input(id)
      check(db.isTransaction&&prior?.kind==='discussion'&&!prior.receipt,'对话回执已变化')
      set('UPDATE lead_inputs SET data=? WHERE id=?',JSON.stringify({...prior,receipt}),id)
    },
    create(r,key){return tx(()=>{
      const old=find(key)
      if(old)return read(old)
      if(r.execution==='native'){
        check(!get("SELECT 1 FROM collab_runs WHERE workspace=? AND phase NOT IN ('completed','cancelled')",r.workspaceId),'本项目已有协作任务')
        check(!list(r.workspaceId).some(row=>!['completed','cancelled'].includes(row.phase))&&
          !leads().some(v=>v.chat),'本项目已有工作流，请先结束或核对原任务')
      }
      set('INSERT INTO '+prefix(r)+'runs VALUES(?,?,?,?,?)',r.id,r.workspaceId,0,key,'{}')
      return record(r,{type:'created',text:'工作流已登记，等待总角色核对'})
    })},
    edit(id,version,operation) {
      return tx(()=>{
        const r=read(id)
        check(r && (version===undefined||version===r.version),'状态已更新，请刷新后再试')
        const table=prefix(r)+'outbox'
        const event=operation(r,{
          enqueue(data) {
            const action={...data,runId:id,id:randomUUID(),version:r.version+1}
            set('INSERT INTO '+table+" VALUES(?,?,'queued',?,NULL)",action.id,id,JSON.stringify(action))
            r.actionId=action.id
          },
          mark(from,to,receipt=null) {
            check(set('UPDATE '+table+' SET phase=?,receipt=? WHERE run=? AND id=? AND phase=?',
              to,receipt?JSON.stringify(receipt):null,id,r.actionId,from).changes===1,'投递状态已变化')
          },load
        })
        return event ? record(r,event) : read(id)
      })
    },
    draft:(workspace,owner)=>JSON.parse(get('SELECT data FROM drafts WHERE workspace=? AND owner=?',workspace,owner)?.data??'null'),
    save:(workspace,owner,draft)=>set('INSERT OR REPLACE INTO drafts VALUES(?,?,?)',workspace,owner,JSON.stringify(draft)),
    close:()=>db.close()
  }
}
