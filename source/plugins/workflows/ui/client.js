// DSH rc.4 browser client. The same pane can be mounted against an isolated Host.
// Never post to a model from this UI. Session membership and permissions belong to the Host.
;(() => {
  'use strict'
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
      method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(['workflows/preview','workflows/start','workflows/submit'].includes(action)?120000:20000),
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
      display:flex; height:100%; flex-direction:column; color:inherit; font:13px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
      overflow-wrap:anywhere; user-select:text; -webkit-user-select:text; container-type:inline-size;
    }
    header,footer,.row,.spread,.tools,.stats,.pick { display:flex;align-items:center;gap:8px }
    .spread,header { justify-content:space-between }
    .tools,footer,.stats,.row { flex-wrap:wrap }
    header,footer { padding:12px 16px }
    header { border-bottom:1px solid var(--line); font-size:15px; font-weight:620; }
    main { overflow:auto; min-height:0; flex:1; padding:15px 16px 24px; overscroll-behavior:contain }
    footer { border-top:1px solid var(--line); justify-content:flex-end }
    h2,h3,p,pre,ol { margin:0 }
    h2 { font-size:17px; font-weight:620; line-height:1.45 }
    h3 { margin:18px 0 8px; font-size:13px; font-weight:620 }
    h3:first-child { margin-top:0 }
    label { display:block; margin:9px 0 4px }
    small,.muted { color:var(--muted); font-size:12px; font-weight:400 }
    button,input,textarea,select { color:inherit; font:inherit; background:transparent; border:1px solid var(--line); border-radius:8px }
    button { padding:5px 11px; cursor:pointer; font-size:13px; line-height:1.55; overflow-wrap:anywhere }
    button:enabled:hover,summary:hover { background:var(--soft) }
    button:disabled,fieldset:disabled { opacity:.48; cursor:default }
    button:focus-visible,input:focus,textarea:focus,select:focus,summary:focus-visible { outline:2px solid var(--brand);outline-offset:1px }
    button.primary { background:#09695f; color:white; border-color:transparent; font-weight:550 }
    button.primary:enabled:hover { background:#07564c }
    button.plain { font-size:12px; color:var(--brand); border-color:transparent; padding:4px 5px }
    button.danger { color:var(--danger) }
    button.link { text-align:left; width:100%; padding:10px; border-radius:0; border:none; border-bottom:1px solid var(--line) }
    select,textarea,input { display:block; width:100%; padding:7px 9px; margin-top:4px }
    select option { background:Canvas; color:CanvasText }
    textarea { resize:vertical; min-height:64px }
    .pick { background:var(--soft); padding:3px; border-radius:10px; gap:3px; margin:10px 0 6px }
    .pick button { flex:1; border:none; color:var(--muted); font-weight:550 }
    .pick [aria-pressed=true] { background:Canvas; color:var(--brand); box-shadow:0 1px 3px #0002 }
    .badge { font-size:12px; font-weight:540; padding:2px 7px; background:var(--tint); color:var(--brand); border-radius:6px }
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
    summary:before { content:'›'; float:left; margin-right:7px; color:var(--muted); font-size:16px; line-height:20px }
    details[open]>summary:before { transform:rotate(90deg) }
    .inset { padding:0 12px 12px }
    .split { display:grid; grid-template-columns:1fr 1fr; gap:8px }
    .stage { padding:9px 11px; background:var(--soft); font-weight:600 }
    .task { border-top:1px solid var(--line); padding:9px 11px }
    .task.current { box-shadow:inset 3px 0 var(--brand); background:var(--tint) }
    .task button { padding:3px 5px; margin-top:5px; color:var(--brand); font-size:12px }
    .grow { flex:1 }
    .stats { font-variant-numeric:tabular-nums; color:var(--muted); margin-top:10px }
    .stats b { color:var(--brand); font-size:15px }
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
    await sessions.refresh()
    // A new task may be published to the session store before workspace membership arrives.
    for (let n=0;n<80;n++) {
      check()
      const owned=workspace(ctx,to)
      if (owned && owned!==workspaceId || spaces.list.getSnapshot().archivedSessionIds?.includes(to))
        throw Error('目标任务已归档或所属项目已变化。')
      if (owned===workspaceId && sessions.list.getSnapshot().byId?.[to]) {
        navigation.openSession(to)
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
      if (input.state.attachmentIds?.length || input.state.occurrences?.length || input.shell.draftSnapshot?.quotes?.length)
        throw Error('请先移除附件与引用，工作流使用项目内的计划文件。')
      return input
    }
    function claim(id,token='/'+command) {
      const workspaceId=workspace(ctx,id)
      return {name:command,token:token+' ',hint:'输入任务、范围和要求，回车启动工作流',attachments:false,
        async submit(args,_ctx,attachments) {
          let route, draftRev
          try {
            if (workspaceId && workspace(ctx,id)!==workspaceId) throw Error('所属项目已变化，请重新选择命令。')
            const input=inputOf(ctx,id)
            draftRev=input.state.draftRev
            route=channel(id)
            const {state,shell}=checked(id,input)
            if (attachments?.length) throw Error('请先移除附件。')
            if (!args.trim()) throw Error('请在 /workflow 后输入任务，或打开工作台。')
            // rc.4 trims matchEnter and removes a separator for args. Keep the
            // native draft itself, including line breaks and repeated spaces.
            const text=state.draft
            if (!text.trimStart().startsWith(token) ||
                text.trimStart().slice(token.length).replace(/^\s/u,'')!==args)
              throw Error('草稿已变化，请核对后重试。')
            shell.actions.persistDraft()
            const result=await route.submit(text,true)
            return {kind:'success',text:result.message}
          } catch (error) {
            // The native notice is transient. Keep this attempt's reason in
            // the command dock only while the original draft is still there.
            route?.publish({commandError:{draftRev,text:error.message}})
            return {kind:'error',text:error.message}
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
        if (envelope?.attachments) throw Error('请先移除附件，再创建工作流。')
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
  // Per-renderer, per-session state. Selecting a historical run in the pane
  // must never change the route of an input. Only the Host owns this binding.
  function leadChannel(ctx, workspaceId, sessionId, onRun) {
    const params={workspaceId,sessionId}
    const key=JSON.stringify([kind,'lead',workspaceId,sessionId])
    const listeners=new Set()
    let snapshot={draft:'',trial:false}, seq=0, reading
    try { snapshot.restoring=!!localStorage.getItem(key) } catch {}
    // A tab can reload between submitting and receiving the Host receipt.
    // Restore local text and the original request id, never replay a write
    // just because the view mounted. Only opaque run ids use localStorage.
    try {
      const saved=JSON.parse(sessionStorage.getItem(key))
      if (typeof saved?.draft==='string') snapshot.draft=saved.draft
      const args=saved?.pending?.args
      if (args?.workspaceId===workspaceId && args.sessionId===sessionId &&
          typeof args.text==='string' && /^[\da-f-]{36}$/iu.test(args.submissionId) &&
          Number.isSafeInteger(args.leadVersion) && (args.runId===null || typeof args.runId==='string') &&
          [undefined,true,'terra'].includes(args.trial)) {
        const {text,submissionId,leadVersion,runId,trial}=args
        snapshot.pending={args:{...params,text,submissionId,leadVersion,runId,trial},control:!!saved.pending.control}
        snapshot.trial=trial || false
      }
      if (snapshot.draft || snapshot.pending) snapshot.restoring=true
    } catch {}
    const valid=()=>workspace(ctx,sessionId)===workspaceId
    function publish(patch) {
      snapshot={...snapshot,...patch}
      if (Object.hasOwn(patch,'pending') || Object.hasOwn(patch,'draft')) {
        const {draft,pending}=snapshot
        try {
          if (draft || pending) sessionStorage.setItem(key,JSON.stringify({draft,pending}))
          else sessionStorage.removeItem(key)
        } catch {}
      }
      for (const fn of listeners) fn()
    }
    function receive({lead,run},patch={}) {
      if (!valid() || (lead!==null && (!lead || lead.sessionId!==sessionId || !Object.hasOwn(modes,lead.mode) ||
          !Number.isSafeInteger(lead.version) || !Number.isSafeInteger(lead.round) || lead.round!==run?.round ||
          run.execution!=='native' || !run.leadId || !Array.isArray(run.sessions) ||
          lead.runId!==run.id || run.workspaceId!==workspaceId ||
          run.ownerSessionId!==sessionId || run.mode!==lead.mode))) throw Error('工作流与当前会话不匹配，请重新核对。')
      if (lead?.archived) lead=null
      try {
        if (lead) localStorage.setItem(key,lead.runId)
        else localStorage.removeItem(key)
      } catch {}
      const exited=!lead && snapshot.pending?.args.runId!==null
      publish({lead,run:lead ? run : null,restoring:false,warning:'',
        ...(exited ? {draft:'',pending:null} : {}),...patch})
      if (lead) onRun(run)
    }
    async function refresh() {
      if (!valid() || snapshot.busy || reading===seq) return
      const request=reading=++seq
      try {
        const data=await post('workflows/lead',params)
        if (seq===request) receive(data)
      } catch (error) {
        if (seq===request && (snapshot.restoring || snapshot.lead)) publish({warning:'状态未确认。'+error.message})
      } finally { if (reading===request) reading=undefined }
    }
    async function submit(text,first=false,control=false) {
      const {busy,trial,lead,pending}=snapshot
      if (!valid() || busy) throw Error('请核对当前会话，等待上一次提交完成。')
      if (!text.trim()) throw Error('请先输入工作流指令。')
      if (!first && (!lead || snapshot.warning)) throw Error('请先刷新工作流状态。')
      const uncertain=pending?.args
      const request={...params,text,leadVersion:lead?.version??0,runId:lead?.runId??null,...(first && trial ? {trial} : {})}
      if (uncertain && (text!==uncertain.text || request.trial!==uncertain.trial))
        throw Error('上次提交尚未确认，请先用原文重试。')
      const args=uncertain ?? {...request,submissionId:submissionId()}
      seq++
      publish({busy:true,pending:pending??{args,control},error:'',message:'',commandError:null})
      try {
        let result
        try { result=await post('workflows/submit',args) }
        catch (error) {
          if (error.name!=='TimeoutError' || !valid()) throw error
          result=await post('workflows/submit',args)
        }
        if (result.kind!=='exit' && !result.lead) throw Error('工作流尚未确认。')
        receive(result,{message:result.message,pending:null,trial:false,...(control ? {} : {draft:''})})
        return result
      } catch (error) {
        publish({error:error.message,...(error.rejected ? {pending:null} : {})})
        if (error.rejected && lead) queueMicrotask(refresh)
        throw error
      } finally { publish({busy:false}) }
    }
    async function retry() {
      const {pending,draft}=snapshot
      if (!pending || !snapshot.lead) return
      const {args,control}=pending
      const first=args.runId===null
      const result=await submit(args.text,first,control || draft!==args.text)
      // If the first response was lost and a reload restored its native chip,
      // only remove the exact draft whose receipt the Host just confirmed.
      if (first && valid()) {
        const {scope,shell,state}=inputOf(ctx,sessionId)
        if (state.draft===args.text && ['plain','claimed'].includes(state.phase) &&
            !state.attachmentIds?.length && !state.occurrences?.length && !shell.draftSnapshot?.quotes?.length &&
            scope.bail(scope,'slash/input-consume-token',{guard:{kind:'bare-token',token:args.text.trim()}}))
          shell.actions.persistDraft()
      }
      return result
    }
    return {getSnapshot:()=>snapshot,subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
      refresh,submit,retry,publish,key}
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
    if (value.startsWith('本次任务说明 · ') && lines.at(-1).startsWith('完成时请实际调用 dsh_collaborate')) {
      let order
      try {order=JSON.parse(lines.at(-3))} catch {return}
      if (!uuid(order?.run) || !uuid(order.dispatch) || typeof order.worker!=='string' ||
          typeof order.goal!=='string' || lines[0]!=='本次任务说明 · '+order.title) return
      return {title:lines[0],body:[order.goal,order.scope,order.plan&&'计划文件　'+order.plan,
        ...(order.repair||[]).map(row=>row.id+'　'+row.text),order.rights].filter(Boolean).join('\n')}
    }
    if (value.startsWith('工作流消息 · ') && lines[1]?.startsWith('以下为同一轮的引用数据。')) {
      let rows
      try {rows=lines.slice(2,-1).map(line=>JSON.parse(line))} catch {return}
      if (!rows.length || rows.some(row=>!uuid(row?.id)||typeof row.text!=='string')) return
      return {title:lines[0],body:rows.map(row=>[row.task,row.worker,row.text].filter(Boolean).join(' · ')).join('\n')}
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
    const {createElement:h,Fragment,useState,useEffect,useRef,useMemo,useSyncExternalStore} = require('react')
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
      }
      ctx.inject(['sidebarRight','sidebarRightTabs','workspaces','sessions','inputTriggers'],scope=>{
        const inputs = new Map(), opened = new Map(), caches = new Map(), monitors = new Map(), channels = new Map()
        function channel(id) {
          const workspaceId=workspace(scope,id)
          if (!workspaceId) throw Error('未确认会话所属项目。')
          const key=JSON.stringify([workspaceId,id])
          if (!channels.has(key)) channels.set(key,leadChannel(scope,workspaceId,id,run=>update(id,run)))
          return channels.get(key)
        }
        function show(id,text='',runId='') {
          const pending = {text,runId}
          inputs.set(id,pending)
          scope.sidebarRight.openTabIn(id,kind)
          opened.get(id)?.()
        }
        function update(id,run) {
          if (!belongs(run,id)) return
          const targets = new Set([id])
          if (run.execution==='native') {
            targets.add(run.ownerSessionId)
            for (const session of run.sessions) targets.add(session.id)
          }
          // Only opaque hints are cached. Looking up or controlling any task still
          // requires the original workspace, Host membership and a fresh version.
          for (const target of targets) {
            if (!target) continue
            // A shared lead window can belong to multiple historical runs.
            if (target===run.ownerSessionId && run.leadId &&
                channels.get(JSON.stringify([run.workspaceId,target]))?.getSnapshot().lead?.runId!==run.id) continue
            try {
              const key=JSON.stringify([kind,run.workspaceId,target])
              if (!closed(run) || assigned(run,target)) localStorage.setItem(key,run.id)
              else if (localStorage.getItem(key)===run.id) localStorage.removeItem(key)
            } catch {}
            monitors.get(target)?.(run)
          }
        }
        const active = id=>[...document.querySelectorAll('[data-conversation-session]')].some(
          node=>node.dataset.conversationSession===id && node.getClientRects().length)
        let navigation=0
        async function jump(from,to,runId,valid) {
          const sequence=++navigation
          const current=()=>sequence===navigation && valid() && active(from)
          await openTask(scope,from,to,current)
          // rc.4 adopts a per-session right panel after navigation. Wait until the
          // requested conversation is visible. Never force a switch on polling.
          for (let n=0;n<80 && sequence===navigation;n++) {
            if (active(to)) {
              show(to,'',runId)
              return
            }
            await new Promise(resolve=>setTimeout(resolve,100))
          }
        }
        function Pane({sessionId}) {
          const ref = useRef(null)
          useEffect(()=>{
            const workspaceId = workspace(scope,sessionId)
            if (!workspaceId) {
              ref.current.textContent='工作区未就绪，请重新打开工作流。'
              return
            }
            const key = JSON.stringify([workspaceId,sessionId])
            if (!caches.has(key)) caches.set(key,{})
            const valid = () => workspace(scope,sessionId)===workspaceId
            const pending = inputs.get(sessionId)
            inputs.delete(sessionId)
            const pane = mount(ref.current,{
              workspaceId,sessionId,valid,cache:caches.get(key),discover:true,...pending,
              current:()=>channels.get(key)?.getSnapshot().lead?.runId,
              onRun:run=>update(sessionId,run),
              openSession:(id,runId,stillHere)=>jump(sessionId,id,runId,()=>valid() && stillHere())
            })
            opened.set(sessionId,()=>{
              const next = inputs.get(sessionId)
              if (!next) {
                void pane.refresh(true)
                return
              }
              inputs.delete(sessionId)
              void pane.open(next.text,next.runId)
            })
            return ()=>{opened.delete(sessionId);pane.destroy()}
          },[sessionId])
          return h('div',{ref,style:{height:'100%',width:'100%',minHeight:0,minWidth:0}})
        }
        const toolsStyle={display:'flex',alignItems:'center',flexWrap:'wrap',gap:6,fontSize:12,lineHeight:1.5}
        const actionStyle={border:'1px solid color-mix(in srgb,currentColor 16%,transparent)',borderRadius:9,
          color:'inherit',background:'transparent',cursor:'pointer',font:'inherit',padding:'4px 9px'}
        function Setup({sessionId,input}) {
          if (input?.claim?.name!==command || !workspace(scope,sessionId)) return null
          return h(Options,{sessionId,route:channel(sessionId),input})
        }
        function Options({sessionId,route,input}) {
          const {trial,busy,pending,commandError}=useSyncExternalStore(route.subscribe,route.getSnapshot)
          useEffect(()=>()=>{if (!route.getSnapshot().pending) route.publish({trial:false,commandError:null})},[route])
          const dispatcher=/(?:调度员?|经理)模式|dispatcher-led/iu.test(input.draft)
          return h('div',{style:{...toolsStyle,padding:'6px 10px'}},
            h('span',{style:{flex:'1 1 160px'}},busy?'正在提交工作流…':pending?'上次提交未确认，请用原文重试。':trial ? '仅本次隔离验收' :
              dispatcher?'调度模式 · 默认 DeepSeek V4.1 Flash max':'总师模式 · 沿用当前会话模型'),
            h('button',{type:'button',style:actionStyle,disabled:busy,onClick:()=>show(sessionId,input.draft)},'工作台'),
            h('select',{'aria-label':'工作流验收预设',value:String(trial),disabled:busy||!!pending,style:{...actionStyle,maxWidth:'100%'},
              onChange:e=>route.publish({trial:e.target.value==='terra'?'terra':e.target.value==='true',commandError:null})},
              h('option',{value:'false'},'日常配置'),
              h('option',{value:'true'},'仅本次 · Hydrogen / Terra low'),
              h('option',{value:'terra'},'仅本次 · 全角色 Terra low')),
            !busy && commandError && commandError.draftRev===input.draftRev &&
              h('div',{role:'alert',style:{flex:'1 1 100%',minWidth:0,maxHeight:'18vh',overflow:'auto',
                whiteSpace:'pre-wrap',overflowWrap:'anywhere',userSelect:'text',
                color:'light-dark(#a03915,#ffba9b)'}},commandError.text))
        }
        function LeadComposer({sessionId,matched:route}) {
          const {lead,run,draft,busy,pending,message,error,warning}=useSyncExternalStore(route.subscribe,route.getSnapshot)
          const [cancelRun,confirmCancel]=useState('')
          const editor=useRef(null)
          const waiting=busy || !lead || !!warning || !!pending
          const fail=e=>route.publish({error:e.message})
          // The native /btw plugin owns the sidebar and its independent draft.
          // Focus only that tab, without sending through the hidden composer.
          const sideChat=()=>{
            const side='dsh-history-snapshot'
            if (!workspace(scope,sessionId) || channel(sessionId)!==route ||
                !scope.slots.entries('sidebar.right.pane.tab').some(e=>e.options.key===side))
              throw Error('当前窗口尚未加载侧聊。')
            scope.sidebarRight.openTabIn(sessionId,side)
            window.dispatchEvent(new CustomEvent('dsh-btw-open',{detail:sessionId}))
          }
          const done=result=>{
            if (result?.kind==='exit') inputOf(scope,sessionId).shell.notify('info',result.message)
            opened.get(sessionId)?.()
          }
          const submit=(text,control=false)=>{
            if (waiting || !text.trim()) return
            const line=text.trim()
            if (/^\/btw(?:\s|$)/iu.test(line)) {
              try {
                sideChat()
                if (line.length===4) route.publish({draft:'',error:''})
                else route.publish({message:'请在侧聊输入框提问。原文已保留，未发送。'})
              } catch (e) { fail(e) }
              return
            }
            if (line.startsWith('/') && !tokenOf(line)) return fail(Error('工作流模式下仅支持 /workflow 和 /btw。'))
            void route.submit(text,false,control).then(done).catch(fail)
          }
          const action=(name,click,disabled=busy,style={})=>h('button',{type:'button',disabled,
            style:{...actionStyle,...style,opacity:disabled ? .6 : 1},onClick:click},name)
          const chat=lead?.chat, current=run?.current
          const role=run?.roles?.[lead?.mode]
          const status=lead ? [lead.trial && '隔离验收','第 '+lead.round+' 轮',phase(run.phase),
            !closed(run) && current && actionTitle(current),role?.model,role?.effort].filter(Boolean).join(' · ') : '正在恢复工作流…'
          const showRun=()=>show(sessionId,'',lead.runId)
          const active=run && ['running','waiting','paused'].includes(run.phase)
          const supplement=()=>{
            if (!/^补充要求/u.test(draft)) route.publish({draft:'补充要求　'+draft})
            editor.current?.focus()
          }
          return h('section',{'aria-label':'工作流模式',style:{border:actionStyle.border,borderRadius:18,
            padding:'10px 14px',minWidth:0,overflowWrap:'anywhere',fontSize:13,lineHeight:1.5}},
            h('div',{style:toolsStyle},
              lead && h('strong',{style:{borderRadius:6,padding:'3px 8px',color:'light-dark(#08695f,#71dec8)',
                background:'light-dark(#dbf4ec,#143d38)'}},modes[lead.mode]),
              h('span',{style:{flex:'1 1 130px'}},status),
              lead && action('工作台',showRun,false),
              lead && action('/btw 侧聊',()=>{try { sideChat() } catch (e) { fail(e) }},false),
              action('刷新',route.refresh)),
            pending && !busy && lead && h('div',{style:toolsStyle},
              h('span',null,'上次提交未确认'),action('按原文重试',()=>void route.retry().then(done).catch(fail),!!warning),
              h('details',null,h('summary',null,'查看原文'),h('div',{style:{...bodyStyle,maxHeight:'16vh',overflow:'auto'}},pending.args.text))),
            run?.reason && ['blocked','waiting','paused'].includes(run.phase) && h('div',{role:'status'},run.reason),
            chat && h('div',{role:'status'},'讨论 · '+({queued:'排队中',sent:'已发送',unknown:'状态未确认'}[chat.phase]||chat.phase),
              chat.reason && '　'+chat.reason),
            (error||warning||message) && h('div',{role:error||warning?'alert':'status',style:{
              paddingTop:4,maxHeight:'18vh',overflow:'auto',whiteSpace:'pre-wrap',userSelect:'text',
              color:error||warning?'light-dark(#a03915,#ffba9b)':'inherit'}},error||warning||message),
            h('textarea',{ref:editor,'aria-label':'工作流指令',value:draft,readOnly:busy,rows:2,
              placeholder:run && closed(run)?'输入下一轮任务，或向'+label(run.mode)+'提问':'发送指令或询问进展，Shift + Enter 换行',
              style:{boxSizing:'border-box',width:'100%',display:'block',padding:'8px 0',border:0,outlineOffset:2,
                background:'transparent',color:'inherit',resize:'vertical',font:'inherit',fontSize:15,lineHeight:1.5,
                fieldSizing:'content',minHeight:60,maxHeight:'34vh'},
              onChange:e=>route.publish({draft:e.target.value,error:''}),
              onKeyDown:e=>{
                e.stopPropagation()
                if (e.key!=='Enter' || e.shiftKey || e.nativeEvent.isComposing || e.nativeEvent.keyCode===229) return
                e.preventDefault()
                if (!e.repeat) submit(e.currentTarget.value)
              }}),
            h('div',{style:toolsStyle},
              active && !run.exhausted &&
                (run.phase==='paused'?action('继续',()=>submit('继续',true),waiting):
                  action('立即暂停',()=>submit('暂停',true),waiting)),
              active && action('补充要求',supplement,waiting),
              active && (cancelRun===run.id ? h(Fragment,null,
                action('返回',()=>confirmCancel('')),
                action('确认停止本轮',()=>{confirmCancel('');submit('停止本轮',true)},waiting))
                : action('停止本轮',()=>confirmCancel(run.id),waiting)),
              run && closed(run) && action('退出工作流模式',()=>submit('退出工作流模式',true),waiting || !!draft),
              h('span',{style:{flex:1}}),
              action(busy?'提交中…':'发送',()=>submit(draft),waiting || !draft.trim(),
                {background:'light-dark(#106e63,#65debf)',color:'light-dark(white,#12352f)',padding:'6px 16px'})))
        }
        function Monitor({sessionId}) {
          const list=scope.get('workspaces').list
          const workspaceId=useSyncExternalStore(fn=>list.subscribe(fn),()=>workspace(scope,sessionId))
          return workspaceId ? h(SessionMonitor,{key:JSON.stringify([workspaceId,sessionId]),sessionId,route:channel(sessionId)}) : null
        }
        function SessionMonitor({sessionId,route}) {
          const state=useSyncExternalStore(route.subscribe,route.getSnapshot)
          const bound=!!state.lead || !!state.restoring
          useEffect(()=>{
            // The chain overlay keeps the native composer mounted, including
            // approvals, questions, unsent drafts and this session's monitor.
            if (!bound) return
            return scope.slots.register({name:'conversation.composer',priority:100,
              select:owner=>{
                if (owner.sessionId!==sessionId || owner.pendingInteraction || owner.session?.removed ||
                    !workspace(scope,sessionId) || channel(sessionId)!==route ||
                    scope.get('conversation')?.blocks?.storeFor(sessionId)?.getSnapshot()) return null
                return route
              }},LeadComposer)
          },[sessionId,route,bound])
          useEffect(()=>{
            void route.refresh()
            const poll=()=>{
              const {lead,restoring}=route.getSnapshot()
              if ((lead || restoring) && !document.hidden && active(sessionId)) void route.refresh()
            }
            const storage=e=>{if (e.key===route.key) void route.refresh()}
            const timer=setInterval(poll,4000)
            window.addEventListener('storage',storage)
            document.addEventListener('visibilitychange',poll)
            return ()=>{
              clearInterval(timer)
              window.removeEventListener('storage',storage)
              document.removeEventListener('visibilitychange',poll)
            }
          },[sessionId,route])
          const [run,setRun] = useState(null)
          const [message,setMessage] = useState('')
          const [busy,setBusy] = useState(false)
          useEffect(()=>{
            const workspaceId = workspace(scope,sessionId)
            if (!workspaceId) return
            let active = true, touched = false
            monitors.set(sessionId,value=>{touched=true; setRun(value)})
            // Only a known run hint can trigger a legacy run lookup.
            let runId
            try {runId=localStorage.getItem(JSON.stringify([kind,workspaceId,sessionId]))} catch {}
            if (runId) void post('workflows/get',{sessionId,workspaceId,runId}).then(({run})=>{
              if (active && !touched && workspace(scope,sessionId)===workspaceId &&
                  run.workspaceId===workspaceId && run.id===runId && belongs(run,sessionId)) update(sessionId,run)
            }).catch(()=>{})
            return ()=>{active=false;monitors.delete(sessionId)}
          },[sessionId])
          if (bound || !run || (run.leadId && sessionId===run.ownerSessionId) ||
              !belongs(run,sessionId) || (closed(run) && !assigned(run,sessionId))) return null
          const pause = async () => {
            if (busy || run.workspaceId!==workspace(scope,sessionId)) return
            setBusy(true);setMessage('')
            try {
              const query={workspaceId:run.workspaceId,sessionId,runId:run.id}
              const {run:latest}=await post('workflows/get',query)
              if (workspace(scope,sessionId)!==run.workspaceId || latest.id!==run.id ||
                  !manages(latest,sessionId) || latest.workspaceId!==run.workspaceId) throw Error('会话已切换')
              const {run:next}=await post('workflows/control',{
                ...query,command:'pause',version:latest.version,
              })
              if (run.workspaceId!==workspace(scope,sessionId) || next.id!==run.id) return
              setRun(next)
            } catch { setMessage('停机尚未确认，请核对。') }
            finally { setBusy(false);opened.get(sessionId)?.() }
          }
          const style={color:'inherit',background:'none',border:0,padding:'2px 5px',font:'inherit',cursor:'pointer'}
          return h('div',{style:{display:'flex',alignItems:'center',fontSize:12}},
            h('button',{type:'button',style,onClick:()=>show(sessionId,'',run.id)},'工作流'),
            manages(run,sessionId) && !['paused','stopping','completed','cancelled','blocked'].includes(run.phase) && h('button',{type:'button',style,disabled:busy,onClick:pause},'立即暂停'),
            message && h('span',{role:'alert'},message))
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
            position:'absolute',bottom:'100%',zIndex:102,pointerEvents:'auto',left:0,
          }},h('button',{type:'button',role:'option','aria-selected':true,
            onPointerDown:e=>{e.preventDefault();e.stopPropagation();select(span)},
            style:{background:'Canvas',color:'CanvasText',fontSize:13,padding:'10px 15px',borderRadius:10,border:'1px solid #8884',cursor:'pointer'}},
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
        scope.effect(()=>()=>{navigation++;inputs.clear();opened.clear();caches.clear();monitors.clear();channels.clear()},'workflows: session views')
      })
    }
    return {apply,inject:['slots'],[Symbol.toStringTag]:'Module'}
  }
  if (window.__ModuleLoader__) window.__ModuleLoader__.load({id:'@local/dsh-workflows',factory})
  else window.DSHWorkflows = {mount}
})()

