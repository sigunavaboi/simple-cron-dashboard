const body = document.querySelector('tbody')
const count = document.querySelector('#count')
const empty = document.querySelector('#empty')
const emptyTitle = empty.querySelector('h2')
const emptyHint = empty.querySelector('p')
const defaultTitle = emptyTitle.textContent
const connection = document.querySelector('#connection')
const error = document.querySelector('#error')
const template = document.querySelector('#row')
const rows = new Map()
const pending = new Set()
let revision = 0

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

  scripts.forEach(({ name, status }, index) => {
    let row = rows.get(name)
    if (!row) {
      row = template.content.firstElementChild.cloneNode(true)
      row.querySelector('.name span').textContent = name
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
    badge.textContent = status
    badge.dataset.status = status
    for (const button of row.querySelectorAll('button')) {
      button.disabled = pending.has(name) ||
        (button.value === 'start' && status === 'started') ||
        (button.value === 'stop' && status !== 'started')
    }
  })
}

async function refresh() {
  const request = ++revision
  try {
    const response = await fetch('/api/scripts', { signal: AbortSignal.timeout(6000) })
    if (!response.ok && response.status !== 503) throw new Error()
    const result = await response.json()
    if (request !== revision) return
    const message = response.status === 503 ? result.message : null
    render(message ? [] : result)
    emptyTitle.textContent = message || defaultTitle
    emptyHint.hidden = Boolean(message)
    count.hidden = Boolean(message)
    if (message) {
      connection.dataset.state = 'offline'
      connection.textContent = 'Скрипты недоступны'
      return
    }
    connection.dataset.state = 'ok'
    connection.textContent = 'Сервис доступен'
  } catch {
    if (request !== revision) return
    connection.dataset.state = 'offline'
    connection.textContent = 'Нет связи с сервером'
    empty.hidden = true
    for (const button of body.querySelectorAll('button')) button.disabled = true
  }
}

async function send(name, action) {
  pending.add(name)
  error.hidden = true
  for (const button of rows.get(name).querySelectorAll('button')) button.disabled = true
  try {
    const response = await fetch('/api/scripts/' + encodeURIComponent(name) + '/' + action, {
      method: 'POST',
      headers: { 'X-Cron-Action': '1' },
      signal: AbortSignal.timeout(10000)
    })
    if (!response.ok) throw new Error()
  } catch {
    error.textContent = 'Не удалось подтвердить команду ' + action + ' для «' + name + '». Проверьте статус скрипта.'
    error.hidden = false
  } finally {
    pending.delete(name)
    await refresh()
  }
}

async function poll() {
  await refresh()
  setTimeout(poll, 2000)
}
poll()
