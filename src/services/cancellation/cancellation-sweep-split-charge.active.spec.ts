import { Logger } from '@nestjs/common'
import { EnumDeliveryEventType, EnumDeliveryStatus, EnumEventActor } from '@prisma/types'
import { OWED_MONEY_KINDS, OwedMoneyItem, OwedMoneyKind } from 'src/services/owed-money/owed-money'
import { withActingAdmin } from 'src/services/acting-admin/acting-admin'
import { CancellationSweepService } from './cancellation-sweep.service'

// Scope row 422: unit tests for the split charge take-back retry step in both the minute job (sweep)
// and the hourly job (checkOwedPay). Real database behavior is pinned in split-charge-take-back-retry.db.spec.ts.
describe('CancellationSweepService - split charge take-back retry (row 422)', () => {
  const NOW = new Date('2026-12-26T12:00:00.000Z')
  const MINUTE_MS = 60 * 1000
  const DAY_MS = 24 * 60 * MINUTE_MS

  let errorSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance

  function buildSweep(overrides?: {
    findEndedSplitLegsStillCharged?: jest.Mock
    retrySplitChargeTakeBack?: jest.Mock
    findAdminBehindNewest?: jest.Mock
    owedItems?: Partial<Record<OwedMoneyKind, OwedMoneyItem[]>>
    findUnfinishedOfKind?: jest.Mock
  }) {
    const deliveryRepository = {
      findCancellationsToSettle: jest.fn().mockResolvedValue([]),
      findWaitPayToSettle: jest.fn().mockResolvedValue([]),
      findReturnTripsToSettle: jest.fn().mockResolvedValue([]),
    }
    const deliveryEventService = {
      settleCancellation: jest.fn().mockResolvedValue(undefined),
      settleWaitPay: jest.fn().mockResolvedValue(undefined),
      settleSplitWait: jest.fn().mockResolvedValue(undefined),
      settleReturnTrip: jest.fn().mockResolvedValue(undefined),
      settleOwedSplitWaits: jest.fn().mockResolvedValue(0),
      completeTakenAccepts: jest.fn().mockResolvedValue(0),
      findDropOffsToSettle: jest.fn().mockResolvedValue([]),
      settlePayoutsAtDropOffGuarded: jest.fn().mockResolvedValue(undefined),
      findEndedSplitLegsStillCharged: overrides?.findEndedSplitLegsStillCharged ?? jest.fn().mockResolvedValue([]),
      retrySplitChargeTakeBack: overrides?.retrySplitChargeTakeBack ?? jest.fn().mockResolvedValue(false),
    }
    const removalRequestRepository = {
      findApprovedUnsettled: jest.fn().mockResolvedValue([]),
      findById: jest.fn().mockResolvedValue(null),
    }
    const removalRequestService = {
      sweepApprovedUnsettled: jest.fn().mockResolvedValue(undefined),
    }
    const splitRequestService = {
      startUnstartedLegs: jest.fn().mockResolvedValue(0),
    }
    const deliveryEventRepository = {
      findAdminBehindNewest: overrides?.findAdminBehindNewest ?? jest.fn().mockResolvedValue(null),
    }
    const owedMoneyService = {
      findUnfinishedOfKind:
        overrides?.findUnfinishedOfKind ??
        jest.fn(async (kind: OwedMoneyKind) => overrides?.owedItems?.[kind] ?? []),
    }

    const service = new CancellationSweepService(
      deliveryRepository as any,
      deliveryEventService as any,
      { addRepeatableJob: jest.fn().mockResolvedValue(undefined) } as any,
      { registerTaskHandler: jest.fn() } as any,
      removalRequestRepository as any,
      removalRequestService as any,
      splitRequestService as any,
      deliveryEventRepository as any,
      owedMoneyService as any
    )

    return {
      service,
      deliveryRepository,
      deliveryEventService,
      removalRequestRepository,
      splitRequestService,
      deliveryEventRepository,
      owedMoneyService,
    }
  }

  beforeEach(() => {
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('minute job: sweep(now)', () => {
    it('reads ended split legs from 1 day ago up to 1 minute ago and retries each in the ending admin context', async () => {
      const seenAdmins: Array<{ deliveryId: string; status: EnumDeliveryStatus; adminUserId: string | null }> = []
      const retrySplitChargeTakeBack = jest.fn(async (deliveryId: string, status: EnumDeliveryStatus) => {
        seenAdmins.push({
          deliveryId,
          status,
          adminUserId: withActingAdmin({ actor: EnumEventActor.SYSTEM }).adminUserId ?? null,
        })
        return true
      })
      const findAdminBehindNewest = jest.fn(async (deliveryId: string, type: EnumDeliveryEventType) => {
        if (deliveryId === 'leg-canceled' && type === EnumDeliveryEventType.CANCELED) return 'admin-1'
        if (deliveryId === 'leg-failed' && type === EnumDeliveryEventType.FAILED) return 'admin-2'
        return null
      })

      const { service, deliveryEventService, deliveryEventRepository } = buildSweep({
        findEndedSplitLegsStillCharged: jest.fn().mockResolvedValue([
          { deliveryId: 'leg-canceled', status: EnumDeliveryStatus.CANCELED },
          { deliveryId: 'leg-failed', status: EnumDeliveryStatus.FAILED },
        ]),
        retrySplitChargeTakeBack,
        findAdminBehindNewest,
      })

      await service.sweep(NOW)

      expect(deliveryEventService.findEndedSplitLegsStillCharged).toHaveBeenCalledTimes(1)
      expect(deliveryEventService.findEndedSplitLegsStillCharged).toHaveBeenCalledWith(
        new Date(NOW.getTime() - DAY_MS),
        new Date(NOW.getTime() - MINUTE_MS)
      )
      expect(deliveryEventRepository.findAdminBehindNewest).toHaveBeenNthCalledWith(
        1,
        'leg-canceled',
        EnumDeliveryEventType.CANCELED
      )
      expect(deliveryEventRepository.findAdminBehindNewest).toHaveBeenNthCalledWith(
        2,
        'leg-failed',
        EnumDeliveryEventType.FAILED
      )
      expect(seenAdmins).toEqual([
        { deliveryId: 'leg-canceled', status: EnumDeliveryStatus.CANCELED, adminUserId: 'admin-1' },
        { deliveryId: 'leg-failed', status: EnumDeliveryStatus.FAILED, adminUserId: 'admin-2' },
      ])
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Took back 2 split charge(s) left on ended legs with no rider to pay')
      )
      expect(errorSpy).not.toHaveBeenCalled()
    })

    it('when the list cannot be read: logs an error, does not throw, and all other steps of sweep still run', async () => {
      const {
        service,
        deliveryRepository,
        deliveryEventService,
        removalRequestRepository,
        splitRequestService,
      } = buildSweep({
        findEndedSplitLegsStillCharged: jest.fn().mockRejectedValue(new Error('Postgres read timeout')),
      })

      await expect(service.sweep(NOW)).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('The split charge sweep could not read: Error: Postgres read timeout')
      )
      expect(deliveryEventService.retrySplitChargeTakeBack).not.toHaveBeenCalled()
      // Every other step in sweep(now) still ran.
      expect(deliveryRepository.findCancellationsToSettle).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.findWaitPayToSettle).toHaveBeenCalledTimes(1)
      expect(deliveryEventService.settleOwedSplitWaits).toHaveBeenCalledTimes(1)
      expect(removalRequestRepository.findApprovedUnsettled).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.findReturnTripsToSettle).toHaveBeenCalledTimes(1)
      expect(splitRequestService.startUnstartedLegs).toHaveBeenCalledWith(NOW)
      expect(deliveryEventService.completeTakenAccepts).toHaveBeenCalledTimes(1)
      expect(deliveryEventService.findDropOffsToSettle).toHaveBeenCalledTimes(1)
    })
  })

  describe('hourly job: checkOwedPay(now)', () => {
    it('reads ended split legs from 30 days ago up to 1 day ago and retries each in the ending admin context', async () => {
      const seenAdmins: Array<{ deliveryId: string; status: EnumDeliveryStatus; adminUserId: string | null }> = []
      const retrySplitChargeTakeBack = jest.fn(async (deliveryId: string, status: EnumDeliveryStatus) => {
        seenAdmins.push({
          deliveryId,
          status,
          adminUserId: withActingAdmin({ actor: EnumEventActor.SYSTEM }).adminUserId ?? null,
        })
        return true
      })
      const findAdminBehindNewest = jest.fn().mockResolvedValue('admin-hourly')

      const { service, deliveryEventService } = buildSweep({
        findEndedSplitLegsStillCharged: jest
          .fn()
          .mockResolvedValue([{ deliveryId: 'leg-old', status: EnumDeliveryStatus.FAILED }]),
        retrySplitChargeTakeBack,
        findAdminBehindNewest,
      })

      await service.checkOwedPay(NOW)

      expect(deliveryEventService.findEndedSplitLegsStillCharged).toHaveBeenCalledTimes(1)
      expect(deliveryEventService.findEndedSplitLegsStillCharged).toHaveBeenCalledWith(
        new Date(NOW.getTime() - 30 * DAY_MS),
        new Date(NOW.getTime() - DAY_MS)
      )
      expect(seenAdmins).toEqual([
        { deliveryId: 'leg-old', status: EnumDeliveryStatus.FAILED, adminUserId: 'admin-hourly' },
      ])
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Took back 1 split charge(s) left on ended legs with no rider to pay')
      )
      expect(errorSpy).not.toHaveBeenCalled()
    })

    it('when the list cannot be read: logs an error, does not throw, and all six owed-pay steps still run', async () => {
      const owedCancellation: OwedMoneyItem = {
        kind: 'CANCELLATION',
        deliveryId: 'del-owed-1',
        earnedAt: new Date(NOW.getTime() - 3 * DAY_MS),
        riderOwed: true,
        courierId: 'courier-1',
        requestId: null,
        adminUserId: null,
      }
      const { service, deliveryEventService, owedMoneyService } = buildSweep({
        findEndedSplitLegsStillCharged: jest.fn().mockRejectedValue(new Error('Split charge list unavailable')),
        owedItems: { CANCELLATION: [owedCancellation] },
      })

      await expect(service.checkOwedPay(NOW)).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('The split charge sweep could not read: Error: Split charge list unavailable')
      )
      expect(deliveryEventService.retrySplitChargeTakeBack).not.toHaveBeenCalled()
      // Every owed-pay kind was still queried and settled, and the summary log still ran.
      expect(owedMoneyService.findUnfinishedOfKind).toHaveBeenCalledTimes(OWED_MONEY_KINDS.length)
      expect(deliveryEventService.settleCancellation).toHaveBeenCalledWith('del-owed-1')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('OWED_PAY_CHECK'))
    })

    it('still retries split charges even when an owed-money kind fails to read', async () => {
      const { service, deliveryEventService } = buildSweep({
        findUnfinishedOfKind: jest.fn().mockRejectedValue(new Error('Owed read failed')),
        findEndedSplitLegsStillCharged: jest
          .fn()
          .mockResolvedValue([{ deliveryId: 'leg-still-checked', status: EnumDeliveryStatus.CANCELED }]),
        retrySplitChargeTakeBack: jest.fn().mockResolvedValue(true),
      })

      await expect(service.checkOwedPay(NOW)).resolves.toBeUndefined()

      expect(deliveryEventService.findEndedSplitLegsStillCharged).toHaveBeenCalledTimes(1)
      expect(deliveryEventService.retrySplitChargeTakeBack).toHaveBeenCalledWith(
        'leg-still-checked',
        EnumDeliveryStatus.CANCELED
      )
    })
  })
})
