// DSH rc.4 browser client. The same pane can be mounted against an isolated Host.
// Never post to a model from this UI. Session membership and permissions belong to the Host.
;(() => {
  'use strict'
  const uiFont = px => `var(--hub-ui-${px}, calc(var(--dsh-content-font-size, 14px) / 14 * ${px}))`
  const kind = 'dsh-workflows'
  const command = 'workflow'
  const defaults = {
    architect: ['总师', 'agy', 'Gemini Neon', 'xhigh'],
    dispatcher: ['调度员', 'deepseek', 'DeepSeek V4.1 Flash', 'max'],
    design: ['设计', 'agy', 'Gemini Neon', 'xhigh'],
    develop: ['开发', 'agy', 'Gemini Neon', 'xhigh'],
    review: ['评审', 'codex', 'GPT-6.2 Sol', 'ultra'],
    accept: ['验收', 'codex', 'GPT-6.3 Astra', 'ultra'],
  }
  const providers = { agy: 'AGY 订阅', codex: 'Codex 订阅', deepseek: 'DeepSeek', api: '独立 API' }
  const modes = { architect: '总师模式', dispatcher: '调度模式' }
  const repairPolicy = mode => (mode==='architect' ?
    '评审和阶段验收的退回意见由总师逐项裁决。开发只修复采纳项。' : '')+
    '每项任务、每个阶段各可返工一次。修复后直接推进，不再复审或复验。'
  const stopPolicy = mode => mode==='architect' ?
    '任务在评审通过、总师裁定放行或修复后停。阶段在验收出结果时停。验收退回后，点击“继续”才交给总师裁决。' :
    '任务在评审通过或修复后停，阶段在验收出结果时停。验收退回后，点击“继续”才开始修复。'
  // Existing runs keep the policy recorded when they started.
  const architectOnce = run => run.mode==='architect' && run.reworkPolicy==='architect-once'
  const repairOnce = run => architectOnce(run) || (run.mode==='dispatcher' && run.reworkPolicy==='repair-once')
  const repairAction = role => role==='accept' ? '修复验收意见' : '修复评审意见'
  const adjudicationTitle = item => '总师 · '+(item.role==='accept'?'阶段 '+item.stageId:item.taskId)+' · 裁决'+label(item.role)+'意见'
  function actionTitle(item,repairRole) {
    if (repairRole==='accept') return item.stageId+' · '+repairAction(repairRole)+'（'+item.taskId+' 开发）'
    return [item?.taskId||item?.stageId,repairRole ? repairAction(repairRole) : label(item?.role)].filter(Boolean).join(' · ')
  }
  function repairSummary(run) {
    if (!repairOnce(run)) return ''
    const allTasks = run.stages.flatMap(s=>s.tasks)
    const tasks = allTasks.filter(t=>t.status==='repaired').length
    const stages = run.stages.filter(s=>s.status==='repaired').length
    const released = architectOnce(run) && [...allTasks,...run.stages].filter(item=>item.status==='overruled').length
    return [tasks && tasks+' 项任务修复后未复审',stages && stages+' 个阶段修复后未复验',
      released && '总师裁定放行 '+released+' 项'].filter(Boolean).join(' · ')
  }
  const status = {
    running:'进行中', paused:'已暂停', blocked:'已阻塞', completed:'已完成', passed:'已通过',
    cancelled:'已结束', waiting:'待处理', stopping:'正在停止', pending:'未开始', queued:'排队中',
    design:'设计中', develop:'开发中', review:'评审中', accept:'验收中', retry:'待重试', failed:'失败',
    returned:'已退回', invalidated:'需重验', planned:'已设计', submitted:'已提交', rework:'返工中', accepted:'已验收', done:'已完成', skipped:'已跳过', active:'进行中', ready:'就绪',
    adjudicating:'待总师裁决', overruled:'总师裁定放行',
  }
  const label = id => (Object.hasOwn(defaults,id) ? defaults[id][0] : undefined) ?? ({assistant:'回复',user:'本人',system:'系统'}[id] || id || '')
  const phase = state => status[state] || state || '未开始'
  const passed = state => ['done','passed','completed','accepted'].includes(state)
  const closed = run => ['completed','cancelled'].includes(run.phase)
  // A combined window keeps its original design identity across both steps.
  // Only the active step describes what that window is doing now.
  function sessionView(run,session) {
    const shared = session.role==='design' && session.title?.endsWith('设计开发')
    const current = run.current
    const active = shared && run.phase==='running' && ['active','running'].includes(session.status) &&
      session.taskId && session.taskId===current?.taskId && session.stageId===current.stageId &&
      ['design','develop'].includes(current.role)
    const role = active ? current.role : session.role
    const base = shared ? '设计开发' : label(session.role)
    const name = active ? label(role) : base
    const title = active ? session.title+' · 当前'+name : session.title || base
    return {role,base,name,title}
  }
  const inProgress = new Set(['running','active','design','develop','review','accept','adjudicating','rework','queued','waiting','stopping','retry'])
  const unused = (mode, role) => Object.hasOwn(modes, role) && mode !== role
  const preset = (id,provider=defaults[id][1]) => {
    const source = defaults[id][1]===provider ? defaults[id] : Object.values(defaults).find(role=>role[1]===provider)
    return { provider, model:source?.[2]??'', effort:source?.[3]??'' }
  }
  // Keep the account reference with its original role and provider. Only
  // the current selection enters the draft sent to the Host.
  function selectProvider(roles,id,provider,choices,route) {
    const current = roles[id]
    if (current.provider!==provider) {
      choices?.set(id+':'+current.provider,{...current})
      roles[id] = {...(choices?.get(id+':'+provider) ?? preset(id,provider))}
    }
    if (route) Object.assign(roles[id],{model:route.model,effort:route.effort})
  }
  function normalize(draft = {}) {
    return {
      text: '', planPath: '', stages: [], budgetCents: 0, stopAfter: '', ...draft,
      mode: Object.hasOwn(modes, draft.mode) ? draft.mode : 'architect',
      roles: Object.fromEntries(Object.keys(defaults).map(key =>
        [key, { ...preset(key,draft.roles?.[key]?.provider), ...draft.roles?.[key] }])),
    }
  }
  const executions = ['isolated','live','native']
  const manages = (run,id) => run.ownerSessionId===id || (run.execution==='native' && run.originSessionId===id)
  const assigned = (run,id) => run.execution==='native' && (run.ownerSessionId===id || run.sessions?.some(s=>s.id===id))
  const belongs = (run,id) => manages(run,id) || assigned(run,id)
  function smokeRoles(draft) {
    const roles = {...draft.roles}
    for (const id of [draft.mode,'design','develop']) roles[id]={provider:'agy',model:'gemini-4-hydrogen',effort:'low'}
    for (const id of ['review','accept']) roles[id]={provider:'codex',model:'gpt-6.1-terra',effort:'low'}
    return roles
  }
  // The desktop loads a classic script. Keep this grammar aligned with both
  // entry points through the shared command cases in tests/ui.test.mjs.
  const roleError='请核对评审或验收的模型与思考档位，每个角色只能指定一组。例如，评审和验证都用 GPT-6.2 Sol ultra。'
  function roleRequests(text) {
    const out={}
    const assign=/((?:评审|验收|验证)(?:\s*[和与及、，,/]\s*(?:评审|验收|验证))?)\s*(?:模型\s*)?(?:都|均)?(?:改为|设为|改用|使用|采用|是|为|用|[:：=])\s*gpt/giu
    for(const hit of text.matchAll(assign)){
      const spec=/^[\s-]*(\d+(?:\.\d+)?)[\s-]+([a-z][a-z0-9]*)\s+([a-z][\w-]*)(?=$|[\s,，。；;、.!！）)])/iu.exec(text.slice(hit.index+hit[0].length))
      if(!spec)return null
      const model='GPT-'+spec[1]+' '+spec[2][0].toUpperCase()+spec[2].slice(1).toLowerCase()
      const effort=spec[3].toLowerCase()
      for(const name of hit[1].match(/评审|验收|验证/gu)){
        const id=name==='评审'?'review':'accept'
        if(out[id]&&(out[id].model!==model||out[id].effort!==effort))return null
        out[id]={provider:'codex',model,effort}
      }
    }
    return out
  }
  const differentRoute = (role,route) => route &&
    ['provider','model','effort'].some(key => role[key] !== route[key])
  function fromCommand(text, saved, choices) {
    const draft = normalize({ text, roles: saved?.roles, mode: saved?.mode })
    const selected = /总师模式|主控模式|调度模式|经理模式/u.exec(text)?.[0]
    if (selected) draft.mode = /总师|主控/u.test(selected) ? 'architect' : 'dispatcher'
    for (const [id,route] of Object.entries(roleRequests(text) ?? {}))
      selectProvider(draft.roles,id,route.provider,choices,route)
    return draft
  }
  function groups(value) {
    return value.trim().split(/[|\n]+/u).map(part => part.trim()).filter(Boolean).map((part, index) => {
      const segments = part.split(/[:：]/u)
      if (segments.length > 2) throw Error('阶段格式有误，请使用 A: A1 A2 | B: B1。')
      const tasks = segments.at(-1).trim().split(/[\s,，、]+/u).filter(Boolean)
      const parents = tasks.map(task => /^([A-Za-z]+\d+)[A-Za-z]$/u.exec(task)?.[1])
      if (segments.length === 1 && new Set(parents).size > 1)
        throw Error('任务的阶段编号不一致，请用 | 或阶段名称明确分组。')
      const id = segments.length === 2 ? segments[0].trim() : parents[0] ||
        /^[A-Za-z]+(?=[0-9])/u.exec(tasks[0])?.[0] || String.fromCharCode(65 + index)
      if (!id || !tasks.length) throw Error('每个阶段需要名称和任务编号。')
      return { id, tasks }
    })
  }
  const layout = stages => stages.map(s => s.id + ': ' + s.tasks.join(' ')).join(' | ')
  function adjacent(text, end) {
    const match = /\/([a-z]+)$/iu.exec(text.slice(0, end))
    if (!match || match[1].length<3 || !command.startsWith(match[1].toLowerCase())) return null
    // rc.4 owns punctuation and spaces. Do not complete paths, URLs or embedded slash chains.
    const prefix = text.slice(0, match.index)
    if (!/[\p{L}\p{N}_]$/u.test(prefix) || /(?:^|\s)\S*[\\/:]\S*$/u.test(prefix)) return null
    return { start: match.index, end }
  }
  async function post(action, params) {
    const response = await fetch('/api/dsh-workflows', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(['workflows/preview','workflows/start','workflows/activate'].includes(action)?120000:20000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...params, action }),
    })
    const data = await response.json().catch(() => null)
    if (data?.error) throw Object.assign(Error(String(data.error)),{rejected:true})
    if (!response.ok || !data) throw Error('工作流 Host 暂不可用。')
    return data
  }

  // The shadow tree keeps both the native composer and other plugins' styles untouched.
  const css = `
    :host { display:block; width:100%; height:100%; min-width:0; min-height:0 }
    * { box-sizing:border-box; min-width:0 }
    section {
      --brand:light-dark(#08695f,#6dd4bd); --muted:color-mix(in srgb,currentColor 66%,transparent);
      --line:color-mix(in srgb,currentColor 14%,transparent); --soft:color-mix(in srgb,currentColor 4%,transparent);
      --tint:color-mix(in srgb,var(--brand) 9%,transparent); --danger:light-dark(#a13d1d,#ffb494);
      display:flex; height:100%; flex-direction:column; color:inherit; font:${uiFont(13)}/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
      overflow-wrap:anywhere; user-select:text; -webkit-user-select:text; container-type:inline-size;
    }
    header,footer,.row,.spread,.tools,.stats,.pick { display:flex;align-items:center;gap:8px }
    .spread,header { justify-content:space-between }
    .tools,footer,.stats,.row,header,.spread { flex-wrap:wrap }
    header,footer { padding:12px 16px }
    header { border-bottom:1px solid var(--line); font-size:${uiFont(15)}; font-weight:620; }
    main { overflow:auto; min-height:0; flex:1; padding:15px 16px 24px; overscroll-behavior:contain }
    footer { border-top:1px solid var(--line); justify-content:flex-end }
    h2,h3,p,pre,ol { margin:0 }
    h2 { font-size:${uiFont(17)}; font-weight:620; line-height:1.45 }
    h3 { margin:18px 0 8px; font-size:${uiFont(13)}; font-weight:620 }
    h3:first-child { margin-top:0 }
    label { display:block; margin:9px 0 4px }
    small,.muted { color:var(--muted); font-size:${uiFont(12)}; font-weight:400 }
    button,input,textarea,select { color:inherit; font:inherit; background:transparent; border:1px solid var(--line); border-radius:8px }
    button { padding:5px 11px; cursor:pointer; font-size:${uiFont(13)}; line-height:1.55; overflow-wrap:anywhere }
    button:enabled:hover,summary:hover { background:var(--soft) }
    button:disabled,fieldset:disabled { opacity:.48; cursor:default }
    button:focus-visible,input:focus,textarea:focus,select:focus,summary:focus-visible { outline:2px solid var(--brand);outline-offset:1px }
    button.primary { background:#09695f; color:white; border-color:transparent; font-weight:550 }
    button.primary:enabled:hover { background:#07564c }
    button.plain { font-size:${uiFont(12)}; color:var(--brand); border-color:transparent; padding:4px 5px }
    button.danger { color:var(--danger) }
    button.link { text-align:left; width:100%; padding:10px; border-radius:0; border:none; border-bottom:1px solid var(--line) }
    select,textarea,input { display:block; width:100%; padding:7px 9px; margin-top:4px }
    select option { background:Canvas; color:CanvasText }
    textarea { resize:vertical; min-height:64px }
    .pick { background:var(--soft); padding:3px; border-radius:10px; gap:3px; margin:10px 0 6px }
    .pick button { flex:1; border:none; color:var(--muted); font-weight:550 }
    .pick [aria-pressed=true] { background:Canvas; color:var(--brand); box-shadow:0 1px 3px #0002 }
    .badge { font-size:${uiFont(12)}; font-weight:540; padding:2px 7px; background:var(--tint); color:var(--brand); border-radius:6px }
    .badge.off { background:var(--soft); color:var(--muted) }
    .bubble { padding:10px 12px; border-radius:10px; background:var(--soft); margin:9px 0; white-space:pre-wrap }
    .bubble.you { background:var(--tint) }
    .notice { background:var(--tint); color:var(--brand); padding:8px 12px; border-radius:8px; margin:0 0 12px; white-space:pre-wrap }
    .warn { color:var(--danger); background:color-mix(in srgb,var(--danger) 8%,transparent) }
    .bar { height:4px; border-radius:5px; background:var(--line); margin:8px 0 12px }
    .bar div { height:100%;border-radius:5px;background:var(--brand) }
    .card { border:1px solid var(--line);border-radius:11px;overflow:hidden;margin:9px 0 }
    details { border-bottom:1px solid var(--line) }
    details:last-child,button.link:last-child { border:none }
    summary { cursor:pointer; padding:9px 10px; list-style:none }
    summary::-webkit-details-marker { display:none }
    summary:before { content:'›'; float:left; margin-right:7px; color:var(--muted); font-size:${uiFont(16)}; line-height:1.25 }
    details[open]>summary:before { transform:rotate(90deg) }
    .inset { padding:0 12px 12px }
    .split { display:grid; grid-template-columns:1fr 1fr; gap:8px }
    .stage { padding:9px 11px; background:var(--soft); font-weight:600 }
    .task { border-top:1px solid var(--line); padding:9px 11px }
    .task.current { box-shadow:inset 3px 0 var(--brand); background:var(--tint) }
    .task button { padding:3px 5px; margin-top:5px; color:var(--brand); font-size:${uiFont(12)} }
    .grow { flex:1 }
    .stats { font-variant-numeric:tabular-nums; color:var(--muted); margin-top:10px }
    .stats b { color:var(--brand); font-size:${uiFont(15)} }
    .message { white-space:pre-wrap; margin-top:4px }
    .log { padding:8px 0; border-bottom:1px solid var(--line) }
    .readonly { color:var(--brand); font-weight:600 }
    @container (max-width:330px) { .split {grid-template-columns:1fr} header,main,footer {padding-inline:10px} }
  `
  function node(tag, cls, ...items) {
    const el = document.createElement(tag)
    if (cls) el.className = cls
    for (const item of items) if (item != null && item !== false) el.append(item)
    return el
  }
  const box = (className,...items) => node('div',className,...items)
  const small = text => node('small','',text)
  const bold = text => node('strong','',text)
  const pill = (text, off=false) => node('span',off?'badge off':'badge',text)
  const notice = (text, warn=false) => {
    const el = box(warn ? 'notice warn' : 'notice',text)
    el.setAttribute('role',warn?'alert':'status')
    return el
  }
  const button = (label, action, cls='') => {
    const el = node('button',cls,label)
    el.type = 'button'
    el.onclick = action
    return el
  }
  function field(title, key, options, value, set) {
    const el = typeof options === 'string' ? node(options,'') : node('select','')
    if (el.tagName === 'SELECT') {
      for (const [k,v] of Object.entries(options)) el.append(new Option(v,k))
    } else {
      el.autocomplete = 'off'
      el.spellcheck = false
    }
    el.name = key
    el.value = value ?? ''
    el.oninput = () => set(el.value)
    return node('label','',title,el)
  }
  function fold(title, body, key, open) {
    const el = node('details','',node('summary','',title),body)
    el.dataset.key = key
    el.open = open
    return el
  }
  function fullEvidence(item) {
    return item.fullSummary ? fold('查看完整结论和验证依据',box('inset message',item.fullSummary),'evidence-'+item.actionId,false) : null
  }
  function returnReason(reason,id) {
    if (!reason) return null
    if (reason.length<=1600) return box('message',reason)
    return box('message',reason.slice(0,480)+'…',fold('查看完整退回依据',box('inset message',reason),'return-'+id,false))
  }
  // Match by finding ID, since the lead can decide the items in a different order.
  function rulingRecord(record) {
    if (!record?.items?.length) return null
    const body = box('inset')
    const rulings = new Map(record.rulings?.map(r=>[r.id,r]))
    const adopted = record.rulings?.filter(r=>r.decision==='adopt').length
    const title = rulings.size ? '总师裁决 · 采纳 '+adopted+' 项 · 驳回 '+(rulings.size-adopted)+' 项' :
      label(record.role)+'退回意见 · '+record.items.length+' 项'
    if (rulings.size) body.append(box('message',record.text),box('message muted',record.reason))
    for (const item of record.items) {
      const ruling = rulings.get(item.id)
      const adopt = ruling?.decision==='adopt'
      body.append(box('log',
        box('spread',bold(item.id+(item.required?' · 硬性要求':'')),ruling && pill(adopt?'采纳':'驳回',!adopt)),
        box('message',item.text),box('message muted','退回依据　'+item.reason),
        ruling && box('message','总师理由　'+ruling.reason),
        adopt && box('message',bold('修复指令　'),ruling.instruction)))
    }
    return fold(title,body,'ruling-'+record.returnId,false)
  }

  function mount(container, opts) {
    const { workspaceId, sessionId, rpc = post } = opts
    const host = node('div','')
    container.replaceChildren(host)
    const root = host.attachShadow({ mode: 'open' })
    const header = node('header',''), main = node('main',''), footer = node('footer','')
    const surface = node('section','',header,main,footer)
    surface.onkeydown = e => e.stopPropagation()
    root.append(node('style','',css),surface)
    const cache = opts.cache || {}
    let draft = normalize(cache.draft), tasks = cache.tasks ?? layout(draft.stages)
    let page = 'draft', run = null, preview = null, selected = '', note = '', error = ''
    let disposed = false, busy = false, request = 0, runs = []
    let trial = false, verification = ''
    let input = '', target = null, confirm = false, touchedMode = false
    const touchedRoles = cache.touchedRoles ??= new Set()
    const providerChoices = cache.providerChoices ??= new Map()
    function checkScope() {
      if (!workspaceId || !sessionId || opts.valid?.() === false) throw Error('工作区已变化，请重新打开工作流。')
    }
    function call(action, params) {
      checkScope()
      return rpc('workflows/' + action, { ...params, workspaceId, sessionId })
    }
    function remember() {
      cache.draft = draft
      cache.tasks = tasks
    }
    function lock(value) {
      busy = value
      surface.inert = value
      surface.setAttribute('aria-busy', String(value))
    }
    // Ignore delayed reads superseded by a navigation or control action. Never auto-retry writes.
    async function act(job, commit, fallback='') {
      if (busy || disposed) return
      const token = ++request
      lock(true)
      note = error = ''
      try {
        const result = await job()
        if (disposed || token !== request) return
        checkScope()
        commit(result)
      } catch (e) {
        if (disposed || token !== request) return
        error = fallback + (e.message || '工作流请求未确认。')
      } finally {
        if (!disposed && token === request) { lock(false); render() }
      }
    }
    function go(dest, data) {
      request++
      lock(false)
      note = error = input = selected = ''
      confirm = false
      verification = ''
      target = preview = null
      page = dest
      if (data) useRun(data)
      render(true)
    }
    function useRun(value) {
      if (!value || value.workspaceId !== workspaceId || !value.id) throw Error('工作流与项目不匹配。')
      if (run?.id === value.id && value.version < run.version) return
      if (run?.version !== value.version) verification=''
      run = value
      opts.onRun?.(run)
    }
    function update(data, expected) {
      if (!data?.run || data.run.id !== expected) throw Error('返回的工作流不匹配，请刷新。')
      useRun(data.run)
    }
    function getRun(id) {
      return act(() => call('get', { runId:id }), data => {
        update(data,id)
        go('run')
      })
    }
    function list() {
      return act(() => call('list'), data => {
        runs = data.runs.filter(one => one.workspaceId === workspaceId)
        go('list')
      })
    }
    function open(text='', runId='') {
      if (runId) return getRun(runId)
      trial = false
      go('draft')
      function load(value) {
        if (text || !cache.baseRoles) cache.baseRoles = normalize(value).roles
        if (text) {
          providerChoices.clear()
          draft = fromCommand(text,value,providerChoices)
          touchedMode = false
          touchedRoles.clear()
          tasks = ''
        } else {
          draft = normalize(value)
          if (!cache.draft) {
            // A persisted role can already override the command before this pane opens.
            for (const [id,route] of Object.entries(roleRequests(draft.text) ?? {}))
              if (differentRoute(draft.roles[id],route)) touchedRoles.add(id)
          }
          tasks = cache.tasks ?? layout(draft.stages)
        }
        remember()
      }
      if (text) { draft = fromCommand(text,cache.draft); tasks = '' }
      return act(async()=>{
        // A newly created role may appear before this renderer has seen its run ID.
        // Discover that binding only when the user explicitly opens the pane.
        if (!text && opts.discover) {
          const {runs} = await call('list')
          const current = opts.current?.()
          const bound = runs.find(r=>r.workspaceId===workspaceId &&
            (current ? r.id===current : assigned(r,sessionId) && !(r.leadId && r.ownerSessionId===sessionId)))
          if (bound) return {bound}
        }
        return cache.draft ? {draft:cache.draft} : call('draft')
      }, data=>{
        if (data.bound) go('run',data.bound)
        else load(data.draft)
      })
    }
    function edit() {
      remember()
      note = error = ''
      main.querySelector('.result')?.remove()
    }
    function data() {
      if (!Number.isSafeInteger(draft.budgetCents) || draft.budgetCents < 0) throw Error('请填写非负整数预算，单位为分。')
      if (!roleRequests(draft.text)) throw Error(roleError)
      const roles=trial ? smokeRoles(draft) : draft.roles
      for (const [id,role] of Object.entries(roles))
        if (role.provider==='api' && (!role.model.trim() || !role.effort.trim()))
          throw Error(label(id)+'使用独立 API，请填写模型和思考档位。')
      return normalize({ ...draft, roles, stages:groups(tasks) })
    }
    function save() {
      if (trial) return
      return act(() => call('saveDraft',{draft:data()}), () => {
        remember()
        note = '已将草案与角色配置保存在当前工作区。'
      })
    }
    function preflight() {
      return act(() => call('preview',{draft:data()}), result => {
        if (!result?.draft || !Array.isArray(result.issues)) throw Error('预检未返回完整结果。')
        page='preview'
        preview = result
        render(true)
      })
    }
    function start() {
      if (!preview?.ready || !preview.previewId || !executions.includes(preview.execution)) return
      const { draft: approved, previewId } = preview
      return act(() => call('start',{draft:approved,previewId}), result => {
        if (result.run?.execution!==preview.execution) throw Error('执行环境已变更。')
        useRun(result.run)
        trial = false
        go('run')
        // Only an explicit start may navigate automatically. Later role creation never steals focus.
        if (run.execution==='native' && opts.openSession) void navigate(run.ownerSessionId)
      }, '启动尚未确认，请先查看运行记录。')
    }
    function control(command, args={}) {
      if (!run || selected || !owner(run)) return
      const { id:runId,version,revision } = run
      return act(async () => {
        // Each dispatch/receipt advances the journal version independently of user intent.
        // Never rebase approvals or a human-confirmed retry. Other controls read once, never retry.
        let base = version
        if (!['approve','reject','recheck','authorizeRework'].includes(command)) {
          const current = await call('get',{runId})
          if (disposed || run?.id !== runId || selected || page!=='run' ||
              current.run?.id !== runId || current.run.workspaceId!==workspaceId || !owner(current.run))
            throw Error('工作流已切换，指令未提交。')
          if (command!=='pause' && revision!==current.run.revision)
            throw Error('控制指令已更新，请刷新并核对。')
          base = current.run.version
        }
        return call('control',{runId,version:base,command,...args})
      }, result => {
        update(result,runId)
        if (command === 'instruct') input = ''
        target = null
        confirm = false
      }, command==='pause' ? '停机指令尚未确认。' : '请先核实当前进度。')
    }
    function owner(value) {
      return manages(value,sessionId)
    }
    async function navigate(id) {
      if (run.execution!=='native' || !assigned(run,id) || !id || id===sessionId || disposed) return
      const runId=run.id
      try {
        checkScope()
        if (!opts.openSession) throw Error('请在 DSH 项目列表中打开对应任务。')
        await opts.openSession(id,runId,()=>!disposed && page==='run' && run?.id===runId)
      } catch (e) {
        if (!disposed && run?.id===runId && page==='run') {error='未能切换会话。'+e.message;render()}
      }
    }
    const endpoint = () => run?.mode === 'dispatcher' ? '调度员' : '总师'
    function title(text, ...actions) {
      header.replaceChildren(node('span','',text),box('tools',...actions))
    }
    function drawDraft() {
      title('工作流草案',button('运行记录',list,'plain'))
      const change = (key,value) => { draft[key]=value; edit() }
      const toggle = box('pick')
      for (const [key,name] of Object.entries(modes)) {
        const item = button(name,() => { touchedMode = true; change('mode',key); render() })
        item.setAttribute('aria-pressed', String(draft.mode===key))
        toggle.append(item)
      }
      const invalid = !roleRequests(draft.text)
      const text = field('任务与范围','text','textarea',draft.text, value => {
        change('text',value)
        const parsed = fromCommand(value,{mode:draft.mode,roles:cache.baseRoles})
        let redraw = invalid !== !roleRequests(value)
        if (!touchedMode && draft.mode !== parsed.mode) { draft.mode = parsed.mode; redraw = true }
        for (const id of ['review','accept']) {
          if (touchedRoles.has(id) || !differentRoute(draft.roles[id],parsed.roles[id])) continue
          selectProvider(draft.roles,id,parsed.roles[id].provider,providerChoices,parsed.roles[id])
          redraw = true
        }
        if (redraw) render()
      })
      text.lastChild.rows = 3
      text.lastChild.placeholder = '例如，完成求和工具 A1 及测试 A2，再验收阶段 A。'
      const path = field('计划文件（可选）','planPath','input',draft.planPath,x=>change('planPath',x))
      path.lastChild.placeholder = '项目内 .md 相对路径'
      const stages = field('阶段和任务（可从指令识别）','tasks','input',tasks,value => { tasks=value; edit() })
      stages.lastChild.placeholder = 'A1 A2 A3 | B1 B2 | C1 C2 C3'
      const stop = field('下一停点','stopAfter','input',draft.stopAfter,v=>change('stopAfter',v.trim()))
      stop.lastChild.placeholder = '如 A 或 A3'
      const budget = field('API 限额（分）','budgetCents','input',draft.budgetCents,v=>change('budgetCents',v==='' ? 0 : Number(v)))
      Object.assign(budget.lastChild,{type:'number',min:'0',step:'1'})
      const approval = field('计划确认','requirePlan',{'auto':'按已授权的计划推进','ask':'每个任务先由我确认计划'},
        draft.requirePlan ? 'ask':'auto',x=>change('requirePlan',x==='ask'))
      const scope = draft.mode==='dispatcher' ? '调度员负责派工，执行角色在授权范围内自行决策。' : '总师统筹架构，负责技术决策。'
      main.append(toggle,small(scope+repairPolicy(draft.mode)),
        text,invalid ? notice(roleError,true) : small('评审和验收可在指令中指定模型。手工修改的角色配置优先。'),
        path,stages,approval,box('split',stop,budget),small('0 表示禁止付费 API。设置停点后，'+stopPolicy(draft.mode)),
        box('spread',bold('角色与模型'),button(trial ? '恢复日常配置':'本次验收预设',()=>{
          trial = !trial; edit(); render()
        },'plain')),
        trial ? notice('本轮使用 Hydrogen 和 Terra 最低档，仅用于隔离验收。日常角色配置不变。')
          : small('切回接入方式时，恢复本草案中该角色在此方式下的设置。独立 API 需手填模型和档位，并有可验证的费用硬上限。'))
      const panel = box('card')
      const visibleRoles = trial ? smokeRoles(draft) : draft.roles
      for (const id of Object.keys(defaults)) {
        const role = visibleRoles[id]
        const inactive = unused(draft.mode,id)
        const description = () => (role.model||'待填模型')+' · '+(role.effort||'待填档位')
        const model = node('span','muted',description())
        const summary = box('spread',box('row',bold(label(id)),inactive && pill('本轮停用',true)),model)
        const update = key => value => {
          if (key !== 'account') touchedRoles.add(id)
          role[key] = value
          model.textContent = description()
          edit()
        }
        const choose = (provider,route) => {
          if (provider===role.provider && !route) return
          selectProvider(draft.roles,id,provider,providerChoices,route)
          touchedRoles.add(id)
          edit()
          render()
        }
        const fields = box('inset',
          box('split',field('接入方式',id+'-provider',providers,role.provider,choose),
            field('思考档位',id+'-effort','input',role.effort,update('effort'))),
          field('模型',id+'-model','input',role.model,update('model')),
          field('账号引用（勿填密钥）',id+'-account','input',role.account,update('account')),
          button('恢复'+label(id)+'默认值',() => choose(defaults[id][1],preset(id)),'plain'))
        panel.append(fold(summary,trial ? box('inset',small(providers[role.provider])) : fields,id,false))
      }
      main.append(panel)
      if (!trial) footer.append(button('保存草案',save))
      footer.append(button('预检并确认',preflight,'primary'))
      if (invalid) for (const item of footer.children) item.disabled = true
    }
    function drawPreview() {
      const {draft:d,issues,execution,ready,previewId} = preview
      title('核对工作流',button('修改草案',()=>go('draft'),'plain'))
      main.append(notice(execution === 'isolated' ? '隔离演练 · 只使用测试数据，不调用所选模型。'
        : execution === 'native' ? '原生任务 · 启动后打开'+label(d.mode)+'会话，其他角色按需建任务。各会话都可输入和停止，建议日常指令交给'+label(d.mode)+'。'
        : execution === 'live' ? '真实执行 · 将按下列范围派发。只读订阅调用按各自账号计算用量。' : '当前环境未开放执行。',execution==='blocked'),
        node('h2','',modes[d.mode]),box('message',d.text),d.planPath ? box('bubble',d.planPath) : box('muted','按任务说明执行'),
        node('h3','','阶段与验收'),small(d.requirePlan || execution==='live' ? '每个任务先确认计划，再开始开发。' : '按预授权的计划自动推进。'))
      for (const s of d.stages) main.append(box('log',bold('阶段 '+s.id),box('',s.tasks.join(' → ')+' → 阶段验收')))
      main.append(small(repairPolicy(d.mode)+(d.stopAfter?'设置停点后，'+stopPolicy(d.mode):'')))
      main.append(node('h3','','本轮角色'))
      const requested = roleRequests(d.text)
      for (const [id,r] of Object.entries(d.roles)) {
        if (unused(d.mode,id)) continue
        main.append(box('log',box('spread',bold(label(id)),r.model+' · '+r.effort),
          small([providers[r.provider],r.account].filter(Boolean).join(' · '))))
        if (differentRoute(r,requested?.[id]))
          main.append(notice(label(id)+'按'+(trial?'验收预设':'右栏配置')+'执行，与指令中的模型或档位不同。',true))
      }
      main.append(box('bubble','停点　'+(d.stopAfter||'无')+'\nAPI 限额　'+(d.budgetCents ? d.budgetCents+' 分' : '禁止实费调用')))
      if (execution==='native' || d.roles && Object.values(d.roles).some(r=>r.provider==='api'))
        main.append(small('可用已绑定的订阅和 DeepSeek 原生账号。独立 API 缺少费用硬上限时，预检会阻止启动。'))
      for (const message of issues) main.append(notice(message,true))
      const launch = button(execution==='isolated' ? '启动隔离演练' : '启动工作流',start,'primary')
      launch.disabled = !ready || !previewId || !executions.includes(execution)
      footer.append(button('返回修改',()=>go('draft')),launch)
    }
    function drawList() {
      title('运行记录',button('打开草案',()=>go('draft'),'plain'))
      if (!runs.length) main.append(small('当前项目尚无工作流。'))
      for (const item of runs) {
        main.append(button(box('',box('spread',bold(item.title || item.id),pill(phase(item.phase))),
          small([modes[item.mode],item.round && '第 '+item.round+' 轮',opts.current?.()===item.id && '当前',
            item.id,repairSummary(item)].filter(Boolean).join(' · '))),()=>getRun(item.id),'link'))
      }
      footer.append(button('刷新',list))
    }

    function transcript(id, rows) {
      const log = box('')
      if (!rows?.length) log.append(small('还没有可显示的消息。'))
      for (const message of rows ?? []) {
        const name = label(message.role || id)+(message.kind==='adjudicate'?' · 裁决':'')
        log.append(box('bubble'+(message.role==='user'?' you':''),
          small(message.repairRole ? name+' · '+repairAction(message.repairRole) : name),box('message',String(message.text??'')),
          message.kind==='return' ? returnReason(message.reason,message.actionId) : null))
      }
      return log
    }
    // Cancellation keeps the last recorded step in the journal for inspection.
    const progressPhase = state => phase(run.phase==='cancelled' && inProgress.has(state) ? 'cancelled' : state)
    const sessionPhase = s => repairOnce(run) && s.status==='done' && s.transcript?.at(-1)?.kind==='return'
      ? phase('returned') : progressPhase(s.status)
    function sessionLinks(sessions) {
      const links = box('tools')
      for (const s of sessions) {
        const view = sessionView(run,s)
        links.append(button(view.name+' · '+sessionPhase(s),() => { selected=s.id;render(true) }))
        if (run.execution==='native' && s.id && s.id!==sessionId) {
          const jump = button('打开'+view.name+'任务',()=>navigate(s.id))
          jump.title=view.title
          links.append(jump)
        }
      }
      return links
    }
    function drawSession() {
      const session = run.sessions.find(s => s.id === selected)
      const back = () => { selected=''; render(true) }
      const native = run.execution==='native'
      const backText = native ? '返回工作台' : '回到'+endpoint()+'会话'
      title('执行记录',button(backText,back,'plain'))
      main.append(notice(run.phase==='cancelled' ? '工作流已结束。以下为结束前的任务记录。'
        : native ? '在任务窗口可直接输入或停止。建议日常指令交给'+endpoint()+'，直接干预可能暂停工作流。'
        : '执行会话只读。如需修改要求，请在'+endpoint()+'会话下达指令。'))
      if (session) {
        const view = sessionView(run,session)
        const role = run.roles[view.role]
        main.append(node('h2','',view.title),box('row',pill(sessionPhase(session)),
          small([role?.model,role?.effort].filter(Boolean).join(' · '))),
          transcript(view.base,session.transcript))
        if (native && selected!==sessionId)
          main.append(button('打开'+view.name+'任务',()=>navigate(session.id),'primary'))
      } else main.append(notice('此执行记录暂不可用。',true))
      if (native && run.ownerSessionId!==sessionId) footer.append(button('打开'+endpoint()+'会话',()=>navigate(run.ownerSessionId)))
      footer.append(button(backText,back,'primary'))
    }
    function drawProgress() {
      const tasks = run.stages.flatMap(s=>s.tasks)
      const once = repairOnce(run)
      const lead = architectOnce(run)
      const pending = lead && run.adjudication
      const finished = item => passed(item.status) || (once && item.status==='repaired') || (lead && item.status==='overruled')
      const done = tasks.filter(finished).length
      const stagesDone = run.stages.filter(finished).length
      const meter = box('bar',box(''))
      meter.firstChild.style.width = (100 * (done + stagesDone) / Math.max(1,tasks.length+run.stages.length))+'%'
      main.append(box('stats',once?'任务完成':'任务',node('b','',done+' / '+tasks.length),
        once?'阶段完成':'阶段验收',node('b','',stagesDone+' / '+run.stages.length)),
        meter,box('spread',closed(run) ? null : small('下一停点　'+(run.stopAfter || '无')),small('版本 '+run.version)))
      const summary = repairSummary(run)
      if (summary) main.append(small(summary))
      if (run.reason) main.append(notice(run.reason,run.phase==='blocked'))
      for (const stage of run.stages) {
        const repaired = once && stage.status==='repaired'
        const repairing = once && !closed(run) && run.repair?.role==='accept' &&
          run.current?.stageId===stage.id && run.current.role==='develop'
        const awaiting = pending?.stageId===stage.id ? pending : null
        const stageLabel = repaired ? '已修复、未复验' : progressPhase(stage.status)
        const card = box('card',box('stage spread','阶段 '+stage.id,pill(stageLabel,!passed(stage.status))))
        for (const task of stage.tasks) {
          const active = !closed(run) && !repairing && run.current?.taskId===task.id
          const pendingReview = awaiting?.role==='review' && awaiting.taskId===task.id ? awaiting : null
          const outcome = once && task.status==='repaired' ? '已修复、未复审' : progressPhase(task.status)
          const sessions = run.sessions.filter(s=>s.taskId===task.id)
          card.append(box('task'+(active || (pendingReview && run.phase==='running')?' current':''),box('spread',box('row',bold(task.id),
            task.revision ? small('第 '+task.revision+' 版') : null),
            small([active && label(run.current.role),outcome].filter(Boolean).join(' · '))),
            sessions.length ? sessionLinks(sessions) : null,
            lead && rulingRecord(task.ruling || pendingReview)))
        }
        const checks = run.sessions.filter(s=>s.stageId===stage.id && !s.taskId && s.role==='accept')
        const pendingAcceptance = awaiting?.role==='accept' ? awaiting : null
        const check = box('task'+((repairing || pendingAcceptance) && run.phase==='running'?' current':''),box('spread',bold('阶段验收'),small(run.roles.accept?.model)),
          checks.length ? sessionLinks(checks) : small(closed(run) ? '无验收会话记录' : once ? '等待阶段内任务完成' : '等待阶段内任务通过'))
        if (pendingAcceptance && run.phase==='paused') check.append(small('继续后由总师裁决验收意见。'))
        if (repairing) check.append(small((run.phase==='paused'?'继续后':'')+'由 '+run.current.taskId+' 开发会话修复'+(lead?'总师采纳的':'')+'验收意见。'))
        if (repaired && stage.repair?.taskId) check.append(small('修复记录见 '+stage.repair.taskId+' 开发会话。'))
        const record = lead && rulingRecord(stage.ruling || pendingAcceptance)
        if (record) check.append(record)
        card.append(check)
        main.append(card)
      }
    }
    function drawControls() {
      if (run.phase==='cancelled' || run.phase==='stopping') return
      if (run.execution==='native' && run.phase==='blocked') {
        if (!confirm) footer.append(button('结束工作流',()=>{confirm=true;render()},'danger'))
        else footer.append(button('返回',()=>{confirm=false;render()}),
          button('确认结束',()=>control('cancel'),'danger'))
        const offer=run.exhausted && run.reworkOffer
        if (run.exhausted && !offer) {
          main.append(notice('暂不能授权额外返工。请核对退回记录、交付快照和剩余派发次数。',true))
          return
        }
        const send=button(offer?'授权额外返工一次':'确认重试当前步骤',()=>{
          const text=verification.trim()
          if (!text || !ack.checked) return
          if (offer) {
            const {target,returnId,snapshotId}=offer
            void control('authorizeRework',{confirmRework:true,target,returnId,snapshotId,text})
          } else void control('recheck',{confirm:true,text})
        },'danger')
        const ack=node('input','')
        ack.type='checkbox'
        ack.name=offer?'confirmRework':'confirmRecheck'
        ack.style.cssText='width:auto;display:inline-block;margin:0 6px 0 0;vertical-align:middle'
        const ready=()=>{send.disabled=!verification.trim() || !ack.checked}
        ack.onchange=ready
        const note=field(offer?'本次返工的补充要求':'核对说明','verification','textarea',verification,v=>{verification=v;ready()})
        note.lastChild.maxLength=4000
        ready()
        const current = run.current
        if (offer) {
          const stage=offer.role==='accept'
          main.append(node('h3','',(stage?'阶段 ':'任务 ')+offer.target+' 额外返工'),
            box('bubble',bold('最后一次'+label(offer.role)+'退回'),box('message',offer.text),
              returnReason(offer.reason,offer.returnId) || small('无单独理由，请核对原窗口。')),
            notice((stage?'整个阶段将从首项设计开始，逐项重新开发和评审。':'当前任务将重新开发并独立评审。')+
              '仍须通过阶段验收。本次可能修改文件并消耗额度。',true),
            note,node('label','',ack,'我已核对退回依据和文件，接受风险，仅授权本次返工。'),send)
        } else main.append(node('h3','','核对'+(run.adjudication ? adjudicationTitle(run.adjudication) :
            actionTitle(current,current?.role==='develop' && run.repair?.role))),
          notice('请先检查任务窗口、文件和回执。重试可能重复执行、写入文件并消耗额度。确认前不会重新派发。',true),
          note,node('label','',ack,'我已核对，接受本次重试可能重复执行。'),send)
        return
      }
      if (run.phase==='completed') {
        main.append(field('向'+endpoint()+'追问结果','instruction','textarea',input,v=>{input=v}),
          button('提交复盘问题',()=>{ if (input.trim()) void control('instruct',{text:input.trim()}) },'primary'))
        return
      }
      if (run.phase==='waiting' && run.pending?.kind === 'approval') {
        const {id, text, prompt, description} = run.pending
        const summary = text || prompt || description
        const current = {requestId:id}
        let revision = ''
        const feedback = field('修订要求','revision','textarea','',v=>{revision=v})
        const confirmPlan = button('同意计划',()=>control('approve',current),'primary')
        feedback.lastChild.addEventListener('input',()=>{confirmPlan.disabled=!!revision.trim()})
        main.append(box('bubble',bold('确认 '+run.pending.taskId+' 的计划'),box('message',summary || '缺少审批内容，未开放提交。'),
          fold('查看请求编号',box('inset',id),'request',false),
          summary && id ? box('',feedback,box('tools',
            button('退回修改',()=>control('reject',{...current,text:revision.trim()})),confirmPlan)) : null))
      }
      const choices = {'':'不设停点'}
      const taskStop = architectOnce(run) ? ' 评审通过、总师放行或修复后' : repairOnce(run) ? ' 评审通过或修复后' : ' 评审通过后'
      for (const s of run.stages) {
        for (const t of s.tasks) choices[t.id] = t.id+taskStop
        choices[s.id] = s.id+(repairOnce(run)?' 阶段验收出结果后':' 阶段验收后')
      }
      const stop = field('设置停点','target',choices,target ?? run.stopAfter,v=>{target=v})
      const save = button('应用',()=>control('stopAfter',{target:stop.lastChild.value}))
      const line = box('row',stop,save)
      stop.className = 'grow'
      line.style.alignItems = 'end'
      save.style.marginBottom='4px'
      main.append(line)
      const instruction = field('向'+endpoint()+'下达指令','instruction','textarea',input,v=>{input=v})
      instruction.lastChild.placeholder = '例如，A 验收后停'
      main.append(instruction,box('spread',button('结束工作流',()=>{confirm=true;render()},'danger'),
        button('发送指令',()=>{ if (input.trim()) void control('instruct',{text:input.trim()}) },'primary')))
      if (confirm) main.append(box('bubble','确认结束本次运行？执行停止后会保留记录。',
        box('tools',button('返回',()=>{confirm=false;render()}),
          button('确认结束',()=>control('cancel'),'danger'))))
      if (run.phase !== 'stopping') {
        footer.append(button('设停点',()=>stop.lastChild.focus()))
        if (run.phase==='paused' && !run.exhausted) footer.append(button('继续',()=>control('resume'),'primary'))
        
        if (run.phase!=='paused' && !run.exhausted) footer.append(button('立即暂停',()=>control('pause'),'danger'))
      }
    }
    function drawRun() {
      if (selected) return drawSession()
      title(modes[run.mode],button('运行记录',list,'plain'))
      const current=opts.current?.()
      if (current && current!==run.id) main.append(button('返回当前工作流',()=>getRun(current)))
      if (run.round) main.append(box('spread',bold('第 '+run.round+' 轮'),
        run.previousRunId && button('查看上一轮',()=>getRun(run.previousRunId),'plain')))
      if (run.rawInput) main.append(fold('本轮指令',box('message',run.rawInput),'input',true))
      main.append(box('spread',node('h2','',run.title || run.id),pill(phase(run.phase))),
        small([endpoint(),run.roles[run.mode]?.model, run.roles[run.mode]?.effort].filter(Boolean).join(' · ')))
      if (run.execution==='isolated') main.append(box('muted','隔离演练 · 角色记录只读，模型配置仅作展示。'))
      if (run.execution==='native') {
        const here = run.sessions.find(s=>s.id===sessionId)
        if (run.phase!=='cancelled') main.append(box('bubble',
          (here && !owner(run) ? '当前为'+sessionView(run,here).name+'任务。' : '')+
          '各任务窗口均可输入或停止。建议直接与'+endpoint()+'对话，干预执行任务可能暂停工作流。'))
        if (sessionId!==run.ownerSessionId) main.append(button('打开'+endpoint()+'会话',()=>navigate(run.ownerSessionId),'primary'))
        if (run.interference && run.interference!==run.reason) main.append(notice(run.interference,true))
        if (here && !owner(run)) main.append(button('查看当前任务记录',()=>{selected=here.id;render(true)},'plain'))
      }
      drawProgress()
      const controller = run.sessions.find(s=>s.role===run.mode)
      main.append(node('h3','',endpoint()+'会话'))
      if (opts.valid && run.execution!=='native') main.append(notice('请在右栏管理工作流。左侧的原对话仍是普通会话。'))
      if (controller) main.append(transcript(controller.role,controller.transcript))
      if (run.leadId && closed(run)) {
        main.append(small(current===run.id ? '本轮已结束。可在主输入框追问或派发下一轮。' : '历史轮次仅供查看。'))
      } else if (owner(run)) drawControls()
      else if (run.phase==='cancelled') main.append(small('工作流已结束，可在此查看任务记录。'))
      else if (run.execution==='native') main.append(small('暂停派工、改令和重试请在'+endpoint()+'或发起会话的工作台操作。'))
      else main.append(notice('当前会话只读。要管理此工作流，请在发起会话打开工作台。'))
      const checks = run.evidence ?? []
      const results = box('inset')
      for (const item of [...checks].reverse()) {
        const result = box('log',box('spread',bold(actionTitle(item,item.repairRole)),
          pill(item.source==='native'?'回执与清单已核对':'退出码 '+(item.exitCode ?? '待核对'),!item.ok)),
          box('message',item.summary),fullEvidence(item),small('SHA-256　'+item.hash),box('muted',item.path||item.manifest?.map(x=>x.name).join('、')||''))
        results.append(result)
      }
      const decisions = run.decisions ?? []
      const evidence = box('inset')
      for (const choice of [...decisions].reverse()) {
        evidence.append(box('log',bold([choice.id,choice.taskId||choice.stageId,choice.role==='owner'?'本人':label(choice.role)].filter(Boolean).join(' · ')),
          box('message',choice.text),choice.reason ? small(choice.reason) : null))
      }
      const events = run.events ?? []
      const history = box('inset')
      for (const event of [...events].reverse()) {
        const at = new Date(event.at)
        history.append(box('log',small(Number.isFinite(at.getTime()) ? at.toLocaleString('zh-CN') : ''),
          box('message',event.text || event.type)))
      }
      main.append(node('h3','','执行依据'),small('角色回合 '+(run.calls??0)+' 次 · API 用量 '+(run.usedCents??0)+' 分'),
        box('card',fold('检查证据 · '+checks.length,results,'proofs',false),fold('决策记录 · '+decisions.length,evidence,'decisions',false),
        fold('运行记录 · '+events.length,history,'events',false)))
      footer.prepend(button('刷新',()=>refresh(true),'plain'))
    }
    function render(reset=false) {
      if (disposed) return
      const field = root.activeElement
      const focus = field?.name ? [field.name,field.selectionStart,field.selectionEnd] : null
      const scroll = main.scrollTop
      const opened = reset ? [] : [...main.querySelectorAll('details[open]')].map(x=>x.dataset.key)
      main.replaceChildren()
      footer.replaceChildren()
      if (page==='draft') drawDraft()
      if (page==='preview' && preview) drawPreview()
      if (page==='list') drawList()
      if (page==='run') drawRun()
      footer.style.display = footer.children.length ? '' : 'none'
      if (note || error) {
        const feedback = notice(error || note,!!error)
        feedback.classList.add('result')
        main.prepend(feedback)
      }
      for (const item of main.querySelectorAll('details')) if (opened.includes(item.dataset.key)) item.open = true
      if (!reset && focus) {
        const input = [...root.querySelectorAll('[name]')].find(x=>x.name===focus[0])
        input?.focus({preventScroll:true})
        if (input && focus[1]!=null) input.setSelectionRange(focus[1],focus[2])
      }
      main.scrollTop = reset || error || note ? 0 : scroll
    }
    async function refresh(manual=false) {
      if (disposed || busy || page!=='run' || !run) return
      if (!manual && (document.hidden || closed(run) || root.activeElement?.name || confirm)) return
      const token = ++request
      const { id,version } = run
      try {
        const data = await call('get',{runId:id})
        if (disposed || request!==token || page!=='run') return
        checkScope()
        if (!manual && (data.run?.version===version || root.activeElement?.name || confirm)) return
        update(data,id)
        if (manual) error = ''
        render()
      } catch (e) {
        if (!disposed && request===token) { error = '进度尚未确认。'+e.message; render() }
      }
    }
    void open(opts.text,opts.runId)
    const timer = setInterval(()=>refresh(),3500)
    return {open, refresh, destroy() {
      disposed = true
      clearInterval(timer)
      host.remove()
    }}
  }

  function workspace(ctx,id) {
    const items = ctx.get('workspaces')?.list?.getSnapshot()?.items || []
    const matches = items.filter(w=>w.sessionIds?.includes(id))
    return matches.length===1 && matches[0].workspaceId || ''
  }
  // Guest, standalone Linux and the local desktop each resolve through their own
  // authenticated renderer. Never carry a session ID or body across a webview boundary.
  async function openTask(ctx,from,to,valid,wait=ms=>new Promise(done=>setTimeout(done,ms))) {
    const workspaceId=workspace(ctx,from)
    const sessions=ctx.get('sessions'), spaces=ctx.get('workspaces'), navigation=ctx.get('uiWorkspace')
    const check=()=>{
      if (!workspaceId || !valid() || workspace(ctx,from)!==workspaceId || !navigation?.openSession)
        throw Error('来源会话已切换。')
    }
    check()
    // A published, live task is already navigable. Avoid blocking a click
    // behind an unrelated refresh of the entire historical session list.
    const ready=sessions.list.getSnapshot()
    if(ready.phase!=='ready'||!ready.byId?.[to]||workspace(ctx,to)!==workspaceId)await sessions.refresh()
    // A new task may be published to the session store before workspace membership arrives.
    for (let n=0;n<80;n++) {
      check()
      const owned=workspace(ctx,to)
      if (owned && owned!==workspaceId || spaces.list.getSnapshot().archivedSessionIds?.includes(to))
        throw Error('目标任务已归档或所属项目已变化。')
      if (owned===workspaceId && sessions.list.getSnapshot().byId?.[to]) {
        await navigation.openSession(to)
        return
      }
      await wait(100)
    }
    throw Error('项目列表尚未同步目标任务，请稍后重试。')
  }
  function inputOf(ctx,id) {
    const scope = ctx.get('sessions')?.scope(id)
    const shell = scope?.get('conversation')?.input?.for(scope)
    if (!shell) throw Error('请先打开原会话。')
    return {scope,shell,state:shell.state.getSnapshot()}
  }

  const commandDesc = '在本会话启动工作流'
  const tokenOf = text => /^\/workflow(?=\s|$)/iu.exec(text.trimStart())?.[0]
  function source(ctx, channel) {
    function checked(id,input=inputOf(ctx,id)) {
      if (!workspace(ctx,id)) throw Error('未确认会话所属项目，请稍后重试。')
      if (input.state.occurrences?.length || input.shell.draftSnapshot?.quotes?.length)
        throw Error('请用项目相对路径写明引用内容，或在启动后通过原生会话引用。')
      return input
    }
    function claim(id,token='/'+command) {
      const workspaceId=workspace(ctx,id)
      return {name:command,token:token+' ',hint:'输入任务、范围和要求，回车启动工作流',attachments:true,
        async submit(args,_ctx,attachments) {
          let route, draftRev
          try {
            if (workspaceId && workspace(ctx,id)!==workspaceId) throw Error('所属项目已变化，请重新选择命令。')
            const input=inputOf(ctx,id)
            draftRev=input.state.draftRev
            route=channel(id)
            const {state,shell}=checked(id,input)
            if ((state.attachmentIds?.length||0)!==(attachments?.length||0)) throw Error('附件尚未就绪，请稍后重试。')
            if (!args.trim()) throw Error('请在 /workflow 后输入任务，或打开工作台。')
            // rc.4 trims matchEnter and removes a separator for args. Keep the
            // native draft itself, including line breaks and repeated spaces.
            const text=state.draft
            if (!text.trimStart().startsWith(token) ||
                text.trimStart().slice(token.length).replace(/^\s/u,'')!==args)
              throw Error('草稿已变化，请核对后重试。')
            shell.actions.persistDraft()
            const result=await route.submit(text,attachments)
            return {kind:'success',text:result.message}
          } catch (error) {
            // The native notice is transient. Keep this attempt's reason in
            // the command dock only while the original draft is still there.
            route?.publish({commandError:{draftRev,text:issueText(error.message)}})
            return {kind:'error',text:issueText(error.message)}
          }
        }}
    }
    const exact = (session,token) => token.trim().toLowerCase()==='/'+command ?
      claim(session.sessionId,token.trim()) : undefined
    return {
      trigger:'/', name:kind, order:-20, showGroupTitle:false,
      async candidates(_session,{query}) {
        return command.startsWith(query.toLowerCase()) ? [{name:command,description:commandDesc}] : []
      },
      onPick({session:{sessionId:id},span,position}) {
        const {scope,shell,state}=inputOf(ctx,id)
        if (state.draftRev!==span.draftRev || state.phase!=='plain') throw Error('草稿已变化，请重新选择。')
        const selected=claim(id)
        if (position==='leading' || !span.start) return {claim:selected}
        // A chip can only occupy the leading position. Preserve the editor's
        // attachment/reference nodes when completing next to Chinese text.
        const original=(state.detectText??state.draft).slice(span.start,span.end)
        if (!scope.bail(scope,'slash/input-consume-token',{guard:{kind:'span',span}})) throw Error('未确认命令位置。')
        const {draftRev}=shell.state.getSnapshot()
        if (!scope.bail(scope,'slash/input-begin-command',{claim:selected,span:{start:0,end:0,draftRev}})) {
          scope.bail(scope,'slash/input-insert-text',{span:{...span,end:span.start,draftRev},text:original})
          shell.notify('error','当前编辑位置无法添加工作流，请重试。')
        }
        shell.actions.persistDraft()
        return 'handled'
      },
      matchSpace(session,token) {
        const selected=exact(session,token)
        if (selected) return {claim:selected}
      },
      async matchClaim(session,token,signal) {
        signal.throwIfAborted()
        return exact(session,token)
      },
      async matchEnter(session,line,signal,envelope) {
        const token=tokenOf(line)
        if (!token) return
        signal.throwIfAborted()
        const {state}=checked(session.sessionId)
        if (state.draft.trim()!==line.trim()) throw Error('草稿已变化，请核对后重试。')
        return {claim:claim(session.sessionId,token)}
      },
    }
  }

  function submissionId() {
    if (crypto.randomUUID) return crypto.randomUUID()
    // A remote renderer may lack secure-context APIs.
    const bytes=crypto.getRandomValues(new Uint8Array(16))
    bytes[6]=(bytes[6]&15)|64
    bytes[8]=(bytes[8]&63)|128
    return [...bytes].map((n,i)=>([4,6,8,10].includes(i)?'-':'')+n.toString(16).padStart(2,'0')).join('')
  }
  const fromText=value=>{
    const raw=value.replace(/^\s*\/workflow\s*/iu,'')
    if (/^(?:调度员?|dispatcher)(?:模式|\b|\s|[，,。])/iu.test(raw)) return 'dispatcher'
    if (/^(?:总师|architect)(?:模式|\b|\s|[，,。])/iu.test(raw)) return 'architect'
  }
  function nativeWaitLabel(run,sessionId,dispatchId){
    const pending=run.outbox?.filter(o=>o.input&&o.phase==='sent')||[]
    const item=pending.find(o=>o.sessionId===sessionId&&(!dispatchId||o.dispatchId===dispatchId))
    if(item)return item.input==='approval'?'待审批':item.input==='question'?'待回答':'待输入'
    if(sessionId===run.owner&&pending.length&&run.phase==='running')return '有 '+pending.length+' 项待处理'
  }
  // Delivery state is distinct from a worker's assignment and the native
  // window's last completed turn. A claim is not proof the Host received it.
  const checkingReceipt=o=>o.phase==='unknown'&&o.verification?.state==='checking'
  const clockText=at=>new Date(at).toLocaleTimeString()
  function receiptLabel(run,o){
    const v=o.verification
    if(!checkingReceipt(o))return issueText(o.reason)||'待核对原生会话和工作区。'
    if(run.phase!=='running')return '自动核对已暂停，已核对 '+v.attempts+' 次。'
    return '正在核对原生回执，已核对 '+v.attempts+' 次。下次 '+clockText(v.next)+'，截至 '+clockText(v.until)+'。核对期间保留原请求并暂停新派工。'
  }
  function activityLabels(run){
    const all=run.outbox||[]
    const owner=all.find(o=>o.sessionId===run.owner&&!o.dispatchId)
    const phases={queued:'排队中',opening:'正在创建窗口',sending:'准备投递',sent:'已接收，等待回执',unknown:'待核对'}
    const waiting=(run.messages||[]).filter(m=>m.state==='pending')
    const status=owner&&checkingReceipt(owner)?'核对原生回执':owner?(owner.input?nativeWaitLabel(run,run.owner):phases[owner.phase]):
      waiting.some(m=>m.to===run.owner)?'有新消息待处理':'当前无请求'
    const workers=all.filter(o=>o.dispatchId)
    const count=where=>workers.filter(where).length
    const part=(label,n)=>n?label+' '+n:''
    return [run.title+' · '+status,part('协作者已接收',count(o=>o.phase==='sent'&&!o.input)),
      part('协作者待输入',count(o=>o.phase==='sent'&&o.input)),
      part('协作者排队',count(o=>o.phase==='queued')),part('创建窗口',count(o=>o.phase==='opening')),
      part('协作者准备投递',count(o=>o.phase==='sending')),part('核对原生回执',count(checkingReceipt)),
      part('待核对',count(o=>o.phase==='unknown'&&!checkingReceipt(o))),
      part('未投递消息',waiting.length)].filter(Boolean)
  }
  const issueText=code=>({__proto__:null,
    ADMISSION_BLOCKED:'本次请求在模型执行前被拒绝，工作流已暂停派发。请先核对原会话、订阅连接和最近交付。（ADMISSION_BLOCKED）',
    NATIVE_RECEIPT_UNCONFIRMED:'尚未确认原生请求已结束，请核对原会话、工具和工作区。',
    LIVE_CATALOG_REQUIRED:'未能核实当前订阅的实时模型列表。请检查账号、连接和模型档位，核对后继续。',
    LIVE_CATALOG_TIMEOUT:'实时模型列表多次超时，本次请求尚未发送。请检查连接，恢复后重试。',
    CODINGNS_CLI_MODEL_UNAVAILABLE:'订阅端未确认指定的模型或思考档位。请核对原选择后继续。',
    NATIVE_MODEL_REJECTED:'订阅端未识别所选模型，原生回执确认本次未发送。请核对模型与连接后继续。',
    TURN_NOT_DISPATCHED:'原生回执确认本次未发送。请检查原窗口的错误和连接后继续。',
    TURN_ERROR:'原生回合出错。请先核对原窗口、工具和已有改动，再决定是否继续。'
  })[code]||code
  function notificationText(m){
    if(m.kind==='plan'&&Number.isSafeInteger(m.revision))
      return '方案第 '+m.revision+' 版'+(m.answeredBy?'已处理':'已提交')
    if(m.kind==='continue')return '用户要求继续本轮。'
    if(m.kind==='result'&&m.text.startsWith('结果较长，请调用 read_result'))return '已交付较长的结果，可在工作台查看。'
    if(m.kind==='failure')return issueText(m.text)
    return m.text
  }

  function teamChannel(ctx,workspaceId,sessionId){
    const params={workspaceId,sessionId}
    const valid=()=>workspace(ctx,sessionId)===workspaceId
    const storageKey=JSON.stringify([kind,'activation',workspaceId,sessionId])
    const listeners=new Set()
    let snapshot={mode:'architect'},revision=0,reading
    // Only the pending command and its request ID survive a lost response.
    // The native editor owns every draft. Do not persist image bytes here.
    try {
      const p=JSON.parse(sessionStorage.getItem(storageKey))
      if(typeof p?.text==='string'&&/^[a-f0-9-]{36}$/iu.test(p.requestId))snapshot.pending=p
    }catch{}
    function publish(patch){
      snapshot={...snapshot,...patch}
      if(Object.hasOwn(patch,'pending')){
        try{
          if(patch.pending)sessionStorage.setItem(storageKey,JSON.stringify(patch.pending))
          else sessionStorage.removeItem(storageKey)
        }catch{}
      }
      for(const fn of listeners)fn()
    }
    const alerted=new Set()
    function receive(value){
      const {binding}=value
      if(binding&&(binding.workspaceId!==workspaceId||binding.session!==sessionId))throw Error('会话绑定发生变化。')
      if(value.unchanged&&binding?.runId!==snapshot.run?.id)return false
      const run=value.unchanged?snapshot.run:value.run
      if(binding&&(!run||run.id!==binding.runId))throw Error('本轮记录尚未同步。')
      if(run&&run.id===snapshot.run?.id&&run.version<snapshot.run.version)throw Error('本轮版本落后，请刷新。')
      // The server follows the owner's previous rounds. Keep that read-only
      // projection separate from the binding, polling cursor and controls.
      const prior=value.unchanged?snapshot.displayRun:value.displayRun
      let displayRun
      if(binding?.kind==='owner'&&run?.owner===sessionId&&run.previous&&!run.workflow&&
          !run.tasks?.length&&!run.dispatches?.length&&!run.patches?.length&&
          prior?.id&&prior.id!==run.id&&prior.owner===sessionId&&prior.phase==='completed'&&prior.round<run.round){
        const cached=snapshot.displayRun
        displayRun=cached?.id===prior.id&&cached.version===prior.version?cached:prior
      }
      publish({binding,run,displayRun,offline:false,syncedAt:Date.now(),refreshing:false})
      if(run?.owner===sessionId&&run.phase==='blocked'){
        for(const o of run.outbox||[]){
          if(o.phase!=='unknown'||o.verification?.state!=='manual'||alerted.has(o.id))continue
          try{
            inputOf(ctx,sessionId).shell.notify('error','工作流已暂停。'+receiptLabel(run,o))
            alerted.add(o.id)
          }catch{}
        }
      }
      return true
    }
    function refresh(force=false){
      if(!valid())return Promise.resolve()
      if(reading&&!force)return reading
      const seq=++revision
      const after=force?undefined:snapshot.run?.version
      if(force)publish({refreshing:true})
      const job=post('workflows/team',{...params,after}).then(value=>{
        if(!valid()||seq!==revision)return
        if(!receive(value)){
          if(force)throw Error('本轮记录尚未同步。')
          return refresh(true)
        }
      }).catch(()=>{
        if(valid()&&seq===revision)publish({offline:true,refreshing:false})
      }).finally(()=>{if(reading===job)reading=undefined})
      reading=job
      return job
    }
    async function submit(text,attachments=[]){
      if(!valid())throw Error('项目或会话已切换。')
      const {busy,pending}=snapshot
      if(busy)throw Error('正在等待原请求。')
      if(pending&&pending.text!==text)throw Error('上次发送结果未知。请先核对原会话，或用原文重试。')
      const ticket=pending||{text,requestId:submissionId(),mode:fromText(text)||snapshot.mode}
      const seq=++revision
      publish({busy:true,commandError:null,pending:ticket})
      try{
        const result=await post('workflows/activate',{...params,...ticket,attachments})
        if(!result.id||result.owner!==sessionId||!Number.isSafeInteger(result.round))throw Error('主控绑定尚未确认。')
        publish({pending:null,mode:'architect'})
        if(valid())await refresh(true)
        return {message:'已接收第 '+result.round+' 轮任务'}
      }catch(error){
        if(error.rejected&&!pending)publish({pending:null})
        if(seq===revision&&valid())void refresh(true)
        throw error
      }finally{publish({busy:false})}
    }
    async function control(command,extra={}){
      const {run,busy}=snapshot
      if(!run||busy||!valid()||run.owner!==sessionId)throw Error('请在本轮主控会话操作。')
      const args={...params,command,runId:run.id,version:run.version,...extra}
      ++revision
      publish({busy:true,command,error:''})
      try{
        const value=await post(command==='exit'?'workflows/exit':'workflows/control',args)
        if(!valid())return
        if(value.binding?.runId===run.id&&value.run?.id===run.id&&
            value.run.version>=run.version&&snapshot.run?.id===run.id&&value.run.version>=snapshot.run.version){
          ++revision
          receive(value)
        }else await refresh(true)
      }catch(error){
        publish({error:error.message})
        await refresh(true)
      }finally{publish({busy:false,command:undefined})}
    }
    return {getSnapshot:()=>snapshot,subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
      refresh,submit,publish,control,valid,params}
  }

  // Observe the native input machine. Never consume a key, read the draft,
  // submit on the user's behalf, or infer success from an empty editor.
  function watchSend(shell,route){
    const state=shell?.state
    if(!state?.subscribe)return
    let sending=false
    const change=()=>{
      const next=state.getSnapshot().phase==='sending'
      if(next===sending||!route.valid())return
      sending=next
      route.publish({nativeSending:next})
      if(!next)void route.refresh(true)
    }
    const stop=state.subscribe(change)
    change()
    return ()=>{stop?.();if(sending)route.publish({nativeSending:false})}
  }

  // Presentation only. Both 0.2.1 and 0.2.2 carry a self-contained task order.
  // Never infer a role from a session title, the last visible bubble or a cached run.
  const operations = {
    architect:['dispatch','answer','adjudicate','report'], dispatcher:['dispatch','report'],
    design:['plan'], develop:['submit'], review:['pass'], accept:['pass'],
  }
  function excerpt(value) {
    const s=typeof value==='string' ? value.trim() : ''
    return s.length>240 ? s.slice(0,240)+'…' : s
  }
  const hasFindings = items => Array.isArray(items) && items.length && items.every(item=>excerpt(item?.id) && excerpt(item.text))
  const findingText = item => item.id+(item.required?'（硬性要求）':'')+'　'+item.text
  const rulingText = row => row.id+(row.decision==='adopt' ? ' 采纳　'+row.instruction :
    (row.decision==='hold'?' 请求核对　':' 驳回　')+row.reason)
  // Recognize structured task descriptions for display only. A role in an ordinary
  // conversation title is never sufficient to rewrite a message.
  function briefView(value) {
    if (typeof value!=='string') return
    const lines=value.split('\n')
    const uuid=id=>typeof id==='string' && /^[a-f0-9-]{36}$/u.test(id)
    if (value.startsWith('恢复原派工 · ')&&uuid(lines[0].slice('恢复原派工 · '.length))&&
        lines[1]?.startsWith('请先核对本窗口已有工作、当前文件和提交')&&lines[3]?.startsWith('前次中断原因 ')){
      const notes=[]
      const more='主控补充，仅作原范围内的参考，不扩大授权。'
      let index=lines.indexOf(more,4)
      const reason=lines.slice(3,index<0?undefined:index).join('\n')
      while(index>=0&&index<lines.length){
        if(lines[index]!==more)return
        let row
        try{row=JSON.parse(lines[index+1])}catch{return}
        if(!uuid(row?.id)||typeof row.text!=='string')return
        notes.push('主控补充　'+row.text)
        index+=2
      }
      return {title:'恢复原派工',body:[lines[2].startsWith('继续原生只读 Plan')?'继续原生 Plan 只读设计':'核对已有工作后继续',
        '前次中断原因　'+issueText(reason.slice('前次中断原因 '.length)),...notes].join('\n')}
    }
    const design=lines.at(-1).startsWith('仅作只读设计。实际调用 dsh_collaborate 的 submit_plan')
    if (value.startsWith('本次任务说明 · ') && (design||lines.at(-1).startsWith('完成时请实际调用 dsh_collaborate'))) {
      let order
      const paged=lines.at(-3)?.startsWith('用本次 reviewPlanRef 调用 read_result')
      try {order=JSON.parse(lines.at(paged?-5:-3))} catch {return}
      if (!uuid(order?.run) || !uuid(order.dispatch) || typeof order.worker!=='string' ||
          typeof order.goal!=='string' || lines[0]!=='本次任务说明 · '+order.title) return
      if(paged&&(order.reviewPlanRef?.dispatch!==order.dispatch||!Number.isSafeInteger(order.reviewPlanRef.revision)))return
      let title=lines[0],coverage,scope=order.scope
      // Archived group checks also have an explicit list. Their old heading
      // was the final task's title, even when checking the whole group.
      const ids=order.groupTasks
      if (ids!==undefined) {
        if (typeof order.group!=='string' || !order.group.trim() ||
            !Array.isArray(ids) || ids.length>256 || !ids.includes(order.task) ||
            new Set(ids).size!==ids.length ||
            !ids.every(id=>typeof id==='string' && /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u.test(id))) return
        title='本次任务说明 · '+order.group.replace(/\s+/gu,' ')+' · '+ids.length+' 项任务'
        coverage='覆盖任务　'+ids.join('、')
        if (scope) scope=order.task+' 范围　'+scope
      }
      if(order.repair!=null&&(!Array.isArray(order.repair)||order.repair.some(row=>typeof row?.text!=='string')))return
      return {title,body:[coverage,order.goal,scope,order.plan&&'计划文件　'+order.plan,
        order.reviewOf&&Number.isSafeInteger(order.revision)&&'独立评议　方案第 '+order.revision+' 版',
        ...(order.repair||[]).map(row=>row.id+'　'+row.text),design?'原生 Plan · 只读设计，等待总师批准后实施':order.rights].filter(Boolean).join('\n')}
    }
    if (value.startsWith('工作流消息 · ') && lines[1]?.startsWith('以下为同一轮的引用数据。')) {
      let rows
      try {rows=lines.slice(2,-1).map(line=>JSON.parse(line))} catch {return}
      if (!rows.length || rows.some(row=>!uuid(row?.id)||typeof row.text!=='string')) return
      return {title:lines[0],body:rows.map(row=>[row.task,row.worker,notificationText(row)].filter(Boolean).join(' · ')).join('\n')}
    }
  }
  function taskView(text) {
    const brief=briefView(text)
    if (brief) return brief
    if (typeof text!=='string' || !text.startsWith('工作流 ')) return
    const lines=text.trimEnd().split(/\r?\n/)
    const heading=/^工作流 ([a-f0-9]{6}) · (\S+) · (\S+)$/.exec(lines[0])
    const role=heading && Object.keys(defaults).find(id=>label(id)===heading[3])
    const marker=lines.findIndex(line=>line.startsWith('以下 JSON 为本轮任务单。'))
    if (!role || marker<2 || !lines.at(-1).startsWith('最后单独一行输出 JSON。用实际内容替换样例。')) return
    let order
    try { order=JSON.parse(lines[marker+1]) } catch { return }
    if (typeof order?.run!=='string' || order.run.slice(0,6)!==heading[1] ||
        (order.task||order.stage||'全局')!==heading[2] || !operations[role].includes(order.operation) ||
        !Array.isArray(order.order) || !order.order.length || !order.order.every(row=>Array.isArray(row) &&
          typeof row[0]==='string' && Array.isArray(row[1]) && row[1].every(id=>typeof id==='string'))) return
    const {operation,task,stage,repair}=order
    const rawInput=operation==='dispatch' && typeof order.rawInput==='string' && order.rawInput
    const group=order.order.find(row=>row[0]===stage)
    if (Object.hasOwn(modes,role) ? stage || task : !group || (role==='accept' ? task : !group[1].includes(task))) return
    if (operation==='adjudicate') {
      const source=order.adjudication
      const tasks=order.order.find(row=>row[0]===source?.stageId)?.[1]
      if (!tasks || !hasFindings(source.items) || !(source.role==='accept' ? !source.taskId :
          source.role==='review' && tasks.includes(source.taskId))) return
      return {role,title:adjudicationTitle(source),body:excerpt(source.items.map(findingText).join('\n'))}
    }
    const rows=[]
    function add(title,text) {
      const value=excerpt(text)
      if (value) rows.push(title+value)
    }
    const action=operation==='report'?'总结与复盘':operation==='answer'?'裁决问题':
      repair?.role==='accept' || repair?.role==='review' ? repairAction(repair.role) :
      {architect:'核对执行计划',dispatcher:'按顺序派工',design:'制定方案',develop:'实施与验证',review:'独立检查交付',accept:'核对阶段成果'}[role]
    const title=[label(role),stage && stage!==task && '阶段 '+stage,task,action].filter(Boolean).join(' · ')
    if (operation==='report') {
      add('',excerpt(order.report).startsWith('汇报整个项目结果和各阶段决定') ?
        '汇总各阶段的结果、验证范围和遗留问题。' : order.report)
      if (Array.isArray(order.repairedWithoutRecheck)) add('修复后未复查　',order.repairedWithoutRecheck.filter(x=>typeof x==='string').join('、'))
      if (Array.isArray(order.overruled)) add('总师裁定放行　',order.overruled.filter(x=>typeof x==='string').join('、'))
    } else if (operation==='answer') {
      add('',order.question?.text)
      add('建议　',order.question?.recommendation)
    } else {
      const goal=rawInput || excerpt(order.goal).replace(/^\/workflow(?:\s+|$)/iu,'')
      if (!rawInput) add('',goal)
      if (typeof order.planPath==='string' && !goal.includes(order.planPath)) add('计划　',order.planPath)
      if (operation==='dispatch') add('顺序　',order.order.map(([id,tasks])=>id+'（'+tasks.join('、')+'）').join(' → '))
      if (role==='accept') add('验收范围　',group?.[1].join('、'))
      const feedback=repair?.role==='accept'?order.stageFeedback:order.feedback
      add(repair?.rulingId?'总师修复指令　':'退回意见　',feedback)
      if (!feedback && role==='develop') add('方案　',order.design?.text)
      if (role==='review') add('交付　',order.implementation)
      add('决定　',order.answer?.decision?.text)
      if (Array.isArray(order.userInstructions)) add('补充要求　',order.userInstructions.at(-1))
      add('停点　',order.stopAfter)
    }
    return {role,title,body:rows.join('\n'),...(rawInput ? {rawInput,round:order.round} : {})}
  }

  // Some models only say "已核对本次任务" before the receipt. Keep the
  // conclusion (especially returns and questions) without echoing Markdown.
  function resultBody(role,result,prose) {
    if (!result) return prose?'':'正在生成回执…'
    const plain=s=>s.replace(/[\s*`_#>~。.!！]+/gu,'') || s
    const lines=[]
    function add(title,text) {
      if (typeof text!=='string' || !text.trim()) return
      const value=text.trim()
      if (plain(prose+lines.join('\n')).includes(plain(value))) return
      lines.push(title+value)
    }
    const decision=result.kind==='return'?'退回':result.kind==='pass' && excerpt(result.reason)?'通过':''
    if (decision && !(prose+result.text).includes(decision)) lines.push(label(role)+'意见　'+decision)
    add('',result.text)
    if (!prose || result.kind==='return' || result.kind==='adjudicate') add('依据　',result.reason)
    if (result.kind==='return' && hasFindings(result.items)) add('',excerpt(result.items.map(findingText).join('\n')))
    if (result.kind==='adjudicate') add('',excerpt(result.rulings.map(rulingText).join('\n')))
    add('建议　',result.recommendation)
    if (!prose && result.kind==='submit') {
      for (const [title,paths] of [['交付　',result.paths],['删除　',result.deletedPaths]]) {
        if (Array.isArray(paths) && paths.every(path=>typeof path==='string')) add(title,excerpt(paths.join('、')))
      }
    }
    return lines.join('\n\n')
  }

  // Match only a final object, keeping offsets in the original joined text.
  // A streamed prefix is tentative. On interruption or malformed completion
  // the unmodified renderer gets the entire message back.
  function replyView(role,blocks,streaming) {
    if (!Object.hasOwn(operations,role) || !Array.isArray(blocks) || blocks.some(b=>b.kind==='tool-call')) return
    const parts=blocks.filter(b=>b.kind==='text').map(b=>b.text)
    const text=parts.join('')
    const end=text.trimEnd().replace(streaming?/`{1,3}$/u:/```$/u,'').trimEnd()
    const candidates=new Set([end.lastIndexOf('\n')+1,end.lastIndexOf('\n{')+1,0])
    // A provider may put the entire receipt in a separate final block with
    // no newline after progress. Never infer a split inside a text block.
    const last=parts.at(-1)
    if (!streaming && parts.length>1 && typeof last==='string' &&
        last.trimStart().startsWith('{') && last.trimEnd().endsWith('}')) {
      const offset=text.length-last.length
      const progress=text.slice(0,offset)
      if (progress.trim() && !/[{}\[\]]|`{3}|~{3}/u.test(progress)) candidates.add(offset)
    }
    for (const index of candidates) {
      const json=end.slice(index).trimStart().replace(/^```(?:json)?\s*/iu,'')
      if (!json.startsWith('{')) continue
      let result
      try { result=JSON.parse(json) } catch {
        if (!streaming || /\}\s*\n/u.test(json) ||
            !/^\{\s*(?:"(?:kind|text|reason|recommendation|paths|deletedPaths|items|rulings|returnId)"\s*:|"?\w*"?\s*$)/u.test(json)) continue
      }
      if (result) {
        const allowed=operations[role].includes(result.kind) ||
          result.kind==='question' && !Object.hasOwn(modes,role) ||
          result.kind==='return' && ['review','accept'].includes(role)
        if (!allowed || !excerpt(result.text)) return
        if (result.kind==='adjudicate' && (!Array.isArray(result.rulings) || !result.rulings.length ||
            !result.rulings.every(r=>excerpt(r?.id) && excerpt(r.reason) &&
              (['dismiss','hold'].includes(r.decision) || r.decision==='adopt' && excerpt(r.instruction))))) return
      }
      const prefix=text.slice(0,index)
      const fence=/(?:^|\n)[ \t]*```(?:json)?[ \t]*\r?\n\s*$/iu.exec(prefix)
      // A preceding code sample's closing fence belongs to the prose.
      const wrapped=fence && (prefix.match(/^[ \t]*```/gmu)??[]).length%2===1
      const cut=wrapped ? prefix.indexOf('```',fence.index) : index
      const prose=text.slice(0,cut).trimEnd()
      let remaining=prose.length
      const visible=blocks.flatMap(block=>{
        if (block.kind!=='text') return [block]
        if (!remaining) return []
        const value=block.text.slice(0,remaining)
        remaining-=value.length
        return [value===block.text?block:{...block,text:value}]
      })
      return {blocks:visible,raw:text.slice(cut),body:resultBody(role,result,prose)}
    }
  }

  // A receipt's readable text belongs to the winning Markdown renderer.
  // Retain the original step, actions and text source for raw copy/expansion.
  function projectedBlocks(reply) {
    return reply.body ? [...reply.blocks,{kind:'text',text:reply.body}] : reply.blocks
  }

  function factory(require) {
    const {createElement:h,Fragment,useState,useEffect,useLayoutEffect,useRef,useMemo,useSyncExternalStore} = require('react')
    const protocolStyle={fontSize:'var(--dsh-content-font-size-secondary, 13px)',lineHeight:1.6,
      color:'var(--dsw-alias-label-secondary, inherit)',marginTop:6,minWidth:0,maxWidth:'100%'}
    const bodyStyle={display:'block',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}
    function Protocol({summary,children}) {
      const [open,setOpen]=useState(false)
      return h('details',{style:protocolStyle,onToggle:e=>setOpen(e.currentTarget.open)},
        h('summary',{style:{cursor:'pointer',width:'fit-content',opacity:.8}},summary),
        open && h('span',{style:{...bodyStyle,maxHeight:'45vh',overflow:'auto',fontFamily:'ui-monospace,monospace',
          background:'color-mix(in srgb,currentColor 5%,transparent)',padding:10,borderRadius:8,marginTop:5}},children))
    }
    function taskOf(input) {
      if (input?.source?.kind==='user' && input.content?.length===1 && input.content[0].type==='text')
        return taskView(input.content[0].text)
    }
    function Task({renderer,original}) {
      const {node,renderFactorySlot}=original
      const task=useMemo(()=>taskOf(node.data),[node.data])
      if (!task) return h(renderer,original)
      // Keep the native row's message (and copy/edit actions) intact. Present
      // both texts through DSH, including its masking and reference rules.
      function display(name,input,options) {
        if (name!=='conversation.chat.user.content') return renderFactorySlot(name,input,options)
        const text=[task.title,task.body].filter(Boolean).join('\n')
        return h(Fragment,null,
          renderFactorySlot(name,{...input,content:{...input.content,text:task.rawInput||text}},options),
          task.rawInput && h('div',{style:{...protocolStyle,...bodyStyle}},
            task.round && '第 '+task.round+' 轮 · ',renderFactorySlot('conversation.user.text',{
              text,facts:input.facts,interactive:input.interactive,
            })),
          h(Protocol,{summary:'工作流原文',key:node.key},renderFactorySlot('conversation.user.text',{
            text:node.data.content[0].text,facts:input.facts,interactive:input.interactive,
          })))
      }
      return h(renderer,{...original,renderFactorySlot:display})
    }
    function Assistant({renderer,original}) {
      const {node,groupPart,useChat,useTurnData}=original
      const data=node.data
      // Subscribe to this turn only. A history page can materialize the reply
      // before the prompt. No renderer mount order or network lookup is needed.
      const users=useChat(snapshot=>snapshot.nodes.turnDataSource(data.turn,'user'))
      const inputs=useSyncExternalStore(users.subscribe,users.getSnapshot)
      const role=useMemo(()=>inputs.length===1 && taskOf(inputs[0])?.role,[inputs])
      const tail=useTurnData('turn-tail')
      const reply=role && groupPart!=='reasoning' && data.status!=='interrupted' &&
        (!tail || tail.closing?.finalNode?.seq===data.finalNode?.seq) &&
        replyView(role,data.blocks,data.status==='running')
      const projected=reply ? {...node,data:{...data,blocks:projectedBlocks(reply)}} : node
      return h(Fragment,null,
        h(renderer,{...original,node:projected}),
        reply && h(Protocol,{key:node.key,summary:'工作流回执'},reply.raw))
    }
    // Group only consecutive, mounted rc.4 rows. A virtual page, another
    // turn, normal tool, failure or text node always starts a new group.
    // Keep the original renderer and native controls in their own slots.
    const lists=new WeakMap(),knownInputs=new WeakMap()
    function attachTool(element,type,turn,update){
      const row=element.closest('[data-chat-flow-kind="tool-call"]')
      const parent=row?.parentElement
      if(!parent||row.dataset.chatTurn!==String(turn))return
      let list=lists.get(parent)
      if(!list){
        const rows=new Map()
        let pending=false
        function schedule(){
          if(pending)return
          pending=true
          queueMicrotask(()=>{
            pending=false
            if(!rows.size)return
            let group=[]
            function flush(){
              if(!group.length)return
              const reads=group.filter(r=>r.type==='read').length
              const summary=[reads<group.length&&'协作调用 '+(group.length-reads)+' 次',reads&&'只读查询 '+reads+' 次']
                .filter(Boolean).join(' · ')
              const open=group.some(r=>r.open)
              const members=group
              const toggle=()=>{for(const item of members)item.open=!open;schedule()}
              for(const item of members){
                item.open=open
                const title=item===members[0]?summary:''
                item.toggle=toggle
                if(item.displayed?.title===title&&item.displayed.open===open)continue
                item.displayed={title,open,toggle:()=>item.toggle()}
                item.update(item.displayed)
              }
              group=[]
            }
            for(const child of parent.children){
              const current=rows.get(child)
              if(!current||group.length&&current.turn!==group[0].turn)flush()
              if(current)group.push(current)
            }
            flush()
          })
        }
        const observer=new MutationObserver(schedule)
        observer.observe(parent,{childList:true})
        lists.set(parent,list={rows,schedule,observer})
      }
      const item={type,turn,update,open:false}
      list.rows.set(row,item)
      list.schedule()
      return ()=>{
        if(list.rows.get(row)===item)list.rows.delete(row)
        if(list.rows.size)return list.schedule()
        list.observer.disconnect()
        lists.delete(parent)
      }
    }
    function ToolRows({type,turn,children}){
      const marker=useRef(null)
      const [group,setGroup]=useState(null)
      useLayoutEffect(()=>attachTool(marker.current,type,turn,setGroup),[type,turn])
      const folded=group&&!group.open&&!group.title
      return h('div',{ref:marker,hidden:!!folded,'data-workflow-folded':folded||undefined},
        group?.title&&h(Fragment,null,
          h('style',null,'[data-chat-flow-kind="tool-call"]:has([data-workflow-folded]){display:none}'),
          h('button',{type:'button','aria-expanded':group.open,onClick:group.toggle,
            title:'原生记录的参数为空对象。展开查看原始调用与操作。',
            style:{...protocolStyle,margin:0,cursor:'pointer',background:'none',border:0,padding:'4px 0',textAlign:'start'}},
          (group.open?'▾ ':'▸ ')+group.title)),
        h('div',{hidden:!!group&&!group.open},children))
    }
    function TurnTools({original,type,turn,children}){
      const users=original.useChat(snapshot=>snapshot.nodes.turnDataSource(turn,'user'))
      const inputs=useSyncExternalStore(users.subscribe,users.getSnapshot)
      const input=inputs.length===1&&inputs[0]
      if(!input||typeof input!=='object')return children
      if(!knownInputs.has(input))knownInputs.set(input,!!taskOf(input))
      return knownInputs.get(input)?h(ToolRows,{type,turn},children):children
    }
    function Tool({renderer,original}){
      const {node,useChat}=original
      const root=node.data?.root,turn=node.location?.turn?.turn
      const native=h(renderer,original)
      if(!Number.isSafeInteger(turn)||!useChat||root?.kind!=='tool-result'||root.isError!==false||
        root.error||root.meta?.stopped||root.subCalls?.length||typeof root.call?.argsRaw!=='string'||
        !/^\s*\{\s*\}\s*$/u.test(root.call.argsRaw))return native
      const type=({'dsh_collaboration.dsh_collaborate':'collab',
        'dsh_plan_readonly.read_only_command':'read',__proto__:null})[root.call.name]
      if(!type||root.name!==root.call.name)return native
      return h(TurnTools,{key:node.key,original,type,turn},native)
    }
    // rc.4 only grants a component access to its declared child slots. Mirror
    // the selected renderer's actions, reasoning and images under our own names.
    function follow(slots,name,select,mount) {
      const active=new Map()
      let syncing=false
      function sync() {
        if (syncing) return
        syncing=true
        try {
          const next=select(slots.entries(name))
          for (const [entry,off] of active) if (!next.includes(entry)) { active.delete(entry);off() }
          for (const entry of next) if (!active.has(entry)) active.set(entry,mount(entry))
        } finally { syncing=false }
      }
      const unsubscribe=slots.subscribe(name,sync)
      const stop=()=>{unsubscribe();for (const off of active.values()) off();active.clear()}
      try { sync() } catch (e) { stop();throw e }
      return stop
    }
    function installMessages(slots,key,View) {
      const name='conversation.chat.node'
      // Codingns may register after the native node or replace its renderer
      // when translation is enabled. Always delegate to the current winner.
      const priority=-110
      return slots.inject(name,()=>follow(slots,name,
        entries=>entries.filter(e=>e.options.key===key && (e.options.priority??0)>priority).slice(0,1),
        entry=>{
          const {inject,locale,store,children}=entry
          const aliases=Object.fromEntries(Object.entries(children??{}).map(([key,spec])=>[kind+'.'+key,spec]))
          const off=slots.register({name,key,priority,inject,locale,store,children:aliases},props=>{
            const original={...props}
            for (const method of ['renderSlot','renderSlotChain']) {
              if (children && props[method]) original[method]=(slot,...args)=>props[method](kind+'.'+slot,...args)
            }
            return h(View,{renderer:entry.component,original})
          })
          const remove=[off]
          const stop=()=>{for (const dispose of remove.splice(0).reverse()) dispose()}
          try {
            for (const key of Object.keys(children??{})) {
              remove.push(follow(slots,key,entries=>entries,child=>slots.register({
                name:kind+'.'+key,...child.options,inject:child.inject,locale:child.locale,store:child.store,select:child.select,
              },child.component)))
            }
          } catch (e) { stop();throw e }
          return stop
        }))
    }
    function apply(ctx) {
      if (ctx.slots.entries && ctx.slots.subscribe) {
        installMessages(ctx.slots,'user',Task)
        installMessages(ctx.slots,'assistant-step',Assistant)
        installMessages(ctx.slots,'tool-call',Tool)
      }
      ctx.inject(['sidebarRight','sidebarRightTabs','workspaces','sessions','inputTriggers'],scope=>{
        const channels=new Map()
        const accent='light-dark(#087a6a,#70d9c4)'
        const line='1px solid color-mix(in srgb,currentColor 14%,transparent)'
        const strip={display:'flex',flexWrap:'wrap',alignItems:'center',gap:6,minWidth:0}
        const spread={...strip,justifyContent:'space-between'}
        const muted={fontSize:uiFont(12),opacity:.72}
        const messageStyle={whiteSpace:'pre-wrap',overflowWrap:'anywhere',margin:'5px 0'}
        const actionStyle={border:line,borderRadius:8,color:'inherit',background:'transparent',
          cursor:'pointer',font:'inherit',fontSize:uiFont(12),lineHeight:1.5,padding:'4px 8px',
          maxWidth:'100%',overflowWrap:'anywhere'}
        const states={...status,preparing:'设计排队中',designing:'设计中',revising:'设计修改中',finishing:'等待原生回合结束',
          'awaiting-decision':'等待总师审批',approved:'已批准待实施',implementing:'实施中','recheck-required':'待独立复核',approval:'待审批',question:'待回答',other:'待输入',pending:'待执行',running:'进行中',waiting:'待答复',decision:'待裁决',
          'repair-required':'待修复',repairing:'修复中',released:'裁定放行',reported:'已回报',
          delivered:'已送达',answered:'已答复',passed:'通过',returned:'已退回',unknown:'待核对',
          claimed:'投递中',stale:'已失效',completed:'已完成',cancelled:'已取消',paused:'已暂停',blocked:'受阻',
          failed:'失败',queued:'已排队',stopping:'停止中'}
        const phaseOf=s=>states[s]||s
        const workerState=d=>d.design?.status?phaseOf(d.design.status):d.result?.verdict==='return'?'已退回':d.result?.verdict==='pass'?'通过':phaseOf(d.phase)
        const events={submit_plan:'提交方案',decide_plan:'技术裁决',request_plan:'申请重新设计',adjust_run:'调整后续计划',native_wait:'等待原生输入',native_resume:'原生执行已恢复',created:'开始本轮',worker_created:'建立协作者会话',native_end:'原生回合结束',dispatch:'派工',
          open_worker:'准备协作者',claim:'领取请求',accepted:'原生会话已接收',observed:'原生会话已接收',
          reconciled:'已核对原生回执',delivery_issue:'投递异常',create_run:'选定流程',create_task:'增加任务',
          update_task:'更新任务',ask:'请示',reply:'答复',report_blocker:'阻塞',complete:'协作者回报',
          send:'消息',record_decision:'裁决',submit_patch:'提交补丁',finish:'结清本轮',result_read:'已读取结果',
          messages_claimed:'收件箱派送',control:'运行控制',recover_worker:'恢复协作者',user_input:'用户介入'}
        const labelRole=b=>b?[b.model,b.effort].filter(Boolean).join(' · '):''
        const block=(value,key)=>value&&h('div',{style:messageStyle,key},value)
        const tool=(label,fn,disabled=false,highlight=false)=>h('button',{type:'button',key:label,
          style:{...actionStyle,color:highlight?accent:'inherit',opacity:disabled?.55:1},disabled,onClick:fn},label)
        const fold=(label,body,key=label)=>h('details',{key,style:{padding:'7px 0'}},
          h('summary',{style:{cursor:'pointer',fontSize:uiFont(13)}},label),body)
        const buttonGroup=(...children)=>h('div',{style:strip},...children)
        // The composer can mount before a remote Guest restores its workspace.
        // Subscribe to the unique membership, never infer a role from a title.
        function useWorkspace(sessionId){
          const list=scope.get('workspaces').list
          // WorkspaceSource.subscribe reads its model's listener set via this.
          const subscribe=useMemo(()=>listener=>list.subscribe(listener),[list])
          return useSyncExternalStore(subscribe,()=>workspace(scope,sessionId))
        }
        function channel(sessionId){
          const workspaceId=workspace(scope,sessionId)
          if(!workspaceId)throw Error('请先打开所属项目会话。')
          const key=JSON.stringify([workspaceId,sessionId])
          if(!channels.has(key))channels.set(key,teamChannel(scope,workspaceId,sessionId))
          return channels.get(key)
        }
        function show(id){scope.sidebarRight.openTabIn(id,kind)}
        const active=id=>[...document.querySelectorAll('[data-conversation-session]')].some(
          node=>node.dataset.conversationSession===id&&node.getClientRects().length)
        let navigation=0
        async function jump(route,to){
          if(route.getSnapshot().opening)return
          const from=route.params.sessionId
          const n=++navigation
          route.publish({opening:n,error:''})
          const timeout=setTimeout(()=>{
            if(n===navigation&&route.valid()&&active(from)){
              navigation++
              route.publish({opening:false,error:'目标窗口未及时打开，请核对项目连接后重试。'})
            }else if(route.getSnapshot().opening===n)route.publish({opening:false})
          },12000)
          try{
            await openTask(scope,from,to,()=>n===navigation&&route.valid()&&active(from))
          }catch(e){if(n===navigation&&route.valid())route.publish({error:e.message})}
          finally{clearTimeout(timeout);if(route.getSnapshot().opening===n)route.publish({opening:false})}
        }
        function useRoute(route){
          const view=useSyncExternalStore(route.subscribe,route.getSnapshot)
          const live=view.run&&!closed(view.run)
          const [stale,mark]=useState(false)
          useEffect(()=>{
            mark(false)
            if(!view.syncedAt||!view.binding)return
            const deadline=setTimeout(()=>mark(true),Math.max(0,view.syncedAt+12000-Date.now()))
            return ()=>clearTimeout(deadline)
          },[route,view.syncedAt,!!view.binding])
          useEffect(()=>{
            let mounted=true,handle
            const sync=event=>{
              if(!mounted||!route.valid())return
              clearTimeout(handle)
              // Embedded views can miss visibilitychange. Read once on mount
              // and keep a low-frequency check for bindings made in another view.
              if(!document.hidden||!route.getSnapshot().syncedAt||event?.type==='focus'||
                  (view.binding&&active(route.params.sessionId)))
                void route.refresh(!!event)
              const delay=view.binding||view.offline ? (live?1600:4300) : 30000
              handle=setTimeout(sync,delay)
            }
            sync()
            document.addEventListener('visibilitychange',sync)
            window.addEventListener('focus',sync)
            window.addEventListener('pageshow',sync)
            document.addEventListener('resume',sync)
            return ()=>{mounted=false;clearTimeout(handle)
              window.removeEventListener('pageshow',sync);document.removeEventListener('resume',sync)
              document.removeEventListener('visibilitychange',sync);window.removeEventListener('focus',sync)}
          },[route,!!view.binding,!!live,!!view.offline])
          return {...view,stale}
        }
        function Setup({sessionId,input}){
          const owner=useWorkspace(sessionId)
          if(input?.claim?.name!==command||!owner)return null
          return h(Options,{sessionId,route:channel(sessionId),input})
        }
        function Options({sessionId,route,input}){
          const {busy,pending,mode,commandError}=useSyncExternalStore(route.subscribe,route.getSnapshot)
          const explicit=fromText(input.draft)
          const chosen=explicit||mode
          useEffect(()=>()=>{if(!route.getSnapshot().pending)route.publish({mode:'architect',commandError:null})},[route])
          return h('div',{style:{...strip,padding:'6px 9px',fontSize:uiFont(12)}},
            h('select',{'aria-label':'主控模式',value:chosen,disabled:busy||!!pending||!!explicit,style:actionStyle,
              onChange:e=>route.publish({mode:e.target.value})},
              ...Object.entries(modes).map(([id,name])=>h('option',{key:id,value:id},name))),
            h('span',{style:{flex:'1 1 110px'}},busy?'正在发送…':pending?'上次发送未确认，原文重试可核对。':
              chosen==='dispatcher'?'只读调度 · 沿用当前模型':'总师 · 沿用当前模型与权限'),
            tool('工作台',()=>show(sessionId),false,true),
            !busy&&commandError&&commandError.draftRev===input.draftRev&&
              h('div',{role:'alert',style:{...messageStyle,flex:'1 1 100%',color:'light-dark(#a03915,#ffba9b)'}},commandError.text))
        }
        function Monitor({sessionId}){
          if(!useWorkspace(sessionId))return null
          return h(Indicator,{sessionId,route:channel(sessionId)})
        }
        const settledFollowUp=r=>r.phase==='completed'&&!r.reason&&!r.lastVerification?.missingAnswer&&
          !r.outbox?.length&&!r.messages?.some(m=>['pending','waiting','claimed'].includes(m.state))
        function Indicator({sessionId,route}){
          const {binding,run,displayRun,offline,stale,nativeSending,refreshing}=useRoute(route)
          useEffect(()=>{
            if(!binding)return
            try{return watchSend(inputOf(scope,sessionId).shell,route)}catch{}
          },[sessionId,route,!!binding])
          if(!binding||!run)return null
          const worker=run.dispatches?.find(d=>d.id===binding.dispatch)
          const shown=displayRun&&settledFollowUp(run)?displayRun:run
          const name=worker?.title||shown.title||modes[shown.mode]
          const state=offline||stale?'未同步':nativeSending?'正在发送':refreshing&&closed(run)?'正在同步':
            nativeWaitLabel(run,sessionId)||(worker?workerState(worker):phaseOf(run.phase))
          const goals=worker?[]:(shown.tasks||[]).filter(t=>t.counted)
          const progress=goals.length?' '+goals.filter(t=>t.status==='completed').length+'/'+goals.length:''
          const restricted=!offline&&!closed(run)&&(worker?!['completed','cancelled','failed'].includes(worker.phase)&&
            (worker.commit||worker.readOnly):run.mode==='dispatcher')
          const limit=restricted?(worker?.commit?'仅限指定补丁':worker?.design?.mode==='plan'?'Plan 只读':'本轮只读'):''
          const plan=worker?.design?.mode==='plan'&&!offline&&!closed(run)
          const hint=plan?'。原生 Plan 已生效，只能读取项目。窗口显示的基础权限在方案获批并退出 Plan 后才适用。':
            limit?'。本次工作流'+(worker?.commit?'仅允许提交已核对的补丁。':'仅限读取项目，窗口的基础权限设置保持不变。'):''
          return h('button',{type:'button',title:'打开工作流 · 第 '+shown.round+' 轮 · '+state+hint,
            'aria-label':name+' · '+state+progress,'aria-description':plan?hint.slice(1):limit||undefined,
            onClick:()=>show(sessionId),style:{...actionStyle,border:0,maxWidth:'100%',color:accent}},
            name+' · '+state+progress,limit&&h('span',{style:{marginInlineStart:5,fontWeight:600}},limit),
            plan&&h('span',{style:{...muted,marginInlineStart:4}},'基础写权限未生效'))
        }
        function Control({route,view}){
          const {run:r,busy,offline,stale,nativeSending}=view
          const [confirm,setConfirm]=useState('')
          const action=(title,command,extra={},danger=false)=>{
            const id=command+(extra.requestId||'')
            return tool(confirm===id?'确认'+title:title,()=>{
              if(danger&&confirm!==id){setConfirm(id);return}
              setConfirm('')
              void route.control(command,extra)
            },busy||offline||stale||nativeSending,command==='resume')
          }
          return buttonGroup(
            r.phase==='running'&&action(r.outbox.some(checkingReceipt)?'暂停自动恢复':'暂停','pause'),
            ['blocked','paused'].includes(r.phase)&&!r.outbox.some(o=>o.phase==='unknown'&&!checkingReceipt(o))&&action('继续','resume'),
            !closed(r)&&r.phase!=='stopping'&&action('停止本轮','stop',{},true),
            closed(r)&&action('退出工作流模式','exit'),
            ...r.outbox.filter(o=>o.phase==='unknown').map(o=>h('div',{key:o.id,style:messageStyle},
              h('div',{role:'status'},r.dispatches.find(d=>d.id===o.dispatchId)?.title||r.title,' · ',receiptLabel(r,o)),
              buttonGroup(action(checkingReceipt(o)?'立即核对':'重新核对','recheck',{requestId:o.id}),
                action('核对后结束本轮','closeUnknown',{requestId:o.id,confirm:true},true)))))
        }
        function DesignHistory({design}){
          if(!design)return null
          return h(Fragment,null,design.change&&block('重新设计　'+design.change),
            design.versions.map(v=>{
              const verdict=v.superseded?'收到新要求':v.decision==='approve'?'已批准':v.decision==='revise'?'已退回':'待裁决'
              const advice=v.reviews?.length?' · 独立评议 '+v.reviews.length+' 份':''
              return fold('方案第 '+v.revision+' 版 · '+verdict+advice,h(Fragment,null,
                v.verified&&h('div',{style:muted},'已核实原生 Plan 回合'),
                block(v.plan),v.reason&&block('总师决定　'+v.reason)),v.revision)
            }))
        }
        function TaskCard({task:t,run:r,route}){
          const jobs=r.dispatches.filter(d=>d.task===t.id)
          const reviewState=c=>c.recheck?'已修复，已交复核':c.state==='recheck-required'?(c.level==='group'?'待独立复验':'待独立复审'):
            c.state!=='repaired'?phaseOf(c.state):c.level==='group'?'已修复，未复验':'已修复，未复审'
          const primary=jobs.find(d=>d.design?.status)
          const workflow=r.skills.workflows.find(s=>s.name===r.workflow)
          const title=t.id===t.title?t.id:t.id+' · '+t.title
          return h('section',{style:{padding:'12px',border:line,borderRadius:12,margin:'9px 0'}},
            h('div',{style:spread},h('strong',null,title),h('span',{style:{color:accent}},primary?workerState(primary):phaseOf(t.status))),
            t.dependsOn?.length>0&&h('div',{style:muted},'依赖　'+t.dependsOn.join('、')),
            t.checks.map(c=>{
              const rule=workflow?.checks?.find(v=>v.id===c.rule)
              const name=r.skills.workers.find(v=>v.name===rule?.worker)?.title||c.rule
              return h('div',{key:c.dispatch,style:{...muted,marginTop:4}},(c.level==='group'?t.group+' · ':'')+name+(c.attempt>1?' · 第 '+c.attempt+' 次':'')+' · '+reviewState(c)+
                (!c.recheck&&Number.isInteger(c.repairsLeft)&&!['passed','released'].includes(c.state)?' · 剩余返工 '+c.repairsLeft+' 次':''))
            }),
            jobs.map((d,i)=>{
              const decision=r.decisions.find(v=>v.dispatch===d.id)
              const result=d.result
              const label=d.title+(d.commit?' · 提交':d.repairOf?' · 修复':d.recheckOf?' · 复核':d.reviewOf?' · 第 '+d.revision+' 版':'')
              const state=nativeWaitLabel(r,d.sessionId,d.id)||workerState(d)
              return h('div',{key:d.id,style:{borderTop:line,paddingTop:8,marginTop:8}},
                h('div',{style:spread},h('span',null,(i+1)+'. '+label+' · '+state),
                  d.sessionId&&d.sessionId!==route.params.sessionId&&tool('打开任务',()=>jump(route,d.sessionId),false,true)),
                h('div',{style:muted},[labelRole(d.binding),d.design?.mode==='plan'?'原生 Plan':'',
                  d.commit?'仅限指定补丁':d.readOnly?'只读':''].filter(Boolean).join(' · ')),
                d.design&&h(DesignHistory,{design:d.design}),
                d.reason&&block(issueText(d.reason)),
                fold('任务说明'+(result?'与结果':''),h(Fragment,null,block(d.goal),
                  result&&block(result.summary),result?.evidence?.map((e,i)=>block(e,i)),
                  result?.findings?.map(f=>block(f.id+(f.hard?'（硬性条件）':'')+'　'+f.text,f.id)))),
                decision&&fold('主控裁决 · 采纳 '+decision.accepted+' 项，驳回 '+decision.rejected+' 项',
                  decision.items.map(v=>block(v.id+' · '+(v.adopt?'采纳':'驳回')+'　'+v.reason,v.id))))
            }),
            t.patch&&fold('本地补丁 · '+t.patch.commit.slice(0,12),h(Fragment,null,
              block(t.patch.actualMessage||t.patch.message),block(t.patch.commit),block(t.patch.files.join('\n')))),
            !t.patch&&t.summary&&fold('交付摘要',block(t.summary)))
        }
        function messageText(m,job){
          const label=job?[job.task,job.title].filter(Boolean).join(' · '):''
          const human=notificationText(m)
          return h(Fragment,null,block([label,human].filter(Boolean).join(' · ')),
            human!==m.text&&h(Protocol,{summary:'查看原始协作消息'},m.text))
        }
        function Timeline({run:r}){
          const actions={plan:'待审方案',plan_decision:'方案决定',redesign:'重新设计',ask:'请示',report_blocker:'阻塞',reply:'答复',user:'用户输入',failure:'失败',
            progress:'进展',note:'补充要求',continue:'继续'}
          const notes=r.messages.filter(m=>m.kind!=='result')
          return h(Fragment,null,
            notes.length>0&&fold('协作消息 · '+notes.length,notes.map(m=>{
              const job=r.dispatches.find(d=>d.id===m.dispatch)
              return h('div',{key:m.id,style:{borderTop:line,padding:'7px 0'}},
                h('div',{style:muted},[job?.task,job?.title,actions[m.kind]||m.kind,phaseOf(m.state)].filter(Boolean).join(' · ')),
                messageText(m))
            })),
            fold('运行记录 · 第 '+r.version+' 版',r.events.slice().reverse().map(e=>
              h('div',{key:e.version,style:{...spread,padding:'3px 0',fontSize:uiFont(12)}},
                h('span',null,[e.version,events[e.type]||e.type,e.task,e.command,e.decision==='approve'?'批准':e.decision==='revise'?'退回':'',
                  e.reconciled?'已核对原生回执':'',e.status&&phaseOf(e.status)].filter(Boolean).join(' · ')),
                h('time',{style:muted},new Date(e.at).toLocaleTimeString())))),
            fold('本轮 Skill 版本',Object.entries(r.skills).flatMap(([kind,list])=>list.map(s=>
              h('div',{key:kind+s.name,style:muted},s.title+' · '+s.version+' · '+(s.digest||'').slice(0,10))))))
        }
        function Run({route,view,run:r,historical}){
          const owner=r.owner===route.params.sessionId
          const groups=[...new Set(r.tasks.map(t=>t.group))]
          const done=r.tasks.filter(t=>t.counted&&t.status==='completed').length
          const n=r.tasks.filter(t=>t.counted).length
          const flow=r.skills.workflows.find(v=>v.name===r.workflow)
          const questions=r.messages.filter(m=>['ask','report_blocker','plan'].includes(m.kind)&&!m.answeredBy&&
            !['stale','cancelled'].includes(m.state))
          return h(Fragment,null,
            h('div',{style:spread},h('strong',null,r.title+' · 第 '+r.round+' 轮'),
              h('span',{style:{color:accent}},phaseOf(r.phase))),
            h('div',{style:{...muted,marginTop:4}},[flow?.title,labelRole(r.selection)].filter(Boolean).join(' · ')),
            !closed(r)&&h('div',{style:{...strip,marginTop:6},'aria-label':'投递状态'},
              ...activityLabels(r).map(label=>h('span',{style:{...muted,border:line,padding:'1px 6px',borderRadius:6},key:label},label))),
            !closed(r)&&h('div',{style:muted},'项目树显示单次会话回合，整轮进度以工作流为准。'),
            fold('本轮指令',block(r.text)),
            r.stopAfter&&h('div',{style:muted},(r.stopReached?'已到停点　':'本轮停点　')+r.stopAfter),
            r.limits?.map(x=>{
              const rule=flow?.checks?.find(c=>c.id===x.rule)
              const label=r.skills.workers.find(w=>w.name===rule?.worker)?.title||x.rule
              return h('div',{key:x.rule+'/'+x.target,style:muted},x.target+' · '+label+'最多返工 '+x.repairs+' 次')
            }),
            r.scopeChanges?.length>0&&fold('计划调整 · '+r.scopeChanges.length+' 次',r.scopeChanges.map((c,i)=>
              h('div',{key:i,style:{borderTop:line}},block(c.reason),block('保留　'+c.kept.join('、')),
                c.deferred.length>0&&block('延期　'+c.deferred.join('、')),c.stopAfter&&block('停点　'+c.stopAfter),
                c.limits?.map(x=>block(x.target+' · '+x.rule+' 返工上限 '+x.repairs+' 次',x.rule+x.target))))),
            !owner&&tool('打开主控对话',()=>jump(route,r.owner),false,true),
            owner&&!historical&&h(Control,{route,view}),
            r.lastVerification&&h('div',{style:muted},'上次'+(r.lastVerification.manual?'手动':'自动')+'核对 · '+
              clockText(r.lastVerification.at)+' · 第 '+r.lastVerification.attempts+' 次 · '+
              (r.lastVerification.missingAnswer?'原生回合结束，未交付，已通知主控':'原生回执已确认')),
            r.reason&&block(({__proto__:null,NATIVE_PLAN_UNAVAILABLE:'当前角色的原生 Plan 服务不可用，未发送任务。请检查角色预设后继续。',
              NATIVE_PLAN_PENDING:'原生模式切换尚未结束。请等待会话空闲后继续。',
              NATIVE_PLAN_NOT_COMMITTED:'原生模式切换没有生效，任务已暂停。',
              NATIVE_PLAN_CHANGED:'原生模式与本轮要求不一致，请先核对角色窗口。',
              WORKFLOW_PLAN_ADAPTER_REQUIRED:'当前订阅插件不支持工作流中的原生 Plan，请核对安装版本。',
              NATIVE_SESSION_CHANGED:'无法确认原生会话是否延续，已暂停派发。'})[r.reason]||issueText(r.reason)),
            !historical&&r.outbox.filter(o=>o.phase==='sent'&&o.input).map(o=>{
              const job=r.dispatches.find(d=>d.id===o.dispatchId)
              const name=job?job.task+' · '+job.title:r.title
              return h('div',{key:o.id,role:'status',style:{...spread,borderLeft:'3px solid '+accent,padding:'5px 10px'}},
                h('strong',null,name+' · '+phaseOf(o.input)),
                o.sessionId===route.params.sessionId?'请在当前会话处理':
                  tool('前往处理',()=>jump(route,o.sessionId),false,true))
            }),
            questions.map(m=>h('div',{key:m.id,style:{borderLeft:'3px solid '+accent,padding:'4px 10px',marginTop:10}},
              h('strong',null,m.kind==='plan'?'等待总师审批':'待主控处理'),
              messageText(m,r.dispatches.find(d=>d.id===m.dispatch)))),
            n>0&&h('div',{style:{padding:'12px 0 4px'}},h('div',{style:spread},
              h('strong',null,'目标完成　'+done+' / '+n),h('span',{style:muted},'本地补丁 '+r.patches.length)),
              h('progress',{max:n,value:done,'aria-label':'目标完成进度',style:{width:'100%',height:6,accentColor:accent}})),
            groups.map(group=>h('div',{key:group},
              group&&h('strong',{style:{display:'block',marginTop:12}},group),
              r.tasks.filter(t=>t.group===group).map(task=>h(TaskCard,{key:task.id,task,run:r,route})))),
            r.summary&&fold('本轮总结',block(r.summary)),
            h(Timeline,{run:r}))
        }
        function Pane({sessionId}){
          if(!useWorkspace(sessionId))return h('div',{style:{fontSize:uiFont(13),padding:16}},'请先打开项目会话。')
          return h(Workbench,{key:sessionId,route:channel(sessionId)})
        }
        function Workbench({route}){
          const view=useRoute(route)
          const [past,setPast]=useState(null)
          const [history,setHistory]=useState(null)
          const [error,setError]=useState('')
          const seq=useRef(0)
          useEffect(()=>()=>{++seq.current},[])
          async function load(which,id){
            const n=++seq.current
            setError('')
            try{
              const response=await post('workflows/'+which,{...route.params,runId:id})
              if(n!==seq.current||!route.valid())return
              if(which==='list')setHistory(response)
              else if(response.run?.id===id){
                setPast(response.run)
                setHistory(null)
              }else throw Error('该轮记录不可用。')
            }catch(e){if(n===seq.current)setError(e.message)}
          }
          const back=()=>{++seq.current;setHistory(null);setPast(null);setError('');route.publish({error:''});void route.refresh(true)}
          const r=past||view.run
          // Large completed workflows need no new task cards on each live poll.
          const prior=useMemo(()=>view.displayRun&&h(Run,{key:view.displayRun.id,route,run:view.displayRun,historical:true}),
            [route,view.displayRun])
          const current=r&&h(Run,{key:r.id,route,view,run:r,historical:!!past})
          const content=!past&&prior?h(Fragment,null,
            settledFollowUp(r)?h(Control,{key:r.id,route,view}):h(Fragment,null,current,
              h('div',{style:{...muted,borderTop:line,margin:'10px 0',paddingTop:8}},'最近完成的工作流')),
            prior):current
          const action=({resume:'正在继续…',pause:'正在暂停…',stop:'正在停止…',exit:'正在退出…'})[view.command]
          const sync=view.opening?'正在打开任务…':view.nativeSending?'原生会话正在发送…':action||
            (view.busy?'等待主机确认…':view.stale?'状态可能过期，请刷新。':view.refreshing?'正在同步…':
              view.syncedAt&&'同步于 '+new Date(view.syncedAt).toLocaleTimeString())
          return h('section',{style:{fontSize:uiFont(13),lineHeight:1.6,height:'100%',minHeight:0,minWidth:0,overflow:'auto',
            padding:'0 14px 28px',overflowWrap:'anywhere',userSelect:'text',WebkitUserSelect:'text'}},
            h('header',{style:{...spread,borderBottom:line,marginBottom:13,padding:'12px 0'}},
              h('strong',{style:{fontSize:uiFont(15)}},history?'项目运行记录':past?'历史工作流':'工作流'),
              history||past?tool('返回当前会话',back):buttonGroup(tool('历史',()=>load('list')),tool('刷新',back))),
            !past&&!history&&!view.offline&&sync&&h('div',{style:{...muted,marginBottom:6}},sync),
            (error||view.error||view.offline)&&h('p',{role:'alert'},error||view.error||'未能同步 Host。请检查连接后刷新。'),
            history?h(Fragment,null,history.runs.map(row=>h('button',{key:row.id,type:'button',onClick:()=>load('team',row.id),
              style:{...actionStyle,width:'100%',marginBottom:8,textAlign:'left',fontSize:uiFont(13),overflowWrap:'anywhere'}},
              h('strong',null,row.title+' · 第 '+row.round+' 轮 · '+phaseOf(row.phase)),block(row.text.slice(0,130)),
              h('span',{style:muted},new Date(row.createdAt).toLocaleString()))),
              history.history?.length>0&&fold('早期原生会话',history.history.map(row=>h('div',{key:row.id,style:{marginBottom:10}},
                block(row.text||row.id.slice(0,6)),buttonGroup(...(row.sessions||[]).map(s=>
                  h('button',{key:s.id,type:'button',style:actionStyle,onClick:()=>jump(route,s.id)},label(s.role)||'打开')))))))
              :content||h(Fragment,null,h('strong',null,'从主对话开始'),
                block('选中 /workflow，在原输入框里写下目标。可选总师或只读调度。'),
                block('任务开始后，这里会展示进度、协作者、待决问题和执行记录。完成后直接在同一对话继续。')))
        }
        const trigger = source(scope,channel)
        function Adjacent({sessionId}) {
          const [span,set] = useState(null)
          const latest = useRef(null)
          useEffect(()=>{
            let disposed=false, composing=false, change=0
            const owns = target=>target?.closest?.('[contenteditable=true]') &&
              target.closest('[data-conversation-session]')?.dataset.conversationSession === sessionId
            const clear = ()=>{change++; latest.current=null; set(null)}
            const update = () => {
              clear()
              if (composing || !owns(document.activeElement)) return
              const seq=change
              requestAnimationFrame(()=>{
                if (disposed || seq!==change || !owns(document.activeElement)) return
                try {
                  const {shell,state}=inputOf(scope,sessionId)
                  const caret=shell.actions.captureInsertion()
                  if (state.phase!=='plain' || caret.start!==caret.end) return
                  const hit=adjacent(state.detectText??state.draft,caret.end)
                  if (!hit) return
                  latest.current={...hit,draftRev:state.draftRev}
                  set(latest.current)
                } catch {}
              })
            }
            const start = ()=>{composing=true;clear()}, end = ()=>{composing=false;update()}
            const pick = e=>{
              if (!owns(e.target) || !latest.current || e.isComposing || e.keyCode===229 || !['Enter','Tab','Escape'].includes(e.key)) return
              e.preventDefault();e.stopImmediatePropagation()
              if (e.key!=='Escape') select(latest.current)
              clear()
            }
            let off
            try { off=inputOf(scope,sessionId).shell.state.subscribe(update) } catch {}
            const listeners = [['keydown',pick],['compositionstart',start],['compositionend',end],
              ['input',update],['selectionchange',update],['blur',clear]]
            for (const [name,handler] of listeners) document.addEventListener(name,handler,true)
            return ()=>{disposed=true;off?.();for (const [name,handler] of listeners) document.removeEventListener(name,handler,true)}
          },[sessionId])
          function select(value) {
            try {trigger.onPick({session:{sessionId},span:value})}
            catch(e) {try {inputOf(scope,sessionId).shell.notify('error',e.message)}catch{}}
            latest.current=null;set(null)
          }
          return span && h('div',{role:'listbox','aria-label':'工作流命令',style:{
            position:'absolute',bottom:'100%',zIndex:102,pointerEvents:'auto',left:0,maxWidth:'100%',
          }},h('button',{type:'button',role:'option','aria-selected':true,
            onPointerDown:e=>{e.preventDefault();e.stopPropagation();select(span)},
            style:{background:'Canvas',color:'CanvasText',fontSize:uiFont(13),lineHeight:1.5,overflowWrap:'anywhere',maxWidth:'100%',padding:'10px 15px',borderRadius:10,border:'1px solid #8884',cursor:'pointer'}},
          '/' + command + '　'+commandDesc))
        }
        scope.sidebarRightTabs.register({id:kind,kind,title:()=>'工作流'})
        scope.slots.inject('sidebar.right.pane.tab',()=>scope.slots.register({
          name:'sidebar.right.pane.tab',key:kind,inject:sessionId=>({sessionId})},Pane))
        for (const [name,id,component] of [
          ['conversation.input.overlay','workflows-adjacent',Adjacent],
          ['conversation.input.dock','workflows-setup',Setup],
          ['conversation.input.left','workflows-monitor',Monitor]
        ]) scope.slots.inject(name,()=>scope.slots.register({name,id,order:21,inject:sessionId=>({sessionId})},component))
        scope.effect(()=>scope.inputTriggers.registerSource(trigger),'workflows: /' + command)
        scope.effect(()=>()=>{navigation++;channels.clear()},'workflows: session views')
      })
    }
    return {apply,inject:['slots'],[Symbol.toStringTag]:'Module'}
  }
  if (window.__ModuleLoader__) window.__ModuleLoader__.load({id:'@local/dsh-workflows',factory})
  else window.DSHWorkflows = {mount}
})()

