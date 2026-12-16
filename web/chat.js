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

const messages = []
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
let maxTokens = null
let tokensPerSec = null
let runId = 0

function resizeInput() {
  input.style.height = 'auto'
  input.style.height = input.scrollHeight + 'px'
}

function refresh() {
  const orah = backend === 'orah'
  const atLimit = maxTokens != null && usedTokens >= maxTokens
  const showPreview = !messages.length && !!attachment?.url
  file.accept = orah ? '.xml' : '.xml,image/*'
  $('#attach').title = orah ? 'Attach 12-lead ECG XML' : 'Attach ECG XML or image'
  $('#attach').hidden = !!attachment || messages.length > 0
  $('#attachment').hidden = !attachment || messages.length > 0
  $('#attachment span').textContent = attachment?.name || ''
  $('#model summary span').textContent = orah ? 'ECG Language Model' : 'Agent'
  for (const button of model.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.value === backend)
  }
  input.placeholder = messages.length ? 'Ask a follow-up…' : 'Ask about an ECG…'
  resizeInput()
  main.classList.toggle('active', messages.length > 0)
  main.classList.toggle('has-preview', showPreview)
  preview.hidden = !showPreview
  if (showPreview && preview.src !== attachment.url) {
    preview.src = attachment.url
    preview.alt = attachment.name
  }
  const limitText = maxTokens ? maxTokens.toLocaleString() : '—'
  const speedText = tokensPerSec ? ` · ${tokensPerSec.toFixed(1)} tok/s` : ''
  stats.textContent = `${usedTokens.toLocaleString()} / ${limitText} tokens${speedText}`
  stats.classList.toggle('limit', atLimit)
  reset.disabled = !messages.length && !attachment && !busy
  form.inert = busy
  $('#send').disabled = busy || atLimit
}

function element(tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

async function fetchLimits(target) {
  try {
    const response = await fetch('/api/' + target)
    if (!response.ok) return
    const data = await response.json()
    if (target === backend && data?.max_tokens > 0) {
      maxTokens = data.max_tokens
      refresh()
    }
  } catch {}
}

async function request(url, options) {
  const response = await fetch(url, options)
  let data = null
  try { data = await response.json() } catch {}
  if (!response.ok) throw new Error(data?.error || response.statusText || 'Request failed.')
  return data
}

function classifyFile(selected) {
  const name = selected.name || ''
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.slice(dot).toLowerCase() : ''
  if (extension === '.xml') return 'xml'
  if (selected.type.startsWith('image/') || IMAGE_EXTENSIONS.has(extension)) return 'image'
  return null
}

function parseMuseXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  const rhythm = [...doc.querySelectorAll('RestingECG > Waveform')]
    .find(w => w.querySelector('WaveformType')?.textContent.trim() === 'Rhythm')
  const rate = Number(rhythm?.querySelector('SampleBase')?.textContent)
  if (!rhythm || !(rate > 0)) throw new Error('Could not read ECG XML.')
  const leads = {}
  for (const el of rhythm.querySelectorAll('LeadData')) {
    const id = LEAD_ALIASES[el.querySelector('LeadID')?.textContent.trim().toUpperCase()]
    if (!id) continue
    const scale = Number(el.querySelector('LeadAmplitudeUnitsPerBit')?.textContent) *
      (el.querySelector('LeadAmplitudeUnits')?.textContent.trim().toUpperCase() === 'MILLIVOLTS' ? 1 : 1e-3)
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

function plotEcg({ rate, leads }) {
  const px = 3, rows = 6, cols = 2, leftMm = 4, heightMm = 48
  const duration = leads[0].length / rate
  const widthMm = Math.max(1, Math.ceil(duration * 25))
  const panelW = (leftMm + widthMm + 2) * px
  const panelH = heightMm * px
  const canvas = document.createElement('canvas')
  canvas.width = cols * panelW
  canvas.height = rows * panelH
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  for (let i = 0; i < LEADS.length; i++) {
    const ox = Math.floor(i / rows) * panelW
    const oy = (i % rows) * panelH
    const left = ox + leftMm * px
    const right = left + widthMm * px
    const mid = oy + panelH / 2

    for (const [major, color, width] of [[false, '#f9e6e6', 1], [true, '#e7a5a5', 1.5]]) {
      ctx.beginPath()
      ctx.strokeStyle = color
      ctx.lineWidth = width
      for (let mm = 0; mm <= widthMm; mm++) {
        if ((mm % 5 === 0) !== major) continue
        ctx.moveTo(left + mm * px + 0.5, oy)
        ctx.lineTo(left + mm * px + 0.5, oy + panelH)
      }
      for (let mm = 0; mm < heightMm; mm++) {
        const y = oy + mm * px
        if ((Math.abs(y - mid) % (5 * px) === 0) !== major) continue
        ctx.moveTo(left, y + 0.5)
        ctx.lineTo(right, y + 0.5)
      }
      ctx.stroke()
    }

    const sig = leads[i]
    const sorted = Float32Array.from(sig).sort()
    const offset = sorted[sorted.length >> 1]
    const stepX = sig.length > 1 ? (duration * 25 * px) / (sig.length - 1) : 0
    ctx.save()
    ctx.beginPath()
    ctx.rect(left, oy, right - left, panelH)
    ctx.clip()
    ctx.beginPath()
    ctx.strokeStyle = '#141414'
    ctx.lineWidth = 2
    sig.forEach((v, s) => {
      const x = left + s * stepX, y = mid - 10 * px * (v - offset)
      s ? ctx.lineTo(x, y) : ctx.moveTo(x, y)
    })
    ctx.stroke()
    ctx.restore()

    ctx.font = '600 24px -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif'
    ctx.fillStyle = 'rgba(255,255,255,0.82)'
    ctx.fillRect(left + 4, oy + 5, ctx.measureText(LEADS[i]).width + 8, 26)
    ctx.fillStyle = '#141414'
    ctx.fillText(LEADS[i], left + 8, oy + 26)
  }
  return canvas.toDataURL('image/png')
}

function clearAttachment() {
  if (attachment?.blob) URL.revokeObjectURL(attachment.url)
  attachment = null
}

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
  maxTokens = null
  error.textContent = ''
  refresh()
  fetchLimits(backend)
  input.focus()
}

async function attach(files) {
  if (!files.length || busy) return
  const selected = files[0]
  const type = classifyFile(selected)
  if (messages.length || attachment || files.length !== 1) {
    error.textContent = 'Attach one file at the start of a chat.'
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
document.ondragover = event => {
  event.preventDefault()
  if (event.dataTransfer.types.includes('Files')) form.classList.add('dragging')
}
document.ondragleave = event => {
  if (!event.relatedTarget) form.classList.remove('dragging')
}
document.ondrop = event => {
  event.preventDefault()
  form.classList.remove('dragging')
  attach(event.dataTransfer.files)
}
document.onpaste = event => {
  if (event.clipboardData.files.length) {
    event.preventDefault()
    attach(event.clipboardData.files)
  }
}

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
  fetch(`/api/${backend}/reset`, { method: 'POST' }).catch(() => {})
  messages.length = 0
  clearAttachment()
  usedTokens = 0
  tokensPerSec = null
  busy = false
  thread.replaceChildren()
  input.value = ''
  error.textContent = ''
  refresh()
  input.focus()
}

preview.onerror = () => { preview.hidden = true; main.classList.remove('has-preview') }

form.onsubmit = async event => {
  event.preventDefault()
  const content = input.value.trim()
  if (!content || busy) return
  if (maxTokens != null && usedTokens >= maxTokens) {
    error.textContent = 'Token limit reached. Restart the conversation to continue.'
    return
  }
  const id = ++runId
  busy = true
  error.textContent = ''
  model.open = false

  let plot = null
  if (attachment && !messages.length) {
    plot = document.createElement('img')
    plot.className = 'plot'
    plot.src = attachment.url
    plot.alt = attachment.name
    plot.onerror = () => plot.remove()
    thread.append(plot)
  }
  const user = element('div', content)
  user.className = 'user'
  if (attachment && !messages.length) user.prepend(element('small', attachment.name))
  const reply = element('div', 'Thinking…')
  reply.className = 'pending'
  thread.append(user, reply)
  messages.push({ role: 'user', content })
  input.value = ''
  refresh()
  thread.scrollTop = thread.scrollHeight

  try {
    const payload = { messages }
    if (attachment) {
      attachment.data ??= await readFile(attachment.file)
      payload.file = { type: attachment.type, data: attachment.data }
    }
    const data = await request('/api/' + backend, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })
    if (id !== runId) return
    if (typeof data.tokens === 'number') usedTokens = data.tokens
    if (data.max_tokens > 0) maxTokens = data.max_tokens
    if (data.tokens_per_sec > 0) tokensPerSec = data.tokens_per_sec
    messages.push({ role: 'assistant', content: data.answer })
    reply.className = 'assistant'
    const label = (backend === 'agent' ? 'Agent' : 'Orah') + (data.tokens_per_sec > 0 ? ` · ${data.tokens_per_sec.toFixed(1)} tok/s` : '')
    reply.replaceChildren(element('small', label), data.answer)
    reply.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  } catch (err) {
    if (id !== runId) return
    plot?.remove()
    user.remove()
    reply.remove()
    messages.pop()
    input.value = content
    error.textContent = err.message
  } finally {
    if (id === runId) {
      busy = false
      refresh()
      input.focus({ preventScroll: true })
    }
  }
}

refresh()
fetchLimits(backend)
