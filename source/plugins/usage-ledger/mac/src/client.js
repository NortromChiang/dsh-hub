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
    const views = [['daily', 'Token 活动'], ['tasks', '任务用量']]
    const activityPeriods = [['daily', '每日'], ['weekly', '每周'], ['lifetime', '历史总量']]
    const activityVendors = [['all', '汇总'], ['agy', 'AGY'], ['deepseek', 'DeepSeek'], ['codex', 'Codex']]
    const activityRefreshInterval = 30_000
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
        width: min(1040px, calc(100vw - 32px)); max-height: min(810px, 90vh);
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
      [data-usage-ledger] .activity {
        --activity-zero: color-mix(in srgb, CanvasText 13%, Canvas);
        --activity-edge: color-mix(in srgb, CanvasText 32%, Canvas);
        --activity-1: light-dark(#bad4ee, #244666);
        --activity-2: light-dark(#78aed7, #2f628f);
        --activity-3: light-dark(#387eb5, #4889bd);
        --activity-4: light-dark(#155d99, #72addb);
        --activity-5: light-dark(#0b3c70, #a9d3ef);
        min-width: 0;
      }
      [data-usage-ledger] .activity-controls {
        display: flex; flex-wrap: wrap; align-items: center; gap: 9px 16px; justify-content: space-between;
        margin-bottom: 12px;
      }
      [data-usage-ledger] .activity-controls .ledger-nav { gap: 3px; }
      [data-usage-ledger] .activity-controls [aria-pressed="true"] { font-weight: 650; }
      [data-usage-ledger] .activity-timezone { display: block; margin: 0 0 8px; }
      [data-usage-ledger] .activity-chart {
        margin: 0; padding: 12px; border: 1px solid var(--ledger-line); border-radius: 11px;
        background: color-mix(in srgb, CanvasText 3%, Canvas);
      }
      [data-usage-ledger] .activity-scroll { overflow-x: auto; min-width: 0; padding: 4px 3px 0; }
      [data-usage-ledger] .activity-grid {
        --activity-cell: max(14px, 1em);
        display: grid; gap: 4px; width: max-content; min-width: max-content;
        grid-template-columns: repeat(var(--activity-columns), var(--activity-cell));
        grid-template-rows: repeat(7, var(--activity-cell)) 21px;
      }
      [data-usage-ledger] .activity-grid[data-period="weekly"] { grid-template-rows: 100px 21px; }
      [data-usage-ledger] .activity-grid button.activity-cell {
        box-sizing: border-box; width: 100%; height: 100%; min-width: 0; min-height: 0;
        display: grid; place-items: end stretch; padding: 0;
        border: 0; border-radius: 4px; background: none;
      }
      [data-usage-ledger] .activity-grid button.activity-cell:hover,
      [data-usage-ledger] .activity-grid button.activity-cell:focus-visible {
        z-index: 1; outline: 2px solid var(--activity-edge); outline-offset: 2px;
      }
      [data-usage-ledger] .activity-fill {
        width: 100%; height: var(--activity-height, 100%); box-sizing: border-box;
        border-radius: 4px; background: var(--activity-zero); pointer-events: none;
      }
      [data-usage-ledger] [data-activity-level="1"] { background: var(--activity-1); }
      [data-usage-ledger] [data-activity-level="2"] { background: var(--activity-2); }
      [data-usage-ledger] [data-activity-level="3"] { background: var(--activity-3); }
      [data-usage-ledger] [data-activity-level="4"] { background: var(--activity-4); }
      [data-usage-ledger] [data-activity-level="5"] { background: var(--activity-5); }
      [data-usage-ledger] .activity-fill[data-activity-missing] {
        border: 1px solid var(--activity-edge); background: none;
      }
      [data-usage-ledger] .activity-fill[data-activity-provisional] {
        background-image: repeating-linear-gradient(135deg, transparent 0 3px, var(--activity-edge) 3px 4px);
      }
      [data-usage-ledger] .activity-fill[data-activity-partial] { border: 1px dashed var(--activity-edge); }
      [data-usage-ledger] .activity-month {
        align-self: center; color: var(--ledger-subtle); font-size: ${uiFont(10)}; white-space: nowrap;
        pointer-events: none; line-height: 1.2;
      }
      [data-usage-ledger] .activity-details {
        margin: 9px 0 0; min-height: 2em; display: flex; flex-wrap: wrap;
        align-items: baseline; justify-content: space-between; gap: 8px; font-variant-numeric: tabular-nums;
      }
      [data-usage-ledger] .activity-legend { display: flex; flex-wrap: wrap; gap: 6px 12px; }
      [data-usage-ledger] .activity-legend span { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
      [data-usage-ledger] .activity-legend i { width: 10px; height: 10px; border-radius: 3px; }
      [data-usage-ledger] .activity-total {
        margin: 0; padding: 18px 20px; border: 1px solid var(--ledger-line);
        border-radius: 11px; background: var(--ledger-surface);
      }
      [data-usage-ledger] .activity-total strong { font-size: ${uiFont(21)}; overflow-wrap: anywhere; }
      @supports (font-size: calc(1px / 1px * 2px)) {
        [data-usage-ledger] .activity-total strong { font-size: calc(clamp(21px, 4vw, 34px) / 14px * ${uiFont(14)}); }
      }
      [data-usage-ledger] .activity-total p:last-child { margin-bottom: 0; }
      [data-usage-ledger] .activity-coverage { margin-top: 12px; font-size: ${uiFont(12)}; color: var(--ledger-subtle); }
      [data-usage-ledger] .activity-coverage summary { cursor: pointer; width: fit-content; }
      [data-usage-ledger] .activity-coverage ul { list-style: none; margin: 8px 0 0; padding: 0; }
      [data-usage-ledger] .activity-coverage li { margin: 4px 0; }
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

    function activityCount(value) {
      return typeof value === 'string' && /^\d+$/.test(value) ? numberFormat.format(BigInt(value)) : '未知'
    }

    function activityDescription(bucket) {
      if (bucket.tokens == null) return bucket.status === 'no-record' ? '无记录' : '无数据'
      const badges = [bucket.provisional && '暂计', bucket.partial && '部分覆盖', bucket.status === 'profile' && 'Profile']
      const exact = activityCount(bucket.tokens) + ' token'
      if (!bucket.date || !/^\d+$/.test(bucket.tokens)) return [exact, ...badges.filter(Boolean)].join(' · ')
      const tenths = (BigInt(bucket.tokens) + 5_000_000n) / 10_000_000n
      return [String(tenths / 10n) + '.' + String(tenths % 10n) + ' 亿（' + exact + '）', ...badges.filter(Boolean)].join(' · ')
    }

    function activityDate(bucket) {
      return bucket.date ?? [bucket.startDate, bucket.endDate].filter(Boolean).join(' 至 ')
    }

    function ActivityLegend() {
      const chip = (label, props) => h('span', { key: label }, h('i', { className: 'activity-fill', 'aria-hidden': true, ...props }), label)
      return h('small', { className: 'activity-legend' },
        chip('0', {}), chip('无数据', { 'data-activity-missing': '' }),
        chip('暂计', { 'data-activity-provisional': '' }), chip('部分覆盖', { 'data-activity-partial': '' }),
        h('span', { 'aria-label': '用量由少至多' }, '少', [1, 2, 3, 4, 5].map(level =>
          h('i', { key: level, className: 'activity-fill', 'aria-hidden': true, 'data-activity-level': level })), '多'))
    }

    function ActivityChart({ buckets, weekly }) {
      const scroll = useRef(null)
      const [focused, setFocus] = useState(null)
      const [hovered, setHover] = useState(null)
      useEffect(() => {
        if (scroll.current) scroll.current.scrollLeft = scroll.current.scrollWidth
      }, [buckets.length])

      if (!buckets.length) return h('p', null, '当前范围内未取得用量。')
      const lastIndex = buckets.length - 1
      const focusIndex = Math.min(focused ?? lastIndex, lastIndex)
      const shown = buckets[hovered ?? focusIndex] ?? buckets[focusIndex]
      const first = buckets[0].date ?? buckets[0].startDate
      const offset = weekly ? 0 : (new Date(first + 'T00:00:00Z').getUTCDay() + 6) % 7
      const columns = weekly ? buckets.length : Math.ceil((offset + buckets.length) / 7)
      const max = buckets.reduce((largest, bucket) => Math.max(largest, Number(bucket.tokens) || 0), 0)
      const months = []
      let lastMonth, lastColumn

      function navigate(event, index) {
        const step = weekly ? 1 : 7
        const targets = { Home: 0, End: lastIndex, ArrowLeft: index - step, ArrowRight: index + step,
          ...(!weekly ? { ArrowUp: index - 1, ArrowDown: index + 1 } : {}) }
        if (!Object.hasOwn(targets, event.key)) return
        event.preventDefault()
        const target = Math.max(0, Math.min(lastIndex, targets[event.key]))
        const grid = event.currentTarget.closest('.activity-grid')
        grid?.querySelector('[data-activity-index="' + target + '"]')?.focus()
      }

      const cells = buckets.map((bucket, index) => {
        const date = bucket.date ?? bucket.startDate
        const month = date.slice(0, 7)
        const col = (weekly ? index : Math.floor((offset + index) / 7)) + 1
        const row = weekly ? 1 : ((offset + index) % 7) + 1
        if (month !== lastMonth) {
          const [year, digit] = month.split('-')
          const label = (!lastMonth || lastMonth.slice(0, 4) !== year ? year + '年' : '') + Number(digit) + '月'
          if (col !== lastColumn) {
            months.push({ month, col, label })
            lastColumn = col
            lastMonth = month
          }
        }

        const numeric = Number(bucket.tokens)
        const ratio = max > 0 ? numeric / max : 0
        const height = weekly ? Math.max(numeric > 0 ? 5 : 4, ratio * 100) + '%' : undefined
        const level = numeric > 0 ? Math.min(5, Math.ceil(5 * Math.sqrt(ratio))) : undefined
        const label = activityDate(bucket) + ' · ' + activityDescription(bucket)
        return h('button', {
          key: date, type: 'button', className: 'activity-cell', 'aria-label': label,
          title: label, tabIndex: index === focusIndex ? 0 : -1,
          'data-activity-index': index, 'data-activity-date': date, 'data-activity-status': bucket.status,
          style: { gridColumn: col, gridRow: row },
          onMouseEnter: () => setHover(index), onMouseLeave: () => setHover(null),
          onFocus: () => { setHover(null); setFocus(index) },
          onClick: () => setFocus(index), onKeyDown: event => navigate(event, index),
        }, h('i', {
          className: 'activity-fill', 'aria-hidden': true, 'data-activity-level': level,
          'data-activity-missing': bucket.tokens == null ? '' : undefined,
          'data-activity-provisional': bucket.provisional ? '' : undefined,
          'data-activity-partial': bucket.partial ? '' : undefined,
          style: weekly ? { '--activity-height': height } : undefined,
        }))
      })
      const monthLabels = months
        .filter((item, index) => index !== 0 || !months[1] || months[1].col - item.col >= 4)
        .map(({ month, col, label }) => h('span', { key: month, className: 'activity-month', 'aria-hidden': true,
          style: { gridColumn: col, gridRow: weekly ? 2 : 8 } }, label))

      return h('figure', { className: 'activity-chart' },
        h('div', { className: 'activity-scroll', ref: scroll },
          h('div', { className: 'activity-grid', role: 'group', 'aria-label': weekly ? '每周活动' : '每日活动',
            'data-period': weekly ? 'weekly' : 'daily', style: { '--activity-columns': columns } }, cells, monthLabels)),
        h('figcaption', { className: 'activity-details' },
          h('small', { 'data-activity-detail': '' }, activityDate(shown) + ' · ' + activityDescription(shown)),
          h(ActivityLegend)))
    }

    function ActivityLifetime({ lifetime }) {
      return h('div', { className: 'activity-total' },
        h('p', null, '历史总量'),
        h('p', null, h('strong', { 'data-activity-lifetime': '' }, activityCount(lifetime?.tokens)),
          lifetime?.tokens != null ? ' token' : null,
          lifetime?.partial && lifetime.tokens != null ? h('small', null, ' · 部分覆盖') : null),
        lifetime?.provisionalTokens != null ?
          h('p', { className: 'ledger-time', 'data-activity-pending-total': '' },
            'Codex 待校正 ' + activityCount(lifetime.provisionalTokens) + ' token · 单独显示') : null)
    }

    function ActivityCoverage({ activity, vendor }) {
      if (!activity?.coverage) return null
      const { ledgerObservedAt, profileObservedAt, profileFirstDate, profileLastDate, profileStale, provisionalSources } = activity.coverage
      const profileRange = [profileFirstDate, profileLastDate].filter(Boolean).join(' 至 ')
      const scope = vendor === 'all' || vendor === 'codex'
      return h('details', { className: 'activity-coverage' },
        h('summary', null, '数据覆盖'),
        h('ul', null,
          vendor !== 'codex' ? h('li', null, '七环境账本 · 最近同步 ' + timeText(ledgerObservedAt)) : null,
          scope ? h('li', null, 'Codex Profile · ' + (profileRange || '日用量覆盖未知') + ' · 最近读取 ' + timeText(profileObservedAt) +
            (profileStale ? ' · 更新不完整' : '')) : null,
          scope ? rows(provisionalSources).map(source => h('li', { key: source.host },
            'Codex 暂计 · ' + source.host + ' · ' + (source.observedAt ? timeText(source.observedAt) : '暂无采集') +
              ({ stale: ' · 陈旧', partial: ' · 部分覆盖', unavailable: ' · 暂不可用', missing: ' · 暂不可用' }[source.status] ?? ''))) : null))
    }

    function ActivityView() {
      const [vendor, selectVendor] = useState('all')
      const [period, selectPeriod] = useState('daily')
      const [activity, setActivity] = useState(null)
      const [busy, setBusy] = useState(true)
      const [failed, setFailed] = useState(false)
      const refreshActivity = useRef(null)
      useEffect(() => {
        let active
        let closed = false
        async function refresh(withCache = false, manual = false) {
          if (closed || active) return
          const controller = new AbortController()
          active = controller
          setBusy(true)
          async function load(action) {
            const next = await request(action, controller.signal)
            if (next?.timezone !== 'UTC' || !next.series?.all) throw new Error('Activity not available')
            if (!closed) setActivity(next)
          }
          try {
            if (withCache) {
              try { await load('activity') } catch {}
            }
            if (!closed) await load(manual ? 'activity-sync' : 'activity-refresh')
            if (!closed) setFailed(false)
          } catch {
            if (!closed) setFailed(true)
          } finally {
            if (!closed) setBusy(false)
            active = null
          }
        }
        const visible = () => { if (document.visibilityState !== 'hidden') void refresh() }
        refreshActivity.current = () => refresh(false, true)
        void refresh(true)
        const interval = setInterval(visible, activityRefreshInterval)
        document.addEventListener('visibilitychange', visible)
        return () => {
          closed = true
          active?.abort()
          refreshActivity.current = null
          clearInterval(interval)
          document.removeEventListener('visibilitychange', visible)
        }
      }, [])

      const series = activity?.series?.[vendor]
      const weekly = period === 'weekly'
      const controls = (items, current, change, label) => h('div', { className: 'ledger-nav', role: 'group', 'aria-label': label },
        items.map(([id, text]) => h('button', { key: id, type: 'button', onClick: () => change(id), 'aria-pressed': id === current }, text)))
      return h('section', { className: 'activity', 'aria-label': 'Token 活动' },
        h('div', { className: 'activity-controls' },
          controls(activityVendors, vendor, selectVendor, '来源'),
          controls(activityPeriods, period, selectPeriod, '统计周期'),
          h('button', { type: 'button', onClick: () => refreshActivity.current?.(), disabled: busy }, '刷新活动')),
        h('small', { className: 'activity-timezone' },
          period !== 'lifetime' && activity?.startDate && activity?.asOf ? activity.startDate + ' 至 ' + activity.asOf + ' · ' : '',
          'UTC 日期 · 北京时间 08:00 换日'),
        busy && !activity ? h('p', { role: 'status' }, '正在读取用量活动…') : null,
        failed ? h('p', { role: 'status' }, activity ? '刷新未完成，正在显示上次读取的数据。' : '用量活动暂不可用。') : null,
        activity?.coverage?.ledgerStale && vendor !== 'codex' ?
          h('small', { role: 'status', className: 'activity-timezone' }, '七环境账本同步未完成，上次同步 ' + timeText(activity.coverage.ledgerObservedAt)) : null,
        activity?.coverage?.profileStale && (vendor === 'all' || vendor === 'codex') ?
          h('small', { className: 'activity-timezone' }, 'Codex Profile 本次更新不完整。') : null,
        activity ? period === 'lifetime' ? h(ActivityLifetime, { lifetime: series?.lifetime }) :
          h(ActivityChart, { key: period, buckets: rows(weekly ? series?.weeks : series?.days), weekly }) : null,
        h(ActivityCoverage, { activity, vendor }))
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
        h(CoverageView, { report }),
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

    // This is the explicit desktop action for the full report and fleet quotas.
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
        return () => active.current?.abort()
      }, [])
      useEffect(() => {
        if (view !== 'daily' && !report && !active.current) void refresh()
      }, [view])

      const activity = view === 'daily'
      const Panel = { tasks: TaskView }[view]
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
            activity ? null : h('button', { type: 'button', onClick: refresh, disabled: busy }, '刷新'),
          ),
          h(FleetActions),
        ),
        h('div', { className: 'ledger-body', 'aria-busy': !activity && busy, 'data-usage-active-view': view },
          !activity && busy ? h('p', { role: 'status' }, '正在读取账本…') : null,
          !activity && failed ? h('p', { role: 'alert', className: 'ledger-error' }, '用量账本暂不可用。') : null,
          !activity && report?.ordinary?.partial ? h('p', { role: 'status' }, '部分普通会话的用量暂时无法核实，合计可能偏低。') : null,
          !activity && report?.conflicts?.length > 0 ? h('p', { role: 'status' }, `有 ${report.conflicts.length} 项来源冲突待核对。`) : null,
          activity ? h(ActivityView) : report ? h(Panel, { report }) : null,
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
