import { Cron } from '/vendor/croner.js'

const body = document.querySelector('tbody')
const count = document.querySelector('#count')
const empty = document.querySelector('#empty')
const emptyTitle = empty.querySelector('h2')
const emptyHint = empty.querySelector('p')
const defaultTitle = emptyTitle.textContent
const connection = document.querySelector('#connection')
const error = document.querySelector('#error')
const template = document.querySelector('#row')
const statusLabels = {
  not_running: 'Not running',
  executing: 'Executing',
  waiting: 'Waiting',
  stopped: 'Stopped',
  failed: 'Failed'
}
const rows = new Map()
const pending = new Set()
let timezone
let snapshot
let retryDelay = 1000

function isValid(expression) {
  if (!expression) return true
  if (expression.split(/\s+/).length !== 5) return false
  try {
    const job = new Cron(expression, { mode: '5-part', timezone })
    return Boolean(job.getPattern() && job.nextRun())
  } catch {
    return false
  }
}

function controls(row, name) {
  const input = row.querySelector('input')
  const cron = input.value.trim()
  const edited = cron !== input.dataset.saved
  const invalid = edited && !isValid(cron)
  const running = row.querySelector('.status').dataset.status === 'executing'
  const active = row.querySelector('.active')
  const scheduled = input.dataset.scheduled === 'true'
  active.hidden = !scheduled || !edited
  active.textContent = active.hidden ? '' : 'Действует ' + input.dataset.saved
  input.setAttribute('aria-invalid', String(invalid))
  row.querySelector('.invalid').hidden = !invalid
  const locked = !snapshot || pending.has(name)
  input.disabled = locked
  for (const button of row.querySelectorAll('button')) {
    button.disabled = locked || (invalid && button.value !== 'stop') ||
      (button.value === 'start' && (running || scheduled)) ||
      (button.value === 'stop' && !running && !scheduled)
  }
}

function render(scripts) {
  count.hidden = false
  count.textContent = scripts.length
  empty.hidden = scripts.length > 0
  const names = new Set(scripts.map(script => script.name))
  for (const [name, row] of rows) {
    if (!names.has(name)) {
      row.remove()
      rows.delete(name)
    }
  }

  scripts.forEach(({ name, status, cron = '', scheduled = false }, index) => {
    let row = rows.get(name)
    if (!row) {
      row = template.content.firstElementChild.cloneNode(true)
      row.querySelector('.name span').textContent = name
      const input = row.querySelector('input')
      input.setAttribute('aria-label', 'Cron · ' + name)
      input.addEventListener('input', () => controls(row, name))
      for (const button of row.querySelectorAll('button')) {
        button.title = button.textContent.trim() + ' · ' + name
        button.setAttribute('aria-label', button.title)
        button.addEventListener('click', () => send(name, button.value))
      }
      rows.set(name, row)
    }
    if (row !== body.children[index]) body.insertBefore(row, body.children[index] || null)
    row.cells[0].textContent = index + 1
    const badge = row.querySelector('.status')
    badge.textContent = statusLabels[status]
    badge.dataset.status = status
    const input = row.querySelector('input')
    // Keep an unsent edit when a process exits or another tab changes the schedule.
    if (input.dataset.saved === undefined || input.value.trim() === input.dataset.saved) input.value = cron
    input.dataset.saved = cron
    input.title = 'Минута, час, день месяца, месяц, день недели (' + timezone + '). Например, 0 9 * * *'
    row.querySelector('.cron label span').textContent = 'Cron\n' + timezone
    input.dataset.scheduled = String(scheduled)
    controls(row, name)
  })
}

function connect() {
  const url = new URL('/ws', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url)
  socket.onmessage = event => {
    const { scripts, message, timezone: zone } = JSON.parse(event.data)
    timezone = zone
    document.querySelector('#timezone').textContent = zone || ''
    retryDelay = 1000
    snapshot = scripts
    render(scripts || [])
    emptyTitle.textContent = message || defaultTitle
    emptyHint.hidden = Boolean(message)
    count.hidden = Boolean(message)
    connection.dataset.state = message ? 'offline' : 'ok'
    connection.textContent = message ? 'Скрипты недоступны' : 'Сервис доступен'
  }
  socket.onclose = () => {
    snapshot = undefined
    connection.dataset.state = 'offline'
    connection.textContent = 'Нет связи с сервером'
    empty.hidden = true
    for (const button of body.querySelectorAll('button, input')) button.disabled = true
    setTimeout(connect, retryDelay)
    retryDelay = Math.min(retryDelay * 2, 10000)
  }
}

async function send(name, action) {
  pending.add(name)
  error.hidden = true
  const row = rows.get(name)
  const cron = row.querySelector('input').value.trim()
  controls(row, name)
  try {
    const response = await fetch('/api/scripts/' + encodeURIComponent(name) + '/' + action, {
      method: 'POST',
      headers: { 'X-Cron-Action': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(action === 'stop' ? {} : { cron }),
      signal: AbortSignal.timeout(10000)
    })
    if (!response.ok) throw new Error()
  } catch {
    error.textContent = 'Не удалось подтвердить команду ' + action + ' для «' + name + '». Проверьте статус скрипта.'
    error.hidden = false
  } finally {
    pending.delete(name)
    if (snapshot) render(snapshot)
  }
}

connect()
