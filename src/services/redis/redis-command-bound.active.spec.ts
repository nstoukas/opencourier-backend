import { EventEmitter } from 'events'
import { ConfigService } from '@nestjs/config'
import { Command, Redis } from 'ioredis'
import { REDIS_REQUEST_WAIT_MS, REDIS_URL } from '../../constants'
import { boundRedisCommands, REDIS_COMMAND_TIMED_OUT, RedisBreaker } from './redis-command-bound'
import { redisClientFactory } from './redisClientFactory'

// Minimal fake ioredis client for testing RedisBreaker and sendCommand interception directly
// without opening a network socket.
class FakeRedisClient extends EventEmitter {
  status: Redis['status']
  options: { commandTimeout?: number; socketTimeout?: number } = {}
  sendCommand: jest.Mock

  constructor(initialStatus: Redis['status'] = 'ready') {
    super()
    this.status = initialStatus
    // Default fake sendCommand resolves immediately unless overridden in a test.
    this.sendCommand = jest.fn((command: Command) => {
      command.resolve('OK')
      return command.promise
    })
  }
}

// Builds a real ioredis Redis client that never opens a TCP socket and sits in the given status,
// so real ioredis offline-queueing and `commandTimeout` run under Jest fake timers.
function createHangingIoredisClient(status: Redis['status'] = 'reconnecting'): Redis {
  const client = new Redis({
    lazyConnect: true,
    retryStrategy: () => null,
    enableOfflineQueue: true,
  })
  // Prevent any real network connection attempt if a command triggers connect().
  ;(client as unknown as { connect: jest.Mock }).connect = jest.fn().mockResolvedValue(undefined)
  // ioredis sets `condition` inside connect() before queuing offline commands.
  ;(client as unknown as { condition: { select: number; subscriber: boolean } }).condition = {
    select: 0,
    subscriber: false,
  }
  ;(client as unknown as { status: Redis['status'] }).status = status
  return client
}

// Flushes pending Promise microtasks so async steps between fake timer ticks can run.
async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

describe('Redis command bound and breaker (Spec 0061, AC-2, AC-8)', () => {
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('REDIS_REQUEST_WAIT_MS constant', () => {
    it('is fixed at 2000 ms', () => {
      expect(REDIS_REQUEST_WAIT_MS).toBe(2000)
    })
  })

  describe('boundRedisCommands with a real ioredis client that never answers', () => {
    it('sets client.options.commandTimeout and socketTimeout to REDIS_REQUEST_WAIT_MS (2000)', () => {
      const client = createHangingIoredisClient('reconnecting')
      try {
        boundRedisCommands(client, 'cache')
        expect(client.options.commandTimeout).toBe(2000)
        expect(client.options.commandTimeout).toBe(REDIS_REQUEST_WAIT_MS)
        expect(client.options.socketTimeout).toBe(2000)
        expect(client.options.socketTimeout).toBe(REDIS_REQUEST_WAIT_MS)
      } finally {
        client.disconnect()
      }
    })

    it('rejects a hanging command with "Command timed out" right at REDIS_REQUEST_WAIT_MS (fake timers)', async () => {
      jest.useFakeTimers()
      const client = createHangingIoredisClient('reconnecting')
      try {
        boundRedisCommands(client, 'cache', () => Date.now())

        let outcome: 'pending' | 'resolved' | 'rejected' = 'pending'
        let rejectedError: unknown
        const pending = client.get('some-key').then(
          () => {
            outcome = 'resolved'
          },
          (err) => {
            outcome = 'rejected'
            rejectedError = err
          }
        )

        // One millisecond before the bound: the command is still waiting.
        jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS - 1)
        await flushMicrotasks()
        expect(outcome).toBe('pending')

        // At the bound (2000 ms): ioredis's commandTimeout fires and rejects the command.
        jest.advanceTimersByTime(1)
        await flushMicrotasks()
        await pending
        expect(outcome).toBe('rejected')
        expect(rejectedError).toBeInstanceOf(Error)
        expect((rejectedError as Error).message).toBe(REDIS_COMMAND_TIMED_OUT)
      } finally {
        client.disconnect()
      }
    })

    it('fails the second command immediately without advancing timers once the first command times out while not ready', async () => {
      jest.useFakeTimers()
      const client = createHangingIoredisClient('reconnecting')
      try {
        const originalSendSpy = jest.spyOn(client, 'sendCommand')
        boundRedisCommands(client, 'cache', () => Date.now())

        // First command waits out the 2000 ms bound and opens the breaker.
        const first = client.get('key-1').catch((err: unknown) => err)
        jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS)
        await flushMicrotasks()
        const firstErr = await first
        expect(firstErr).toBeInstanceOf(Error)
        expect((firstErr as Error).message).toBe(REDIS_COMMAND_TIMED_OUT)
        expect(originalSendSpy).toHaveBeenCalledTimes(1)

        // Second command rejects immediately with 0 ms elapsed and never reaches the original sendCommand.
        await expect(client.get('key-2')).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
        expect(originalSendSpy).toHaveBeenCalledTimes(1)
      } finally {
        client.disconnect()
      }
    })
  })

  describe('RedisBreaker and boundRedisCommands state rules', () => {
    it('after a command times out while not ready, the next command fails at once and never reaches original sendCommand', async () => {
      let clock = 10_000
      const fake = new FakeRedisClient('reconnecting')
      const originalSend = fake.sendCommand
      originalSend.mockImplementationOnce((command: Command) => {
        command.reject(new Error(REDIS_COMMAND_TIMED_OUT))
        return command.promise
      })

      boundRedisCommands(fake as unknown as Redis, 'cache', () => clock)

      // First command goes through and rejects with the timeout error, opening the breaker.
      const cmd1 = new Command('get', ['a'])
      await expect(fake.sendCommand(cmd1)).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
      expect(originalSend).toHaveBeenCalledTimes(1)

      // Flush the microtask where boundRedisCommands's catch calls breaker.noteTimeout().
      await Promise.resolve()

      // Even 10 ms later (well below 2000 ms), the next command fails at once without calling originalSend.
      clock += 10
      const cmd2 = new Command('get', ['b'])
      await expect(fake.sendCommand(cmd2)).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
      expect(originalSend).toHaveBeenCalledTimes(1)
    })

    it('opens without any prior timeout when the client has been not ready for longer than REDIS_REQUEST_WAIT_MS', async () => {
      let clock = 50_000
      const fake = new FakeRedisClient('ready')
      const originalSend = fake.sendCommand
      const breaker = boundRedisCommands(fake as unknown as Redis, 'queue', () => clock)

      // Connection drops at t = 50_000.
      fake.status = 'reconnecting'
      fake.emit('close')

      // More than REDIS_REQUEST_WAIT_MS passes with no commands sent.
      clock += REDIS_REQUEST_WAIT_MS + 1
      expect(breaker.isOpen()).toBe(true)

      const cmd = new Command('get', ['after-outage'])
      await expect(fake.sendCommand(cmd)).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
      expect(originalSend).not.toHaveBeenCalled()
    })

    it('does NOT open during a brief blip shorter than or equal to REDIS_REQUEST_WAIT_MS', async () => {
      let clock = 100_000
      const fake = new FakeRedisClient('ready')
      const originalSend = fake.sendCommand
      const breaker = boundRedisCommands(fake as unknown as Redis, 'cache', () => clock)

      // Connection drops briefly.
      fake.status = 'reconnecting'
      fake.emit('close')

      // Advance by 1500 ms (< 2000 ms): breaker stays closed so the command reaches ioredis.
      clock += 1500
      expect(breaker.isOpen()).toBe(false)
      const cmd1 = new Command('get', ['during-blip'])
      await expect(fake.sendCommand(cmd1)).resolves.toBe('OK')
      expect(originalSend).toHaveBeenCalledTimes(1)

      // Exactly at REDIS_REQUEST_WAIT_MS (2000 ms): still not strictly greater than the bound.
      clock += 500
      expect(breaker.isOpen()).toBe(false)
      const cmd2 = new Command('get', ['at-boundary'])
      await expect(fake.sendCommand(cmd2)).resolves.toBe('OK')
      expect(originalSend).toHaveBeenCalledTimes(2)
    })

    it('closes as soon as the connection becomes ready again, allowing commands through and resetting the timer', async () => {
      let clock = 200_000
      const fake = new FakeRedisClient('reconnecting')
      const originalSend = fake.sendCommand
      const breaker = boundRedisCommands(fake as unknown as Redis, 'cache', () => clock)

      // Open the breaker by staying not ready past the bound.
      clock += REDIS_REQUEST_WAIT_MS + 500
      expect(breaker.isOpen()).toBe(true)
      await expect(fake.sendCommand(new Command('get', ['blocked']))).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
      expect(originalSend).not.toHaveBeenCalled()

      // Redis reconnects and emits 'ready'.
      fake.status = 'ready'
      fake.emit('ready')

      expect(breaker.isOpen()).toBe(false)
      await expect(fake.sendCommand(new Command('get', ['recovered']))).resolves.toBe('OK')
      expect(originalSend).toHaveBeenCalledTimes(1)

      // A later disconnect starts a fresh window rather than reopening immediately from the old timestamp.
      fake.status = 'reconnecting'
      fake.emit('close')
      clock += 500
      expect(breaker.isOpen()).toBe(false)
    })

    it('passes commands through while status is "connect" so ioredis handshake (INFO ready check) can finish', async () => {
      let clock = 300_000
      const fake = new FakeRedisClient('reconnecting')
      const originalSend = fake.sendCommand
      const breaker = boundRedisCommands(fake as unknown as Redis, 'queue', () => clock)

      // Open the breaker via both duration and timeout.
      clock += REDIS_REQUEST_WAIT_MS + 1000
      breaker.noteTimeout()
      expect(breaker.isOpen()).toBe(true)

      // Redis starts answering TCP again and ioredis enters 'connect' to send its INFO handshake.
      fake.status = 'connect'
      expect(breaker.isOpen()).toBe(false)

      const handshakeInfo = new Command('info', [])
      await expect(fake.sendCommand(handshakeInfo)).resolves.toBe('OK')
      expect(originalSend).toHaveBeenCalledTimes(1)

      // If the handshake drops back to 'reconnecting', the breaker is still open (did not reset).
      fake.status = 'reconnecting'
      expect(breaker.isOpen()).toBe(true)
    })

    it('does NOT open when a command times out while status is "ready" (and does not poison a later brief blip)', async () => {
      let clock = 400_000
      const fake = new FakeRedisClient('ready')
      const originalSend = fake.sendCommand
      originalSend.mockImplementationOnce((command: Command) => {
        command.reject(new Error(REDIS_COMMAND_TIMED_OUT))
        return command.promise
      })

      const breaker = boundRedisCommands(fake as unknown as Redis, 'cache', () => clock)

      // A single slow command times out while the connection is still 'ready'.
      await expect(fake.sendCommand(new Command('get', ['slow']))).rejects.toThrow(REDIS_COMMAND_TIMED_OUT)
      await Promise.resolve()

      // Even if the connection immediately has a brief blip (100 ms < 2000 ms) before another command runs
      // while 'ready', the earlier ready-state timeout must not have set timedOutWhileNotReady.
      fake.status = 'reconnecting'
      fake.emit('close')
      clock += 100
      expect(breaker.isOpen()).toBe(false)
      await expect(fake.sendCommand(new Command('get', ['after-brief-blip']))).resolves.toBe('OK')
      expect(originalSend).toHaveBeenCalledTimes(2)

      // And while 'ready', commands continue passing through.
      fake.status = 'ready'
      fake.emit('ready')
      expect(breaker.isOpen()).toBe(false)
      await expect(fake.sendCommand(new Command('get', ['next']))).resolves.toBe('OK')
      expect(originalSend).toHaveBeenCalledTimes(3)
    })

    it('does NOT open on non-timeout errors while not ready within the bound', async () => {
      const clock = 500_000
      const fake = new FakeRedisClient('reconnecting')
      const originalSend = fake.sendCommand
      originalSend.mockImplementationOnce((command: Command) => {
        command.reject(new Error('WRONGTYPE Operation against a key holding the wrong kind of value'))
        return command.promise
      })

      const breaker = boundRedisCommands(fake as unknown as Redis, 'cache', () => clock)

      await expect(fake.sendCommand(new Command('get', ['bad-type']))).rejects.toThrow('WRONGTYPE')
      await Promise.resolve()

      expect(breaker.isOpen()).toBe(false)
      await expect(fake.sendCommand(new Command('get', ['ok']))).resolves.toBe('OK')
      expect(originalSend).toHaveBeenCalledTimes(2)
    })

    it('logs once when opening and once when closing, not on every rejected command', () => {
      let clock = 600_000
      const fake = new FakeRedisClient('reconnecting')
      const breaker = new RedisBreaker(fake as unknown as Redis, 'cache', () => clock)
      const warnSpy = jest.spyOn((breaker as any).logger, 'warn').mockImplementation(() => {})
      const logSpy = jest.spyOn((breaker as any).logger, 'log').mockImplementation(() => {})

      clock += REDIS_REQUEST_WAIT_MS + 100
      expect(breaker.isOpen()).toBe(true)
      expect(breaker.isOpen()).toBe(true)
      expect(breaker.isOpen()).toBe(true)
      expect(warnSpy).toHaveBeenCalledTimes(1)

      fake.status = 'ready'
      fake.emit('ready')
      fake.emit('ready')
      expect(logSpy).toHaveBeenCalledTimes(1)
    })
  })

  describe('redisClientFactory wiring (AC-2)', () => {
    it('bounds the cache client returned by useFactory with REDIS_REQUEST_WAIT_MS and a breaker', () => {
      // Prevent ioredis from opening a real socket during this unit test.
      const connectSpy = jest.spyOn(Redis.prototype, 'connect').mockResolvedValue(undefined)
      const configService = {
        get: jest.fn((key: string) => (key === REDIS_URL ? 'redis://127.0.0.1:6399' : undefined)),
      } as unknown as ConfigService

      const client = redisClientFactory.useFactory(configService)
      try {
        expect(client).toBeInstanceOf(Redis)
        expect(client.options.commandTimeout).toBe(REDIS_REQUEST_WAIT_MS)
        expect(client.options.socketTimeout).toBe(REDIS_REQUEST_WAIT_MS)
        // boundRedisCommands wraps client.sendCommand as an own property on the instance.
        expect(Object.prototype.hasOwnProperty.call(client, 'sendCommand')).toBe(true)
        expect(connectSpy).toHaveBeenCalled()
      } finally {
        client.disconnect()
      }
    })
  })
})
