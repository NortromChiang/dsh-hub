// DSH rc.5 loads browser plugin entries through its ModuleLoader and supplies its own React instance.
window.__ModuleLoader__.load({
  id: '@local/dsh-history-catalog',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useRef, useState } = require('react')
    const { MarkdownText } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const markdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制',
      toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消换行' } }, footnotes: '脚注' }
    function sideAnswer(text) {
      return h(MarkdownText, { text, labels: markdownLabels, omitHtml: true })
    }
    const uiFont = px => `var(--hub-ui-${px}, calc(var(--dsh-content-font-size, 14px) / 14 * ${px}))`
    const route = '/api/dsh-history-catalog'
    const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]'])
    const maxBatchSize = 25
    const buttonStyle = { fontSize: uiFont(14), cursor: 'pointer', color: 'inherit', padding: '4px 8px', borderRadius: 5, border: '1px solid currentColor', background: 'none' }
    const rowStyle = { padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-interactive-bg-hover, #bcbcbc)' }
    const textStyle = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }
    const dateFormat = new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Shanghai',
    })

    async function request(action, payload, signal) {
      const response = await fetch(route, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, action }),
      })
      if (!response.ok) throw new Error('历史目录暂不可用。请重试。')
      return response.json()
    }

    function button(label, onClick, props = {}) {
      return h('button', { type: 'button', onClick, style: buttonStyle, ...props }, label)
    }

    function dateText(value) {
      if (value == null) return null
      const date = typeof value === 'number' && value < 1e12 ? new Date(value * 1000) : new Date(value)
      return Number.isNaN(date.getTime()) ? null : dateFormat.format(date)
    }

    function usePages(action, payload, field) {
      const controllerRef = useRef(null)
      const [page, setPage] = useState({ rows: [], sources: [], nextCursor: null, limitation: null, busy: true, error: null })
      const load = async (cursor) => {
        controllerRef.current?.abort()
        const controller = new AbortController()
        controllerRef.current = controller
        setPage((previous) => ({ ...previous, busy: true, error: null }))
        try {
          const value = await request(action, { ...payload, cursor }, controller.signal)
          if (controller.signal.aborted) return
          setPage((previous) => ({
            rows: cursor ? [...previous.rows, ...value[field]] : value[field],
            sources: value.sources ?? [], nextCursor: value.nextCursor ?? null, limitation: value.limitation ?? null,
            busy: false, error: null,
          }))
        } catch {
          if (!controller.signal.aborted) {
            setPage((previous) => ({ ...previous, busy: false, error: '历史目录暂不可用。' }))
          }
        }
      }
      useEffect(() => {
        void load(null)
        return () => controllerRef.current?.abort()
      }, [])
      return [page, load]
    }

    function pageControls(page, load) {
      if (page.busy) return h('p', { role: 'status' }, '读取中…')
      if (page.error) return h('p', { role: 'alert' }, page.error, ' ', button('重试', () => load(page.nextCursor)),
        page.nextCursor ? h(Fragment, null, ' ', button('从第一页读取', () => load(null))) : null)
      return page.nextCursor ? button('下一页', () => load(page.nextCursor)) : null
    }

    function vendorName(vendor) {
      return { codex: 'Codex', agy: 'Antigravity' }[vendor] ?? vendor
    }

    function sourceName(vendor, origin) {
      const labels = { 'codex-local': '本机', 'app-other': 'App Other', cli: 'CLI' }
      return [vendorName(vendor), labels[origin] ?? origin].filter(Boolean).join(' · ')
    }

    function groupEntries(rows) {
      const groups = new Map()
      for (const row of rows) {
        const heading = [sourceName(row.vendor, row.origin), row.hostId, row.accountLabel ?? '账户未核实'].filter(Boolean).join(' · ')
        if (!groups.has(heading)) groups.set(heading, [])
        groups.get(heading).push(row)
      }
      return groups
    }

    function messageText(item) {
      const textParts = Array.isArray(item.content)
        ? item.content.filter((part) => part.type === 'text' && typeof part.text === 'string').map((part) => part.text)
        : []
      return [item.text, ...textParts, item.command, item.aggregatedOutput].filter((part) => typeof part === 'string' && part).join('\n')
    }

    function HistoryPage({ projectId, entry, kind, turnId, selectTurn }) {
      const [page, load] = usePages('read', { projectId, entryKey: entry.entryKey, kind, turnId }, 'items')
      return h(Fragment, null,
        page.limitation ? h('p', { role: 'status' }, page.limitation) : null,
        kind === 'turns'
          ? h('ol', null, page.rows.map((turn) => h('li', { key: turn.id, style: rowStyle },
              [dateText(turn.startedAt ?? turn.createdAt), turn.status].filter(Boolean).join(' · '), ' ',
              button('读取本轮消息', () => selectTurn(turn.id)),
            )))
          : h('ol', null, page.rows.map((record, index) => {
              const item = record.item ?? record
              const body = messageText(item)
              return h('li', { key: item.id ?? index, style: rowStyle },
                h('strong', null, item.type ?? '历史记录'),
                h('p', { style: textStyle }, body || item.limitation || '此记录没有可显示的文本。'),
              )
            })),
        !page.busy && !page.error && !page.limitation && page.rows.length === 0 ? h('p', null, '没有可读记录。') : null,
        pageControls(page, load),
      )
    }

    function History({ projectId, entry, close }) {
      const [selection, select] = useState({ kind: 'turns' })
      return h('section', { 'aria-label': '会话历史' },
        button('返回目录', close),
        h('h3', null, entry.title || '未命名会话'),
        button('轮次', () => select({ kind: 'turns' }), { 'aria-pressed': selection.kind === 'turns' }), ' ',
        button('全部消息', () => select({ kind: 'items' }), { 'aria-pressed': selection.kind === 'items' && !selection.turnId }),
        h(HistoryPage, {
          key: `${selection.kind}:${selection.turnId ?? ''}`, projectId, entry, ...selection,
          selectTurn: (turnId) => select({ kind: 'items', turnId }),
        }),
      )
    }

    const importStatus = {
      new: '待导入', imported: '已导入', existing: '已存在', ready: '可续聊', pending: '待重试',
      readonly: '仅查看历史', unavailable: '来源待恢复', failed: '待重试', detached: '已撤销挂接',
    }
    const importReasons = {
      'account-unverified': '原生记录的账户归属未核实', 'workspace-unassigned': '工作区归属未确认',
      'source-identity-unverified': '来源身份未核实', 'active-session': '原生会话仍在运行',
      archived: '原生会话处于归档状态', 'native-binding-unavailable': '同源续聊服务不可用',
      'native-archived': '原生会话处于归档状态', 'history-entry-unavailable': '来源记录不可用',
      'codex-provider-mismatch': '原生 provider 与当前路线不匹配。请切回原路线，或在官方 Codex 中选择 fork。',
      'codex-thread-busy': 'Codex 原生会话仍在运行', 'agy-session-active': 'AGY 原生会话仍在运行',
      'native-workspace-differs': '原生工作目录与目标项目根目录不同',
      'app-source-already-linked': '该 App 原会话已有一个已登记的 CLI 副本',
      'retry-import': '已保留导入进度', 'retry-rollback': '撤销挂接尚未完成',
    }
    const importable = (row) => row.preview?.mode === 'continue'
      && row.result?.reason !== 'retry-rollback'
      && !['readonly', 'unavailable'].includes(row.result?.status ?? row.preview.status)

    function ImportReview({ projectId, entries, close, openSession, refreshSessions }) {
      const [rows, setRows] = useState(() => entries.map(entry => ({ entry })))
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [rollbackKey, setRollbackKey] = useState(null)
      const active = useRef(null)

      const operate = async (operation) => {
        if (active.current) return
        const controller = new AbortController()
        active.current = controller
        setBusy(true)
        setError(null)
        try { await operation(controller.signal) }
        catch { if (!controller.signal.aborted) setError('操作暂未完成，可以重试。') }
        finally {
          if (active.current === controller) active.current = null
          if (!controller.signal.aborted) setBusy(false)
        }
      }

      const onPreview = async (signal) => {
        for (const old of entries) {
          const preview = await request('preview', { projectId, entryKey: old.entryKey }, signal)
          if (signal.aborted) return
          setRows(previous => previous.map(row => row.entry.entryKey === old.entryKey ? { entry: row.entry, preview } : row))
        }
      }

      useEffect(() => {
        void operate(onPreview)
        return () => {
          active.current?.abort()
          active.current = null
        }
      }, [])

      const update = (results) => {
        const byEntry = new Map(results.map(result => [result.entryKey, result]))
        setRows(previous => previous.map(row => byEntry.has(row.entry.entryKey)
          ? { ...row, result: byEntry.get(row.entry.entryKey) }
          : row))
      }

      const sendImport = (toImport) => void operate(async (signal) => {
        const { results } = await request('import', { projectId, entryKeys: toImport.map(row => row.entry.entryKey) }, signal)
        if (signal.aborted) return
        update(results)
        // The seed was written outside a live Agent. Refresh DSH's session list as the built-in importer does.
        await refreshSessions().catch(() => {})
      })

      const readStatusAndOpen = (entryKey) => void operate(async (signal) => {
        const { results } = await request('status', { projectId, entryKeys: [entryKey] }, signal)
        if (signal.aborted) return
        update(results)
        const [result] = results
        if (result?.mode === 'continue' && result.status === 'ready' && result.sessionId && openSession(result.sessionId)) close(true)
      })

      const rollback = (entryKey) => void operate(async (signal) => {
        const result = await request('rollback', { projectId, entryKey }, signal)
        if (signal.aborted) return
        update(result.results ?? [result])
        setRollbackKey(null)
        await refreshSessions().catch(() => {})
      })

      const candidates = rows.filter(importable)
      return h('section', { 'aria-label': '导入预览' },
        button('返回目录', () => close()),
        h('h3', null, '导入预览'),
        h('ul', null, rows.map((row) => {
          const { entry, preview, result } = row
          const status = result?.status ?? preview?.status
          const mode = result?.mode ?? preview?.mode
          const reason = result?.reason ?? preview?.reason
          const sessionId = result?.sessionId ?? preview?.sessionId
          const ready = mode === 'continue' && ['ready', 'imported', 'existing'].includes(status) && sessionId
          const appCopy = result?.appCopy === true || preview?.appCopy === true || entry.appCopy === true
          return h('li', { key: entry.entryKey, 'data-history-entry': entry.entryKey, style: rowStyle },
            h('strong', null, entry.title || '未命名会话'),
            h('p', null, [sourceName(entry.vendor, entry.origin), importStatus[status] ?? '核对中',
              reason ? importReasons[reason] ?? reason : null].filter(Boolean).join(' · ')),
            ['pending', 'failed', 'detached'].includes(status) && importable(row)
              ? button('重试导入', () => sendImport([row]), { disabled: busy }) : null,
            reason === 'retry-rollback' ? button('重试撤销挂接', () => rollback(entry.entryKey), { disabled: busy }) : null,
            ready ? h(Fragment, null,
              button(appCopy ? '继续 App 副本' : '继续原会话', () => readStatusAndOpen(entry.entryKey), { disabled: busy }), ' ',
              rollbackKey === entry.entryKey
                ? h(Fragment, null, button('确认撤销挂接', () => rollback(entry.entryKey), { disabled: busy }), ' ',
                    button('取消', () => setRollbackKey(null), { disabled: busy }))
                : button('撤销挂接', () => setRollbackKey(entry.entryKey), { disabled: busy }),
            ) : null,
          )
        })),
        busy ? h('p', { role: 'status' }, '处理中…') : null,
        error ? h('p', { role: 'alert' }, error, ' ', button('重新核对', () => operate(onPreview))) : null,
        candidates.length ? button('导入所选', () => sendImport(candidates), { disabled: busy }) : null,
      )
    }

    function Results({ projectId, importEnabled, openSession, refreshSessions, closeDialog }) {
      const [page, load] = usePages('list', { projectId }, 'entries')
      const [entry, select] = useState(null)
      const [selection, setSelection] = useState(() => new Map())
      const [review, setReview] = useState(false)
      if (entry) return h(History, { projectId, entry, close: () => select(null) })
      if (review) return h(ImportReview, {
        projectId, entries: [...selection.values()], openSession, refreshSessions,
        close: (opened) => opened ? closeDialog() : setReview(false),
      })

      const toggle = (row) => setSelection((previous) => {
        const next = new Map(previous)
        if (next.has(row.entryKey)) next.delete(row.entryKey)
        else if (next.size < maxBatchSize) next.set(row.entryKey, row)
        return next
      })
      const statusLabels = { complete: '已盘点', ready: '已盘点', partial: '盘点未完成', scanning: '盘点未完成', idle: '尚未盘点', unknown: '未知', inaccessible: '不可访问' }
      const reasonLabels = {
        'official-readonly-inventory-unavailable': '官方只读清单不可用',
        'source-identity-unverified': '来源身份未核实',
        'not-scanned': '尚未盘点',
      }
      return h('section', { 'aria-label': '项目历史目录' },
        importEnabled && page.rows.length > 0 ? h('p', null,
          button('预览导入', () => setReview(true), { disabled: !selection.size }),
          selection.size ? ` 已选 ${selection.size}` : null,
        ) : null,
        page.sources.length ? h('ul', { 'aria-label': '历史来源状态' }, page.sources.map((source, index) =>
          h('li', { key: source.sourceId ?? index }, sourceName(source.vendor, source.origin), ' · ', statusLabels[source.status] ?? source.status,
            source.capabilities?.account === 'unverified' ? ' · 原生记录的账户归属未核实' : '',
            source.reason ? ` · ${reasonLabels[source.reason] ?? source.reason}` : '',
            importEnabled && source.origin === 'app-other' ? ' · 官方克隆入口 /resume → Other' : ''),
        )) : null,
        Array.from(groupEntries(page.rows.filter(row=>row.taskRole!=='side')), ([heading, rows]) => h('section', { key: heading },
          h('h3', null, heading),
          h('ul', { 'aria-label': '会话' }, rows.map((row) => h('li', { key: row.entryKey, 'data-history-entry': row.entryKey, style: rowStyle },
            importEnabled && row.readable ? h('label', null,
              h('input', {
                type: 'checkbox', checked: selection.has(row.entryKey), onChange: () => toggle(row),
                disabled: selection.size >= maxBatchSize && !selection.has(row.entryKey),
              }), ' ', h('strong', null, row.title || '未命名会话'),
            ) : h('strong', null, row.title || '未命名会话'),
            h('p', null, [row.archived ? '已归档' : null, row.parentEntryKey ? '侧聊' : null,
              dateText(row.updatedAt ?? row.createdAt),
            ].filter(Boolean).join(' · ')),
            row.readable ? button('查看历史', () => select(row)) : h('small', null, '可查看目录信息'),
          ))),
        )),
        !page.busy && !page.error && page.rows.length === 0 ? h('p', null, '目前没有归属此工作区的会话。') : null,
        pageControls(page, load),
        !page.busy && !page.error ? h('p', null, button('重新读取目录', () => load(null))) : null,
      )
    }

    function CatalogDialog({ projects, importEnabled, close, openSession, refreshSessions }) {
      const dialog = useRef(null)
      const [projectId, selectProject] = useState(projects[0].projectId)
      useEffect(() => { dialog.current.showModal() }, [])
      return h('dialog', {
        ref: dialog, onClose: close, 'aria-labelledby': 'dsh-history-dialog-title',
        style: {
          fontSize: uiFont(14), lineHeight: 1.5, overflowWrap: 'anywhere',
          width: 'min(680px, 92vw)', maxHeight: '85vh', boxSizing: 'border-box', padding: 20, borderRadius: 12,
          colorScheme: 'light dark', background: 'Canvas', color: 'CanvasText', border: '1px solid GrayText',
        },
      },
      h('header', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
        h('h2', { id: 'dsh-history-dialog-title' }, '历史会话'),
        button('关闭', () => dialog.current.close()),
      ),
      h('label', null, '工作区 ', h('select', {
        style: { font: 'inherit', maxWidth: '100%' }, value: projectId, onChange: (event) => selectProject(event.target.value),
      }, projects.map((project) => h('option', { key: project.projectId, value: project.projectId }, project.title)))),
      h(Results, { key: projectId, projectId, importEnabled, openSession, refreshSessions, closeDialog: close }),
      )
    }

    function HistoryTrigger({ children, wide, openSession, refreshSessions }) {
      const [projects, setProjects] = useState([])
      const [importEnabled, setImportEnabled] = useState(false)
      const [open, setOpen] = useState(false)
      useEffect(() => {
        const { protocol, hostname } = window.location
        if (!(protocol === 'dsh-app:' && hostname === 'app') && !loopbackHosts.has(hostname)) return
        const controller = new AbortController()
        request('projects', {}, controller.signal).then((value) => {
          if (!controller.signal.aborted) {
            setProjects(value.projects)
            setImportEnabled(value.importEnabled === true)
          }
        }).catch(() => {})
        return () => controller.abort()
      }, [])
      if (!projects.length) return children
      return h(Fragment, null, children,
        button(wide ? '历史' : '◷', () => setOpen(true), { title: '历史会话', 'aria-label': '历史会话' }),
        open ? h(CatalogDialog, { projects, importEnabled, openSession, refreshSessions, close: () => setOpen(false) }) : null,
      )
    }

    const sideKind = 'dsh-history-snapshot'
    const sideTitle = '侧聊'
    const targetName = id => ({ codex: 'Codex', antigravity: 'Antigravity', deepseek: 'DeepSeek' })[id] ?? id
    const pendingQuestions = new Map()
    const openEvent = 'dsh-btw-open'
    const previewEvent = 'dsh-btw-preview'

    function openBtw(key, question, show) {
      const queued = pendingQuestions.get(key) ?? []
      if (question) queued.push(question)
      pendingQuestions.set(key, queued)
      show()
      window.dispatchEvent(new CustomEvent(openEvent, { detail: key }))
    }

    // DSH handles menu picks and submit attempts on separate paths. On both,
    // consume only the exact command that was accepted, never clear a newer draft.
    function btwSource(ctx) {
      function open(sessionId, question, guard) {
        const scope = ctx.get('sessions')?.scope(sessionId)
        const state = scope?.get('conversation')?.input.for(scope).state.getSnapshot()
        if (!scope || !state || !sessionId) throw new Error('请先打开主会话。')
        if (guard.kind === 'bare-token' && (state.attachmentIds?.length || state.occurrences?.length)) {
          throw new Error('主会话的附件和引用不会自动转发，请在侧聊中上传图片。')
        }
        if (guard.kind === 'bare-token' && state.draft.trim() !== guard.token) {
          throw new Error('草稿已更新，请重新输入 /btw。')
        }
        openBtw(sessionId, question, () => ctx.sidebarRight.openTabIn(sessionId, sideKind))
        scope.bail(scope, 'slash/input-consume-token', { guard })
        return 'handled'
      }
      return {
        trigger: '/', name: 'dsh-btw', order: -10, showGroupTitle: false,
        async candidates(_session, { query, position }) {
          return position === 'inline' || !'btw'.startsWith(query.toLowerCase()) ? []
            : [{ name: 'btw', description: '在侧栏提问，可选择其他订阅模型' }]
        },
        onPick({ session, span }) {
          return open(session.sessionId, '', { kind: 'span', span })
        },
        async matchEnter(session, line, signal, envelope) {
          const token = line.trim()
          const match = /^\/btw(?:\s+([\s\S]*))?$/iu.exec(token)
          if (!match) return undefined
          signal.throwIfAborted()
          if (envelope?.attachments) throw new Error('请在侧聊中单独添加图片。')
          return open(session.sessionId, match[1] ?? '', { kind: 'bare-token', token })
        },
      }
    }

    const paneCss = `
      [data-dsh-btw] {
        --btw-muted:color-mix(in srgb,currentColor 58%,transparent);
        --btw-line:color-mix(in srgb,currentColor 13%,transparent);
        --btw-accent:var(--dsw-alias-brand-default,#4878ee);
        width:100%; height:100%; min-height:0; min-width:0; display:flex; flex-direction:column;
        box-sizing:border-box; overflow:auto; font:inherit; color:inherit; font-size:${uiFont(14)}; line-height:1.65;
      }
      [data-dsh-btw] :is(button,textarea,select) { font:inherit; color:inherit; border:none; background:none; margin:0; }
      [data-dsh-btw] :is(button,select):enabled { cursor:pointer; }
      [data-dsh-btw] :is(button,select):disabled { opacity:.45; }
      [data-dsh-btw] header { display:flex; align-items:center; justify-content:space-between; padding:8px 16px; font-weight:600; }
      [data-dsh-btw] header button { padding:0 6px; font-size:${uiFont(18)}; }
      [data-dsh-btw] [role=log] { flex:1; min-height:min(30%,6em); box-sizing:border-box; overflow:auto; padding:14px 18px; user-select:text; }
      [data-dsh-btw] .btw-empty { color:var(--btw-muted); font-size:${uiFont(13)}; text-align:center; margin:28% auto 0; }
      [data-dsh-btw] .btw-tools { display:flex; flex-wrap:wrap; justify-content:flex-end; align-items:center; gap:9px; margin-bottom:14px; color:var(--btw-muted); font-size:${uiFont(12)}; }
      [data-dsh-btw] .btw-tools button { padding:3px 6px; border-radius:6px; }
      [data-dsh-btw] .btw-tools button:hover { background:var(--btw-line); color:var(--btw-accent); }
      [data-dsh-btw] .btw-empty strong { display:block; font-size:${uiFont(17)}; margin-bottom:6px; font-weight:500; }
      [data-dsh-btw] :is(.btw-user,.btw-reply,textarea) { font-size:var(--dsh-content-font-size,14px); }
      [data-dsh-btw] .btw-user, [data-dsh-btw] .btw-reply { overflow-wrap:anywhere; margin:0 0 16px; }
      [data-dsh-btw] .btw-reply { min-width:0; white-space:normal; }
      [data-dsh-btw] .btw-user { white-space:pre-wrap; }
      [data-dsh-btw] .btw-user { margin-left:auto; width:fit-content; max-width:88%; padding:8px 13px; border-radius:15px;
        background:color-mix(in srgb,var(--btw-accent) 10%,transparent); }
      [data-dsh-btw] .btw-source { font-size:${uiFont(12)}; color:var(--btw-muted); margin-bottom:4px; overflow-wrap:anywhere; }
      [data-dsh-btw] footer { margin:0 12px 12px; overflow-wrap:anywhere; }
      [data-dsh-btw] form { border:1px solid var(--btw-line); padding:10px 11px 8px; border-radius:20px; box-shadow:0 3px 14px #0000000a; }
      [data-dsh-btw] form:focus-within { border-color:color-mix(in srgb,var(--btw-accent) 45%,transparent); }
      [data-dsh-btw] textarea { outline:none; resize:none; width:100%; display:block; padding:0 3px; box-sizing:border-box; }
      [data-dsh-btw] textarea::placeholder { color:var(--btw-muted); }
      [data-dsh-btw] .btw-bar { display:flex; gap:4px; align-items:center; margin-top:6px; }
      [data-dsh-btw] select { min-width:0; max-width:36%; border-radius:8px; padding:3px; font-size:${uiFont(12)}; text-overflow:ellipsis; }
      [data-dsh-btw] [data-btw-target] { flex:1; max-width:none; }
      [data-dsh-btw] [data-btw-refresh] { display:flex; padding:5px; color:var(--btw-muted); border-radius:50%; }
      [data-dsh-btw] [data-btw-refresh]:hover { background:var(--btw-line); color:var(--btw-accent); }
      [data-dsh-btw] select:hover { background-color:var(--btw-line); }
      [data-dsh-btw] [data-btw-send] { display:grid; place-items:center; flex:none; border-radius:50%; width:31px; height:31px;
        background:var(--btw-accent); color:white; padding:0; }
      [data-dsh-btw] [role=alert] { font-size:${uiFont(12)}; margin:5px 0; color:inherit; overflow-wrap:anywhere; }
      [data-dsh-btw] [role=alert] button { color:var(--btw-accent); }
    `

    function modelChoices(targets) {
      return targets.flatMap(target => (target.models ?? []).map(model => ({
        ...model, fullAccess: target.fullAccess === true, projectRead: target.projectRead, adapterId: target.adapterId, value: target.adapterId + ':' + model.id,
        title: targetName(target.adapterId) + ' · ' + model.label,
      })))
    }

const pickerCss = `
      [data-dsh-btw] form{position:relative;border-radius:17px;padding:10px}
      [data-dsh-btw] .btw-bar{flex-wrap:wrap;gap:3px;align-items:center}
      [data-dsh-btw] .btw-pick{border-radius:8px;padding:4px 6px;font-size:${uiFont(12)};color:var(--btw-muted);max-width:100%;display:flex;align-items:center;gap:4px}
      [data-dsh-btw] .btw-pick>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:17em}
      [data-dsh-btw] .btw-pick:enabled:hover,[data-dsh-btw] [aria-expanded=true]{background:var(--btw-line);color:inherit}
      [data-dsh-btw] .btw-menu{position:absolute;z-index:9;bottom:calc(100% + 6px);left:0;min-width:min(214px,100%);max-width:100%;box-sizing:border-box;max-height:min(48vh,360px);overflow:auto;padding:6px;border-radius:14px;background:var(--dsw-alias-background-default,Canvas);color:CanvasText;box-shadow:0 6px 30px #0003;border:1px solid var(--btw-line)}
      [data-dsh-btw] .btw-menu button{display:flex;overflow-wrap:anywhere;align-items:center;justify-content:space-between;padding:7px 9px;width:100%;gap:12px;text-align:left;border-radius:8px;font-size:${uiFont(13)}}
      [data-dsh-btw] .btw-menu button:enabled:hover,[data-dsh-btw] [aria-checked=true]{background:var(--btw-line)}
      [data-dsh-btw] .btw-images{display:flex;flex-wrap:wrap;gap:8px;padding:5px}
      [data-dsh-btw] .btw-images button{position:relative;display:grid;place-items:center}
      [data-dsh-btw] .btw-images img{object-fit:cover;border-radius:9px;max-width:100%;height:64px;max-height:20vh}
      [data-dsh-btw] .btw-images b{position:absolute;top:-5px;right:-4px;border-radius:10px;background:#222e;color:white;padding:0 5px}
      [data-dsh-btw] [data-btw-send]{margin-left:auto}
    `
    function Picker({id,label,value,options,disabled,onPick}){
      const [open,show]=useState(false), host=useRef(null), anchor=useRef(null)
      const active=options.find(o=>o.id===value)
      useEffect(()=>{
        if(!open)return
        const away=e=>{if(!host.current?.contains(e.target))show(false)}
        document.addEventListener('pointerdown',away,true)
        return ()=>document.removeEventListener('pointerdown',away,true)
      },[open])
      return h('div',{ref:host,style:{minWidth:0,maxWidth:'100%'},
        onKeyDown:e=>{
          e.stopPropagation()
          if(e.key==='Escape'){show(false);anchor.current?.focus()}
          if(open&&['ArrowDown','ArrowUp'].includes(e.key)){
            e.preventDefault()
            const items=Array.from(host.current.querySelectorAll('[role=menuitemradio]:enabled'))
            items[(items.indexOf(e.target)+(e.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus()
          }
        }},
        h('button',{type:'button',ref:anchor,className:'btw-pick',['data-btw-'+id]:'','aria-label':label+' · '+(active?.label||'未选择'),
          'aria-haspopup':'menu','aria-expanded':open,title:label,disabled:disabled||!options.length,
          onClick:()=>show(!open)},h('span',null,active?.label||label),'⌄'),
        open&&!disabled&&h('div',{role:'menu',className:'btw-menu','aria-label':label},
          options.map(item=>h('button',{type:'button',key:item.id,role:'menuitemradio',disabled:item.disabled,
            'aria-checked':value===item.id,onClick:()=>{show(false);onPick(item.id);anchor.current?.focus()}},
            item.label,value===item.id?'✓':null))))
    }
    function loadSideImage(file){
      return new Promise((resolve,reject)=>{
        const reader=new FileReader()
        reader.onerror=reader.onabort=()=>reject(Error('图片读取失败'))
        reader.onload=()=>resolve({mediaType:file.type,data:String(reader.result).split(',')[1]})
        reader.readAsDataURL(file)
      })
    }
    function thumbnails(images,remove){
      if(!images?.length)return null
      return h('div',{className:'btw-images'},images.map((f,i)=>{
        const img=h('img',{key:i,src:'data:'+f.mediaType+';base64,'+f.data,alt:'侧聊图片 '+(i+1)})
        return remove?h('button',{type:'button',key:i,'aria-label':'移除图片 '+(i+1),onClick:()=>remove(i)},img,h('b',null,'×')):img
      }))
    }
    function sideDefault(state,items,preview){
      const owner=state.owner??preview?.adapterId
      const main=state.targets.find(item=>item.adapterId===owner)
      const selected=items.find(item=>item.adapterId===owner&&item.id===(state.model??main?.model))
        ??items.find(item=>item.adapterId===owner)
      const effort=state.effortId??main?.effortId
      return {selected,effort:selected?.efforts.includes(effort)?effort:''}
    }

    function sidePermission(item, preference) {
      if (preference === 'project-read') return item?.projectRead ? preference : 'conversation'
      if (preference === 'question' || preference === 'conversation') return preference
      if (preference!=null && preference!=='full-access')return 'question'
      return item?.fullAccess ? 'full-access' : 'conversation'
    }
    function permissionHint(permission){
      if(permission==='full-access')return '同步主会话与侧聊，可读写文件、执行命令。'
      if(permission==='question')return '仅发送本次问题和附件，不同步历史。今后开启同步时可带入本轮问答。'
      if(permission==='project-read')return '同步主会话与侧聊，允许只读访问当前项目。'
      return '同步主会话与侧聊，不允许操作文件。'
    }
    // Drafts and images stay in this authorized view. A popup, unmounted tab
    // or project switch must not turn unsent content into a Host request.
    const sideEditors = new Map()
    function sideEditor(id) {
      if (!sideEditors.has(id)) sideEditors.set(id,{text:'',images:[],preferences:null})
      return sideEditors.get(id)
    }
    // Persist only a fail-closed flag in the browser. A lost save response on
    // reload must not silently restore a previous, broader Host permission.
    function editorGuard(id,value) {
      if(!id)return false
      try{
        const key='dsh-side-unconfirmed:'+id
        if(value===true)window.localStorage?.setItem(key,'1')
        if(value===false)window.localStorage?.removeItem(key)
        return window.localStorage?.getItem(key)==='1'
      }catch{return false}
    }

    const taskStatusCss = `
      .hub-task-status{position:fixed;inset:0;margin:auto;width:min(660px,92vw);max-height:80vh;overflow:auto;box-sizing:border-box;color:CanvasText;
        background:Canvas;border:1px solid color-mix(in srgb,currentColor 14%,transparent);padding:16px 18px;border-radius:18px;
        box-shadow:0 12px 50px #0003;font:inherit;font-size:${uiFont(14)};line-height:1.6;overflow-wrap:anywhere;user-select:text}
      .hub-task-status::backdrop{background:#0004}
      .hub-task-status .task-status-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0}
      .hub-task-status p{margin:8px 0}.hub-task-status small{opacity:.75;font-size:${uiFont(12)}}
      .hub-task-status button{font:inherit;color:inherit;background:color-mix(in srgb,currentColor 8%,transparent);
        border:0;border-radius:8px;padding:5px 9px;cursor:pointer;max-width:100%}
      .hub-task-status button:disabled{opacity:.5;cursor:default}
      .hub-task-status button:hover{background:color-mix(in srgb,currentColor 13%,transparent)}
      .hub-task-status summary{cursor:pointer;padding:6px 0}
      .hub-task-status .task-status-warning{background:color-mix(in srgb,orange 16%,transparent);padding:6px 9px;border-radius:8px}
    `
    async function submitWithId(shell,text,sessionId,submissionId,revision){
      if(!shell||shell.state.getSnapshot().draft)throw Error('草稿已变化，请核对后再继续。')
      const row=await request('hub-submit',{op:'plan',sessionId,submissionId,text,revision,
        zone:Intl.DateTimeFormat().resolvedOptions().timeZone})
      if(row.conflict||row.state!=='accepted')throw Error(['prepared','rejected'].includes(row.state)
        ?'未确认发送，原文已保留。':'接收结果待核对。请先查看原会话，避免重复提交。')
    }
    function SubmissionNotice({sessionId}){
      const [row,save]=useState(null),[status,tell]=useState(''),[shown,show]=useState(false),[busy,wait]=useState(false)
      const ref=useRef(null), stamp=useRef(0)
      async function lookup(op,previous) {
        const generation=++stamp.current
        wait(true)
        try{
          const next=await request('hub-submit',{op,sessionId,submissionId:previous?.submissionId,
            revision:previous?.revision,zone:Intl.DateTimeFormat().resolvedOptions().timeZone})
          if(stamp.current!==generation)return
          save(next)
          tell(next.state==='accepted'?'已确认接收，执行结果以当前会话为准。':
            next.state==='empty'?'':next.state==='uncertain'?'尚未查到接收证据。未自动重发。':
            next.state==='sending'?'正在发送…':'原文已保留，尚未发送。')
        }catch{ if(stamp.current===generation)tell('暂时无法核对发送记录。') }
        finally{ if(stamp.current===generation)wait(false) }
      }
      useEffect(()=>{
        void lookup('inspect')
        const check=()=>{if(!document.hidden)void lookup('inspect')}
        window.addEventListener('focus',check)
        document.addEventListener('visibilitychange',check)
        return ()=>{stamp.current++;window.removeEventListener('focus',check);document.removeEventListener('visibilitychange',check)}
      },[sessionId])
      useEffect(()=>{if(shown)ref.current?.showModal()},[shown])
      if(!row||row.state==='empty'||(row.state==='accepted'&&!shown))return null
      const resend=row.first&&['prepared','rejected'].includes(row.state)
      return h(Fragment,null,
        h('button',{type:'button',style:{color:'light-dark(#92400e,#fbc587)',fontSize:uiFont(12),cursor:'pointer'},
          onClick:()=>show(true)},resend?'未发送':'核对发送'),
        shown&&h('dialog',{ref,className:'hub-submission',onClose:()=>show(false)},
          h('h3',null,row.first?'首次续聊':'发送记录'),
          h('p',{role:'status'},status),
          row.text&&h('pre',{style:{maxHeight:'42vh',overflow:'auto',whiteSpace:'pre-wrap',userSelect:'text'}},row.text),
          h('footer',null,
            row.state!=='accepted'&&h('button',{type:'button',disabled:busy,onClick:()=>void lookup('inspect',row)},'核对回执'),
            resend&&h('button',{type:'button',disabled:busy,onClick:()=>void lookup('resume',row)},'继续发送原文'),
            row.text&&h('button',{type:'button',onClick:()=>navigator.clipboard.writeText(row.text).then(()=>tell('已复制原文。'),()=>tell('请选取原文手动复制。'))},'复制原文'),
            h('button',{type:'button',onClick:()=>ref.current?.close()},'关闭'))))
    }
    const historyMaps=new Map()
    function visibleHistory(id){
      let entry=historyMaps.get(id)
      if(!entry||entry.expires<Date.now()){
        if(historyMaps.size>=12)historyMaps.delete(historyMaps.keys().next().value)
        const read=request('hub-history',{sessionId:id})
        entry={read,expires:Date.now()+20000}
        historyMaps.set(id,entry)
        read.catch(()=>{if(historyMaps.get(id)===entry)historyMaps.delete(id)})
      }
      return entry.read
    }
    function ImportedTurn({turn,sessionId}){
      const [row,set]=useState(null),[info,show]=useState({})
      useEffect(()=>{
        if(turn.status!=='closed')return
        let stale=false
        void visibleHistory(sessionId).then(({turns})=>{if(!stale)set(turns[turn.turn])}).catch(()=>{})
        return ()=>{stale=true}
      },[sessionId,turn.turn,turn.status])
      if(!row)return null
      const detail=async seq=>{
        let result
        try{result=(await request('hub-history',{sessionId,detailSeq:seq})).detail}catch{}
        show(old=>({...old,[seq]:result||'详情暂不可用。'}))
      }
      return h('aside',{'aria-label':'原生历史',className:'hub-source'},
        h('small',null,'原生历史 · '+row.status),
        row.items.map(({seq,label,tool})=>tool?
          h('details',{key:seq,onToggle:e=>{if(e.target.open&&!info[seq])void detail(seq)}},
            h('summary',null,label),h('pre',{style:{whiteSpace:'pre-wrap',overflow:'auto',maxHeight:260}},info[seq]||'读取中…')):
          h('small',{key:seq},' · '+label+'（不随上下文发送）')))
    }
    function ImportedSource({sessionId,messageId}){
      const [label,show]=useState('')
      useEffect(()=>{
        if(!messageId?.startsWith('a3-'))return
        let closed=false
        visibleHistory(sessionId).then(({turns})=>{
          if(!closed)show(Object.values(turns).flatMap(t=>t.items).find(x=>x.messageId===messageId)?.label||'')
        }).catch(()=>{})
        return ()=>{closed=true}
      },[sessionId,messageId])
      return label?h('small',{title:'历史来源，未作为人工指令发送'},label):null
    }
    const taskPhases={preparing:'准备中',dispatching:'正在发送',accepted:'原生已接收',running:'执行中',
      'waiting-input':'等待回复',stopping:'正在停止',uncertain:'执行结果待核对',completed:'已完成',
      failed:'执行失败',cancelled:'已停止','not-dispatched':'未发送'}
    const taskLabels={done:'完成',failed:'执行失败',approval:'审批',question:'用户问题',plan:'计划待确认',
      unknown:'回执待核对',scheduled:'日程派发待核对',blocked:'交接受阻',submission:'发送待核对'}
    function taskQueue(info){
      const {queued,nextTurn,nextStep,context,claimed,scheduleNotices}=info
      if(![queued,nextTurn,nextStep,context].every(n=>Number.isSafeInteger(n)&&n>=0)||
          queued!==nextTurn+nextStep||context>nextStep)return h('p',null,'队列未确认')
      // Only the Host can identify schedule changes. Unknown or inconsistent
      // counts must leave every physical entry visible.
      const notices=Number.isSafeInteger(scheduleNotices)&&scheduleNotices>0&&scheduleNotices<=context?scheduleNotices:0
      const waiting=queued-notices
      return h(Fragment,null,
        h('p',null,waiting?'排队 '+waiting+' 条，其中下轮 '+nextTurn+'、插话 '+(nextStep-context)+'、上下文 '+(context-notices)+'。':'暂无排队消息。',
          claimed?'已领取 '+claimed+' 条。':''),
        notices>0&&h('p',null,'日程变更通知 '+notices+' 条，无需处理'))
    }
    function TaskStatus({sessionId}){
      const [open,show]=useState(null),[info,set]=useState(null),[error,tell]=useState(''),[busy,wait]=useState(false)
      const modal=useRef(null),flight=useRef(null)
      async function load(recheck){
        flight.current?.abort()
        const controller=new AbortController(),{signal}=controller
        flight.current=controller
        wait(true)
        tell('')
        try{
          if(recheck){
            const {epoch}=await request('cross-side',{sessionId},signal)
            const reply=await request('cross-recheck',{sessionId,epoch,requestId:crypto.randomUUID(),
              ...(recheck==='side'?{role:'side'}:{})},signal)
            tell(reply.pending?'尚无终态证据，未重新发送。':reply.planExit?'已核实只读轮结束，请发送新指令。':'核对已完成，请查看最新执行记录。')
          }
          const value=await request('task-state',{sessionId},signal)
          if(!signal.aborted)set(value)
        }catch{if(!signal.aborted)tell('无法读取所属工作区的最新状态。请检查连接、账号及原会话归属。')}
        finally{if(!signal.aborted)wait(false)}
      }
      useEffect(()=>{
        function select(e){if(e.detail?.sessionId===sessionId)show(e.detail.eventId)}
        window.addEventListener('dsh-focus-task',select)
        return ()=>{window.removeEventListener('dsh-focus-task',select);flight.current?.abort()}
      },[sessionId])
      useEffect(()=>{
        if(!open)return
        const dialog=modal.current
        dialog.showModal()
        void load()
        return ()=>{flight.current?.abort();dialog.close()}
      },[open])
      useEffect(()=>{
        if(!open||!info||open==='status')return
        const event=info.journal.find(e=>e.eventId===open)
        if(event){
          modal.current?.querySelector('[data-selected="true"]')?.scrollIntoView({block:'center'})
          if(!event.readAt)void request('task-event',{sessionId,op:'read',eventId:event.eventId}).catch(()=>{})
        }
      },[open,info])
      const button=(label,fn,disabled=false)=>h('button',{type:'button',onClick:fn,disabled},label)
      const missing={queue:'消息队列',execution:'执行回执',submission:'发送记录',interaction:'审批及问题',schedule:'自动派发账本'}
      const phase=taskPhases[info?.mainPhase]
      const active=info?.approvals?'待审批':info?.questions?'等你回复':phase||(info?.running?'宿主运行中':'暂无原生执行凭据')
      return h(Fragment,null,h('button',{type:'button','aria-label':'任务状态',title:'查看派发、队列、执行与通知',
        style:{background:'none',border:0,color:'inherit',font:'inherit',fontSize:uiFont(12),padding:'4px',cursor:'pointer'},
        onClick:()=>show('status')},'状态'),open&&h('dialog',{className:'hub-task-status',ref:modal,'aria-label':'任务状态详情',
        onCancel:()=>show(null),onKeyDown:e=>e.stopPropagation()},h('style',null,taskStatusCss),
        h('div',{className:'task-status-row'},h('strong',{style:{flex:1}},'任务状态'),button('刷新',()=>load(),busy),button('关闭',()=>show(null))),
        busy&&h('p',{role:'status'},'正在核对…'),error&&h('p',{role:'alert'},error),
        info&&h(Fragment,null,
          h('p',null,h('strong',null,active),' · ',[targetName(info.adapterId),info.model,info.dshTurn!=null?'第 '+info.dshTurn+' 轮':''].filter(Boolean).join(' · ')),
          h('p',null,'更新于 '+new Date(info.asOf).toLocaleString('zh-CN')),
          !!info.sourceMissing.length&&h('p',{className:'task-status-warning'},'来源暂不可用 · '+info.sourceMissing.map(x=>missing[x]).join('、')),
          taskQueue(info),
          info.nextStep>info.context&&h('p',{role:'status'},info.running?'有引导仍在排队。正在等待工具或授权时，引导不一定能即时送达。':'有引导仍在队列。请核对上轮结果，在新消息里一并写明引导和要继续的内容。'),
          h('p',null,'审批 '+info.approvals+' · 问题 '+info.questions+' · 未结束工具 '+(info.openTools??'未确认')+' · 日程待核对 '+info.scheduled),
          info.side&&h('p',null,'侧聊 · '+(taskPhases[info.sidePhase]||info.sideReason||'进行中')),
          info.handoff&&h('p',null,'交接 · '+(info.handoffReason||'等待核对')),
          info.submission&&h('p',null,'仍有保留的原文，请从输入框的发送记录核对。'),
          info.linkedSchedule&&h('p',null,'自动派发与主执行属于同一次提交。'),
          info.mainReason&&h('p',{className:'task-status-warning'},info.mainReason),
          info.sideReason&&h('p',{className:'task-status-warning'},info.sideReason),
          h('p',null,info.safeRetry?'已证实未派发，可核对草稿后重新发送。':
            info.main||info.scheduled||info.submission?'接收或执行仍待核对，请勿重复提交。核对仅查询原记录。':'请在原会话核对执行结果。'),
          h('div',{className:'task-status-row'},info.actions.includes('recheck')&&button('核对主回执',()=>load('main'),busy),
            info.actions.includes('recheck-side')&&button('核对侧聊',()=>load('side'),busy),
            button('返回原会话',()=>show(null))),
          h('details',null,h('summary',null,'执行证据'),info.executionId&&h('p',null,'执行标识 '+info.executionId.slice(0,16)),
            h('p',null,'原生状态 '+(info.mainPhase||'未知')+' · 最近派发 '+(info.startedAt?new Date(info.startedAt).toLocaleString('zh-CN'):'暂无记录'))),
          h('h4',null,'近期事件'),info.journal.map(e=>h('div',{key:e.eventId,'data-selected':e.eventId===open,
            style:{padding:'8px',background:e.eventId===open?'#4384fa28':'transparent',borderBottom:'1px solid #8883'}},
            h('strong',null,taskLabels[e.kind]),' · ',new Date(e.at).toLocaleString('zh-CN'),e.sourceSeq!=null?' · #'+e.sourceSeq:'',
            ' · ',e.resolvedAt?'已处理':e.archivedAt?'已归档':e.readAt?'已读':'未读',
            e.linked?' · 已关联主执行':'',e.readAt?null:button('标为已读',async()=>{
              try{await request('task-event',{sessionId,eventId:e.eventId,op:'read'});void load()}
              catch{tell('未能更新状态，请重试。')}
            }))))))
    }
    function StatusSlot({sessionId}){
      if(!sessionId)return null
      return h(Fragment,null,h(SubmissionNotice,{key:sessionId,sessionId}),h(TaskStatus,{key:'task'+sessionId,sessionId}))
    }

    function BtwPane({ sessionId, preview }) {
      const key = preview ? 'preview:' + preview.key : sessionId
      const previewKey=preview && ('preview:'+JSON.stringify([preview.projectId,preview.key]))
      if (previewKey && sessionId && !sideEditors.has(sessionId)) {
        const prior=sideEditors.get(previewKey)
        if (prior && (!prior.sessionId || prior.sessionId===sessionId))sideEditors.set(sessionId,prior)
      }
      const editorKey=sessionId || previewKey
      const desk=sideEditor(editorKey)
      const bound = useRef(sessionId || desk.sessionId)
      const draftRef = useRef(null)
      const log = useRef(null)
      const current = useRef(null)
      const [question, editQuestion] = useState(desk.text)
      function setQuestion(value){
        desk.text=typeof value==='function'?value(desk.text):value
        editQuestion(desk.text)
      }
      const [turns, setTurns] = useState([])
      const revision = useRef(null)
      const inFlight = useRef(null)
      const anchor = useRef(null)
      const [older, setOlder] = useState(null)
      const [confirmClear, setConfirmClear] = useState(false)
      const [choices, setChoices] = useState([])
      const [unavailable, setUnavailable] = useState([])
      const [target, setTarget] = useState('')
      const [effort, setEffort] = useState('')
      const [pending, setPending] = useState(null)
      const [notice, setNotice] = useState('')
      const [loading, setLoading] = useState(true)
      const chosen = choices.find(item => item.value === target)
      const [preference,setPermission]=useState(desk.preferences?.permission??null)
      const [waiting,wait]=useState(null),[acknowledge,confirm]=useState(null)
      const [saving,save]=useState(!!desk.saving)
      const [ready,authorize]=useState(false)
      const permission=sidePermission(chosen,preference)
      const [images,editImages]=useState(desk.images),[reading,setReading]=useState(!!desk.reading)
      function setImages(value){
        desk.images=typeof value==='function'?value(desk.images):value
        editImages(desk.images)
      }
      const filePicker=useRef(null),busyFile=useRef(false),ownerRef=useRef(null)
      const locked=loading||Boolean(pending)||reading||saving||Boolean(waiting)
      // Only selections are persisted. Never put text, images or draft references
      // into browser storage, the profile settings or a model request on restore.
      async function persist(item,level,access){
        if (!item || desk.saving)return
        const id=bound.current
        const preferences={target:item.adapterId,model:item.id,effortId:level,permission:access}
        desk.preferences=preferences
        desk.dirty=true
        setTarget(item.value)
        setPermission(access)
        setEffort(level)
        setNotice('')
        if (!id)return
        save(true)
        editorGuard(id,true)
        desk.saving=request('cross-editor',{sessionId:id,epoch:desk.epoch,requestId:crypto.randomUUID(),
          editorRevision:desk.editorRevision,preferences}).then(result=>{
            if(result.editorRevision!==desk.editorRevision+1)throw Error()
            desk.editorRevision=result.editorRevision
            desk.dirty=false
            editorGuard(id,false)
          }).catch(()=>setNotice('侧聊设置未保存，发送已暂停。刷新后再确认当前设置。'))
            .finally(()=>{desk.saving=null;save(false)})
        await desk.saving
      }
      const choose=item=>persist(item,'',sidePermission(item,preference??permission))
      async function addFiles(files){
        if(!files.length||busyFile.current||pending||desk.reading||desk.sending)return
        if(images.length+files.length>4||files.some(f=>!['image/png','image/jpeg','image/gif','image/webp'].includes(f.type))
          ||images.reduce((n,f)=>n+Math.floor(f.data.length*0.75),0)+files.reduce((n,f)=>n+f.size,0)>8388608){
          setNotice('最多 4 张 PNG、JPEG、WebP 或 GIF，合计不超过 8 MiB。');return
        }
        busyFile.current=true;setReading(true)
        desk.reading=Promise.all(files.map(loadSideImage)).then(batch=>{
          setImages(prev=>[...prev,...batch]);setNotice('')
        }).catch(()=>setNotice('图片读取失败，请重新选择。'))
          .finally(()=>{setReading(false);busyFile.current=false;desk.reading=null})
        await desk.reading
      }

      useEffect(() => {
        const receive = event => {
          if (event && event.detail !== key) return
          const queued = pendingQuestions.get(key)
          if (queued) {
            pendingQuestions.delete(key)
            if (queued.length) setQuestion(previous => [previous, ...queued].filter(Boolean).join('\n'))
          }
          draftRef.current?.focus()
        }
        window.addEventListener(openEvent, receive)
        receive()
        load()
        return () => {
          window.removeEventListener(openEvent, receive)
          // Closing a pane must not discard a submitted question. Its Host
          // persists the receipt. Only the explicit stop controls inference.
          if (current.current !== inFlight.current) current.current?.abort()
          current.current = null
        }
      }, [key])

      useEffect(() => {
        if (log.current && (turns.length || pending)) {
          log.current.scrollTop = log.current.scrollHeight - (anchor.current ?? 0)
          anchor.current = null
        }
      }, [turns, pending])

      useEffect(()=>{
        if(waiting?.state!=='active'||loading||pending)return
        const controller=new AbortController()
        const timer=setTimeout(async()=>{
          try{
            const state=await request('cross-side',{sessionId:bound.current},controller.signal)
            if(!controller.signal.aborted)restore(state)
          }catch{if(!controller.signal.aborted)setNotice('侧聊回执暂不可用，请刷新核对。')}
        },2000)
        return ()=>{clearTimeout(timer);controller.abort()}
      },[waiting,loading,pending])

      function restore(state) {
        revision.current = state.sideRevision ?? null
        if(Number.isSafeInteger(state.epoch))desk.epoch=state.epoch
        wait(state.sidePending??null)
        confirm(null)
        setTurns(state.sideTurns ?? [])
        setOlder(state.sideBefore)
        setConfirmClear(false)
      }

      async function checkSide(){
        if(current.current||!bound.current||!waiting)return
        const controller=new AbortController()
        current.current=controller
        setLoading(true)
        try{
          const sessionId=bound.current
          const result=await request('cross-recheck',{sessionId,epoch:desk.epoch,role:'side',
            requestId:crypto.randomUUID()},controller.signal)
          restore(await request('cross-side',{sessionId},controller.signal))
          setNotice(result.pending?'缺少可确认的终态。已保留原请求，不会自动重发。':'已核对本次侧聊。')
        }catch{if(!controller.signal.aborted)setNotice('暂时无法核对，原请求已保留。')}
        finally{if(current.current===controller){current.current=null;setLoading(false)}}
      }
      async function resolveSide(){
        if(current.current||!waiting||waiting.state!=='unknown'||waiting.releasable===false||waiting.requestId!==acknowledge)return
        const controller=new AbortController()
        current.current=controller
        setLoading(true)
        try{
          const result=await request('cross-resolve-side',{sessionId:bound.current,epoch:desk.epoch,
            requestId:waiting.requestId,sideRevision:revision.current,acknowledge:true},controller.signal)
          controller.signal.throwIfAborted()
          restore(result)
          setNotice('已保留未确认记录。没有重发请求。')
        }catch{if(!controller.signal.aborted)setNotice('请求状态已变化，请先刷新。')}
        finally{if(current.current===controller){current.current=null;setLoading(false)}}
      }

      async function editHistory(clear) {
        if (!bound.current || current.current) return
        const controller = new AbortController()
        current.current = controller
        setLoading(true)
        setNotice('')
        try {
          const sessionId = bound.current
          if (clear) {
            const result = await request('cross-clear', {
              sessionId, requestId: crypto.randomUUID(), sideRevision: revision.current,
            }, controller.signal)
            controller.signal.throwIfAborted()
            restore(result)
            window.dispatchEvent(new CustomEvent('dsh-search-invalidated',{detail:{sessionId}}))
            desk.offset=0
          } else {
            const page = await request('cross-side', { sessionId, sideBefore: older }, controller.signal)
            controller.signal.throwIfAborted()
            if (page.sideRevision !== revision.current) throw new Error()
            if (log.current) anchor.current = log.current.scrollHeight - log.current.scrollTop
            setTurns(rows => [...page.sideTurns, ...rows])
            setOlder(page.sideBefore)
          }
        } catch {
          if (!controller.signal.aborted) setNotice('侧聊记录可能已变更，请先刷新。')
        } finally {
          if (current.current === controller) {
            current.current = null
            setLoading(false)
            setConfirmClear(false)
          }
        }
      }

      async function load() {
        if (current.current) return
        const controller = new AbortController()
        current.current = controller
        setLoading(true)
        setNotice('')
        try {
          authorize(false)
          if(desk.sending)setPending(desk.pending)
          await Promise.all([desk.saving,desk.reading,desk.sending])
          controller.signal.throwIfAborted()
          setPending(null)
          setReading(false)
          save(false)
          setImages(desk.images)
          setQuestion(desk.text)
          anchor.current=desk.offset
          const state = bound.current
            ? await request('cross-preview', { sessionId: bound.current, models: true }, controller.signal)
            : await request('cross-targets', { projectId: preview.projectId }, controller.signal)
          controller.signal.throwIfAborted()
          restore(state)
          const items = modelChoices(state.targets)
          setUnavailable(state.targets.filter(item => !item.models?.length))
          setChoices(items)
          const initial=sideDefault(state,items,preview)
          const pinned=target && ownerRef.current===state.owner && items.find(i=>i.value===target)
          const local=desk.preferences
          // Another window must never grant this draft broader access or switch
          // its subscription. Ask for a new explicit choice on revision conflicts.
          if(local && bound.current && desk.editorRevision!==state.editorRevision &&
              JSON.stringify(local)!==JSON.stringify(state.preferences))desk.dirty=true
          const unconfirmed=editorGuard(bound.current)
          if(unconfirmed)desk.dirty=true
          const pref=desk.dirty?local:state.preferences
          desk.preferences=pref
          desk.editorRevision=state.editorRevision
          const selected=pref?items.find(i=>i.adapterId===pref.target&&i.id===pref.model):pinned||initial.selected
          const level=pref?pref.effortId:pinned?effort:initial.effort
          const access=sidePermission(selected,unconfirmed&&!local?'question':pref?.permission??preference)
          ownerRef.current=state.owner
          setTarget(selected?.value||'')
          setEffort(selected?.efforts.includes(level)?level:'')
          if (pref || preference || unconfirmed) setPermission(selected?access:pref?.permission??preference??'question')
          if (selected && pref && (access!==pref.permission || level&&!selected.efforts.includes(level)))desk.dirty=true
          authorize(true)
          if(!selected)setNotice('上次选择的模型暂不可用，请手动选择。')
          else if(desk.dirty && bound.current)setNotice('请核对当前侧聊设置后保存。')
        } catch {
          if (!controller.signal.aborted) setNotice('暂时无法读取订阅，请确认主会话已就绪。')
        } finally {
          if (current.current === controller) {
            current.current = null
            setLoading(false)
          }
        }
      }

      async function bindPreview(signal) {
        if (bound.current) return
        const id=await preview.importSession()
        signal.throwIfAborted()
        if(typeof id!=='string'||!id.trim())throw Error('未找到会话')
        const other=sideEditors.get(id)
        if(other && other!==desk)throw Error('请返回已接入的任务核对原草稿')
        bound.current=id
        desk.sessionId=id
        sideEditors.set(id,desk)
      }
      // An imported history still needs an explicit binding step. Do not
      // send a question, alter the draft or open another pane on attachment.
      async function attachSide(){
        if(locked||!ready||!chosen||current.current||bound.current)return
        const controller=new AbortController()
        current.current=controller
        setLoading(true)
        try{
          await bindPreview(controller.signal)
          const state=await request('cross-preview',{sessionId:bound.current},controller.signal)
          controller.signal.throwIfAborted()
          restore(state)
          desk.editorRevision=state.editorRevision
          if(state.preferences){
            // Another window already bound this task. Do not silently replace
            // either the stored permission or the user's draft selection.
            desk.dirty=true
            setNotice('此会话已有侧聊设置。请先核对，保存当前设置后才能发送。')
          }else if(desk.dirty)await persist(chosen,effort,permission)
        }catch{
          if(!controller.signal.aborted){
            authorize(false)
            setNotice('未能接入原任务。请刷新核对，问题和图片仍保留在本窗口。')
          }
        }finally{
          if(current.current===controller){current.current=null;setLoading(false)}
        }
      }
      async function send(event) {
        event?.preventDefault()
        const text = question.trim() || (images.length ? '请分析所附图片。' : '')
        if (!ready || locked || desk.saving || desk.sending || desk.reading || (desk.dirty&&bound.current) ||
            busyFile.current || current.current || !text || !chosen || text.length > 4000) return
        if(!bound.current&&permission!=='question'){
          setNotice('请先接入原任务。仅本次提问可以直接发送。')
          return
        }
        const controller = new AbortController()
        current.current = controller
        const { signal } = controller
        setNotice('')
        const sent=Promise.withResolvers()
        desk.sending=sent.promise
        desk.operation=controller
        desk.offset=0
        desk.pending={ question: text, title: chosen.title, images }
        setPending(desk.pending)
        setQuestion('')
        let requestId,submittedRevision
        try {
          // A raw history preview may open and change models without importing.
          // It must provide a verified DSH session before any model is called.
          await bindPreview(signal)
          signal.throwIfAborted()
          const id = bound.current
          const state = await request('cross-preview', { sessionId: id }, signal)
          signal.throwIfAborted()
          if (!Number.isSafeInteger(state.epoch) || state.sidePending ||
              (desk.epoch!==undefined && desk.epoch!==state.epoch)) throw new Error()
          if (preview && desk.editorRevision===undefined && !state.preferences) {
            desk.epoch=state.epoch
            desk.editorRevision=state.editorRevision
            if(desk.dirty)await persist(chosen,effort,permission)
            signal.throwIfAborted()
          }
          if(desk.dirty || (state.editorRevision!==undefined && desk.editorRevision===undefined && state.preferences))throw Error()
          if (revision.current !== null && state.sideRevision !== revision.current) {
            restore(state)
            throw new Error()
          }
          requestId = crypto.randomUUID()
          submittedRevision=state.sideRevision
          inFlight.current = controller
          const reply = await request('cross-ask', {
            sessionId: id, requestId, epoch: state.epoch, sideRevision: state.sideRevision, question: text, follow: true,
            target: chosen.adapterId, model: chosen.id, effortId: effort || undefined, permission, images,
            editorRevision:desk.editorRevision??state.editorRevision,
          }, signal)
          signal.throwIfAborted()
          if (reply.requestId !== requestId || reply.adapterId !== chosen.adapterId || reply.model !== chosen.id || !reply.text) {
            throw new Error()
          }
          setImages([])
          if (current.current !== controller) return
          revision.current = reply.sideRevision
          setTurns(previous => [...previous, { ...reply, effortId:effort, status: 'completed', question: text, images }])
        } catch {
          // A lost HTTP response can follow a successful model operation.
          // Never reinsert that completed (or explicitly cleared) request.
          let saved
          if (requestId) {
            try { saved=await request('cross-side',{sessionId:bound.current},AbortSignal.timeout(12000)) }
            catch { authorize(false) }
          }
          const turn=saved?.sideTurns?.find(t=>t.requestId===requestId)
          const cleared=!turn && saved?.sideRevision>submittedRevision+1
          if(turn?.status==='completed'||cleared)setImages([])
          else setQuestion(previous => [question, previous].filter(Boolean).join('\n'))
          if (current.current === controller) {
            if(saved)restore(saved)
            if(!turn&&!cleared)setNotice(requestId?
              '未能确认回执，问题已保留。请刷新核对，避免重复发送。':
              '侧聊未发送，问题已保留。请刷新订阅和会话状态。')
            else if(turn&&turn.status!=='completed')setNotice('侧聊未完成，问题已保留。')
          }
        } finally {
          desk.sending=desk.operation=desk.pending=null
          sent.resolve()
          if (inFlight.current === controller) inFlight.current = null
          if (current.current === controller) {
            current.current = null
            setPending(null)
            draftRef.current?.focus()
          }
        }
      }

      const tooLong = question.trim().length > 4000
      const previous=turns.findLast(t=>t.status==='completed')
      const different=previous&&chosen&&(previous.adapterId!==chosen.adapterId||previous.model!==chosen.id||
        (previous.effortId||'')!==effort)
      const needsBinding=!bound.current&&permission!=='question'
      const title = pending ? '停止侧聊' : '发送侧聊'
      return h('section', { 'data-dsh-btw': '', 'data-btw-session':bound.current, 'data-btw-revision':revision.current, 'aria-label': sideTitle },
        h('style', null, paneCss),
        preview && h('header', null, sideTitle, h('button', {
          type: 'button', 'aria-label': '关闭侧聊', onClick: () => preview.close(),
        }, '×')),
        h('style',null,pickerCss),
        h('div', { ref: log, role: 'log', 'aria-live': 'polite',
          onScroll:e=>{const el=e.currentTarget;desk.offset=el.scrollHeight-el.scrollTop} },
          turns.length > 0 && !pending && !waiting && h('div', { className: 'btw-tools' },
            older && h('button', { type: 'button', 'data-btw-older':older, disabled: loading, onClick: () => editHistory(false) }, '更早的侧聊'),
            confirmClear && h('button', { type: 'button', onClick: () => setConfirmClear(false) }, '取消'),
            h('button', {
              type: 'button', 'data-btw-clear': '', disabled: loading,
              onClick: () => confirmClear ? editHistory(true) : setConfirmClear(true),
            }, confirmClear ? '确认清空侧聊' : '清空侧聊'),
          ),
          !turns.length && !pending && !loading && h('div', { className: 'btw-empty' },
            h('strong', null, '顺便问问'),
            '回答只留在侧聊。',
          ),
          turns.map(turn => h(Fragment, { key: turn.requestId },
            thumbnails(turn.images), turn.question && h('div', { className: 'btw-user','data-btw-request':turn.requestId }, turn.question),
            h('div', { className: 'btw-source' }, [targetName(turn.adapterId), turn.model, turn.effortId,
              turn.legacy && '旧版回答，仅供回看',
              ({ unknown: waiting?.state==='active'?'正在回答':'等待回执', unconfirmed:'结果未确认', cancel: '已停止', error: '未完成' })[turn.status],
              turn.truncated && '部分上下文已省略'].filter(Boolean).join(' · '),
              turn.status === 'unknown' && h('button', { type: 'button', onClick: load }, '刷新')),
            turn.text && h('div', { className: 'btw-reply', 'data-btw-request':turn.requestId, 'aria-label': '侧聊答案' }, sideAnswer(turn.text)),
          )),
          pending && h(Fragment, null,
            thumbnails(pending.images),h('div', { className: 'btw-user' }, pending.question),
            h('div', { className: 'btw-source', role: 'status' }, pending.title + ' 正在回答…'),
          ),
        ),
        h('footer', null,
          waiting&&h('div',{role:'alert'},
            waiting.state==='active'?'侧聊正在进行。等待回执期间不会重复发送。':
              h(Fragment,null,waiting.reason||'上次侧聊未收到最终回执。','工具可能仍在执行。请先核对原任务。',
                h('button',{type:'button',disabled:loading,onClick:checkSide},'核对侧聊回执'),
                waiting.releasable===false?null:
                acknowledge===waiting.requestId?h(Fragment,null,
                  h('button',{type:'button',disabled:loading,onClick:()=>confirm(null)},'取消'),
                  h('button',{type:'button',disabled:loading,onClick:resolveSide},'我已核对，释放侧聊')):
                  h('button',{type:'button',disabled:loading,onClick:()=>confirm(waiting.requestId)},'处理未确认请求')),
            h('button',{type:'button',disabled:loading,onClick:load},'刷新')),
          !loading&&chosen&&h('div',{style:{fontSize:uiFont(12),marginBottom:6}},
            h('div',{'data-btw-selection':'',style:{marginBottom:3}},
              desk.dirty?'待保存':desk.preferences?'本任务侧聊设置':bound.current?'沿用主任务':'原会话订阅默认',
              ' · ',chosen.title,' · ',effort||'默认',
              different&&h('strong',null,' · 与上次不同')),
            h('span',{style:{opacity:.7}},permissionHint(permission)),
            needsBinding&&h('button',{type:'button','data-btw-attach':'',disabled:locked||!ready,onClick:attachSide,
              style:{color:'var(--btw-accent)',marginLeft:5}},'接入原任务（不发送）'),
            bound.current&&desk.dirty&&!saving&&h('button',{type:'button',disabled:locked||!ready,
              onClick:()=>persist(chosen,effort,permission)},'保存当前设置')),
          (notice || tooLong) && h('div', { role: 'alert' }, tooLong ? '侧聊问题请控制在 4,000 字以内。' : notice,
            notice && h('button', { type: 'button', onClick: load }, '刷新')),
          h('form', { onSubmit: send,
            onDragOver:e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();e.stopPropagation()}},
            onDrop:e=>{e.preventDefault();e.stopPropagation();addFiles([...e.dataTransfer.files])},
            onPaste:e=>{const files=[...e.clipboardData.files];if(files.length){e.preventDefault();e.stopPropagation();addFiles(files)}} },
            !pending&&thumbnails(images,i=>setImages(old=>old.filter((_,n)=>n!==i))),
            h('textarea', {
              'data-btw-draft': '', 'aria-label': '侧聊问题', placeholder: '询问主会话中的内容…',
              ref: draftRef, value: question, rows: 2, maxLength: 4000,
              onChange: event => setQuestion(event.target.value),
              onKeyDown: event => {
                event.stopPropagation()
                if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
                send(event)
              },
            }),
            h('div', { className: 'btw-bar' },
              unavailable.length > 0 && h('button', {
                type: 'button', 'data-btw-refresh': '', title: '刷新订阅列表', 'aria-label': '刷新订阅列表',
                disabled: loading || Boolean(pending), onClick: load,
              }, h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', 'aria-hidden': true },
                h('path', { d: 'M17 8a7 7 0 1 0 0 4M17 3v5h-5', stroke: 'currentColor',
                  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' }))),
h('input',{type:'file',multiple:true,hidden:true,accept:'image/png,image/jpeg,image/webp,image/gif',ref:filePicker,
                onChange:e=>{addFiles([...e.target.files]);e.target.value=''}}),
              h('button',{type:'button',className:'btw-pick','data-btw-image':'',title:'上传图片','aria-label':'上传图片',
                disabled:!!pending||reading||images.length>=4,onClick:()=>filePicker.current?.click()},
                h('svg',{width:18,height:18,viewBox:'0 0 20 20','aria-hidden':true},h('path',{d:'M10 3v14M3 10h14',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round'}))),
              h(Picker,{id:'provider',label:'订阅 / API',value:chosen?.adapterId,disabled:locked,
                options:[...new Set(choices.map(i=>i.adapterId))].map(id=>({id,label:targetName(id)}))
                  .concat(unavailable.map(i=>({id:i.adapterId,label:targetName(i.adapterId)+(i.signInRequired?' · 需登录':' · 不可用'),disabled:true}))),
                onPick:id=>{if(chosen?.adapterId!==id)choose(choices.find(i=>i.adapterId===id))}}),
              h(Picker,{id:'target',label:'模型',value:target,disabled:locked,
                options:choices.filter(i=>!chosen||i.adapterId===chosen.adapterId).map(i=>({id:i.value,label:i.label})),
                onPick:id=>choose(choices.find(i=>i.value===id))}),
              chosen?.efforts.length>0&&h(Picker,{id:'effort',label:'思考强度',value:effort,disabled:locked,
                options:[{id:'',label:'默认'}].concat(chosen.efforts.map(id=>({id,label:({minimal:'极低',low:'低',medium:'中',high:'高',xhigh:'超高',max:'最高'})[id]||id}))),onPick:id=>persist(chosen,id,permission)}),
              h(Picker,{id:'permission',label:'侧聊权限',value:permission,disabled:locked,
                options:[{id:'question',label:'仅本次提问'},{id:'conversation',label:'同步对话'}].concat(chosen?.projectRead?[{id:'project-read',label:'项目只读'}]:[],chosen?.fullAccess?[{id:'full-access',label:'完全访问'}]:[]),
                onPick:id=>persist(chosen,effort,id)}),

              h('button', {
                'data-btw-send': '', type: pending ? 'button' : 'submit', title, 'aria-label': title,
                disabled: !pending && (needsBinding || !ready || locked || Boolean(desk.dirty&&bound.current) || !chosen || (!question.trim() && !images.length) || tooLong),
                onClick: pending ? event => { if (event.detail < 2) desk.operation?.abort() } : undefined,
              }, h('svg', { width: 18, height: 18, viewBox: '0 0 20 20', 'aria-hidden': true },
                pending ? h('rect', { x: 5, y: 5, width: 10, height: 10, rx: 2, fill: 'currentColor' })
                  : h('path', { d: 'M10 17V3M4 9l6-6 6 6', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
                    strokeLinecap: 'round', strokeLinejoin: 'round' }),
              )),
            ),
          ),
        ),
      )
    }

    function SideSnapshotPane({ sessionId }) {
      return h(BtwPane, { key: sessionId, sessionId })
    }

    function mountPreview(event) {
      const preview = event.detail
      if (!preview?.projectId || !preview.key || typeof preview.mount !== 'function'
        || typeof preview.importSession !== 'function' || typeof preview.close !== 'function'
        || typeof preview.accept !== 'function') return
      const key = 'preview:' + preview.key
      openBtw(key, preview.question, () => preview.mount(h(BtwPane, { key, preview, sessionId: preview.sessionId })))
      preview.accept()
    }

function shellFor(ctx,id){
      const scope=ctx.get('sessions')?.scope(id)
      const shell=scope?.get('conversation')?.input?.for(scope)
      if(!shell)throw Error('请先打开对应会话。')
      return {scope,shell,state:shell.state.getSnapshot()}
    }
    // Move a claim to the beginning through the native editor, preserving attachment
    // and reference nodes. Never submit or replace a draft after its revision changes.
    async function applyInline(ctx,session,span,name){
      const id=session.sessionId
      try{
        const ui=ctx.get('commandUi')
        const claim=await ui.matchClaim(session,'/'+name,AbortSignal.timeout(8000))
        const {scope,shell,state}=shellFor(ctx,id)
        if(!claim||state.phase!=='plain'||state.draftRev!==span.draftRev)return
        const ok=scope.bail(scope,'slash/input-consume-token',{guard:{kind:'span',span}})
        if(!ok)return
        const next=shell.state.getSnapshot()
        const begin={start:0,end:0,draftRev:next.draftRev}
        if(!scope.bail(scope,'slash/input-begin-command',{claim,span:begin})){
          scope.bail(scope,'slash/input-insert-text',{span:{...span,end:span.start,draftRev:next.draftRev},text:'/'+name})
          shell.notify('error','当前编辑位置无法添加模式，请重试。')
        }
        shell.actions.persistDraft()
      }catch{try{shellFor(ctx,id).shell.notify('error','未能从主机读取该命令。')}catch{}}
    }
    function inlineModes(ctx){
      return {name:'dsh-inline-modes',trigger:'/',order:-30,showGroupTitle:false,
        async candidates(session,req){
          if(req.position!=='inline')return []
          const rows=await ctx.get('commandUi').candidates(session,{...req,position:'leading'})
          return rows.filter(row=>row.hint!==undefined)
        },
        onPick({candidate,session,span}){void applyInline(ctx,session,span,candidate.name);return 'handled'}}
    }
    function adjacentToken(draft,end){
      const hit=/\/([a-z-]*)$/iu.exec(draft.slice(0,end))
      // Match the Host's UTF-16 charAt boundary. Its own menu owns punctuation.
      if(!hit||!/[\p{L}\p{N}_]/u.test(draft.charAt(hit.index-1)))return null
      const prefix=draft.slice(0,hit.index)
      if(/(?:^|\s)\S*(?:\/|:\\|:\/\/)\S*$/u.test(prefix))return null
      const query=hit[1].toLowerCase()
      return {start:end-query.length-1,end,query}
    }
    // Native input triggers require a boundary before '/'. Offer a non-destructive
    // completion for adjacent CJK/word text, without inserting a space in paths.
    function AdjacentModes({ctx,sessionId}){
      const [menu,set]=useState(null),[at,select]=useState(0)
      useEffect(()=>{
        let token=0,disposed=false
        let composing=false
        const start=()=>{composing=true;token++;set(null)}
        const ended=e=>{composing=false;update(e)}
        const update=e=>{
          if(composing)return
          const target=e?.target||document.activeElement
          if(e?.isComposing||!target?.closest?.('[contenteditable=true]')||
            target.closest('[data-conversation-session]')?.dataset.conversationSession!==sessionId)return
          const seq=++token
          requestAnimationFrame(async()=>{
            if(disposed||seq!==token)return
            set(null)
            try{
              const {shell,state}=shellFor(ctx,sessionId)
              const caret=shell.actions.captureInsertion()
              if(state.phase!=='plain'||caret.start!==caret.end)return
              const hit=adjacentToken(state.detectText??state.draft,caret.end)
              if(!hit)return
              const rows=await inlineModes(ctx).candidates({sessionId},{position:'inline',query:hit.query,signal:AbortSignal.timeout(6000)})
              if(disposed||token!==seq||!rows.length||shell.state.getSnapshot().draftRev!==state.draftRev)return
              set({rows,span:{start:hit.start,end:hit.end,draftRev:state.draftRev}});select(0)
            }catch{}
          })
        }
        const clear=()=>{token++;set(null)}
        let unsubscribe
        try{unsubscribe=shellFor(ctx,sessionId).shell.state.subscribe(()=>update())}catch{}
        document.addEventListener('beforeinput',update,true)
        document.addEventListener('compositionstart',start,true);document.addEventListener('compositionend',ended,true)
        document.addEventListener('pointerdown',clear)
        return ()=>{disposed=true;unsubscribe?.();document.removeEventListener('beforeinput',update,true);document.removeEventListener('compositionstart',start,true);document.removeEventListener('compositionend',ended,true);document.removeEventListener('pointerdown',clear)}
      },[sessionId])
      function pick(row){if(menu){void applyInline(ctx,{sessionId},menu.span,row.name);set(null)}}
      useEffect(()=>{
        if(!menu)return
        const key=e=>{
          if(e.isComposing||e.keyCode===229||e.target.closest?.('[data-conversation-session]')?.dataset.conversationSession!==sessionId)return
          if(!['ArrowUp','ArrowDown','Escape','Tab','Enter'].includes(e.key)){
            if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key))set(null)
            return
          }
          e.preventDefault();e.stopImmediatePropagation()
          if(e.key==='Escape')set(null)
          else if(['Enter','Tab'].includes(e.key))pick(menu.rows[at])
          else select((at+menu.rows.length+(e.key==='ArrowUp'?-1:1))%menu.rows.length)
        }
        window.addEventListener('keydown',key,true)
        return ()=>window.removeEventListener('keydown',key,true)
      },[menu,at])
      return menu&&h('div',{className:'hub-modes',role:'listbox','aria-label':'添加模式'},menu.rows.map((row,i)=>
        h('button',{type:'button',key:row.name,role:'option','aria-selected':at===i,onPointerDown:e=>{e.preventDefault();e.stopPropagation();pick(row)}},
          '/'+row.name,h('span',null,row.label||row.description))))
    }
    const reviewing=new Set(),waitingPlans=new Map(),planDrafts=new Map()
    const planCards=new Map()
    function invalidateEarlierPlans(id,number) {
      for(const invalidate of planCards.get(id)??[])invalidate(number)
    }
    function getPlan(sessionId,refresh=false){
      const key=JSON.stringify([sessionId,refresh])
      if(!waitingPlans.has(key)){
        const job=request('plan-review',{sessionId,refresh},AbortSignal.timeout(8000))
          .finally(()=>waitingPlans.delete(key))
        waitingPlans.set(key,job)
      }
      return waitingPlans.get(key)
    }
    // Reads may race the initial persistence batch. Only the read is retried:
    // exiting Plan, claiming and submitting each remain single actions.
    async function waitForPlanExit(sessionId,submissionId){
      for(const ms of [0,100,250,600]){
        if(ms)await new Promise(resolve=>setTimeout(resolve,ms))
        const result=await request('plan-review',{op:'check',sessionId,submissionId,afterExit:true},AbortSignal.timeout(5000))
        if(result.committed===true && result.active===false)return
      }
      throw Error('退出 Plan 的记录尚未确认，未发送执行请求。')
    }
    const revisions=new Map()
    const planAddress=(id,plan)=>'dsh-resource://plan-review/'+encodeURIComponent(id)+'/'+plan.hash
    const planHeading=plan=>plan.markdown.split('\n')[0].replace(/^#+\s*/,'').slice(0,72)||'实施计划'
    function showPlan(right,id,plan,replaceTab){
      const title='第 '+plan.turn+' 轮 · '+planHeading(plan).replace(/\*\*|`/g,'')
      right.openResource(planAddress(id,plan),{replaceTab,params:{planReview:{markdown:plan.markdown,title}}})
    }
    function visiblePlan(right,id,address){
      if(right?.mounted?.getSnapshot()!==id||!right.isExpanded?.())return
      const tab=right.active?.()
      // active() returns a dock TabRecord. Only the pane renderer receives navigation.
      if(tab?.kind==='plan'&&tab.contentId===address)return tab.id
    }
    function rememberRevision(right,id,plan){
      revisions.delete(id)
      const address=planAddress(id,plan),tab=visiblePlan(right,id,address)
      if(tab===undefined)return
      revisions.set(id,{tab,address,turn:plan.turn})
      if(revisions.size>32)revisions.delete(revisions.keys().next().value)
    }
    function followRevision(right,id,plan){
      const old=revisions.get(id)
      if(!old||plan.turn<=old.turn)return
      revisions.delete(id)
      if(plan.actionable&&plan.turn===old.turn+1&&visiblePlan(right,id,old.address)===old.tab)
        showPlan(right,id,plan,old.tab)
    }
    function PlanReview({ctx,turn,sessionId}){
      const [plan,setPlan]=useState(null),[error,fail]=useState(''),[edit,revise]=useState(false)
      const [receipt,see]=useState(null)
      const draftKey=JSON.stringify([sessionId,turn.turn])
      const [feedback,write]=useState(planDrafts.get(draftKey)||''),[busy,lock]=useState(false)
      function change(value){
        if(value)planDrafts.set(draftKey,value)
        else planDrafts.delete(draftKey)
        write(value)
      }
      const number=turn.turn,closed=turn.status==='closed'&&turn.end?.data.reason.kind==='completed'
      useEffect(()=>{
        invalidateEarlierPlans(sessionId,number)
        if(!closed)return
        let cancelled=false,newer=false
        const invalidate=n=>{
          if (n<=number)return
          newer=true
          setPlan(previous=>previous&&{...previous,actionable:false,verified:false,historical:true,claim:undefined})
        }
        if (!planCards.has(sessionId))planCards.set(sessionId,new Set())
        const cards=planCards.get(sessionId)
        cards.add(invalidate)
        const delays=[220,240,500,1200]
        let timer
        async function load(index){
          if(cancelled)return
          let row
          try{row=await getPlan(sessionId,index>0)}catch{}
          if(cancelled)return
          if(!row||row.pending){
            if(index+1<delays.length)timer=setTimeout(()=>load(index+1),delays[index+1])
            return
          }
          const plan=row.plan
          if(!plan)return
          if(plan.turn===number){
            setPlan(newer?{...plan,actionable:false,verified:false,historical:true,claim:undefined}:plan)
            if(!newer)followRevision(ctx.sidebarRight,sessionId,plan)
          }else if(plan.versions?.includes(number)){
            setPlan({turn:number,historical:true})
          }
        }
        timer=setTimeout(()=>load(0),delays[0])
        return ()=>{
          cancelled=true
          clearTimeout(timer)
          cards.delete(invalidate)
          if(!cards.size)planCards.delete(sessionId)
        }
      },[sessionId,number,closed])
      if(!plan||plan.turn!==number)return null
      if(plan.historical&&!plan.markdown)return h('section',{className:'hub-plan'},
        h('button',{type:'button',disabled:busy,onClick:async()=>{
          lock(true);fail('')
          try{
            const {plan:older}=await request('plan-review',{sessionId,version:number})
            if(!older?.historical || older.turn!==number || older.actionable || !older.markdown)throw Error()
            setPlan(older)
            showPlan(ctx.sidebarRight,sessionId,older)
          }catch{fail('无法核对这一版计划的原文。')}
          finally{lock(false)}
        }},'查看第 '+number+' 轮计划 · 历史版本'),
        error&&h('small',{role:'alert'},error))
      const title=planHeading(plan)
      const preview=()=>showPlan(ctx.sidebarRight,sessionId,plan)
      async function inspect(claim){
        const row=await request('hub-submit',{op:'inspect',sessionId,submissionId:claim.submissionId})
        if(row.state==='accepted'){
          see(row)
          fail('请求已接收。请查看任务进展。')
          return
        }
        if(!['empty','prepared','rejected'].includes(row.state)){
          see(null)
          fail('尚未取得接收回执。请核对原任务，暂不能重复提交。')
          return
        }
        await request('plan-review',{sessionId,op:'check',submissionId:claim.submissionId})
        see(row)
        fail('已确认尚未发送，可继续提交以下原文。')
      }
      async function lookup(){
        if(reviewing.has(sessionId))return
        reviewing.add(sessionId);lock(true);fail('');see(null)
        try{await inspect(plan.claim)}catch{fail('暂时无法核对这次提交。请先查看任务是否已有新进展。')}
        finally{reviewing.delete(sessionId);lock(false)}
      }
      async function submit(run,retry=false){
        if(reviewing.has(sessionId)||(!retry&&!run&&!feedback.trim()))return
        reviewing.add(sessionId);lock(true);fail('')
        let exited=false,claim=retry?plan.claim:null
        try{
          function editable(){
            const {shell,state}=shellFor(ctx,sessionId)
            const live=ctx.get('sessions').list.getSnapshot().byId[sessionId]
            if(!live||live.running||state.queue?.length||state.phase!=='plain'||state.draft||state.occurrences?.length||state.attachmentIds?.length)
              throw Error('请先处理当前任务、队列或草稿，原内容已保留。')
            return shell
          }
          const shell=editable()
          if(!retry) {
            const res=await request('plan-review',{op:'claim',sessionId,hash:plan.hash,
              submissionId:crypto.randomUUID(),mode:run?'execute':'revise',feedback:run?undefined:feedback})
            claim=res.claim
            setPlan({...plan,actionable:false,claim})
          } else if(!receipt||!['empty','prepared','rejected'].includes(receipt.state))return
          const {active}=await request('plan-review',{op:'check',sessionId,submissionId:claim.submissionId})
          if(editable()!==shell)throw Error('会话已变化。')
          if(run&&active){
            const result=await ctx.remote.commands.execute(sessionId,'/plan off',[])
            if(!result.ok||result.value?.result?.kind!=='success')throw Error('未能退出 Plan，请核对计划状态。')
            exited=true
          }
          if(run)await waitForPlanExit(sessionId,claim.submissionId)
          if(editable()!==shell)throw Error('会话已变化。')
          await submitWithId(shell,claim.text,sessionId,claim.submissionId,retry?receipt.revision:undefined)
          planDrafts.delete(draftKey)
          if(!run)rememberRevision(ctx.sidebarRight,sessionId,plan)
          setPlan({...plan,actionable:false,claim:undefined});revise(false);see(null)
        }catch(e){
          see(null)
          const latest=await request('plan-review',{sessionId,refresh:true}).catch(()=>null)
          if(latest?.plan?.hash===plan.hash)setPlan(latest.plan)
          else setPlan({...plan,actionable:false,claim:claim||undefined})
          fail((exited?'已退出 Plan。':'')+(claim?'请核对提交回执。':e.message||'计划可能已变化，请查看最新一轮。'))
        }
        finally{reviewing.delete(sessionId);lock(false)}
      }
      return h('section',{className:'hub-plan','data-hub-plan':plan.hash},
        h('header',null,h('strong',null,'实施计划'),h('small',{title:plan.path},plan.name),
          h('button',{type:'button',title:'在右侧预览 Markdown','aria-label':'在右侧预览计划',onClick:preview},'预览 ↗')),
        h('button',{type:'button',className:'hub-summary',onClick:preview},title),
        h('button',{type:'button',onClick:async()=>{
          try{await navigator.clipboard.writeText(plan.markdown);fail('计划已复制。')}
          catch{fail('无法写入剪贴板，请在预览中手动复制。')}
        }},'复制计划'),
        (plan.historical||plan.latest===false)?h('small',null,'历史版本，仅供查看和复制。'):
          !plan.verified?h('small',null,'没有可核验的原生计划凭据，仅供查看和复制。'):
          plan.revoked&&!plan.claim&&h('small',null,'本轮计划已失效。'),
        plan.claim&&h('div',{role:'status'},
          h('details',null,h('summary',null,plan.claim.mode==='execute'?'执行请求原文':'修改要求原文'),
            h('pre',{style:{whiteSpace:'pre-wrap'}},plan.claim.text)),
          receipt?.state==='accepted'
            ?h('small',null,plan.claim.mode==='execute'?'已提交实施，请查看后续任务进展。':'已提交修改，正在等待新版计划。')
            :h('button',{type:'button',disabled:busy,onClick:lookup},'核对提交回执'),
          receipt&&['empty','prepared','rejected'].includes(receipt.state)&&
            h('button',{type:'button',disabled:busy,onClick:()=>submit(plan.claim.mode==='execute',true)},'继续提交原文')),
        plan.actionable&&h('div',{className:'hub-choice'},
          h('button',{type:'button',disabled:busy,className:'hub-run',onClick:()=>submit(true)},'是，执行'),
          h('button',{type:'button',disabled:busy,onClick:()=>revise(!edit)},'否，输入要求')),
        edit&&plan.actionable&&h('form',{onSubmit:e=>{e.preventDefault();void submit(false)}},
          h('textarea',{autoFocus:true,placeholder:'希望怎样修改计划？',value:feedback,disabled:busy,onChange:e=>change(e.target.value),onKeyDown:e=>e.stopPropagation()}),
          h('button',{type:'submit',disabled:busy||!feedback.trim()},'修改计划')),
        error&&h('div',{role:'alert'},error))
    }
    function installPlan(ctx){
      ctx.inject(['sessions','remote','remote.commands','sidebarRight','inputTriggers','commandUi'],scope=>{
        const add=(name,id,component)=>scope.slots.inject(name,()=>scope.slots.register({
          name,id,inject:sessionId=>({ctx:scope,sessionId})},component))
        add('conversation.chat.turnTail','dsh-plan-ready',PlanReview)
        add('conversation.input.overlay','dsh-adjacent-mode',AdjacentModes)
        scope.effect(()=>scope.inputTriggers.registerSource(inlineModes(scope)),'DSH inline modes')
        scope.effect(()=>{
          const style=document.createElement('style')
          style.textContent=`
            .hub-source{color:color-mix(in srgb,currentColor 70%,transparent);font-size:${uiFont(13)};margin:5px 0}.hub-source summary{cursor:pointer}.hub-submission{font-size:${uiFont(14)};line-height:1.6;overflow-wrap:anywhere;color:inherit;background:Canvas;max-width:min(520px,85vw);margin:auto;padding:20px;border:1px solid #8884;border-radius:16px}
            .hub-submission footer{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:12px;margin-top:16px}
            .hub-submission button{font:inherit;padding:6px 10px;cursor:pointer;background:#8882;border-radius:10px}
            .hub-plan,.hub-modes{--hub-rule:color-mix(in srgb,currentColor 13%,transparent);font-size:${uiFont(13)};border:1px solid var(--hub-rule);border-radius:16px;padding:12px 14px;margin:9px 0;line-height:1.6}
            .hub-plan header,.hub-choice{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
            .hub-plan small{opacity:.62;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
            .hub-plan button,.hub-modes button{background:none;color:inherit;cursor:pointer;border:none;font:inherit;padding:6px 10px;border-radius:9px}
            .hub-plan button:hover,.hub-modes button:hover,.hub-modes [aria-selected=true]{background:var(--hub-rule)}
            .hub-plan .hub-summary{display:block;text-align:left;margin:6px 0 12px;overflow-wrap:anywhere}
            .hub-plan .hub-choice{border-top:1px solid var(--hub-rule);padding-top:10px}
            .hub-plan .hub-run{background:#2467dc;color:white}.hub-plan .hub-run:hover{background:#1955bf}
            .hub-plan textarea{background:transparent;color:inherit;font:inherit;width:100%;box-sizing:border-box;border-radius:10px;padding:9px;margin-top:10px;border:1px solid var(--hub-rule)}
            .hub-modes{position:absolute;bottom:100%;left:0;background:Canvas;color:CanvasText;max-height:45vh;overflow:auto;padding:5px;min-width:min(320px,95%);box-sizing:border-box;max-width:100%;box-shadow:0 7px 25px #0002;z-index:102;pointer-events:auto}
            .hub-modes button{display:flex;overflow-wrap:anywhere;width:100%;gap:15px;text-align:left}.hub-modes span{opacity:.63}
          `
          document.head.append(style)
          return ()=>{style.remove();waitingPlans.clear()}
        },'DSH plan styles')
      })
    }

    function apply(ctx) {
      installPlan(ctx)
      for(const [name,id,component] of [
        ['conversation.chat.turnTail','hub-history-status',ImportedTurn],
        ['conversation.chat.user-actions','hub-history-source',ImportedSource],
      ])ctx.slots.inject(name,()=>ctx.slots.register({name,id,order:40,inject:sessionId=>({sessionId})},component))
      ctx.slots.inject('conversation.input.left',()=>ctx.slots.register({
        name:'conversation.input.left',id:'dsh-task-status',label:'任务状态',order:20,
        inject:sessionId=>({sessionId}),
      },StatusSlot))
      ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
        name: 'sidebar.session.action', id: 'dsh-history-catalog',
        inject: () => ({
          openSession(sessionId) {
            const workspace = ctx.get('uiWorkspace')
            if (!workspace) return false
            workspace.openSession(sessionId)
            return true
          },
          async refreshSessions() { await ctx.get('sessions')?.refresh() },
        }),
      }, HistoryTrigger))
      ctx.inject(['sidebarRight', 'sidebarRightTabs'], (side) => {
        side.sidebarRightTabs.register({ id: sideKind, kind: sideKind, title: () => sideTitle })
        side.slots.inject('sidebar.right.pane.tab', () => side.slots.register({
          name: 'sidebar.right.pane.tab', key: sideKind, inject: (sessionId) => ({ sessionId }),
        }, SideSnapshotPane))
        side.inject(['inputTriggers'], scope => {
          scope.effect(() => scope.inputTriggers.registerSource(btwSource(scope)), 'history: /btw')
        })
        side.effect(() => {
          window.addEventListener(previewEvent, mountPreview)
          return () => {
            window.removeEventListener(previewEvent, mountPreview)
            pendingQuestions.clear()
            sideEditors.clear()
          }
        }, 'history: preview side chat')
      })
    }

    return { apply, inject: ['slots'], [Symbol.toStringTag]: 'Module' }
  },
})
