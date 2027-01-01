// Scope row 439: AppModule wires WebsocketDispatcher to SocketIODispatcher (the whole-server test
// overrides WebsocketDispatcher with a stand-in, so this checks the real DI binding directly).
import './persistence/whole-server-env.spec' // first: empties what a local .env holds, so this runs the same on every machine
import { Test } from '@nestjs/testing'
import { AppModule } from './app.module'
import { PrismaService } from './services/prisma/prisma.service'
import { RedisClient } from './services/redis/models/RedisClient'
import { SocketIODispatcher } from './services/socketio/socketio.dispatcher'
import { WebsocketDispatcher } from './services/websocket/models/WebsocketDispatcher'

// Replace BullMQModule so compiling AppModule never opens a Redis queue connection.
jest.mock('src/integrations/bullMQ/bullMQ.module', () => {
  const { Global, Module } = jest.requireActual<typeof import('@nestjs/common')>('@nestjs/common')
  const { BullMQService } = jest.requireActual('src/integrations/bullMQ/bullMQ.service')
  const { TaskBusScheduler } = jest.requireActual('src/services/taskBus/models/TaskBusScheduler')
  const queue = {
    addJob: async () => undefined,
    addScheduledJob: async () => undefined,
    addRepeatableJob: async () => undefined,
    findPendingJobIds: async () => [],
    removeDelayedJobs: async () => [],
    removeDelayedJobsWithIdPrefix: async () => [],
    scheduleTask: async () => undefined,
  }
  const tokens = [BullMQService, TaskBusScheduler]
  class BullMQModule {}
  Global()(BullMQModule)
  Module({ providers: tokens.map((provide) => ({ provide, useValue: queue })), exports: tokens })(BullMQModule)
  return { BullMQModule }
})

describe('AppModule WebsocketDispatcher binding (row 439)', () => {
  it('provides WebsocketDispatcher as an instance of SocketIODispatcher', async () => {
    // Only external clients (database and Redis) are stood in for; WebsocketDispatcher is the real one.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .overrideProvider(RedisClient)
      .useValue({})
      .compile()

    const dispatcher = moduleRef.get(WebsocketDispatcher)
    expect(dispatcher).toBeInstanceOf(SocketIODispatcher)
    await moduleRef.close()
  }, 60000)
})
