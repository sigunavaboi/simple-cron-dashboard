import { join } from 'node:path'
import { Cron } from 'croner'
import { scheduleStore } from './store.mjs'

export function createScheduler({ dataDir, timezone, root, manager, checkScripts, publish }) {
  const store = scheduleStore(dataDir)
  let schedules = new Map()
  const jobs = new Map()
  const busy = new Set()
  let closed = false

  // Croner also accepts dates and aliases. Only accept five-field schedules.
  function parse(expression) {
    if (expression.split(/\s+/).length !== 5) return null
    try {
      const job = new Cron(expression, { mode: '5-part', timezone })
      return job.getPattern() && job.nextRun() ? job : null
    } catch {
      return null
    }
  }

  function status(name) {
    const processStatus = manager.status(name)
    if (processStatus === 'executing' || processStatus === 'failed') return processStatus
    const schedule = schedules.get(name)
    if (!schedule) return processStatus
    return schedule.scheduled ? 'waiting' : 'stopped'
  }

  function activate(name, job) {
    manager.clearOutcome(name)
    jobs.set(name, job)
    job.schedule(async () => {
      if (busy.has(name) || manager.isRunning(name)) return
      try {
        const { names } = await checkScripts()
        // Stop or Restart may have replaced this job while discovery was in flight.
        if (jobs.get(name) !== job || busy.has(name) || !names?.includes(name)) return
        busy.add(name)
        try {
          await manager.run(name, join(root, name), 'start')
        } finally {
          busy.delete(name)
        }
      } catch (error) {
        console.error('Ошибка запуска по расписанию', name, error)
      }
    })
  }

  // Restore calendar rules, never replay a start command or a missed occurrence.
  for (const { name, cron, scheduled } of store.load()) {
    const job = typeof cron === 'string' && parse(cron)
    if (!job || typeof name !== 'string' || typeof scheduled !== 'boolean' || schedules.has(name)) {
      throw new Error('Некорректная запись в schedules.json')
    }
    schedules.set(name, { cron, scheduled })
    if (scheduled) activate(name, job)
  }

  function save(name, next) {
    const copy = new Map(schedules)
    if (next) copy.set(name, next)
    else copy.delete(name)
    store.save(Array.from(copy, ([name, entry]) => ({ name, ...entry })))
    schedules = copy
  }

  function disableOnFailure(name) {
    const job = jobs.get(name)
    if (!job) return
    job.stop()
    jobs.delete(name)
    const disabled = { ...schedules.get(name), scheduled: false }
    try {
      save(name, disabled)
    } catch (error) {
      // Даже при недоступном диске не повторяем запуск в текущем экземпляре.
      schedules.set(name, disabled)
      console.error('Не удалось сохранить отключение расписания после ошибки скрипта', name, error)
    }
  }

  manager.on('failed', disableOnFailure)

  async function run(name, action, expression) {
    if (closed || busy.has(name)) return 409
    const old = schedules.get(name)
    const stopping = action === 'stop'
    const cron = stopping ? old?.cron : expression.trim()
    const job = cron && !stopping ? parse(cron) : null
    if (cron && !stopping && !job) return 400
    if (action === 'start' && (old?.scheduled || manager.isRunning(name))) return 200

    busy.add(name)
    try {
      // Write before changing timers or stopping a process. A failed write leaves the old job intact.
      if (old || cron) save(name, cron ? { cron, scheduled: !stopping } : null)
      jobs.get(name)?.stop()
      jobs.delete(name)
      const directory = join(root, name)
      if (job) {
        if (action === 'restart') await manager.run(name, directory, 'stop')
        if (!closed) activate(name, job)
      } else {
        await manager.run(name, directory, action)
      }
      return 200
    } finally {
      busy.delete(name)
      publish()
    }
  }

  function close() {
    closed = true
    manager.off('failed', disableOnFailure)
    for (const job of jobs.values()) job.stop()
    jobs.clear()
  }

  return { run, close, status, get: name => schedules.get(name) }
}
