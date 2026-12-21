(() => {
  const { $, element, streamRequest, parseMuseXml, plotEcg, readFile, setReasoning, createTraceAppender, focusChat } = window.ECG
  const main = $('main')

  const tabChat = $('#tab-chat'), tabInterpret = $('#tab-interpret')
  const modeSwitch = $('#mode-switch'), modeOffline = $('#mode-offline'), modeOnline = $('#mode-online')
  const chatBar = $('#chat-bar'), offlineBar = $('#offline-bar'), onlineBar = $('#online-bar')
  const chatStage = $('#stage'), offlineStage = $('#offline-stage'), onlineStage = $('#online-stage')
  const reasoningDrawer = $('#reasoning'), decisionDrawer = $('#decision')

  // Offline elements
  const offlineProgress = $('#offline-progress'), offlinePrev = $('#offline-prev'), offlineNext = $('#offline-next')
  const offlineEmpty = $('#offline-empty'), offlineWork = $('#offline-work')
  const offlineCaseId = $('#offline-case-id'), offlineSavedBadge = $('#offline-saved-badge')
  const offlinePlot = $('#offline-plot'), offlineList = $('#offline-list')
  const offlineModified = $('#offline-modified'), offlineUndo = $('#offline-undo')
  const stmtSearch = $('#stmt-search'), stmtDropdown = $('#stmt-dropdown')
  const offlineMsg = $('#offline-msg'), offlineSave = $('#offline-save')

  // Online elements
  const onlineStats = $('#online-stats'), toggleDecision = $('#toggle-decision'), onlineReset = $('#online-reset')
  const onlineTrace = $('#online-trace'), onlinePlot = $('#online-plot')
  const onlineResult = $('#online-result'), onlineRunStatus = $('#online-run-status')
  const onlineCopy = $('#online-copy'), onlineStatements = $('#online-statements')
  const onlineDrop = $('#online-drop'), onlineFile = $('#online-file')
  const onlineAttachment = $('#online-attachment'), onlineRemove = $('#online-remove')
  const onlineAttach = $('#online-attach'), onlineHint = $('#online-hint')
  const onlineRun = $('#online-run'), onlineError = $('#online-error')

  // Tools / Comparison drawer elements
  const decisionStatus = $('#decision-status'), viewPath = $('#view-path'), viewTrace = $('#view-trace')
  const decisionBody = $('#decision-body'), decisionTrace = $('#decision-trace'), decisionEmpty = $('#decision-empty')
  const pathSection = $('#path-section'), toolSteps = $('#tool-steps')
  const compareSection = $('#compare-section'), compareMeta = $('#compare-meta'), compareBody = $('#compare-body')

  const CLASSIFICATIONS = new Set(['normal ecg', 'otherwise normal ecg', 'borderline ecg', 'abnormal ecg'])
  const norm = s => s.trim().toLowerCase().replace(/\s+/g, ' ')

  let activeTab = 'chat', interpretMode = 'online', offlineAvailable = false
  let chatReasoningWasOpen = false, decisionOpen = false

  // Offline state
  let offlineLoaded = false, offlineCases = [], offlineCatalog = []
  let offlineIndex = 0, offlineSavedCount = 0, currentCase = null
  let initialStatements = [], currentStatements = [], offlineSaving = false, offlineLoadSeq = 0
  let dragIdx = null, ddActive = -1

  // Online state
  let onlineXml = null, onlineBusy = false, onlineRunId = 0, onlineController = null
  let onlineTokens = 0, onlineTps = null, onlineFinalStatements = []
  const stepNodes = new Map()

  // ── Navigation & Drawer State ──────────────────────────────────────────────

  function setDecisionOpen(open) {
    decisionOpen = open
    const show = open && activeTab === 'interpret' && interpretMode === 'online'
    decisionDrawer.hidden = !show
    toggleDecision.setAttribute('aria-pressed', String(show))
  }

  function setDecisionView(view) {
    viewPath.setAttribute('aria-pressed', String(view === 'path'))
    viewTrace.setAttribute('aria-pressed', String(view === 'trace'))
    decisionBody.hidden = view !== 'path'
    decisionTrace.hidden = view !== 'trace'
    if (view === 'trace') decisionTrace.scrollTop = decisionTrace.scrollHeight
  }

  function syncViews() {
    const isChat = activeTab === 'chat'
    const isOffline = !isChat && interpretMode === 'offline'
    const isOnline = !isChat && interpretMode === 'online'

    window.ECG.activeTab = activeTab
    main.classList.toggle('interpret', !isChat)
    tabChat.setAttribute('aria-selected', String(isChat))
    tabInterpret.setAttribute('aria-selected', String(!isChat))
    modeSwitch.hidden = isChat
    modeOffline.setAttribute('aria-pressed', String(isOffline))
    modeOnline.setAttribute('aria-pressed', String(isOnline))
    modeOffline.disabled = !offlineAvailable
    modeOffline.title = offlineAvailable ? 'Review benchmark responses.jsonl' : 'Launch server.py with --responses to enable Offline mode'

    chatBar.hidden = !isChat
    offlineBar.hidden = !isOffline
    onlineBar.hidden = !isOnline
    chatStage.hidden = !isChat
    offlineStage.hidden = !isOffline
    onlineStage.hidden = !isOnline

    if (isChat) {
      decisionDrawer.hidden = true
      setReasoning(chatReasoningWasOpen)
      focusChat()
    } else {
      chatReasoningWasOpen = !reasoningDrawer.hidden
      setReasoning(false)
      setDecisionOpen(decisionOpen)
      if (isOffline && !offlineLoaded) initOffline()
    }
  }

  tabChat.onclick = () => { activeTab = 'chat'; syncViews() }
  tabInterpret.onclick = () => { activeTab = 'interpret'; syncViews() }
  modeOffline.onclick = () => { if (offlineAvailable) { interpretMode = 'offline'; syncViews() } }
  modeOnline.onclick = () => { interpretMode = 'online'; syncViews() }
  toggleDecision.onclick = () => setDecisionOpen(!decisionOpen)
  $('#close-decision').onclick = () => setDecisionOpen(false)
  viewPath.onclick = () => setDecisionView('path')
  viewTrace.onclick = () => setDecisionView('trace')

  // ── Offline Mode (Physician Review & Editing) ──────────────────────────────

  async function initOffline() {
    offlineLoaded = true
    offlineEmpty.hidden = false
    offlineWork.hidden = true
    offlineEmpty.textContent = 'Loading benchmark cases…'
    try {
      const res = await fetch('/api/offline/cases')
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Could not load offline cases.')
      offlineCases = data.cases || []
      offlineCatalog = data.statements || []
      offlineSavedCount = data.saved_count || 0
      if (!offlineCases.length) { offlineEmpty.textContent = 'No eligible cases found in responses.jsonl.'; return }
      const firstUnsaved = offlineCases.findIndex(c => !c.saved)
      await loadOfflineCase(firstUnsaved >= 0 ? firstUnsaved : 0)
    } catch (err) {
      offlineLoaded = false
      offlineEmpty.textContent = err.message || 'Failed to load offline cases.'
    }
  }

  function moveStatement(from, to) {
    if (from === to || from < 0 || to < 0 || from >= currentStatements.length || to >= currentStatements.length) return
    const [item] = currentStatements.splice(from, 1)
    currentStatements.splice(to, 0, item)
    offlineMsg.textContent = ''
    renderOfflineReport()
  }

  function clearDropHints() {
    for (const row of offlineList.children) row.classList.remove('drop-before', 'drop-after')
  }

  function renderOfflineReport() {
    offlineList.replaceChildren()
    const lastIdx = currentStatements.length - 1
    currentStatements.forEach((stmt, idx) => {
      const li = document.createElement('li')
      li.draggable = true
      if (CLASSIFICATIONS.has(norm(stmt))) li.className = 'cls-stmt'

      const grip = document.createElement('span')
      grip.className = 'stmt-drag'
      grip.title = 'Drag to reorder'
      grip.setAttribute('aria-hidden', 'true')
      grip.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="9" cy="6" r="1.3"/><circle cx="15" cy="6" r="1.3"/><circle cx="9" cy="12" r="1.3"/><circle cx="15" cy="12" r="1.3"/><circle cx="9" cy="18" r="1.3"/><circle cx="15" cy="18" r="1.3"/></svg>'

      const label = element('span', stmt)
      label.className = 'stmt-text'

      const up = document.createElement('button')
      up.type = 'button'
      up.className = 'stmt-move'
      up.title = 'Move up'
      up.setAttribute('aria-label', `Move ${stmt} up`)
      up.disabled = idx === 0
      up.innerHTML = '<svg viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg>'
      up.onclick = () => moveStatement(idx, idx - 1)

      const down = document.createElement('button')
      down.type = 'button'
      down.className = 'stmt-move'
      down.title = 'Move down'
      down.setAttribute('aria-label', `Move ${stmt} down`)
      down.disabled = idx === lastIdx
      down.innerHTML = '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>'
      down.onclick = () => moveStatement(idx, idx + 1)

      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'stmt-del'
      del.title = 'Delete statement'
      del.setAttribute('aria-label', `Delete ${stmt}`)
      del.innerHTML = '<svg viewBox="0 0 24 24"><path d="m6 6 12 12m0-12L6 18"/></svg>'
      del.onclick = () => {
        currentStatements.splice(idx, 1)
        offlineMsg.textContent = ''
        renderOfflineReport()
        if (!stmtDropdown.hidden) renderDropdown()
      }

      const actions = document.createElement('div')
      actions.className = 'stmt-actions'
      actions.append(up, down, del)

      li.ondragstart = e => {
        if (e.target.closest('button')) { e.preventDefault(); return }
        dragIdx = idx
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', String(idx))
        li.classList.add('dragging')
      }
      li.ondragover = e => {
        if (dragIdx === null) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        const rect = li.getBoundingClientRect()
        const after = e.clientY > rect.top + rect.height / 2
        clearDropHints()
        if (dragIdx !== idx) li.classList.add(after ? 'drop-after' : 'drop-before')
      }
      li.ondrop = e => {
        if (dragIdx === null) return
        e.preventDefault()
        const rect = li.getBoundingClientRect()
        const after = e.clientY > rect.top + rect.height / 2
        let slot = idx + (after ? 1 : 0)
        if (dragIdx < slot) slot -= 1
        const from = dragIdx
        dragIdx = null
        clearDropHints()
        moveStatement(from, slot)
      }
      li.ondragend = () => {
        dragIdx = null
        li.classList.remove('dragging')
        clearDropHints()
      }

      li.append(grip, label, actions)
      offlineList.append(li)
    })
    const modified = currentStatements.length !== initialStatements.length || currentStatements.some((v, i) => v !== initialStatements[i])
    offlineModified.hidden = !modified
    offlineUndo.hidden = !modified
    offlineSave.disabled = offlineSaving || !currentStatements.length
  }

  offlineList.ondragleave = e => { if (!offlineList.contains(e.relatedTarget)) clearDropHints() }

  function addStatement(stmt) {
    const clean = stmt.trim()
    if (!clean || currentStatements.some(s => norm(s) === norm(clean))) {
      stmtSearch.value = ''
      stmtDropdown.hidden = true
      ddActive = -1
      return
    }
    const clsIdx = CLASSIFICATIONS.has(norm(clean)) ? -1 : currentStatements.findIndex(s => CLASSIFICATIONS.has(norm(s)))
    if (clsIdx >= 0) currentStatements.splice(clsIdx, 0, clean)
    else currentStatements.push(clean)
    offlineMsg.textContent = ''
    stmtSearch.value = ''
    stmtDropdown.hidden = true
    ddActive = -1
    renderOfflineReport()
  }

  function setDropdownActive(next) {
    const items = [...stmtDropdown.querySelectorAll('.dd-item:not(.added)')]
    if (!items.length) { ddActive = -1; return }
    ddActive = ((next % items.length) + items.length) % items.length
    items.forEach((btn, i) => btn.classList.toggle('active', i === ddActive))
    items[ddActive].scrollIntoView({ block: 'nearest' })
  }

  function renderDropdown() {
    const words = stmtSearch.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const existing = new Set(currentStatements.map(norm))
    const frag = document.createDocumentFragment()
    let matches = 0

    for (const group of offlineCatalog) {
      const items = words.length
        ? group.items.filter(item => words.every(w => (group.category + ' ' + item).toLowerCase().includes(w)))
        : group.items
      if (!items.length) continue
      const cat = element('div', group.category)
      cat.className = 'dd-cat'
      frag.append(cat)
      for (const item of items) {
        matches++
        const btn = element('button', item)
        btn.type = 'button'
        btn.className = 'dd-item' + (existing.has(norm(item)) ? ' added' : '')
        btn.onmousedown = e => { e.preventDefault(); addStatement(item) }
        frag.append(btn)
      }
    }
    const raw = stmtSearch.value.trim()
    if (raw && !existing.has(norm(raw)) && !offlineCatalog.some(g => g.items.some(i => norm(i) === norm(raw)))) {
      const custom = element('button', `+ Add “${raw}”`)
      custom.type = 'button'
      custom.className = 'dd-item'
      custom.onmousedown = e => { e.preventDefault(); addStatement(raw) }
      frag.append(custom)
      matches++
    }
    if (!matches) { const e = element('div', 'No matching statements.'); e.className = 'dd-cat'; frag.append(e) }
    stmtDropdown.replaceChildren(frag)
    stmtDropdown.hidden = false
    ddActive = -1
    if (words.length) setDropdownActive(0)
  }

  stmtSearch.onfocus = renderDropdown
  stmtSearch.oninput = renderDropdown
  stmtSearch.onkeydown = e => {
    if (e.key === 'Escape') { stmtDropdown.hidden = true; ddActive = -1; stmtSearch.blur() }
    else if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (stmtDropdown.hidden) renderDropdown()
      setDropdownActive(ddActive + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (stmtDropdown.hidden) renderDropdown()
      setDropdownActive(ddActive <= 0 ? -1 : ddActive - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const items = [...stmtDropdown.querySelectorAll('.dd-item:not(.added)')]
      const pick = (ddActive >= 0 && items[ddActive]) || items[0]
      if (pick) pick.dispatchEvent(new MouseEvent('mousedown'))
      else if (stmtSearch.value.trim()) addStatement(stmtSearch.value)
    }
  }
  document.addEventListener('click', e => { if (!e.target.closest('#stmt-picker')) { stmtDropdown.hidden = true; ddActive = -1 } })
  offlineUndo.onclick = () => { currentStatements = [...initialStatements]; offlineMsg.textContent = ''; renderOfflineReport() }

  function updateOfflineNav() {
    const total = offlineCases.length
    offlineProgress.textContent = total ? `Case ${offlineIndex + 1} / ${total} · ${offlineSavedCount} saved` : ''
    offlinePrev.disabled = offlineIndex <= 0 || offlineSaving
    offlineNext.disabled = offlineIndex >= total - 1 || offlineSaving
  }

  async function loadOfflineCase(index) {
    const seq = ++offlineLoadSeq
    offlineIndex = index
    const meta = offlineCases[index]
    updateOfflineNav()
    offlineMsg.textContent = ''
    offlineMsg.className = ''
    offlineEmpty.hidden = true
    offlineWork.hidden = false
    offlineCaseId.textContent = `Case ${meta.case_id}${meta.dataset ? ' · ' + meta.dataset.toUpperCase() : ''}`
    offlineSavedBadge.hidden = !meta.saved
    offlinePlot.hidden = true
    offlinePlot.removeAttribute('src')
    currentCase = null
    initialStatements = []
    currentStatements = []
    renderOfflineReport()
    stmtDropdown.hidden = true
    ddActive = -1
    stmtSearch.value = ''

    try {
      const idEnc = encodeURIComponent(meta.case_id)
      const [caseRes, ecgRes] = await Promise.all([fetch(`/api/offline/case/${idEnc}`), fetch(`/api/offline/case/${idEnc}/ecg`)])
      if (seq !== offlineLoadSeq) return
      const caseData = await caseRes.json()
      if (!caseRes.ok) throw new Error(caseData.error || 'Could not load case.')
      if (!ecgRes.ok) throw new Error((await ecgRes.json().catch(() => ({}))).error || 'Could not load ECG signal.')
      const buf = await ecgRes.arrayBuffer()
      if (seq !== offlineLoadSeq) return
      const rate = Number(ecgRes.headers.get('X-Sample-Rate')) || 250
      const len = Math.floor(buf.byteLength / (4 * 12))
      if (!len) throw new Error('Empty ECG signal.')
      offlinePlot.src = plotEcg({ rate, leads: Array.from({ length: 12 }, (_, i) => new Float32Array(buf, i * len * 4, len)) })
      offlinePlot.hidden = false

      currentCase = caseData
      initialStatements = [...caseData.initial_statements]
      currentStatements = [...(caseData.live_statements || caseData.initial_statements)]
      offlineSavedBadge.hidden = !caseData.saved
      renderOfflineReport()
    } catch (err) {
      if (seq !== offlineLoadSeq) return
      offlineMsg.className = 'err-msg'
      offlineMsg.textContent = err.message
    }
  }

  offlinePrev.onclick = () => { if (offlineIndex > 0) loadOfflineCase(offlineIndex - 1) }
  offlineNext.onclick = () => { if (offlineIndex < offlineCases.length - 1) loadOfflineCase(offlineIndex + 1) }

  offlineSave.onclick = async () => {
    if (!currentCase || offlineSaving || !currentStatements.length) return
    offlineSaving = true
    offlineSave.disabled = true
    offlineMsg.className = ''
    offlineMsg.textContent = 'Saving…'
    try {
      const res = await fetch(`/api/offline/case/${encodeURIComponent(currentCase.case_id)}/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statements: currentStatements }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to save annotation.')
      offlineCases[offlineIndex].saved = true
      offlineSavedCount = data.saved_count
      offlineSavedBadge.hidden = false
      offlineMsg.textContent = 'Saved'
      updateOfflineNav()

      const nextUnsaved = offlineCases.findIndex((c, i) => i > offlineIndex && !c.saved)
      const target = nextUnsaved >= 0 ? nextUnsaved : offlineCases.findIndex(c => !c.saved)
      if (target >= 0 && target !== offlineIndex) {
        const expected = offlineLoadSeq
        setTimeout(() => { if (offlineLoadSeq === expected) loadOfflineCase(target) }, 350)
      } else if (offlineSavedCount === offlineCases.length) {
        offlineMsg.textContent = 'Saved · All cases verified'
      }
    } catch (err) {
      offlineMsg.className = 'err-msg'
      offlineMsg.textContent = err.message
    } finally {
      offlineSaving = false
      updateOfflineNav()
      renderOfflineReport()
    }
  }

  // ── Online Mode (Deterministic GE 12SL + Minimal Tool Path) ────────────────

  function refreshOnline() {
    const hasFile = !!onlineXml
    const hasRun = onlineBusy || onlineFinalStatements.length > 0 || !onlineResult.hidden
    onlineStage.classList.toggle('centered', !hasFile && !hasRun)
    onlineTrace.hidden = hasFile || hasRun
    onlinePlot.hidden = !hasFile
    if (hasFile && onlinePlot.src !== onlineXml.url) { onlinePlot.src = onlineXml.url; onlinePlot.alt = onlineXml.name }
    onlineAttachment.hidden = !hasFile
    $('#online-attachment span').textContent = onlineXml?.name || ''
    onlineAttach.hidden = hasFile
    onlineHint.textContent = hasFile ? 'GE Marquette 12SL · R-U-Net + plotted ECG' : 'Attach or drop a 12-lead GE MUSE XML'
    onlineRun.disabled = !hasFile || onlineBusy
    onlineRun.textContent = onlineBusy ? 'Running…' : 'Interpret'
    onlineDrop.inert = onlineBusy
    onlineReset.disabled = !hasFile && !hasRun
    onlineStats.textContent = `${onlineTokens.toLocaleString()} tokens${onlineTps ? ` · ${onlineTps.toFixed(1)} tok/s` : ''}`
  }

  async function attachOnlineXml(files) {
    if (!files?.length || onlineBusy) return
    const selected = files[0]
    if (!(selected.name || '').toLowerCase().endsWith('.xml')) {
      onlineError.textContent = 'Online mode only accepts 12-lead GE MUSE .xml files.'
      return
    }
    if (!selected.size) { onlineError.textContent = 'Choose a nonempty XML file.'; return }
    try {
      onlineXml = { name: selected.name, file: selected, url: plotEcg(parseMuseXml(await selected.text())), data: null }
      onlineError.textContent = ''
      clearOnlineResults()
      refreshOnline()
    } catch (err) {
      onlineError.textContent = err.message || 'Could not read ECG XML.'
    }
  }

  onlineAttach.onclick = () => onlineFile.click()
  onlineFile.onchange = () => { attachOnlineXml(onlineFile.files); onlineFile.value = '' }
  onlineRemove.onclick = () => { if (!onlineBusy) { onlineXml = null; onlineError.textContent = ''; clearOnlineResults(); refreshOnline() } }

  document.addEventListener('dragover', e => {
    if (activeTab !== 'interpret' || interpretMode !== 'online' || onlineBusy) return
    e.preventDefault()
    if (e.dataTransfer.types.includes('Files')) onlineDrop.classList.add('dragging')
  })
  document.addEventListener('dragleave', e => {
    if (activeTab === 'interpret' && interpretMode === 'online' && !e.relatedTarget) onlineDrop.classList.remove('dragging')
  })
  document.addEventListener('drop', e => {
    if (activeTab !== 'interpret' || interpretMode !== 'online' || onlineBusy) return
    e.preventDefault()
    onlineDrop.classList.remove('dragging')
    attachOnlineXml(e.dataTransfer.files)
  })
  document.addEventListener('paste', e => {
    if (activeTab === 'interpret' && interpretMode === 'online' && !onlineBusy && e.clipboardData.files.length) {
      e.preventDefault()
      attachOnlineXml(e.clipboardData.files)
    }
  })

  function clearOnlineResults() {
    onlineFinalStatements = []
    onlineTokens = 0
    onlineTps = null
    onlineResult.hidden = true
    onlineCopy.hidden = true
    onlineRunStatus.textContent = ''
    onlineStatements.replaceChildren()
    decisionStatus.textContent = ''
    decisionEmpty.hidden = false
    pathSection.hidden = true
    toolSteps.replaceChildren()
    compareSection.hidden = true
    compareMeta.textContent = ''
    compareBody.replaceChildren()
    decisionTrace.replaceChildren()
    stepNodes.clear()
  }

  onlineReset.onclick = () => {
    onlineRunId++
    onlineController?.abort()
    onlineController = null
    fetch('/api/marquette/reset', { method: 'POST' }).catch(() => {})
    onlineBusy = false
    onlineXml = null
    onlineError.textContent = ''
    clearOnlineResults()
    refreshOnline()
  }

  onlineCopy.onclick = () => {
    if (!onlineFinalStatements.length) return
    navigator.clipboard?.writeText(onlineFinalStatements.join('\n')).then(() => {
      onlineCopy.textContent = 'Copied'
      setTimeout(() => { onlineCopy.textContent = 'Copy' }, 1200)
    }).catch(() => {})
  }

  function reportBlock(title, statements, { cls = '', tagFor = null } = {}) {
    const block = document.createElement('div')
    block.className = 'cmp-block' + (cls ? ' ' + cls : '')
    const head = element('div', title)
    head.className = 'cmp-head'
    block.append(head)
    const ul = document.createElement('ul')
    ul.className = 'cmp-list'
    if (!statements?.length) {
      const li = element('li', 'No findings')
      li.className = 'muted'
      ul.append(li)
    } else {
      for (const s of statements) {
        const li = document.createElement('li')
        if (CLASSIFICATIONS.has(norm(s))) li.classList.add('cls')
        li.append(element('span', s))
        const tag = tagFor?.(s)
        if (tag) {
          if (tag.cls === 'drop') li.classList.add('overruled')
          const pill = element('span', tag.text)
          pill.className = 'cmp-pill ' + tag.cls
          li.append(pill)
        }
        ul.append(li)
      }
    }
    block.append(ul)
    return block
  }

  function renderGeBaseline(baseline) {
    decisionEmpty.hidden = true
    compareSection.hidden = false
    compareMeta.textContent = 'Running…'
    const stack = document.createElement('div')
    stack.className = 'cmp-stack'
    stack.append(reportBlock('GE Rule Tools (Baseline)', baseline.statements || []))
    compareBody.replaceChildren(stack)
  }

  function updateStep(ev) {
    decisionEmpty.hidden = true
    pathSection.hidden = false
    let li = stepNodes.get(ev.step)
    if (!li) {
      const tools = ev.tools || []
      const kinds = new Set(tools.map(t => t.kind))
      const cls = kinds.has('inspect') ? 'inspect' : (kinds.has('validate') && !kinds.has('ge_rule') ? 'validate' : 'ge')
      const title = cls === 'inspect' ? 'Verification' : cls === 'validate' ? 'Validation' : 'GE Rule Checks'
      li = document.createElement('li')
      li.className = `${cls} ${ev.status || 'running'}`
      const dot = document.createElement('span')
      dot.className = 'step-dot'
      const heading = element('div', `${ev.step}. ${title}`)
      heading.className = 'step-title'
      const tags = document.createElement('div')
      tags.className = 'tag-row'
      for (const t of tools) {
        const tag = element('span', t.detail ? `${t.label} (${t.detail})` : t.label)
        tag.className = 't-tag' + (t.kind === 'inspect' ? ' inspect' : t.kind === 'validate' ? ' validate' : '')
        tags.append(tag)
      }
      li.append(dot, heading, tags)
      toolSteps.append(li)
      stepNodes.set(ev.step, li)
    } else {
      li.classList.remove('running', 'done', 'error')
      if (ev.status) li.classList.add(ev.status)
    }
  }

  function renderComparison(data) {
    const agentStmts = data.statements || []
    const geStmts = data.ge_baseline?.statements || []
    const swStmts = data.software_statements || []
    const gtStmts = data.ground_truth_statements || []
    if (!agentStmts.length && !geStmts.length) return

    const agentSet = new Set(agentStmts.map(norm))
    const geSet = new Set(geStmts.map(norm))

    decisionEmpty.hidden = true
    compareSection.hidden = false
    compareMeta.textContent = ''
    const stack = document.createElement('div')
    stack.className = 'cmp-stack'
    stack.append(reportBlock('Agent (Eko)', agentStmts, {
      cls: 'agent',
      tagFor: s => (!CLASSIFICATIONS.has(norm(s)) && geSet.size && !geSet.has(norm(s))) ? { text: 'Added', cls: 'add' } : null,
    }))
    if (geStmts.length) {
      stack.append(reportBlock('GE Rule Tools', geStmts, {
        tagFor: s => (!CLASSIFICATIONS.has(norm(s)) && !agentSet.has(norm(s))) ? { text: 'Overruled', cls: 'drop' } : null,
      }))
    }
    if (swStmts.length) stack.append(reportBlock('Original GE Software', swStmts))
    if (gtStmts.length) stack.append(reportBlock('Ground Truth (Physician)', gtStmts))
    compareBody.replaceChildren(stack)
  }

  onlineRun.onclick = async () => {
    if (!onlineXml || onlineBusy) return
    const id = ++onlineRunId
    onlineBusy = true
    onlineError.textContent = ''
    clearOnlineResults()
    onlineResult.hidden = false
    onlineRunStatus.textContent = 'Starting…'
    decisionStatus.textContent = 'Starting…'
    if (window.innerWidth > 820) setDecisionOpen(true)
    refreshOnline()

    const trace = createTraceAppender(decisionTrace)
    onlineController = new AbortController()
    try {
      onlineXml.data ??= await readFile(onlineXml.file)
      const data = await streamRequest('/api/marquette', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: { type: 'xml', data: onlineXml.data } }),
        signal: onlineController.signal,
      }, ev => {
        if (id !== onlineRunId) return
        if (ev.type === 'status' && ev.text) { onlineRunStatus.textContent = ev.text; decisionStatus.textContent = ev.text }
        else if (ev.type === 'ge_baseline') renderGeBaseline(ev)
        else if (ev.type === 'step') updateStep(ev)
        else if (ev.type === 'delta' && ev.text) trace.delta(ev.text)
        else if (ev.type === 'result') trace.result(ev)
        else if (ev.type === 'usage') {
          if (typeof ev.tokens === 'number') onlineTokens = ev.tokens
          if (ev.tokens_per_sec > 0) onlineTps = ev.tokens_per_sec
          refreshOnline()
        }
      })

      if (id !== onlineRunId) return
      trace.flush()
      if (typeof data.tokens === 'number') onlineTokens = data.tokens
      if (data.tokens_per_sec > 0) onlineTps = data.tokens_per_sec
      onlineFinalStatements = data.statements || []
      onlineStatements.replaceChildren(...onlineFinalStatements.map(s => {
        const li = element('li', s)
        if (CLASSIFICATIONS.has(norm(s))) li.className = 'cls-stmt'
        return li
      }))
      onlineCopy.hidden = !onlineFinalStatements.length
      onlineRunStatus.textContent = ''
      decisionStatus.textContent = ''
      renderComparison(data)
    } catch (err) {
      if (id !== onlineRunId) return
      trace.cancel()
      onlineError.textContent = err.message
      onlineRunStatus.textContent = ''
      decisionStatus.textContent = ''
      if (!onlineFinalStatements.length) onlineResult.hidden = true
    } finally {
      if (id === onlineRunId) { onlineController = null; onlineBusy = false; refreshOnline() }
    }
  }

  fetch('/api/config')
    .then(r => r.ok ? r.json() : {})
    .then(cfg => { offlineAvailable = !!cfg.offline; interpretMode = offlineAvailable ? 'offline' : 'online'; syncViews(); refreshOnline() })
    .catch(() => { syncViews(); refreshOnline() })
})()
