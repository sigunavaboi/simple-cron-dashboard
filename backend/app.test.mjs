import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApp } from './app.mjs'

async function fixture(t, build = createApp) {
  const root = await mkdtemp(join(process.cwd(), '.test-scripts-'))
  const { app, manager } = build(root)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await manager.stopAll()
    await rm(root, { recursive: true, force: true })
  })
  const api = 'http://127.0.0.1:' + server.address().port + '/api/scripts'
  const list = async () => (await fetch(api)).json()
  async function add(name, source) {
    await mkdir(join(root, name), { recursive: true })
    await writeFile(join(root, name, 'index.js'), source)
  }
  async function command(name, action, expected = 200) {
    const response = await fetch(api + '/' + encodeURIComponent(name) + '/' + action, {
      method: 'POST', headers: { 'X-Cron-Action': '1' }
    })
    assert.equal(response.status, expected)
    if (response.ok) return response.json()
  }
  return { root, manager, api, list, add, command }
}

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await sleep(30)
  }
  assert.fail('Timed out waiting for script')
}

test('SCRIPTS_DIR controls discovery, working directory and execution', async t => {
  const previous = process.env.SCRIPTS_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.SCRIPTS_DIR
    else process.env.SCRIPTS_DIR = previous
  })
  const { root, list, add, command } = await fixture(t, directory => {
    process.env.SCRIPTS_DIR = directory
    return createApp()
  })
  await add('example', "require('node:fs').writeFileSync('cwd', process.cwd())")
  assert.deepEqual(await list(), [{ name: 'example', status: 'stopped' }])
  await command('example', 'start')
  await until(async () => (await list())[0].status === 'stopped')
  assert.equal(await readFile(join(root, 'example/cwd'), 'utf8'), join(root, 'example'))
  await rename(join(root, 'example/index.js'), join(root, 'example/other.js'))
  assert.deepEqual(await list(), [])
})

test('missing directory returns 503, stays absent and recovers without restart', async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const info = t.mock.method(console, 'info', () => {})
  const { root, api, list, command } = await fixture(t, directory => createApp(join(directory, 'scripts')))
  const dir = join(root, 'scripts')
  const response = await fetch(api)
  assert.equal(response.status, 503)
  assert.equal((await response.json()).message,
    'Папка scripts не подключена. Проверьте настройки Docker volume и переменную окружения SCRIPTS_DIR.')
  await command('demo', 'start', 503)
  assert.equal(errors.mock.callCount(), 1)
  assert.ok(errors.mock.calls[0].arguments.includes(dir))
  await mkdir(dir)
  assert.deepEqual(await list(), [])
  assert.deepEqual(await list(), [])
  assert.equal(info.mock.callCount(), 1)
  assert.equal(info.mock.calls[0].arguments[0], 'Добавьте ваш первый скрипт в папку scripts.')
  await mkdir(join(dir, 'demo'))
  await writeFile(join(dir, 'demo/index.js'), '')
  assert.deepEqual(await list(), [{ name: 'demo', status: 'stopped' }])
})

test('empty directory without search permission reports an access error', { skip: process.getuid?.() === 0 }, async t => {
  const root = await mkdtemp(join(process.cwd(), '.test-scripts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { checkScripts } = createApp(root)
  await chmod(root, 0o400)
  try {
    assert.match((await checkScripts()).message, /Нет доступа/)
  } finally {
    await chmod(root, 0o700)
  }
  assert.deepEqual((await checkScripts()).names, [])
})

test('permission failure is distinct and recoverable', { skip: process.getuid?.() === 0 }, async t => {
  const { root, api, list } = await fixture(t)
  await chmod(root, 0)
  try {
    const response = await fetch(api)
    assert.equal(response.status, 503)
    assert.match((await response.json()).message, /Нет доступа/)
  } finally {
    await chmod(root, 0o700)
  }
  assert.deepEqual(await list(), [])
})

test('discovery only accepts direct directories with a regular index.js', async t => {
  const { root, api, list, add, command } = await fixture(t)
  assert.deepEqual(await list(), [])
  await add('отчёт 1', '')
  await add('group/nested', '')
  await writeFile(join(root, 'single.js'), '')
  await writeFile(join(root, 'group/main.js'), '')
  await symlink(join(root, 'отчёт 1'), join(root, 'linked'), 'dir')
  await symlink(join(root, 'отчёт 1/index.js'), join(root, 'group/index.js'))
  assert.deepEqual(await list(), [{ name: 'отчёт 1', status: 'stopped' }])
  await command('отчёт 1', 'start')
  await command('group/nested', 'start', 404)
  await command('../backend', 'start', 404)
  await command('linked', 'start', 404)
  await command('отчёт 1', 'other', 404)
  assert.equal((await fetch(api + '/group/start', { method: 'POST' })).status, 403)
})

test('start is idempotent, restart replaces the process, stop waits for exit', async t => {
  const { root, list, add, command } = await fixture(t)
  await add('task', `
    const fs = require('node:fs')
    process.on('SIGTERM', () => setTimeout(() => {
      fs.appendFileSync('events', 'stop ')
      process.exit(0)
    }, 80))
    fs.appendFileSync('events', 'start ')
    setInterval(() => {}, 500)
  `)
  const events = () => readFile(join(root, 'task/events'), 'utf8').catch(() => '')
  assert.equal((await command('task', 'start')).status, 'started')
  await until(async () => await events() === 'start ')
  await command('task', 'start')
  await command('task', 'restart')
  await until(async () => await events() === 'start stop start ')
  assert.equal((await command('task', 'stop')).status, 'stopped')
  assert.equal(await events(), 'start stop start stop ')
  assert.equal((await list())[0].status, 'stopped')
})

test('success, failure, unexpected signal and manual retry without automatic restarts', async t => {
  const { root, list, add, command } = await fixture(t)
  for (const [source, expected] of [
    ['process.exit(0)', 'stopped'],
    ['process.exit(3)', 'failed'],
    ["process.kill(process.pid, 'SIGTERM')", 'failed'],
    ['process.exit(0)', 'stopped']
  ]) {
    await add('task', "require('node:fs').appendFileSync('runs', 'x'); " + source)
    await command('task', 'start')
    await until(async () => (await list())[0].status === expected)
  }
  await sleep(150)
  assert.equal(await readFile(join(root, 'task/runs'), 'utf8'), 'xxxx')
})

test('manual stop by signal is successful', async t => {
  const { root, list, add, command } = await fixture(t)
  await add('loop', "require('node:fs').writeFileSync('ready', 'ok'); setInterval(() => {}, 500)")
  await command('loop', 'start')
  await until(() => readFile(join(root, 'loop/ready')).catch(() => false))
  await command('loop', 'stop')
  assert.equal((await list())[0].status, 'stopped')
})

test('spawn error records failed and releases the command lock', async t => {
  const { root, manager, add, command } = await fixture(t)
  await assert.rejects(manager.run('missing', join(root, 'missing'), 'start'), { code: 'ENOENT' })
  assert.equal(manager.status('missing'), 'failed')
  await add('missing', 'process.exit(0)')
  await command('missing', 'start')
  await until(() => manager.status('missing') === 'stopped')
})
