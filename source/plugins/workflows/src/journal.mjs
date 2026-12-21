import {DatabaseSync} from 'node:sqlite'
import {mkdirSync, realpathSync, chmodSync, existsSync,lstatSync} from 'node:fs'
import {join,isAbsolute} from 'node:path'
import {randomUUID} from 'node:crypto'
import {check} from './plan.mjs'

// The snapshot, event history and the dispatch intent are one SQLite commit.
// Only the transaction that changes queued -> sent may contact a provider.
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
  db.exec([
    'CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, workspace TEXT, version INTEGER, creation TEXT UNIQUE, data TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS drafts(workspace TEXT, owner TEXT, data TEXT, PRIMARY KEY(workspace,owner))',
    'CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, run TEXT REFERENCES runs(id), phase TEXT, data TEXT, receipt TEXT)',
    "CREATE UNIQUE INDEX IF NOT EXISTS one_inflight ON outbox(run) WHERE phase IN ('queued','sent','unknown')",
    'CREATE TABLE IF NOT EXISTS log(run TEXT REFERENCES runs(id), version INTEGER, at INTEGER, event TEXT, PRIMARY KEY(run,version))',
    'PRAGMA user_version=1'
  ].join(';'))
  const get=(sql,...args)=>db.prepare(sql).get(...args)
  const set=(sql,...args)=>db.prepare(sql).run(...args)
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE')
    try { const v=fn();db.exec('COMMIT');return v }
    catch(e){ db.exec('ROLLBACK');throw e }
  }
  const read=id=>JSON.parse(get('SELECT data FROM runs WHERE id=?',id)?.data??'null')
  const load=id=>{
    const entry=get('SELECT * FROM outbox WHERE id=?',id)
    return entry&&{...entry,data:JSON.parse(entry.data),receipt:JSON.parse(entry.receipt)}
  }
  function record(r,event) {
    const at=Date.now()
    r.version++
    r.updatedAt=at
    const entry={at,version:r.version,...event}
    r.events.push(entry)
    set('INSERT INTO log VALUES(?,?,?,?)',r.id,r.version,at,JSON.stringify(entry))
    set('UPDATE runs SET version=?,data=? WHERE id=?',r.version,JSON.stringify(r),r.id)
    return r
  }
  return {
    read,load,
    list:workspace=>db.prepare('SELECT data FROM runs WHERE workspace=? ORDER BY rowid DESC').all(workspace).map(row=>JSON.parse(row.data)),
    find:key=>get('SELECT id FROM runs WHERE creation=?',key)?.id,
    create(r,key){return tx(()=>{
      const old=get('SELECT id FROM runs WHERE creation=?',key)
      if(old)return read(old.id)
      set('INSERT INTO runs VALUES(?,?,?,?,?)',r.id,r.workspaceId,0,key,'{}')
      return record(r,{type:'created',text:'工作流已登记，等待总角色核对'})
    })},
    edit(id,version,operation) {
      return tx(()=>{
        const r=read(id)
        check(r && (version===undefined||version===r.version),'状态已更新，请刷新后再试')
        const event=operation(r,{
          enqueue(data) {
            const action={...data,runId:id,id:randomUUID(),version:r.version+1}
            set("INSERT INTO outbox VALUES(?,?,'queued',?,NULL)",action.id,id,JSON.stringify(action))
            r.actionId=action.id
          },
          mark(from,to,receipt=null) {
            check(set('UPDATE outbox SET phase=?,receipt=? WHERE run=? AND id=? AND phase=?',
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
