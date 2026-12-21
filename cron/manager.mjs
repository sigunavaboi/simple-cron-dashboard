import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

export const entryFiles = ['index.js', 'index.mjs', 'index.cjs']

export async function findEntry(directory) {
  for (const name of entryFiles) {
    const file = join(directory, name)
    try {
      if ((await lstat(file)).isFile()) return file
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

export class Manager extends EventEmitter {
  #running = new Map()
  #outcomes = new Map()
  #busy = new Set()

  isRunning(name) {
    return this.#running.has(name)
  }

  status(name) {
    if (this.isRunning(name)) return 'executing'
    return this.#outcomes.get(name) ?? 'not_running'
  }

  clearOutcome(name) {
    this.#outcomes.delete(name)
  }

  async run(name, directory, action) {
    if (this.#busy.has(name)) return false
    this.#busy.add(name)
    try {
      if (action === 'stop' || action === 'restart') await this.#stop(name)
      if (action === 'start' || action === 'restart') await this.#start(name, directory)
      return true
    } finally {
      this.#busy.delete(name)
    }
  }

  #fail(name) {
    this.#outcomes.set(name, 'failed')
    // Отключаем расписание до рассылки нового статуса во вкладки.
    this.emit('failed', name)
  }

  async #start(name, directory) {
    if (this.isRunning(name)) return
    this.clearOutcome(name)
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error('Недопустимый каталог скрипта')
      const file = await findEntry(directory)
      if (!file) throw new Error('Не найдена точка входа скрипта')
      const child = spawn(process.execPath, [file], {
        cwd: directory,
        stdio: ['ignore', 'inherit', 'inherit']
      })
      const job = { child, stopping: false }
      child.once('exit', (code, signal) => {
        this.#running.delete(name)
        const requestedSignal = job.stopping && (signal === 'SIGTERM' || signal === 'SIGKILL')
        if (code !== 0 && !requestedSignal) this.#fail(name)
        else if (job.stopping) this.#outcomes.set(name, 'stopped')
        this.emit('change')
      })
      await once(child, 'spawn')
      this.#running.set(name, job)
      this.emit('change')
    } catch (error) {
      this.#fail(name)
      this.emit('change')
      throw error
    }
  }

  async #stop(name) {
    const job = this.#running.get(name)
    if (!job) return

    const { child } = job
    const exited = once(child, 'exit')
    // Keep the process visible as executing until the OS confirms its exit.
    job.stopping = child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
    try {
      await exited
    } finally {
      clearTimeout(timer)
    }
  }

  async stopAll() {
    await Promise.all([...this.#running.keys()].map(name => this.#stop(name)))
  }
}
