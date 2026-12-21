import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { lstat, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join, isAbsolute, resolve } from 'node:path'
import { check, safeString, sha, stale, git, fileName } from './git-runtime.mjs'

export function scopeKey({projectId,workspaceId,sessionId,root,hostId}) {
  check([projectId,workspaceId,sessionId,root].every(safeString) && isAbsolute(root) && root===resolve(root))
  return sha(JSON.stringify([hostId??null,projectId,workspaceId,sessionId,root]))
}
const stamp = async path => {
  const node=await lstat(path,{bigint:true})
  check(!node.isSymbolicLink())
  return [node.dev,node.ino,node.birthtimeNs].join('/')
}
// Re-resolve both the top-level repo and linked checkout. A directory at the
// old pathname is insufficient evidence, even if its branch has the same name.
export async function fingerprint(root,cwd,gitDir) {
  const paths=[root,join(root,'.git'),join(root,'.git/objects'),cwd,gitDir]
  return sha(JSON.stringify([...(await Promise.all(paths.map(stamp))),
    cwd===root?'':await readFile(join(cwd,'.git'),'utf8')]))
}

export function store(directory) {
  check(safeString(directory) && isAbsolute(directory) && resolve(directory)===directory && directory!=='/')
  if(!existsSync(directory))mkdirSync(directory,{mode:0o700})
  const st=lstatSync(directory)
  check(st.isDirectory() && realpathSync(directory)===directory && !(st.mode&0o077) && st.uid===process.getuid(),
    'storage','需要受保护的 Git 记录目录。')
  const file=join(directory,'git-state.sqlite')
  if(existsSync(file))check(lstatSync(file).isFile())
  const db=new DatabaseSync(file)
  chmodSync(file,0o600)
  db.exec(`
    PRAGMA busy_timeout=2000;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS bindings(session TEXT PRIMARY KEY,root TEXT NOT NULL,record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mutations(root TEXT PRIMARY KEY,pid INTEGER NOT NULL,owner TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS review(task TEXT PRIMARY KEY,record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS review_paths(scope TEXT PRIMARY KEY,task TEXT NOT NULL,record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS recovery(id TEXT PRIMARY KEY, task TEXT NOT NULL, path TEXT NOT NULL, at INTEGER NOT NULL,
      mode INTEGER, contents BLOB, expected TEXT NOT NULL, branch TEXT NOT NULL);
  `)
  function get(session) {
    const row=db.prepare('SELECT record FROM bindings WHERE session=?').get(session)
    return row ? JSON.parse(row.record) : null
  }
  function save(scope,item) {
    const record={...item,key:scopeKey(scope),sessionId:scope.sessionId}
    db.prepare('INSERT INTO bindings VALUES (?,?,?) ON CONFLICT(session) DO UPDATE SET record=excluded.record')
      .run(scope.sessionId,scope.root,JSON.stringify(record))
    return record
  }
  function history(task) {
    const record=db.prepare('SELECT record FROM review WHERE task=?').get(task)
    return record?JSON.parse(record.record):{turns:[]}
  }
  return {
    get,save,history,
    lock(root) {
      const owner=randomUUID()
      const previous=db.prepare('SELECT pid,owner FROM mutations WHERE root=?').get(root)
      if(previous){
        try { process.kill(previous.pid,0) } catch(error) {
          if(error.code==='ESRCH')db.prepare('DELETE FROM mutations WHERE root=? AND owner=?').run(root,previous.owner)
        }
      }
      const result=db.prepare('INSERT OR IGNORE INTO mutations VALUES (?,?,?)').run(root,process.pid,owner)
      check(result.changes===1,'busy','仓库正在执行其他操作，请稍后再试。')
      return ()=>db.prepare('DELETE FROM mutations WHERE root=? AND owner=?').run(root,owner)
    },
    begin(scope) {
      check(!get(scope.sessionId),'ownership','任务已绑定工作树或等待核实。')
      db.prepare('INSERT INTO bindings VALUES (?,?,?)').run(scope.sessionId,scope.root,
        JSON.stringify({pending:true,key:scopeKey(scope),sessionId:scope.sessionId}))
    },
    dropPending(scope) {
      if(get(scope.sessionId)?.pending)
        db.prepare('DELETE FROM bindings WHERE session=?').run(scope.sessionId)
    },
    trees(root) {
      return db.prepare('SELECT record FROM bindings WHERE root=?').all(root).map(row=>JSON.parse(row.record))
    },
    // Indexed by the same authenticated host/project/workspace/session/root
    // tuple used at capture time. Reads never discover a repository or open a
    // live checkout. Retention and the search index advance atomically.
    hasEvidence(scope) {
      return !!db.prepare('SELECT 1 FROM review_paths WHERE scope=?').get(scopeKey(scope))
    },
    evidence(scope) {
      const row=db.prepare('SELECT record FROM review_paths WHERE scope=?').get(scopeKey(scope))
      return row?JSON.parse(row.record):[]
    },
    saveHistory(task,value,scope) {
      const evidence=[]
      for(const row of value.turns)for(const [path,reviewId] of row.paths??[])
        evidence.push({reviewId,turn:row.turn,path,text:path})
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT OR REPLACE INTO review VALUES (?,?)').run(task,JSON.stringify(value))
        if(evidence.length)db.prepare('INSERT OR REPLACE INTO review_paths VALUES (?,?,?)')
          .run(scopeKey(scope),task,JSON.stringify(evidence))
        else db.prepare('DELETE FROM review_paths WHERE scope=?').run(scopeKey(scope))
        db.exec('COMMIT')
      } catch(error) { db.exec('ROLLBACK');throw error }
    },
    remember(task,branch,path,before,expected) {
      const id=randomUUID()
      db.prepare('INSERT INTO recovery VALUES (?,?,?,?,?,?,?,?)').run(id,task,path,Date.now(),
        before.mode,before.data,expected,branch??'')
      // Keep the latest 16 points. A failed write leaves its own checkpoint.
      db.prepare('DELETE FROM recovery WHERE id IN (SELECT id FROM recovery WHERE task=? ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 16)').run(task)
      return id
    },
    find(task,id) {
      const row=db.prepare('SELECT * FROM recovery WHERE task=? AND id=?').get(task,id)
      check(row,'recovery','恢复点已失效或不属于此任务。')
      return row
    },
    available(task) {
      return db.prepare('SELECT id,path,at FROM recovery WHERE task=? ORDER BY at DESC,rowid DESC').all(task)
    },
    forget(task,id) {db.prepare('DELETE FROM recovery WHERE task=? AND id=?').run(task,id)},
    close() {db.close()},
  }
}

export async function bytesIn(directory) {
  let total=0
  for(const item of await readdir(directory,{withFileTypes:true})){
    const path=join(directory,item.name)
    check(item.isDirectory()||item.isFile())
    total+=item.isDirectory()?await bytesIn(path):(await stat(path)).size
  }
  return total
}
const captures=history=>[history.baseline,...history.turns.flatMap(row=>[row.before,row.after])].filter(Boolean)
export function retained(repo,history) {
  return [...new Set(captures(history).map(row=>join(repo.dir,row.folder)))]
}
export async function saveCapture(repo,state,turn,phase,db) {
  check(Number.isSafeInteger(turn)&&turn>=0 && ['before','after'].includes(phase))
  const history=db.history(repo.key)
  const previous=retained(repo,history)
  let item=history.turns.find(row=>row.turn===turn)
  if(item?.[phase])return {ok:true,existing:true,turn,phase}
  if(!item){
    item={turn}
    history.turns.push(item)
  }
  check(!(phase==='before'&&item.after),'turn','已结束的轮次不能覆盖起点。')
  const snap={head:state.head,work:state.work,tree:state.tree,at:Date.now(),folder:repo.folder,
    size:await bytesIn(repo.objects)}
  item[phase]=snap
  if(item.before && item.after && item.before.work!==item.after.work){
    const names=await git(repo.cwd,['diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',
      item.before.work,item.after.work,'--'],{common:repo.common,objects:repo.objects,alternates:repo.alternates})
    item.paths=names.split('\0').filter(Boolean).map(path=>[
      fileName(path),sha(JSON.stringify([repo.key,turn,item.before.work,item.after.work,path]))])
  }
  if(!history.baseline && phase==='before')history.baseline=snap
  history.turns.sort((a,b)=>b.turn-a.turn)
  while(history.turns.length>1 && (history.turns.length>30 ||
    captures(history).reduce((sum,row)=>sum+row.size,0)>160*1024*1024)) history.turns.pop()
  db.saveHistory(repo.key,history,repo.scope)
  const keep=new Set(retained(repo,history))
  repo.keep=keep.has(repo.objects)
  for(const folder of previous)if(!keep.has(folder))await rm(folder,{recursive:true,force:true})
  return {ok:true,turn,phase,at:snap.at}
}
