import { createApp } from './app.mjs'

const { app, manager, checkScripts } = createApp()
await checkScripts()
const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || 3000)
const server = app.listen(port, host, () => {
  console.log(`Cron: http://${host}:${server.address().port}`)
})

let closing = false
function shutdown() {
  if (closing) return
  closing = true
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
