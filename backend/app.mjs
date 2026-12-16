import express from 'express'
import { access, constants, readdir, lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Manager } from '../cron/manager.mjs'

const frontend = fileURLToPath(new URL('../frontend/', import.meta.url))
const missing = 'Папка scripts не подключена. Проверьте настройки Docker volume и переменную окружения SCRIPTS_DIR.'
const denied = 'Нет доступа к папке scripts. Проверьте права на чтение и вход в каталог.'

async function discover(root) {
  const entries = await readdir(root, { withFileTypes: true })
  // Listing an empty directory can succeed without permission to traverse it.
  await access(root, constants.X_OK)
  const names = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = join(root, entry.name, 'index.js')
    try {
      if ((await lstat(file)).isFile()) names.push(entry.name)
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

  // The dashboard polls every two seconds. Log only changes in directory state.
  async function checkScripts() {
    try {
      const names = await discover(root)
      const state = names.length ? 'ready' : 'empty'
      if (state !== lastState) {
        console.info(names.length ? 'Папка scripts доступна.' : 'Добавьте ваш первый скрипт в папку scripts.', root)
      }
      lastState = state
      return { names }
    } catch (error) {
      let message = 'Не удалось прочитать папку scripts.'
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) message = missing
      if (['EACCES', 'EPERM'].includes(error.code)) message = denied
      if (lastState !== message) console.error(message, root, error.code, error.path)
      lastState = message
      return { message }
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
    res.json(names.map(name => ({ name, status: manager.status(name) })))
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
  return { app, manager, checkScripts }
}
