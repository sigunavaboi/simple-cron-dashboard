import { WebSocket, WebSocketServer } from 'ws'

export function createUpdates(server) {
  const sockets = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: 1024,
    verifyClient({ req }, done) {
      const { origin, host } = req.headers
      const allowed = !origin || origin === 'http://' + host || origin === 'https://' + host
      done(allowed, 403)
    }
  })
  let latest
  const awaitingPong = new Set()

  sockets.on('connection', socket => {
    socket.on('error', () => socket.terminate())
    socket.on('pong', () => awaitingPong.delete(socket))
    socket.on('close', () => awaitingPong.delete(socket))
    if (latest) socket.send(latest)
  })

  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (awaitingPong.has(socket)) {
        socket.terminate()
      } else if (socket.readyState === WebSocket.OPEN) {
        awaitingPong.add(socket)
        socket.ping()
      }
    }
  }, 30_000)

  return {
    publish(snapshot) {
      const data = JSON.stringify(snapshot)
      if (latest === data) return
      latest = data
      for (const socket of sockets.clients) {
        if (socket.readyState !== WebSocket.OPEN) continue
        if (socket.bufferedAmount > 1024 * 1024) socket.terminate()
        else socket.send(data)
      }
    },
    close() {
      clearInterval(heartbeat)
      sockets.close()
      for (const socket of sockets.clients) socket.terminate()
    }
  }
}
