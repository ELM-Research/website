const $ = selector => document.querySelector(selector)
const main = $('main')
const form = $('form')
const input = $('textarea')
const file = $('#file')
const thread = $('#thread')
const preview = $('#preview')
const model = $('#model')
const error = $('#error')
const stats = $('#stats')
const reset = $('#reset')
const toggleReasoning = $('#toggle-reasoning')
const reasoning = $('#reasoning')
const reasoningBody = $('#reasoning-body')
const reasoningStatus = $('#reasoning-status')

const messages = []
const blobUrls = []
const LEADS = ['I', 'II', 'III', 'aVR', 'aVL', 'aVF', 'V1', 'V2', 'V3', 'V4', 'V5', 'V6']
const LEAD_ALIASES = Object.fromEntries(LEADS.map(lead => [lead.toUpperCase(), lead]))
const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.gif', '.bmp',
  '.tif', '.tiff', '.avif', '.heic', '.heif', '.ppm', '.pgm',
  '.pbm', '.pnm', '.tga', '.ico', '.jp2', '.j2k', '.qoi',
])

let backend = 'agent'
let attachment = null
let busy = false
let usedTokens = 0
let tokensPerSec = null
let runId = 0
let controller = null

function resizeInput() {
  input.style.height = 'auto'
  input.style.height = input.scrollHeight + 'px'
}

function refresh() {
  const orah = backend === 'orah'
  const locked = orah && messages.length > 0
  const showPreview = !messages.length && !!attachment?.url
  file.accept = orah ? '.xml' : '.xml,image/*'
  $('#attach').title = orah ? 'Attach 12-lead ECG XML' : 'Attach ECG XML or image'
  $('#attach').hidden = !!attachment || locked
  $('#attachment').hidden = !attachment || locked
  $('#attachment span').textContent = attachment?.name || ''
  $('#model summary span').textContent = orah ? 'ECG Language Model' : 'Agent'
  for (const button of model.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.value === backend)
  }
  input.placeholder = messages.length ? 'Ask a follow-up…' : 'Ask about an ECG…'
  main.classList.toggle('active', messages.length > 0)
  resizeInput()
  main.classList.toggle('has-preview', showPreview)
  preview.hidden = !showPreview
  if (showPreview && preview.src !== attachment.url) {
    preview.src = attachment.url
    preview.alt = attachment.name
  }
  const speedText = tokensPerSec ? ` · ${tokensPerSec.toFixed(1)} tok/s` : ''
  stats.hidden = !usedTokens
  stats.textContent = `${usedTokens.toLocaleString()} tokens${speedText}`
  reset.disabled = !messages.length && !attachment && !busy
  form.inert = busy
  $('#send').disabled = busy
}

function element(tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function codeBlock(code, lang) {
  const clean = (lang || '').trim().toLowerCase()
  const label = !clean ? 'code' : (clean === 'python-run' || clean === 'py' ? 'python' : clean)
  const text = code.replace(/\n$/, '')
  const wrap = document.createElement('div')
  wrap.className = 'code'
  const head = document.createElement('div')
  head.className = 'code-head'
  const copy = element('button', 'Copy')
  copy.type = 'button'
  copy.onclick = () => navigator.clipboard?.writeText(text).then(() => {
    copy.textContent = 'Copied'
    setTimeout(() => { copy.textContent = 'Copy' }, 1200)
  }).catch(() => {})
  head.append(element('span', label), copy)
  const pre = document.createElement('pre')
  pre.append(element('code', text))
  wrap.append(head, pre)
  return wrap
}

function renderContent(text) {
  const frag = document.createDocumentFragment()
  const addProse = raw => {
    const trimmed = raw.replace(/^\n+|\n+$/g, '')
    if (!trimmed) return
    const div = document.createElement('div')
    div.className = 'prose'
    const parts = trimmed.split(/(`[^`\n]+`)/g)
    for (const part of parts) {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
        const code = element('code', part.slice(1, -1))
        code.className = 'inline-code'
        div.append(code)
      } else if (part) {
        div.append(part)
      }
    }
    frag.append(div)
  }

  let fence = null, lang = '', buf = [], prose = []
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!fence) {
      const m = line.match(/^[ \t]{0,3}(`{3,})[ \t]*([^\s`]*)[ \t]*$/)
      if (m) {
        addProse(prose.join('\n'))
        prose = []
        fence = m[1]
        lang = m[2]
        buf = []
      } else {
        prose.push(line)
      }
    } else if (new RegExp(`^[ \\t]{0,3}\`{${fence.length},}[ \\t]*$`).test(line)) {
      frag.append(codeBlock(buf.join('\n'), lang))
      fence = null
    } else {
      buf.push(line)
    }
  }
  if (fence) frag.append(codeBlock(buf.join('\n'), lang))
  else addProse(prose.join('\n'))
  return frag
}

async function streamRequest(url, options, onEvent) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.headers || {}), Accept: 'text/event-stream' },
  })
  if (!response.ok) {
    let data = null
    try { data = await response.json() } catch {}
    throw new Error(data?.error || response.statusText || 'Request failed.')
  }
  if (!(response.headers.get('content-type') || '').includes('text/event-stream') || !response.body) {
    return response.json()
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buf = '', result = null
  const handle = line => {
    const clean = line.replace(/\r$/, '')
    if (!clean.startsWith('data:')) return
    const ev = JSON.parse(clean.slice(5).trim())
    if (ev.type === 'done') result = ev
    else if (ev.type === 'error') throw new Error(ev.error || 'Request failed.')
    else onEvent(ev)
  }
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      handle(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
    }
  }
  for (const line of (buf + decoder.decode()).split('\n')) if (line) handle(line)
  if (!result) throw new Error('Connection closed before receiving an answer.')
  return result
}

function classifyFile(selected) {
  const name = selected.name || ''
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.slice(dot).toLowerCase() : ''
  if (extension === '.xml') return 'xml'
  if (selected.type.startsWith('image/') || IMAGE_EXTENSIONS.has(extension)) return 'image'
  return null
}

const UNIT_TO_MV = { mv: 1, millivolt: 1, millivolts: 1, uv: 1e-3, microvolt: 1e-3, microvolts: 1e-3, v: 1e3, volt: 1e3, volts: 1e3 }

function parseMuseXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  const rhythm = [...doc.querySelectorAll('RestingECG > Waveform')]
    .find(w => w.querySelector('WaveformType')?.textContent.trim() === 'Rhythm')
  const rate = Number(rhythm?.querySelector('SampleBase')?.textContent)
  const exponent = Number(rhythm?.querySelector('SampleExponent')?.textContent || 0)
  if (!Number.isFinite(rate) || rate <= 0 || exponent !== 0) throw new Error('Could not read ECG sample rate.')
  const defaultUnits = (rhythm.querySelector(':scope > LeadAmplitudeUnits')?.textContent || '').trim()
  const leads = {}
  for (const el of rhythm.querySelectorAll('LeadData')) {
    const id = LEAD_ALIASES[el.querySelector('LeadID')?.textContent.trim().toUpperCase()]
    if (!id) continue
    const unitKey = ((el.querySelector('LeadAmplitudeUnits')?.textContent || '').trim() || defaultUnits || 'microvolts')
      .toLowerCase().replace(/[µμ]/g, 'u')
    const scale = Number(el.querySelector('LeadAmplitudeUnitsPerBit')?.textContent) * UNIT_TO_MV[unitKey]
    if (!Number.isFinite(scale) || scale <= 0) throw new Error(`Invalid calibration for lead ${id}.`)
    const raw = atob((el.querySelector('WaveFormData')?.textContent || '').replace(/\s+/g, ''))
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0))
    const view = new DataView(bytes.buffer)
    leads[id] = Float32Array.from({ length: bytes.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true) * scale)
  }
  const I = leads.I, II = leads.II
  if (!I || !II || LEADS.slice(6).some(k => !leads[k])) throw new Error('A 12-lead ECG requires leads I, II and V1 through V6.')
  leads.III ??= I.map((v, k) => II[k] - v)
  leads.aVR ??= I.map((v, k) => -(v + II[k]) / 2)
  leads.aVL ??= I.map((v, k) => v - II[k] / 2)
  leads.aVF ??= I.map((v, k) => II[k] - v / 2)
  return { rate, leads: LEADS.map(k => leads[k]) }
}

// Display only. The model requests carry the original file, never this SVG.
function plotEcg({ rate, leads }) {
  const count = leads[0].length
  if (!count || leads.some(lead => lead.length !== count)) throw new Error('Inconsistent ECG lead lengths.')
  const speed = 25, gain = 10 // One SVG unit is one millimetre on the grid.
  const samples = Math.min(count, 10 * rate)
  let traces = '', height = 5

  // Four successive time windows above a continuous, time-aligned lead II.
  for (const row of [[0, 3, 6, 9], [1, 4, 7, 10], [2, 5, 8, 11], [1]]) {
    const windowSize = samples / row.length
    let path = 'M1 0h2v-10h5v10h1' // 1 mV, 200 ms
    let labels = '', above = 15, below = 15
    for (const [col, lead] of row.entries()) {
      const left = 10 + speed * col * windowSize / rate
      if (col) path += `M${left} -3v6`
      labels += `<text x="${left + 1}" y="-11">${LEADS[lead]}</text>`
      let move = true
      for (let i = Math.ceil(col * windowSize); i < (col + 1) * windowSize; i++) {
        const mm = gain * leads[lead][i]
        if (!Number.isFinite(mm)) { move = true; continue }
        above = Math.max(above, mm + 1)
        below = Math.max(below, 1 - mm)
        path += `${move ? 'M' : 'L'}${(10 + speed * i / rate).toFixed(3)} ${(-mm).toFixed(3)}`
        move = false
      }
    }
    // Give tall deflections more paper without changing gain or clipping peaks.
    const baseline = height + 5 * Math.ceil(above / 5)
    height = baseline + 5 * Math.ceil(below / 5)
    traces += `<g transform="translate(0 ${baseline})" font-size="3.7" font-weight="bold">${labels}
      <path d="${path}" fill="none" stroke="#171717" stroke-width=".28" stroke-linejoin="round"/></g>`
  }
  height += 5
  const span = samples < count ? 'First 10 s' : `${+(samples / rate).toFixed(3)} s`
  const sheet = `<svg xmlns="http://www.w3.org/2000/svg" width="265mm" height="${height + 8}mm" viewBox="0 0 265 ${height + 8}" font-family="Arial, sans-serif">
    <pattern id="paper" patternUnits="userSpaceOnUse" width="5" height="5">
      <path stroke="#f6d8d8" stroke-width=".12" d="M1 0v5M2 0v5M3 0v5M4 0v5M0 1h5M0 2h5M0 3h5M0 4h5"/>
      <rect width="5" height="5" fill="none" stroke="#e7a4a4" stroke-width=".19"/>
    </pattern>
    <rect width="100%" height="100%" fill="white"/>
    <rect width="265" height="${height}" fill="url(#paper)"/>
    ${traces}
    <g font-size="3.3" transform="translate(0 ${height + 5.5})">
      <text x="3">${speed} mm/s  ${gain} mm/mV</text>
      <text x="262" text-anchor="end">${rate} Hz  ${span}</text>
    </g></svg>`
  return 'data:image/svg+xml,' + encodeURIComponent(sheet)
}

function clearAttachment() {
  if (attachment?.blob) URL.revokeObjectURL(attachment.url)
  attachment = null
}

function setReasoning(open) {
  reasoning.hidden = !open
  toggleReasoning.setAttribute('aria-pressed', String(open))
  if (open) reasoningBody.scrollTop = reasoningBody.scrollHeight
}
toggleReasoning.onclick = () => setReasoning(reasoning.hidden)
$('#close-reasoning').onclick = () => setReasoning(false)

document.addEventListener('click', event => {
  if (!model.contains(event.target)) model.open = false
})
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') model.open = false
})
$('#model .menu').onclick = event => {
  const choice = event.target.closest('button')?.value
  if (!choice) return
  model.open = false
  if (choice === backend) return
  if (messages.length) {
    error.textContent = 'Restart the conversation to switch models.'
    return
  }
  if (choice === 'orah' && attachment?.type === 'image') {
    error.textContent = 'Orah only accepts ECG XML or text. Remove the image or restart.'
    return
  }
  backend = choice
  error.textContent = ''
  refresh()
  input.focus()
}

async function attach(files) {
  if (!files.length || busy) return
  const selected = files[0]
  const type = classifyFile(selected)
  if (backend === 'orah' && messages.length) {
    error.textContent = 'Orah only accepts an ECG XML on the first turn.'
  } else if (attachment || files.length !== 1) {
    error.textContent = 'Attach one file per message.'
  } else if (backend === 'orah' && type !== 'xml') {
    error.textContent = 'Orah only supports 12-lead ECG XML files.'
  } else if (!type) {
    error.textContent = 'Choose an ECG XML or image file.'
  } else if (!selected.size) {
    error.textContent = 'Choose a nonempty file.'
  } else {
    try {
      const url = type === 'xml' ? plotEcg(parseMuseXml(await selected.text())) : URL.createObjectURL(selected)
      attachment = { name: selected.name || (type === 'xml' ? 'ecg.xml' : 'image'), type, file: selected, url, blob: type === 'image' }
      error.textContent = ''
      refresh()
      input.focus()
    } catch (err) {
      error.textContent = err.message || 'Could not read ECG XML.'
    }
  }
}

$('#attach').onclick = () => file.click()
file.onchange = () => { attach(file.files); file.value = '' }
$('#attachment button').onclick = () => {
  clearAttachment()
  error.textContent = ''
  refresh()
  input.focus()
}
document.addEventListener('dragover', event => {
  if (window.ECG?.activeTab !== 'chat') return
  event.preventDefault()
  if (event.dataTransfer.types.includes('Files') && !(backend === 'orah' && messages.length)) {
    form.classList.add('dragging')
  }
})
document.addEventListener('dragleave', event => {
  if (window.ECG?.activeTab !== 'chat') return
  if (!event.relatedTarget) form.classList.remove('dragging')
})
document.addEventListener('drop', event => {
  if (window.ECG?.activeTab !== 'chat') return
  event.preventDefault()
  form.classList.remove('dragging')
  attach(event.dataTransfer.files)
})
document.addEventListener('paste', event => {
  if (window.ECG?.activeTab !== 'chat') return
  if (event.clipboardData.files.length) {
    event.preventDefault()
    attach(event.clipboardData.files)
  }
})

function readFile(selected) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(selected)
  })
}

input.oninput = () => { error.textContent = ''; resizeInput() }
input.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    form.requestSubmit()
  }
}

reset.onclick = () => {
  runId++
  controller?.abort()
  controller = null
  fetch(`/api/${backend}/reset`, { method: 'POST' }).catch(() => {})
  messages.length = 0
  for (const url of blobUrls) URL.revokeObjectURL(url)
  blobUrls.length = 0
  clearAttachment()
  usedTokens = 0
  tokensPerSec = null
  busy = false
  thread.replaceChildren()
  reasoningBody.replaceChildren()
  reasoningStatus.textContent = ''
  input.value = ''
  error.textContent = ''
  refresh()
  input.focus()
}

preview.onerror = () => { preview.hidden = true; main.classList.remove('has-preview') }

const enlarged = $('#enlarged')
main.addEventListener('click', event => {
  const image = event.target.closest('.plot')?.querySelector('img')
  if (!image) return
  enlarged.querySelector('img').src = image.src
  enlarged.showModal()
  enlarged.scrollTo(0, 0)
})
enlarged.onclick = () => enlarged.close()

function createTraceAppender(container) {
  const turn = document.createElement('div')
  turn.className = 'r-turn'
  let text = '', block = null, raf = 0
  const stickScroll = () => container.scrollHeight - container.scrollTop - container.clientHeight < 48
  const flush = () => {
    raf = 0
    if (!block) return
    const stick = stickScroll()
    const cleaned = text.replace(/<think>\n?/g, '').replace(/<\/think>/g, '\n\n').replace(/<done\s*\/?>\s*$/, '')
    block.replaceChildren(renderContent(cleaned))
    if (stick) container.scrollTop = container.scrollHeight
  }
  return {
    delta(chunk) {
      if (!turn.isConnected) container.append(turn)
      if (!block) { block = document.createElement('div'); turn.append(block) }
      text += chunk
      if (!raf) raf = requestAnimationFrame(flush)
    },
    result(ev) {
      if (raf) { cancelAnimationFrame(raf); flush() }
      if (!turn.isConnected) container.append(turn)
      const stick = stickScroll()
      const box = document.createElement('div')
      box.className = 'r-out' + (ev.returncode ? ' fail' : '')
      box.append(element('div', ev.returncode ? `Exit ${ev.returncode}` : 'Output'), element('pre', (ev.output || '').trimEnd() || '(no output)'))
      turn.append(box)
      text = ''
      block = null
      if (stick) container.scrollTop = container.scrollHeight
    },
    flush() { if (raf) { cancelAnimationFrame(raf); flush() } },
    cancel() { if (raf) cancelAnimationFrame(raf); turn.remove() },
  }
}

form.onsubmit = async event => {
  event.preventDefault()
  const content = input.value.trim()
  if (!content || busy) return
  const id = ++runId
  busy = true
  error.textContent = ''
  model.open = false

  const pending = attachment
  attachment = null
  let plot = null
  if (pending) {
    plot = preview.parentElement.cloneNode(false)
    const image = new Image()
    image.src = pending.url
    image.alt = pending.name
    image.onerror = () => plot.remove()
    plot.append(image)
    thread.append(plot)
  }
  const user = element('div', content)
  user.className = 'user'
  if (pending) user.prepend(element('small', pending.name))
  const reply = element('div', 'Thinking…')
  reply.className = 'pending'
  thread.append(user, reply)
  const message = { role: 'user', content }
  messages.push(message)
  input.value = ''

  const trace = createTraceAppender(reasoningBody)
  reasoningStatus.textContent = 'Thinking…'

  refresh()
  thread.scrollTop = thread.scrollHeight
  controller = new AbortController()

  try {
    if (pending) {
      pending.data ??= await readFile(pending.file)
      message.file = { type: pending.type, data: pending.data }
    }
    const data = await streamRequest('/api/' + backend, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
      signal: controller.signal,
    }, ev => {
      if (id !== runId) return
      if (ev.type === 'status' && ev.text) {
        reply.textContent = ev.text
        reasoningStatus.textContent = ev.text
      } else if (ev.type === 'delta' && ev.text) {
        trace.delta(ev.text)
      } else if (ev.type === 'result') {
        trace.result(ev)
      } else if (ev.type === 'usage') {
        if (typeof ev.tokens === 'number') usedTokens = ev.tokens
        if (ev.tokens_per_sec > 0) tokensPerSec = ev.tokens_per_sec
        refresh()
      }
    })
    if (id !== runId) return
    if (pending?.blob) blobUrls.push(pending.url)
    trace.flush()
    if (typeof data.tokens === 'number') usedTokens = data.tokens
    if (data.tokens_per_sec > 0) tokensPerSec = data.tokens_per_sec
    messages.push({ role: 'assistant', content: data.answer })
    reply.className = 'assistant'
    const label = (backend === 'agent' ? 'Agent' : 'Orah') + (data.tokens_per_sec > 0 ? ` · ${data.tokens_per_sec.toFixed(1)} tok/s` : '')
    reply.replaceChildren(element('small', label), renderContent(data.answer))
    reply.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  } catch (err) {
    if (id !== runId) return
    trace.cancel()
    plot?.remove()
    user.remove()
    reply.remove()
    messages.pop()
    attachment = pending
    input.value = content
    error.textContent = err.message
  } finally {
    if (id !== runId) {
      if (pending?.blob) URL.revokeObjectURL(pending.url)
    } else {
      controller = null
      busy = false
      reasoningStatus.textContent = ''
      refresh()
      input.focus({ preventScroll: true })
    }
  }
}

window.ECG = {
  activeTab: 'chat',
  $,
  element,
  streamRequest,
  parseMuseXml,
  plotEcg,
  readFile,
  setReasoning,
  createTraceAppender,
  focusChat: () => input.focus({ preventScroll: true }),
}

refresh()
