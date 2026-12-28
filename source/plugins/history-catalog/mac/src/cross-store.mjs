import { DatabaseSync } from 'node:sqlite'

// The Host owns one durable writer generation per task. An outstanding operation
// is deliberately retained when a process disappears before receiving a terminal.
export function openCrossStore(filename) {
  const db = new DatabaseSync(filename)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS segments (
      task TEXT NOT NULL, epoch INTEGER NOT NULL, request TEXT UNIQUE NOT NULL,
      target TEXT NOT NULL, snapshot TEXT, PRIMARY KEY(task,epoch)
    );
    CREATE TABLE IF NOT EXISTS runs (
      request TEXT PRIMARY KEY, task TEXT NOT NULL, epoch INTEGER NOT NULL, role TEXT NOT NULL,
      state TEXT NOT NULL, evidence TEXT NOT NULL, answer TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_busy_run ON runs(task,role) WHERE state='unknown';
    CREATE TABLE IF NOT EXISTS handoffs (
      request TEXT PRIMARY KEY, task TEXT NOT NULL, epoch INTEGER NOT NULL, status TEXT NOT NULL, intent TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_transition ON handoffs(task)
      WHERE status IN ('waiting','checking','blocked');
    CREATE INDEX IF NOT EXISTS side_requests ON runs(task,role);
    CREATE TABLE IF NOT EXISTS side_threads (
      scope TEXT PRIMARY KEY, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS side_turns (
      request TEXT PRIMARY KEY, scope TEXT NOT NULL, question TEXT,
      effort TEXT, truncated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS side_owners (request TEXT PRIMARY KEY, pid INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS plan_claims (
      task TEXT NOT NULL, hash TEXT NOT NULL, source TEXT NOT NULL, submissionId TEXT UNIQUE NOT NULL,
      mode TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(task,hash)
    );
    CREATE TABLE IF NOT EXISTS task_settings (
      scope TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scope,kind)
    );
  `)
  // The containing DSH profile owns the database. Bind records to the actual
  // Host, project and workspace as well, even if a catalog was restored elsewhere.
  function sideKey({ project, sessionId }) {
    return JSON.stringify([project.hostId, project.projectId, project.workspaceId, sessionId])
  }
  function revision(scope) {
    return db.prepare('SELECT revision FROM side_threads WHERE scope=?').get(sideKey(scope))?.revision ?? 0
  }
  function setting(scope,kind) {
    const row = db.prepare('SELECT revision,value FROM task_settings WHERE scope=? AND kind=?').get(sideKey(scope),kind)
    return row ? {revision:row.revision, value:JSON.parse(row.value)} : {revision:0}
  }
  // A cleared question is still a live request. Keep its identity independent
  // of the paginated, visible transcript. Unknown never means "stopped".
  function pendingSide(scope) {
    return db.prepare(`SELECT r.request,o.pid,json_extract(r.evidence,'$.startedAt') AS startedAt,
      json_extract(r.evidence,'$.openTools') AS openTools, json_extract(r.evidence,'$.accepted') AS accepted
      FROM runs r JOIN side_turns t ON r.request=t.request
      LEFT JOIN side_owners o ON o.request=r.request
      WHERE r.role='side' AND r.state='unknown' AND r.task=? AND t.scope=?
      AND json_extract(r.evidence,'$.hostId')=? AND json_extract(r.evidence,'$.workspaceId')=?`)
      .get(scope.sessionId,sideKey(scope),scope.project.hostId,scope.project.workspaceId)
  }
  function advance(scope, expected) {
    if (revision(scope) !== expected) throw new Error('Side thread changed')
    db.prepare(`INSERT INTO side_threads VALUES (?,1)
      ON CONFLICT(scope) DO UPDATE SET revision=revision+1`).run(sideKey(scope))
    return expected + 1
  }
  // Pre-U2 answers have no paired question. Display only if the old receipt
  // proves the same Host/workspace. Never send those answers as context.
  const visible = `FROM runs r LEFT JOIN side_turns t ON r.request=t.request
    WHERE r.task=? AND r.role='side'
      AND json_extract(r.evidence,'$.hostId')=?
      AND json_extract(r.evidence,'$.workspaceId')=?
      AND ((t.scope=? AND t.question IS NOT NULL)
        OR (t.request IS NULL AND r.state='completed' AND r.answer IS NOT NULL))`
  function bindings(scope) {
    return [scope.sessionId, scope.project.hostId, scope.project.workspaceId, sideKey(scope)]
  }
  function sidePage(scope, before) {
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) throw new Error('Invalid cursor')
    const rows = db.prepare(`SELECT r.rowid AS ordinal, r.evidence, r.answer, r.state, t.question, t.effort, t.truncated
      ${visible} AND r.rowid<? ORDER BY r.rowid DESC LIMIT 41`)
      .all(...bindings(scope), before ?? Number.MAX_SAFE_INTEGER)
    const sideBefore = rows.length > 40 ? rows[39].ordinal : undefined
    const sideTurns = rows.slice(0,40).reverse().map(row => {
      const { requestId, adapterId, model, startedAt, completedAt } = JSON.parse(row.evidence)
      return { requestId, adapterId, model, startedAt, completedAt, status: row.state,
        question: row.question, text: row.answer, effortId: row.effort ?? undefined,
        legacy: row.question === null, truncated: Boolean(row.truncated) }
    })
    const latest = sideTurns.findLast(turn => !turn.legacy)
    const sideChoice = latest && { adapterId: latest.adapterId, model: latest.model, effortId: latest.effortId }
    return { sideRevision: revision(scope), sideTurns, sideBefore, sideChoice }
  }
  function current(sessionId) {
    const row = db.prepare('SELECT * FROM segments WHERE task=? ORDER BY epoch DESC LIMIT 1').get(sessionId)
    return row && { ...row, target: JSON.parse(row.target) }
  }
  const hasPending = sessionId => Boolean(db.prepare("SELECT 1 FROM runs WHERE task=? AND role='main' AND state='unknown'").get(sessionId))
  function exclusive(callback) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function check(task, epoch) {
    if ((current(task)?.epoch ?? 0) !== epoch) throw new Error('Stale execution generation')
  }
  function transition(task) {
    const row = db.prepare("SELECT * FROM handoffs WHERE task=? AND status IN ('waiting','checking','blocked')").get(task)
    return row && { ...row, intent: JSON.parse(row.intent) }
  }
  return {
    current, hasPending, sidePage, revision, transition, pendingSide, setting,
    planSource(id) {
      const row=db.prepare("SELECT evidence FROM runs WHERE task=? AND role='main' ORDER BY rowid DESC LIMIT 1").get(id)
      return row && JSON.parse(row.evidence)
    },
    planClaim(id,hash) {
      return db.prepare('SELECT submissionId,source,mode,text FROM plan_claims WHERE task=? AND hash=?').get(id,hash)
    },
    claimPlan(id,hash,source,epoch,{submissionId,mode,text}) {
      return exclusive(()=>{
        check(id,epoch)
        const latest=db.prepare("SELECT request,state FROM runs WHERE task=? AND role='main' ORDER BY rowid DESC LIMIT 1").get(id)
        if (latest?.state!=='completed' || latest.request!==source || transition(id)) throw Error('Stale plan')
        db.prepare('INSERT INTO plan_claims(task,hash,source,submissionId,mode,text) VALUES (?,?,?,?,?,?)')
          .run(id,hash,source,submissionId,mode,text)
      })
    },
    receipt(id,query) {
      if(query?.latest===true||Number.isSafeInteger(query?.dshTurn)){
        const row=db.prepare(`SELECT evidence FROM runs WHERE task=? AND role='main'
          AND (? OR json_extract(evidence,'$.dshTurn')=?) ORDER BY rowid DESC LIMIT 1`)
          .get(id,+(query.latest===true),query.dshTurn??null)
        return row&&JSON.parse(row.evidence)
      }
      const row=typeof query==='string'
        ? db.prepare('SELECT evidence FROM runs WHERE task=? AND request=?').get(id,query)
        : db.prepare(`SELECT evidence FROM runs WHERE task=? AND role='main'
          AND (json_extract(evidence,'$.rpcId')=? OR json_extract(evidence,'$.dshMessageId')=?) ORDER BY rowid DESC LIMIT 1`)
          .get(id,query?.rpcId??null,query?.dshMessageId??null)
      return row && JSON.parse(row.evidence)
    },
    saveSetting(scope,kind,expected,value) {
      return exclusive(() => {
        check(scope.sessionId,scope.epoch)
        if (setting(scope,kind).revision !== expected) throw Error('Settings changed')
        db.prepare(`INSERT INTO task_settings VALUES (?,?,?,?) ON CONFLICT(scope,kind)
          DO UPDATE SET revision=excluded.revision,value=excluded.value`)
          .run(sideKey(scope),kind,expected+1,JSON.stringify(value))
        return expected+1
      })
    },
    unresolved() {
      return db.prepare(`SELECT task,role,request FROM runs WHERE state='unknown'
        UNION ALL SELECT task,'handoff',status FROM handoffs WHERE status IN ('waiting','checking','blocked')`).all()
    },
    quarantine(scope,request,expected) {
      return exclusive(() => {
        check(scope.sessionId,scope.epoch)
        if (pendingSide(scope)?.request !== request) throw Error('Side request changed')
        advance(scope,expected)
        // The receipt is still unknown. Release only admission, never manufacture
        // a stop, error, completion, answer or metering receipt.
        db.prepare("UPDATE runs SET state='unconfirmed' WHERE request=? AND state='unknown'").run(request)
        db.prepare('DELETE FROM side_owners WHERE request=?').run(request)
      })
    },
    recoverable() {
      return db.prepare("SELECT task FROM handoffs WHERE status IN ('waiting','checking','blocked')").all().map(x => x.task)
    },
    schedule(task, epoch, request, intent) {
      exclusive(() => {
        check(task, epoch)
        if (db.prepare('SELECT 1 FROM segments WHERE request=?').get(request)) throw new Error('Committed request')
        db.prepare("INSERT INTO handoffs VALUES (?,?,?,'waiting',?)").run(request, task, epoch, JSON.stringify(intent))
      })
    },
    change(task, epoch, request, status, reason = null) {
      if (!['checking','waiting','blocked','cancelled'].includes(status)) throw new Error('Invalid transition')
      const result = db.prepare(`UPDATE handoffs SET status=?,intent=json_set(intent,'$.reason',?)
        WHERE task=? AND request=? AND epoch=?
        AND status IN ('waiting','checking','blocked')`).run(status, reason, task, request, epoch)
      return result.changes === 1
    },
    // Consume only the suffix needed by the model. Do not load the whole archive.
    *sideContext(scope) {
      for (const row of db.prepare(`SELECT t.question, r.answer ${visible}
        AND r.state='completed' AND t.question IS NOT NULL AND r.answer IS NOT NULL
        ORDER BY r.rowid DESC`).iterate(...bindings(scope))) {
        yield { question: row.question, answer: row.answer }
      }
    },
    clearSide(scope, expected) {
      return exclusive(() => {
        const sideRevision = advance(scope, expected)
        // Also null the original answer column so rolling back cannot reveal
        // cleared content. Keep request ids and metering receipts intact.
        db.prepare(`UPDATE runs SET answer=NULL WHERE request IN
          (SELECT r.request ${visible})`).run(...bindings(scope))
        db.prepare('UPDATE side_turns SET question=NULL WHERE scope=?').run(sideKey(scope))
        return { sideRevision }
      })
    },
    pending(task) {
      const row = db.prepare("SELECT evidence FROM runs WHERE task=? AND role='main' AND state='unknown'").get(task)
      return row && JSON.parse(row.evidence)
    },
    segment(request) { return db.prepare('SELECT task,epoch FROM segments WHERE request=?').get(request) },
    prior(task, adapterId) {
      const row = db.prepare("SELECT target FROM segments WHERE task=? AND json_extract(target,'$.adapterId')=? AND (json_extract(target,'$.nativeSessionId') IS NOT NULL OR json_extract(target,'$.adapterId')='deepseek') ORDER BY epoch DESC LIMIT 1").get(task, adapterId)
      return row && JSON.parse(row.target)
    },
    transfer(task, epoch, request, target, snapshot, scheduled = false) {
      exclusive(() => {
        check(task, epoch)
        if (hasPending(task)) throw new Error('Unconfirmed writer')
        const job = transition(task)
        if (scheduled) {
          if (job?.request !== request || job.epoch !== epoch || job.status !== 'checking') throw new Error('Transition changed')
          db.prepare("UPDATE handoffs SET status='committed' WHERE request=?").run(request)
        } else if (job || db.prepare('SELECT 1 FROM handoffs WHERE request=?').get(request)) {
          throw new Error('Competing transition')
        }
        db.prepare('INSERT INTO segments VALUES (?,?,?,?,?)').run(task, epoch+1, request, JSON.stringify(target), snapshot)
      })
    },
    start(evidence, side) {
      return exclusive(() => {
        const { taskId, epoch, role, requestId } = evidence
        check(taskId, epoch)
        // Same transaction as INSERT. Keep the unique index as a final invariant.
        if(db.prepare("SELECT 1 FROM runs WHERE task=? AND role=? AND state='unknown'").get(taskId,role))
          throw Error(role==='main'?'前一轮回执未核实。请打开「状态」选择「核对主回执」，本次未发给模型。':'请先在「状态」中核对侧聊，本次未发送。')
        db.prepare("INSERT INTO runs (request,task,epoch,role,state,evidence) VALUES (?,?,?,?,'unknown',?)")
          .run(requestId, taskId, epoch, role, JSON.stringify(evidence))
        if (side) {
          if (role !== 'side' || taskId !== side.scope.sessionId) throw new Error('Invalid side task')
          if (side.editorRevision !== undefined && setting(side.scope,'editor').revision !== side.editorRevision)
            throw Error('Side settings changed')
          db.prepare('INSERT INTO side_owners VALUES (?,?)').run(requestId, process.pid)
          const next = advance(side.scope, side.expected)
          db.prepare('INSERT INTO side_turns VALUES (?,?,?,?,?)')
            .run(requestId, sideKey(side.scope), side.question, side.effortId ?? null, Number(side.truncated))
          return next
        }
      })
    },
    confirmWorkflow(original,proof) {
      exclusive(()=>{
        const {taskId:id,requestId}=original
        const row=db.prepare("SELECT request,state,evidence FROM runs WHERE task=? AND role='main' ORDER BY rowid DESC LIMIT 1").get(id)
        if(current(id)||transition(id)||original.epoch!==0||!original.localOnly||original.role!=='main'||
          row?.request!==requestId||row.state!==(proof?'unknown':'completed')||row.evidence!==JSON.stringify(original)||
          db.prepare("SELECT 1 FROM runs WHERE task=? AND request<>? AND state='unknown'").get(id,requestId))
          throw Error('Workflow request changed')
        if(!proof)return
        const next={...original,phase:'completed',status:'completed',completedAt:original.lastObservedAt,
          nativeOutcome:'completed',openTools:0,recovered:true,recoveryProof:proof,
          recoveryReason:proof.read?'workflow-read-stopped':'workflow-native-completed'}
        delete next.commandIds
        delete next.openRead
        const result=db.prepare("UPDATE runs SET state='completed',evidence=? WHERE request=? AND state='unknown' AND answer IS NULL")
          .run(JSON.stringify(next),requestId)
        if(result.changes!==1)throw Error('Stale workflow receipt')
      })
    },
    record(evidence, answer = null, ownerFinished = false) {
      exclusive(() => {
        const { taskId, epoch, role, nativeSessionId, status, requestId } = evidence
        if (role === 'main') {
          check(taskId, epoch)
          const segment = current(taskId)
          if (segment && nativeSessionId && segment.target.adapterId !== 'deepseek') {
            if (segment.target.nativeSessionId && segment.target.nativeSessionId !== nativeSessionId) throw new Error('Changed native binding')
            const target = { ...segment.target, nativeSessionId }
            db.prepare('UPDATE segments SET target=?, snapshot=CASE WHEN ? THEN NULL ELSE snapshot END WHERE task=? AND epoch=?')
              .run(JSON.stringify(target), Number(status === 'completed'), taskId, epoch)
          }
        }
        if (role === 'side' && db.prepare('SELECT 1 FROM side_turns WHERE request=? AND question IS NULL').get(requestId)) {
          answer = null
        }
        const result = db.prepare("UPDATE runs SET state=?,evidence=?,answer=? WHERE request=? AND state='unknown'")
          .run(status, JSON.stringify(evidence), answer, requestId)
        if (result.changes !== 1) throw new Error('Operation already settled')
        // Keep the unique admission lock on uncertainty even when this JS
        // operation has returned. Only a live dispatcher owns a PID.
        if (role==='side' && (ownerFinished || status!=='unknown'))
          db.prepare('DELETE FROM side_owners WHERE request=? AND pid=?').run(requestId, process.pid)
      })
    },
    lastSide(scope) {
      return db.prepare(`SELECT r.answer ${visible} AND r.state='completed' ORDER BY r.rowid DESC LIMIT 1`).get(...bindings(scope))
    },
    // Navigation may use a confirmed native binding even when delivery or
    // billing remains unknown. Never disclose text, tool data or counters.
    identityReceipts() {
      return db.prepare(`SELECT evidence FROM runs WHERE json_extract(evidence,'$.nativeSessionId') IS NOT NULL AND json_extract(evidence,'$.localOnly') IS NOT 1 ORDER BY rowid`)
        .all().map(({evidence}) => {
          const {taskId,role,adapterId,nativeSessionId,nativeTurnId,accountScope,storeId,hostId,workspaceId,openTools,executionRoot}=JSON.parse(evidence)
          return {taskId,role,adapterId,nativeSessionId,nativeTurnId,accountScope,storeId,hostId,workspaceId,openTools,executionRoot}
        })
    },
    receipts() {
      return db.prepare("SELECT evidence FROM runs WHERE state NOT IN ('unknown','unconfirmed') AND json_extract(evidence,'$.localOnly') IS NOT 1 AND json_extract(evidence,'$.phase') IS NOT 'not-dispatched' ORDER BY rowid").all().map(row => JSON.parse(row.evidence))
    },
    close() { db.close() },
  }
}
