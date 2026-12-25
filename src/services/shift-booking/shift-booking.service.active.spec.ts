import { EnumCourierStatusChangeCause } from '@prisma/types'
import { ConflictException, NotFoundException } from '@nestjs/common'
import { EnumShiftBookingEventType, EnumShiftBookingStatus } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { ShiftBookingRepository } from 'src/persistence/repositories/shift-booking.repository'
import { ShiftDateChangeRepository } from 'src/persistence/repositories/shift-date-change.repository'
import { ShiftSlotRepository } from 'src/persistence/repositories/shift-slot.repository'
import { SHIFT_SENTENCES, ShiftBookingService } from './shift-booking.service'

// Spec 0027 (row 78): the booking rules, with the repositories and the settings mocked. No SQL runs:
// the transaction hands the work a sentinel `tx`, so each test can check every write went through it.
describe('ShiftBookingService (spec 0027)', () => {
  // Tuesday 3 Nov 2026, 12:00 in Athens (UTC+2). The window is 3 to 16 Nov.
  const now = new Date('2026-11-03T10:00:00.000Z')
  const RIDER = 'courier-me'
  const GIVER = 'courier-giver'

  const tx = { sentinel: 'tx' }
  let calls: string[]
  let bookings: { [K in keyof ShiftBookingRepository]: jest.Mock }
  let slots: { list: jest.Mock; findById: jest.Mock }
  let instanceConfig: { getShiftsEnabled: jest.Mock; getShiftDropNoticeHours: jest.Mock }
  let dateChanges: { find: jest.Mock; onDates: jest.Mock }
  let service: ShiftBookingService

  // Friday 19:00 to 23:00 Athens, cap 2.
  const friSlot = {
    id: 'slot-fri',
    weekday: 5,
    startMinute: 1140,
    endMinute: 1380,
    riderCap: 2,
    minRiders: null as number | null,
    createdAt: new Date('2026-10-01T00:00:00.000Z'),
    updatedAt: new Date('2026-10-01T00:00:00.000Z'),
    removedAt: null as Date | null,
  }

  function booking(overrides: Record<string, unknown> = {}) {
    return {
      id: 'booking-1',
      shiftSlotId: 'slot-fri',
      courierId: RIDER,
      date: '2026-11-06',
      startsAt: new Date('2026-11-06T17:00:00.000Z'),
      endsAt: new Date('2026-11-06T21:00:00.000Z'),
      capAtBooking: 2,
      status: EnumShiftBookingStatus.BOOKED,
      swapOfferedAt: null as Date | null,
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
      endedAt: null as Date | null,
      shiftSlot: { ...friSlot },
      ...overrides,
    }
  }

  // Records the order the repository is called in, by method name.
  function tracked(name: string, impl?: (...args: unknown[]) => unknown) {
    return jest.fn((...args: unknown[]) => {
      calls.push(name)
      // Every repository method is async, so each answer is a promise.
      return Promise.resolve(impl ? impl(...args) : undefined)
    })
  }

  beforeEach(() => {
    calls = []
    bookings = {
      transaction: tracked('transaction', (work) => (work as (t: unknown) => unknown)(tx)),
      lockRider: tracked('lockRider', () => undefined),
      lockOccurrence: tracked('lockOccurrence', () => undefined),
      placesTaken: tracked('placesTaken', () => new Map()),
      currentBookingsOf: tracked('currentBookingsOf', () => []),
      openSwapsNotBy: tracked('openSwapsNotBy', () => []),
      // Spec 0049: the rider's own Offline records; none unless a test gives some.
      ownOfflineRecords: tracked('ownOfflineRecords', () => []),
      findBooking: tracked('findBooking', () => booking()),
      overlapping: tracked('overlapping', () => null),
      alreadyBooked: tracked('alreadyBooked', () => false),
      countBooked: tracked('countBooked', () => 0),
      createBooking: tracked('createBooking', (_tx, data) => ({ id: 'booking-new', ...(data as object) })),
      updateIf: tracked('updateIf', () => true),
      event: tracked('event', () => undefined),
    } as unknown as { [K in keyof ShiftBookingRepository]: jest.Mock }
    slots = {
      list: tracked('slots.list', () => [friSlot]),
      findById: tracked('slots.findById', () => ({ ...friSlot })),
    }
    instanceConfig = {
      getShiftsEnabled: jest.fn().mockResolvedValue(true),
      getShiftDropNoticeHours: jest.fn().mockResolvedValue(12),
    }
    // Spec 0111: no date differs from the weekly slot unless a test says so.
    dateChanges = { find: jest.fn().mockResolvedValue(null), onDates: jest.fn().mockResolvedValue(new Map()) }
    service = new ShiftBookingService(
      bookings as unknown as ShiftBookingRepository,
      slots as unknown as ShiftSlotRepository,
      { instanceConfig } as unknown as ConfigDomainService,
      dateChanges as unknown as ShiftDateChangeRepository
    )
  })

  async function refusal(promise: Promise<unknown>): Promise<{ type: unknown; message: string }> {
    try {
      await promise
    } catch (error) {
      return { type: (error as object).constructor, message: (error as Error).message }
    }
    throw new Error('expected a refusal')
  }

  describe('AC-1: Shifts off', () => {
    const methods: Array<[string, (s: ShiftBookingService) => Promise<unknown>]> = [
      ['schedule', (s) => s.schedule(RIDER, now)],
      ['book', (s) => s.book(RIDER, 'slot-fri', '2026-11-06', now)],
      ['drop', (s) => s.drop(RIDER, 'booking-1', now)],
      ['offerSwap', (s) => s.offerSwap(RIDER, 'booking-1', now)],
      ['withdrawSwap', (s) => s.withdrawSwap(RIDER, 'booking-1', now)],
      ['take', (s) => s.take(RIDER, 'booking-1', now)],
    ]

    it.each(methods)('%s answers 409 "Shifts are off." and reads or writes nothing', async (_name, call) => {
      instanceConfig.getShiftsEnabled.mockResolvedValue(false)
      const result = await refusal(call(service))
      expect(result).toEqual({ type: ConflictException, message: 'Shifts are off.' })
      expect(calls).toEqual([])
    })

    it("the sentence is the spec's", () => {
      expect(SHIFT_SENTENCES.off).toBe('Shifts are off.')
    })
  })

  // Spec 0049 (AC-5, cross check 4, decision 79.4): the rider's own Offline records ride on the schedule.
  describe('spec 0049: offlineRecords on the schedule', () => {
    // Offline at 21:10 Athens on Fri 20 Nov, in a 20:00 to 24:00 shift (Athens is UTC+2 in November).
    function ownRecord(overrides: Record<string, unknown> = {}) {
      return {
        id: 'event-1',
        offlineAt: new Date('2026-11-20T19:10:00.000Z'),
        cause: 'RIDER',
        shiftStartsAt: new Date('2026-11-20T18:00:00.000Z'),
        shiftEndsAt: new Date('2026-11-20T22:00:00.000Z'),
        shiftDate: '2026-11-20',
        ...overrides,
      }
    }
    const at = new Date('2026-11-21T10:00:00.000Z')
    const RECORD_KEYS = ['id', 'messageCode', 'messageParams', 'noEffect', 'noEffectCode', 'offlineAt', 'sentence']
    const PARAM_KEYS = ['cause', 'endTime', 'offlineAt', 'shiftStartsAt', 'startTime']

    it('is an empty list when the rider has none', async () => {
      const result = await service.schedule(RIDER, at)
      expect(result.offlineRecords).toEqual([])
    })

    it("asks only for the asking rider's own records, of the last 7 days", async () => {
      await service.schedule(RIDER, at)
      expect(bookings.ownOfflineRecords).toHaveBeenCalledTimes(1)
      expect(bookings.ownOfflineRecords).toHaveBeenCalledWith(RIDER, new Date('2026-11-14T10:00:00.000Z'))
    })

    it('each record is exactly id, offlineAt, the two sentences and their codes and values', async () => {
      bookings.ownOfflineRecords.mockResolvedValue([ownRecord()])
      const result = await service.schedule(RIDER, at)
      expect(result.offlineRecords).toEqual([
        {
          id: 'event-1',
          offlineAt: new Date('2026-11-20T19:10:00.000Z'),
          sentence:
            'You went Offline at 21:10 during your shift on Fri 20 Nov, 20:00 to 24:00: you switched to Offline.',
          messageCode: 'SHIFT_WENT_OFFLINE',
          // Only the rider's own times and cause (spec 0049, cross check 4).
          messageParams: {
            offlineAt: '2026-11-20T19:10:00.000Z',
            shiftStartsAt: '2026-11-20T18:00:00.000Z',
            startTime: '20:00',
            endTime: '24:00',
            cause: 'RIDER',
          },
          noEffect: 'This changes nothing about your offers or pay.',
          noEffectCode: 'SHIFT_OFFLINE_NO_EFFECT',
        },
      ])
      expect(Object.keys(result.offlineRecords[0]!).sort()).toEqual(RECORD_KEYS)
    })

    it('never passes on another rider, a swap, an admin or the follow up, even if the repository row held them', async () => {
      bookings.ownOfflineRecords.mockResolvedValue([
        ownRecord({
          otherCourierId: 'x-other',
          courierId: 'x-courier',
          adminUserId: 'x-admin',
          followedUpAt: new Date('2026-11-21T08:00:00.000Z'),
          followedUpByUserId: 'x-followed',
          followedUpByEmail: 'x-admin@example.org',
          shiftBookingId: 'x-booking',
        }),
      ])
      const result = await service.schedule(RIDER, at)
      expect(Object.keys(result.offlineRecords[0]!).sort()).toEqual(RECORD_KEYS)
      expect(Object.keys(result.offlineRecords[0]!.messageParams).sort()).toEqual(PARAM_KEYS)
      expect(JSON.stringify(result.offlineRecords)).not.toMatch(/x-|followedUp|otherCourierId/)
    })

    it.each([
      ['RIDER', 'you switched to Offline'],
      ['ADMIN', 'an admin set you Offline'],
      ['CUT_OFF', 'your sessions were ended by a password change'],
      ['LAST_CALL_ACCEPTED', 'you went Offline after your Last Call job'],
      ['SYSTEM_START', 'the system set you Offline'],
    ])('the sentence says the cause %s in plain words', async (cause, words) => {
      bookings.ownOfflineRecords.mockResolvedValue([ownRecord({ cause })])
      const result = await service.schedule(RIDER, at)
      const sentence = result.offlineRecords[0]!.sentence
      expect(sentence).toBe(`You went Offline at 21:10 during your shift on Fri 20 Nov, 20:00 to 24:00: ${words}.`)
      // Plain words, never the stored code.
      expect(sentence).not.toContain(cause)
    })

    it.each(Object.values(EnumCourierStatusChangeCause))(
      'row 387: cause %s is sent as a code with the cause among its values, both sentences kept',
      async (cause) => {
        bookings.ownOfflineRecords.mockResolvedValue([ownRecord({ cause })])
        const [record] = (await service.schedule(RIDER, at)).offlineRecords
        expect(record!.messageCode).toBe('SHIFT_WENT_OFFLINE')
        expect(Object.keys(record!.messageParams).sort()).toEqual(PARAM_KEYS)
        expect(record!.messageParams.cause).toBe(cause)
        expect(record!.noEffectCode).toBe('SHIFT_OFFLINE_NO_EFFECT')
        expect(record!.sentence.length).toBeGreaterThan(0)
        expect(record!.noEffect).toBe('This changes nothing about your offers or pay.')
      }
    )

    it('row 387: a record with no cause takes the code without one and sends no cause', async () => {
      bookings.ownOfflineRecords.mockResolvedValue([ownRecord({ cause: null })])
      const [record] = (await service.schedule(RIDER, at)).offlineRecords
      expect(record!.messageCode).toBe('SHIFT_WENT_OFFLINE_NO_CAUSE')
      expect(Object.keys(record!.messageParams).sort()).toEqual(PARAM_KEYS.filter((key) => key !== 'cause'))
    })

    it('a record with no cause still gives the time and the shift', async () => {
      bookings.ownOfflineRecords.mockResolvedValue([ownRecord({ cause: null })])
      const result = await service.schedule(RIDER, at)
      expect(result.offlineRecords[0]!.sentence).toBe(
        'You went Offline at 21:10 during your shift on Fri 20 Nov, 20:00 to 24:00.'
      )
    })

    it('keeps the order the repository gave (newest first) and gives every record the no effect line', async () => {
      bookings.ownOfflineRecords.mockResolvedValue([
        ownRecord({ id: 'newer', offlineAt: new Date('2026-11-20T20:30:00.000Z') }),
        ownRecord({ id: 'older' }),
      ])
      const result = await service.schedule(RIDER, at)
      expect(result.offlineRecords.map((r) => r.id)).toEqual(['newer', 'older'])
      expect(result.offlineRecords[0]!.sentence).toContain('You went Offline at 22:30')
      for (const record of result.offlineRecords) {
        expect(record.noEffect).toBe('This changes nothing about your offers or pay.')
      }
    })

    it('with shifts off the schedule is refused before any record is read', async () => {
      instanceConfig.getShiftsEnabled.mockResolvedValue(false)
      await expect(service.schedule(RIDER, at)).rejects.toThrow()
      expect(bookings.ownOfflineRecords).not.toHaveBeenCalled()
    })
  })

  describe('AC-2: the schedule', () => {
    // 12:30 to 14:00 Athens on Tuesdays: 3 Nov's has not started at 12:00.
    const tueLate = { ...friSlot, id: 'slot-tue-late', weekday: 2, startMinute: 750, endMinute: 840, riderCap: 3 }
    // 10:00 to 12:00 on Tuesdays: 3 Nov's has started; 10 Nov's is listed.
    const tueEarly = { ...friSlot, id: 'slot-tue-early', weekday: 2, startMinute: 600, endMinute: 720, riderCap: 1 }
    // 12:00 exactly on Tuesdays: starts at now, so 3 Nov's counts as started.
    const tueNoon = { ...friSlot, id: 'slot-tue-noon', weekday: 2, startMinute: 720, endMinute: 780, riderCap: 1 }
    // Wednesdays to midnight: 4 and 11 Nov only (18 Nov is the 16th day).
    const wedNight = { ...friSlot, id: 'slot-wed', weekday: 3, startMinute: 1260, endMinute: 1440, riderCap: 4 }

    it('lists only current slots (list(false)), only in the 14 dates, of matching weekday, with startsAt > now, soonest first', async () => {
      slots.list.mockResolvedValue([friSlot, tueLate, tueEarly, tueNoon, wedNight])

      const result = await service.schedule(RIDER, now)

      expect(slots.list).toHaveBeenCalledWith(false)
      expect(result.occurrences.map((o) => `${o.shiftSlotId}@${o.date}`)).toEqual([
        'slot-tue-late@2026-11-03',
        'slot-wed@2026-11-04',
        'slot-fri@2026-11-06',
        'slot-tue-early@2026-11-10',
        'slot-tue-noon@2026-11-10',
        'slot-tue-late@2026-11-10',
        'slot-wed@2026-11-11',
        'slot-fri@2026-11-13',
      ])
      for (const occurrence of result.occurrences) {
        expect(occurrence.startsAt.getTime()).toBeGreaterThan(now.getTime())
      }
      expect(result.serverNow).toBe(now)
    })

    it('gives each occurrence its instants, its Athens times as text (24:00 for a midnight end), the current cap', async () => {
      slots.list.mockResolvedValue([wedNight])
      const result = await service.schedule(RIDER, now)
      expect(result.occurrences[0]).toEqual({
        shiftSlotId: 'slot-wed',
        date: '2026-11-04',
        startsAt: new Date('2026-11-04T19:00:00.000Z'),
        endsAt: new Date('2026-11-04T22:00:00.000Z'),
        startTime: '21:00',
        endTime: '24:00',
        riderCap: 4,
        placesTaken: 0,
        myBookingId: null,
        openSwap: null,
        closed: false,
        note: null,
      })
    })

    it("asks for places taken over the 14 dates, and shows each occurrence's count", async () => {
      bookings.placesTaken.mockResolvedValue(new Map([['slot-fri:2026-11-13', 2]]))
      const result = await service.schedule(RIDER, now)
      const dates = bookings.placesTaken.mock.calls[0][0] as string[]
      expect(dates).toHaveLength(14)
      expect(dates[0]).toBe('2026-11-03')
      expect(dates[13]).toBe('2026-11-16')
      expect(result.occurrences.map((o) => [o.date, o.placesTaken])).toEqual([
        ['2026-11-06', 0],
        ['2026-11-13', 2],
      ])
    })

    it("marks the asking rider's own booking (myBookingId)", async () => {
      bookings.currentBookingsOf.mockResolvedValue([booking({ id: 'mine-1' })])
      const result = await service.schedule(RIDER, now)
      expect(bookings.currentBookingsOf).toHaveBeenCalledWith(RIDER, now)
      expect(result.occurrences.find((o) => o.date === '2026-11-06')!.myBookingId).toBe('mine-1')
      expect(result.occurrences.find((o) => o.date === '2026-11-13')!.myBookingId).toBeNull()
    })

    it('shows the oldest open swap by another rider as { bookingId } only, never the giver', async () => {
      bookings.openSwapsNotBy.mockResolvedValue([
        booking({ id: 'swap-oldest', courierId: 'other-a', swapOfferedAt: new Date('2026-11-01T00:00:00.000Z') }),
        booking({ id: 'swap-newer', courierId: 'other-b', swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') }),
      ])
      const result = await service.schedule(RIDER, now)
      expect(bookings.openSwapsNotBy).toHaveBeenCalledWith(RIDER, now)
      const friday = result.occurrences.find((o) => o.date === '2026-11-06')!
      expect(friday.openSwap).toEqual({ bookingId: 'swap-oldest' })
      expect(Object.keys(friday.openSwap!)).toEqual(['bookingId'])
      expect(JSON.stringify(result.occurrences)).not.toMatch(/other-a|other-b|courierId/)
      expect(result.occurrences.find((o) => o.date === '2026-11-13')!.openSwap).toBeNull()
    })

    it('myBookings: drop deadline and its text, slotRemoved, and times from the snapshot (24:00 for a midnight end)', async () => {
      bookings.currentBookingsOf.mockResolvedValue([
        // Today 19:00 to 23:00; the slot has since been edited to other minutes, which must not show.
        booking({
          id: 'today',
          date: '2026-11-03',
          startsAt: new Date('2026-11-03T17:00:00.000Z'),
          endsAt: new Date('2026-11-03T21:00:00.000Z'),
          shiftSlot: { ...friSlot, startMinute: 600, endMinute: 660 },
        }),
        // Friday 21:00 to midnight, on a slot an admin removed.
        booking({
          id: 'removed',
          date: '2026-11-06',
          startsAt: new Date('2026-11-06T19:00:00.000Z'),
          endsAt: new Date('2026-11-06T22:00:00.000Z'),
          swapOfferedAt: new Date('2026-11-02T09:00:00.000Z'),
          shiftSlot: { ...friSlot, removedAt: new Date('2026-11-02T00:00:00.000Z') },
        }),
      ])
      const result = await service.schedule(RIDER, now)
      expect(result.myBookings).toEqual([
        {
          id: 'today',
          shiftSlotId: 'slot-fri',
          date: '2026-11-03',
          startsAt: new Date('2026-11-03T17:00:00.000Z'),
          endsAt: new Date('2026-11-03T21:00:00.000Z'),
          startTime: '19:00',
          endTime: '23:00',
          swapOfferedAt: null,
          dropUntil: new Date('2026-11-03T05:00:00.000Z'),
          dropUntilText: '07:00 today',
          slotRemoved: false,
          dateClosed: false,
          dateNote: null,
        },
        {
          id: 'removed',
          shiftSlotId: 'slot-fri',
          date: '2026-11-06',
          startsAt: new Date('2026-11-06T19:00:00.000Z'),
          endsAt: new Date('2026-11-06T22:00:00.000Z'),
          startTime: '21:00',
          endTime: '24:00',
          swapOfferedAt: new Date('2026-11-02T09:00:00.000Z'),
          dropUntil: new Date('2026-11-06T07:00:00.000Z'),
          dropUntilText: 'Fri 6 Nov, 09:00',
          slotRemoved: true,
          dateClosed: false,
          dateNote: null,
        },
      ])
    })

    it('reads a booking that starts at midnight as 00:00, not 24:00', async () => {
      bookings.currentBookingsOf.mockResolvedValue([
        booking({
          date: '2026-11-07',
          startsAt: new Date('2026-11-06T22:00:00.000Z'),
          endsAt: new Date('2026-11-07T02:00:00.000Z'),
        }),
      ])
      const mine = (await service.schedule(RIDER, now)).myBookings[0]!
      expect(mine.startTime).toBe('00:00')
      expect(mine.endTime).toBe('04:00')
    })

    describe('the clock change days (row 78 review)', () => {
      const sunday = (id: string, startMinute: number, endMinute: number) => ({
        ...friSlot,
        id,
        weekday: 7,
        startMinute,
        endMinute,
      })

      it('spring forward: an occurrence that comes out empty or backwards is left off; times come from the instants', async () => {
        // 20 Mar 2027: the window holds Sundays 21 and 28 Mar; summer time starts 28 Mar at 03:00 (to 04:00).
        const before = new Date('2027-03-20T10:00:00.000Z')
        slots.list.mockResolvedValue([
          sunday('empty', 180, 240), // 03:00 to 04:00
          sunday('backwards', 210, 240), // 03:30 to 04:00
          sunday('across', 210, 300), // 03:30 to 05:00
          sunday('evening', 1140, 1380), // 19:00 to 23:00
        ])
        const result = await service.schedule(RIDER, before)
        const listed = result.occurrences.map((o) => `${o.shiftSlotId}@${o.date} ${o.startTime}-${o.endTime}`)
        expect(listed).toEqual([
          'empty@2027-03-21 03:00-04:00',
          'backwards@2027-03-21 03:30-04:00',
          'across@2027-03-21 03:30-05:00',
          'evening@2027-03-21 19:00-23:00',
          // 28 Mar: 03:30 does not exist, so the 03:30 slot starts at 04:30, as its instant does.
          'across@2027-03-28 04:30-05:00',
          'evening@2027-03-28 19:00-23:00',
        ])
        const across = result.occurrences.find((o) => o.shiftSlotId === 'across' && o.date === '2027-03-28')!
        expect(across.startsAt.toISOString()).toBe('2027-03-28T01:30:00.000Z')
        expect(across.endsAt.toISOString()).toBe('2027-03-28T02:00:00.000Z')
        for (const occurrence of result.occurrences) {
          expect(occurrence.endsAt.getTime()).toBeGreaterThan(occurrence.startsAt.getTime())
        }
      })

      it('a 03:30 slot on 28 Mar 2027 that would end before it starts is not listed', async () => {
        slots.list.mockResolvedValue([sunday('backwards', 210, 240)])
        const result = await service.schedule(RIDER, new Date('2027-03-27T10:00:00.000Z'))
        expect(result.occurrences.filter((o) => o.date === '2027-03-28')).toEqual([])
      })

      it("an occurrence's text and a booking's text of the same instants agree", async () => {
        const before = new Date('2027-03-20T10:00:00.000Z')
        slots.list.mockResolvedValue([sunday('across', 210, 300)])
        bookings.currentBookingsOf.mockResolvedValue([
          booking({
            id: 'mine-across',
            shiftSlotId: 'across',
            date: '2027-03-28',
            startsAt: new Date('2027-03-28T01:30:00.000Z'),
            endsAt: new Date('2027-03-28T02:00:00.000Z'),
          }),
        ])
        const result = await service.schedule(RIDER, before)
        const occurrence = result.occurrences.find((o) => o.date === '2027-03-28')!
        const mine = result.myBookings[0]!
        expect([occurrence.startTime, occurrence.endTime]).toEqual([mine.startTime, mine.endTime])
        expect(occurrence.myBookingId).toBe('mine-across')
      })

      it('fall back: the repeated 03:30 is listed once, at its winter time instant', async () => {
        slots.list.mockResolvedValue([sunday('night', 120, 300)]) // 02:00 to 05:00
        const result = await service.schedule(RIDER, new Date('2026-10-20T10:00:00.000Z'))
        const night = result.occurrences.find((o) => o.date === '2026-10-25')!
        expect([night.startTime, night.endTime]).toEqual(['02:00', '05:00'])
        // Four hours long that night.
        expect(night.endsAt.getTime() - night.startsAt.getTime()).toBe(4 * 3600_000)
      })
    })

    it("the drop deadline follows the co-op's notice hours", async () => {
      instanceConfig.getShiftDropNoticeHours.mockResolvedValue(24)
      bookings.currentBookingsOf.mockResolvedValue([booking()])
      const mine = (await service.schedule(RIDER, now)).myBookings[0]!
      expect(mine.dropUntil).toEqual(new Date('2026-11-05T17:00:00.000Z'))
      expect(mine.dropUntilText).toBe('Thu 5 Nov, 19:00')
    })
  })

  describe('AC-3, AC-6, AC-7: book', () => {
    const book = (date = '2026-11-06', slotId = 'slot-fri', at = now) => service.book(RIDER, slotId, date, at)

    it('reads the slot before the transaction, then inside it takes the rider lock, then the occurrence lock, before any read or write', async () => {
      await book()
      expect(bookings.lockRider).toHaveBeenCalledWith(tx, RIDER)
      expect(bookings.lockOccurrence).toHaveBeenCalledWith(tx, 'slot-fri', '2026-11-06')
      // Row 78 review: the slot is read before the transaction, so a queue at the locks holds only its connection.
      expect(calls.indexOf('slots.findById')).toBeGreaterThanOrEqual(0)
      expect(calls.indexOf('slots.findById')).toBeLessThan(calls.indexOf('transaction'))
      const inTx = calls.slice(calls.indexOf('transaction'))
      expect(inTx.slice(0, 3)).toEqual(['transaction', 'lockRider', 'lockOccurrence'])
      for (const step of ['alreadyBooked', 'countBooked', 'overlapping', 'createBooking']) {
        expect(inTx.indexOf(step)).toBeGreaterThan(inTx.indexOf('lockOccurrence'))
      }
    })

    it('a refusal decided from the slot (not on the schedule, started) takes no lock and opens no transaction', async () => {
      slots.findById.mockResolvedValue(null)
      expect((await refusal(book())).type).toBe(NotFoundException)
      slots.findById.mockResolvedValue({ ...friSlot, weekday: 2, startMinute: 600, endMinute: 720 })
      expect((await refusal(book('2026-11-03'))).type).toBe(ConflictException)
      expect(bookings.transaction).not.toHaveBeenCalled()
      expect(bookings.lockRider).not.toHaveBeenCalled()
      expect(bookings.lockOccurrence).not.toHaveBeenCalled()
    })

    it('refuses an occurrence that comes out empty or backwards on the spring forward night with the started sentence', async () => {
      // A week before 28 Mar 2027 (summer time starts 03:00, which becomes 04:00).
      const before = new Date('2027-03-20T10:00:00.000Z')
      for (const [startMinute, endMinute] of [
        [180, 240], // 03:00 to 04:00: both are 04:00, empty
        [210, 240], // 03:30 to 04:00: 04:30 to 04:00, backwards
      ]) {
        slots.findById.mockResolvedValue({ ...friSlot, weekday: 7, startMinute, endMinute })
        expect(await refusal(book('2027-03-28', 'slot-fri', before))).toEqual({
          type: ConflictException,
          message: 'This shift has already started.',
        })
      }
      expect(bookings.transaction).not.toHaveBeenCalled()
      expect(bookings.createBooking).not.toHaveBeenCalled()
      // The same 03:00 to 04:00 slot a week earlier is an ordinary hour.
      slots.findById.mockResolvedValue({ ...friSlot, weekday: 7, startMinute: 180, endMinute: 240 })
      await book('2027-03-21', 'slot-fri', before)
      expect(bookings.createBooking).toHaveBeenCalledTimes(1)
    })

    it('stores the snapshot (slot, date, instants, cap in force) and writes BOOKED in the same transaction', async () => {
      slots.findById.mockResolvedValue({ ...friSlot, riderCap: 5 })
      bookings.countBooked.mockResolvedValue(4)
      await book()
      expect(bookings.createBooking).toHaveBeenCalledTimes(1)
      expect(bookings.createBooking).toHaveBeenCalledWith(
        tx,
        {
          shiftSlotId: 'slot-fri',
          courierId: RIDER,
          date: '2026-11-06',
          startsAt: new Date('2026-11-06T17:00:00.000Z'),
          endsAt: new Date('2026-11-06T21:00:00.000Z'),
          capAtBooking: 5,
        },
        { otherCourierId: null }
      )
      expect(bookings.countBooked).toHaveBeenCalledWith(tx, 'slot-fri', '2026-11-06')
      expect(bookings.alreadyBooked).toHaveBeenCalledWith(tx, RIDER, 'slot-fri', '2026-11-06')
      expect(bookings.overlapping).toHaveBeenCalledWith(
        tx,
        RIDER,
        new Date('2026-11-06T17:00:00.000Z'),
        new Date('2026-11-06T21:00:00.000Z')
      )
    })

    it('answers the new booking as the rider reads it', async () => {
      bookings.findBooking.mockResolvedValue(booking({ id: 'booking-new' }))
      const result = await book()
      expect(bookings.findBooking).toHaveBeenLastCalledWith('booking-new')
      expect(result.id).toBe('booking-new')
      expect(result.startTime).toBe('19:00')
      expect(result.dropUntilText).toBe('Fri 6 Nov, 07:00')
    })

    describe('404 "This shift is not on the schedule."', () => {
      it.each([
        ['an unknown slot', () => slots.findById.mockResolvedValue(null), '2026-11-06'],
        [
          'a removed slot',
          () => slots.findById.mockResolvedValue({ ...friSlot, removedAt: new Date('2026-11-02T00:00:00.000Z') }),
          '2026-11-06',
        ],
        ['a Friday after the window (20 Nov)', () => undefined, '2026-11-20'],
        [
          'the 15th date (17 Nov, a Tuesday)',
          () => slots.findById.mockResolvedValue({ ...friSlot, weekday: 2 }),
          '2026-11-17',
        ],
        ['a Friday before today (30 Oct)', () => undefined, '2026-10-30'],
        [
          'yesterday (2 Nov, a Monday)',
          () => slots.findById.mockResolvedValue({ ...friSlot, weekday: 1, startMinute: 1380, endMinute: 1440 }),
          '2026-11-02',
        ],
        ['the wrong weekday (a Thursday for a Friday slot)', () => undefined, '2026-11-05'],
      ])('%s', async (_case, arrange, date) => {
        arrange()
        expect(await refusal(book(date))).toEqual({
          type: NotFoundException,
          message: 'This shift is not on the schedule.',
        })
        expect(bookings.createBooking).not.toHaveBeenCalled()
      })

      it('the 14th date (16 Nov, a Monday) is still in the window', async () => {
        slots.findById.mockResolvedValue({ ...friSlot, weekday: 1 })
        await book('2026-11-16')
        expect(bookings.createBooking).toHaveBeenCalled()
      })
    })

    it('409 "This shift has already started." for an occurrence starting before now or at now', async () => {
      // A Tuesday slot at 10:00 Athens: 3 Nov's started two hours ago.
      slots.findById.mockResolvedValue({ ...friSlot, weekday: 2, startMinute: 600, endMinute: 720 })
      expect(await refusal(book('2026-11-03'))).toEqual({
        type: ConflictException,
        message: 'This shift has already started.',
      })
      // 12:00 Athens is now exactly.
      slots.findById.mockResolvedValue({ ...friSlot, weekday: 2, startMinute: 720, endMinute: 780 })
      expect(await refusal(book('2026-11-03'))).toEqual({
        type: ConflictException,
        message: 'This shift has already started.',
      })
      // One minute later it has not.
      slots.findById.mockResolvedValue({ ...friSlot, weekday: 2, startMinute: 721, endMinute: 780 })
      await book('2026-11-03')
      expect(bookings.createBooking).toHaveBeenCalledTimes(1)
    })

    it('409 "You already booked this shift."', async () => {
      bookings.alreadyBooked.mockResolvedValue(true)
      expect(await refusal(book())).toEqual({ type: ConflictException, message: 'You already booked this shift.' })
      expect(bookings.createBooking).not.toHaveBeenCalled()
    })

    it('409 "This shift just filled up." when the BOOKED count reaches the current cap', async () => {
      bookings.countBooked.mockResolvedValue(2)
      expect(await refusal(book())).toEqual({ type: ConflictException, message: 'This shift just filled up.' })
      bookings.countBooked.mockResolvedValue(3)
      expect(await refusal(book())).toEqual({ type: ConflictException, message: 'This shift just filled up.' })
      expect(bookings.createBooking).not.toHaveBeenCalled()
    })

    it('books the last place: count one below the cap', async () => {
      bookings.countBooked.mockResolvedValue(1)
      await book()
      expect(bookings.createBooking).toHaveBeenCalledTimes(1)
    })

    it("checks against the slot's current cap, not any booking's capAtBooking (lowered cap refuses)", async () => {
      slots.findById.mockResolvedValue({ ...friSlot, riderCap: 1 })
      bookings.countBooked.mockResolvedValue(1)
      expect(await refusal(book())).toEqual({ type: ConflictException, message: 'This shift just filled up.' })
    })

    it('409 "You already have a shift at that time." on an overlap', async () => {
      bookings.overlapping.mockResolvedValue(booking({ id: 'other' }))
      expect(await refusal(book())).toEqual({
        type: ConflictException,
        message: 'You already have a shift at that time.',
      })
      expect(bookings.createBooking).not.toHaveBeenCalled()
    })
  })

  describe('AC-4, AC-7: drop', () => {
    // Friday 6 Nov 19:00 Athens; with 12 h notice the deadline is 07:00 that day (05:00 UTC).
    const deadline = new Date('2026-11-06T05:00:00.000Z')

    it("404 for another rider's booking or an unknown id", async () => {
      bookings.findBooking.mockResolvedValue(booking({ courierId: 'someone-else' }))
      expect(await refusal(service.drop(RIDER, 'booking-1', now))).toEqual({
        type: NotFoundException,
        message: 'This shift is not on the schedule.',
      })
      bookings.findBooking.mockResolvedValue(null)
      expect(await refusal(service.drop(RIDER, 'nope', now))).toEqual({
        type: NotFoundException,
        message: 'This shift is not on the schedule.',
      })
      expect(bookings.updateIf).not.toHaveBeenCalled()
    })

    it.each([EnumShiftBookingStatus.DROPPED, EnumShiftBookingStatus.SWAPPED_AWAY])(
      '409 "This booking is no longer yours to change." when %s',
      async (status) => {
        bookings.findBooking.mockResolvedValue(booking({ status }))
        expect(await refusal(service.drop(RIDER, 'booking-1', now))).toEqual({
          type: ConflictException,
          message: 'This booking is no longer yours to change.',
        })
        expect(bookings.updateIf).not.toHaveBeenCalled()
      }
    )

    it('is allowed at exactly the deadline', async () => {
      await service.drop(RIDER, 'booking-1', deadline)
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)
    })

    it('is refused 1 ms after the deadline, with the sentence naming until when and the swap', async () => {
      const late = new Date(deadline.getTime() + 1)
      expect(await refusal(service.drop(RIDER, 'booking-1', late))).toEqual({
        type: ConflictException,
        message:
          'This shift can no longer be dropped. You could drop it until 07:00 today; you can still offer it as a swap.',
      })
      expect(bookings.updateIf).not.toHaveBeenCalled()
      expect(bookings.event).not.toHaveBeenCalled()
    })

    it('words a deadline earlier today as "HH:mm today" and one on an earlier day by its date', async () => {
      // 26 h notice: the deadline is Thursday 5 Nov, 17:00 Athens (15:00 UTC).
      instanceConfig.getShiftDropNoticeHours.mockResolvedValue(26)
      // Asked on Thursday at 18:00 Athens.
      expect((await refusal(service.drop(RIDER, 'booking-1', new Date('2026-11-05T16:00:00.000Z')))).message).toBe(
        'This shift can no longer be dropped. You could drop it until 17:00 today; you can still offer it as a swap.'
      )
      // Asked on Friday at 08:00 Athens.
      expect((await refusal(service.drop(RIDER, 'booking-1', new Date('2026-11-06T06:00:00.000Z')))).message).toBe(
        'This shift can no longer be dropped. You could drop it until Thu 5 Nov, 17:00; you can still offer it as a swap.'
      )
      // On Wednesday the deadline is ahead: the drop goes through.
      await service.drop(RIDER, 'booking-1', new Date('2026-11-04T16:00:00.000Z'))
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)
    })

    it('is a conditional write on (id, rider, BOOKED) that ends the booking and clears any swap offer', async () => {
      bookings.findBooking.mockResolvedValue(booking({ swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') }))
      await service.drop(RIDER, 'booking-1', now)
      expect(bookings.updateIf).toHaveBeenCalledWith(
        tx,
        { id: 'booking-1', courierId: RIDER, status: EnumShiftBookingStatus.BOOKED },
        { status: EnumShiftBookingStatus.DROPPED, endedAt: now, swapOfferedAt: null }
      )
    })

    it('writes one DROPPED event in the same transaction', async () => {
      bookings.findBooking.mockResolvedValue(booking({ swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') }))
      await service.drop(RIDER, 'booking-1', now)
      expect(bookings.event).toHaveBeenCalledTimes(1)
      expect(bookings.event).toHaveBeenCalledWith(tx, 'booking-1', EnumShiftBookingEventType.DROPPED, RIDER)
      expect(calls.indexOf('event')).toBeGreaterThan(calls.indexOf('updateIf'))
    })

    it('409 "This booking is no longer yours to change." on a lost write, with no event', async () => {
      bookings.updateIf.mockResolvedValue(false)
      expect(await refusal(service.drop(RIDER, 'booking-1', now))).toEqual({
        type: ConflictException,
        message: 'This booking is no longer yours to change.',
      })
      expect(bookings.event).not.toHaveBeenCalled()
    })

    it("a removed slot's booking can still be dropped", async () => {
      bookings.findBooking.mockResolvedValue(
        booking({ shiftSlot: { ...friSlot, removedAt: new Date('2026-11-02T00:00:00.000Z') } })
      )
      const result = await service.drop(RIDER, 'booking-1', now)
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)
      expect(result.slotRemoved).toBe(true)
    })
  })

  describe('AC-5, AC-7: offerSwap', () => {
    it('409 "This shift has already started." at or after the start', async () => {
      bookings.findBooking.mockResolvedValue(booking({ startsAt: now }))
      expect(await refusal(service.offerSwap(RIDER, 'booking-1', now))).toEqual({
        type: ConflictException,
        message: 'This shift has already started.',
      })
      expect(bookings.updateIf).not.toHaveBeenCalled()
    })

    it('is allowed after the drop notice, until the start', async () => {
      await service.offerSwap(RIDER, 'booking-1', new Date('2026-11-06T16:59:59.999Z'))
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)
    })

    it('409 "This slot was removed. You can still drop it." on a removed slot', async () => {
      bookings.findBooking.mockResolvedValue(
        booking({ shiftSlot: { ...friSlot, removedAt: new Date('2026-11-02T00:00:00.000Z') } })
      )
      expect(await refusal(service.offerSwap(RIDER, 'booking-1', now))).toEqual({
        type: ConflictException,
        message: 'This slot was removed. You can still drop it.',
      })
      expect(bookings.updateIf).not.toHaveBeenCalled()
    })

    it("404 for another rider's booking", async () => {
      bookings.findBooking.mockResolvedValue(booking({ courierId: 'someone-else' }))
      expect((await refusal(service.offerSwap(RIDER, 'booking-1', now))).type).toBe(NotFoundException)
    })

    it('an already offered booking is a no op: no write, no event, the booking answered', async () => {
      bookings.findBooking.mockResolvedValue(booking({ swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') }))
      const result = await service.offerSwap(RIDER, 'booking-1', now)
      expect(bookings.transaction).not.toHaveBeenCalled()
      expect(bookings.updateIf).not.toHaveBeenCalled()
      expect(bookings.event).not.toHaveBeenCalled()
      expect(result.swapOfferedAt).toEqual(new Date('2026-11-02T00:00:00.000Z'))
    })

    it('is a conditional write on (id, rider, BOOKED, not offered) and writes SWAP_OFFERED', async () => {
      await service.offerSwap(RIDER, 'booking-1', now)
      expect(bookings.updateIf).toHaveBeenCalledWith(
        tx,
        { id: 'booking-1', courierId: RIDER, status: EnumShiftBookingStatus.BOOKED, swapOfferedAt: null },
        { swapOfferedAt: now }
      )
      expect(bookings.event).toHaveBeenCalledWith(tx, 'booking-1', EnumShiftBookingEventType.SWAP_OFFERED, RIDER)
    })

    it('409 on a lost write, with no event', async () => {
      bookings.updateIf.mockResolvedValue(false)
      expect(await refusal(service.offerSwap(RIDER, 'booking-1', now))).toEqual({
        type: ConflictException,
        message: 'This booking is no longer yours to change.',
      })
      expect(bookings.event).not.toHaveBeenCalled()
    })
  })

  describe('AC-5, AC-7: withdrawSwap', () => {
    const offered = () => booking({ swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') })

    it('nothing offered is a no op: no write, no event', async () => {
      await service.withdrawSwap(RIDER, 'booking-1', now)
      expect(bookings.transaction).not.toHaveBeenCalled()
      expect(bookings.updateIf).not.toHaveBeenCalled()
      expect(bookings.event).not.toHaveBeenCalled()
    })

    it('is a conditional write on (id, rider, BOOKED, offered) and writes SWAP_WITHDRAWN', async () => {
      bookings.findBooking.mockResolvedValue(offered())
      await service.withdrawSwap(RIDER, 'booking-1', now)
      expect(bookings.updateIf).toHaveBeenCalledWith(
        tx,
        { id: 'booking-1', courierId: RIDER, status: EnumShiftBookingStatus.BOOKED, swapOfferedAt: { not: null } },
        { swapOfferedAt: null }
      )
      expect(bookings.event).toHaveBeenCalledWith(tx, 'booking-1', EnumShiftBookingEventType.SWAP_WITHDRAWN, RIDER)
    })

    it('409 "This booking is no longer yours to change." when the swap was taken in between', async () => {
      bookings.findBooking.mockResolvedValue(offered())
      bookings.updateIf.mockResolvedValue(false)
      expect(await refusal(service.withdrawSwap(RIDER, 'booking-1', now))).toEqual({
        type: ConflictException,
        message: 'This booking is no longer yours to change.',
      })
      expect(bookings.event).not.toHaveBeenCalled()
    })

    it("a removed slot's open offer can still be withdrawn", async () => {
      bookings.findBooking.mockResolvedValue(
        booking({
          swapOfferedAt: new Date('2026-11-02T00:00:00.000Z'),
          shiftSlot: { ...friSlot, removedAt: new Date('2026-11-02T00:00:00.000Z') },
        })
      )
      await service.withdrawSwap(RIDER, 'booking-1', now)
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)
    })

    it("404 for another rider's booking", async () => {
      bookings.findBooking.mockResolvedValue(booking({ courierId: 'someone-else', swapOfferedAt: now }))
      expect((await refusal(service.withdrawSwap(RIDER, 'booking-1', now))).type).toBe(NotFoundException)
      expect(bookings.updateIf).not.toHaveBeenCalled()
    })
  })

  describe('AC-5, AC-6, AC-7, AC-11: take', () => {
    const openSwap = (overrides: Record<string, unknown> = {}) =>
      booking({
        id: 'swap-1',
        courierId: GIVER,
        capAtBooking: 3,
        swapOfferedAt: new Date('2026-11-02T00:00:00.000Z'),
        ...overrides,
      })

    beforeEach(() => {
      bookings.findBooking.mockImplementation((id: string) =>
        Promise.resolve(id === 'swap-1' ? openSwap() : booking({ id, courierId: RIDER }))
      )
    })

    it.each([
      ['an unknown booking', null],
      ['a booking with no open offer', 'no-offer'],
      ['an ended booking', 'ended'],
    ])('404 "No open swap here." for %s', async (_case, kind) => {
      bookings.findBooking.mockResolvedValue(
        kind === null
          ? null
          : kind === 'no-offer'
          ? openSwap({ swapOfferedAt: null })
          : openSwap({ status: EnumShiftBookingStatus.SWAPPED_AWAY })
      )
      expect(await refusal(service.take(RIDER, 'swap-1', now))).toEqual({
        type: NotFoundException,
        message: 'No open swap here.',
      })
      expect(bookings.transaction).not.toHaveBeenCalled()
    })

    it('409 "You can\'t take your own swap."', async () => {
      bookings.findBooking.mockResolvedValue(openSwap({ courierId: RIDER }))
      expect(await refusal(service.take(RIDER, 'swap-1', now))).toEqual({
        type: ConflictException,
        message: "You can't take your own swap.",
      })
      expect(bookings.transaction).not.toHaveBeenCalled()
    })

    it('409 "This shift has already started." at the start', async () => {
      bookings.findBooking.mockResolvedValue(openSwap({ startsAt: now }))
      expect(await refusal(service.take(RIDER, 'swap-1', now))).toEqual({
        type: ConflictException,
        message: 'This shift has already started.',
      })
      expect(bookings.transaction).not.toHaveBeenCalled()
    })

    it("takes the taker's rider lock, then the occurrence lock, before the overlap check and the writes", async () => {
      await service.take(RIDER, 'swap-1', now)
      expect(bookings.lockRider).toHaveBeenCalledWith(tx, RIDER)
      expect(bookings.lockOccurrence).toHaveBeenCalledWith(tx, 'slot-fri', '2026-11-06')
      const inTx = calls.slice(calls.indexOf('transaction'))
      expect(inTx.slice(0, 3)).toEqual(['transaction', 'lockRider', 'lockOccurrence'])
      expect(inTx.indexOf('alreadyBooked')).toBeGreaterThan(inTx.indexOf('lockOccurrence'))
      expect(inTx.indexOf('overlapping')).toBeGreaterThan(inTx.indexOf('alreadyBooked'))
      expect(inTx.indexOf('updateIf')).toBeGreaterThan(inTx.indexOf('lockOccurrence'))
    })

    it('409 "You already booked this shift." when the taker already holds this occurrence (checked under the locks)', async () => {
      bookings.alreadyBooked.mockResolvedValue(true)
      expect(await refusal(service.take(RIDER, 'swap-1', now))).toEqual({
        type: ConflictException,
        message: 'You already booked this shift.',
      })
      expect(bookings.alreadyBooked).toHaveBeenCalledWith(tx, RIDER, 'slot-fri', '2026-11-06')
      expect(bookings.updateIf).not.toHaveBeenCalled()
      expect(bookings.event).not.toHaveBeenCalled()
      expect(bookings.createBooking).not.toHaveBeenCalled()
    })

    it("already booked wins even when the taker's own booking no longer overlaps (an admin moved the slot)", async () => {
      bookings.alreadyBooked.mockResolvedValue(true)
      bookings.overlapping.mockResolvedValue(null)
      expect((await refusal(service.take(RIDER, 'swap-1', now))).message).toBe('You already booked this shift.')
    })

    it('409 "You already have a shift at that time." on an overlap with the swap\'s snapshot times', async () => {
      bookings.overlapping.mockResolvedValue(booking({ id: 'mine' }))
      expect(await refusal(service.take(RIDER, 'swap-1', now))).toEqual({
        type: ConflictException,
        message: 'You already have a shift at that time.',
      })
      expect(bookings.overlapping).toHaveBeenCalledWith(
        tx,
        RIDER,
        new Date('2026-11-06T17:00:00.000Z'),
        new Date('2026-11-06T21:00:00.000Z')
      )
      expect(bookings.updateIf).not.toHaveBeenCalled()
      expect(bookings.createBooking).not.toHaveBeenCalled()
    })

    it("ends the giver's booking with a conditional write (BOOKED and still offered) as SWAPPED_AWAY", async () => {
      await service.take(RIDER, 'swap-1', now)
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)
      expect(bookings.updateIf).toHaveBeenCalledWith(
        tx,
        { id: 'swap-1', status: EnumShiftBookingStatus.BOOKED, swapOfferedAt: { not: null } },
        { status: EnumShiftBookingStatus.SWAPPED_AWAY, endedAt: now, swapOfferedAt: null }
      )
    })

    it('409 "This swap was just taken." on a miss, with no event and no new booking', async () => {
      bookings.updateIf.mockResolvedValue(false)
      expect(await refusal(service.take(RIDER, 'swap-1', now))).toEqual({
        type: ConflictException,
        message: 'This swap was just taken.',
      })
      expect(bookings.event).not.toHaveBeenCalled()
      expect(bookings.createBooking).not.toHaveBeenCalled()
    })

    it("records SWAP_TAKEN on the giver's booking, by the giver, with otherCourierId = the taker", async () => {
      await service.take(RIDER, 'swap-1', now)
      expect(bookings.event).toHaveBeenCalledTimes(1)
      expect(bookings.event).toHaveBeenCalledWith(tx, 'swap-1', EnumShiftBookingEventType.SWAP_TAKEN, GIVER, RIDER)
    })

    it("creates the taker's booking from the giver's snapshot, never from the slot (even if the slot changed), with BOOKED and otherCourierId = the giver", async () => {
      // The slot was edited since: other minutes and another cap. The taker must still get the snapshot.
      slots.findById.mockResolvedValue({ ...friSlot, startMinute: 600, endMinute: 900, riderCap: 9 })
      slots.list.mockResolvedValue([{ ...friSlot, startMinute: 600, endMinute: 900, riderCap: 9 }])
      await service.take(RIDER, 'swap-1', now)
      expect(bookings.createBooking).toHaveBeenCalledWith(
        tx,
        {
          shiftSlotId: 'slot-fri',
          courierId: RIDER,
          date: '2026-11-06',
          startsAt: new Date('2026-11-06T17:00:00.000Z'),
          endsAt: new Date('2026-11-06T21:00:00.000Z'),
          capAtBooking: 3,
        },
        { otherCourierId: GIVER }
      )
      expect(calls.indexOf('createBooking')).toBeGreaterThan(calls.indexOf('event'))
    })

    it('copies a snapshot that no slot could give today (a removed slot with other times)', async () => {
      bookings.findBooking.mockImplementation((id: string) =>
        Promise.resolve(
          id === 'swap-1'
            ? openSwap({
                startsAt: new Date('2026-11-06T16:15:00.000Z'),
                endsAt: new Date('2026-11-06T20:45:00.000Z'),
                shiftSlot: { ...friSlot, removedAt: new Date('2026-11-04T00:00:00.000Z') },
              })
            : booking({ id })
        )
      )
      slots.findById.mockResolvedValue(null)
      await service.take(RIDER, 'swap-1', now)
      const [, data] = bookings.createBooking.mock.calls[0]
      expect(data.startsAt).toEqual(new Date('2026-11-06T16:15:00.000Z'))
      expect(data.endsAt).toEqual(new Date('2026-11-06T20:45:00.000Z'))
    })

    it("answers the taker's new booking", async () => {
      const result = await service.take(RIDER, 'swap-1', now)
      expect(bookings.findBooking).toHaveBeenLastCalledWith('booking-new')
      expect(result.id).toBe('booking-new')
    })
  })

  // Spec 0111 (row 415): date changes, lowered limits, closed dates and hidden minimums for riders.
  describe('spec 0111: date changes and closed dates (AC-9, AC-16, AC-20, AC-21, AC-23)', () => {
    const CLOSED_SENTENCE = 'This shift is closed on that date.'
    const closedChange = {
      id: 'dc-1',
      shiftSlotId: 'slot-fri',
      date: '2026-11-06',
      closed: true,
      riderCap: null,
      note: 'Public holiday',
      changedByUserId: 'admin-1',
      createdAt: new Date('2026-11-02T00:00:00.000Z'),
      updatedAt: new Date('2026-11-02T00:00:00.000Z'),
    }

    it('AC-23 & AC-9: closed shift reports riderCap 0, closed true, note, openSwap null; schedule carries no minRiders', async () => {
      slots.list.mockResolvedValue([{ ...friSlot, riderCap: 6, minRiders: 3 }])
      dateChanges.onDates.mockResolvedValue(new Map([['slot-fri:2026-11-06', closedChange]]))
      // Another rider had offered a swap before the date closed: it must be hidden on a closed shift (AC-20).
      bookings.openSwapsNotBy.mockResolvedValue([
        booking({ id: 'swap-closed', courierId: GIVER, swapOfferedAt: new Date('2026-11-01T00:00:00.000Z') }),
      ])
      bookings.currentBookingsOf.mockResolvedValue([booking({ id: 'mine-closed' })])

      const result = await service.schedule(RIDER, now)
      const closedOcc = result.occurrences.find((o) => o.date === '2026-11-06')!
      const normalOcc = result.occurrences.find((o) => o.date === '2026-11-13')!

      expect(closedOcc.closed).toBe(true)
      expect(closedOcc.note).toBe('Public holiday')
      expect(closedOcc.riderCap).toBe(0)
      expect(closedOcc.openSwap).toBeNull()

      // AC-9: neither occurrences nor myBookings carry minRiders or cover.
      expect(Object.keys(normalOcc).sort()).toEqual([
        'closed',
        'date',
        'endTime',
        'endsAt',
        'myBookingId',
        'note',
        'openSwap',
        'placesTaken',
        'riderCap',
        'shiftSlotId',
        'startTime',
        'startsAt',
      ])
      expect('minRiders' in normalOcc).toBe(false)
      expect('cover' in normalOcc).toBe(false)

      // AC-21: own booking on a closed date carries dateClosed, dateNote, and dropUntil = startsAt (not start - notice).
      const mine = result.myBookings[0]!
      expect(mine.dateClosed).toBe(true)
      expect(mine.dateNote).toBe('Public holiday')
      expect(mine.dropUntil).toEqual(new Date('2026-11-06T17:00:00.000Z'))
      expect('minRiders' in mine).toBe(false)
    })

    it('AC-16: book uses the date limit (4 booked with limit 2 is full; 1 booked with limit 2 succeeds and records capAtBooking 2)', async () => {
      slots.findById.mockResolvedValue({ ...friSlot, riderCap: 6 })
      dateChanges.find.mockResolvedValue({ ...closedChange, closed: false, riderCap: 2, note: 'Quiet night' })

      bookings.countBooked.mockResolvedValue(4)
      expect(await refusal(service.book(RIDER, 'slot-fri', '2026-11-06', now))).toEqual({
        type: ConflictException,
        message: 'This shift just filled up.',
      })

      bookings.countBooked.mockResolvedValue(2)
      expect(await refusal(service.book(RIDER, 'slot-fri', '2026-11-06', now))).toEqual({
        type: ConflictException,
        message: 'This shift just filled up.',
      })

      bookings.countBooked.mockResolvedValue(1)
      await service.book(RIDER, 'slot-fri', '2026-11-06', now)
      expect(bookings.createBooking).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ capAtBooking: 2 }),
        { otherCourierId: null }
      )
    })

    it('AC-16: taking a swap still works when the date limit was lowered below the booked count', async () => {
      dateChanges.find.mockResolvedValue({ ...closedChange, closed: false, riderCap: 2, note: null })
      bookings.findBooking.mockImplementation((id: string) =>
        Promise.resolve(
          id === 'swap-1'
            ? booking({ id: 'swap-1', courierId: GIVER, swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') })
            : booking({ id })
        )
      )
      bookings.countBooked.mockResolvedValue(4)

      await service.take(RIDER, 'swap-1', now)
      expect(bookings.createBooking).toHaveBeenCalledTimes(1)
    })

    it('AC-20: book on a closed date reads the change under both locks and refuses with the spec sentence (even if already booked)', async () => {
      dateChanges.find = tracked('dateChanges.find', () => closedChange)
      bookings.alreadyBooked.mockResolvedValue(true)

      expect(await refusal(service.book(RIDER, 'slot-fri', '2026-11-06', now))).toEqual({
        type: ConflictException,
        message: CLOSED_SENTENCE,
      })
      expect(dateChanges.find).toHaveBeenCalledWith('slot-fri', '2026-11-06', tx)
      expect(calls.indexOf('dateChanges.find')).toBeGreaterThan(calls.indexOf('lockOccurrence'))
      expect(bookings.createBooking).not.toHaveBeenCalled()
    })

    it('AC-20: offerSwap and take are refused on a closed date with the spec sentence, while withdrawSwap still works', async () => {
      dateChanges.find = tracked('dateChanges.find', () => closedChange)

      // offerSwap refused
      bookings.findBooking.mockResolvedValue(booking({ id: 'booking-1', courierId: RIDER }))
      expect(await refusal(service.offerSwap(RIDER, 'booking-1', now))).toEqual({
        type: ConflictException,
        message: CLOSED_SENTENCE,
      })
      expect(bookings.updateIf).not.toHaveBeenCalled()

      // take refused (under both locks)
      bookings.findBooking.mockResolvedValue(
        booking({ id: 'swap-1', courierId: GIVER, swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') })
      )
      expect(await refusal(service.take(RIDER, 'swap-1', now))).toEqual({
        type: ConflictException,
        message: CLOSED_SENTENCE,
      })
      expect(dateChanges.find).toHaveBeenLastCalledWith('slot-fri', '2026-11-06', tx)
      expect(bookings.createBooking).not.toHaveBeenCalled()

      // withdrawSwap still allowed on a closed date
      bookings.findBooking.mockResolvedValue(
        booking({ id: 'booking-1', courierId: RIDER, swapOfferedAt: new Date('2026-11-02T00:00:00.000Z') })
      )
      await service.withdrawSwap(RIDER, 'booking-1', now)
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)
    })

    it('AC-21: drop on a closed date is allowed inside the drop notice up to the start, and refused after the start', async () => {
      dateChanges.find.mockResolvedValue(closedChange)
      // Shift starts 2026-11-06T17:00:00Z; normal 12h drop deadline is 05:00Z.
      const insideNotice = new Date('2026-11-06T16:30:00.000Z')
      const atStart = new Date('2026-11-06T17:00:00.000Z')
      const afterStart = new Date('2026-11-06T17:00:00.001Z')

      await service.drop(RIDER, 'booking-1', insideNotice)
      expect(bookings.updateIf).toHaveBeenCalledTimes(1)

      await service.drop(RIDER, 'booking-1', atStart)
      expect(bookings.updateIf).toHaveBeenCalledTimes(2)

      // After the start on a closed date: answers "already started", not the drop-too-late swap sentence.
      expect(await refusal(service.drop(RIDER, 'booking-1', afterStart))).toEqual({
        type: ConflictException,
        message: 'This shift has already started.',
      })
      expect(bookings.updateIf).toHaveBeenCalledTimes(2)

      // On an open date with only a note, normal drop notice still applies.
      dateChanges.find.mockResolvedValue({ ...closedChange, closed: false, note: 'Busy night' })
      expect((await refusal(service.drop(RIDER, 'booking-1', insideNotice))).message).toContain(
        'This shift can no longer be dropped.'
      )
    })
  })
})
