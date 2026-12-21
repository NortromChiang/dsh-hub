// A derived index per authenticated Host, never a copy of the event log.
// Only public message text and explicitly allowed references reach this file.
// Each owner is a digest of workspace scope and record key, never a browser ID.
import { createHash } from 'node:crypto'
import { lstatSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { openPrivateHistoryStore } from './catalog.mjs'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const fold = value => value.normalize('NFC').toLowerCase()
const schema=1
const tag=0x44534853
const corruption=error=>[11,26].includes(error?.errcode)||error?.code==='INDEX_INVALID'
const invalid=()=>Object.assign(Error('Search index needs rebuilding'),{code:'INDEX_INVALID'})

function resetDamagedFile(file) {
  // Never remove a file supplied through a symlink, hard link, or shared folder.
  const dir=lstatSync(dirname(file)), uid=process.getuid()
  if(!dir.isDirectory()||dir.uid!==uid||(dir.mode&0o077)||!file.endsWith('.search.sqlite'))return false
  const names=[file+'-wal',file+'-shm',file]
  for(const name of names) {
    const stat=lstatSync(name,{throwIfNoEntry:false})
    if(stat&&(!stat.isFile()||stat.uid!==uid||stat.nlink!==1||(stat.mode&0o077)))return false
  }
  for(const name of names)try{unlinkSync(name)}catch(error){if(error.code!=='ENOENT')throw error}
  return true
}

function open(file) {
  const db=openPrivateHistoryStore(file)
  try {
    const app=db.prepare('PRAGMA application_id').get().application_id
    const version=db.prepare('PRAGMA user_version').get().user_version
    if((app&&app!==tag)||version>schema)throw Error('Incompatible search database')
    if(!app&&db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get())throw Error('Foreign search database')
    if(version!==schema) {
      db.exec(`BEGIN IMMEDIATE;
        DROP TABLE IF EXISTS grams;
        DROP TABLE IF EXISTS segments;
        DROP TABLE IF EXISTS docs;
        CREATE TABLE docs(owner TEXT PRIMARY KEY, revision TEXT NOT NULL, state TEXT NOT NULL,
          cost INTEGER NOT NULL, touched INTEGER NOT NULL);
        CREATE TABLE segments(owner TEXT NOT NULL, field TEXT NOT NULL, raw TEXT NOT NULL,
          normalized TEXT NOT NULL, anchor TEXT NOT NULL);
        CREATE INDEX by_owner ON segments(owner);
        PRAGMA application_id=${tag};
        PRAGMA user_version=${schema};
        COMMIT;`)
    }
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA busy_timeout=300;')
    // A host compiled without FTS5 still supports exact substring search.
    let grams=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='grams'").get())
    if(!grams) {
      try {
        db.exec(`BEGIN IMMEDIATE;
          CREATE VIRTUAL TABLE grams USING fts5(normalized,content='segments',content_rowid='rowid',tokenize='trigram case_sensitive 1');
          INSERT INTO grams(grams) VALUES('rebuild');
          CREATE TRIGGER add_segment AFTER INSERT ON segments BEGIN
            INSERT INTO grams(rowid,normalized) VALUES(new.rowid,new.normalized); END;
          CREATE TRIGGER del_segment AFTER DELETE ON segments BEGIN
            INSERT INTO grams(grams,rowid,normalized) VALUES('delete',old.rowid,old.normalized); END;
          COMMIT;`)
        grams=true
      } catch(error) { if(db.isTransaction)db.exec('ROLLBACK'); if(corruption(error))throw error }
    }
    const fields='SELECT field,raw,anchor,rowid FROM segments WHERE owner=? AND rowid>? '
    const tail=' AND instr(normalized,?)>0 ORDER BY rowid LIMIT ?'
    const exact=db.prepare(fields+tail)
    // Bound FTS work to this owner's rowid range. A global MATCH subquery
    // materializes every other session's hits again for each owner.
    const bounds=grams?db.prepare('SELECT min(rowid) AS lo,max(rowid) AS hi FROM segments WHERE owner=?'):null
    const indexed=grams?db.prepare(fields+' AND rowid IN (SELECT rowid FROM grams WHERE grams MATCH ? AND rowid BETWEEN ? AND ?)'+tail):null
    const meta=db.prepare('SELECT revision,state,cost FROM docs WHERE owner=?')
    const remove=db.prepare('DELETE FROM segments WHERE owner=?')
    const insert=db.prepare('INSERT INTO segments VALUES(?,?,?,?,?)')
    const forget=db.prepare('DELETE FROM docs WHERE owner=?')
    const stats=db.prepare('SELECT coalesce(sum(cost),0) AS size FROM docs')
    const oldest=db.prepare('SELECT owner FROM docs ORDER BY touched LIMIT 1')
    const save=db.prepare('INSERT OR REPLACE INTO docs VALUES(?,?,?,?,?)')
    function transaction(fn) {
      db.exec('BEGIN IMMEDIATE')
      try { fn(); db.exec('COMMIT') }
      catch(error) {if(db.isTransaction)db.exec('ROLLBACK');throw error}
    }
    function erase(id){remove.run(id);forget.run(id)}
    return {
      close(){db.close()},
      get(id){
        const doc=meta.get(id)
        if(doc)return {...doc,state:JSON.parse(doc.state)}
      },
      read(id,needle,after,limit){
        // FTS is only a candidate generator. instr plus the JS matcher verify
        // literal, normalized matches (including quote, wildcard and path input).
        const use=!!indexed&&[...needle].length>=3&&!needle.includes('\0')
        const range=use?bounds.get(id):null
        if(use&&range.lo==null)return []
        const rows=use?indexed.all(id,after,'"'+needle.replaceAll('"','""')+'"',Math.max(range.lo,after+1),range.hi,needle,limit)
          :exact.all(id,after,needle,limit)
        return rows.map(row=>({field:row.field,value:row.raw,location:JSON.parse(row.anchor),rowid:row.rowid}))
      },
      put(id,revision,state,rows,previous,maxCost) {
        transaction(()=>{
          const old=meta.get(id)
          if(previous&&old?.revision!==previous)throw Error('Concurrent index replacement')
          if(!previous)erase(id)
          let cost=previous?old.cost:0
          for(const row of rows){
            const anchor=JSON.stringify(row.location??{})
            cost+=row.value.length*2+anchor.length+128
            if(cost>maxCost)throw Error('Large stream')
            insert.run(id,row.field,row.value,fold(row.value),anchor)
          }
          save.run(id,revision,JSON.stringify(state),cost,Date.now())
          while(stats.get().size>maxCost)erase(oldest.get().owner)
        })
      },
      drop(id){transaction(()=>erase(id))},
    }
  } catch(error) {db.close();throw error}
}

export function privateIndex(file,limit=96_000_000) {
  let disk,disabled=!file
  function use(fn) {
    if(disabled)return
    try {
      disk??=open(file)
      return fn(disk)
    } catch(error) {
      try{disk?.close()}catch{}
      disk=undefined
      try {
        if(corruption(error)&&resetDamagedFile(file)){disk=open(file);return}
      } catch{}
      // Loss of a cache must not hide matches or turn a failed read into 0.
      disabled=true
    }
  }
  return {
    info:key=>use(db=>db.get(key)),
    query(key,revision,needle,after,limit) {
      return use(db=>db.get(key)?.revision===revision?db.read(key,needle,after,limit):undefined)
    },
    commit(key,revision,state,rows,prior) {
      return use(db=>{db.put(key,revision,state,rows,prior,limit);return true})
    },
    drop(key){use(db=>db.drop(key))},
    close(){disk?.close();disabled=true},
  }
}
