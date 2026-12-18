import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function scheduleStore(directory) {
  const file = join(directory, 'schedules.json')
  return {
    load() {
      try {
        return JSON.parse(readFileSync(file, 'utf8'))
      } catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
    },
    save(schedules) {
      // A restart during the write must leave the previous schedule intact.
      mkdirSync(directory, { recursive: true })
      writeFileSync(file + '.tmp', JSON.stringify(schedules, null, 2) + '\n', { mode: 0o600, flush: true })
      renameSync(file + '.tmp', file)
    }
  }
}
