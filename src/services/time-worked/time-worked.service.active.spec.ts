import {
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
} from '@prisma/types'
import { TimeWorkedService } from './time-worked.service'
import { TimeWorkedRecords } from 'src/persistence/repositories/time-worked.repository'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types/stateMachine'
import {
  CompensationRow,
  JobDeliveryRow,
  JobEventRow,
  StatusChangeRow,
} from 'src/domains/time-worked/worked-shifts'

describe('TimeWorkedService.current (spec 0040, AC-10)', () => {
  const courierId = 'courier-current-test-1'
  const shiftBreakMinutes = 30
  const currencyCode = 'EUR'

  const mockConfigDomainService = {
    instanceConfig: {
      getShiftBreakMinutes: jest.fn().mockResolvedValue(shiftBreakMinutes),
      getRecordsRetentionYears: jest.fn().mockResolvedValue(5),
      getRecordsErasedBefore: jest.fn().mockResolvedValue(null),
      getCurrency: jest.fn().mockResolvedValue(currencyCode),
    },
  }

  const createEmptyRecords = (overrides: Partial<TimeWorkedRecords> = {}): TimeWorkedRecords => ({
    statusChanges: [],
    statusBefore: new Map(),
    acceptedDeliveries: new Map(),
    events: [],
    deliveries: [],
    compensations: [],
    everAccepted: new Set(),
    ...overrides,
  })

  it('an open shift returns shift with endedAt null and asOf equals the now passed in', async () => {
    const now = new Date('2026-11-20T14:00:00+02:00')

    const mockTimeWorkedRepository = {
      findRecordedFrom: jest.fn().mockResolvedValue(new Date('2026-01-01T00:00:00+02:00')),
      findRecords: jest.fn().mockResolvedValue(
        createEmptyRecords({
          statusChanges: [
            {
              id: 'sc-1',
              courierId,
              createdAt: new Date('2026-11-20T12:00:00+02:00'),
              fromStatus: EnumCourierStatus.OFFLINE,
              toStatus: EnumCourierStatus.ONLINE,
              cause: EnumCourierStatusChangeCause.RIDER,
              adminUserId: null,
            },
          ],
        })
      ),
    }

    const service = new TimeWorkedService(mockTimeWorkedRepository as any, mockConfigDomainService as any)

    const result = await service.current(courierId, now)

    expect(result.asOf).toEqual(now)
    expect(result.shiftBreakMinutes).toBe(shiftBreakMinutes)
    expect(result.shift).not.toBeNull()
    expect(result.shift!.endedAt).toBeNull()
    expect(result.shift!.onBreakSince).toBeNull()
  })

  it('a shift on a break shorter than shiftBreakMinutes returns shift with onBreakSince set and endedAt null', async () => {
    const now = new Date('2026-11-20T14:00:00+02:00')
    const breakStart = new Date('2026-11-20T13:45:00+02:00') // 15 min break, shorter than 30 min limit

    const mockTimeWorkedRepository = {
      findRecordedFrom: jest.fn().mockResolvedValue(new Date('2026-01-01T00:00:00+02:00')),
      findRecords: jest.fn().mockResolvedValue(
        createEmptyRecords({
          statusChanges: [
            {
              id: 'sc-1',
              courierId,
              createdAt: new Date('2026-11-20T12:00:00+02:00'),
              fromStatus: EnumCourierStatus.OFFLINE,
              toStatus: EnumCourierStatus.ONLINE,
              cause: EnumCourierStatusChangeCause.RIDER,
              adminUserId: null,
            },
            {
              id: 'sc-2',
              courierId,
              createdAt: breakStart,
              fromStatus: EnumCourierStatus.ONLINE,
              toStatus: EnumCourierStatus.OFFLINE,
              cause: EnumCourierStatusChangeCause.RIDER,
              adminUserId: null,
            },
          ],
        })
      ),
    }

    const service = new TimeWorkedService(mockTimeWorkedRepository as any, mockConfigDomainService as any)

    const result = await service.current(courierId, now)

    expect(result.asOf).toEqual(now)
    expect(result.shiftBreakMinutes).toBe(shiftBreakMinutes)
    expect(result.shift).not.toBeNull()
    expect(result.shift!.endedAt).toBeNull()
    expect(result.shift!.onBreakSince).toEqual(breakStart)
  })

  it('a break that reached the limit returns shift null', async () => {
    const now = new Date('2026-11-20T14:00:00+02:00')
    const breakStart = new Date('2026-11-20T13:20:00+02:00') // 40 min break >= 30 min limit

    const mockTimeWorkedRepository = {
      findRecordedFrom: jest.fn().mockResolvedValue(new Date('2026-01-01T00:00:00+02:00')),
      findRecords: jest.fn().mockResolvedValue(
        createEmptyRecords({
          statusChanges: [
            {
              id: 'sc-1',
              courierId,
              createdAt: new Date('2026-11-20T12:00:00+02:00'),
              fromStatus: EnumCourierStatus.OFFLINE,
              toStatus: EnumCourierStatus.ONLINE,
              cause: EnumCourierStatusChangeCause.RIDER,
              adminUserId: null,
            },
            {
              id: 'sc-2',
              courierId,
              createdAt: breakStart,
              fromStatus: EnumCourierStatus.ONLINE,
              toStatus: EnumCourierStatus.OFFLINE,
              cause: EnumCourierStatusChangeCause.RIDER,
              adminUserId: null,
            },
          ],
        })
      ),
    }

    const service = new TimeWorkedService(mockTimeWorkedRepository as any, mockConfigDomainService as any)

    const result = await service.current(courierId, now)

    expect(result.asOf).toEqual(now)
    expect(result.shiftBreakMinutes).toBe(shiftBreakMinutes)
    expect(result.shift).toBeNull()
  })
})

describe('TimeWorkedService - row 226: hours chip and Earnings agree on an open shift', () => {
  const courierId = 'courier-row-226'
  const currencyCode = 'EUR'
  const recordedFrom = new Date('2026-01-01T00:00:00+02:00')
  const ongoingStatuses = new Set<EnumDeliveryStatus>(DELIVERY_ONGOING_STATUSES)

  // Plain store of every record the rider has; the windowed repository mock filters from this store
  // using the exact windowStart/windowEnd/rangeStart/rangeEnd arguments each call passes in.
  interface StoredRecords {
    statusChanges: Array<StatusChangeRow & { courierId: string }>
    events: JobEventRow[]
    deliveries: JobDeliveryRow[]
    compensations?: Array<CompensationRow & { courierId: string }>
  }

  // Matches TimeWorkedRepository.findRecords's window filtering so a narrower read really misses
  // earlier status changes and earlier completed deliveries (only seeing statusBefore at windowStart).
  function createWindowedRepository(store: StoredRecords) {
    const compensationsAll = store.compensations ?? []
    const deliveryById = new Map(store.deliveries.map((d) => [d.id, d]))

    const findRecords = jest.fn(
      async (args: {
        courierId?: string
        windowStart: Date
        windowEnd: Date
        rangeStart: Date
        rangeEnd: Date
        withAdminLabels: boolean
        withJobDetails?: boolean
      }): Promise<TimeWorkedRecords> => {
        const { courierId: filterCourierId, windowStart, windowEnd, rangeStart, rangeEnd } = args
        const wStart = windowStart.getTime()
        const wEnd = windowEnd.getTime()
        const rStart = rangeStart.getTime()
        const rEnd = rangeEnd.getTime()

        const matchingChanges = store.statusChanges.filter(
          (c) => !filterCourierId || c.courierId === filterCourierId
        )

        const statusChanges = matchingChanges
          .filter((c) => c.createdAt.getTime() >= wStart && c.createdAt.getTime() <= wEnd)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))

        // Newest status change strictly before windowStart gives each rider's status at the window edge.
        const statusBefore = new Map<string, EnumCourierStatus>()
        const changesBefore = matchingChanges
          .filter((c) => c.createdAt.getTime() < wStart)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
        for (const change of changesBefore) {
          if (!statusBefore.has(change.courierId)) {
            statusBefore.set(change.courierId, change.toStatus)
          }
        }

        // Accepts inside [windowStart, windowEnd], plus any delivery still ongoing.
        const acceptedDeliveries = new Map<string, Set<string>>()
        const deliveryIds = new Set<string>()
        for (const ev of store.events) {
          if (ev.type !== EnumDeliveryEventType.ACCEPTED || !ev.courierId) continue
          if (filterCourierId && ev.courierId !== filterCourierId) continue
          const delivery = deliveryById.get(ev.deliveryId)
          const inWindow = ev.occurredAt.getTime() >= wStart && ev.occurredAt.getTime() <= wEnd
          const isOngoing = delivery ? ongoingStatuses.has(delivery.status) : false
          if (!inWindow && !isOngoing) continue

          const set = acceptedDeliveries.get(ev.courierId) ?? new Set<string>()
          set.add(ev.deliveryId)
          acceptedDeliveries.set(ev.courierId, set)
          deliveryIds.add(ev.deliveryId)
        }

        const events = store.events.filter((ev) => deliveryIds.has(ev.deliveryId))
        const deliveries = store.deliveries.filter((d) => deliveryIds.has(d.id))
        const compensations = compensationsAll.filter(
          (c) =>
            (!filterCourierId || c.courierId === filterCourierId) &&
            (deliveryIds.has(c.deliveryId) ||
              (c.createdAt.getTime() >= rStart && c.createdAt.getTime() < rEnd))
        )

        const compDeliveryIds = new Set(compensations.map((c) => c.deliveryId))
        const everAccepted = new Set<string>()
        for (const ev of store.events) {
          if (ev.type !== EnumDeliveryEventType.ACCEPTED || !ev.courierId) continue
          if (filterCourierId && ev.courierId !== filterCourierId) continue
          if (compDeliveryIds.has(ev.deliveryId)) {
            everAccepted.add(`${ev.courierId}:${ev.deliveryId}`)
          }
        }

        return {
          statusChanges,
          statusBefore,
          acceptedDeliveries,
          events,
          deliveries,
          compensations,
          everAccepted,
        }
      }
    )

    return {
      findRecordedFrom: jest.fn().mockResolvedValue(recordedFrom),
      findRecords,
    }
  }

  function makeService(store: StoredRecords, shiftBreakMinutes = 30) {
    const repo = createWindowedRepository(store)
    const config = {
      instanceConfig: {
        getShiftBreakMinutes: jest.fn().mockResolvedValue(shiftBreakMinutes),
        getRecordsRetentionYears: jest.fn().mockResolvedValue(5),
        getRecordsErasedBefore: jest.fn().mockResolvedValue(null),
        getCurrency: jest.fn().mockResolvedValue(currencyCode),
      },
    }
    const service = new TimeWorkedService(repo as any, config as any)
    return { service, repo }
  }

  function statusChange(
    id: string,
    at: string,
    fromStatus: EnumCourierStatus,
    toStatus: EnumCourierStatus
  ): StatusChangeRow & { courierId: string } {
    return {
      id,
      courierId,
      createdAt: new Date(at),
      fromStatus,
      toStatus,
      cause: EnumCourierStatusChangeCause.RIDER,
      adminUserId: null,
    }
  }

  // Helper for a completed delivery accepted and dropped off by this rider.
  function completedDelivery(
    id: string,
    acceptedAt: string,
    droppedOffAt: string,
    totalCompensation: number,
    tips = 0
  ): { events: JobEventRow[]; delivery: JobDeliveryRow } {
    const tAccept = new Date(acceptedAt)
    const tDrop = new Date(droppedOffAt)
    return {
      events: [
        {
          id: `${id}-accept`,
          deliveryId: id,
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId,
          occurredAt: tAccept,
          createdAt: tAccept,
        },
        {
          id: `${id}-drop`,
          deliveryId: id,
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          courierId,
          occurredAt: tDrop,
          createdAt: tDrop,
        },
      ],
      delivery: {
        id,
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId,
        totalCompensation,
        tips,
        pickupName: 'Taverna Volos',
      },
    }
  }

  it('a shift open for more than 24 h returns its true start and matches Earnings for the same now', async () => {
    // Saturday 12 Dec 2026 in Athens (+02:00). Cheap read windowStart is 11 Dec 00:00.
    // Earnings for 2026-12 reads from Monday 30 Nov (windowStart 29 Nov 00:00).
    const now = new Date('2026-12-12T14:00:00+02:00')
    const trueStart = new Date('2026-12-09T10:00:00+02:00') // 3 days and 4 hours before now
    const job1 = completedDelivery('del-day-1', '2026-12-09T11:00:00+02:00', '2026-12-09T11:30:00+02:00', 450, 100)
    const job2 = completedDelivery('del-day-4', '2026-12-12T12:00:00+02:00', '2026-12-12T12:30:00+02:00', 350, 50)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-12-09T10:00:00+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
      ],
      events: [...job1.events, ...job2.events],
      deliveries: [job1.delivery, job2.delivery],
    })

    const currentResult = await service.current(courierId, now)
    const currentCalls = repo.findRecords.mock.calls.length

    const earningsResult = await service.riderMonth(courierId, '2026-12', 'en', now)
    const earningsWindowStart = repo.findRecords.mock.calls[currentCalls]![0].windowStart
    const earningsOpenShift = earningsResult.shifts.find((s) => s.endedAt === null)

    expect(currentResult.shift).not.toBeNull()
    expect(earningsOpenShift).toBeDefined()

    // True start (3 days ago), not yesterday's midnight (2026-12-11T00:00:00+02:00).
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(trueStart)
    expect(currentResult.shift!.startedAt).not.toEqual(new Date('2026-12-11T00:00:00+02:00'))
    expect(currentResult.shift!.workSeconds).toBe((now.getTime() - trueStart.getTime()) / 1000)
    expect(currentResult.shift!.moneyCents).toBe(950)

    // Chip and Earnings agree on the open shift's figures.
    expect(currentResult.shift!.startedAt).toEqual(earningsOpenShift!.startedAt)
    expect(currentResult.shift!.workSeconds).toBe(earningsOpenShift!.workSeconds)
    expect(currentResult.shift!.moneyCents).toBe(earningsOpenShift!.moneyCents)
    expect(currentResult.shift!.centsPerHour).toBe(earningsOpenShift!.centsPerHour)

    // Two reads for a long open shift, and the second call's windowStart matches Earnings's read.
    expect(currentCalls).toBe(2)
    expect(repo.findRecords.mock.calls[1]![0].windowStart).toEqual(earningsWindowStart)
  })

  it('a normal shift well inside the cheap read calls findRecords once and agrees with Earnings', async () => {
    const now = new Date('2026-12-12T14:00:00+02:00')
    // Started today at 10:00 (34 h after yesterday's 00:00 edge, well past the 30 min break limit).
    const shiftStart = new Date('2026-12-12T10:00:00+02:00')
    const job = completedDelivery('del-today', '2026-12-12T11:00:00+02:00', '2026-12-12T11:30:00+02:00', 400, 50)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-12-12T10:00:00+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
      ],
      events: job.events,
      deliveries: [job.delivery],
    })

    const currentResult = await service.current(courierId, now)
    expect(repo.findRecords).toHaveBeenCalledTimes(1)

    const earningsResult = await service.riderMonth(courierId, '2026-12', 'en', now)
    const earningsOpenShift = earningsResult.shifts.find((s) => s.endedAt === null)

    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(shiftStart)
    expect(currentResult.shift!.workSeconds).toBe(earningsOpenShift!.workSeconds)
    expect(currentResult.shift!.moneyCents).toBe(earningsOpenShift!.moneyCents)
  })

  it('a stretch ending just before the cheap read edge joins the open shift when the gap is 1 ms under the break limit', async () => {
    // Cheap windowStart is 2026-12-11T00:00:00.000+02:00; shiftBreakMinutes is 30 (1,800,000 ms).
    // Offline at 23:50:00.000 (10 min before edge), back Online at 00:19:59.999 -> gap is 29m 59.999s.
    const now = new Date('2026-12-12T14:00:00+02:00')
    const earlierStart = new Date('2026-12-10T21:00:00+02:00')
    const earlierJob = completedDelivery('del-before-edge', '2026-12-10T22:00:00+02:00', '2026-12-10T22:30:00+02:00', 500)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-12-10T21:00:00.000+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
        statusChange('sc-2', '2026-12-10T23:50:00.000+02:00', EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE),
        statusChange('sc-3', '2026-12-11T00:19:59.999+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
      ],
      events: earlierJob.events,
      deliveries: [earlierJob.delivery],
    })

    const currentResult = await service.current(courierId, now)
    const currentCalls = repo.findRecords.mock.calls.length

    const earningsResult = await service.riderMonth(courierId, '2026-12', 'en', now)
    const earningsOpenShift = earningsResult.shifts.find((s) => s.endedAt === null)

    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(earlierStart)
    expect(currentResult.shift!.moneyCents).toBe(500)
    expect(currentResult.shift!.breaks).toHaveLength(1)
    expect(currentResult.shift!.startedAt).toEqual(earningsOpenShift!.startedAt)
    expect(currentResult.shift!.workSeconds).toBe(earningsOpenShift!.workSeconds)
    expect(currentResult.shift!.moneyCents).toBe(earningsOpenShift!.moneyCents)
    expect(currentCalls).toBe(2)
  })

  it('a stretch ending before the cheap read edge does not join when the gap is exactly the break limit', async () => {
    // Offline at 23:50:00.000, back Online at 00:20:00.000 -> gap is exactly 30 minutes (not < limit).
    const now = new Date('2026-12-12T14:00:00+02:00')
    const secondStart = new Date('2026-12-11T00:20:00.000+02:00')
    const earlierJob = completedDelivery('del-before-limit', '2026-12-10T22:00:00+02:00', '2026-12-10T22:30:00+02:00', 500)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-12-10T21:00:00.000+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
        statusChange('sc-2', '2026-12-10T23:50:00.000+02:00', EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE),
        statusChange('sc-3', '2026-12-11T00:20:00.000+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
      ],
      events: earlierJob.events,
      deliveries: [earlierJob.delivery],
    })

    const currentResult = await service.current(courierId, now)
    const currentCalls = repo.findRecords.mock.calls.length

    const earningsResult = await service.riderMonth(courierId, '2026-12', 'en', now)
    const earningsOpenShift = earningsResult.shifts.find((s) => s.endedAt === null)

    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(secondStart)
    expect(currentResult.shift!.moneyCents).toBe(0)
    expect(currentResult.shift!.breaks).toHaveLength(0)
    expect(currentResult.shift!.startedAt).toEqual(earningsOpenShift!.startedAt)
    expect(currentResult.shift!.workSeconds).toBe(earningsOpenShift!.workSeconds)
    expect(currentResult.shift!.moneyCents).toBe(earningsOpenShift!.moneyCents)
    // Second read still runs because 00:20:00 is within 30 min of the edge, and confirms no join.
    expect(currentCalls).toBe(2)
  })

  it('a shift starting more than one break limit after the cheap edge skips the second read and does not join', async () => {
    // Cheap windowStart is 2026-12-11T00:00:00.000+02:00; shiftBreakMinutes is 30.
    // Online at 00:30:00.001 is 1 ms past the break limit from the edge -> single read, no join.
    const now = new Date('2026-12-12T14:00:00+02:00')
    const secondStart = new Date('2026-12-11T00:30:00.001+02:00')
    const earlierJob = completedDelivery('del-earlier', '2026-12-10T22:00:00+02:00', '2026-12-10T22:30:00+02:00', 500)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-12-10T21:00:00.000+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
        statusChange('sc-2', '2026-12-10T23:59:59.000+02:00', EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE),
        statusChange('sc-3', '2026-12-11T00:30:00.001+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
      ],
      events: earlierJob.events,
      deliveries: [earlierJob.delivery],
    })

    const currentResult = await service.current(courierId, now)
    expect(repo.findRecords).toHaveBeenCalledTimes(1)
    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(secondStart)
    expect(currentResult.shift!.moneyCents).toBe(0)
  })

  it('uses the co-op shiftBreakMinutes setting (not a hard coded 30 min) to trigger the second read', async () => {
    // With shiftBreakMinutes = 45, Online at 00:35:00 after a 23:55:00 Offline (40 min gap) must join.
    const now = new Date('2026-12-12T14:00:00+02:00')
    const earlierStart = new Date('2026-12-10T21:00:00+02:00')

    const { service, repo } = makeService(
      {
        statusChanges: [
          statusChange('sc-1', '2026-12-10T21:00:00+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
          statusChange('sc-2', '2026-12-10T23:55:00+02:00', EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE),
          statusChange('sc-3', '2026-12-11T00:35:00+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
        ],
        events: [],
        deliveries: [],
      },
      45
    )

    const currentResult = await service.current(courierId, now)
    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(earlierStart)
    expect(repo.findRecords).toHaveBeenCalledTimes(2)
  })

  it('in the first days of a month (not a Monday), a shift open since the previous month is cut at this month Earnings read start and matches Earnings', async () => {
    // Wednesday 2 Dec 2026: 1 Dec is Tuesday, so Monday of its week is 30 Nov 2026,
    // and the 24 h look back starts on Sunday 29 Nov 2026 00:00 Athens (+02:00).
    const now = new Date('2026-12-02T14:00:00+02:00')
    const expectedReadWindowStart = new Date('2026-11-29T00:00:00+02:00')
    // Job before the month's Earnings read start (left out by both) vs job inside it (counted by both).
    const oldJob = completedDelivery('del-nov-25', '2026-11-25T12:00:00+02:00', '2026-11-25T12:30:00+02:00', 700)
    const recentJob = completedDelivery('del-nov-30', '2026-11-30T12:00:00+02:00', '2026-11-30T12:30:00+02:00', 500)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-11-20T10:00:00+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
      ],
      events: [...oldJob.events, ...recentJob.events],
      deliveries: [oldJob.delivery, recentJob.delivery],
    })

    const currentResult = await service.current(courierId, now)
    const currentCalls = repo.findRecords.mock.calls.length

    const earningsResult = await service.riderMonth(courierId, '2026-12', 'en', now)
    const earningsWindowStart = repo.findRecords.mock.calls[currentCalls]![0].windowStart
    const earningsOpenShift = earningsResult.shifts.find((s) => s.endedAt === null)

    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(expectedReadWindowStart)
    expect(currentResult.shift!.startedBeforeRange).toBe(true)
    expect(currentResult.shift!.moneyCents).toBe(500)

    // Matches the current month's Earnings answer exactly.
    expect(currentResult.shift!.startedAt).toEqual(earningsOpenShift!.startedAt)
    expect(currentResult.shift!.workSeconds).toBe(earningsOpenShift!.workSeconds)
    expect(currentResult.shift!.moneyCents).toBe(earningsOpenShift!.moneyCents)

    expect(currentCalls).toBe(2)
    expect(repo.findRecords.mock.calls[1]![0].windowStart).toEqual(expectedReadWindowStart)
    expect(earningsWindowStart).toEqual(expectedReadWindowStart)
  })

  it('on Monday the 1st of a month, an open shift from the previous month returns the same figures as Earnings', async () => {
    // Monday 1 June 2026 in Athens summer time (+03:00). Both cheap read and Earnings read start at
    // 2026-06-01 minus 24 h = 2026-05-31T00:00:00+03:00.
    const now = new Date('2026-06-01T14:00:00+03:00')
    const expectedWindowStart = new Date('2026-05-31T00:00:00+03:00')
    const job = completedDelivery('del-may-31', '2026-05-31T18:00:00+03:00', '2026-05-31T18:30:00+03:00', 420)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-05-28T09:00:00+03:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
      ],
      events: job.events,
      deliveries: [job.delivery],
    })

    const currentResult = await service.current(courierId, now)
    const currentLastWindowStart = repo.findRecords.mock.calls[repo.findRecords.mock.calls.length - 1]![0].windowStart

    const earningsResult = await service.riderMonth(courierId, '2026-06', 'en', now)
    const earningsWindowStart = repo.findRecords.mock.calls[repo.findRecords.mock.calls.length - 1]![0].windowStart
    const earningsOpenShift = earningsResult.shifts.find((s) => s.endedAt === null)

    expect(currentLastWindowStart).toEqual(expectedWindowStart)
    expect(earningsWindowStart).toEqual(expectedWindowStart)
    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.startedAt).toEqual(expectedWindowStart)
    expect(currentResult.shift!.moneyCents).toBe(420)
    expect(currentResult.shift!.startedAt).toEqual(earningsOpenShift!.startedAt)
    expect(currentResult.shift!.workSeconds).toBe(earningsOpenShift!.workSeconds)
    expect(currentResult.shift!.moneyCents).toBe(earningsOpenShift!.moneyCents)
  })

  it('a shift currently on a break that began before the cheap edge returns the long figures with onBreakSince set', async () => {
    const now = new Date('2026-12-12T14:00:00+02:00')
    const trueStart = new Date('2026-12-09T10:00:00+02:00')
    const breakStart = new Date('2026-12-12T13:45:00+02:00') // 15 min ago < 30 min break limit
    const earlierJob = completedDelivery('del-on-break', '2026-12-09T12:00:00+02:00', '2026-12-09T12:30:00+02:00', 600)

    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-12-09T10:00:00+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
        statusChange('sc-2', '2026-12-12T13:45:00+02:00', EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE),
      ],
      events: earlierJob.events,
      deliveries: [earlierJob.delivery],
    })

    const currentResult = await service.current(courierId, now)
    const currentCalls = repo.findRecords.mock.calls.length

    const earningsResult = await service.riderMonth(courierId, '2026-12', 'en', now)
    const earningsOpenShift = earningsResult.shifts.find((s) => s.endedAt === null)

    expect(currentResult.shift).not.toBeNull()
    expect(currentResult.shift!.endedAt).toBeNull()
    expect(currentResult.shift!.onBreakSince).toEqual(breakStart)
    expect(currentResult.shift!.startedAt).toEqual(trueStart)
    expect(currentResult.shift!.workSeconds).toBe((breakStart.getTime() - trueStart.getTime()) / 1000)
    expect(currentResult.shift!.moneyCents).toBe(600)
    expect(currentResult.shift!.startedAt).toEqual(earningsOpenShift!.startedAt)
    expect(currentResult.shift!.workSeconds).toBe(earningsOpenShift!.workSeconds)
    expect(currentResult.shift!.moneyCents).toBe(earningsOpenShift!.moneyCents)
    expect(currentCalls).toBe(2)
  })

  it('a closed shift that began before the cheap edge does not trigger the second read and returns shift null', async () => {
    const now = new Date('2026-12-12T14:00:00+02:00')
    // Went Offline 40 minutes ago (>= 30 min break limit), so the shift is closed.
    const { service, repo } = makeService({
      statusChanges: [
        statusChange('sc-1', '2026-12-09T10:00:00+02:00', EnumCourierStatus.OFFLINE, EnumCourierStatus.ONLINE),
        statusChange('sc-2', '2026-12-12T13:20:00+02:00', EnumCourierStatus.ONLINE, EnumCourierStatus.OFFLINE),
      ],
      events: [],
      deliveries: [],
    })

    const currentResult = await service.current(courierId, now)
    expect(repo.findRecords).toHaveBeenCalledTimes(1)
    expect(currentResult.shift).toBeNull()
  })

  it('earnings() reads from the same windowStart as before for an admin call and for a rider whose reach falls inside the first week', async () => {
    // Tuesday 15 Dec 2026: rider reachFrom is Thursday 15 Oct 2026 (EEST, +03:00).
    // Monday of 15 Oct's week is 12 Oct 2026, so reachFrom (15 Oct) falls inside the first week.
    const now = new Date('2026-12-15T14:00:00+02:00')

    const { service, repo } = makeService({
      statusChanges: [],
      events: [],
      deliveries: [],
    })

    // Admin call (reachFrom: null): reads from Monday 12 Oct minus 24 h = 11 Oct 00:00 Athens (+03:00).
    await service.earnings(
      courierId,
      { from: '2026-10-15', to: '2026-10-20', reachFrom: null },
      { withAdminLabels: true, language: 'en' },
      now
    )
    expect(repo.findRecords).toHaveBeenCalledTimes(1)
    expect(repo.findRecords.mock.calls[0]![0].rangeStart).toEqual(new Date('2026-10-12T00:00:00+03:00'))
    expect(repo.findRecords.mock.calls[0]![0].windowStart).toEqual(new Date('2026-10-11T00:00:00+03:00'))

    // Rider call where reachFrom (15 Oct) falls after Monday (12 Oct): reads from reachFrom minus 24 h = 14 Oct 00:00 Athens (+03:00).
    await service.riderMonth(courierId, '2026-10', 'en', now)
    expect(repo.findRecords).toHaveBeenCalledTimes(2)
    expect(repo.findRecords.mock.calls[1]![0].rangeStart).toEqual(new Date('2026-10-15T00:00:00+03:00'))
    expect(repo.findRecords.mock.calls[1]![0].windowStart).toEqual(new Date('2026-10-14T00:00:00+03:00'))
  })
})
