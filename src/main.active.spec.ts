// Scope row 303: when src/main.ts fails to start (for example, PrismaService.onModuleInit refuses a non-UTC session),
// it must print the reason and end the process with exit code 1 rather than staying alive without listening.

import * as http from 'http'
import { QUIET_CONNECTION_MS } from './utils/keepQuietConnections'

const mockCreate = jest.fn()
const mockSentryInit = jest.fn()

// Stand in for every heavy startup dependency so loading src/main.ts never opens a database, Redis, Sentry or socket.
jest.mock('./app.module', () => ({ AppModule: class FakeAppModule {} }))
jest.mock('@nestjs/core', () => ({
  HttpAdapterHost: class FakeHttpAdapterHost {},
  Reflector: class FakeReflector {},
  NestFactory: { create: (...args: unknown[]) => mockCreate(...args) },
}))
jest.mock('nest-winston', () => ({
  WinstonModule: { createLogger: jest.fn().mockReturnValue({}) },
}))
jest.mock('@sentry/node', () => ({ init: (...args: unknown[]) => mockSentryInit(...args) }))
jest.mock('./swagger', () => ({
  setupLegacyDocs: jest.fn(),
  setupCourierDocs: jest.fn(),
  setupAdminDocs: jest.fn(),
  setupPartnerDocs: jest.fn(),
}))
jest.mock('./services/logger', () => ({
  getLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}))
jest.mock('./filters/HttpExceptions.filter', () => ({ HttpExceptionFilter: class FakeHttpExceptionFilter {} }))
jest.mock('./filters/UnknownErrors.filter', () => ({ UnknownErrorsFilter: class FakeUnknownErrorsFilter {} }))
jest.mock('./integrations/sentry/sentry.interceptor', () => ({ SentryInterceptor: class FakeSentryInterceptor {} }))
jest.mock('./middleware/RawBodyMiddleware', () => ({
  __esModule: true,
  default: () => jest.fn(),
}))
jest.mock('./middleware/ErrorLoggingInterceptor', () => ({
  ErrorLoggingInterceptor: class FakeErrorLoggingInterceptor {},
}))
class FakeSocketIOAdapter {}
jest.mock('./services/socketio/socketio.adapter', () => ({ SocketIOAdapter: FakeSocketIOAdapter }))
jest.mock('@nestjs/config', () => ({ ConfigService: class FakeConfigService {} }))

function makeFakeApp(
  listen: jest.Mock = jest.fn().mockResolvedValue(undefined),
  httpServer: http.Server = http.createServer()
) {
  return {
    set: jest.fn(),
    useGlobalInterceptors: jest.fn(),
    use: jest.fn(),
    useWebSocketAdapter: jest.fn(),
    useGlobalPipes: jest.fn(),
    useGlobalFilters: jest.fn(),
    get: jest.fn().mockReturnValue({ httpAdapter: {} }),
    getHttpServer: jest.fn().mockReturnValue(httpServer),
    listen,
  }
}

// Loads a fresh copy of src/main.ts (which runs main() on load), waits for its exported promise, and removes the
// process-level error listeners it registered so tests do not leak listeners across runs.
async function runMain(): Promise<{ exits: Array<number | undefined>; errors: string[] }> {
  const exits: Array<number | undefined> = []
  const errors: string[] = []
  const beforeUnhandled = new Set(process.listeners('unhandledRejection'))
  const beforeUncaught = new Set(process.listeners('uncaughtException'))

  const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push(code)
    return undefined as never
  }) as typeof process.exit)
  const errorSpy = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    errors.push(parts.map(String).join(' '))
  })

  try {
    let startPromise: Promise<unknown> | undefined
    // `require` inside isolateModules executes top-level main() fresh on every test.
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
      startPromise = require('./main') as Promise<unknown>
    })
    await startPromise
    return { exits, errors }
  } finally {
    exitSpy.mockRestore()
    errorSpy.mockRestore()
    for (const listener of process.listeners('unhandledRejection')) {
      if (!beforeUnhandled.has(listener)) process.removeListener('unhandledRejection', listener)
    }
    for (const listener of process.listeners('uncaughtException')) {
      if (!beforeUncaught.has(listener)) process.removeListener('uncaughtException', listener)
    }
  }
}

describe('src/main.ts startup failure handling without a database (row 303)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    mockCreate.mockReset()
    delete process.env.TRUST_PROXY
    delete process.env.SENTRY_DSN
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  test('when NestFactory.create rejects: prints the reason and calls process.exit(1)', async () => {
    mockCreate.mockRejectedValue(new Error('The database connection is on Europe/Athens, not UTC'))

    const { exits, errors } = await runMain()

    expect(exits).toEqual([1])
    expect(errors.join('\n')).toContain('The server did not start:')
    expect(errors.join('\n')).toContain('The database connection is on Europe/Athens, not UTC')
  })

  test('when app.listen rejects: prints the reason and calls process.exit(1)', async () => {
    const listen = jest.fn().mockRejectedValue(new Error('port 4000 already in use'))
    mockCreate.mockResolvedValue(makeFakeApp(listen))

    const { exits, errors } = await runMain()

    expect(listen).toHaveBeenCalledTimes(1)
    expect(exits).toEqual([1])
    expect(errors.join('\n')).toContain('The server did not start:')
    expect(errors.join('\n')).toContain('port 4000 already in use')
  })

  test('when start succeeds: listens and does not call process.exit', async () => {
    const listen = jest.fn().mockResolvedValue(undefined)
    mockCreate.mockResolvedValue(makeFakeApp(listen))

    const { exits, errors } = await runMain()

    expect(listen).toHaveBeenCalledTimes(1)
    expect(exits).toEqual([])
    expect(errors).toEqual([])
  })

  // Row 410: Sentry is the one tool left that could time requests, and only if it is asked to.
  test('row 410: in production with Sentry on, it is asked for errors only, never for request traces', async () => {
    mockSentryInit.mockReset()
    mockCreate.mockResolvedValue(makeFakeApp())
    process.env.NODE_ENV = 'production'
    process.env.SENTRY_DSN = 'https://key@example.invalid/1'

    await runMain()

    expect(mockSentryInit).toHaveBeenCalledTimes(1)
    const options = mockSentryInit.mock.calls[0]?.[0] as Record<string, unknown>
    for (const tracingOption of ['tracesSampleRate', 'tracesSampler', 'enableTracing', 'integrations']) {
      expect(options).not.toHaveProperty(tracingOption)
    }
  })

  // Row 439: Ably is gone, so main.ts always installs SocketIOAdapter regardless of WEBSOCKET_DISPATCHER.
  test.each([
    ['unset', undefined],
    ['set to ably', 'ably'],
  ])('row 439: sets SocketIOAdapter when WEBSOCKET_DISPATCHER is %s', async (_label, value) => {
    const fakeApp = makeFakeApp()
    mockCreate.mockResolvedValue(fakeApp)
    if (value === undefined) delete process.env.WEBSOCKET_DISPATCHER
    else process.env.WEBSOCKET_DISPATCHER = value

    await runMain()

    expect(fakeApp.useWebSocketAdapter).toHaveBeenCalledTimes(1)
    expect(fakeApp.useWebSocketAdapter.mock.calls[0]?.[0]).toBeInstanceOf(FakeSocketIOAdapter)
  })

  // Row 448: main.ts must extend keepAliveTimeout on the app's own HTTP server before it starts listening,
  // so kept mobile connections stay open past the phone's 10-second idle check.
  test('row 448: applies keepQuietConnections to app.getHttpServer() before app.listen()', async () => {
    const httpServer = http.createServer()
    expect(httpServer.keepAliveTimeout).toBeLessThanOrEqual(10_000)

    let timeoutAtListen: number | undefined
    const listen = jest.fn().mockImplementation(async () => {
      timeoutAtListen = httpServer.keepAliveTimeout
    })
    const fakeApp = makeFakeApp(listen, httpServer)
    mockCreate.mockResolvedValue(fakeApp)

    const { exits, errors } = await runMain()

    expect(exits).toEqual([])
    expect(errors).toEqual([])
    expect(fakeApp.getHttpServer).toHaveBeenCalledTimes(1)
    expect(listen).toHaveBeenCalledTimes(1)
    expect(timeoutAtListen).toBeGreaterThan(10_000)
    expect(timeoutAtListen).toBe(QUIET_CONNECTION_MS)
  })
})
