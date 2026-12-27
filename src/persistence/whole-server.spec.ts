// First, before anything reads a setting: nothing here may ever reach the dev database, Redis or a real service.
import './whole-server-env.spec'
import { ClassSerializerInterceptor, INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost, Reflector } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumUserRole } from '@prisma/types'
import request from 'supertest'
import { AppModule } from 'src/app.module'
import { seedInitialInstanceConfig } from 'src/db-seeds/instance-config'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { UnknownErrorsFilter } from 'src/filters/UnknownErrors.filter'
import rawBodyMiddleware from 'src/middleware/RawBodyMiddleware'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { PushNotificationService } from 'src/services/pushNotification/pushNotification.service'
import { RedisClient } from 'src/services/redis/models/RedisClient'
import { RequestLimitGuard } from 'src/services/request-limit/request-limit.guard'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { FreshDatabase } from './test-database.spec'
import { addRiderLogin } from './test-rows.spec'

// Spec 0107: the whole server (every module, guard, middleware and service) on the throwaway Postgres of `yarn test:db`.
// Only what lives outside the server is a stand in: the job queue, Redis, the map server, push and the open sockets.
// This file ends in .spec.ts but holds no test of its own: neither Jest config runs it.

// The queue. Nothing runs by itself: a test calls the clock's work when it wants it. The module that opens the queue is
// swapped whole, because Nest 9 can replace a provider but not a module. `jest.mock` runs before the imports above.
jest.mock('src/integrations/bullMQ/bullMQ.module', () => {
  const { Global, Module } = jest.requireActual<typeof import('@nestjs/common')>('@nestjs/common')
  const { BullMQService } = jest.requireActual('src/integrations/bullMQ/bullMQ.service')
  const { TaskBusScheduler } = jest.requireActual('src/services/taskBus/models/TaskBusScheduler')
  const { EventBusSubscriber } = jest.requireActual('src/services/eventBus/models/EventBusSubscriber')
  const nothing = async () => undefined
  const none = async () => []
  const queue = {
    addJob: nothing,
    addScheduledJob: nothing,
    addRepeatableJob: nothing,
    findPendingJobIds: none,
    removeDelayedJobs: none,
    removeDelayedJobsWithIdPrefix: none,
    scheduleTask: nothing,
    cancelPendingTasks: nothing,
  }
  const tokens = [BullMQService, TaskBusScheduler, EventBusSubscriber]
  class BullMQModule {}
  Global()(BullMQModule)
  Module({ providers: tokens.map((provide) => ({ provide, useValue: queue })), exports: tokens })(BullMQModule)
  return { BullMQModule }
})

// Redis, as far as the cache service asks of it, in memory.
class MemoryRedis {
  private readonly texts = new Map<string, string>()
  private readonly sets = new Map<string, Map<string, number>>()

  get = async (key: string) => this.texts.get(key) ?? null
  set = async (key: string, value: string, ...options: unknown[]) => {
    if (options.includes('NX') && this.texts.has(key)) return null
    this.texts.set(key, value)
    return 'OK'
  }
  del = async (key: string) => (this.texts.delete(key) ? 1 : 0)
  getdel = async (key: string) => {
    const value = this.texts.get(key) ?? null
    this.texts.delete(key)
    return value
  }
  // The cache's two scripts: the skip list's add (four values), and the counter.
  eval = async (_script: string, _keys: number, key: string, first: string, _now?: number, ends?: number) => {
    if (ends !== undefined) {
      const set = this.sets.get(key) ?? new Map<string, number>()
      this.sets.set(key, set.set(first, ends))
      return 1
    }
    const count = Number(this.texts.get(key) ?? 0) + 1
    this.texts.set(key, String(count))
    return count
  }
  zrangebyscore = async (key: string, min: string, _max: string, scores?: string) => {
    const after = Number(min.slice(1))
    const members = [...(this.sets.get(key) ?? [])].filter(([, end]) => end > after)
    return members.flatMap(([member, end]) => (scores ? [member, String(end)] : [member]))
  }
  zrem = async (key: string, member: string) => (this.sets.get(key)?.delete(member) ? 1 : 0)
}

// Everything the server sent out during a test, so it can be searched.
export type SentOut = { sockets: unknown[][]; pushes: Array<Record<string, string>> }

export interface WholeServer {
  app: INestApplication
  sent: SentOut
  // Signed in as this user, with a real login token.
  as(user: { id: string; email: string | null; role: EnumUserRole[] }): Promise<Client>
}
export type Client = {
  get(path: string): request.Test
  post(path: string, body?: object): request.Test
  put(path: string, body?: object): request.Test
  patch(path: string, body?: object): request.Test
  delete(path: string): request.Test
}

// Call it once in a file, with the database that file's tests use. The server is built once and follows each test to its
// own database: `prisma` below is looked up again on every use.
export function wholeServer(database: FreshDatabase): WholeServer {
  const server = { sent: { sockets: [], pushes: [] } } as unknown as WholeServer
  // A Proxy answers each property read with the function given here.
  const prisma = new Proxy({} as PrismaService, {
    get: (_target, name) => {
      // Nest looks at every provider's own hooks and methods: those belong to `freshDatabase`, so it finds none here.
      const own = String(name)
      if (own in Object.prototype || /^(then|on(Module|Application)|beforeApplication)/.test(own)) return undefined
      // `any`: any name may be asked for.
      const client = database.prisma as any
      if (!client) throw new Error(`No test database yet, asked for ${own}`)
      const value = client[own]
      return typeof value === 'function' ? value.bind(client) : value
    },
  })
  // Every method of a stand in dispatcher writes down what it was given.
  const sockets = new Proxy(
    {},
    {
      get: (_target, name) => {
        const own = String(name)
        // Anything else Nest asks for (its hooks) is not there.
        if (!/^(send|dispatch|disconnect)/.test(own)) return undefined
        return async (...sent: unknown[]) => void server.sent.sockets.push([own, ...sent])
      },
    }
  )

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(RedisClient)
      .useValue(new MemoryRedis())
      .overrideProvider(WebsocketDispatcher)
      .useValue(sockets)
      .overrideProvider(PushNotificationService)
      .useValue({
        isEnabled: () => true,
        sendData: async (_tokens: string[], data: Record<string, string>) => {
          server.sent.pushes.push(data)
          return { deadTokens: [], failureCodes: [] }
        },
      })
      // The map server: every leg is 2 km and 5 minutes.
      .overrideProvider(OsrmRoutingService)
      .useValue({
        getRoute: async () => ({
          distance: 2000,
          distanceMeters: 2000,
          duration: 300,
          durationSeconds: 300,
          points: [],
        }),
        getTableSecondsTo: async (from: unknown[]) => from.map(() => 300),
        getDurationMatrix: async (points: unknown[]) => points.map(() => points.map(() => 300)),
        getDurationAndDistanceMatrix: async () => {
          throw new Error('not used here')
        },
      })
      .overrideProvider('ablyClient')
      .useValue({ close: () => undefined })
      // Request limits are counted per minute, and these tests ask a lot in one.
      .overrideProvider(RequestLimitGuard)
      .useValue({ canActivate: () => true })
      .compile()

    // As src/main.ts sets it up.
    server.app = module.createNestApplication({ logger: false })
    server.app.use(rawBodyMiddleware())
    server.app.useGlobalPipes(
      new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
    )
    server.app.useGlobalInterceptors(new ClassSerializerInterceptor(server.app.get(Reflector)))
    const { httpAdapter } = server.app.get(HttpAdapterHost)
    server.app.useGlobalFilters(new UnknownErrorsFilter(), new HttpExceptionFilter(httpAdapter))
    // Quiet until here: a few services read the database as they start, and no test has one yet.
    await server.app.listen(0, '127.0.0.1')
  }, 180000)

  // After `freshDatabase`'s own `beforeEach`, which must be called first in the file.
  beforeEach(async () => {
    server.sent.sockets = []
    server.sent.pushes = []
    // The seed prints a line per setting.
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    await seedInitialInstanceConfig(database.prisma)
    log.mockRestore()
  })

  afterAll(async () => {
    await server.app?.close()
  })

  server.as = async (user) => {
    const auth = server.app.get(AuthDomainService, { strict: false })
    // A rider's token names a signed in phone (spec 0117), so a rider gets one here, as a sign in gives.
    const rider = await database.prisma.courier.findUnique({ where: { userId: user.id }, select: { id: true } })
    const { session } = rider
      ? await auth.sessionForRiderLogin(
          user as never,
          (
            await addRiderLogin(database.prisma, { courierId: rider.id })
          ).id
        )
      : await auth.createSessionForUser(user as never)
    const signed = (test: request.Test) => test.set('Authorization', `Bearer ${session.accessToken}`)
    return {
      get: (path) => signed(request(server.app.getHttpServer()).get(path)),
      post: (path, body = {}) => signed(request(server.app.getHttpServer()).post(path).send(body)),
      put: (path, body = {}) => signed(request(server.app.getHttpServer()).put(path).send(body)),
      patch: (path, body = {}) => signed(request(server.app.getHttpServer()).patch(path).send(body)),
      delete: (path) => signed(request(server.app.getHttpServer()).delete(path)),
    }
  }
  return server
}
