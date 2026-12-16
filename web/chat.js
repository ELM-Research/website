const $ = selector => document.querySelector(selector)
const form = $('form')
const input = $('textarea')
const file = $('#file')
const thread = $('#thread')
const model = $('#model')
const error = $('#error')
const messages = []
const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.gif', '.bmp',
  '.tif', '.tiff', '.avif', '.heic', '.heif', '.ppm', '.pgm',
  '.pbm', '.pnm', '.tga', '.ico', '.jp2', '.j2k', '.qoi',
])
let backend = 'agent'
let attachment = null
let busy = false

function resizeInput() {
  input.style.height = 'auto'
  input.style.height = input.scrollHeight + 'px'
}

function refresh() {
  const orah = backend === 'orah'
  file.accept = orah ? '.xml' : '.xml,image/*'
  $('#attach').title = orah ? 'Attach 12-lead ECG XML' : 'Attach ECG XML or image'
  $('#attach').hidden = !!attachment || messages.length > 0
  $('#attachment').hidden = !attachment || messages.length > 0
  $('#attachment span').textContent = attachment?.name || ''
  $('#model summary span').textContent = orah ? 'ECG Language Model' : 'Agent'
  for (const button of model.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.value === backend)
  }
  input.placeholder = messages.length ? 'Ask a follow-up…' :
    orah && !attachment ? 'Attach a 12-lead ECG XML file…' : 'Ask about an ECG…'
  resizeInput()
  $('main').classList.toggle('active', messages.length > 0)
  $('#reset').hidden = !messages.length
  form.inert = busy
  $('#send').disabled = busy
}

function element(tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

async function request(url, options) {
  const response = await fetch(url, options)
  let data = null
  try {
    data = await response.json()
  } catch {
    data = null
  }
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
  if (choice === 'orah' && attachment?.type === 'image') {
    error.textContent = 'Orah needs ECG XML. Remove the image or start a new chat.'
    return
  }
  if (choice === 'orah' && messages.length && !attachment) {
    error.textContent = 'Start a new chat with ECG XML to use Orah.'
    return
  }
  backend = choice
  error.textContent = ''
  refresh()
  input.focus()
}

function attach(files) {
  if (!files.length || busy) return
  const selected = files[0]
  const type = classifyFile(selected)
  if (messages.length || attachment || files.length !== 1) {
    error.textContent = 'Attach one file at the start of a chat.'
  } else if (backend === 'orah' && type !== 'xml') {
    error.textContent = 'Orah requires a 12-lead ECG XML file.'
  } else if (!type) {
    error.textContent = 'Choose an ECG XML or image file.'
  } else if (!selected.size) {
    error.textContent = 'Choose a nonempty file.'
  } else {
    attachment = { name: selected.name || (type === 'xml' ? 'ecg.xml' : 'image'), type, file: selected }
    error.textContent = ''
    refresh()
    input.focus()
  }
}

$('#attach').onclick = () => file.click()
file.onchange = () => { attach(file.files); file.value = '' }
$('#attachment button').onclick = () => {
  attachment = null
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

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

input.oninput = () => {
  error.textContent = ''
  resizeInput()
}
input.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    form.requestSubmit()
  }
}
$('#reset').onclick = () => location.reload()
form.onsubmit = async event => {
  event.preventDefault()
  const content = input.value.trim()
  if (!content || busy) return
  if (backend === 'orah' && !attachment) {
    error.textContent = 'Attach a 12-lead ECG XML file for Orah.'
    return
  }
  busy = true
  error.textContent = ''
  model.open = false
  const user = element('div', content)
  user.className = 'user'
  if (attachment && !messages.length) user.prepend(element('small', attachment.name))
  const reply = element('div', 'Thinking…')
  reply.className = 'pending'
  thread.append(user, reply)
  messages.push({ role: 'user', content })
  input.value = ''
  refresh()
  reply.scrollIntoView({ block: 'end' })

  try {
    const payload = { messages }
    if (attachment) {
      attachment.data ??= await readFile(attachment.file)
      payload.file = { type: attachment.type, data: attachment.data }
    }
    const { answer } = await request('/api/' + backend, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })
    messages.push({ role: 'assistant', content: answer })
    reply.className = 'assistant'
    reply.replaceChildren(element('small', backend === 'agent' ? 'Agent' : 'Orah'), answer)
    reply.scrollIntoView({ block: 'nearest' })
  } catch (err) {
    user.remove()
    reply.remove()
    messages.pop()
    input.value = content
    error.textContent = err.message
  } finally {
    busy = false
    refresh()
    input.focus({ preventScroll: true })
  }
}
refresh()
