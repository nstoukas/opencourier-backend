import { EnumCourierCompensationReason, EnumDeliveryEventType } from '@prisma/types'
import { EnumJobEndLabel, WorkedJob } from 'src/domains/time-worked/worked-shifts'
import { EarningsDeliveryDetail, EarningsView } from 'src/services/time-worked/time-worked.service'
import { toEarningsDeliveryDto, toEarningsJobDto, toEarningsMonthDto, toEarningsViewAdminDto } from './earnings.dto'

// Row 299 (spec 0042 AC-8): an older app looks endLabel up in its own fixed table and would show "undefined" for
// BACK_TO_WAITING. Both mappers (toEarningsJobDto and toEarningsDeliveryDto) must send BACK_TO_WAITING as
// endLabel: 'ENDED' with backToWaiting: true, and every other label (and null) unchanged with backToWaiting: false.

const ALL_NON_BACK_TO_WAITING_LABELS: Array<EnumJobEndLabel | null> = [
  null,
  ...Object.values(EnumJobEndLabel).filter((label) => label !== EnumJobEndLabel.BACK_TO_WAITING),
]

function makeWorkedJob(overrides: Partial<WorkedJob> = {}): WorkedJob {
  return {
    deliveryId: 'del-1',
    pickupName: 'Souvlaki Bar',
    acceptedAt: new Date('2026-11-20T08:00:00Z'),
    endedAt: new Date('2026-11-20T08:15:00Z'),
    endEventType: EnumDeliveryEventType.RETURNED_TO_WAITING,
    droppedOff: false,
    deliveryMoneyCents: 0,
    paidWaitSeconds: 0,
    compensations: [],
    paidKm: 2.5,
    dropoffArea: 'Κέντρο',
    customerErasedAt: null,
    pickupWaitSeconds: null,
    cancelledAfterPickup: false,
    endLabel: EnumJobEndLabel.BACK_TO_WAITING,
    ...overrides,
  }
}

function makeDeliveryDetail(jobs: EarningsDeliveryDetail['jobs']): EarningsDeliveryDetail {
  return {
    whyYou: null,
    deliveryId: 'del-1',
    currencyCode: 'EUR',
    pickupName: 'Souvlaki Bar',
    dropoffArea: 'Κέντρο',
    customerErasedAt: null,
    paidKm: 2.5,
    jobs,
    breakdown: {
      baseFeeCents: null,
      distanceFeeCents: null,
      weatherPercent: null,
      weatherFeeCents: null,
      deliveryPayCents: 0,
      tipsCents: 0,
      compensations: [],
      totalCents: 0,
    },
    timeline: [],
  }
}

describe('earnings.dto mappers: endForApps and backToWaiting (row 299, spec 0042 AC-8)', () => {
  describe('toEarningsJobDto', () => {
    test('maps BACK_TO_WAITING to endLabel ENDED with backToWaiting true, and never serialises BACK_TO_WAITING', () => {
      const dto = toEarningsJobDto(makeWorkedJob({ endLabel: EnumJobEndLabel.BACK_TO_WAITING }))

      expect(dto.endLabel).toBe(EnumJobEndLabel.ENDED)
      expect(dto.backToWaiting).toBe(true)
      expect(JSON.stringify(dto)).not.toContain('BACK_TO_WAITING')
    })

    test.each(ALL_NON_BACK_TO_WAITING_LABELS)('keeps %p unchanged with backToWaiting false', (label) => {
      const dto = toEarningsJobDto(makeWorkedJob({ endLabel: label }))

      expect(dto.endLabel).toBe(label)
      expect(dto.backToWaiting).toBe(false)
      expect(JSON.stringify(dto)).not.toContain('BACK_TO_WAITING')
    })

    test('month and admin view mappers apply endForApps to both shift jobs and jobsInNoShift', () => {
      const shiftJob = makeWorkedJob({ deliveryId: 'del-shift', endLabel: EnumJobEndLabel.BACK_TO_WAITING })
      const noShiftJob = makeWorkedJob({
        deliveryId: 'del-noshift',
        endLabel: EnumJobEndLabel.BACK_TO_WAITING,
        endEventType: EnumDeliveryEventType.WAIT_UNDISPATCHED,
      })
      const view: EarningsView = {
        from: '2026-11-01',
        to: '2026-11-20',
        recordedFrom: new Date('2026-01-01T00:00:00Z'),
        keptFrom: '2021-11-21',
        currencyCode: 'EUR',
        days: [],
        weeks: [],
        shifts: [
          {
            startedAt: new Date('2026-11-20T07:00:00Z'),
            startedBeforeRange: false,
            endedAt: new Date('2026-11-20T11:00:00Z'),
            onBreakSince: null,
            workSeconds: 14400,
            jobSeconds: 900,
            paidWaitSeconds: 0,
            unpaidSeconds: 13500,
            breaks: [],
            moneyCents: 0,
            lateMoneyCents: 0,
            centsPerHour: 0,
            currencyCode: 'EUR',
            statusChanges: [],
            jobs: [shiftJob],
          },
        ],
        jobsInNoShift: [noShiftJob],
      }

      const monthDto = toEarningsMonthDto({ ...view, month: '2026-11', reachFrom: '2026-09-20' })
      const adminDto = toEarningsViewAdminDto(view)

      for (const answer of [monthDto, adminDto]) {
        expect(answer.shifts[0]!.jobs[0]!.endLabel).toBe(EnumJobEndLabel.ENDED)
        expect(answer.shifts[0]!.jobs[0]!.backToWaiting).toBe(true)
        expect(answer.jobsInNoShift[0]!.endLabel).toBe(EnumJobEndLabel.ENDED)
        expect(answer.jobsInNoShift[0]!.backToWaiting).toBe(true)
        expect(JSON.stringify(answer)).not.toContain('BACK_TO_WAITING')
      }
    })
  })

  describe('toEarningsDeliveryDto', () => {
    test('maps BACK_TO_WAITING to endLabel ENDED with backToWaiting true, and never serialises BACK_TO_WAITING', () => {
      const dto = toEarningsDeliveryDto(
        makeDeliveryDetail([
          {
            acceptedAt: new Date('2026-11-20T08:00:00Z'),
            endedAt: new Date('2026-11-20T08:15:00Z'),
            endLabel: EnumJobEndLabel.BACK_TO_WAITING,
            minutes: 15,
            pickupWaitSeconds: null,
          },
        ])
      )

      expect(dto.jobs).toHaveLength(1)
      expect(dto.jobs[0]!.endLabel).toBe(EnumJobEndLabel.ENDED)
      expect(dto.jobs[0]!.backToWaiting).toBe(true)
      expect(dto.jobs[0]!.minutes).toBe(15)
      expect(JSON.stringify(dto)).not.toContain('BACK_TO_WAITING')
    })

    test.each(ALL_NON_BACK_TO_WAITING_LABELS)('keeps %p unchanged with backToWaiting false', (label) => {
      const dto = toEarningsDeliveryDto(
        makeDeliveryDetail([
          {
            acceptedAt: new Date('2026-11-20T08:00:00Z'),
            endedAt: label === EnumJobEndLabel.IN_PROGRESS ? null : new Date('2026-11-20T08:15:00Z'),
            endLabel: label,
            minutes: label === EnumJobEndLabel.ENDED ? 0 : 15,
            pickupWaitSeconds: null,
          },
        ])
      )

      expect(dto.jobs).toHaveLength(1)
      expect(dto.jobs[0]!.endLabel).toBe(label)
      expect(dto.jobs[0]!.backToWaiting).toBe(false)
      expect(JSON.stringify(dto)).not.toContain('BACK_TO_WAITING')
    })

    test('handles multiple holds on one delivery (e.g. first put back to waiting, second delivered) cleanly', () => {
      const dto = toEarningsDeliveryDto(
        makeDeliveryDetail([
          {
            acceptedAt: new Date('2026-11-20T08:00:00Z'),
            endedAt: new Date('2026-11-20T08:10:00Z'),
            endLabel: EnumJobEndLabel.BACK_TO_WAITING,
            minutes: 10,
            pickupWaitSeconds: null,
          },
          {
            acceptedAt: new Date('2026-11-20T08:30:00Z'),
            endedAt: new Date('2026-11-20T08:55:00Z'),
            endLabel: null,
            minutes: 25,
            pickupWaitSeconds: 180,
          },
        ])
      )

      expect(dto.jobs).toEqual([
        {
          acceptedAt: new Date('2026-11-20T08:00:00Z'),
          endedAt: new Date('2026-11-20T08:10:00Z'),
          endLabel: EnumJobEndLabel.ENDED,
          backToWaiting: true,
          minutes: 10,
          pickupWaitSeconds: null,
        },
        {
          acceptedAt: new Date('2026-11-20T08:30:00Z'),
          endedAt: new Date('2026-11-20T08:55:00Z'),
          endLabel: null,
          backToWaiting: false,
          minutes: 25,
          pickupWaitSeconds: 180,
        },
      ])
      expect(JSON.stringify(dto)).not.toContain('BACK_TO_WAITING')
    })

    test('copies weatherPercent, weatherFeeCents, cancellation weatherCents and withoutWeather (spec 0112, AC-16, row 419)', () => {
      const detail = makeDeliveryDetail([])
      detail.breakdown = {
        baseFeeCents: 200,
        distanceFeeCents: 283,
        weatherPercent: 20,
        weatherFeeCents: 97,
        deliveryPayCents: 580,
        tipsCents: 0,
        compensations: [
          {
            reason: EnumCourierCompensationReason.CANCELLATION,
            amountCents: 580,
            settledAmountCents: null,
            waitMinutes: null,
            createdAt: new Date('2026-12-26T10:00:00Z'),
            addedLater: false,
            weatherCents: 97,
            withoutWeather: false,
          },
          {
            reason: EnumCourierCompensationReason.CANCELLATION,
            amountCents: 483,
            settledAmountCents: null,
            waitMinutes: null,
            createdAt: new Date('2026-12-26T10:05:00Z'),
            addedLater: false,
            weatherCents: 0,
            withoutWeather: true,
          },
          {
            reason: EnumCourierCompensationReason.WAITING,
            amountCents: 100,
            settledAmountCents: null,
            waitMinutes: 10,
            createdAt: new Date('2026-12-26T10:06:00Z'),
            addedLater: false,
            weatherCents: 0,
            withoutWeather: false,
          },
        ],
        totalCents: 1743,
      }

      const dto = toEarningsDeliveryDto(detail)

      expect(dto.breakdown.weatherPercent).toBe(20)
      expect(dto.breakdown.weatherFeeCents).toBe(97)
      expect(dto.breakdown.compensations[0]?.weatherCents).toBe(97)
      expect(dto.breakdown.compensations[0]?.withoutWeather).toBe(false)
      expect(dto.breakdown.compensations[1]?.weatherCents).toBe(0)
      expect(dto.breakdown.compensations[1]?.withoutWeather).toBe(true)
      expect(dto.breakdown.compensations[2]?.withoutWeather).toBe(false)
    })
  })
})
