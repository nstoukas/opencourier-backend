import {
  EnumCourierCompensationReason,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
} from '@prisma/types'
import { toEarningsDeliveryDto, toEarningsJobDto } from 'src/rest-api/time-worked/earnings.dto'
import { toShiftDto } from 'src/rest-api/time-worked/time-worked.dto'
import { TimeWorkedService } from 'src/services/time-worked/time-worked.service'
import {
  CompensationRow,
  JobDeliveryRow,
  JobEventRow,
  StatusChangeRow,
  buildWorkedShifts,
  countedCents,
} from './worked-shifts'

// Spec 0068 (AC-4, AC-5): countedCents in every sum (day money, shift/job money, late money,
// no-shift and no-job money, job detail totalCents), and DTOs sending amountCents = counted (0 once settled)
// alongside settledAmountCents = paid amount (or null when unsettled).
describe('Spec 0068 AC-4: countedCents, worked-shifts totals, job detail and DTOs', () => {
  const courierId = 'courier-0068-earnings'
  const timezone = 'Europe/Athens'
  const currencyCode = 'EUR'
  const at = (iso: string) => new Date(iso)
  const settledAt = at('2026-11-20T10:30:00Z')

  describe('countedCents', () => {
    test('returns amount when unsettled (settledAt null) and 0 when settled', () => {
      expect(countedCents({ amount: 500, settledAt: null })).toBe(500)
      expect(countedCents({ amount: 500, settledAt })).toBe(0)
      expect(countedCents({ amount: 0, settledAt: null })).toBe(0)
    })
  })

  describe('buildWorkedShifts money sums with settled payouts', () => {
    const shiftChanges: StatusChangeRow[] = [
      {
        id: 'sc-1',
        createdAt: at('2026-11-20T08:00:00Z'), // 10:00 Athens
        fromStatus: EnumCourierStatus.OFFLINE,
        toStatus: EnumCourierStatus.ONLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: null,
      },
      {
        id: 'sc-2',
        createdAt: at('2026-11-20T12:00:00Z'), // 14:00 Athens
        fromStatus: EnumCourierStatus.ONLINE,
        toStatus: EnumCourierStatus.OFFLINE,
        cause: EnumCourierStatusChangeCause.RIDER,
        adminUserId: null,
      },
    ]

    test('stop takes job from rider, rider gets it back and delivers: day money, shift money and job detail count the delivery ONCE', () => {
      const events: JobEventRow[] = [
        // First hold: accepted then returned by dispatch stop
        {
          id: 'e-1',
          deliveryId: 'del-stop-delivered',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: at('2026-11-20T08:30:00Z'),
          createdAt: at('2026-11-20T08:30:00Z'),
        },
        {
          id: 'e-2',
          deliveryId: 'del-stop-delivered',
          type: EnumDeliveryEventType.RETURNED_TO_WAITING,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          courierId,
          occurredAt: at('2026-11-20T08:40:00Z'),
          createdAt: at('2026-11-20T08:40:00Z'),
        },
        // Second hold: rider takes it back and delivers it
        {
          id: 'e-3',
          deliveryId: 'del-stop-delivered',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: at('2026-11-20T09:30:00Z'),
          createdAt: at('2026-11-20T09:30:00Z'),
        },
        {
          id: 'e-4',
          deliveryId: 'del-stop-delivered',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId,
          occurredAt: at('2026-11-20T10:00:00Z'),
          createdAt: at('2026-11-20T10:00:00Z'),
        },
      ]
      const deliveries: JobDeliveryRow[] = [
        {
          id: 'del-stop-delivered',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 550,
          tips: 100,
          pickupName: 'Souvlaki Bar',
          paidKm: 2.5,
          dropoffArea: 'Volos',
        },
      ]
      const compensations: CompensationRow[] = [
        {
          id: 'comp-stop-settled',
          deliveryId: 'del-stop-delivered',
          amount: 550,
          currencyCode,
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          waitMinutes: null,
          settledAt: at('2026-11-20T10:00:00Z'),
          createdAt: at('2026-11-20T08:40:00Z'),
        },
      ]

      const res = buildWorkedShifts({
        courierId,
        windowStart: at('2026-11-19T22:00:00Z'),
        windowEnd: at('2026-11-20T15:00:00Z'),
        rangeStart: at('2026-11-19T22:00:00Z'),
        rangeEnd: at('2026-11-20T22:00:00Z'),
        now: at('2026-11-20T15:00:00Z'),
        timezone,
        shiftBreakMinutes: 30,
        currencyCode,
        recordedFrom: at('2026-01-01T00:00:00Z'),
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges: shiftChanges,
        deliveriesWithAnyJob: new Set(['del-stop-delivered']),
        events,
        deliveries,
        compensations,
      })

      // Total money = delivery pay (550) + tips (100) = 650 — NEVER 1200!
      expect(res.shifts).toHaveLength(1)
      expect(res.shifts[0]!.moneyCents).toBe(650)
      expect(res.days[0]!.moneyCents).toBe(650)

      // The first job carries the settled DISPATCH_STOP line with amountCents 0 and settledAmountCents 550
      const compLine = res.shifts[0]!.jobs.flatMap((j) => j.compensations).find((c) => c.id === 'comp-stop-settled')
      expect(compLine).toMatchObject({
        id: 'comp-stop-settled',
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        amountCents: 0,
        settledAmountCents: 550,
      })

      // Old client summing deliveryMoneyCents + sum(c.amountCents) across jobs gets the exact counted total (650)
      const clientSum = res.shifts[0]!.jobs.reduce(
        (sum, job) => sum + job.deliveryMoneyCents + job.compensations.reduce((s, c) => s + c.amountCents, 0),
        0
      )
      expect(clientSum).toBe(650)

      // DTO mappers carry amountCents: 0 and settledAmountCents: 550
      const shiftDto = toShiftDto(res.shifts[0]!, false)
      const shiftCompDto = shiftDto.jobs.flatMap((j) => j.compensations).find((c) => c.id === 'comp-stop-settled')
      expect(shiftCompDto).toMatchObject({
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        amountCents: 0,
        settledAmountCents: 550,
      })

      const earningsJobDto = toEarningsJobDto(res.shifts[0]!.jobs[0]!)
      expect(earningsJobDto.compensations[0]).toMatchObject({
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        amountCents: 0,
        settledAmountCents: 550,
      })
    })

    test('two settled stops on one delivered order + one unsettled stop on another order: settled ones count 0, unsettled counts in full', () => {
      const events: JobEventRow[] = [
        {
          id: 'e-d1-a',
          deliveryId: 'del-two-stops',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: at('2026-11-20T09:00:00Z'),
          createdAt: at('2026-11-20T09:00:00Z'),
        },
        {
          id: 'e-d1-d',
          deliveryId: 'del-two-stops',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId,
          occurredAt: at('2026-11-20T09:20:00Z'),
          createdAt: at('2026-11-20T09:20:00Z'),
        },
        {
          id: 'e-d2-a',
          deliveryId: 'del-unsettled-stop',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: at('2026-11-20T10:00:00Z'),
          createdAt: at('2026-11-20T10:00:00Z'),
        },
        {
          id: 'e-d2-r',
          deliveryId: 'del-unsettled-stop',
          type: EnumDeliveryEventType.RETURNED_TO_WAITING,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          courierId,
          occurredAt: at('2026-11-20T10:10:00Z'),
          createdAt: at('2026-11-20T10:10:00Z'),
        },
      ]
      const deliveries: JobDeliveryRow[] = [
        {
          id: 'del-two-stops',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 0,
          pickupName: 'Place A',
          paidKm: 2,
          dropoffArea: 'A',
        },
        {
          id: 'del-unsettled-stop',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: null,
          totalCompensation: 400,
          tips: 0,
          pickupName: 'Place B',
          paidKm: 2,
          dropoffArea: 'B',
        },
      ]
      const compensations: CompensationRow[] = [
        {
          id: 'comp-s1',
          deliveryId: 'del-two-stops',
          amount: 500,
          currencyCode,
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          waitMinutes: null,
          settledAt,
          createdAt: at('2026-11-20T08:15:00Z'),
        },
        {
          id: 'comp-s2',
          deliveryId: 'del-two-stops',
          amount: 500,
          currencyCode,
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          waitMinutes: null,
          settledAt,
          createdAt: at('2026-11-20T08:45:00Z'),
        },
        {
          id: 'comp-unsettled',
          deliveryId: 'del-unsettled-stop',
          amount: 400,
          currencyCode,
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          waitMinutes: null,
          settledAt: null,
          createdAt: at('2026-11-20T10:10:00Z'),
        },
      ]

      const res = buildWorkedShifts({
        courierId,
        windowStart: at('2026-11-19T22:00:00Z'),
        windowEnd: at('2026-11-20T15:00:00Z'),
        rangeStart: at('2026-11-19T22:00:00Z'),
        rangeEnd: at('2026-11-20T22:00:00Z'),
        now: at('2026-11-20T15:00:00Z'),
        timezone,
        shiftBreakMinutes: 30,
        currencyCode,
        recordedFrom: at('2026-01-01T00:00:00Z'),
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges: shiftChanges,
        deliveriesWithAnyJob: new Set(['del-two-stops', 'del-unsettled-stop']),
        events,
        deliveries,
        compensations,
      })

      // 500 (delivered) + 0 + 0 (two settled stops) + 400 (unsettled stop) = 900
      expect(res.shifts[0]!.moneyCents).toBe(900)
      expect(res.days[0]!.moneyCents).toBe(900)

      const unsettledJob = res.shifts[0]!.jobs.find((j) => j.deliveryId === 'del-unsettled-stop')!
      expect(unsettledJob.compensations[0]).toMatchObject({
        amountCents: 400,
        settledAmountCents: null,
      })
    })

    test('settled payouts in a job in no shift and in no-job money (unlinked) both count 0', () => {
      // Zero-length job while Offline -> lands in jobsInNoShift; plus a compensation on a delivery with no job in range
      const events: JobEventRow[] = [
        {
          id: 'e-ns-1',
          deliveryId: 'del-no-shift',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: at('2026-11-20T06:00:00Z'),
          createdAt: at('2026-11-20T06:00:00Z'),
        },
        {
          id: 'e-ns-2',
          deliveryId: 'del-no-shift',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId,
          occurredAt: at('2026-11-20T06:00:00Z'),
          createdAt: at('2026-11-20T06:00:05Z'),
        },
      ]
      const deliveries: JobDeliveryRow[] = [
        {
          id: 'del-no-shift',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 300,
          tips: 0,
          pickupName: 'Early Deli',
          paidKm: 1.5,
          dropoffArea: 'Centre',
        },
      ]
      const compensations: CompensationRow[] = [
        {
          id: 'comp-no-shift-settled',
          deliveryId: 'del-no-shift',
          amount: 300,
          currencyCode,
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          waitMinutes: null,
          settledAt: at('2026-11-20T06:00:05Z'),
          createdAt: at('2026-11-20T06:00:00Z'),
        },
        {
          id: 'comp-no-job-settled',
          deliveryId: 'del-never-accepted-here',
          amount: 450,
          currencyCode,
          reason: EnumCourierCompensationReason.REASSIGNMENT,
          waitMinutes: null,
          settledAt: at('2026-11-20T07:00:00Z'),
          createdAt: at('2026-11-20T06:30:00Z'),
        },
      ]

      const res = buildWorkedShifts({
        courierId,
        windowStart: at('2026-11-19T22:00:00Z'),
        windowEnd: at('2026-11-20T15:00:00Z'),
        rangeStart: at('2026-11-19T22:00:00Z'),
        rangeEnd: at('2026-11-20T22:00:00Z'),
        now: at('2026-11-20T15:00:00Z'),
        timezone,
        shiftBreakMinutes: 30,
        currencyCode,
        recordedFrom: at('2026-01-01T00:00:00Z'),
        statusAtWindowStart: EnumCourierStatus.OFFLINE,
        statusChanges: [],
        deliveriesWithAnyJob: new Set(['del-no-shift']),
        events,
        deliveries,
        compensations,
      })

      // Only the delivered pay (300) counts; both settled compensations count 0!
      expect(res.days[0]!.moneyCents).toBe(300)
      expect(res.days[0]!.unlinkedMoneyCents).toBe(300)
      expect(res.days[0]!.noJobMoneyCents).toBe(0)
      expect(res.jobsInNoShift[0]!.compensations[0]).toMatchObject({
        amountCents: 0,
        settledAmountCents: 300,
      })
    })
  })

  describe('TimeWorkedService.deliveryDetail & toEarningsDeliveryDto', () => {
    test('job detail breakdown counts settled payout as 0 in totalCents and exposes settledAmountCents in DTO', async () => {
      const now = at('2026-11-20T15:00:00Z')
      const repo = {
        findRecordedFrom: jest.fn().mockResolvedValue(at('2026-01-01T00:00:00Z')),
        findAcceptTimes: jest.fn().mockResolvedValue([at('2026-11-20T09:00:00Z')]),
        findRecords: jest.fn().mockResolvedValue({
          statusChanges: [
            {
              id: 'sc-1',
              courierId,
              createdAt: at('2026-11-20T08:00:00Z'),
              fromStatus: EnumCourierStatus.OFFLINE,
              toStatus: EnumCourierStatus.ONLINE,
              cause: EnumCourierStatusChangeCause.RIDER,
              adminUserId: null,
            },
            {
              id: 'sc-2',
              courierId,
              createdAt: at('2026-11-20T12:00:00Z'),
              fromStatus: EnumCourierStatus.ONLINE,
              toStatus: EnumCourierStatus.OFFLINE,
              cause: EnumCourierStatusChangeCause.RIDER,
              adminUserId: null,
            },
          ],
          statusBefore: new Map(),
          acceptedDeliveries: new Map([[courierId, new Set(['del-detail-1'])]]),
          events: [
            {
              id: 'e-1',
              deliveryId: 'del-detail-1',
              type: EnumDeliveryEventType.ACCEPTED,
              oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
              courierId,
              occurredAt: at('2026-11-20T09:00:00Z'),
              createdAt: at('2026-11-20T09:00:00Z'),
            },
            {
              id: 'e-2',
              deliveryId: 'del-detail-1',
              type: EnumDeliveryEventType.DROPPED_OFF,
              oldStatus: EnumDeliveryStatus.ON_THE_WAY,
              courierId,
              occurredAt: at('2026-11-20T09:30:00Z'),
              createdAt: at('2026-11-20T09:30:00Z'),
            },
          ],
          deliveries: [
            {
              id: 'del-detail-1',
              status: EnumDeliveryStatus.DROPPED_OFF,
              courierId,
              totalCompensation: 500,
              tips: 100,
              pickupName: 'Gyro House',
              paidKm: 2.0,
              dropoffArea: 'Volos',
            },
          ],
          compensations: [
            {
              id: 'comp-stop-detail',
              courierId,
              deliveryId: 'del-detail-1',
              amount: 500,
              currencyCode,
              reason: EnumCourierCompensationReason.DISPATCH_STOP,
              waitMinutes: null,
              settledAt: at('2026-11-20T09:30:00Z'),
              createdAt: at('2026-11-20T08:45:00Z'),
            },
          ],
          everAccepted: new Set([`${courierId}:del-detail-1`]),
        }),
        findDeliveryPay: jest.fn().mockResolvedValue({
          id: 'del-detail-1',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId,
          totalCompensation: 500,
          tips: 100,
          baseFee: 300,
          distanceFee: 200,
          weatherPercent: 0,
          weatherFee: 0,
          cancellationWeatherCents: 0,
          cancellationPaidRecords: [],
          pickupName: 'Gyro House',
          paidKm: 2.0,
          dropoffArea: 'Volos',
        }),
        findTimelineEvents: jest.fn().mockResolvedValue([]),
      }
      const config = {
        instanceConfig: {
          getShiftBreakMinutes: jest.fn().mockResolvedValue(30),
          getRecordsRetentionYears: jest.fn().mockResolvedValue(5),
          getRecordsErasedBefore: jest.fn().mockResolvedValue(null),
          getCurrency: jest.fn().mockResolvedValue(currencyCode),
        },
      }
      const service = new TimeWorkedService(repo as any, config as any)

      const detail = await service.deliveryDetail(courierId, 'del-detail-1', 'el', now)
      // Total = 500 delivery pay + 100 tips + 0 settled stop payout = 600
      expect(detail.breakdown.totalCents).toBe(600)
      expect(detail.breakdown.compensations).toEqual([
        expect.objectContaining({
          reason: EnumCourierCompensationReason.DISPATCH_STOP,
          amountCents: 0,
          settledAmountCents: 500,
        }),
      ])

      const dto = toEarningsDeliveryDto(detail)
      expect(dto.breakdown.totalCents).toBe(600)
      expect(dto.breakdown.compensations[0]).toMatchObject({
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        amountCents: 0,
        settledAmountCents: 500,
      })
    })
  })
})
