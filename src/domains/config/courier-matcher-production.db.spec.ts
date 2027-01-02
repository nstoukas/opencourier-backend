import { Logger } from '@nestjs/common'
import { EnumUserRole } from '@prisma/types'
import request from 'supertest'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addEvent, addOfferReason, addRider, addUser } from 'src/persistence/test-rows.spec'
import { wholeServer } from 'src/persistence/whole-server.spec'
import { CourierMatcherService } from 'src/services/courier-matcher/courier-matcher.service'
import { ConfigKey, EnumCourierMatcherType } from 'src/shared-types'

// Scope row 449: proves options, refusal, reads, startup replacement and past STATIC offer reasons
// over real HTTP and real Postgres tables when NODE_ENV=production.
describe('STATIC courierMatcherType in production over real HTTP and Postgres (row 449)', () => {
  const originalNodeEnv = process.env.NODE_ENV
  const originalDefaultMatcher = process.env.DEFAULT_COURIER_MATCHER_TYPE
  const database = freshDatabase()
  const server = wholeServer(database)

  beforeEach(() => {
    process.env.NODE_ENV = 'production'
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  // Always restore NODE_ENV and DEFAULT_COURIER_MATCHER_TYPE so later tests are never affected.
  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = originalNodeEnv
    if (originalDefaultMatcher === undefined) delete process.env.DEFAULT_COURIER_MATCHER_TYPE
    else process.env.DEFAULT_COURIER_MATCHER_TYPE = originalDefaultMatcher
    jest.restoreAllMocks()
  })

  test('options omit STATIC, saving STATIC answers 400 SETTING_NOT_A_CHOICE and writes nothing at all', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin-449-opt@coop.test' })
    const client = await server.as(admin)

    // (2) Settings options have no STATIC and keep the other three matchers.
    const optionsRes = await client.get('/api/admin/v1/config/instance-config-options')
    expect(optionsRes.status).toBe(200)
    expect(optionsRes.body.result.courierMatcherType).toEqual([
      EnumCourierMatcherType.NEAREST_COURIER,
      EnumCourierMatcherType.COURIER_SENIORITY,
      EnumCourierMatcherType.FAIRNESS,
    ])

    // (1) Saving STATIC alongside another valid setting refuses with 400 SETTING_NOT_A_CHOICE and writes nothing.
    const distanceBefore = await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.MAX_ASSIGNMENT_DISTANCE } })
    const changesBefore = await prisma.settingChange.count()

    const saveRes = await client.post('/api/admin/v1/config/instance-config', {
      courierMatcherType: EnumCourierMatcherType.STATIC,
      maxAssignmentDistance: 77,
    })
    expect(saveRes.status).toBe(400)
    const err = saveRes.body.result[0]
    expect(err.code).toBe('SETTING_NOT_A_CHOICE')
    expect(err.params.setting).toBe('courierMatcherType')
    expect(err.params.choices).not.toContain('STATIC')
    expect(err.params.choices).toContain('FAIRNESS')

    const matcherRow = await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    const distanceAfter = await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.MAX_ASSIGNMENT_DISTANCE } })
    expect(matcherRow.value).toBe(EnumCourierMatcherType.FAIRNESS)
    expect(distanceAfter.value).toBe(distanceBefore.value)
    expect(await prisma.settingChange.count()).toBe(changesBefore)
  })

  test('stored STATIC or env STATIC always reads as FAIRNESS on settings, public metadata and matcher', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin-449-read@coop.test' })
    const client = await server.as(admin)
    const matcherService = server.app.get(CourierMatcherService, { strict: false })

    // (4a) Stored STATIC in Postgres.
    await prisma.config.update({
      where: { key: ConfigKey.COURIER_MATCHER_TYPE },
      data: { value: EnumCourierMatcherType.STATIC },
    })

    const settingsRes = await client.get('/api/admin/v1/config/instance-config')
    expect(settingsRes.status).toBe(200)
    expect(settingsRes.body.result.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)

    const metadataRes = await request(server.app.getHttpServer()).get('/metadata')
    expect(metadataRes.status).toBe(200)
    expect(metadataRes.body.result.config.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)
    expect(await matcherService.getMatcherType()).toBe(EnumCourierMatcherType.FAIRNESS)

    // (4b) No Config row, STATIC only in DEFAULT_COURIER_MATCHER_TYPE.
    await prisma.config.delete({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    process.env.DEFAULT_COURIER_MATCHER_TYPE = EnumCourierMatcherType.STATIC

    const envSettingsRes = await client.get('/api/admin/v1/config/instance-config')
    expect(envSettingsRes.status).toBe(200)
    expect(envSettingsRes.body.result.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)

    const envMetadataRes = await request(server.app.getHttpServer()).get('/metadata')
    expect(envMetadataRes.status).toBe(200)
    expect(envMetadataRes.body.result.config.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)
    expect(await matcherService.getMatcherType()).toBe(EnumCourierMatcherType.FAIRNESS)
  })

  test('startup replaces stored STATIC once with one SettingChange row and warning; second start and env-only write nothing', async () => {
    const { prisma } = database
    const matcherService = server.app.get(CourierMatcherService, { strict: false })
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

    // (5a) First startup in production with STATIC stored in Postgres.
    await prisma.config.update({
      where: { key: ConfigKey.COURIER_MATCHER_TYPE },
      data: { value: EnumCourierMatcherType.STATIC },
    })

    await matcherService.onModuleInit()

    const replacedRow = await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    expect(replacedRow.value).toBe(EnumCourierMatcherType.FAIRNESS)

    const changes = await prisma.settingChange.findMany({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      key: ConfigKey.COURIER_MATCHER_TYPE,
      oldValue: EnumCourierMatcherType.STATIC,
      newValue: EnumCourierMatcherType.FAIRNESS,
      changedByUserId: null,
      reason: 'The test matcher cannot run in production',
    })
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('STATIC'))).toHaveLength(1)

    // (5b) Second start writes nothing and logs no warning.
    warnSpy.mockClear()
    await matcherService.onModuleInit()
    expect(await prisma.settingChange.count({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })).toBe(1)
    expect(warnSpy).not.toHaveBeenCalled()

    // (5c) STATIC only in .env writes nothing and warns once.
    await prisma.config.delete({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    process.env.DEFAULT_COURIER_MATCHER_TYPE = EnumCourierMatcherType.STATIC
    await matcherService.onModuleInit()
    expect(await prisma.config.findUnique({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })).toBeNull()
    expect(await prisma.settingChange.count({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })).toBe(1)
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('STATIC'))).toHaveLength(1)

    // (5d) Another stored matcher is left alone with no history row and no warning.
    warnSpy.mockClear()
    await prisma.config.create({
      data: { key: ConfigKey.COURIER_MATCHER_TYPE, value: EnumCourierMatcherType.NEAREST_COURIER, type: 'string' },
    })
    await matcherService.onModuleInit()
    const kept = await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    expect(kept.value).toBe(EnumCourierMatcherType.NEAREST_COURIER)
    expect(await prisma.settingChange.count({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })).toBe(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  test('a past delivery matched by STATIC still shows its STATIC offer reason in production', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin-449-reason@coop.test' })
    const rider = await addRider(prisma)
    const delivery = await addDelivery(prisma, { courierId: rider.id })
    const offered = await addEvent(prisma, { deliveryId: delivery.id, courierId: rider.id, type: 'OFFERED' })
    await addOfferReason(prisma, { deliveryEventId: offered.id, strategy: EnumCourierMatcherType.STATIC, values: {} })

    const client = await server.as(admin)
    const res = await client.get(`/api/admin/v1/deliveries/${delivery.id}`)

    expect(res.status).toBe(200)
    expect(res.body.result.offerReasons).toHaveLength(1)
    expect(res.body.result.offerReasons[0].strategy).toBe(EnumCourierMatcherType.STATIC)
  })

  test('if an admin saves NEAREST_COURIER after startup reads stored STATIC and before it writes, NEAREST_COURIER stays with no startup history row or warning', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin-449-race@coop.test' })
    const client = await server.as(admin)
    const matcherService = server.app.get(CourierMatcherService, { strict: false })
    const configRepo = server.app.get(ConfigRepository, { strict: false })
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

    // Store STATIC with an older updatedAt stamp so an intervening admin save produces a newer stamp.
    await prisma.config.update({
      where: { key: ConfigKey.COURIER_MATCHER_TYPE },
      data: { value: EnumCourierMatcherType.STATIC },
    })
    await prisma.config.upsert({
      where: { key: ConfigKey.UPDATED_AT },
      create: { key: ConfigKey.UPDATED_AT, value: '2026-01-01T00:00:00.000Z', type: 'string' },
      update: { value: '2026-01-01T00:00:00.000Z', type: 'string' },
    })

    // Intercept the startup read of COURIER_MATCHER_TYPE so the admin saves NEAREST_COURIER before startup writes.
    const originalGetByKey = configRepo.getByKey.bind(configRepo)
    let adminSavedInBetween = false
    jest.spyOn(configRepo, 'getByKey').mockImplementation(async (key: ConfigKey) => {
      const entity = await originalGetByKey(key)
      if (key === ConfigKey.COURIER_MATCHER_TYPE && !adminSavedInBetween) {
        adminSavedInBetween = true
        const saveRes = await client.post('/api/admin/v1/config/instance-config', {
          courierMatcherType: EnumCourierMatcherType.NEAREST_COURIER,
        })
        expect(saveRes.status).toBe(201)
      }
      return entity
    })

    await matcherService.onModuleInit()

    // The admin's chosen matcher stays in Postgres.
    const matcherRow = await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    expect(matcherRow.value).toBe(EnumCourierMatcherType.NEAREST_COURIER)

    // Only the admin's own save is in history; the startup replacement wrote no row and logged no 'replaced by' warning.
    const changes = await prisma.settingChange.findMany({
      where: { key: ConfigKey.COURIER_MATCHER_TYPE },
      orderBy: { createdAt: 'asc' },
    })
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      key: ConfigKey.COURIER_MATCHER_TYPE,
      oldValue: EnumCourierMatcherType.STATIC,
      newValue: EnumCourierMatcherType.NEAREST_COURIER,
      changedByUserId: admin.id,
      reason: null,
    })
    expect(changes.filter((c) => c.changedByUserId === null)).toHaveLength(0)
    expect(changes.filter((c) => c.reason === 'The test matcher cannot run in production')).toHaveLength(0)
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('replaced by'))).toHaveLength(0)
    expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes('STATIC'))).toHaveLength(0)
    expect(errorSpy).toHaveBeenCalledTimes(1)
  })

  test('an admin saving FAIRNESS while STATIC is still stored in production records a SettingChange with oldValue STATIC and that admin', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, { role: [EnumUserRole.ADMIN], email: 'admin-449-fairness@coop.test' })
    const client = await server.as(admin)

    await prisma.config.update({
      where: { key: ConfigKey.COURIER_MATCHER_TYPE },
      data: { value: EnumCourierMatcherType.STATIC },
    })

    const res = await client.post('/api/admin/v1/config/instance-config', {
      courierMatcherType: EnumCourierMatcherType.FAIRNESS,
    })
    expect(res.status).toBe(201)
    expect(res.body.result.courierMatcherType).toBe(EnumCourierMatcherType.FAIRNESS)

    const matcherRow = await prisma.config.findUniqueOrThrow({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    expect(matcherRow.value).toBe(EnumCourierMatcherType.FAIRNESS)

    const changes = await prisma.settingChange.findMany({ where: { key: ConfigKey.COURIER_MATCHER_TYPE } })
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      key: ConfigKey.COURIER_MATCHER_TYPE,
      oldValue: EnumCourierMatcherType.STATIC,
      newValue: EnumCourierMatcherType.FAIRNESS,
      changedByUserId: admin.id,
      reason: null,
    })
  })
})
