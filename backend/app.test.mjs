import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createApp } from './app.mjs'

async function fixture(t, build = createApp) {
  const root = await mkdtemp(join(process.cwd(), '.test-scripts-'))
  const { app, manager, scheduler, startUpdates } = build(root, { dataDir: join(root, '.data'), timezone: 'UTC' })
  let stopUpdates
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    scheduler.close()
    stopUpdates?.()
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
  async function command(name, action, expected = 200, cron) {
    const response = await fetch(api + '/' + encodeURIComponent(name) + '/' + action, {
      method: 'POST',
      headers: { 'X-Cron-Action': '1', ...(cron !== undefined && { 'Content-Type': 'application/json' }) },
      body: cron === undefined ? undefined : JSON.stringify({ cron })
    })
    assert.equal(response.status, expected)
    if (response.ok) return response.json()
  }
  async function live(options) {
    stopUpdates = await startUpdates(server, options)
    return 'ws://127.0.0.1:' + server.address().port + '/ws'
  }
  return { root, manager, scheduler, api, list, add, command, live }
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
  const { root, list, add, command } = await fixture(t, (directory, options) => {
    process.env.SCRIPTS_DIR = directory
    return createApp(undefined, options)
  })
  await add('example', "require('node:fs').writeFileSync('cwd', process.cwd())")
  assert.deepEqual(await list(), [{ name: 'example', status: 'not_running' }])
  await command('example', 'start')
  await until(async () => (await list())[0].status === 'not_running')
  assert.equal(await readFile(join(root, 'example/cwd'), 'utf8'), join(root, 'example'))
  await rename(join(root, 'example/index.js'), join(root, 'example/other.js'))
  assert.deepEqual(await list(), [])
})

test('missing directory returns 503, stays absent and recovers without restart', async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const info = t.mock.method(console, 'info', () => {})
  const { root, api, list, command } = await fixture(t, (dir, options) => createApp(join(dir, 'scripts'), options))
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
  assert.deepEqual(await list(), [{ name: 'demo', status: 'not_running' }])
})

test('empty directory without search permission reports an access error', { skip: process.getuid?.() === 0 }, async t => {
  const root = await mkdtemp(join(process.cwd(), '.test-scripts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { checkScripts } = createApp(root, { dataDir: join(root, '.data') })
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

test('discovery only accepts direct directories with a regular entry file', async t => {
  const { root, api, list, add, command } = await fixture(t)
  assert.deepEqual(await list(), [])
  await add('отчёт 1', '')
  await add('group/nested', '')
  await writeFile(join(root, 'single.js'), '')
  await writeFile(join(root, 'group/index.ts'), '')
  await mkdir(join(root, 'group/index.cjs'))
  await symlink(join(root, 'отчёт 1/index.js'), join(root, 'group/index.mjs'))
  await command('group', 'start', 404)
  await writeFile(join(root, 'group/main.js'), '')
  await symlink(join(root, 'отчёт 1'), join(root, 'linked'), 'dir')
  await symlink(join(root, 'отчёт 1/index.js'), join(root, 'group/index.js'))
  assert.deepEqual(await list(), [{ name: 'отчёт 1', status: 'not_running' }])
  await command('отчёт 1', 'start')
  await command('group/nested', 'start', 404)
  await command('../backend', 'start', 404)
  await command('linked', 'start', 404)
  await command('отчёт 1', 'other', 404)
  assert.equal((await fetch(api + '/group/start', { method: 'POST' })).status, 403)
})

test('prefers js over mjs and mjs over cjs without duplicate rows', async t => {
  const { root, list, add, command, manager } = await fixture(t)
  const dir = join(root, 'task')
  await add('task', "require('node:fs').writeFileSync('result', 'js')")
  await writeFile(join(dir, 'index.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('result', 'mjs')")
  await writeFile(join(dir, 'index.cjs'), 'process.exit(1)')
  assert.deepEqual(await list(), [{ name: 'task', status: 'not_running' }])
  for (const ext of ['js', 'mjs']) {
    await command('task', 'start')
    await until(() => !manager.isRunning('task'))
    assert.equal(await readFile(join(dir, 'result'), 'utf8'), ext)
    await rm(join(dir, 'index.' + ext))
  }
})

for (const [file, source] of [
  ['index.mjs', "import { writeFileSync } from 'node:fs'; writeFileSync('result', 'esm')"],
  ['index.cjs', "require('node:fs').writeFileSync('result', 'commonjs')"]
]) {
  test(`discovers and runs ${file}`, async t => {
    const { root, list, command, manager } = await fixture(t)
    const dir = join(root, 'task')
    await mkdir(dir)
    await writeFile(join(dir, file), source)
    assert.deepEqual(await list(), [{ name: 'task', status: 'not_running' }])
    await command('task', 'start')
    await until(() => !manager.isRunning('task'))
    assert.equal(await readFile(join(dir, 'result'), 'utf8'), file === 'index.mjs' ? 'esm' : 'commonjs')
  })
}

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
  assert.equal((await command('task', 'start')).status, 'executing')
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
    ['process.exit(0)', 'not_running'],
    ['process.exit(3)', 'failed'],
    ["process.kill(process.pid, 'SIGTERM')", 'failed'],
    ['process.exit(0)', 'not_running']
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

test('Stop reports a nonzero exit from the script termination handler', async t => {
  const { root, list, add, command } = await fixture(t)
  await add('loop', `
    process.on('SIGTERM', () => process.exit(2))
    require('node:fs').writeFileSync('ready', 'ok')
    setInterval(() => {}, 500)
  `)
  await command('loop', 'start')
  await until(() => readFile(join(root, 'loop/ready')).catch(() => false))
  assert.equal((await command('loop', 'stop')).status, 'failed')
  assert.equal((await list())[0].status, 'failed')
})

test('spawn error records failed and releases the command lock', async t => {
  const { root, manager, add, command } = await fixture(t)
  await assert.rejects(manager.run('missing', join(root, 'missing'), 'start'), { code: 'ENOENT' })
  assert.equal(manager.status('missing'), 'failed')
  await add('missing', 'process.exit(0)')
  await command('missing', 'start')
  await until(() => manager.status('missing') === 'not_running')
})

async function subscribe(url) {
  const socket = new WebSocket(url)
  const messages = []
  socket.on('message', data => messages.push(JSON.parse(data)))
  await once(socket, 'open')
  await until(() => messages.length)
  return { socket, messages }
}

test('two subscribers share discovery, including index.mjs added to an empty folder', async t => {
  const { root, live } = await fixture(t)
  const dir = join(root, 'demo')
  await mkdir(dir)
  await symlink(dir, join(root, 'linked'), 'dir')
  const url = await live()
  const a = await subscribe(url)
  const b = await subscribe(url)
  assert.deepEqual(a.messages, [{ scripts: [], timezone: 'UTC' }])
  await writeFile(join(dir, 'index.mjs'), '')
  const ready = { timezone: 'UTC', scripts: [{ name: 'demo', status: 'not_running' }] }
  await until(() => b.messages.length === 2)
  assert.deepEqual(b.messages[1], ready)
  await rename(dir, join(root, 'renamed'))
  await until(() => a.messages[2]?.scripts[0]?.name === 'renamed')
  await rm(join(root, 'renamed/index.mjs'))
  await until(() => a.messages.length === 4 && b.messages.length === 4)
  assert.deepEqual(a.messages, b.messages)
  assert.deepEqual(b.messages[3], { scripts: [], timezone: 'UTC' })
})

test('WebSocket broadcasts real process transitions and sends current state on reconnect', async t => {
  const { live, add, command } = await fixture(t)
  await add('job', 'setInterval(() => {}, 500)')
  const url = await live()
  const a = await subscribe(url)
  const b = await subscribe(url)
  await command('job', 'start')
  await until(() => a.messages.length === 2 && b.messages.length === 2)
  b.socket.close()
  await once(b.socket, 'close')
  await command('job', 'restart')
  await command('job', 'stop')
  await add('job', 'process.exit(3)')
  await command('job', 'start')
  await until(() => a.messages.at(-1).scripts[0].status === 'failed')
  const c = await subscribe(url)
  assert.deepEqual(c.messages, [a.messages.at(-1)])
  await add('job', 'process.exit(0)')
  await command('job', 'start')
  await until(() => a.messages.at(-1).scripts[0].status === 'not_running')
  assert.deepEqual(a.messages.map(event => event.scripts[0].status), [
    'not_running', 'executing', 'stopped', 'executing', 'stopped', 'executing', 'failed', 'executing', 'not_running'
  ])
})

test('connections use cached data but commands still check files', async t => {
  t.mock.method(console, 'warn', () => {})
  const { root, live, add, command } = await fixture(t)
  const watchDir = () => { throw Object.assign(new Error(), { code: 'ENOSPC' }) }
  await add('old', '')
  const url = await live({ watchDir })
  await rm(join(root, 'old/index.js'))
  const a = await subscribe(url)
  const b = await subscribe(url)
  assert.equal(a.messages[0].scripts[0].name, 'old')
  assert.deepEqual(b.messages, a.messages)
  await command('old', 'start', 404)
  await until(() => b.messages.length === 2)
  assert.deepEqual(b.messages[1], { scripts: [], timezone: 'UTC' })
})

test('fallback recovers after watch failure and does not repeat unchanged snapshots', async t => {
  t.mock.method(console, 'warn', () => {})
  const watchDir = () => { throw Object.assign(new Error(), { code: 'ENOSPC' }) }
  const { live, add } = await fixture(t, (dir, options) => createApp(join(dir, 'scripts'), options))
  const client = await subscribe(await live({ watchDir, interval: 50 }))
  assert.match(client.messages[0].message, /не подключена/)
  await add('scripts/recovered', '')
  await until(() => client.messages.at(-1).scripts?.[0]?.name === 'recovered')
  await sleep(130)
  assert.equal(client.messages.filter(event => event.scripts?.length).length, 1)
})

test('WebSocket rejects cross-origin browser connections', async t => {
  const { live } = await fixture(t)
  const socket = new WebSocket(await live(), { origin: 'https://other.invalid' })
  const [error] = await once(socket, 'error')
  assert.match(error.message, /403/)
})

test('HTTP validates before stopping or replacing a schedule and publishes changes to both tabs', async t => {
  const { root, add, command, live, list } = await fixture(t)
  await add('task', "require('node:fs').appendFileSync('runs', 'x')")
  const url = await live()
  const a = await subscribe(url)
  const b = await subscribe(url)
  const first = '0 9 * * MON-FRI'
  const second = '30 10 * * *'
  for (const cron of ['@daily', '* * * *', '* * * * * *', '0 25 * * *', '0 0 31 2 *', '*/0 * * * *', null, 123]) {
    await command('task', 'start', 400, cron)
  }
  assert.equal((await command('task', 'start', 200, first)).status, 'running')
  assert.deepEqual(await list(), [{ name: 'task', status: 'running' }])
  await until(() => b.messages.at(-1).scripts[0].scheduled)
  await command('task', 'start', 200, second)
  await command('task', 'restart', 400, 'wrong')
  assert.deepEqual((await subscribe(url)).messages[0].scripts[0],
    { name: 'task', status: 'running', cron: first, scheduled: true })
  await command('task', 'restart', 200, second)
  await until(() => b.messages.at(-1).scripts[0].cron === second)
  assert.equal((await command('task', 'stop')).status, 'stopped')
  await until(() => [a, b].every(tab => tab.messages.at(-1).scripts[0].scheduled === false))
  assert.deepEqual(b.messages.at(-1).scripts[0],
    { name: 'task', status: 'stopped', cron: second, scheduled: false })
  assert.deepEqual(a.messages, b.messages)
  await assert.rejects(readFile(join(root, 'task/runs')), { code: 'ENOENT' })
  assert.equal((await command('task', 'start', 200, first)).status, 'running')
  assert.equal((await command('task', 'restart', 200, '   ')).status, 'executing')
  await until(async () => (await list())[0].status === 'not_running')
  assert.equal(await readFile(join(root, 'task/runs'), 'utf8'), 'x')
  await until(() => a.messages.at(-1).scripts[0].status === 'not_running' && !a.messages.at(-1).scripts[0].scheduled)
  assert.deepEqual(a.messages.at(-1).scripts[0], { name: 'task', status: 'not_running' })
})

test('cron waits for the original deadline after downtime, skips missed runs and persists Stop', { timeout: 5000 }, async t => {
  const clock = t.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-03-02T05:30:00Z') })
  const appData = await mkdtemp(join(process.cwd(), '.test-app-data-'))
  const root = join(appData, 'scripts')
  const options = { dataDir: join(appData, 'cron'), timezone: 'Europe/Moscow' }
  const dir = join(root, 'backup')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'index.js'), "require('node:fs').appendFileSync('runs', 'x')")
  const runs = () => readFile(join(dir, 'runs'), 'utf8').catch(() => '')
  let instance = createApp(root, options)
  async function shutdown() {
    instance.scheduler.close()
    await instance.manager.stopAll()
  }
  t.after(async () => {
    clock.reset()
    await shutdown()
    await rm(appData, { recursive: true, force: true })
  })
  // Local time is 08:30. Stop the service and resume 17 minutes later.
  await instance.scheduler.run('backup', 'start', '0 9 * * *')
  const saved = JSON.parse(await readFile(join(appData, 'cron/schedules.json'), 'utf8'))
  assert.deepEqual(saved, [{ name: 'backup', cron: '0 9 * * *', scheduled: true }])
  await shutdown()
  clock.tick(17 * 60_000)
  instance = createApp(root, options)
  clock.tick(13 * 60_000 - 1)
  await instance.checkScripts()
  assert.equal(await runs(), '')
  const started = once(instance.manager, 'change')
  clock.tick(1)
  await started
  assert.equal(instance.scheduler.status('backup'), 'executing')
  await once(instance.manager, 'change')
  assert.equal(instance.scheduler.status('backup'), 'running')
  assert.equal(await runs(), 'x')
  await shutdown()

  clock.tick(24 * 60 * 60_000 + 5 * 60_000)
  instance = createApp(root, options)
  clock.tick(60_000)
  await instance.checkScripts()
  assert.equal(instance.scheduler.status('backup'), 'running')
  assert.equal(await runs(), 'x')
  await instance.scheduler.run('backup', 'stop')
  await shutdown()
  instance = createApp(root, options)
  assert.equal(instance.scheduler.status('backup'), 'stopped')
  assert.deepEqual(instance.scheduler.get('backup'), { cron: '0 9 * * *', scheduled: false })
  clock.tick(24 * 60 * 60_000)
  await instance.checkScripts()
  assert.equal(await runs(), 'x')
})

test('cron skips overlapping runs, stops active children and rechecks the script path', { timeout: 5000 }, async t => {
  const clock = t.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-01-02T11:00:00Z') })
  const root = await mkdtemp(join(process.cwd(), '.test-scripts-'))
  const { manager, scheduler, checkScripts } = createApp(root, { dataDir: join(root, 'state'), timezone: 'UTC' })
  const dir = join(root, 'loop')
  t.after(async () => {
    clock.reset()
    scheduler.close()
    await manager.stopAll()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(dir)
  const entry = join(dir, 'index.js')
  await writeFile(entry, 'setInterval(() => {}, 1000)')
  const run = t.mock.method(manager, 'run')
  await scheduler.run('loop', 'start', '* * * * *')
  const started = once(manager, 'change')
  clock.tick(60_000)
  await started
  clock.tick(60_000)
  await checkScripts()
  assert.equal(run.mock.callCount(), 1)
  await scheduler.run('loop', 'stop')
  assert.equal(scheduler.status('loop'), 'stopped')
  await rename(entry, join(dir, 'other.js'))
  await symlink('other.js', entry)
  await scheduler.run('loop', 'start', '* * * * *')
  clock.tick(60_000)
  await checkScripts()
  assert.equal(run.mock.callCount(), 2)
})

test('failed cron run disables the schedule until explicitly enabled again', { timeout: 5000 }, async t => {
  const { root, add, manager, scheduler, live } = await fixture(t)
  await add('task', 'process.exit(1)')
  const { messages } = await subscribe(await live())
  const clock = t.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-03-02T05:30:00Z') })
  const cron = '* * * * *'
  const run = t.mock.method(manager, 'run')
  await scheduler.run('task', 'start', cron)
  async function runMinute(expected) {
    const started = once(manager, 'change')
    clock.tick(60_000)
    await started
    assert.equal(scheduler.status('task'), 'executing')
    await once(manager, 'change')
    assert.equal(scheduler.status('task'), expected)
  }
  await runMinute('failed')
  await until(() => messages.at(-1).scripts[0].status === 'failed')
  assert.deepEqual(messages.at(-1).scripts[0], { name: 'task', status: 'failed', cron, scheduled: false })
  assert.equal(messages.some(({ scripts }) => scripts[0].status === 'failed' && scripts[0].scheduled), false)

  const restored = createApp(root, { dataDir: join(root, '.data'), timezone: 'UTC' })
  t.after(() => restored.scheduler.close())
  assert.deepEqual(restored.scheduler.get('task'), { cron, scheduled: false })
  assert.equal(restored.scheduler.status('task'), 'stopped')
  await add('task', 'process.exit(0)')
  clock.tick(60_000)
  await restored.checkScripts()
  assert.equal(run.mock.callCount(), 1)
  assert.equal(scheduler.status('task'), 'failed')

  await scheduler.run('task', 'start', cron)
  assert.equal(scheduler.status('task'), 'running')
  await runMinute('running')
  assert.equal(scheduler.get('task').scheduled, true)
})

test('unexpected signal disables only the failed job even if saving fails', { timeout: 5000 }, async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const { root, add, manager, scheduler } = await fixture(t)
  const clock = t.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-03-02T05:30:00Z') })
  await add('task', "process.kill(process.pid, 'SIGTERM')")
  await add('other', '')
  await scheduler.run('task', 'start', '* * * * *')
  await scheduler.run('other', 'start', '0 12 * * *')
  await mkdir(join(root, '.data/schedules.json.tmp'))
  const failed = once(manager, 'failed')
  clock.tick(60_000)
  await failed
  assert.equal(scheduler.status('task'), 'failed')
  assert.equal(scheduler.get('task').scheduled, false)
  assert.equal(scheduler.status('other'), 'running')
  assert.equal(errors.mock.callCount(), 1)
  assert.equal(errors.mock.calls[0].arguments[1], 'task')
})

test('Stop preserves a failed result and enabling a new schedule clears it', async t => {
  const { add, list, command } = await fixture(t)
  await add('task', 'process.exit(1)')
  await command('task', 'start')
  await until(async () => (await list())[0].status === 'failed')
  assert.equal((await command('task', 'stop')).status, 'failed')
  assert.equal((await command('task', 'start', 200, '0 12 * * *')).status, 'running')
})

test('failed save keeps the previous schedule in memory and on disk', async t => {
  t.mock.method(console, 'error', () => {})
  const { root, scheduler, command, add } = await fixture(t)
  const cron = '15 11 * * *'
  await add('task', '')
  await command('task', 'start', 200, cron)
  const file = join(root, '.data/schedules.json')
  await mkdir(file + '.tmp')
  await command('task', 'restart', 500, '30 12 * * *')
  assert.deepEqual(scheduler.get('task'), { cron, scheduled: true })
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [{ name: 'task', cron, scheduled: true }])
})

test('Restart with cron stops a running script and waits, invalid Restart leaves it running', async t => {
  const { add, command, manager, scheduler } = await fixture(t)
  await add('task', 'setInterval(() => {}, 1000)')
  await command('task', 'start')
  await command('task', 'restart', 400, 'invalid')
  assert.equal(manager.status('task'), 'executing')
  const cron = '0 12 * * *'
  await command('task', 'restart', 200, cron)
  assert.equal(scheduler.status('task'), 'running')
  assert.deepEqual(scheduler.get('task'), { cron, scheduled: true })
})
