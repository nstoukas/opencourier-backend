import { BadRequestException, ConflictException } from '@nestjs/common'
import { EnumShiftSlotChangeAction, ShiftDateChange, ShiftSlot } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import * as errors from 'src/errors'
import { ShiftBookingRepository } from 'src/persistence/repositories/shift-booking.repository'
import { BookedPlace, ShiftDateChangeRepository } from 'src/persistence/repositories/shift-date-change.repository'
import { ShiftSlotRepository } from 'src/persistence/repositories/shift-slot.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { SHIFT_DATE_KEY } from 'src/shared-types/rider-facing-settings'
import { ShiftDateService } from './shift-date.service'

// Spec 0111 (row 415): coming shifts list and single-date changes, tested with mocked repositories and fixed clocks.
describe('ShiftDateService (spec 0111)', () => {
  // Friday 25 Dec 2026, 12:00 Athens (UTC+2 in winter). The 14-day window is 2026-12-25 through 2027-01-07.
  const now = new Date('2026-12-25T10:00:00.000Z')
  const ADMIN = 'admin-1'
  const tx = { sentinel: 'tx' }

  let calls: string[]
  let dateChanges: {
    find: jest.Mock
    onDates: jest.Mock
    after: jest.Mock
    findSlot: jest.Mock
    bookedPlaces: jest.Mock
    earliestBookedStart: jest.Mock
    save: jest.Mock
    remove: jest.Mock
  }
  let slots: { list: jest.Mock }
  let bookings: { transaction: jest.Mock; lockOccurrence: jest.Mock }
  let instanceConfig: { getShiftsEnabled: jest.Mock; getShiftDropNoticeHours: jest.Mock }
  let service: ShiftDateService

  // Friday 18:00 to 23:00 Athens, cap 6, min 3.
  function slotRow(overrides: Partial<ShiftSlot> = {}): ShiftSlot {
    return {
      id: 'slot-fri',
      weekday: 5,
      startMinute: 1080,
      endMinute: 1380,
      riderCap: 6,
      minRiders: 3,
      createdAt: new Date('2026-10-01T00:00:00.000Z'),
      updatedAt: new Date('2026-10-01T00:00:00.000Z'),
      removedAt: null,
      ...overrides,
    }
  }

  function changeRow(overrides: Partial<ShiftDateChange> = {}): ShiftDateChange {
    return {
      id: 'change-1',
      shiftSlotId: 'slot-fri',
      date: '2026-12-25',
      closed: true,
      riderCap: null,
      note: 'Christmas',
      changedByUserId: ADMIN,
      createdAt: new Date('2026-12-20T09:00:00.000Z'),
      updatedAt: new Date('2026-12-20T09:00:00.000Z'),
      ...overrides,
    }
  }

  function placeRow(overrides: Partial<BookedPlace> = {}): BookedPlace {
    return {
      shiftSlotId: 'slot-fri',
      date: '2026-12-25',
      startsAt: new Date('2026-12-25T16:00:00.000Z'),
      endsAt: new Date('2026-12-25T21:00:00.000Z'),
      swapOffered: false,
      courierId: 'rider-1',
      name: 'Anna Georgiou',
      ...overrides,
    }
  }

  function tracked(name: string, impl?: (...args: unknown[]) => unknown) {
    return jest.fn((...args: unknown[]) => {
      calls.push(name)
      return Promise.resolve(impl ? impl(...args) : undefined)
    })
  }

  beforeEach(() => {
    calls = []
    dateChanges = {
      find: tracked('dateChanges.find', () => null),
      onDates: tracked('dateChanges.onDates', () => new Map()),
      after: tracked('dateChanges.after', () => []),
      findSlot: tracked('dateChanges.findSlot', () => slotRow()),
      bookedPlaces: tracked('dateChanges.bookedPlaces', () => []),
      earliestBookedStart: tracked('dateChanges.earliestBookedStart', () => null),
      save: tracked('dateChanges.save', (_tx, slot, date, _stored, next, adminId) =>
        changeRow({ shiftSlotId: (slot as ShiftSlot).id, date: date as string, ...(next as object), changedByUserId: adminId as string })
      ),
      remove: tracked('dateChanges.remove', () => undefined),
    }
    slots = {
      list: tracked('slots.list', () => [slotRow()]),
    }
    bookings = {
      transaction: tracked('bookings.transaction', (work) => (work as (t: unknown) => unknown)(tx)),
      lockOccurrence: tracked('bookings.lockOccurrence', () => undefined),
    }
    instanceConfig = {
      getShiftsEnabled: jest.fn().mockResolvedValue(true),
      getShiftDropNoticeHours: jest.fn().mockResolvedValue(12),
    }
    service = new ShiftDateService(
      dateChanges as unknown as ShiftDateChangeRepository,
      slots as unknown as ShiftSlotRepository,
      bookings as unknown as ShiftBookingRepository,
      { instanceConfig } as unknown as ConfigDomainService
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

  describe('coming (AC-1 to AC-5, AC-8, AC-14, AC-25)', () => {
    it('AC-1: includes the shift running now and every coming shift of the 14 Athens dates, earliest first, leaving out ended shifts', async () => {
      // Friday 25 Dec at 12:00 Athens:
      const ended = slotRow({ id: 'slot-ended', weekday: 5, startMinute: 480, endMinute: 720 }) // 08:00-12:00 (ended at now)
      const running = slotRow({ id: 'slot-running', weekday: 5, startMinute: 660, endMinute: 840 }) // 11:00-14:00 (running now)
      const evening = slotRow({ id: 'slot-evening', weekday: 5, startMinute: 1080, endMinute: 1440 }) // 18:00-24:00
      const sat = slotRow({ id: 'slot-sat', weekday: 6, startMinute: 600, endMinute: 780 }) // Sat 10:00-13:00
      slots.list.mockResolvedValue([evening, sat, ended, running])

      const result = await service.coming(now)

      expect(result.serverNow).toBe(now)
      expect(slots.list).toHaveBeenCalledWith(true)
      // 14 dates: 2026-12-25 (Fri) .. 2027-01-07 (Thu) -> Fridays 25 Dec & 1 Jan; Saturdays 26 Dec & 2 Jan.
      expect(result.shifts.map((s) => `${s.shiftSlotId}@${s.date} started=${s.started}`)).toEqual([
        'slot-running@2026-12-25 started=true',
        'slot-evening@2026-12-25 started=false',
        'slot-sat@2026-12-26 started=false',
        'slot-ended@2027-01-01 started=false',
        'slot-running@2027-01-01 started=false',
        'slot-evening@2027-01-01 started=false',
        'slot-sat@2027-01-02 started=false',
      ])
      // Midnight end is formatted as 24:00.
      const ev = result.shifts.find((s) => s.shiftSlotId === 'slot-evening' && s.date === '2026-12-25')!
      expect([ev.startTime, ev.endTime]).toEqual(['18:00', '24:00'])
    })

    it('AC-1: handles spring-forward and fall-back clock change nights cleanly', async () => {
      const sundaySkip = slotRow({ id: 'skip', weekday: 7, startMinute: 180, endMinute: 240 }) // 03:00-04:00 (empty on 28 Mar)
      const sundayAcross = slotRow({ id: 'across', weekday: 7, startMinute: 120, endMinute: 300 }) // 02:00-05:00
      slots.list.mockResolvedValue([sundaySkip, sundayAcross])

      // Spring forward: 28 Mar 2027.
      const spring = await service.coming(new Date('2027-03-27T10:00:00.000Z'))
      const mar28 = spring.shifts.filter((s) => s.date === '2027-03-28')
      expect(mar28.map((s) => s.shiftSlotId)).toEqual(['across'])
      expect(mar28[0]!.endsAt.getTime() - mar28[0]!.startsAt.getTime()).toBe(2 * 3600_000)

      // Fall back: 25 Oct 2026.
      const autumn = await service.coming(new Date('2026-10-24T10:00:00.000Z'))
      const oct25 = autumn.shifts.filter((s) => s.date === '2026-10-25')
      expect(oct25.map((s) => s.shiftSlotId)).toEqual(['across', 'skip'])
      expect(oct25[0]!.endsAt.getTime() - oct25[0]!.startsAt.getTime()).toBe(4 * 3600_000)
    })

    it('AC-2: lists riders in Greek alphabetical order (with courierId tie-break) and hides swapOffered once started or closed', async () => {
      // Ids are reversed relative to names so sorting by id alone disagrees; 'Όλγα' (U+038C) precedes 'Βασίλης' (U+0392)
      // under plain `<` comparison, while Greek alphabetical order puts it after; two 'Άννα' rows test the id tie-break.
      const running = slotRow({ id: 'slot-run', weekday: 5, startMinute: 660, endMinute: 840 })
      const closedSlot = slotRow({ id: 'slot-closed', weekday: 5, startMinute: 900, endMinute: 1020 })
      slots.list.mockResolvedValue([slotRow(), running, closedSlot])
      dateChanges.onDates.mockResolvedValue(
        new Map([['slot-closed:2026-12-25', changeRow({ shiftSlotId: 'slot-closed', closed: true })]])
      )
      dateChanges.bookedPlaces.mockResolvedValue([
        placeRow({ courierId: 'r-1', name: 'Ωμέγα', swapOffered: false }),
        placeRow({ courierId: 'r-2', name: 'Όλγα', swapOffered: false }),
        placeRow({ courierId: 'r-3', name: 'Βασίλης', swapOffered: true }),
        placeRow({ courierId: 'r-5', name: 'Άννα', swapOffered: false }),
        placeRow({ courierId: 'r-4', name: 'Άννα', swapOffered: false }),
        placeRow({
          shiftSlotId: 'slot-run',
          startsAt: new Date('2026-12-25T09:00:00.000Z'),
          endsAt: new Date('2026-12-25T12:00:00.000Z'),
          courierId: 'r-run',
          name: 'Γιώργος',
          swapOffered: true,
        }),
        placeRow({
          shiftSlotId: 'slot-closed',
          startsAt: new Date('2026-12-25T13:00:00.000Z'),
          endsAt: new Date('2026-12-25T15:00:00.000Z'),
          courierId: 'r-cl',
          name: 'Δήμητρα',
          swapOffered: true,
        }),
      ])

      const result = await service.coming(now)
      const evening = result.shifts.find((s) => s.shiftSlotId === 'slot-fri' && s.date === '2026-12-25')!
      expect(evening.riders.map((r) => [r.courierId, r.name, r.swapOffered])).toEqual([
        ['r-4', 'Άννα', false],
        ['r-5', 'Άννα', false],
        ['r-3', 'Βασίλης', true],
        ['r-2', 'Όλγα', false],
        ['r-1', 'Ωμέγα', false],
      ])
      expect(evening.placesTaken).toBe(5)
      expect(evening.placesFree).toBe(1)

      // Started shift: swapOffered is false.
      const runShift = result.shifts.find((s) => s.shiftSlotId === 'slot-run' && s.date === '2026-12-25')!
      expect(runShift.started).toBe(true)
      expect(runShift.riders[0]!.swapOffered).toBe(false)

      // Closed shift: swapOffered is false.
      const clShift = result.shifts.find((s) => s.shiftSlotId === 'slot-closed' && s.date === '2026-12-25')!
      expect(clShift.closed).toBe(true)
      expect(clShift.riders[0]!.swapOffered).toBe(false)
    })

    it('AC-3: returns exact keys with no phone number, no booking time, and no per-rider count', async () => {
      dateChanges.bookedPlaces.mockResolvedValue([placeRow()])
      const result = await service.coming(now)
      expect(Object.keys(result).sort()).toEqual(['laterChanges', 'serverNow', 'shifts'])
      const shift = result.shifts[0]!
      expect(Object.keys(shift).sort()).toEqual([
        'changeSeen',
        'closed',
        'cover',
        'date',
        'endTime',
        'endsAt',
        'minRiders',
        'note',
        'onSchedule',
        'placesFree',
        'placesTaken',
        'riderCap',
        'riders',
        'shiftSlotId',
        'startTime',
        'started',
        'startsAt',
        'usualRiderCap',
      ])
      expect(Object.keys(shift.riders[0]!).sort()).toEqual(['courierId', 'name', 'ownTimes', 'swapOffered'])
    })

    describe('AC-4, AC-8 & AC-25: cover states and lowered date minimum', () => {
      it('marks EMPTY when 0 booked (with or without minimum), BELOW_MINIMUM under minimum, and null at or above minimum', async () => {
        const sNoMin = slotRow({ id: 'no-min', minRiders: null, riderCap: 6 })
        const sEmptyWithMin = slotRow({ id: 'empty-min', minRiders: 3, riderCap: 6 })
        const sBelow = slotRow({ id: 'below', minRiders: 3, riderCap: 6 })
        const sExact = slotRow({ id: 'exact', minRiders: 3, riderCap: 6 })
        const sAbove = slotRow({ id: 'above', minRiders: 3, riderCap: 6 })
        slots.list.mockResolvedValue([sNoMin, sEmptyWithMin, sBelow, sExact, sAbove])
        dateChanges.bookedPlaces.mockResolvedValue([
          // below: 2 booked (min 3)
          placeRow({ shiftSlotId: 'below', courierId: 'r1' }),
          placeRow({ shiftSlotId: 'below', courierId: 'r2' }),
          // exact: 3 booked (min 3)
          placeRow({ shiftSlotId: 'exact', courierId: 'r1' }),
          placeRow({ shiftSlotId: 'exact', courierId: 'r2' }),
          placeRow({ shiftSlotId: 'exact', courierId: 'r3' }),
          // above: 4 booked (min 3)
          placeRow({ shiftSlotId: 'above', courierId: 'r1' }),
          placeRow({ shiftSlotId: 'above', courierId: 'r2' }),
          placeRow({ shiftSlotId: 'above', courierId: 'r3' }),
          placeRow({ shiftSlotId: 'above', courierId: 'r4' }),
        ])

        const result = await service.coming(now)
        const byId = (id: string) => result.shifts.find((s) => s.shiftSlotId === id && s.date === '2026-12-25')!

        expect(byId('no-min').cover).toBe('EMPTY')
        expect(byId('no-min').minRiders).toBeNull()

        expect(byId('empty-min').cover).toBe('EMPTY')
        expect(byId('empty-min').minRiders).toBe(3)

        expect(byId('below').cover).toBe('BELOW_MINIMUM')
        expect(byId('below').minRiders).toBe(3)

        expect(byId('exact').cover).toBeNull()
        expect(byId('above').cover).toBeNull()
      })

      it('leaves cover null on a closed shift (empty or booked) and sets minRiders null, riderCap 0', async () => {
        dateChanges.onDates.mockResolvedValue(new Map([['slot-fri:2026-12-25', changeRow({ closed: true })]]))
        const result = await service.coming(now)
        const dec25 = result.shifts.find((s) => s.date === '2026-12-25')!
        expect(dec25.closed).toBe(true)
        expect(dec25.cover).toBeNull()
        expect(dec25.minRiders).toBeNull()
        expect(dec25.riderCap).toBe(0)
        expect(dec25.usualRiderCap).toBe(6)
        expect(dec25.placesFree).toBe(0)
      })

      it('AC-8: lowers minRiders to the smaller date limit, and evaluates cover against the lowered minimum', async () => {
        // Slot has riderCap 6, minRiders 4; date lowers riderCap to 2 -> date minRiders becomes 2.
        slots.list.mockResolvedValue([slotRow({ id: 'slot-fri', riderCap: 6, minRiders: 4 })])
        dateChanges.onDates.mockResolvedValue(
          new Map([
            ['slot-fri:2026-12-25', changeRow({ date: '2026-12-25', closed: false, riderCap: 2, note: null })],
            ['slot-fri:2027-01-01', changeRow({ date: '2027-01-01', closed: false, riderCap: 2, note: null })],
          ])
        )
        dateChanges.bookedPlaces.mockResolvedValue([
          // 25 Dec: 1 booked (< 2) -> BELOW_MINIMUM
          placeRow({ date: '2026-12-25', courierId: 'r1' }),
          // 1 Jan: 2 booked (== 2) -> null (met lowered minimum even though < slot min 4!)
          placeRow({
            date: '2027-01-01',
            startsAt: new Date('2027-01-01T16:00:00.000Z'),
            endsAt: new Date('2027-01-01T21:00:00.000Z'),
            courierId: 'r1',
          }),
          placeRow({
            date: '2027-01-01',
            startsAt: new Date('2027-01-01T16:00:00.000Z'),
            endsAt: new Date('2027-01-01T21:00:00.000Z'),
            courierId: 'r2',
          }),
        ])

        const result = await service.coming(now)
        const dec25 = result.shifts.find((s) => s.date === '2026-12-25')!
        const jan1 = result.shifts.find((s) => s.date === '2027-01-01')!

        expect(dec25.riderCap).toBe(2)
        expect(dec25.usualRiderCap).toBe(6)
        expect(dec25.minRiders).toBe(2)
        expect(dec25.cover).toBe('BELOW_MINIMUM')

        expect(jan1.minRiders).toBe(2)
        expect(jan1.cover).toBeNull()
      })

      it('AC-4 & AC-25: while Shifts is off, still returns the coming shifts but leaves cover null on every shift', async () => {
        instanceConfig.getShiftsEnabled.mockResolvedValue(false)
        const result = await service.coming(now)
        expect(result.shifts.length).toBeGreaterThan(0)
        for (const shift of result.shifts) {
          expect(shift.cover).toBeNull()
        }
      })
    })

    describe('AC-5: removed or moved slots, and bookings made at other times', () => {
      it('shows a booking on a removed slot with onSchedule false until it ends, then hides it', async () => {
        const removed = slotRow({ id: 'slot-removed', removedAt: new Date('2026-12-20T00:00:00.000Z') })
        slots.list.mockResolvedValue([removed])
        dateChanges.onDates.mockResolvedValue(
          new Map([['slot-removed:2026-12-25', changeRow({ shiftSlotId: 'slot-removed', closed: true, note: 'Closed' })]])
        )
        dateChanges.bookedPlaces.mockResolvedValue([
          placeRow({
            shiftSlotId: 'slot-removed',
            date: '2026-12-25',
            startsAt: new Date('2026-12-25T15:00:00.000Z'), // 17:00 Athens
            endsAt: new Date('2026-12-25T20:00:00.000Z'), // 22:00 Athens
            courierId: 'r1',
            name: 'Kostas',
          }),
          // Already ended booking on another date/time should not show.
          placeRow({
            shiftSlotId: 'slot-removed',
            date: '2026-12-25',
            startsAt: new Date('2026-12-25T06:00:00.000Z'),
            endsAt: new Date('2026-12-25T09:00:00.000Z'),
            courierId: 'r2',
            name: 'Ended',
          }),
        ])

        const result = await service.coming(now)
        expect(result.shifts).toHaveLength(1)
        const shift = result.shifts[0]!
        expect(shift.onSchedule).toBe(false)
        expect(shift.riderCap).toBe(0)
        expect(shift.usualRiderCap).toBe(0)
        expect(shift.minRiders).toBeNull()
        expect(shift.placesFree).toBe(0)
        expect(shift.cover).toBeNull()
        // Closed state and note still carry over for a kept booking on a removed slot.
        expect(shift.closed).toBe(true)
        expect(shift.note).toBe('Closed')
        // Span is earliest booked start to latest booked end.
        expect(shift.startTime).toBe('08:00')
        expect(shift.endTime).toBe('22:00')

        // Once the booking has ended (at 22:00 Athens = 20:00Z), the removed slot disappears completely.
        const afterEnd = await service.coming(new Date('2026-12-25T20:00:00.000Z'))
        expect(afterEnd.shifts).toEqual([])
      })

      it('shows a booking whose slot moved to another weekday with onSchedule false', async () => {
        // Slot is now Saturday (weekday 6), booking was made when it was Friday (2026-12-25).
        const moved = slotRow({ id: 'slot-moved', weekday: 6 })
        slots.list.mockResolvedValue([moved])
        dateChanges.bookedPlaces.mockResolvedValue([
          placeRow({ shiftSlotId: 'slot-moved', date: '2026-12-25', courierId: 'r1', name: 'Eleni' }),
        ])

        const result = await service.coming(now)
        const fri = result.shifts.find((s) => s.date === '2026-12-25')!
        expect(fri.onSchedule).toBe(false)
        expect(fri.riders.map((r) => r.name)).toEqual(['Eleni'])
        // And the moved slot appears normally on Saturday with onSchedule true.
        const sat = result.shifts.find((s) => s.date === '2026-12-26')!
        expect(sat.onSchedule).toBe(true)
      })

      it('sets ownTimes only for a rider booked at different times than the slot has now', async () => {
        // Slot is currently 18:00-23:00 Athens (16:00Z-21:00Z).
        dateChanges.bookedPlaces.mockResolvedValue([
          placeRow({
            courierId: 'r-old',
            name: 'Anna',
            startsAt: new Date('2026-12-25T15:00:00.000Z'), // 17:00 Athens
            endsAt: new Date('2026-12-25T20:00:00.000Z'), // 22:00 Athens
          }),
          placeRow({
            courierId: 'r-same',
            name: 'Babis',
            startsAt: new Date('2026-12-25T16:00:00.000Z'), // 18:00 Athens
            endsAt: new Date('2026-12-25T21:00:00.000Z'), // 23:00 Athens
          }),
        ])

        const result = await service.coming(now)
        const dec25 = result.shifts.find((s) => s.date === '2026-12-25')!
        expect(dec25.riders).toEqual([
          { courierId: 'r-old', name: 'Anna', swapOffered: false, ownTimes: { startTime: '17:00', endTime: '22:00' } },
          { courierId: 'r-same', name: 'Babis', swapOffered: false, ownTimes: null },
        ])
      })
    })

    describe('AC-14: laterChanges beyond the 14 days', () => {
      it('lists changes after the 14th date on matching weekdays, leaving out slots that moved weekday', async () => {
        const fri = slotRow({ id: 'slot-fri', weekday: 5, riderCap: 6 })
        const movedToThu = slotRow({ id: 'slot-moved', weekday: 4, riderCap: 4 })
        dateChanges.after.mockResolvedValue([
          {
            ...changeRow({ shiftSlotId: 'slot-fri', date: '2027-01-15', closed: true, riderCap: null, note: 'Holiday' }),
            shiftSlot: fri,
          },
          // 2027-01-15 is a Friday (weekday 5), so a slot moved to Thursday (4) no longer applies there.
          {
            ...changeRow({ id: 'change-2', shiftSlotId: 'slot-moved', date: '2027-01-15', closed: false, riderCap: 2 }),
            shiftSlot: movedToThu,
          },
        ])

        const result = await service.coming(now)
        expect(dateChanges.after).toHaveBeenCalledWith('2027-01-07')
        expect(result.laterChanges).toEqual([
          {
            shiftSlotId: 'slot-fri',
            date: '2027-01-15',
            startTime: '18:00',
            endTime: '23:00',
            closed: true,
            riderCap: 0,
            usualRiderCap: 6,
            note: 'Holiday',
            changeSeen: new Date('2026-12-20T09:00:00.000Z'),
          },
        ])
      })
    })
  })

  describe('onDate (AC-10, AC-13)', () => {
    it('refuses a date outside today..today+365 with 400 and an unknown, removed or wrong-weekday slot with 404', async () => {
      expect(await refusal(service.onDate('slot-fri', '2026-12-24', now))).toEqual({
        type: BadRequestException,
        message: 'Pick a date from today to a year ahead.',
      })
      expect(await refusal(service.onDate('slot-fri', '2027-12-26', now))).toEqual({
        type: BadRequestException,
        message: 'Pick a date from today to a year ahead.',
      })

      dateChanges.findSlot.mockResolvedValue(null)
      expect(await refusal(service.onDate('missing', '2026-12-25', now))).toEqual({
        type: errors.NotFoundException,
        message: 'This shift is not on the schedule.',
      })

      dateChanges.findSlot.mockResolvedValue(slotRow({ removedAt: new Date('2026-12-01T00:00:00.000Z') }))
      expect(await refusal(service.onDate('slot-fri', '2026-12-25', now))).toEqual({
        type: errors.NotFoundException,
        message: 'This shift is not on the schedule.',
      })

      dateChanges.findSlot.mockResolvedValue(slotRow({ weekday: 4 }))
      expect(await refusal(service.onDate('slot-fri', '2026-12-25', now))).toEqual({
        type: errors.NotFoundException,
        message: 'This shift is not on the schedule.',
      })
    })

    it('reports started true when a booking started earlier than the slot, and reopenBlocked accurately', async () => {
      // Slot starts at 18:00 Athens (16:00Z), notice is 12h (06:00 Athens = 04:00Z).
      // now is 12:00 Athens (10:00Z): past the drop notice, before slot start.
      dateChanges.find.mockResolvedValue(changeRow({ closed: true }))
      dateChanges.bookedPlaces.mockResolvedValue([
        placeRow({ courierId: 'r-b', name: 'Βασίλης', startsAt: new Date('2026-12-25T16:00:00.000Z') }),
        placeRow({ courierId: 'r-a', name: 'Άννα', startsAt: new Date('2026-12-25T09:00:00.000Z') }), // already started at 11:00 Athens!
      ])

      const result = await service.onDate('slot-fri', '2026-12-25', now)
      expect(result.started).toBe(true)
      expect(result.reopenBlocked).toBe(true)
      expect(result.minRiders).toBeNull()
      expect(result.riders).toEqual([
        { courierId: 'r-a', name: 'Άννα' },
        { courierId: 'r-b', name: 'Βασίλης' },
      ])
    })

    it('reports reopenBlocked false when closed with no riders booked even after the drop notice', async () => {
      dateChanges.find.mockResolvedValue(changeRow({ closed: true }))
      dateChanges.bookedPlaces.mockResolvedValue([])
      const result = await service.onDate('slot-fri', '2026-12-25', now)
      expect(result.started).toBe(false)
      expect(result.reopenBlocked).toBe(false)
    })
  })

  describe('change (AC-10, AC-11, AC-13, AC-15, AC-17, AC-18, AC-25)', () => {
    it('AC-10: accepts today and day 365, and refuses yesterday, day 366 and non-existent dates with 400', async () => {
      // 2026-12-25 is Friday; 2027-12-25 is Saturday (day +365).
      dateChanges.findSlot.mockResolvedValue(slotRow({ weekday: 5 }))
      await service.change('slot-fri', '2026-12-25', { closed: true, riderCap: null, note: null }, null, ADMIN, now)
      expect(dateChanges.save).toHaveBeenCalledTimes(1)

      dateChanges.findSlot.mockResolvedValue(slotRow({ weekday: 6 }))
      await service.change('slot-sat', '2027-12-25', { closed: true, riderCap: null, note: null }, null, ADMIN, now)
      expect(dateChanges.save).toHaveBeenCalledTimes(2)

      for (const bad of ['2026-12-24', '2027-12-26', '2027-02-30']) {
        expect(await refusal(service.change('slot-fri', bad, { closed: true, riderCap: null, note: null }, null, ADMIN, now))).toEqual({
          type: BadRequestException,
          message: 'Pick a date from today to a year ahead.',
        })
      }
      expect(bookings.transaction).toHaveBeenCalledTimes(2)
    })

    it('AC-10: checks Athens dates near midnight (21:59Z is still 25 Dec; 22:00Z is already 26 Dec)', async () => {
      // Slot starts at 23:30 Athens on 25 Dec (21:30Z); test on a Saturday slot for 26 Dec & 27 Dec 2027.
      dateChanges.findSlot.mockResolvedValue(slotRow({ weekday: 6, startMinute: 1410, endMinute: 1440 }))
      // 21:59:59.999Z on 25 Dec -> still 25 Dec in Athens -> 2027-12-26 is day +366 (refused).
      expect(
        await refusal(
          service.change(
            'slot-sat',
            '2027-12-26',
            { closed: true, riderCap: null, note: null },
            null,
            ADMIN,
            new Date('2026-12-25T21:59:59.999Z')
          )
        )
      ).toEqual({ type: BadRequestException, message: 'Pick a date from today to a year ahead.' })

      // 22:00:00.000Z on 25 Dec -> 00:00 on 26 Dec in Athens -> 2027-12-26 (Sunday) is day +365 (accepted).
      dateChanges.findSlot.mockResolvedValue(slotRow({ weekday: 7, startMinute: 1410, endMinute: 1440 }))
      await service.change(
        'slot-sun',
        '2027-12-26',
        { closed: true, riderCap: null, note: null },
        null,
        ADMIN,
        new Date('2026-12-25T22:00:00.000Z')
      )
      expect(dateChanges.save).toHaveBeenCalledTimes(1)
    })

    it('AC-10: refuses when the slot has started, OR when a booking on it has already started even though the slot was moved later', async () => {
      // Case 1: slot itself started at 12:00 Athens (= now).
      dateChanges.findSlot.mockResolvedValue(slotRow({ startMinute: 720, endMinute: 900 }))
      expect(
        await refusal(service.change('slot-fri', '2026-12-25', { closed: true, riderCap: null, note: null }, null, ADMIN, now))
      ).toEqual({ type: ConflictException, message: 'This shift has already started.' })

      // Case 2: slot starts at 18:00 Athens (in the future), but a booking made before an edit started at 11:00 Athens!
      dateChanges.findSlot.mockResolvedValue(slotRow({ startMinute: 1080, endMinute: 1380 }))
      dateChanges.earliestBookedStart.mockResolvedValue(new Date('2026-12-25T09:00:00.000Z'))
      expect(
        await refusal(service.change('slot-fri', '2026-12-25', { closed: true, riderCap: null, note: null }, null, ADMIN, now))
      ).toEqual({ type: ConflictException, message: 'This shift has already started.' })

      expect(dateChanges.save).not.toHaveBeenCalled()
    })

    it('AC-11: refuses closed with a riderCap, note over 100 chars, or nothing changed and no note', async () => {
      expect(
        await refusal(service.change('slot-fri', '2026-12-25', { closed: true, riderCap: 2, note: null }, null, ADMIN, now))
      ).toEqual({ type: BadRequestException, message: 'A closed shift takes no rider limit.' })

      expect(
        await refusal(
          service.change('slot-fri', '2026-12-25', { closed: false, riderCap: null, note: 'a'.repeat(101) }, null, ADMIN, now)
        )
      ).toEqual({ type: BadRequestException, message: 'The note can have up to 100 characters.' })

      // Nothing changed and whitespace-only note -> refused.
      expect(
        await refusal(service.change('slot-fri', '2026-12-25', { closed: false, riderCap: null, note: '   ' }, null, ADMIN, now))
      ).toEqual({ type: BadRequestException, message: 'Close the shift, change its riders or add a note.' })

      // riderCap equal to slot's usual limit (6) and no note -> treated as nothing changed -> refused.
      expect(
        await refusal(service.change('slot-fri', '2026-12-25', { closed: false, riderCap: 6, note: null }, null, ADMIN, now))
      ).toEqual({ type: BadRequestException, message: 'Close the shift, change its riders or add a note.' })

      expect(dateChanges.save).not.toHaveBeenCalled()
    })

    it('AC-11: accepts a 100-char trimmed note alone and stores riderCap as null when equal to the slot limit', async () => {
      const exact100 = 'x'.repeat(100)
      await service.change(
        'slot-fri',
        '2026-12-25',
        { closed: false, riderCap: 6, note: `  ${exact100}  ` },
        null,
        ADMIN,
        now
      )
      expect(dateChanges.save).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ id: 'slot-fri' }),
        '2026-12-25',
        null,
        { closed: false, riderCap: null, note: exact100 },
        ADMIN
      )
    })

    it('AC-13: reopening by edit is allowed before drop notice or with no rider booked, and refused after drop notice with a rider booked', async () => {
      const existing = changeRow({ closed: true, riderCap: null, note: 'Christmas' })
      dateChanges.find.mockResolvedValue(existing)
      // Booking starts 18:00 Athens (16:00Z). With 12h notice, deadline is 06:00 Athens (04:00Z).
      const bookingStart = new Date('2026-12-25T16:00:00.000Z')
      dateChanges.earliestBookedStart.mockResolvedValue(bookingStart)

      // 1) Before drop notice (04:00Z exact): allowed.
      await service.change(
        'slot-fri',
        '2026-12-25',
        { closed: false, riderCap: 4, note: null },
        existing.updatedAt,
        ADMIN,
        new Date('2026-12-25T04:00:00.000Z')
      )
      expect(dateChanges.save).toHaveBeenCalledTimes(1)

      // 2) 1 ms after drop notice with a rider booked: refused with 409 reopenTooLate.
      expect(
        await refusal(
          service.change(
            'slot-fri',
            '2026-12-25',
            { closed: false, riderCap: 4, note: null },
            existing.updatedAt,
            ADMIN,
            new Date('2026-12-25T04:00:00.001Z')
          )
        )
      ).toEqual({
        type: ConflictException,
        message: 'A rider is still booked and was told they can drop until the start, so this date stays closed.',
      })
      expect(dateChanges.save).toHaveBeenCalledTimes(1)

      // 3) After drop notice, staying closed (just updating the note): allowed!
      await service.change(
        'slot-fri',
        '2026-12-25',
        { closed: true, riderCap: null, note: 'Updated note' },
        existing.updatedAt,
        ADMIN,
        new Date('2026-12-25T10:00:00.000Z')
      )
      expect(dateChanges.save).toHaveBeenCalledTimes(2)

      // 4) After drop notice with NO rider booked: reopening is allowed!
      dateChanges.earliestBookedStart.mockResolvedValue(null)
      await service.change(
        'slot-fri',
        '2026-12-25',
        { closed: false, riderCap: 4, note: null },
        existing.updatedAt,
        ADMIN,
        new Date('2026-12-25T10:00:00.000Z')
      )
      expect(dateChanges.save).toHaveBeenCalledTimes(3)
    })

    it('AC-17 & AC-18: takes lockOccurrence before reading; stale seen is refused with 409 and writes nothing; identical save returns stored row with no write', async () => {
      const existing = changeRow({ closed: false, riderCap: 2, note: 'Quiet' })
      dateChanges.find = tracked('dateChanges.find', () => existing)

      // Stale seen with different values -> 409 and no write.
      expect(
        await refusal(
          service.change('slot-fri', '2026-12-25', { closed: false, riderCap: 3, note: 'Quiet' }, null, ADMIN, now)
        )
      ).toEqual({ type: ConflictException, message: 'This date just changed. Look again.' })
      expect(dateChanges.save).not.toHaveBeenCalled()

      // Same values (even with stale/null seen, as when two admins save the same thing) -> succeeds and writes nothing!
      const result = await service.change(
        'slot-fri',
        '2026-12-25',
        { closed: false, riderCap: 2, note: 'Quiet' },
        null,
        ADMIN,
        now
      )
      expect(result).toBe(existing)
      expect(dateChanges.save).not.toHaveBeenCalled()

      // Check lock ordering: lockOccurrence happened before findSlot and find.
      expect(calls.indexOf('bookings.lockOccurrence')).toBeLessThan(calls.indexOf('dateChanges.findSlot'))
      expect(calls.indexOf('bookings.lockOccurrence')).toBeLessThan(calls.indexOf('dateChanges.find'))
    })

    it('AC-25: change does not refuse when Shifts is off', async () => {
      instanceConfig.getShiftsEnabled.mockResolvedValue(false)
      await service.change('slot-fri', '2026-12-25', { closed: true, riderCap: null, note: null }, null, ADMIN, now)
      expect(dateChanges.save).toHaveBeenCalledTimes(1)
      expect(instanceConfig.getShiftsEnabled).not.toHaveBeenCalled()
    })

    describe('keeping an own riderCap vs following the weekly slot (AC-10, AC-11, AC-17)', () => {
      it('keeps the date own limit 2 when the weekly slot was lowered to 2 and a new note is saved, and writes it to both history records', async () => {
        // Real repository over a tiny fake transaction so we assert the saved row and both history records.
        const slot = slotRow({ riderCap: 2, minRiders: 2 })
        const existing = changeRow({ closed: false, riderCap: 2, note: 'Old note' })
        const fakeTx = {
          shiftSlot: { findUnique: jest.fn().mockResolvedValue(slot) },
          shiftDateChange: {
            findUnique: jest.fn().mockResolvedValue(existing),
            upsert: jest.fn(({ update }: { update: Partial<ShiftDateChange> }) =>
              Promise.resolve({ ...existing, ...update })
            ),
          },
          shiftBooking: { findFirst: jest.fn().mockResolvedValue(null) },
          shiftSlotChange: {
            findMany: jest.fn().mockResolvedValue([]),
            create: jest.fn().mockResolvedValue(undefined),
          },
          settingChange: { create: jest.fn().mockResolvedValue(undefined) },
        }
        const realRepo = new ShiftDateChangeRepository({} as PrismaService)
        const realBookings = {
          transaction: jest.fn((work: (t: unknown) => unknown) => work(fakeTx)),
          lockOccurrence: jest.fn().mockResolvedValue(undefined),
        }
        const serviceWithRealRepo = new ShiftDateService(
          realRepo,
          slots as unknown as ShiftSlotRepository,
          realBookings as unknown as ShiftBookingRepository,
          { instanceConfig } as unknown as ConfigDomainService
        )

        const result = await serviceWithRealRepo.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 2, note: 'New note' },
          existing.updatedAt,
          ADMIN,
          now
        )

        expect(result.riderCap).toBe(2)
        expect(fakeTx.shiftDateChange.upsert).toHaveBeenCalledWith({
          where: { shiftSlotId_date: { shiftSlotId: 'slot-fri', date: '2026-12-25' } },
          create: expect.objectContaining({ closed: false, riderCap: 2, note: 'New note', changedByUserId: ADMIN }),
          update: { closed: false, riderCap: 2, note: 'New note', changedByUserId: ADMIN },
        })
        const expectedBefore = {
          date: '2026-12-25',
          startMinute: slot.startMinute,
          endMinute: slot.endMinute,
          closed: false,
          riderCap: 2,
          note: 'Old note',
        }
        const expectedAfter = {
          date: '2026-12-25',
          startMinute: slot.startMinute,
          endMinute: slot.endMinute,
          closed: false,
          riderCap: 2,
          note: 'New note',
        }
        expect(fakeTx.shiftSlotChange.create).toHaveBeenCalledWith({
          data: {
            shiftSlotId: 'slot-fri',
            action: EnumShiftSlotChangeAction.DATE_CHANGED,
            changedByUserId: ADMIN,
            before: expectedBefore,
            after: expectedAfter,
          },
        })
        expect(fakeTx.settingChange.create).toHaveBeenCalledWith({
          data: {
            key: SHIFT_DATE_KEY,
            subject: 'slot-fri',
            oldValue: expectedBefore,
            newValue: expectedAfter,
            changedByUserId: ADMIN,
            reason: null,
          },
        })
      })

      it('keeps the date own limit 2 even when clearing the note after the weekly slot was lowered to 2', async () => {
        dateChanges.findSlot.mockResolvedValue(slotRow({ riderCap: 2, minRiders: 2 }))
        const existing = changeRow({ closed: false, riderCap: 2, note: 'Old note' })
        dateChanges.find.mockResolvedValue(existing)

        await service.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 2, note: null },
          existing.updatedAt,
          ADMIN,
          now
        )

        expect(dateChanges.save).toHaveBeenCalledWith(
          tx,
          expect.objectContaining({ id: 'slot-fri', riderCap: 2 }),
          '2026-12-25',
          existing,
          { closed: false, riderCap: 2, note: null },
          ADMIN
        )
      })

      it('writes nothing and makes no record when the date holds limit 2, the slot was lowered to 2, and nothing changed', async () => {
        dateChanges.findSlot.mockResolvedValue(slotRow({ riderCap: 2, minRiders: 2 }))

        // Same limit 2 and same note (with surrounding spaces trimmed).
        const withNote = changeRow({ closed: false, riderCap: 2, note: 'Same note' })
        dateChanges.find.mockResolvedValue(withNote)
        const r1 = await service.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 2, note: '  Same note  ' },
          withNote.updatedAt,
          ADMIN,
          now
        )
        expect(r1).toBe(withNote)

        // Same limit 2 and no note at all: still a no-op, never refused as nothing changed.
        const noNote = changeRow({ closed: false, riderCap: 2, note: null })
        dateChanges.find.mockResolvedValue(noNote)
        const r2 = await service.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 2, note: null },
          noNote.updatedAt,
          ADMIN,
          now
        )
        expect(r2).toBe(noNote)
        expect(dateChanges.save).not.toHaveBeenCalled()
      })

      it('stores riderCap as null (follow the slot) when a date with limit 2 is saved with the slot limit 6 and a note', async () => {
        dateChanges.findSlot.mockResolvedValue(slotRow({ riderCap: 6, minRiders: 3 }))
        const existing = changeRow({ closed: false, riderCap: 2, note: 'Old note' })
        dateChanges.find.mockResolvedValue(existing)

        await service.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 6, note: 'Back to usual' },
          existing.updatedAt,
          ADMIN,
          now
        )

        expect(dateChanges.save).toHaveBeenCalledWith(
          tx,
          expect.objectContaining({ id: 'slot-fri', riderCap: 6 }),
          '2026-12-25',
          existing,
          { closed: false, riderCap: null, note: 'Back to usual' },
          ADMIN
        )
      })

      it('refuses saving a date with limit 2 to the slot limit 6 with no note, since nothing differs from the slot', async () => {
        dateChanges.findSlot.mockResolvedValue(slotRow({ riderCap: 6, minRiders: 3 }))
        const existing = changeRow({ closed: false, riderCap: 2, note: 'Old note' })
        dateChanges.find.mockResolvedValue(existing)

        expect(
          await refusal(
            service.change(
              'slot-fri',
              '2026-12-25',
              { closed: false, riderCap: 6, note: null },
              existing.updatedAt,
              ADMIN,
              now
            )
          )
        ).toEqual({
          type: BadRequestException,
          message: 'Close the shift, change its riders or add a note.',
        })
        expect(dateChanges.save).not.toHaveBeenCalled()
      })

      it('stores riderCap as null when the date has no change yet or a note only and the admin sends the slot limit with a note', async () => {
        dateChanges.findSlot.mockResolvedValue(slotRow({ riderCap: 6, minRiders: 3 }))

        // No change yet: slot limit 6 with a note -> riderCap stored as null.
        dateChanges.find.mockResolvedValue(null)
        await service.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 6, note: 'Heavy rain' },
          null,
          ADMIN,
          now
        )
        expect(dateChanges.save).toHaveBeenNthCalledWith(
          1,
          tx,
          expect.objectContaining({ id: 'slot-fri', riderCap: 6 }),
          '2026-12-25',
          null,
          { closed: false, riderCap: null, note: 'Heavy rain' },
          ADMIN
        )

        // Note only (stored riderCap is null): slot limit 6 with a new note -> riderCap stays null.
        const noteOnly = changeRow({ closed: false, riderCap: null, note: 'Heavy rain' })
        dateChanges.find.mockResolvedValue(noteOnly)
        await service.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 6, note: 'Light rain' },
          noteOnly.updatedAt,
          ADMIN,
          now
        )
        expect(dateChanges.save).toHaveBeenNthCalledWith(
          2,
          tx,
          expect.objectContaining({ id: 'slot-fri', riderCap: 6 }),
          '2026-12-25',
          noteOnly,
          { closed: false, riderCap: null, note: 'Light rain' },
          ADMIN
        )
      })

      it('stores riderCap as null when reopening a closed date with the slot own limit and a note', async () => {
        dateChanges.findSlot.mockResolvedValue(slotRow({ riderCap: 6, minRiders: 3 }))
        const closed = changeRow({ closed: true, riderCap: null, note: 'Christmas' })
        dateChanges.find.mockResolvedValue(closed)
        dateChanges.earliestBookedStart.mockResolvedValue(null)

        await service.change(
          'slot-fri',
          '2026-12-25',
          { closed: false, riderCap: 6, note: 'Open after all' },
          closed.updatedAt,
          ADMIN,
          now
        )

        expect(dateChanges.save).toHaveBeenCalledWith(
          tx,
          expect.objectContaining({ id: 'slot-fri', riderCap: 6 }),
          '2026-12-25',
          closed,
          { closed: false, riderCap: null, note: 'Open after all' },
          ADMIN
        )
      })

      it('refuses reopening a closed date with the slot own limit and no note', async () => {
        dateChanges.findSlot.mockResolvedValue(slotRow({ riderCap: 6, minRiders: 3 }))
        const closed = changeRow({ closed: true, riderCap: null, note: 'Christmas' })
        dateChanges.find.mockResolvedValue(closed)
        dateChanges.earliestBookedStart.mockResolvedValue(null)

        expect(
          await refusal(
            service.change(
              'slot-fri',
              '2026-12-25',
              { closed: false, riderCap: 6, note: null },
              closed.updatedAt,
              ADMIN,
              now
            )
          )
        ).toEqual({
          type: BadRequestException,
          message: 'Close the shift, change its riders or add a note.',
        })
        expect(dateChanges.save).not.toHaveBeenCalled()
      })
    })
  })

  describe('undo (AC-10, AC-13, AC-17, AC-18, AC-25)', () => {
    it('AC-13: undoing a closed date works before drop notice or with no riders booked, and is refused after drop notice with a rider booked', async () => {
      const existing = changeRow({ closed: true })
      dateChanges.find.mockResolvedValue(existing)
      dateChanges.earliestBookedStart.mockResolvedValue(new Date('2026-12-25T16:00:00.000Z'))

      // Before drop notice (04:00Z): allowed.
      await service.undo('slot-fri', '2026-12-25', existing.updatedAt, ADMIN, new Date('2026-12-25T04:00:00.000Z'))
      expect(dateChanges.remove).toHaveBeenCalledTimes(1)

      // After drop notice with a rider booked: refused.
      expect(
        await refusal(
          service.undo('slot-fri', '2026-12-25', existing.updatedAt, ADMIN, new Date('2026-12-25T04:00:00.001Z'))
        )
      ).toEqual({
        type: ConflictException,
        message: 'A rider is still booked and was told they can drop until the start, so this date stays closed.',
      })
      expect(dateChanges.remove).toHaveBeenCalledTimes(1)

      // After drop notice with NO rider booked: allowed!
      dateChanges.earliestBookedStart.mockResolvedValue(null)
      await service.undo('slot-fri', '2026-12-25', existing.updatedAt, ADMIN, new Date('2026-12-25T10:00:00.000Z'))
      expect(dateChanges.remove).toHaveBeenCalledTimes(2)
    })

    it('AC-13: undoing an open date change (cap or note) is allowed even after drop notice with a rider booked', async () => {
      const existing = changeRow({ closed: false, riderCap: 2, note: 'Busy' })
      dateChanges.find.mockResolvedValue(existing)
      dateChanges.earliestBookedStart.mockResolvedValue(new Date('2026-12-25T16:00:00.000Z'))

      await service.undo('slot-fri', '2026-12-25', existing.updatedAt, ADMIN, now)
      expect(dateChanges.remove).toHaveBeenCalledTimes(1)
    })

    it('AC-10 & AC-18: refuses undo when no row exists, seen is stale, or shift has started', async () => {
      // No row stored -> 409 changed.
      dateChanges.find.mockResolvedValue(null)
      expect(
        await refusal(service.undo('slot-fri', '2026-12-25', new Date('2026-12-20T09:00:00.000Z'), ADMIN, now))
      ).toEqual({ type: ConflictException, message: 'This date just changed. Look again.' })

      // Stale seen -> 409 changed.
      const existing = changeRow({ closed: false, riderCap: 2 })
      dateChanges.find.mockResolvedValue(existing)
      expect(
        await refusal(service.undo('slot-fri', '2026-12-25', new Date('2026-12-19T00:00:00.000Z'), ADMIN, now))
      ).toEqual({ type: ConflictException, message: 'This date just changed. Look again.' })

      // Started shift (via booking start) -> 409 started.
      dateChanges.earliestBookedStart.mockResolvedValue(new Date('2026-12-25T09:00:00.000Z'))
      expect(await refusal(service.undo('slot-fri', '2026-12-25', existing.updatedAt, ADMIN, now))).toEqual({
        type: ConflictException,
        message: 'This shift has already started.',
      })

      expect(dateChanges.remove).not.toHaveBeenCalled()
    })
  })
})
