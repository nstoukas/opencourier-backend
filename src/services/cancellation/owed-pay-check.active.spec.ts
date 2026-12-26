import { Logger } from '@nestjs/common'
import { EnumDeliveryEventType } from '@prisma/types'
import { OWED_MONEY_KINDS, OwedMoneyItem, OwedMoneyKind } from 'src/services/owed-money/owed-money'
import { CancellationSweepService } from './cancellation-sweep.service'

// Spec 0109: the hourly job itself (when it runs, what window it asks, that one failure stops nothing else). The money
// it writes on a real database is in owed-pay-check.db.spec.ts.
const NOW = new Date('2027-02-15T12:00:00Z')
const DAY = 24 * 60 * 60 * 1000

function item(kind: OwedMoneyKind, deliveryId: string, more: Partial<OwedMoneyItem> = {}): OwedMoneyItem {
  return {
    kind,
    deliveryId,
    earnedAt: new Date(NOW.getTime() - 3 * DAY),
    riderOwed: true,
    courierId: 'c-1',
    requestId: null,
    adminUserId: null,
    ...more,
  }
}

describe('the hourly owed pay check (spec 0109)', () => {
  let handlers: Map<string, () => Promise<void>>
  let bull: any
  let events: any
  let owedMoney: any
  let removalRepo: any
  let removalService: any
  let deliveryRepo: any
  let splitService: any
  let found: Partial<Record<OwedMoneyKind, OwedMoneyItem[]>>
  let service: CancellationSweepService

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    handlers = new Map()
    found = {}
    bull = { addRepeatableJob: jest.fn().mockResolvedValue(undefined) }
    events = {
      settleCancellation: jest.fn(),
      settleWaitPay: jest.fn(),
      settleSplitWait: jest.fn(),
      settleReturnTrip: jest.fn(),
      settlePayoutsAtDropOffGuarded: jest.fn(),
      completeTakenAccepts: jest.fn(),
      findDropOffsToSettle: jest.fn(),
      settleOwedSplitWaits: jest.fn(),
      // Row 422: the hourly check also retries failed take-backs of split leg charges.
      findEndedSplitLegsStillCharged: jest.fn().mockResolvedValue([]),
      retrySplitChargeTakeBack: jest.fn().mockResolvedValue(false),
    }
    owedMoney = { findUnfinishedOfKind: jest.fn(async (kind: OwedMoneyKind) => found[kind] ?? []) }
    removalRepo = {
      findById: jest.fn().mockResolvedValue({ id: 'rem-1', settledAt: null }),
      findApprovedUnsettled: jest.fn(),
    }
    removalService = { sweepApprovedUnsettled: jest.fn() }
    deliveryRepo = {}
    splitService = { startUnstartedLegs: jest.fn() }
    service = new CancellationSweepService(
      deliveryRepo,
      events,
      bull,
      { registerTaskHandler: (name: string, handler: () => Promise<void>) => handlers.set(name, handler) } as any,
      removalRepo,
      removalService,
      splitService,
      { findAdminBehindNewest: jest.fn().mockResolvedValue(null) } as any,
      owedMoney
    )
  })

  afterEach(() => jest.restoreAllMocks())

  test('AC-1: it is a job of its own, at minute 23 of every hour, beside the minute job', async () => {
    await service.schedule()
    expect(bull.addRepeatableJob.mock.calls).toEqual([
      ['cancellation-award-sweep', {}, '* * * * *'],
      ['owed-pay-check', {}, '23 * * * *'],
    ])
    expect([...handlers.keys()]).toContain('owed-pay-check')
  })

  test('AC-1: a minute job that cannot be scheduled does not stop the hourly one', async () => {
    bull.addRepeatableJob.mockRejectedValueOnce(new Error('redis down'))
    await service.schedule()
    expect(bull.addRepeatableJob).toHaveBeenCalledWith('owed-pay-check', {}, '23 * * * *')
  })

  test('AC-1: asks each of the six kinds for 30 days ago to 1 day ago', async () => {
    await service.checkOwedPay(NOW)
    expect(owedMoney.findUnfinishedOfKind.mock.calls).toEqual(
      OWED_MONEY_KINDS.map((kind) => [kind, new Date(NOW.getTime() - 30 * DAY), new Date(NOW.getTime() - DAY)])
    )
    expect(OWED_MONEY_KINDS).toHaveLength(6)
  })

  test('AC-1: runs only the money steps, never starting split legs or completing accepts', async () => {
    await service.checkOwedPay(NOW)
    expect(splitService.startUnstartedLegs).not.toHaveBeenCalled()
    expect(events.completeTakenAccepts).not.toHaveBeenCalled()
  })

  test('AC-2: one order that throws does not stop the next order or the next kind', async () => {
    found = { CANCELLATION: [item('CANCELLATION', 'd-1'), item('CANCELLATION', 'd-2')], WAIT: [item('WAIT', 'd-3')] }
    events.settleCancellation.mockRejectedValueOnce(new Error('boom'))
    await service.checkOwedPay(NOW)
    expect(events.settleCancellation.mock.calls).toEqual([['d-1'], ['d-2']])
    expect(events.settleWaitPay).toHaveBeenCalledWith('d-3')
  })

  test('AC-2: a kind that cannot be read does not stop the other kinds', async () => {
    found = { WAIT: [item('WAIT', 'd-3')] }
    owedMoney.findUnfinishedOfKind.mockImplementationOnce(async () => {
      throw new Error('read failed')
    })
    await service.checkOwedPay(NOW)
    expect(events.settleWaitPay).toHaveBeenCalledWith('d-3')
    expect(owedMoney.findUnfinishedOfKind).toHaveBeenCalledTimes(6)
  })

  test('AC-1: each kind goes to the same settle function the minute job calls', async () => {
    found = {
      CANCELLATION: [item('CANCELLATION', 'd-c')],
      WAIT: [item('WAIT', 'd-w', { courierId: null })],
      SPLIT_WAIT: [item('SPLIT_WAIT', 'd-s', { requestId: 'split-1' })],
      REMOVAL: [item('REMOVAL', 'd-r', { requestId: 'rem-1' })],
      RETURN_TRIP: [item('RETURN_TRIP', 'd-t')],
      TAKEN_AWAY: [item('TAKEN_AWAY', 'd-a', { courierId: 'c-9' })],
    }
    await service.checkOwedPay(NOW)
    expect(events.settleCancellation).toHaveBeenCalledWith('d-c')
    expect(events.settleWaitPay).toHaveBeenCalledWith('d-w')
    expect(events.settleSplitWait).toHaveBeenCalledWith('split-1')
    expect(removalService.sweepApprovedUnsettled).toHaveBeenCalledWith({ id: 'rem-1', settledAt: null }, NOW)
    expect(events.settleReturnTrip).toHaveBeenCalledWith('d-t')
    expect(events.settlePayoutsAtDropOffGuarded).toHaveBeenCalledWith('d-a', 'c-9')
  })

  test('AC-3: a removal settled meanwhile is left alone', async () => {
    found = { REMOVAL: [item('REMOVAL', 'd-r', { requestId: 'rem-1' })] }
    removalRepo.findById.mockResolvedValue({ id: 'rem-1', settledAt: NOW })
    await service.checkOwedPay(NOW)
    expect(removalService.sweepApprovedUnsettled).not.toHaveBeenCalled()
  })

  test('logs one line with how many of each kind it found and how long the run took', async () => {
    found = { CANCELLATION: [item('CANCELLATION', 'd-1'), item('CANCELLATION', 'd-2')], WAIT: [item('WAIT', 'd-3')] }
    // The clock at the start of the run, then at its end.
    jest.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_250)
    await service.checkOwedPay(NOW)
    expect(Logger.prototype.warn).toHaveBeenCalledTimes(1)
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      'OWED_PAY_CHECK {"found":{"CANCELLATION":2,"WAIT":1},"tookMs":250}'
    )
  })

  test('logs no line when nothing was found', async () => {
    await service.checkOwedPay(NOW)
    expect(Logger.prototype.warn).not.toHaveBeenCalled()
  })
})
