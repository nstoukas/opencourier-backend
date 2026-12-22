// Scope row 303: when src/main.chain-watcher.ts fails to start (for example, PrismaService.onModuleInit refuses a
// non-UTC session), it must print the reason and end the process with exit code 1 rather than staying alive.

// Marks this file as an ES module so its top-level variables never collide with other spec files in TypeScript.
export {}

const mockCreate = jest.fn()

// Stand in for Nest and the chain watcher module so loading src/main.chain-watcher.ts never opens a DB or socket.
jest.mock('./app.chain-watcher.module', () => ({ ChainWatcherAppModule: class FakeChainWatcherAppModule {} }))
jest.mock('@nestjs/core', () => ({
  NestFactory: { create: (...args: unknown[]) => mockCreate(...args) },
}))
jest.mock('nest-winston', () => ({
  WinstonModule: { createLogger: jest.fn().mockReturnValue({}) },
}))
jest.mock('./services/logger', () => ({
  getLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}))

// Loads a fresh copy of src/main.chain-watcher.ts (which runs main() on load), waits for its exported promise, and
// removes the process-level error listeners it registered so tests do not leak listeners across runs.
async function runChainWatcherMain(): Promise<{ exits: Array<number | undefined>; errors: string[] }> {
  const exits: Array<number | undefined> = []
  const errors: string[] = []
  const beforeUnhandled = new Set(process.listeners('unhandledRejection'))
  const beforeUncaught = new Set(process.listeners('uncaughtException'))

  const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push(code)
    return undefined as never
  }) as typeof process.exit)
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
  const errorSpy = jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    errors.push(parts.map(String).join(' '))
  })

  try {
    let startPromise: Promise<unknown> | undefined
    // `require` inside isolateModules executes top-level main() fresh on every test.
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
      startPromise = require('./main.chain-watcher') as Promise<unknown>
    })
    await startPromise
    return { exits, errors }
  } finally {
    exitSpy.mockRestore()
    logSpy.mockRestore()
    errorSpy.mockRestore()
    for (const listener of process.listeners('unhandledRejection')) {
      if (!beforeUnhandled.has(listener)) process.removeListener('unhandledRejection', listener)
    }
    for (const listener of process.listeners('uncaughtException')) {
      if (!beforeUncaught.has(listener)) process.removeListener('uncaughtException', listener)
    }
  }
}

describe('src/main.chain-watcher.ts startup failure handling without a database (row 303)', () => {
  beforeEach(() => {
    mockCreate.mockReset()
  })

  test('when NestFactory.create rejects: prints the reason and calls process.exit(1)', async () => {
    mockCreate.mockRejectedValue(new Error('The database connection is on Europe/Athens, not UTC'))

    const { exits, errors } = await runChainWatcherMain()

    expect(exits).toEqual([1])
    expect(errors.join('\n')).toContain('The chain watcher did not start:')
    expect(errors.join('\n')).toContain('The database connection is on Europe/Athens, not UTC')
  })

  test('when start succeeds: listens and does not call process.exit', async () => {
    const listen = jest.fn().mockResolvedValue(undefined)
    mockCreate.mockResolvedValue({ listen })

    const { exits, errors } = await runChainWatcherMain()

    expect(listen).toHaveBeenCalledTimes(1)
    expect(exits).toEqual([])
    expect(errors).toEqual([])
  })
})
