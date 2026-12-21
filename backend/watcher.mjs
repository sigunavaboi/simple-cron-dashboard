import { watch } from 'node:fs'
import { join } from 'node:path'
import { entryFiles } from '../cron/manager.mjs'

// Следим и за папками, в которых пока нет точки входа.
export function watchScripts(root, refresh, { interval = 60_000, watchDir = watch } = {}) {
  const handles = new Map()
  let pending
  let warned = false

  function schedule() {
    if (pending) return
    pending = setTimeout(() => {
      pending = null
      refresh()
    }, 250)
  }

  function remove(path) {
    handles.get(path)?.close()
    handles.delete(path)
  }

  function failed(error) {
    if (!warned) console.warn('Наблюдение за скриптами ограничено, остаётся периодическая проверка.', error.code)
    warned = true
  }

  function observe(path) {
    if (handles.has(path)) return
    try {
      const handle = watchDir(path, (event, file) => {
        if (path === root && event === 'rename' && file) remove(join(root, file))
        if (path === root || !file || entryFiles.includes(file)) schedule()
      })
      handles.set(path, handle)
      handle.on('error', error => {
        remove(path)
        failed(error)
      })
    } catch (error) {
      if (error.code !== 'ENOENT') failed(error)
    }
  }

  function sync(directories) {
    const paths = new Set([root, ...directories.map(name => join(root, name))])
    for (const path of handles.keys()) {
      if (!paths.has(path)) remove(path)
    }
    for (const path of paths) observe(path)
  }

  function reset() {
    for (const path of handles.keys()) remove(path)
  }

  // Reattach even when a mount was silently replaced at the same path.
  const timer = setInterval(() => {
    reset()
    observe(root)
    refresh()
  }, interval)
  observe(root)

  return {
    sync,
    close() {
      clearInterval(timer)
      clearTimeout(pending)
      reset()
    }
  }
}
