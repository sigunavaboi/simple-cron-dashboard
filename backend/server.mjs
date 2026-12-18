import { createServer } from 'node:http'
import { createApp } from './app.mjs'

const { app, manager, scheduler, startUpdates } = createApp()
const server = createServer(app)
const stopUpdates = await startUpdates(server)
const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || 3000)
server.listen(port, host, () => {
  console.log(`Cron: http://${host}:${server.address().port}`)
})

let closing = false
function shutdown() {
  if (closing) return
  closing = true
  scheduler.close()
  stopUpdates()
  server.close(async () => {
    try {
      await manager.stopAll()
    } catch (error) {
      console.error(error)
      process.exitCode = 1
    }
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
