import { Logger } from '@nestjs/common'
import { OwedMoneyService } from './owed-money.service'

// Spec 0109 (AC-2): one order that cannot be read is skipped, not the whole list. What counts as unfinished is tested on a
// real database in owed-money.db.spec.ts.
describe('OwedMoneyService, a payout of a job taken away (spec 0109, AC-2)', () => {
  afterEach(() => jest.restoreAllMocks())

  test('AC-2: a failed reassign read skips that order alone, says which, and lists the next', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    const payout = (n: string) => ({
      id: `a-${n}`,
      reason: 'REASSIGNMENT',
      deliveryId: `d-${n}`,
      courierId: 'c-1',
      delivery: { dropoffReadyAt: new Date('2026-12-20T10:00:00Z') },
    })
    const service = new OwedMoneyService(
      { findTakenAwayPayouts: jest.fn().mockResolvedValue([payout('1'), payout('2')]) } as any,
      {
        findStandingReassignAwardIds: jest.fn(async (deliveryId: string) => {
          if (deliveryId === 'd-1') throw new Error('read failed')
          return new Set(['a-2'])
        }),
      } as any,
      {} as any
    )

    const found = await service.findUnfinishedOfKind('TAKEN_AWAY', new Date(0), new Date())

    expect(found.map((item) => item.deliveryId)).toEqual(['d-2'])
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('d-1'))
  })
})
