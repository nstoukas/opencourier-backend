import { Logger } from '@nestjs/common'
import { EnumDeliveryStatus } from '@prisma/types'
import { OwedMoneyItem } from 'src/services/owed-money/owed-money'
import { AttentionRow, ATTENTION_KIND, moneyUnfinishedRows, orderAttentionRows } from './dispatch-board'
import { DispatchBoardService } from './dispatch-board.service'

// Spec 0109 (AC-9 to AC-13): the yellow money rows of the dispatch board. Which money counts is tested on a real
// database in src/services/owed-money/owed-money.db.spec.ts.
const NOW = new Date('2027-02-15T12:00:00Z')
const DAY = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY)

function item(more: Partial<OwedMoneyItem> = {}): OwedMoneyItem {
  return {
    kind: 'CANCELLATION',
    deliveryId: 'd-1',
    earnedAt: daysAgo(3),
    riderOwed: true,
    courierId: 'c-1',
    requestId: null,
    adminUserId: null,
    ...more,
  }
}

const order = (id: string) => ({
  id,
  status: EnumDeliveryStatus.CANCELED,
  courierId: 'c-other',
  orderReference: `ref-${id}`,
  pickupBusinessName: 'Test Kitchen',
  dropoffName: 'Elena',
  dropoffBusinessName: null,
})

const rows = (items: OwedMoneyItem[], ids = ['d-1']) =>
  moneyUnfinishedRows(
    {
      items,
      orders: ids.map(order),
      riderNames: new Map([
        ['c-1', 'Nikos P'],
        ['c-2', 'Maria K'],
      ]),
    },
    NOW
  )

describe('moneyUnfinishedRows (spec 0109)', () => {
  test('AC-9: one row for each order, which opens the order, with the rider the money is about', () => {
    const [row, ...rest] = rows([item(), item({ kind: 'WAIT', earnedAt: daysAgo(2), courierId: null })])
    expect(rest).toHaveLength(0)
    expect(row).toMatchObject({
      id: 'MONEY_UNFINISHED:d-1',
      kind: 'MONEY_UNFINISHED',
      deliveryId: 'd-1',
      since: daysAgo(3),
      sortAt: daysAgo(3),
      courierId: 'c-1',
      riderName: 'Nikos P',
      orderReference: 'ref-d-1',
      restaurantName: 'Test Kitchen',
      detailCode: 'PAY_OWED',
      detail: 'Pay still owed to the rider. The app keeps trying.',
      held: false,
    })
    expect(row?.stuck).toBeFalsy()
  })

  test('AC-9: pay owed to the rider speaks over an older unfinished record', () => {
    const [row] = rows([item({ riderOwed: false, earnedAt: daysAgo(9), courierId: 'c-2' }), item()])
    expect(row).toMatchObject({ detailCode: 'PAY_OWED', since: daysAgo(3), courierId: 'c-1', riderName: 'Nikos P' })
  })

  test('AC-9: the oldest owed pay speaks when there are two', () => {
    const [row] = rows([item(), item({ kind: 'RETURN_TRIP', earnedAt: daysAgo(8), courierId: 'c-2' })])
    expect(row).toMatchObject({ since: daysAgo(8), courierId: 'c-2', riderName: 'Maria K' })
  })

  test('AC-9: with only records unfinished the row says so', () => {
    const [row] = rows([item({ riderOwed: false })])
    expect(row?.detailCode).toBe('MONEY_RECORDS_UNFINISHED')
    expect(row?.detail).toBe('Payment records unfinished. The app keeps trying.')
  })

  test('AC-9: a wait names no rider', () => {
    const [row] = rows([item({ kind: 'WAIT', courierId: null })])
    expect(row).toMatchObject({ courierId: null, riderName: null })
  })

  test.each([
    [29, true, 'PAY_OWED'],
    [31, true, 'PAY_OWED_STOPPED'],
    [40, false, 'MONEY_RECORDS_UNFINISHED_STOPPED'],
  ])('AC-10: after %s days the row stays, with the code %s %s', (days, riderOwed, code) => {
    const [row] = rows([item({ earnedAt: daysAgo(days), riderOwed })])
    expect(row?.detailCode).toBe(code)
  })

  test('AC-10: the "stopped" form is judged by the item that speaks, not by an older record', () => {
    const [row] = rows([item({ riderOwed: false, earnedAt: daysAgo(40) }), item()])
    expect(row?.detailCode).toBe('PAY_OWED')
  })

  test('AC-13: no amount and nothing counted per rider', () => {
    const [row] = rows([item(), item({ kind: 'RETURN_TRIP' })])
    expect(row?.detailParams ?? {}).toEqual({})
    expect(row?.detail).not.toMatch(/\d|€/)
  })
})

function otherRow(kind: AttentionRow['kind'], id: string, sortAt: Date, stuck?: boolean): AttentionRow {
  return { ...rows([item()])[0]!, id, kind, sortAt, since: sortAt, stuck }
}

describe('the place of the money rows (spec 0109, AC-9)', () => {
  const money = (id: string, days: number) => otherRow(ATTENTION_KIND.MONEY_UNFINISHED, id, daysAgo(days))
  const waiting = (id: string, at: Date) => otherRow(ATTENTION_KIND.WAITING_FOR_RIDER, id, at)

  test('AC-9: a 40 day old money row comes after an order waiting 2 minutes, oldest money first', () => {
    const { attention } = orderAttentionRows([
      money('m-new', 2),
      waiting('w', new Date(NOW.getTime() - 120_000)),
      money('m-old', 40),
      otherRow(ATTENTION_KIND.SOS, 's', NOW),
      otherRow(ATTENTION_KIND.OFFER_UNANSWERED, 'st', NOW, true),
    ])
    expect(attention.map((row) => row.id)).toEqual(['s', 'st', 'w', 'm-old', 'm-new'])
  })

  test('AC-9: with 100 live rows only money rows are cut', () => {
    const live = Array.from({ length: 100 }, (_, i) => waiting(`w-${i}`, NOW))
    const { attention, attentionMore } = orderAttentionRows([money('m-1', 40), money('m-2', 39), ...live])
    expect(attention).toHaveLength(100)
    expect(attention.every((row) => row.kind === ATTENTION_KIND.WAITING_FOR_RIDER)).toBe(true)
    expect(attentionMore).toBe(2)
  })
})

describe('DispatchBoardService and the unfinished money (spec 0109)', () => {
  let owedMoney: { findUnfinished: jest.Mock }
  let owedRepo: { findOrdersForBoard: jest.Mock }
  let courierRepo: { findNamesByIds: jest.Mock }
  let service: DispatchBoardService

  const later = (ms: number) => new Date(NOW.getTime() + ms)
  const moneyRows = async (now: Date) =>
    (await service.getBoard(now)).attention.filter((row) => row.kind === ATTENTION_KIND.MONEY_UNFINISHED)

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
    owedMoney = { findUnfinished: jest.fn().mockResolvedValue([item()]) }
    owedRepo = {
      findOrdersForBoard: jest.fn(async (ids: string[]) => ids.map(order)),
    }
    courierRepo = { findNamesByIds: jest.fn().mockResolvedValue(new Map()) }
    service = new DispatchBoardService(
      {
        findLiveDeliveries: jest.fn().mockResolvedValue([]),
        findWorkingCouriers: jest.fn().mockResolvedValue([]),
        findDroppedOffBetween: jest.fn().mockResolvedValue([]),
      } as any,
      { findOpen: jest.fn().mockResolvedValue([]) } as any,
      { getOfferViews: jest.fn().mockResolvedValue(new Map()) } as any,
      {
        listCurrent: jest.fn().mockResolvedValue([
          {
            id: 'sos-1',
            courierId: 'c-sos',
            deliveryId: null,
            startedAt: NOW,
            courier: { firstName: 'Vasilis', lastName: 'G' },
          },
        ]),
      } as any,
      { adminOverview: jest.fn().mockResolvedValue({ current: null }) } as any,
      {
        instanceConfig: {
          getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
          getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(0),
          getOfferStuckMinutes: jest.fn().mockResolvedValue(10),
        },
      } as any,
      { findOpenForBoard: jest.fn().mockResolvedValue([]) } as any,
      { unreadThreadsForBoard: jest.fn().mockResolvedValue([]) } as any,
      owedMoney as any,
      owedRepo as any,
      courierRepo as any
    )
  })

  afterEach(() => jest.restoreAllMocks())

  test('AC-9, AC-11: asks for money earned from 1 December 2026 to 1 day ago', async () => {
    await service.getBoard(NOW)
    expect(owedMoney.findUnfinished).toHaveBeenCalledWith(new Date('2026-12-01T00:00:00Z'), daysAgo(1))
  })

  test('AC-12: a failed money read is logged and the rest of the board still answers', async () => {
    owedMoney.findUnfinished.mockRejectedValue(new Error('read failed'))
    const board = await service.getBoard(NOW)
    expect(board.attention.map((row) => row.kind)).toEqual([ATTENTION_KIND.SOS])
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining('read failed'))
  })

  test('AC-12: a failed read of the orders is handled the same way', async () => {
    owedRepo.findOrdersForBoard.mockRejectedValue(new Error('orders failed'))
    const board = await service.getBoard(NOW)
    expect(board.attention.map((row) => row.kind)).toEqual([ATTENTION_KIND.SOS])
  })

  test('AC-10: the answer is kept for a minute, then paid money leaves the board', async () => {
    await expect(moneyRows(NOW)).resolves.toHaveLength(1)
    owedMoney.findUnfinished.mockResolvedValue([])
    await expect(moneyRows(later(59_000))).resolves.toHaveLength(1)
    expect(owedMoney.findUnfinished).toHaveBeenCalledTimes(1)
    await expect(moneyRows(later(61_000))).resolves.toHaveLength(0)
  })

  test('AC-12: a failed read is not kept, so the next look reads again', async () => {
    owedMoney.findUnfinished.mockRejectedValueOnce(new Error('once'))
    await expect(moneyRows(NOW)).resolves.toHaveLength(0)
    await expect(moneyRows(later(10_000))).resolves.toHaveLength(1)
  })
})
