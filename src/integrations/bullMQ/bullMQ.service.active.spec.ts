import { Queue, Job } from 'bullmq'
import { Redis } from 'ioredis'
import { REDIS_REQUEST_WAIT_MS } from '../../constants'
import { REDIS_SOCKET_SILENCE_MS } from '../../services/redis/redis-command-bound'
import { BullMQService, JOB_RETRY_OPTIONS, PENDING_JOB_LISTS } from './bullMQ.service'

describe('BullMQService (Row 141, Spec 0003 R3, Spec 0005 AC-7)', () => {
  let service: BullMQService
  let mockQueue: {
    add: jest.Mock
    getRepeatableJobs: jest.Mock
    removeRepeatableByKey: jest.Mock
    getJobs: jest.Mock
    getRanges: jest.Mock
    getAllJobs?: jest.Mock
  }
  let loggerLogSpy: jest.SpyInstance

  beforeEach(() => {
    mockQueue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
      getRepeatableJobs: jest.fn().mockResolvedValue([]),
      removeRepeatableByKey: jest.fn().mockResolvedValue(undefined),
      getJobs: jest.fn().mockResolvedValue([]),
      getRanges: jest.fn().mockResolvedValue([]),
    }
    service = new BullMQService(mockQueue as unknown as Queue)
    loggerLogSpy = jest.spyOn((service as any).logger, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('JOB_RETRY_OPTIONS constant', () => {
    it('defines standard retry parameters: 3 attempts, 5s exponential backoff, 7-day retention up to 20,000 jobs', () => {
      expect(JOB_RETRY_OPTIONS).toEqual({
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnFail: { age: 7 * 24 * 60 * 60, count: 20000 },
      })
      // 7 * 24 * 60 * 60 = 604800 seconds
      expect(JOB_RETRY_OPTIONS.removeOnFail.age).toBe(604800)
    })
  })

  describe('addJob', () => {
    it('passes JOB_RETRY_OPTIONS and removeOnComplete: true when options are omitted', async () => {
      await service.addJob('simple-task', { foo: 'bar' })

      expect(mockQueue.add).toHaveBeenCalledWith(
        'simple-task',
        { foo: 'bar' },
        {
          ...JOB_RETRY_OPTIONS,
          removeOnComplete: true,
        }
      )
    })

    it('merges caller delay and jobId on top of JOB_RETRY_OPTIONS without overriding retry options', async () => {
      await service.addJob(
        'offer-insist',
        { deliveryId: 'del-1' },
        { delay: 120000, jobId: 'offer-insist-del-1' }
      )

      expect(mockQueue.add).toHaveBeenCalledWith(
        'offer-insist',
        { deliveryId: 'del-1' },
        {
          ...JOB_RETRY_OPTIONS,
          delay: 120000,
          jobId: 'offer-insist-del-1',
          removeOnComplete: true,
        }
      )
    })

    it('adds offer-expiry, no-courier-retry, and offer-insist with JOB_RETRY_OPTIONS', async () => {
      await service.addJob('offer-expiry', { deliveryId: 'del-1' }, { delay: 20000, jobId: 'offer-expiry-del-1' })
      expect(mockQueue.add).toHaveBeenLastCalledWith(
        'offer-expiry',
        { deliveryId: 'del-1' },
        expect.objectContaining({
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnFail: { age: 604800, count: 20000 },
          removeOnComplete: true,
          delay: 20000,
          jobId: 'offer-expiry-del-1',
        })
      )

      await service.addJob('no-courier-retry', { deliveryId: 'del-2' }, { delay: 30000, jobId: 'retry-del-2' })
      expect(mockQueue.add).toHaveBeenLastCalledWith(
        'no-courier-retry',
        { deliveryId: 'del-2' },
        expect.objectContaining({
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnFail: { age: 604800, count: 20000 },
          removeOnComplete: true,
          delay: 30000,
          jobId: 'retry-del-2',
        })
      )
    })
  })

  describe('addScheduledJob', () => {
    it('converts schedule date to delay and adds job with JOB_RETRY_OPTIONS', async () => {
      const futureDate = new Date(Date.now() + 60000)
      await service.addScheduledJob('force-pickup', futureDate, { deliveryId: 'del-sched-1' })

      expect(mockQueue.add).toHaveBeenCalledWith(
        'force-pickup',
        { deliveryId: 'del-sched-1' },
        expect.objectContaining({
          ...JOB_RETRY_OPTIONS,
          removeOnComplete: true,
          delay: expect.any(Number),
        })
      )
      const callOptions = mockQueue.add.mock.calls[0]![2]
      expect(callOptions.delay).toBeGreaterThanOrEqual(59000)
      expect(callOptions.delay).toBeLessThanOrEqual(61000)
    })
  })

  describe('addRepeatableJob (Spec 0005 AC-7, Row 141)', () => {
    it('adds repeatable job with JOB_RETRY_OPTIONS, removeOnComplete: true, and repeat config', async () => {
      await service.addRepeatableJob('daily-job', { data: 1 }, '0 0 * * *')

      expect(mockQueue.add).toHaveBeenCalledWith(
        'daily-job',
        { data: 1 },
        {
          ...JOB_RETRY_OPTIONS,
          removeOnComplete: true,
          jobId: 'daily-job',
          repeat: {
            pattern: '0 0 * * *',
            jobId: 'daily-job',
            tz: undefined,
          },
        }
      )
    })

    it('passes tz into repeat options when provided', async () => {
      await service.addRepeatableJob(
        'saved-customer-retention',
        {},
        '0 4 * * *',
        'Europe/Athens'
      )

      expect(mockQueue.add).toHaveBeenCalledWith(
        'saved-customer-retention',
        {},
        {
          ...JOB_RETRY_OPTIONS,
          removeOnComplete: true,
          jobId: 'saved-customer-retention',
          repeat: {
            pattern: '0 4 * * *',
            jobId: 'saved-customer-retention',
            tz: 'Europe/Athens',
          },
        }
      )
    })

    describe('Startup replacement of schedules', () => {
      it('replaces schedule whose next delayed run was saved with no attempts, and logs replacement', async () => {
        mockQueue.getRepeatableJobs.mockResolvedValueOnce([
          { name: 'cancellation-award-sweep', key: 'repeat:key-1', pattern: '* * * * *' },
        ])
        // Delayed job has repeatJobKey but old opts without attempts
        mockQueue.getJobs.mockImplementation(async (types) => {
          if (Array.isArray(types) && types.includes('delayed')) {
            return [
              {
                name: 'cancellation-award-sweep',
                repeatJobKey: 'repeat:key-1',
                opts: {},
              },
            ]
          }
          return []
        })

        await service.addRepeatableJob('cancellation-award-sweep', {}, '* * * * *')

        expect(mockQueue.getJobs).toHaveBeenCalledWith(['delayed', 'waiting'])
        expect(mockQueue.removeRepeatableByKey).toHaveBeenCalledWith('repeat:key-1')
        expect(loggerLogSpy).toHaveBeenCalledWith(
          'Replaced the cancellation-award-sweep schedule: saved with other retry options'
        )
        expect(mockQueue.add).toHaveBeenCalledWith(
          'cancellation-award-sweep',
          {},
          expect.objectContaining({ ...JOB_RETRY_OPTIONS })
        )
      })

      it('replaces schedule whose next run is in waiting (e.g. caught at boundary) saved with other retry options', async () => {
        mockQueue.getRepeatableJobs.mockResolvedValueOnce([
          { name: 'cancellation-award-sweep', key: 'repeat:key-waiting', pattern: '* * * * *' },
        ])
        // Stale run exists in 'waiting' list only
        mockQueue.getJobs.mockImplementation(async (types) => {
          if (Array.isArray(types) && types.includes('waiting')) {
            return [
              {
                name: 'cancellation-award-sweep',
                repeatJobKey: 'repeat:key-waiting',
                opts: {},
              },
            ]
          }
          return []
        })

        await service.addRepeatableJob('cancellation-award-sweep', {}, '* * * * *')

        expect(mockQueue.getJobs).toHaveBeenCalledWith(['delayed', 'waiting'])
        expect(mockQueue.removeRepeatableByKey).toHaveBeenCalledWith('repeat:key-waiting')
        expect(loggerLogSpy).toHaveBeenCalledWith(
          'Replaced the cancellation-award-sweep schedule: saved with other retry options'
        )
      })

      it('does NOT replace schedule saved with today options, INCLUDING when Redis returns keys in another order', async () => {
        mockQueue.getRepeatableJobs.mockResolvedValueOnce([
          { name: 'cancellation-award-sweep', key: 'repeat:key-1', pattern: '* * * * *' },
        ])
        // Keys returned in reversed order as seen in Redis
        mockQueue.getJobs.mockImplementation(async (types) => {
          if (Array.isArray(types) && types.includes('delayed')) {
            return [
              {
                name: 'cancellation-award-sweep',
                repeatJobKey: 'repeat:key-1',
                opts: {
                  attempts: 3,
                  backoff: { delay: 5000, type: 'exponential' },
                  removeOnFail: { count: 20000, age: 604800 },
                },
              },
            ]
          }
          return []
        })

        await service.addRepeatableJob('cancellation-award-sweep', {}, '* * * * *')

        // Must NOT remove or log replacement
        expect(mockQueue.removeRepeatableByKey).not.toHaveBeenCalled()
        expect(loggerLogSpy).not.toHaveBeenCalled()
        expect(mockQueue.add).toHaveBeenCalledTimes(1)
      })

      it('replaces schedule when pattern or tz differs even if retries match', async () => {
        mockQueue.getRepeatableJobs.mockResolvedValueOnce([
          { name: 'saved-customer-retention', key: 'repeat:key-old', pattern: '0 3 * * *', tz: 'Europe/Athens' },
        ])
        mockQueue.getJobs.mockImplementation(async (types) => {
          if (Array.isArray(types) && types.includes('delayed')) {
            return [
              {
                name: 'saved-customer-retention',
                repeatJobKey: 'repeat:key-old',
                opts: {
                  attempts: 3,
                  backoff: { type: 'exponential', delay: 5000 },
                  removeOnFail: { age: 604800, count: 20000 },
                },
              },
            ]
          }
          return []
        })

        // Pattern changed from 0 3 * * * to 0 4 * * *
        await service.addRepeatableJob('saved-customer-retention', {}, '0 4 * * *', 'Europe/Athens')

        expect(mockQueue.removeRepeatableByKey).toHaveBeenCalledWith('repeat:key-old')
        expect(loggerLogSpy).toHaveBeenCalledWith(
          'Replaced the saved-customer-retention schedule: its time or zone changed'
        )
        expect(mockQueue.add).toHaveBeenCalledWith(
          'saved-customer-retention',
          {},
          expect.objectContaining({ repeat: expect.objectContaining({ pattern: '0 4 * * *' }) })
        )
      })

      it('delayed jobs with different name or without repeatJobKey do NOT trigger replacement', async () => {
        mockQueue.getRepeatableJobs.mockResolvedValueOnce([
          { name: 'cancellation-award-sweep', key: 'repeat:key-1', pattern: '* * * * *' },
        ])
        mockQueue.getJobs.mockImplementation(async (types) => {
          if (Array.isArray(types) && types.includes('delayed')) {
            return [
              // Another job name
              { name: 'other-job', repeatJobKey: 'repeat:other:1', opts: {} },
              // One-off delayed job without repeatJobKey
              { name: 'cancellation-award-sweep', repeatJobKey: undefined, opts: {} },
            ]
          }
          return []
        })

        await service.addRepeatableJob('cancellation-award-sweep', {}, '* * * * *')

        expect(mockQueue.removeRepeatableByKey).not.toHaveBeenCalled()
        expect(loggerLogSpy).not.toHaveBeenCalled()
      })

      it('an undefined entry in getJobs(["delayed", "waiting"]) does not throw (Minor 1)', async () => {
        mockQueue.getRepeatableJobs.mockResolvedValueOnce([
          { name: 'daily-job', key: 'repeat:key-1', pattern: '0 0 * * *' },
        ])
        // Array contains undefined entries (Job.fromId returned undefined for removed job)
        mockQueue.getJobs.mockImplementation(async (types) => {
          if (Array.isArray(types)) {
            return [undefined, { name: 'other', repeatJobKey: 'k', opts: {} }]
          }
          return []
        })

        await expect(service.addRepeatableJob('daily-job', {}, '0 0 * * *')).resolves.not.toThrow()
      })
    })
  })

  describe('removeDelayedJobs and removeDelayedJobsWithIdPrefix', () => {
    it('removeDelayedJobs ignores undefined entries in delayed jobs without throwing', async () => {
      const mockRemove = jest.fn().mockResolvedValue(undefined)
      const validJob = { id: 'job-1', remove: mockRemove } as unknown as Job
      mockQueue.getJobs.mockResolvedValueOnce([undefined, validJob])

      await expect(
        service.removeDelayedJobs((job) => job.id === 'job-1')
      ).resolves.not.toThrow()

      expect(mockRemove).toHaveBeenCalledTimes(1)
    })

    it('removeDelayedJobsWithIdPrefix removes delayed jobs matching prefix (including retry backoff delays)', async () => {
      const remove1 = jest.fn().mockResolvedValue(undefined)
      const remove2 = jest.fn().mockResolvedValue(undefined)
      mockQueue.getJobs.mockResolvedValueOnce([
        { id: 'no-courier-retry-del-1', remove: remove1 },
        { id: 'offer-expiry-del-2', remove: remove2 },
      ])

      await service.removeDelayedJobsWithIdPrefix('no-courier-retry-')

      expect(remove1).toHaveBeenCalledTimes(1)
      expect(remove2).not.toHaveBeenCalled()
    })
  })

  describe('Spec 0061: queue client command bound and findPendingJobIds', () => {
    describe('onModuleInit (AC-2)', () => {
      it('bounds queue.client with REDIS_REQUEST_WAIT_MS and a breaker when it is a plain ioredis Redis client', async () => {
        const redisClient = new Redis({ lazyConnect: true, retryStrategy: () => null })
        try {
          const queueWithClient = {
            ...mockQueue,
            client: Promise.resolve(redisClient),
          }
          const boundService = new BullMQService(queueWithClient as unknown as Queue)

          boundService.onModuleInit()
          // Wait for the promise microtask inside onModuleInit to run.
          await Promise.resolve()

          expect(redisClient.options.commandTimeout).toBe(REDIS_REQUEST_WAIT_MS)
          expect(redisClient.options.socketTimeout).toBe(REDIS_SOCKET_SILENCE_MS)
          expect(redisClient.options.socketTimeout).toBeLessThan(REDIS_REQUEST_WAIT_MS)
          // boundRedisCommands wraps sendCommand on the client instance itself.
          expect(Object.prototype.hasOwnProperty.call(redisClient, 'sendCommand')).toBe(true)
        } finally {
          redisClient.disconnect()
        }
      })

      it('logs a warning and does not throw when queue.client is not a plain Redis instance', async () => {
        const queueWithClusterStub = {
          ...mockQueue,
          client: Promise.resolve({ isCluster: true }),
        }
        const boundService = new BullMQService(queueWithClusterStub as unknown as Queue)
        const warnSpy = jest.spyOn((boundService as any).logger, 'warn').mockImplementation(() => {})

        boundService.onModuleInit()
        await Promise.resolve()

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('not a plain Redis client')
        )
      })

      it('logs an error and does not leave an unhandled rejection when queue.client rejects', async () => {
        const queueWithFailingClient = {
          ...mockQueue,
          client: Promise.reject(new Error('Redis refused connection')),
        }
        const boundService = new BullMQService(queueWithFailingClient as unknown as Queue)
        const errorSpy = jest.spyOn((boundService as any).logger, 'error').mockImplementation(() => {})

        boundService.onModuleInit()
        await new Promise((resolve) => setImmediate(resolve))

        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('Could not bound the queue')
        )
      })
    })

    describe('findPendingJobIds (AC-4, AC-8)', () => {
      it('asks queue.getRanges for exactly the four lists from index 0 to -1', async () => {
        mockQueue.getRanges.mockResolvedValueOnce([
          'no-courier-retry-del-1-1000',
          'offer-expiry-del-2-2000',
        ])

        const ids = await service.findPendingJobIds()

        expect(PENDING_JOB_LISTS).toEqual(['delayed', 'waiting', 'active', 'prioritized'])
        expect(mockQueue.getRanges).toHaveBeenCalledTimes(1)
        expect(mockQueue.getRanges).toHaveBeenCalledWith(['delayed', 'waiting', 'active', 'prioritized'], 0, -1)
        expect(mockQueue.getJobs).not.toHaveBeenCalled()
        expect(ids).toEqual(['no-courier-retry-del-1-1000', 'offer-expiry-del-2-2000'])
      })

      it('deduplicates an id returned in more than one list', async () => {
        mockQueue.getRanges.mockResolvedValueOnce([
          'no-courier-retry-del-1-1000',
          'offer-expiry-del-2-2000',
          'no-courier-retry-del-1-1000',
        ])

        const ids = await service.findPendingJobIds()

        expect(ids).toEqual(['no-courier-retry-del-1-1000', 'offer-expiry-del-2-2000'])
      })

      it('propagates errors when the queue cannot be read so callers treat every job as possibly pending', async () => {
        mockQueue.getRanges.mockRejectedValueOnce(new Error('Command timed out'))

        await expect(service.findPendingJobIds()).rejects.toThrow('Command timed out')
      })
    })

    describe('before-ready bound and fail-fast breaker (withinBound, AC-1, AC-2, AC-8)', () => {
      // Flushes pending Promise microtasks so async steps between fake timer ticks can run.
      async function flushMicrotasks(turns = 10): Promise<void> {
        for (let i = 0; i < turns; i++) {
          await Promise.resolve()
        }
      }

      // Creates a Promise together with resolve/reject handles so tests can settle it on demand.
      function createDeferred<T>() {
        let resolve!: (value: T) => void
        let reject!: (reason?: unknown) => void
        const promise = new Promise<T>((res, rej) => {
          resolve = res
          reject = rej
        })
        return { promise, resolve, reject }
      }

      it.each([
        ['addJob', (svc: BullMQService) => svc.addJob('offer-expiry', { deliveryId: 'del-1' })],
        ['removeDelayedJobs', (svc: BullMQService) => svc.removeDelayedJobs(() => true)],
        ['findPendingJobIds', (svc: BullMQService) => svc.findPendingJobIds()],
      ] as const)(
        '%s rejects with "Command timed out" right at 2000 ms (and not before) when queue.client never resolves',
        async (_methodName, invoke) => {
          jest.useFakeTimers()
          const hangingQueue = {
            ...mockQueue,
            client: new Promise<Redis>(() => {}),
            add: jest.fn(() => new Promise(() => {})),
            getJobs: jest.fn(() => new Promise(() => {})),
            getRanges: jest.fn(() => new Promise(() => {})),
          }
          const boundService = new BullMQService(hangingQueue as unknown as Queue)
          boundService.onModuleInit()

          let outcome: 'pending' | 'resolved' | 'rejected' = 'pending'
          let rejectedError: unknown
          const pending = invoke(boundService).then(
            () => {
              outcome = 'resolved'
            },
            (err) => {
              outcome = 'rejected'
              rejectedError = err
            }
          )

          // One millisecond before the bound: still waiting.
          jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS - 1)
          await flushMicrotasks()
          expect(outcome).toBe('pending')

          // At 2000 ms: withinBound fires and rejects with 'Command timed out'.
          jest.advanceTimersByTime(1)
          await flushMicrotasks()
          expect(outcome).toBe('rejected')
          await pending
          expect(rejectedError).toBeInstanceOf(Error)
          expect((rejectedError as Error).message).toBe('Command timed out')
        }
      )

      it('does not produce an unhandled rejection when an abandoned call rejects after timing out', async () => {
        jest.useFakeTimers()
        const deferredAdd = createDeferred<unknown>()
        const hangingQueue = {
          ...mockQueue,
          client: new Promise<Redis>(() => {}),
          add: jest.fn(() => deferredAdd.promise),
        }
        const boundService = new BullMQService(hangingQueue as unknown as Queue)
        boundService.onModuleInit()

        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => {
          unhandled.push(reason)
        }
        process.on('unhandledRejection', onUnhandled)
        try {
          const pending = boundService.addJob('offer-expiry', { deliveryId: 'del-1' }).catch((err: unknown) => err)

          jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS)
          await flushMicrotasks()
          const err = await pending
          expect(err).toBeInstanceOf(Error)
          expect((err as Error).message).toBe('Command timed out')

          // The underlying BullMQ promise rejects later after withinBound already gave up.
          deferredAdd.reject(new Error('Late Redis disconnect'))
          await flushMicrotasks()

          // Switch to real timers and yield a macrotask so Node's unhandledRejection check runs.
          jest.useRealTimers()
          await new Promise((resolve) => setImmediate(resolve))
          expect(unhandled).toEqual([])
        } finally {
          process.off('unhandledRejection', onUnhandled)
        }
      })

      it('resolves normally and clears its timer when a call settles before REDIS_REQUEST_WAIT_MS', async () => {
        jest.useFakeTimers()
        const deferredRanges = createDeferred<string[]>()
        const deferredAdd = createDeferred<unknown>()
        const queueBeforeReady = {
          ...mockQueue,
          client: new Promise<Redis>(() => {}),
          getRanges: jest.fn(() => deferredRanges.promise),
          add: jest.fn(() => deferredAdd.promise),
        }
        const boundService = new BullMQService(queueBeforeReady as unknown as Queue)
        boundService.onModuleInit()

        const idsPromise = boundService.findPendingJobIds()
        // One timeout timer is armed while the call is in flight.
        expect(jest.getTimerCount()).toBe(1)

        jest.advanceTimersByTime(500)
        deferredRanges.resolve(['no-courier-retry-del-1-1000'])
        await expect(idsPromise).resolves.toEqual(['no-courier-retry-del-1-1000'])
        expect(jest.getTimerCount()).toBe(0)

        // A call that rejects before the bound also clears its timer and propagates its own error.
        const addPromise = boundService.addJob('offer-expiry', { deliveryId: 'del-2' })
        expect(jest.getTimerCount()).toBe(1)
        deferredAdd.reject(new Error('Invalid job payload'))
        await expect(addPromise).rejects.toThrow('Invalid job payload')
        expect(jest.getTimerCount()).toBe(0)
      })

      it('fails all three methods immediately without calling the queue once one call timed out before ready, then resumes after queue.client bounds the client', async () => {
        jest.useFakeTimers()
        const clientDeferred = createDeferred<Redis>()
        const redisClient = new Redis({ lazyConnect: true, retryStrategy: () => null })
        try {
          const mockAdd = jest.fn(() => new Promise(() => {}))
          const mockGetJobs = jest.fn(() => new Promise(() => {}))
          const mockGetRanges = jest.fn(() => new Promise(() => {}))
          const queue = {
            ...mockQueue,
            client: clientDeferred.promise,
            add: mockAdd,
            getJobs: mockGetJobs,
            getRanges: mockGetRanges,
          }
          const boundService = new BullMQService(queue as unknown as Queue)
          boundService.onModuleInit()

          // First call hangs and times out at 2000 ms, tripping gaveUpBeforeReady.
          let firstOutcome: 'pending' | 'resolved' | 'rejected' = 'pending'
          let firstErr: unknown
          const first = boundService.addJob('offer-expiry', { deliveryId: 'del-1' }).then(
            () => {
              firstOutcome = 'resolved'
            },
            (err: unknown) => {
              firstOutcome = 'rejected'
              firstErr = err
            }
          )
          jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS)
          await flushMicrotasks()
          expect(firstOutcome).toBe('rejected')
          await first
          expect(firstErr).toBeInstanceOf(Error)
          expect((firstErr as Error).message).toBe('Command timed out')
          expect(mockAdd).toHaveBeenCalledTimes(1)

          // Next calls to all three methods reject immediately with 0 ms elapsed and never touch the queue.
          const secondCalls = [
            boundService.addJob('no-courier-retry', { deliveryId: 'del-1' }),
            boundService.removeDelayedJobs(() => true),
            boundService.findPendingJobIds(),
          ]
          const secondOutcomes = ['pending', 'pending', 'pending']
          const secondErrors: unknown[] = [undefined, undefined, undefined]
          secondCalls.forEach((p, idx) => {
            p.then(
              () => {
                secondOutcomes[idx] = 'resolved'
              },
              (err: unknown) => {
                secondOutcomes[idx] = 'rejected'
                secondErrors[idx] = err
              }
            )
          })
          await flushMicrotasks()
          expect(secondOutcomes).toEqual(['rejected', 'rejected', 'rejected'])
          for (const err of secondErrors) {
            expect(err).toBeInstanceOf(Error)
            expect((err as Error).message).toBe('Command timed out')
          }

          expect(mockAdd).toHaveBeenCalledTimes(1)
          expect(mockGetJobs).not.toHaveBeenCalled()
          expect(mockGetRanges).not.toHaveBeenCalled()
          expect(jest.getTimerCount()).toBe(0)

          // Once queue.client resolves with a real ioredis Redis client, onModuleInit bounds it and calls go through again.
          clientDeferred.resolve(redisClient)
          await flushMicrotasks()

          mockAdd.mockResolvedValueOnce({ id: 'job-after-ready' })
          mockGetJobs.mockResolvedValueOnce([])
          mockGetRanges.mockResolvedValueOnce(['job-after-ready'])

          await expect(boundService.addJob('after-ready', { deliveryId: 'del-2' })).resolves.toBeUndefined()
          await expect(boundService.removeDelayedJobs(() => true)).resolves.toEqual([])
          await expect(boundService.findPendingJobIds()).resolves.toEqual(['job-after-ready'])

          expect(mockAdd).toHaveBeenCalledTimes(2)
          expect(mockGetJobs).toHaveBeenCalledTimes(1)
          expect(mockGetRanges).toHaveBeenCalledTimes(1)
        } finally {
          redisClient.disconnect()
        }
      })

      it('passes calls straight through with no extra timer once queue.client has resolved with a real ioredis Redis client', async () => {
        // Construct Redis before fake timers so ioredis's constructor nextTick does not count as a fake timer.
        const redisClient = new Redis({ lazyConnect: true, retryStrategy: () => null })
        jest.useFakeTimers()
        const clientDeferred = createDeferred<Redis>()
        try {
          const deferredAdd = createDeferred<{ id: string }>()
          const deferredGetJobs = createDeferred<Job[]>()
          const deferredGetRanges = createDeferred<string[]>()

          const queue = {
            ...mockQueue,
            client: clientDeferred.promise,
            add: jest.fn(() => deferredAdd.promise),
            getJobs: jest.fn(() => deferredGetJobs.promise),
            getRanges: jest.fn(() => deferredGetRanges.promise),
          }
          const boundService = new BullMQService(queue as unknown as Queue)
          boundService.onModuleInit()

          // Resolve queue.client so onModuleInit bounds the client and sets queueBounded = true.
          clientDeferred.resolve(redisClient)
          await flushMicrotasks()

          // Start all three calls; none should arm a withinBound timer.
          const outcomes = { add: 'pending', remove: 'pending', find: 'pending' }
          const addPromise = boundService.addJob('slow-add', {}).then(() => {
            outcomes.add = 'resolved'
          })
          const removePromise = boundService.removeDelayedJobs(() => false).then((res) => {
            outcomes.remove = 'resolved'
            return res
          })
          const findPromise = boundService.findPendingJobIds().then((res) => {
            outcomes.find = 'resolved'
            return res
          })

          expect(jest.getTimerCount()).toBe(0)

          // Advance past REDIS_REQUEST_WAIT_MS (3000 ms > 2000 ms): none of the calls time out.
          jest.advanceTimersByTime(REDIS_REQUEST_WAIT_MS + 1000)
          await flushMicrotasks()
          expect(outcomes).toEqual({ add: 'pending', remove: 'pending', find: 'pending' })

          // Resolving the underlying calls after 2000 ms still resolves cleanly.
          deferredAdd.resolve({ id: 'slow-1' })
          deferredGetJobs.resolve([])
          deferredGetRanges.resolve(['slow-job-id'])

          await expect(addPromise).resolves.toBeUndefined()
          await expect(removePromise).resolves.toEqual([])
          await expect(findPromise).resolves.toEqual(['slow-job-id'])
          expect(outcomes).toEqual({ add: 'resolved', remove: 'resolved', find: 'resolved' })
        } finally {
          redisClient.disconnect()
        }
      })
    })
  })
})
