// Scope row 427: the logger always writes to the console only (even in production with GCP_PROJECT_NAME set), keeps
// the existing console line format (time, label, context, level, message, stack), and filters out noisy Nest startup
// contexts.
import type * as WinstonNamespace from 'winston'

interface LoadedLoggerModule {
  getLogger: (label: string) => WinstonNamespace.Logger
  winston: typeof WinstonNamespace
}

// Resets Jest's module cache so requiring `./index` re-runs any top-level env checks with the current process.env
// (using resetModules rather than isolateModules so winston's lazy-loaded formatters share the same registry).
function loadLoggerModule(): LoadedLoggerModule {
  jest.resetModules()
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  const winston = require('winston') as typeof WinstonNamespace
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  const loggerModule = require('./index') as { getLogger: (label: string) => WinstonNamespace.Logger }
  return { getLogger: loggerModule.getLogger, winston }
}

// Captures what winston's Console transport writes to stdout / console.log without printing noise during the test.
// Spies are installed before `run()` calls `getLogger()` because Console binds console.log in its constructor.
function captureConsoleLines(run: () => void): string[] {
  const chunks: string[] = []
  const consoleWithStdout = console as unknown as { _stdout?: NodeJS.WriteStream }
  const stdoutStream = consoleWithStdout._stdout ?? process.stdout

  const stdoutSpy = jest.spyOn(stdoutStream, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }) as typeof stdoutStream.write)

  const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    chunks.push(`${args.map(String).join(' ')}\n`)
  })

  try {
    run()
  } finally {
    stdoutSpy.mockRestore()
    consoleLogSpy.mockRestore()
  }

  return chunks
    .join('')
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
}

// Removes ANSI color escape codes so assertions can verify the readable text layout cleanly.
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[\d+m/g, '')
}

describe('row 427: getLogger console-only output and formatting', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it('in production mode with GCP_PROJECT_NAME set before module load, writes to the console transport only', () => {
    process.env.NODE_ENV = 'production'
    process.env.GCP_PROJECT_NAME = 'coop-volos-prod'
    process.env.NOSH_ENV = 'production'
    process.env.GOOGLE_APPLICATION_CREDENTIALS = '/tmp/nonexistent-gcp-key.json'

    const { getLogger, winston } = loadLoggerModule()
    let transportCount = 0
    let onlyTransport: unknown

    const lines = captureConsoleLines(() => {
      const logger = getLogger('DeliveryService')
      transportCount = logger.transports.length
      onlyTransport = logger.transports[0]
      logger.info('production log stays local')
    })

    expect(transportCount).toBe(1)
    expect(onlyTransport).toBeInstanceOf(winston.transports.Console)
    expect((onlyTransport as { name?: string }).name).toBe('console')
    expect(lines).toHaveLength(1)
    expect(stripAnsi(lines[0] as string)).toContain('[DeliveryService] info: production log stays local')
  })

  it('formats a console line with ISO time, label, level, and message', () => {
    delete process.env.NODE_ENV
    delete process.env.GCP_PROJECT_NAME
    const { getLogger } = loadLoggerModule()

    const lines = captureConsoleLines(() => {
      const logger = getLogger('HTTP')
      logger.info('server listening on 3000')
    })

    expect(lines).toHaveLength(1)
    expect(stripAnsi(lines[0] as string)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[HTTP\] info: server listening on 3000$/
    )
    // Level is still colorized for console readability, matching today's devFormat.
    expect(lines[0]).not.toBe(stripAnsi(lines[0] as string))
  })

  it('includes the context next to the label when context is passed', () => {
    delete process.env.NODE_ENV
    const { getLogger } = loadLoggerModule()

    const lines = captureConsoleLines(() => {
      const logger = getLogger('App')
      logger.warn('offer expired', { context: 'OfferJob' })
    })

    expect(lines).toHaveLength(1)
    expect(stripAnsi(lines[0] as string)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[App:OfferJob\] warn: offer expired$/
    )
  })

  it('prints the stack trace underneath the log line for an Error', () => {
    delete process.env.NODE_ENV
    const { getLogger } = loadLoggerModule()
    const error = new Error('database connection refused')

    const lines = captureConsoleLines(() => {
      const logger = getLogger('API')
      logger.error(error)
    })

    expect(lines.length).toBeGreaterThanOrEqual(3)
    expect(stripAnsi(lines[0] as string)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[API\] error: database connection refused$/
    )
    expect(lines[1]).toBe('Error: database connection refused')
    expect(lines[2]).toMatch(/^\s+at /)
  })

  it('produces the exact same console output in production (with GCP_PROJECT_NAME) as in development', () => {
    // Fix the timestamp so the two runs can be compared character for character.
    jest.spyOn(Date.prototype, 'toISOString').mockReturnValue('2026-12-27T10:30:00.000Z')
    const sharedError = new Error('something broke')
    sharedError.stack = 'Error: something broke\n    at testLocation (index.active.spec.ts:1:1)'

    process.env.NODE_ENV = 'development'
    delete process.env.GCP_PROJECT_NAME
    const devModule = loadLoggerModule()
    const devLines = captureConsoleLines(() => {
      const logger = devModule.getLogger('Dispatch')
      logger.info('order matched', { context: 'Matcher' })
      logger.error(sharedError)
    })

    process.env.NODE_ENV = 'production'
    process.env.GCP_PROJECT_NAME = 'coop-volos-prod'
    const prodModule = loadLoggerModule()
    const prodLines = captureConsoleLines(() => {
      const logger = prodModule.getLogger('Dispatch')
      logger.info('order matched', { context: 'Matcher' })
      logger.error(sharedError)
    })

    expect(prodLines).toEqual(devLines)
    expect(stripAnsi(prodLines[0] as string)).toBe('2026-12-27T10:30:00.000Z [Dispatch:Matcher] info: order matched')
    expect(stripAnsi(prodLines[1] as string)).toBe('2026-12-27T10:30:00.000Z [Dispatch] error: something broke')
    expect(prodLines[2]).toBe('Error: something broke')
    expect(prodLines[3]).toBe('    at testLocation (index.active.spec.ts:1:1)')
  })

  it.each(['RouterExplorer', 'InstanceLoader', 'RoutesResolver'])(
    'filters out Nest startup lines with context %s in both development and production',
    (blockedContext) => {
      for (const mode of ['development', 'production'] as const) {
        process.env.NODE_ENV = mode
        process.env.GCP_PROJECT_NAME = mode === 'production' ? 'coop-volos-prod' : ''
        const { getLogger } = loadLoggerModule()

        const lines = captureConsoleLines(() => {
          const logger = getLogger('Nest')
          logger.info('startup wiring message', { context: blockedContext })
          logger.info('wrapped startup message', { context: `Nest${blockedContext}` })
        })

        expect(lines).toEqual([])
      }
    }
  )

  it('keeps non-filtered contexts and handles non-string contexts without throwing', () => {
    process.env.NODE_ENV = 'production'
    process.env.GCP_PROJECT_NAME = 'coop-volos-prod'
    const { getLogger } = loadLoggerModule()

    const lines = captureConsoleLines(() => {
      const logger = getLogger('Nest')
      logger.info('Nest application successfully started', { context: 'NestApplication' })
      logger.info('numeric context still logs', { context: 42 })
    })

    expect(lines).toHaveLength(2)
    expect(stripAnsi(lines[0] as string)).toContain(
      '[Nest:NestApplication] info: Nest application successfully started'
    )
    expect(stripAnsi(lines[1] as string)).toContain('[Nest:42] info: numeric context still logs')
  })

  it('drops debug lines below the info threshold while logging info, warn, and error', () => {
    const { getLogger } = loadLoggerModule()

    const lines = captureConsoleLines(() => {
      const logger = getLogger('LevelCheck')
      logger.debug('too quiet')
      logger.info('info line')
      logger.warn('warn line')
      logger.error('error line')
    })

    const stripped = lines.map(stripAnsi)
    expect(stripped).toHaveLength(3)
    expect(stripped[0]).toContain('info: info line')
    expect(stripped[1]).toContain('warn: warn line')
    expect(stripped[2]).toContain('error: error line')
  })
})
