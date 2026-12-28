// The pinned Desktop loader supplies the same React instance as the sidebar.
window.__ModuleLoader__.load({
  id: '@local/dsh-usage-ledger',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useRef, useState } = require('react')
    const endpoint = '/api/dsh-usage-ledger'
    const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]'])
    const tokenFields = [
      ['input', '输入'], ['uncachedInput', '未缓存输入'], ['cachedInput', '缓存读取'], ['cacheWriteInput', '缓存写入'],
      ['output', '输出'], ['reasoningOutput', '推理'], ['total', '总量'],
    ]
    const views = [['daily', '每日汇总'], ['tasks', '任务用量']]
    const kindNames = {
      root: '主任务', main: '主任务', primary: '主任务', manual: '人工任务', child: '子任务',
      subagent: '子任务', side: '侧聊', 'side-snapshot': '快照侧聊', goal: 'Goal',
      schedule: '定时任务', restored: '恢复旧会话', resume: '恢复旧会话',
    }
    const stateNames = {
      complete: '已完成', completed: '已完成', active: '进行中', running: '进行中', paused: '已暂停',
      cancelled: '已取消', canceled: '已取消', interrupted: '已中断', aborted: '已中止',
      ended: '已结束', uncertain: '待核对', cleared: '已清除',
    }
    const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
    const beijingTime = new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai', hourCycle: 'h23',
    })
    const uiFont = px => `var(--hub-ui-${px}, calc(var(--dsh-content-font-size, 14px) / 14 * ${px}))`
    const css = `
      [data-usage-ledger] {
        font-size: ${uiFont(14)}; line-height: 1.5; overflow-wrap: anywhere;
        --ledger-line: color-mix(in srgb, currentColor 19%, transparent);
        --ledger-subtle: color-mix(in srgb, CanvasText 70%, Canvas);
        --ledger-surface: color-mix(in srgb, CanvasText 5%, Canvas);
        width: min(980px, calc(100vw - 32px)); max-height: min(810px, 90vh);
        margin: auto; padding: 0; box-sizing: border-box; overflow: auto;
        border: 1px solid var(--ledger-line); border-radius: 14px; color: CanvasText;
        color-scheme: light dark; background: Canvas;
        box-shadow: 0 20px 80px rgb(0 0 0 / 0.22);
      }
      [data-usage-ledger]::backdrop { background: rgb(0 0 0 / 0.38); }
      [data-usage-ledger] .ledger-header { position: sticky; z-index: 1; top: 0;
        background: Canvas; padding: 18px 22px 12px; border-bottom: 1px solid var(--ledger-line); }
      [data-usage-ledger] .ledger-header-row, [data-usage-ledger] .ledger-controls {
        display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      [data-usage-ledger] h2 { margin: 0; font-size: ${uiFont(21)}; font-weight: 650; line-height: 1.3; }
      [data-usage-ledger] h3 { margin: 0 0 8px; font-size: ${uiFont(15)}; font-weight: 650; }
      [data-usage-ledger] p { margin: 4px 0 12px; }
      [data-usage-ledger] .ledger-time, [data-usage-ledger] small { color: var(--ledger-subtle); }
      [data-usage-ledger] .ledger-controls { margin-top: 12px; }
      [data-usage-ledger] .ledger-nav { display: flex; flex-wrap: wrap; gap: 6px; }
      [data-usage-ledger] button { cursor: pointer; font: inherit; color: inherit;
        background: transparent; padding: 5px 10px; border: 1px solid transparent; border-radius: 6px; }
      [data-usage-ledger] button:hover, [data-usage-ledger] button[aria-pressed="true"] {
        background: var(--ledger-surface); border-color: var(--ledger-line); }
      [data-usage-ledger] button:disabled { cursor: default; opacity: 0.62; }
      [data-usage-ledger] button:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
      [data-usage-ledger] .ledger-body { padding: 18px 22px 24px; min-height: 240px; }
      [data-usage-ledger] .ledger-section + .ledger-section { margin-top: 22px; }
      [data-usage-ledger] .ledger-scroll { width: 100%; overflow-x: auto; }
      [data-usage-ledger] table { width: 100%; border-collapse: collapse; font-size: ${uiFont(13)}; }
      [data-usage-ledger] th, [data-usage-ledger] td { text-align: left; vertical-align: top;
        padding: 9px 8px; border-bottom: 1px solid var(--ledger-line); }
      [data-usage-ledger] thead th { font-weight: 620; white-space: nowrap; background: var(--ledger-surface); }
      [data-usage-ledger] [data-usage-metric] { white-space: nowrap; font-variant-numeric: tabular-nums; }
      [data-usage-ledger] [data-usage-metric] small { display: block; font-size: ${uiFont(11)}; }
      [data-usage-ledger] .ledger-task-cell { overflow-wrap: anywhere; }
      [data-usage-ledger] .ledger-task-cell small { display: block; margin-top: 3px; }
      [data-usage-ledger] .ledger-error { color: CanvasText; font-weight: 600; }
      @media (max-width: 600px) {
        [data-usage-ledger] .ledger-header, [data-usage-ledger] .ledger-body { padding-right: 12px; padding-left: 12px; }
      }
    `

    const rows = value => Array.isArray(value) ? value : []
    const vendorLabel = vendor => ({ openai: 'OpenAI', google: 'Google', deepseek: 'DeepSeek', anthropic: 'Anthropic' })[vendor] ?? vendor ?? '未知厂商'
    const billingLabel = billing => ({ subscription: '订阅', key: 'API Key', 'api-key': 'API Key', account: '账号' })[billing] ?? billing ?? '未知'
    const kindLabel = kind => kindNames[kind] ?? '任务'
    const stateLabel = state => stateNames[state] ?? state ?? '未知'
    const sourceLabel = origin => ({ dsh: 'DSH', 'native-app': '原生 App 直跑', 'native-cli': '原生 CLI 直跑', imported: '已导入历史' })[origin] ?? origin ?? '未知来源'

    async function request(action, signal) {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
      })
      if (!response.ok) throw new Error('Usage report unavailable')
      return response.json()
    }

    function timeText(value) {
      if (value === undefined || value === null || value === '') return '未知'
      const timestamp = typeof value === 'number' && value < 1e12 ? value * 1000 : value
      const date = new Date(timestamp)
      return Number.isFinite(date.getTime()) ? beijingTime.format(date) : '未知'
    }

    function countText(value) {
      return typeof value === 'number' && Number.isFinite(value) ? numberFormat.format(value) : '未知'
    }

    function tokenCells(bucket) {
      return tokenFields.map(([key]) => {
        const metric = bucket?.metrics?.[key]
        const known = typeof metric?.known === 'number' && Number.isFinite(metric.known)
        const partial = known && !metric.complete
        return h('td', { key, 'data-usage-metric': key, 'data-usage-known': known ? metric.known : undefined },
          countText(metric?.known), partial ? h('small', null, '已知小计') : null)
      })
    }

    function Table({ label, headers, children }) {
      return h('div', { className: 'ledger-scroll' }, h('table', { 'aria-label': label },
        h('thead', null, h('tr', null, headers.map((header, index) => h('th', { key: index, scope: 'col' }, header)))),
        h('tbody', null, children),
      ))
    }

    function groupTable(title, values, dimension) {
      const extra = dimension === 'date' ? '日期' : dimension === 'origin' ? '来源' : null
      return h('section', { className: 'ledger-section', key: title },
        h('h3', null, title),
        values.length === 0 ? h('p', null, '当前范围内未取得用量记录。') : h(Table, {
          label: title,
          headers: [...(extra ? [extra] : []), '厂商', '计费路线', ...tokenFields.map(([, label]) => label)],
        }, values.map((row) => h('tr', {
          key: JSON.stringify([row.date, row.vendor, row.billing, row.origin]),
          'data-usage-date': row.date, 'data-usage-vendor': row.vendor, 'data-usage-billing': row.billing, 'data-usage-origin': row.origin,
        }, extra ? h('th', { scope: 'row', style: { whiteSpace: 'nowrap' } }, dimension === 'date' ? row.date : sourceLabel(row.origin)) : null,
        h(extra ? 'td' : 'th', extra ? null : { scope: 'row' }, vendorLabel(row.vendor)),
        h('td', null, billingLabel(row.billing)), ...tokenCells(row)))),
      )
    }

    function DailyView({ report }) {
      const total = report.totals?.metrics?.total
      const byOrigin = rows(report.origins)
      return h(Fragment, null,
        h('p', { 'data-usage-deduplicated-total': total?.known }, h('strong', null, `去重总量 ${countText(total?.known)}`),
          total?.known != null && !total.complete ? h('small', null, ' · 已知小计') : null),
        h('p', { className: 'ledger-time' }, '按发生时间归入北京时间自然日。缓存与推理单列，合计沿用来源口径。'),
        groupTable('每日用量', rows(report.daily), 'date'),
        groupTable('厂商汇总', rows(report.vendors)),
        byOrigin.some(row => row.origin === 'native-app') ? groupTable('按来源用量', byOrigin, 'origin') : null,
        h(CoverageView, { report }),
      )
    }

    function taskLabel(task) {
      if (task.title || task.label) return task.title ?? task.label
      return [kindLabel(task.kind), task.vendor && vendorLabel(task.vendor)].filter(Boolean).join(' · ')
    }

    function mainTask(tasks) {
      return tasks.find(task => ['main', 'primary', 'root'].includes(task.kind) && !task.parentId) ?? tasks[0]
    }

    function latestContext(units, taskId) {
      return units.reduce((latest, unit) => {
        if (unit.taskId !== taskId || !unit.context || (unit.context.tokens == null && unit.context.window == null)) return latest
        return latest === null || unit.occurredAt > latest.occurredAt ? unit : latest
      }, null)
    }

    function TaskView({ report }) {
      const tasks = rows(report.tasks)
      const [selected, select] = useState(null)
      const current = tasks.find(task => task.id === selected) ?? mainTask(tasks)
      if (!current) return h('p', null, '当前范围内未取得任务归属。')
      const tasksById = new Map(tasks.map(task => [task.id, task]))
      const context = latestContext(rows(report.units), current.id)
      return h(Fragment, null,
        h('section', { className: 'ledger-section' },
          h('h3', null, '任务'),
          h(Table, { label: '任务自身和含子任务的用量', headers: ['任务', '状态', '自身总量', '含子任务总量'] },
            tasks.map(task => {
              const parent = tasksById.get(task.parentId ?? task.relatedTaskId)
              const subtitle = [task.title || task.label ? kindLabel(task.kind) : null,
                parent ? `${task.parentId ? '上级' : '关联'} ${taskLabel(parent)}` : null].filter(Boolean).join(' · ')
              return h('tr', { key: task.id, 'data-usage-task': task.id, 'data-usage-task-kind': task.kind },
                h('th', { className: 'ledger-task-cell', scope: 'row' },
                  h('button', { type: 'button', onClick: () => select(task.id), 'aria-pressed': current.id === task.id }, taskLabel(task)),
                  subtitle ? h('small', null, subtitle) : null),
                h('td', null, stateLabel(task.state ?? task.status)),
                ...['own', 'inclusive'].map(scope => {
                  const total = task[scope]?.metrics?.total
                  return h('td', { key: scope, 'data-usage-scope': scope, 'data-usage-metric': 'total', 'data-usage-known': total?.known },
                    countText(total?.known), total?.known != null && !total.complete ? h('small', null, '已知小计') : null)
                }),
              )
            }),
          ),
        ),
        h('section', { className: 'ledger-section', 'data-usage-task-detail': current.id },
          h('h3', null, taskLabel(current)),
          h(Table, { label: '所选任务的 token 明细', headers: ['计量范围', ...tokenFields.map(([, label]) => label)] },
            [['own', '任务自身'], ['inclusive', '含子任务']].map(([scope, label]) => h('tr', {
              key: scope, 'data-usage-scope': scope,
            }, h('th', { scope: 'row' }, label), ...tokenCells(current[scope]))),
          ),
          current.segments?.length ? h(Table, { label: '各执行段的用量', headers: ['执行段', '模型', '计费', '总 token'] },
            current.segments.map(segment => h('tr', { key: segment.segmentId },
              h('th', { scope: 'row' }, `${kindLabel(segment.role)} · ${segment.epoch}`),
              h('td', null, segment.model), h('td', null, billingLabel(segment.billing)),
              h('td', null, countText(segment.metrics.total.known), !segment.metrics.total.complete ? '（待核对）' : '')))) : null,
          context ? h('p', { className: 'ledger-time', 'data-usage-context': '' },
            `最近上下文用量 ${countText(context.context.tokens)}，窗口 ${countText(context.context.window)} token · ${timeText(context.occurredAt)}`) : null,
        ),
      )
    }

    function percentText(value) {
      return typeof value === 'number' && Number.isFinite(value) ? `${countText(value)}%` : '未知'
    }

    function CoverageView({ report }) {
      const coverage = rows(report.coverage)
      if (!coverage.length) return null
      return h('section', { className: 'ledger-section' },
        h('h3', null, '数据覆盖'),
        h(Table, { label: '按来源的数据覆盖和同步时间', headers: ['厂商', '计费路线', '来源', '总量覆盖', '记录时间范围', '最近同步'] },
          coverage.map((row) => {
            const coverageLabel = row.units > 0 && row.covered === row.units ? '完整覆盖' :
              row.covered > 0 || row.partial > 0 ? '部分覆盖' : '未知'
            const first = timeText(row.firstOccurredAt)
            const last = timeText(row.lastOccurredAt)
            return h('tr', {
              key: JSON.stringify([row.vendor, row.billing, row.origin, row.source]),
              'data-usage-origin': row.origin, 'data-usage-vendor': row.vendor,
            }, h('th', { scope: 'row' }, vendorLabel(row.vendor)), h('td', null, billingLabel(row.billing)),
            h('td', null, row.label ?? sourceLabel(row.origin), row.source ? h('small', { style: { display: 'block' } }, row.source) : null),
            h('td', null, coverageLabel, row.units > 0 ? h('small', { style: { display: 'block' } },
              `完整 ${row.covered} · 部分 ${row.partial} · 缺失 ${row.missing}`) : null),
            h('td', null, first === last ? first : `${first} 至 ${last}`), h('td', null, timeText(row.lastSyncAt)))
          }),
        ),
      )
    }

    // The account view and its refresh are local reads. Only this explicit
    // desktop action requests aggregation from the other registered hosts.
    function FleetActions() {
      const [busy, working] = useState(false)
      const [note, notify] = useState('')
      const inflight = useRef(false)
      if (window.location.protocol !== 'dsh-app:' || window.location.hostname !== 'app'
        || !document.querySelector('.dt-tree')) return null
      async function launch(refresh) {
        if (inflight.current) return
        inflight.current = true
        working(true)
        notify(refresh ? '正在同步 Mac 与六个远端…' : '正在打开报表…')
        try {
          const reply = await fetch('/api/dsh-desktop-projects', {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'report', refresh }),
          })
          if (!reply.ok || (await reply.json()).ok !== true) throw Error()
          notify('已在默认浏览器中打开报表。')
        } catch {
          notify('汇总未完成，请检查上次采集时间。')
        } finally {
          inflight.current = false
          working(false)
        }
      }
      return h('div', { 'data-fleet-actions': '', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 } },
        h('button', { type: 'button', disabled: busy, onClick: () => launch(false), title: '打开已有汇总，不读取远端' }, '七环境用量'),
        h('button', { type: 'button', disabled: busy, onClick: () => launch(true), title: '主动读取 Mac 和六个远端的账本与额度' }, '同步账本和额度'),
        h('small', { role: 'status' }, note || '仅手动同步会查询远端额度。'),
      )
    }

    function LedgerDialog({ close }) {
      const dialog = useRef(null)
      const active = useRef(null)
      const [view, selectView] = useState('daily')
      const [report, setReport] = useState(null)
      const [busy, setBusy] = useState(true)
      const [failed, setFailed] = useState(false)

      async function refresh() {
        active.current?.abort()
        const controller = new AbortController()
        active.current = controller
        setBusy(true)
        setFailed(false)
        try {
          const next = await request('report', controller.signal)
          if (!controller.signal.aborted) setReport(next)
        } catch {
          if (!controller.signal.aborted) setFailed(true)
        } finally {
          if (active.current === controller && !controller.signal.aborted) {
            active.current = null
            setBusy(false)
          }
        }
      }

      useEffect(() => {
        if (!dialog.current.open) dialog.current.showModal()
        void refresh()
        return () => active.current?.abort()
      }, [])

      const Panel = { daily: DailyView, tasks: TaskView }[view]
      return h('dialog', { 'data-usage-ledger': '', ref: dialog, onClose: close, 'aria-labelledby': 'dsh-usage-ledger-title' },
        h('style', null, css),
        h('header', { className: 'ledger-header' },
          h('div', { className: 'ledger-header-row' },
            h('h2', { id: 'dsh-usage-ledger-title' }, '用量账本'),
            h('button', { type: 'button', onClick: () => dialog.current.close() }, '关闭'),
          ),
          h('div', { className: 'ledger-controls' },
            h('nav', { className: 'ledger-nav', 'aria-label': '用量账本视图' }, views.map(([id, label]) => h('button', {
              key: id, type: 'button', 'aria-pressed': view === id, 'data-usage-view': id,
              onClick: () => selectView(id),
            }, label))),
            h('button', { type: 'button', onClick: refresh, disabled: busy }, '刷新'),
          ),
          h(FleetActions),
        ),
        h('div', { className: 'ledger-body', 'aria-busy': busy, 'data-usage-active-view': view },
          busy ? h('p', { role: 'status' }, '正在读取账本…') : null,
          failed ? h('p', { role: 'alert', className: 'ledger-error' }, '用量账本暂不可用。') : null,
          report?.ordinary?.partial ? h('p', { role: 'status' }, '部分普通会话的用量暂时无法核实，合计可能偏低。') : null,
          report?.conflicts?.length > 0 ? h('p', { role: 'status' }, `有 ${report.conflicts.length} 项来源冲突待核对。`) : null,
          report ? h(Panel, { report }) : null,
        ),
      )
    }

    function LedgerTrigger({ children, wide }) {
      const [available, setAvailable] = useState(false)
      const [open, setOpen] = useState(false)
      useEffect(() => {
        const { protocol, hostname } = window.location
        const desktop = protocol === 'dsh-app:' && hostname === 'app'
        if (!desktop && !loopbackHosts.has(hostname)) return
        const controller = new AbortController()
        request('available', controller.signal).then((value) => {
          if (!controller.signal.aborted) setAvailable(value.available === true)
        }).catch(() => {})
        return () => controller.abort()
      }, [])
      if (!available) return children
      return h(Fragment, null, children,
        h('button', {
          type: 'button', title: '用量账本', 'aria-label': '用量账本', onClick: () => setOpen(true),
          style: { fontSize: uiFont(14), cursor: 'pointer', color: 'inherit', padding: '4px 8px', borderRadius: 5, border: '1px solid currentColor', background: 'none' },
        }, wide ? '用量' : '▥'),
        open ? h(LedgerDialog, { close: () => setOpen(false) }) : null,
      )
    }

    function apply(ctx) {
      ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
        name: 'sidebar.session.action', id: 'dsh-usage-ledger',
      }, LedgerTrigger))
    }

    return { apply, inject: ['slots'], [Symbol.toStringTag]: 'Module' }
  },
})
