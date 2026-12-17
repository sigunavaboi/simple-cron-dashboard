import express from 'express'
import { access, constants, readdir, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watchScripts } from './watcher.mjs'
import { createUpdates } from './updates.mjs'
import { Manager } from '../cron/manager.mjs'

const frontend = fileURLToPath(new URL('../frontend/', import.meta.url))
const missing = 'Папка scripts не подключена. Проверьте настройки Docker volume и переменную окружения SCRIPTS_DIR.'
const denied = 'Нет доступа к папке scripts. Проверьте права на чтение и вход в каталог.'

async function discover(root, onDirectories) {
  const entries = await readdir(root, { withFileTypes: true })
  // Listing an empty directory can succeed without permission to traverse it.
  await access(root, constants.X_OK)
  const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  onDirectories(directories)
  const names = []
  for (const name of directories) {
    const file = join(root, name, 'index.js')
    try {
      if ((await lstat(file)).isFile()) names.push(name)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return names.sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }))
}

export function createApp(root = process.env.SCRIPTS_DIR || '/scripts') {
  root = resolve(root)
  const app = express()
  const manager = new Manager()
  let lastState
  let watcher
  let updates
  let current
  let lastScan = Promise.resolve()
  let queued = false

  function withStatus(names) {
    return names.map(name => ({ name, status: manager.status(name) }))
  }

  function publish() {
    if (current) updates?.publish(current.message ? current : { scripts: withStatus(current.names) })
  }

  async function scan() {
    try {
      const names = await discover(root, directories => watcher?.sync(directories))
      const state = names.length ? 'ready' : 'empty'
      if (state !== lastState) {
        console.info(names.length ? 'Папка scripts доступна.' : 'Добавьте ваш первый скрипт в папку scripts.', root)
      }
      lastState = state
      current = { names }
    } catch (error) {
      let message = 'Не удалось прочитать папку scripts.'
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) message = missing
      if (['EACCES', 'EPERM'].includes(error.code)) message = denied
      if (lastState !== message) console.error(message, root, error.code, error.path)
      lastState = message
      current = { message }
    }
    publish()
    return current
  }

  // Keep at most one scan queued. Commands always wait for a scan begun after their arrival.
  function checkScripts() {
    if (!queued) {
      queued = true
      lastScan = lastScan.then(() => {
        queued = false
        return scan()
      })
    }
    return lastScan
  }

  async function startUpdates(server, options) {
    updates = createUpdates(server)
    watcher = watchScripts(root, checkScripts, options)
    manager.on('change', publish)
    await checkScripts()
    return () => {
      manager.off('change', publish)
      watcher.close()
      watcher = undefined
      updates.close()
      updates = undefined
    }
  }

  app.disable('x-powered-by')
  app.use((req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
    res.set('Cache-Control', 'no-store')
    next()
  })

  app.get('/api/scripts', async (req, res) => {
    const { names, message } = await checkScripts()
    if (message) return res.status(503).json({ message })
    res.json(withStatus(names))
  })

  app.post('/api/scripts/:name/:action', async (req, res) => {
    // Cross-origin forms cannot send this header. CORS is disabled.
    if (req.get('X-Cron-Action') !== '1') return res.sendStatus(403)
    const { name, action } = req.params
    if (!['start', 'stop', 'restart'].includes(action)) return res.sendStatus(404)
    const { names, message } = await checkScripts()
    if (message) return res.status(503).json({ message })
    if (!names.includes(name)) return res.sendStatus(404)

    const accepted = await manager.run(name, join(root, name), action)
    if (!accepted) return res.sendStatus(409)
    res.json({ name, status: manager.status(name) })
  })

  app.use(express.static(frontend))
  app.use((error, req, res, next) => {
    console.error(error)
    res.sendStatus(error.status === 400 ? 400 : 500)
  })
  return { app, manager, checkScripts, startUpdates }
}
