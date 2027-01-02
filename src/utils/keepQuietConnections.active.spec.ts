import * as http from 'http'
import { keepQuietConnections, QUIET_CONNECTION_MS } from './keepQuietConnections'

// Scope row 448: the courier phone's HTTP client only checks kept connections after 10 quiet seconds,
// whereas Node closes them after about 5 seconds by default. Keeping quiet connections open for well
// over 10 seconds lets a complaint with a photo succeed on the first Send.
describe('keepQuietConnections (row 448)', () => {
  const PHONE_IDLE_CHECK_MS = 10_000

  test('raises a real http.Server keepAliveTimeout well above 10 quiet seconds', () => {
    const server = http.createServer()

    // Baseline: Node's default keep-alive timeout sits at or below the phone's 10 s check.
    expect(server.keepAliveTimeout).toBeLessThanOrEqual(PHONE_IDLE_CHECK_MS)

    keepQuietConnections(server)

    expect(Number.isFinite(QUIET_CONNECTION_MS)).toBe(true)
    expect(QUIET_CONNECTION_MS).toBeGreaterThan(PHONE_IDLE_CHECK_MS)
    expect(server.keepAliveTimeout).toBe(QUIET_CONNECTION_MS)
    expect(server.keepAliveTimeout).toBeGreaterThan(PHONE_IDLE_CHECK_MS)
  })

  test('overrides an even shorter timeout already set on the server', () => {
    const server = http.createServer()
    server.keepAliveTimeout = 1_000

    keepQuietConnections(server)

    expect(server.keepAliveTimeout).toBeGreaterThan(PHONE_IDLE_CHECK_MS)
    expect(server.keepAliveTimeout).toBe(QUIET_CONNECTION_MS)
  })

  test('a listening server configured with keepQuietConnections reuses a kept connection across requests', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
    })
    keepQuietConnections(server)

    // Bind on an ephemeral loopback port (0) so it never collides with the dev server.
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') {
      server.close()
      throw new Error('Expected a TCP address from server.listen')
    }

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const sendOnce = () =>
      new Promise<{ status: number | undefined; reusedSocket: boolean }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: address.port, path: '/', agent }, (res) => {
          res.resume()
          res.on('end', () => resolve({ status: res.statusCode, reusedSocket: req.reusedSocket }))
        })
        req.on('error', reject)
        req.end()
      })

    try {
      const first = await sendOnce()
      const second = await sendOnce()
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
      expect(second.reusedSocket).toBe(true)
      expect(server.keepAliveTimeout).toBeGreaterThan(PHONE_IDLE_CHECK_MS)
    } finally {
      agent.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
