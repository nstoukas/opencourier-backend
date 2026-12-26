import { Logger } from '@nestjs/common'
import {
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDistanceUnit,
} from '@prisma/types'
import { TimeWorkedRepository } from 'src/persistence/repositories/time-worked.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { TimeWorkedService } from './time-worked.service'
import { StatementService } from 'src/services/statement/statement.service'
import { EarningsCourierRestApiController } from 'src/rest-api/time-worked/courier/earnings.courier.rest-api.controller'
import { TimeWorkedAdminRestApiController } from 'src/rest-api/time-worked/admin/time-worked.admin.rest-api.controller'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'

// Spec 0072 (AC-4, AC-5, AC-7, row 236 run 9 ruling): drop off area across Earnings, job details,
// admin time worked, and statements (CSV & PDF), wired through the real TimeWorkedRepository,
// TimeWorkedService, and StatementService so "never the street" is proved end to end.
describe('Drop off area across Earnings, Admin time worked and Statements (Spec 0072 AC-4, AC-5, AC-7)', () => {
  const COURIER_ID = 'courier-236'
  const ADMIN_ID = 'admin-236'
  const NOW = new Date('2026-11-21T10:00:00Z')
  const at = (iso: string) => new Date(iso)

  // Two October 2026 jobs:
  // - d-named: dropoffLocation has stored neighbourhood 'Νεάπολη' (plus street/city)
  // - d-unnamed: full Location row with street 'Κουμουνδούρου 20', houseNumber '20', city 'Δήμος Βόλου',
  //   formattedAddress, addressLine1, and area: null (never the street!)
  function createMockPrisma() {
    const statusChanges = [
      {
        id: 'sc-1',
        courierId: COURIER_ID,
        createdAt: at('2026-10-05T07:00:00Z'),
        fromStatus: EnumCourierStatus.OFFLINE,
        toStatus: EnumCourierStatus.ONLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: null,
      },
      {
        id: 'sc-2',
        courierId: COURIER_ID,
        createdAt: at('2026-10-05T11:00:00Z'),
        fromStatus: EnumCourierStatus.ONLINE,
        toStatus: EnumCourierStatus.OFFLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: null,
      },
    ]

    const acceptedEvents = [
      {
        id: 'ev-1-acc',
        deliveryId: 'd-named',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: COURIER_ID,
        occurredAt: at('2026-10-05T07:30:00Z'),
        createdAt: at('2026-10-05T07:30:00Z'),
      },
      {
        id: 'ev-2-acc',
        deliveryId: 'd-unnamed',
        type: EnumDeliveryEventType.ACCEPTED,
        oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        courierId: COURIER_ID,
        occurredAt: at('2026-10-05T08:30:00Z'),
        createdAt: at('2026-10-05T08:30:00Z'),
      },
    ]

    const allEvents = [
      ...acceptedEvents,
      {
        id: 'ev-1-drop',
        deliveryId: 'd-named',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        courierId: null,
        occurredAt: at('2026-10-05T08:00:00Z'),
        createdAt: at('2026-10-05T08:00:00Z'),
      },
      {
        id: 'ev-2-drop',
        deliveryId: 'd-unnamed',
        type: EnumDeliveryEventType.DROPPED_OFF,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        courierId: null,
        occurredAt: at('2026-10-05T09:00:00Z'),
        createdAt: at('2026-10-05T09:00:00Z'),
      },
    ]

    const fullDeliveries = [
      {
        id: 'd-named',
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId: COURIER_ID,
        totalCompensation: 400,
        tips: 50,
        pickupBusinessName: 'Souvlaki Bar',
        delivery: {
          baseFee: 250,
          distanceFee: 150,
          weatherPercent: 0,
          weatherFee: 0,
          distance: 2.0,
          distanceUnit: EnumDistanceUnit.KILOMETERS,
        },
        deliveryEvent: [],
        dropoffLocation: {
          area: 'Νεάπολη',
          street: 'Ιάσονος 10',
          houseNumber: '10',
          city: 'Δήμος Βόλου',
          formattedAddress: 'Ιάσονος 10, Δήμος Βόλου',
          addressLine1: 'Ιάσονος 10',
        },
      },
      {
        id: 'd-unnamed',
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId: COURIER_ID,
        totalCompensation: 350,
        tips: 0,
        pickupBusinessName: 'Volos Bakery',
        delivery: {
          baseFee: 200,
          distanceFee: 150,
          weatherPercent: 0,
          weatherFee: 0,
          distance: 1.5,
          distanceUnit: EnumDistanceUnit.KILOMETERS,
        },
        deliveryEvent: [],
        dropoffLocation: {
          area: null,
          street: 'Κουμουνδούρου 20',
          houseNumber: '20',
          city: 'Δήμος Βόλου',
          formattedAddress: 'Κουμουνδούρου 20, Δήμος Βόλου',
          addressLine1: 'Κουμουνδούρου 20',
        },
      },
    ]

    const tx = {
      statementDownload: { create: jest.fn().mockResolvedValue({ id: 'dl-1' }) },
    }

    return {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((fn: any) => fn(tx)),
      courierStatusChange: {
        aggregate: jest.fn().mockResolvedValue({ _min: { createdAt: at('2026-01-01T00:00:00Z') } }),
        findMany: jest.fn().mockResolvedValue(statusChanges),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      deliveryEvent: {
        findMany: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where?.deliveryId && typeof where.deliveryId === 'string') {
            return allEvents.filter((e) => e.deliveryId === where.deliveryId && (!where.type || e.type === where.type))
          }
          if (where?.type === EnumDeliveryEventType.ACCEPTED) return acceptedEvents
          return allEvents
        }),
        findFirst: jest.fn().mockResolvedValue({ createdAt: at('2026-10-05T07:30:00Z') }),
      },
      delivery: {
        findMany: jest.fn().mockResolvedValue(fullDeliveries),
        findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
          return fullDeliveries.find((d) => d.id === where.id) ?? null
        }),
      },
      courierCompensation: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      courier: {
        findUnique: jest.fn().mockResolvedValue({
          id: COURIER_ID,
          createdAt: at('2026-08-01T00:00:00Z'),
          firstName: 'Νίκος',
          lastName: 'Διανομέας',
          user: { language: 'el' },
        }),
      },
    }
  }

  function createStack(townNameResult: () => Promise<string>) {
    const prisma = createMockPrisma()
    const repo = new TimeWorkedRepository(prisma as unknown as PrismaService)
    const config = {
      instanceConfig: {
        getShiftBreakMinutes: jest.fn().mockResolvedValue(30),
        getRecordsRetentionYears: jest.fn().mockResolvedValue(5),
        getRecordsErasedBefore: jest.fn().mockResolvedValue(null),
        getCurrency: jest.fn().mockResolvedValue('EUR'),
        getTownName: jest.fn().mockImplementation(townNameResult),
        getDetails: jest.fn().mockResolvedValue({ name: 'Volos Riders' }),
      },
    }
    const timeWorkedService = new TimeWorkedService(repo, config as any)
    const accounts = { record: jest.fn().mockResolvedValue(undefined) }
    const statementService = new StatementService(
      timeWorkedService,
      config as any,
      accounts as any,
      prisma as unknown as PrismaService
    )
    return { prisma, repo, config, timeWorkedService, statementService }
  }

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('Earnings job lines and job details (AC-4, AC-5, AC-7)', () => {
    test('never the street: unnamed location shows town setting, named location shows neighbourhood, in rider language', async () => {
      const { timeWorkedService } = createStack(async () => 'Βόλος')

      // Greek rider
      const elView = await timeWorkedService.earnings(
        COURIER_ID,
        { from: '2026-10-01', to: '2026-10-31', reachFrom: null },
        { withAdminLabels: false, language: 'el' },
        NOW
      )
      const elJobs = elView.shifts.flatMap((s) => s.jobs)
      expect(elJobs.find((j) => j.deliveryId === 'd-named')?.dropoffArea).toBe('Νεάπολη')
      const elUnnamed = elJobs.find((j) => j.deliveryId === 'd-unnamed')?.dropoffArea
      expect(elUnnamed).toBe('Βόλος')
      expect(elUnnamed).not.toContain('Κουμουνδούρου')
      expect(elUnnamed).not.toContain('Δήμος Βόλου')

      // English rider
      const enView = await timeWorkedService.earnings(
        COURIER_ID,
        { from: '2026-10-01', to: '2026-10-31', reachFrom: null },
        { withAdminLabels: false, language: 'en' },
        NOW
      )
      const enJobs = enView.shifts.flatMap((s) => s.jobs)
      expect(enJobs.find((j) => j.deliveryId === 'd-named')?.dropoffArea).toBe('Neapoli')
      expect(enJobs.find((j) => j.deliveryId === 'd-unnamed')?.dropoffArea).toBe('Volos')

      // Job detail (deliveryDetail) uses the same area rule
      const detailEl = await timeWorkedService.deliveryDetail(COURIER_ID, 'd-unnamed', 'el', NOW)
      expect(detailEl.dropoffArea).toBe('Βόλος')
      const detailEn = await timeWorkedService.deliveryDetail(COURIER_ID, 'd-unnamed', 'en', NOW)
      expect(detailEn.dropoffArea).toBe('Volos')
      const namedDetailEn = await timeWorkedService.deliveryDetail(COURIER_ID, 'd-named', 'en', NOW)
      expect(namedDetailEn.dropoffArea).toBe('Neapoli')
    })

    test('empty town setting leaves unnamed job dropoffArea as null (nullable field, AC-4)', async () => {
      const { timeWorkedService } = createStack(async () => '')

      const view = await timeWorkedService.earnings(
        COURIER_ID,
        { from: '2026-10-01', to: '2026-10-31', reachFrom: null },
        { withAdminLabels: false, language: 'el' },
        NOW
      )
      const jobs = view.shifts.flatMap((s) => s.jobs)
      expect(jobs.find((j) => j.deliveryId === 'd-unnamed')?.dropoffArea).toBeNull()
      expect(jobs.find((j) => j.deliveryId === 'd-named')?.dropoffArea).toBe('Νεάπολη')
    })

    test('row 236 run 9 ruling: when getTownName throws, Earnings and job detail still answer (no 500) with no town and log one warning', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const { timeWorkedService } = createStack(async () => {
        throw new Error('Config DB down')
      })

      const view = await timeWorkedService.earnings(
        COURIER_ID,
        { from: '2026-10-01', to: '2026-10-31', reachFrom: null },
        { withAdminLabels: false, language: 'el' },
        NOW
      )
      const jobs = view.shifts.flatMap((s) => s.jobs)
      expect(jobs.find((j) => j.deliveryId === 'd-unnamed')?.dropoffArea).toBeNull()
      expect(jobs.find((j) => j.deliveryId === 'd-named')?.dropoffArea).toBe('Νεάπολη')
      expect(warnSpy).toHaveBeenCalledTimes(1)

      warnSpy.mockClear()
      const detail = await timeWorkedService.deliveryDetail(COURIER_ID, 'd-unnamed', 'el', NOW)
      expect(detail.dropoffArea).toBeNull()
      // deliveryDetail reads areaShownTo once in forRider and once in detail itself.
      expect(warnSpy).toHaveBeenCalled()
    })

    test('EarningsCourierRestApiController and TimeWorkedAdminRestApiController pass the signed-in reader language (AC-5)', async () => {
      jest.useFakeTimers()
      jest.setSystemTime(NOW)
      const { timeWorkedService, statementService } = createStack(async () => 'Βόλος')

      const riderController = new EarningsCourierRestApiController(timeWorkedService, statementService)
      const rider = { id: COURIER_ID } as CourierEntity
      const enRiderUser = { id: 'u-en', language: 'en' } as unknown as UserEntity
      const monthDto = await riderController.month({ month: '2026-10' }, rider, enRiderUser)
      expect(monthDto.shifts.flatMap((s) => s.jobs).find((j) => j.deliveryId === 'd-named')?.dropoffArea).toBe(
        'Neapoli'
      )
      expect(monthDto.shifts.flatMap((s) => s.jobs).find((j) => j.deliveryId === 'd-unnamed')?.dropoffArea).toBe(
        'Volos'
      )

      const detailSpy = jest.spyOn(timeWorkedService, 'deliveryDetail')
      const detailDto = await riderController.delivery('d-named', rider, enRiderUser)
      expect(detailSpy).toHaveBeenCalledWith(COURIER_ID, 'd-named', 'en')
      expect(detailDto.dropoffArea).toBe('Neapoli')

      // Admin time worked card uses the signed-in admin's language
      const adminController = new TimeWorkedAdminRestApiController(timeWorkedService, {
        findById: jest.fn().mockResolvedValue({ id: COURIER_ID }),
      } as any)
      const enAdmin = { id: ADMIN_ID, language: 'en' } as unknown as UserEntity
      const elAdmin = { id: ADMIN_ID, language: 'el' } as unknown as UserEntity

      const adminViewEn = await adminController.forRider(
        COURIER_ID,
        { from: '2026-10-01', to: '2026-10-31' },
        enAdmin
      )
      expect(adminViewEn.shifts.flatMap((s) => s.jobs).find((j) => j.deliveryId === 'd-named')?.dropoffArea).toBe(
        'Neapoli'
      )
      expect(adminViewEn.shifts.flatMap((s) => s.jobs).find((j) => j.deliveryId === 'd-unnamed')?.dropoffArea).toBe(
        'Volos'
      )

      const adminViewEl = await adminController.forRider(
        COURIER_ID,
        { from: '2026-10-01', to: '2026-10-31' },
        elAdmin
      )
      expect(adminViewEl.shifts.flatMap((s) => s.jobs).find((j) => j.deliveryId === 'd-named')?.dropoffArea).toBe(
        'Νεάπολη'
      )
      expect(adminViewEl.shifts.flatMap((s) => s.jobs).find((j) => j.deliveryId === 'd-unnamed')?.dropoffArea).toBe(
        'Βόλος'
      )
    })
  })

  describe('Statements CSV and PDF (AC-4, AC-5, AC-7, row 236 run 9 ruling)', () => {
    test('never the street and AC-5 language: admin download with lang=en shows Latin (Neapoli, Volos) whatever the rider language, never street or city', async () => {
      // Notice the mock rider's User.language is 'el', yet the admin asks for lang='en'.
      const { statementService } = createStack(async () => 'Βόλος')

      const enCsvFile = await statementService.fileForAdmin(COURIER_ID, '2026-10', 'csv', 'en', ADMIN_ID, NOW)
      const enCsv = enCsvFile.body.toString('utf8')
      expect(enCsv).toContain('Neapoli')
      expect(enCsv).toContain('Volos')
      expect(enCsv).not.toContain('Κουμουνδούρου')
      expect(enCsv).not.toContain('Δήμος Βόλου')
      expect(enCsv).not.toContain('Νεάπολη')

      // Greek statement shows Greek neighbourhood and Greek town, never street or municipality city.
      const elCsvFile = await statementService.file(COURIER_ID, '2026-10', 'csv', 'el', NOW)
      const elCsv = elCsvFile.body.toString('utf8')
      expect(elCsv).toContain('Νεάπολη')
      expect(elCsv).toContain('Βόλος')
      expect(elCsv).not.toContain('Κουμουνδούρου')
      expect(elCsv).not.toContain('Δήμος Βόλου')

      // PDF builds cleanly from the same model (areas checked on model and PDF header verified).
      const enModel = await statementService.model(COURIER_ID, '2026-10', 'en', NOW)
      expect(enModel.jobs.map((r) => r.dropoffArea).sort()).toEqual(['Neapoli', 'Volos'])
      const pdfFile = await statementService.fileForAdmin(COURIER_ID, '2026-10', 'pdf', 'en', ADMIN_ID, NOW)
      expect(pdfFile.body.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    })

    test('row 236 run 9 ruling: when getTownName throws, statements still succeed (no 500) with no town and log one warning', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const { statementService } = createStack(async () => {
        throw new Error('Config DB down')
      })

      const csvFile = await statementService.file(COURIER_ID, '2026-10', 'csv', 'el', NOW)
      const csv = csvFile.body.toString('utf8')
      expect(csv).toContain('Νεάπολη')
      expect(csv).not.toContain('Βόλος')
      expect(csv).not.toContain('Κουμουνδούρου')
      expect(csv).not.toContain('Δήμος Βόλου')
      expect(warnSpy).toHaveBeenCalledTimes(1)
    })
  })

  describe('CourierRepository.findLanguage (AC-5)', () => {
    test('returns stored user language through languageOf, defaulting to el when missing or unknown', async () => {
      const findUnique = jest.fn()
      const courierRepo = new CourierRepository({ courier: { findUnique } } as unknown as PrismaService)

      findUnique.mockResolvedValueOnce({ user: { language: 'en' } })
      await expect(courierRepo.findLanguage('c-en')).resolves.toBe('en')
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: 'c-en' },
        select: { user: { select: { language: true } } },
      })

      findUnique.mockResolvedValueOnce({ user: { language: 'el' } })
      await expect(courierRepo.findLanguage('c-el')).resolves.toBe('el')

      findUnique.mockResolvedValueOnce(null)
      await expect(courierRepo.findLanguage('c-missing')).resolves.toBe('el')

      findUnique.mockResolvedValueOnce({ user: { language: 'fr' } })
      await expect(courierRepo.findLanguage('c-unknown')).resolves.toBe('el')
    })
  })
})
