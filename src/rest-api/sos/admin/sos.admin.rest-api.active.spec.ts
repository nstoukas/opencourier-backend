import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerModule } from '@nestjs/throttler'
import { EnumSosOutcome, EnumUserRole } from '@prisma/types'
import request from 'supertest'
import { ADMIN_API_V1_PREFIX, REQUEST_LIMIT } from 'src/constants'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { REQUEST_LIMIT_THROTTLERS } from 'src/services/request-limit/request-limit'
import { RequestLimitGuard } from 'src/services/request-limit/request-limit.guard'
import { RolesGuard } from 'src/guards/roles.guard'
import { SosService } from 'src/services/sos/sos.service'
import { SosAdminRestApiController } from './sos.admin.rest-api.controller'
import {
  SosIncidentAdminDto,
  SosIncidentDetailAdminDto,
  SosIncidentPageAdminDto,
} from './dtos/sos-incident.admin.dto'
import { SosCloseAdminInput } from './queries/sos-close.admin.input'
import { SosListAdminArgs } from './queries/sos-list.admin.args'

describe('SosAdminRestApiController & Inputs (Pin 6, AC-9, AC-10)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  describe('SosCloseAdminInput validation (Pin 6, AC-10)', () => {
    test('accepts valid outcome and optional note', async () => {
      const valid = await pipe.transform(
        { outcome: EnumSosOutcome.RIDER_SAFE, note: 'Rider contacted directly' },
        { type: 'body', metatype: SosCloseAdminInput }
      )
      expect(valid.outcome).toBe(EnumSosOutcome.RIDER_SAFE)
      expect(valid.note).toBe('Rider contacted directly')
    })

    test('accepts absent or null note', async () => {
      const absentNote = await pipe.transform(
        { outcome: EnumSosOutcome.HELP_ARRIVED },
        { type: 'body', metatype: SosCloseAdminInput }
      )
      expect(absentNote.note).toBeUndefined()

      const nullNote = await pipe.transform(
        { outcome: EnumSosOutcome.FALSE_ALARM, note: null },
        { type: 'body', metatype: SosCloseAdminInput }
      )
      expect(nullNote.note).toBeNull()
    })

    test('refuses invalid outcome not in EnumSosOutcome', async () => {
      await expect(
        pipe.transform(
          { outcome: 'INVALID_OUTCOME' },
          { type: 'body', metatype: SosCloseAdminInput }
        )
      ).rejects.toThrow(BadRequestException)
    })

    test('refuses note exceeding 500 characters', async () => {
      const longNote = 'x'.repeat(501)
      await expect(
        pipe.transform(
          { outcome: EnumSosOutcome.OTHER, note: longNote },
          { type: 'body', metatype: SosCloseAdminInput }
        )
      ).rejects.toThrow(BadRequestException)
    })
  })

  describe('SosListAdminArgs validation (Pin 6, AC-9)', () => {
    test('accepts status "current" and "closed"', async () => {
      const current = await pipe.transform(
        { status: 'current' },
        { type: 'query', metatype: SosListAdminArgs }
      )
      expect(current.status).toBe('current')

      const closed = await pipe.transform(
        { status: 'closed', page: 2, limit: 25 },
        { type: 'query', metatype: SosListAdminArgs }
      )
      expect(closed.status).toBe('closed')
      expect(closed.page).toBe(2)
      expect(closed.limit).toBe(25)
    })

    test('refuses status outside "current" and "closed"', async () => {
      await expect(
        pipe.transform({ status: 'all' }, { type: 'query', metatype: SosListAdminArgs })
      ).rejects.toThrow(BadRequestException)

      await expect(
        pipe.transform({ status: 'active' }, { type: 'query', metatype: SosListAdminArgs })
      ).rejects.toThrow(BadRequestException)
    })

    test('refuses page < 1 and limit outside 1..100', async () => {
      await expect(
        pipe.transform({ status: 'closed', page: 0 }, { type: 'query', metatype: SosListAdminArgs })
      ).rejects.toThrow(BadRequestException)

      await expect(
        pipe.transform({ status: 'closed', limit: 0 }, { type: 'query', metatype: SosListAdminArgs })
      ).rejects.toThrow(BadRequestException)

      await expect(
        pipe.transform({ status: 'closed', limit: 101 }, { type: 'query', metatype: SosListAdminArgs })
      ).rejects.toThrow(BadRequestException)
    })
  })

  describe('SosAdminRestApiController endpoints & DTO mapping (Pin 6, AC-9, AC-10)', () => {
    let controller: SosAdminRestApiController
    let mockSosService: jest.Mocked<SosService>
    const sampleAdmin = { id: 'admin-user-7' } as UserEntity

    const sampleIncidentWithPeople = {
      id: 'sos-1',
      courierId: 'courier-1',
      deliveryId: null,
      startedAt: new Date('2026-11-03T10:00:00.000Z'),
      createdAt: new Date('2026-11-03T10:00:02.000Z'),
      safeAt: null,
      falseAlarmAt: null,
      closedAt: null,
      closedBy: null,
      outcome: null,
      note: null,
      pointsDeletedAt: null,
      courier: {
        id: 'courier-1',
        firstName: 'Nikos',
        lastName: 'Dimas',
      },
    } as any

    beforeEach(() => {
      mockSosService = {
        listCurrent: jest.fn().mockResolvedValue([sampleIncidentWithPeople]),
        listClosed: jest.fn().mockResolvedValue({
          data: [{ ...sampleIncidentWithPeople, closedAt: new Date(), outcome: EnumSosOutcome.RIDER_SAFE }],
          total: 25,
        }),
        findForAdmin: jest.fn().mockResolvedValue({
          incident: sampleIncidentWithPeople,
          points: [
            {
              id: 'pt-1',
              incidentId: 'sos-1',
              latitude: 39.36,
              longitude: 22.95,
              accuracyMetres: 10,
              recordedAt: new Date('2026-11-03T10:00:05.000Z'),
            },
          ],
        }),
        close: jest.fn().mockResolvedValue({
          ...sampleIncidentWithPeople,
          closedAt: new Date(),
          closedBy: { id: sampleAdmin.id, email: 'admin@coop.gr', username: 'admin' },
          outcome: EnumSosOutcome.RIDER_SAFE,
          note: 'Handled',
        }),
      } as unknown as jest.Mocked<SosService>

      controller = new SosAdminRestApiController(mockSosService)
    })

    test('list(status: "current") returns all current incidents unpaginated as array', async () => {
      const result = await controller.list({ status: 'current' })

      expect(mockSosService.listCurrent).toHaveBeenCalled()
      expect(Array.isArray(result)).toBe(true)
      const list = result as SosIncidentAdminDto[]
      expect(list).toHaveLength(1)
      expect(list[0]!.id).toBe('sos-1')
      expect(list[0]!.state).toBe('ACTIVE')
      expect(list[0]!.courier).toEqual({ id: 'courier-1', firstName: 'Nikos', lastName: 'Dimas' })
    })

    test('list(status: "closed") returns paged SosIncidentPageAdminDto with ceiling totalPages', async () => {
      // 25 total with limit 10 -> ceil(25/10) = 3 pages
      const result = (await controller.list({
        status: 'closed',
        page: 1,
        limit: 10,
      })) as SosIncidentPageAdminDto

      expect(mockSosService.listClosed).toHaveBeenCalledWith(1, 10)
      expect(result.data).toHaveLength(1)
      expect(result.pagination).toEqual({
        page: 1,
        limit: 10,
        totalItems: 25,
        totalPages: 3,
      })
    })

    test('list(status: "closed") uses default page 1 and limit 20 when omitted', async () => {
      await controller.list({ status: 'closed' })
      expect(mockSosService.listClosed).toHaveBeenCalledWith(1, 20)
    })

    test('findOne returns SosIncidentDetailAdminDto including trail points', async () => {
      const detail = await controller.findOne('sos-1')

      expect(mockSosService.findForAdmin).toHaveBeenCalledWith('sos-1')
      expect(detail).toBeInstanceOf(SosIncidentDetailAdminDto)
      expect(detail.id).toBe('sos-1')
      expect(detail.points).toHaveLength(1)
      expect(detail.points[0]!.latitude).toBe(39.36)
      expect(detail.points[0]!.longitude).toBe(22.95)
    })

    test('close calls sosService.close with admin id and returns SosIncidentAdminDto', async () => {
      const closeInput: SosCloseAdminInput = {
        outcome: EnumSosOutcome.RIDER_SAFE,
        note: 'All good',
      }
      const result = await controller.close('sos-1', closeInput, sampleAdmin)

      expect(mockSosService.close).toHaveBeenCalledWith(
        'sos-1',
        sampleAdmin.id,
        closeInput,
        expect.any(Date)
      )
      expect(result).toBeInstanceOf(SosIncidentAdminDto)
      expect(result.outcome).toBe(EnumSosOutcome.RIDER_SAFE)
      expect(result.note).toBe('Handled')
    })

    test('SosIncidentAdminDto NEVER carries a count of a rider’s incidents (binding value 5)', () => {
      const dto = new SosIncidentAdminDto(sampleIncidentWithPeople)

      expect(dto.courier).toEqual({ id: 'courier-1', firstName: 'Nikos', lastName: 'Dimas' })
      expect((dto as any).incidentCount).toBeUndefined()
      expect((dto as any).courierIncidentCount).toBeUndefined()
      expect((dto.courier as any).incidentCount).toBeUndefined()
      expect((dto.courier as any).sosCount).toBeUndefined()
    })
  })
})

// Row 360: every admin page polls the SOS list and the SOS page reads one record again and again, so neither may ever be
// refused for asking too often: a refused read would hide an SOS. Runs the app's own limits and guard over HTTP.
describe('SOS admin routes and the request limit (row 360)', () => {
  let app: INestApplication
  // Who the next request comes from; null for a signed out caller.
  let caller: UserEntity | null

  const userWith = (role: EnumUserRole) =>
    new UserEntity({ id: `user-${role}`, role: [role] } as ConstructorParameters<typeof UserEntity>[0])

  const SOS_URL = `/${ADMIN_API_V1_PREFIX}/sos`.replace('//', '/')

  const incident = {
    id: 'sos-1',
    courierId: 'courier-1',
    deliveryId: null,
    startedAt: new Date('2026-11-03T10:00:00.000Z'),
    createdAt: new Date('2026-11-03T10:00:02.000Z'),
    courier: { id: 'courier-1', firstName: 'Nikos', lastName: 'Dimas' },
  }

  beforeEach(async () => {
    caller = userWith(EnumUserRole.ADMIN)
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(REQUEST_LIMIT_THROTTLERS)],
      controllers: [SosAdminRestApiController],
      providers: [
        // The app's own guards, in its order.
        { provide: APP_GUARD, useClass: RequestLimitGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        {
          provide: SosService,
          useValue: {
            listCurrent: async () => [incident],
            listClosed: async () => ({ data: [incident], total: 1 }),
            findForAdmin: async () => ({ incident, points: [] }),
            close: async () => incident,
          },
        },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // Stands in for AuthMiddleware: by default one signed in admin, whose open tabs all count together.
    app.use((req: { currentUser?: UserEntity }, _res: unknown, next: () => void) => {
      if (caller) req.currentUser = caller
      next()
    })
    await app.init()
  })

  afterEach(async () => {
    await app.close()
  })

  // The status of every answer to more requests than the limit allows in a minute, one after the other.
  async function statusesPastTheLimit(ask: () => request.Test): Promise<number[]> {
    const statuses: number[] = []
    for (let i = 0; i < REQUEST_LIMIT.limit + 5; i++) statuses.push((await ask()).status)
    return statuses
  }

  test('the limit these tests go past is 30 a minute', () => {
    expect(REQUEST_LIMIT.limit).toBe(30)
  })

  test.each([
    ['the current list', `${SOS_URL}?status=current`],
    ['the closed list', `${SOS_URL}?status=closed`],
    ['one record', `${SOS_URL}/sos-1`],
  ])('reading %s is never refused', async (_what, url) => {
    const statuses = await statusesPastTheLimit(() => request(app.getHttpServer()).get(url))
    expect(new Set(statuses)).toEqual(new Set([200]))
  })

  test('closing one is still limited: the 31st in a minute answers 429', async () => {
    const statuses = await statusesPastTheLimit(() =>
      request(app.getHttpServer()).post(`${SOS_URL}/sos-1/close`).send({ outcome: EnumSosOutcome.RIDER_SAFE })
    )
    expect(statuses.slice(0, 30)).toEqual(Array(30).fill(200))
    expect(statuses.slice(30)).toEqual(Array(5).fill(429))
  })
  // Leaving a read out of the limit must not leave it open.
  describe.each([
    ['the current list', `${SOS_URL}?status=current`],
    ['the closed list', `${SOS_URL}?status=closed`],
    ['one record', `${SOS_URL}/sos-1`],
  ])('reading %s', (_what, url) => {
    test.each([
      ['a signed out caller', null],
      ['a rider', EnumUserRole.COURIER],
      ['a restaurant', EnumUserRole.PARTNER],
    ])('refuses %s, and shows nothing of the SOS', async (_who, role) => {
      caller = role && userWith(role)
      const answer = await request(app.getHttpServer()).get(url)
      expect(answer.status).toBe(403)
      expect(answer.text).not.toContain('Nikos')
    })
  })
})
