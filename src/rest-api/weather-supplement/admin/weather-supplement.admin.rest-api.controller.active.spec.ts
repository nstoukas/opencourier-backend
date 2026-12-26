import { INestApplication, ValidationPipe } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumHarshWeather, EnumUserRole } from '@prisma/types'
import request from 'supertest'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { RolesGuard } from 'src/guards/roles.guard'
import { WeatherSupplementService } from 'src/services/weather-supplement/weather-supplement.service'
import { WeatherSupplementAdminRestApiController } from './weather-supplement.admin.rest-api.controller'

// Spec 0112 (AC-2, AC-4, AC-7): HTTP role enforcement (ADMIN vs DISPATCHER) and input validation through Nest's
// global ValidationPipe (end left out on PUT is 400, null removes it).

describe('WeatherSupplementAdminRestApiController HTTP (spec 0112, AC-4, AC-7)', () => {
  let app: INestApplication
  let mockService: jest.Mocked<WeatherSupplementService>
  let activeRole: EnumUserRole[] = [EnumUserRole.ADMIN]

  const samplePeriod = {
    id: 'ws-1',
    weather: EnumHarshWeather.RAIN,
    percent: 20,
    startsAt: new Date('2026-12-26T10:00:00.000Z'),
    endsAt: null,
    endedAt: null,
    startedBy: 'Eleni (eleni@coop.gr)',
    endedBy: null,
    endChanges: [],
  }

  beforeAll(async () => {
    mockService = {
      current: jest.fn().mockResolvedValue({ percentSetting: 20, current: samplePeriod }),
      periods: jest.fn().mockResolvedValue([samplePeriod]),
      switchOn: jest.fn().mockResolvedValue(samplePeriod),
      changeEnd: jest.fn().mockResolvedValue(samplePeriod),
      switchOff: jest.fn().mockResolvedValue({ ...samplePeriod, endedAt: new Date('2026-12-26T11:00:00.000Z') }),
    } as unknown as jest.Mocked<WeatherSupplementService>

    const moduleRef = await Test.createTestingModule({
      controllers: [WeatherSupplementAdminRestApiController],
      providers: [
        { provide: WeatherSupplementService, useValue: mockService },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile()

    app = moduleRef.createNestApplication()
    // Attach the simulated signed-in user before RolesGuard runs, matching AuthMiddleware (must be a UserEntity).
    app.use((req: any, _res: any, next: () => void) => {
      req.currentUser = new UserEntity({ id: 'actor-1', role: activeRole } as any)
      next()
    })
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      })
    )
    await app.init()
  })

  afterAll(async () => {
    await app.close()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    activeRole = [EnumUserRole.ADMIN]
  })

  describe('role access (AC-7)', () => {
    test('DISPATCHER can read current and periods (200)', async () => {
      activeRole = [EnumUserRole.DISPATCHER]

      await request(app.getHttpServer()).get('/api/admin/v1/weather-supplement').expect(200)
      await request(app.getHttpServer()).get('/api/admin/v1/weather-supplement/periods').expect(200)
      expect(mockService.current).toHaveBeenCalledTimes(1)
      expect(mockService.periods).toHaveBeenCalledTimes(1)
    })

    test('DISPATCHER is refused with 403 on all three write routes and nothing is called', async () => {
      activeRole = [EnumUserRole.DISPATCHER]

      await request(app.getHttpServer())
        .post('/api/admin/v1/weather-supplement')
        .send({ weather: EnumHarshWeather.RAIN })
        .expect(403)
      await request(app.getHttpServer())
        .put('/api/admin/v1/weather-supplement/ws-1/end-time')
        .send({ endsOn: null })
        .expect(403)
      await request(app.getHttpServer()).post('/api/admin/v1/weather-supplement/ws-1/end').expect(403)

      expect(mockService.switchOn).not.toHaveBeenCalled()
      expect(mockService.changeEnd).not.toHaveBeenCalled()
      expect(mockService.switchOff).not.toHaveBeenCalled()
    })

    test.each([EnumUserRole.COURIER, EnumUserRole.PARTNER])(
      '%s is refused with 403 on read and write routes',
      async (role) => {
        activeRole = [role]

        await request(app.getHttpServer()).get('/api/admin/v1/weather-supplement').expect(403)
        await request(app.getHttpServer()).get('/api/admin/v1/weather-supplement/periods').expect(403)
        await request(app.getHttpServer())
          .post('/api/admin/v1/weather-supplement')
          .send({ weather: EnumHarshWeather.RAIN })
          .expect(403)
      }
    )
  })

  describe('input validation (AC-2, AC-4)', () => {
    test('PUT /:id/end-time with endsOn left out ({}) is refused with 400 so a typo cannot clear the end', async () => {
      await request(app.getHttpServer()).put('/api/admin/v1/weather-supplement/ws-1/end-time').send({}).expect(400)
      expect(mockService.changeEnd).not.toHaveBeenCalled()
    })

    test('PUT /:id/end-time with { endsOn: null } succeeds (200) and passes null to remove the end time', async () => {
      await request(app.getHttpServer())
        .put('/api/admin/v1/weather-supplement/ws-1/end-time')
        .send({ endsOn: null })
        .expect(200)
      expect(mockService.changeEnd).toHaveBeenCalledWith('ws-1', null, 'actor-1')
    })

    test('PUT /:id/end-time with valid Athens date/time passes it to changeEnd', async () => {
      await request(app.getHttpServer())
        .put('/api/admin/v1/weather-supplement/ws-1/end-time')
        .send({ endsOn: { date: '2026-12-26', time: '18:00' } })
        .expect(200)
      expect(mockService.changeEnd).toHaveBeenCalledWith('ws-1', { date: '2026-12-26', time: '18:00' }, 'actor-1')
    })

    test('POST / refuses invalid weather enum (400) and accepts valid weather with or without endsOn (201)', async () => {
      await request(app.getHttpServer()).post('/api/admin/v1/weather-supplement').send({ weather: 'TYPHOON' }).expect(400)
      expect(mockService.switchOn).not.toHaveBeenCalled()

      await request(app.getHttpServer())
        .post('/api/admin/v1/weather-supplement')
        .send({ weather: EnumHarshWeather.RAIN })
        .expect(201)
      expect(mockService.switchOn).toHaveBeenCalledWith({ weather: EnumHarshWeather.RAIN }, 'actor-1')
    })

    test('POST /:id/end answers 200 and delegates to switchOff', async () => {
      await request(app.getHttpServer()).post('/api/admin/v1/weather-supplement/ws-1/end').expect(200)
      expect(mockService.switchOff).toHaveBeenCalledWith('ws-1', 'actor-1')
    })
  })
})
