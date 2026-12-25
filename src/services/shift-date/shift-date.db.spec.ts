import { ConflictException } from '@nestjs/common'
import { EnumShiftBookingStatus, EnumShiftSlotChangeAction } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import { ShiftBookingRepository } from 'src/persistence/repositories/shift-booking.repository'
import { ShiftDateChangeRepository } from 'src/persistence/repositories/shift-date-change.repository'
import { ShiftSlotRepository } from 'src/persistence/repositories/shift-slot.repository'
import { freshDatabase, waitForLockWaiter } from 'src/persistence/test-database.spec'
import { addRider, addUser } from 'src/persistence/test-rows.spec'
import { ShiftBookingService } from 'src/services/shift-booking/shift-booking.service'
import { WorkRulesService } from 'src/services/work-rules/work-rules.service'
import { SHIFT_DATE_KEY } from 'src/shared-types/rider-facing-settings'
import { ShiftDateService } from './shift-date.service'

// Spec 0111 (row 415): real Postgres tests for database CHECK constraints, AC-3 field hygiene on real riders,
// AC-15/AC-16 lowered limits and swaps, AC-17 single-transaction history atomicity, AC-18 concurrent admin saves,
// and AC-19 both lock orders of booking vs closing. Run with `corepack yarn test:db`.

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('ShiftDateService and ShiftBookingService on a real Postgres (spec 0111)', () => {
  const database = freshDatabase()

  // Friday 25 Dec 2026, 12:00 Athens (UTC+2). Shift is Fri 18:00-23:00 Athens on 2027-01-01 (next Friday,
  // comfortably inside the 14-day schedule window and well before the 12h drop notice).
  const now = new Date('2026-12-25T10:00:00.000Z')
  const TARGET_DATE = '2027-01-01'

  let dateChanges: ShiftDateChangeRepository
  let slots: ShiftSlotRepository
  let bookings: ShiftBookingRepository
  let shiftDateService: ShiftDateService
  let shiftBookingService: ShiftBookingService
  let workRulesService: WorkRulesService

  beforeEach(() => {
    const { prisma } = database
    dateChanges = new ShiftDateChangeRepository(prisma)
    slots = new ShiftSlotRepository(prisma)
    bookings = new ShiftBookingRepository(prisma)
    const config = {
      instanceConfig: {
        getShiftsEnabled: jest.fn().mockResolvedValue(true),
        getShiftDropNoticeHours: jest.fn().mockResolvedValue(12),
        getInstanceConfigSettings: jest.fn().mockResolvedValue({
          distanceUnit: 'KILOMETERS',
          currency: 'EUR',
          reassignmentPayoutPolicyNames: {},
        }),
      },
    } as unknown as ConfigDomainService

    shiftDateService = new ShiftDateService(dateChanges, slots, bookings, config)
    shiftBookingService = new ShiftBookingService(bookings, slots, config, dateChanges)
    workRulesService = new WorkRulesService(
      config,
      new RemovalRequestRepository(prisma),
      new SettingChangeRepository(prisma)
    )
  })

  async function createFridaySlot(riderCap = 6, minRiders: number | null = 3) {
    return database.prisma.shiftSlot.create({
      data: { weekday: 5, startMinute: 1080, endMinute: 1380, riderCap, minRiders },
    })
  }

  describe('AC-7 & schema invariants: Postgres itself refuses invalid minimums and date changes', () => {
    test('ShiftSlot_minRiders_within_cap refuses minRiders above riderCap and minRiders <= 0 directly in Postgres', async () => {
      const { prisma } = database
      await expect(
        prisma.shiftSlot.create({ data: { weekday: 5, startMinute: 1080, endMinute: 1380, riderCap: 4, minRiders: 5 } })
      ).rejects.toThrow(/ShiftSlot_minRiders_within_cap/)

      await expect(
        prisma.shiftSlot.create({ data: { weekday: 5, startMinute: 1080, endMinute: 1380, riderCap: 4, minRiders: 0 } })
      ).rejects.toThrow(/ShiftSlot_minRiders_within_cap/)

      const valid = await prisma.shiftSlot.create({
        data: { weekday: 5, startMinute: 1080, endMinute: 1380, riderCap: 4, minRiders: 4 },
      })
      // Lowering riderCap directly in SQL below minRiders is also refused by the DB constraint.
      await expect(prisma.shiftSlot.update({ where: { id: valid.id }, data: { riderCap: 3 } })).rejects.toThrow(
        /ShiftSlot_minRiders_within_cap/
      )

      // Null and 1..riderCap succeed.
      await expect(
        prisma.shiftSlot.update({ where: { id: valid.id }, data: { minRiders: null } })
      ).resolves.toMatchObject({ minRiders: null })
    })

    test('ShiftDateChange constraints refuse closed with limit, empty open change, out-of-range cap, and duplicate slot+date', async () => {
      const { prisma } = database
      const slot = await createFridaySlot()

      await expect(
        prisma.shiftDateChange.create({
          data: { shiftSlotId: slot.id, date: TARGET_DATE, closed: true, riderCap: 2, changedByUserId: 'admin-1' },
        })
      ).rejects.toThrow(/ShiftDateChange_says_something/)

      await expect(
        prisma.shiftDateChange.create({
          data: { shiftSlotId: slot.id, date: TARGET_DATE, closed: false, riderCap: null, note: null, changedByUserId: 'admin-1' },
        })
      ).rejects.toThrow(/ShiftDateChange_says_something/)

      for (const badCap of [0, 51]) {
        await expect(
          prisma.shiftDateChange.create({
            data: { shiftSlotId: slot.id, date: TARGET_DATE, closed: false, riderCap: badCap, changedByUserId: 'admin-1' },
          })
        ).rejects.toThrow(/ShiftDateChange_riderCap_range/)
      }

      await prisma.shiftDateChange.create({
        data: { shiftSlotId: slot.id, date: TARGET_DATE, closed: true, riderCap: null, note: 'Holiday', changedByUserId: 'admin-1' },
      })
      await expect(
        prisma.shiftDateChange.create({
          data: { shiftSlotId: slot.id, date: TARGET_DATE, closed: false, riderCap: 2, changedByUserId: 'admin-1' },
        })
      ).rejects.toThrow(/Unique constraint/i)
    })
  })

  describe('AC-3: coming shifts on real rows never carries phone, booking time, or per-rider count', () => {
    test('a rider with a phone number appears with only courierId, name, swapOffered and ownTimes', async () => {
      const { prisma } = database
      const slot = await createFridaySlot()
      const rider = await addRider(prisma, {
        firstName: 'Nikos',
        lastName: 'Volos',
        phoneNumber: '+306912345678',
      })
      await shiftBookingService.book(rider.id, slot.id, TARGET_DATE, now)

      const result = await shiftDateService.coming(now)
      const shift = result.shifts.find((s) => s.shiftSlotId === slot.id && s.date === TARGET_DATE)!
      expect(shift.riders).toEqual([{ courierId: rider.id, name: 'Nikos Volos', swapOffered: false, ownTimes: null }])
      expect(Object.keys(shift.riders[0]!).sort()).toEqual(['courierId', 'name', 'ownTimes', 'swapOffered'])
      expect(JSON.stringify(result)).not.toMatch(/6912345678|phoneNumber|createdAt|bookedAt/)
    })
  })

  describe('AC-15 & AC-16: lowering a limit or closing ends no booking; 4 booked with limit 2 is full until <2 left; swaps still work', () => {
    test('lowering cap to 2 with 4 booked keeps all 4, refuses new bookings until 3 drop, and still lets swaps pass', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const slot = await createFridaySlot(6, 3)
      const riders = await Promise.all(
        ['A', 'B', 'C', 'D', 'E', 'F'].map((ch) => addRider(prisma, { firstName: `Rider${ch}`, lastName: 'Test' }))
      )

      const booked = []
      for (let i = 0; i < 4; i++) {
        booked.push(await shiftBookingService.book(riders[i]!.id, slot.id, TARGET_DATE, now))
      }
      const eventsBefore = await prisma.shiftBookingEvent.count()

      // Admin lowers the date's limit to 2.
      await shiftDateService.change(slot.id, TARGET_DATE, { closed: false, riderCap: 2, note: 'Quiet' }, null, admin.id, now)

      // AC-15: all 4 bookings stay BOOKED and no booking event was written by the date change.
      expect(await prisma.shiftBooking.count({ where: { shiftSlotId: slot.id, date: TARGET_DATE, status: EnumShiftBookingStatus.BOOKED } })).toBe(4)
      expect(await prisma.shiftBookingEvent.count()).toBe(eventsBefore)

      // AC-16: 5th rider cannot book (4 booked >= limit 2).
      await expect(shiftBookingService.book(riders[4]!.id, slot.id, TARGET_DATE, now)).rejects.toThrow(
        'This shift just filled up.'
      )

      // AC-16: swaps still work even while over the lowered limit (4 booked, limit 2).
      await shiftBookingService.offerSwap(riders[0]!.id, booked[0]!.id, now)
      const swappedIn = await shiftBookingService.take(riders[4]!.id, booked[0]!.id, now)
      expect(swappedIn.shiftSlotId).toBe(slot.id)

      // Drop 1 (3 left) -> still full for Rider F.
      await shiftBookingService.drop(riders[1]!.id, booked[1]!.id, now)
      await expect(shiftBookingService.book(riders[5]!.id, slot.id, TARGET_DATE, now)).rejects.toThrow(
        'This shift just filled up.'
      )

      // Drop 2 (2 left) -> still full for Rider F.
      await shiftBookingService.drop(riders[2]!.id, booked[2]!.id, now)
      await expect(shiftBookingService.book(riders[5]!.id, slot.id, TARGET_DATE, now)).rejects.toThrow(
        'This shift just filled up.'
      )

      // Drop 3 (1 left < 2) -> now Rider F can book, and capAtBooking records the date's limit (2, not 6).
      await shiftBookingService.drop(riders[3]!.id, booked[3]!.id, now)
      const newBooking = await shiftBookingService.book(riders[5]!.id, slot.id, TARGET_DATE, now)
      const storedBooking = await prisma.shiftBooking.findUniqueOrThrow({ where: { id: newBooking.id } })
      expect(storedBooking.capAtBooking).toBe(2)
    })

    test('closing a date keeps existing bookings untouched and refuses book, offerSwap and take', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const slot = await createFridaySlot(6, null)
      const r1 = await addRider(prisma, { firstName: 'R1' })
      const r2 = await addRider(prisma, { firstName: 'R2' })
      const r3 = await addRider(prisma, { firstName: 'R3' })

      const b1 = await shiftBookingService.book(r1.id, slot.id, TARGET_DATE, now)
      const b2 = await shiftBookingService.book(r2.id, slot.id, TARGET_DATE, now)
      // r2 offers a swap before the date closes.
      await shiftBookingService.offerSwap(r2.id, b2.id, now)
      const eventsBefore = await prisma.shiftBookingEvent.count()

      await shiftDateService.change(slot.id, TARGET_DATE, { closed: true, riderCap: null, note: 'New Year' }, null, admin.id, now)

      // AC-15: neither booking ended, no booking event written.
      expect(await prisma.shiftBooking.count({ where: { shiftSlotId: slot.id, date: TARGET_DATE, status: EnumShiftBookingStatus.BOOKED } })).toBe(2)
      expect(await prisma.shiftBookingEvent.count()).toBe(eventsBefore)

      // AC-20: book, offerSwap and take all refused with the spec sentence.
      await expect(shiftBookingService.book(r3.id, slot.id, TARGET_DATE, now)).rejects.toThrow(
        'This shift is closed on that date.'
      )
      await expect(shiftBookingService.offerSwap(r1.id, b1.id, now)).rejects.toThrow(
        'This shift is closed on that date.'
      )
      await expect(shiftBookingService.take(r3.id, b2.id, now)).rejects.toThrow('This shift is closed on that date.')
    })
  })

  describe('AC-17: both history rows commit atomically in one transaction; riders never see the admin; no-op writes nothing', () => {
    test('change and undo write ShiftSlotChange and SettingChange together, keeping prior times in before, and riders never see the admin', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, {
        role: ['ADMIN'],
        email: 'secret-admin@coop.test',
        displayName: 'Secret Admin Name',
      })
      const slot = await createFridaySlot(6, 3)

      const saved = await shiftDateService.change(
        slot.id,
        TARGET_DATE,
        { closed: true, riderCap: null, note: 'New Year' },
        null,
        admin.id,
        now
      )

      const slotChanges = await prisma.shiftSlotChange.findMany({ where: { shiftSlotId: slot.id } })
      const settingChanges = await prisma.settingChange.findMany({ where: { key: SHIFT_DATE_KEY, subject: slot.id } })
      expect(slotChanges).toHaveLength(1)
      expect(settingChanges).toHaveLength(1)
      expect(slotChanges[0]).toMatchObject({
        action: EnumShiftSlotChangeAction.DATE_CHANGED,
        changedByUserId: admin.id,
        before: null,
        after: { date: TARGET_DATE, startMinute: 1080, endMinute: 1380, closed: true, riderCap: null, note: 'New Year' },
      })
      expect(settingChanges[0]).toMatchObject({
        key: SHIFT_DATE_KEY,
        subject: slot.id,
        oldValue: null,
        newValue: { date: TARGET_DATE, startMinute: 1080, endMinute: 1380, closed: true, riderCap: null, note: 'New Year' },
      })

      // No-op save with identical values writes nothing to either history table.
      await shiftDateService.change(
        slot.id,
        TARGET_DATE,
        { closed: true, riderCap: null, note: 'New Year' },
        saved.updatedAt,
        admin.id,
        now
      )
      expect(await prisma.shiftSlotChange.count({ where: { shiftSlotId: slot.id } })).toBe(1)
      expect(await prisma.settingChange.count({ where: { key: SHIFT_DATE_KEY, subject: slot.id } })).toBe(1)

      // Move the slot's times, then edit the date change: `before` keeps the old times (1080..1380), `after` takes the new ones (1140..1440).
      await prisma.shiftSlot.update({ where: { id: slot.id }, data: { startMinute: 1140, endMinute: 1440 } })
      const edited = await shiftDateService.change(
        slot.id,
        TARGET_DATE,
        { closed: false, riderCap: 2, note: 'Half cover' },
        saved.updatedAt,
        admin.id,
        now
      )
      const secondChange = (
        await prisma.shiftSlotChange.findMany({
          where: { shiftSlotId: slot.id },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
      )[1]!
      expect(secondChange.before).toEqual({
        date: TARGET_DATE,
        startMinute: 1080,
        endMinute: 1380,
        closed: true,
        riderCap: null,
        note: 'New Year',
      })
      expect(secondChange.after).toEqual({
        date: TARGET_DATE,
        startMinute: 1140,
        endMinute: 1440,
        closed: false,
        riderCap: 2,
        note: 'Half cover',
      })

      // Undo deletes the row and writes DATE_RESTORED + SettingChange (newValue null).
      await shiftDateService.undo(slot.id, TARGET_DATE, edited.updatedAt, admin.id, now)
      expect(await prisma.shiftDateChange.count({ where: { shiftSlotId: slot.id } })).toBe(0)
      expect(await prisma.shiftSlotChange.count({ where: { shiftSlotId: slot.id } })).toBe(3)
      expect(await prisma.settingChange.count({ where: { key: SHIFT_DATE_KEY, subject: slot.id } })).toBe(3)

      // Riders' "What changed" reads the records without ever naming the admin.
      const riderView = await workRulesService.riderChanges({ page: 1, perPage: 10 }, 'en')
      expect(riderView.data).toHaveLength(3)
      for (const line of riderView.data) {
        expect(Object.keys(line).sort()).toEqual(['at', 'label', 'newText', 'oldText'])
      }
      expect(JSON.stringify(riderView)).not.toMatch(/secret-admin@coop\.test|Secret Admin Name|changedBy/)
      expect(JSON.stringify(riderView)).not.toContain(admin.id)
    })

    test('if SettingChange insert fails inside Postgres, change rolls back completely (no ShiftDateChange and no ShiftSlotChange)', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const slot = await createFridaySlot()

      // A temporary trigger on this test's fresh database forces the second history write to fail in Postgres.
      await prisma.$executeRawUnsafe(`
        CREATE FUNCTION fail_setting_change() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'simulated_setting_change_failure';
        END;
        $$ LANGUAGE plpgsql;
      `)
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER trg_fail_setting_change
        BEFORE INSERT ON "SettingChange"
        FOR EACH ROW EXECUTE FUNCTION fail_setting_change();
      `)

      await expect(
        shiftDateService.change(slot.id, TARGET_DATE, { closed: true, riderCap: null, note: 'Snow' }, null, admin.id, now)
      ).rejects.toThrow(/simulated_setting_change_failure/)

      // Nothing may have committed: neither the date change nor ShiftSlotChange nor SettingChange.
      expect(await prisma.shiftDateChange.count()).toBe(0)
      expect(await prisma.shiftSlotChange.count()).toBe(0)
      expect(await prisma.settingChange.count()).toBe(0)

      // Drop the trigger, save a real change, then re-enable the trigger and verify undo also rolls back whole.
      await prisma.$executeRawUnsafe(`DROP TRIGGER trg_fail_setting_change ON "SettingChange";`)
      const saved = await shiftDateService.change(
        slot.id,
        TARGET_DATE,
        { closed: true, riderCap: null, note: 'Snow' },
        null,
        admin.id,
        now
      )
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER trg_fail_setting_change
        BEFORE INSERT ON "SettingChange"
        FOR EACH ROW EXECUTE FUNCTION fail_setting_change();
      `)

      await expect(shiftDateService.undo(slot.id, TARGET_DATE, saved.updatedAt, admin.id, now)).rejects.toThrow(
        /simulated_setting_change_failure/
      )
      // The row is still there and no DATE_RESTORED row was left behind.
      expect(await prisma.shiftDateChange.count()).toBe(1)
      expect(await prisma.shiftSlotChange.count()).toBe(1)
      expect(await prisma.settingChange.count()).toBe(1)
    })

    test('if the transaction fails after SettingChange is written, change and undo both roll back SettingChange too', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const slot = await createFridaySlot()

      // Let the whole change() or undo() body run inside a real Postgres transaction, then throw before commit so
      // Postgres rolls it back; if SettingChange were written outside tx, it would survive the rollback.
      const abortNextTransaction = () =>
        jest.spyOn(bookings, 'transaction').mockImplementationOnce((work) =>
          prisma.$transaction(async (tx) => {
            await work(tx)
            throw new Error('simulated_failure_after_writes')
          })
        )

      abortNextTransaction()
      await expect(
        shiftDateService.change(slot.id, TARGET_DATE, { closed: true, riderCap: null, note: 'Snow' }, null, admin.id, now)
      ).rejects.toThrow('simulated_failure_after_writes')

      // Every write must have rolled back, including SettingChange.
      expect(await prisma.shiftDateChange.count()).toBe(0)
      expect(await prisma.shiftSlotChange.count()).toBe(0)
      expect(await prisma.settingChange.count()).toBe(0)

      // Save a real change, then fail the transaction after undo()'s writes and verify only the earlier rows remain.
      const saved = await shiftDateService.change(
        slot.id,
        TARGET_DATE,
        { closed: true, riderCap: null, note: 'Snow' },
        null,
        admin.id,
        now
      )

      abortNextTransaction()
      await expect(shiftDateService.undo(slot.id, TARGET_DATE, saved.updatedAt, admin.id, now)).rejects.toThrow(
        'simulated_failure_after_writes'
      )

      // The saved date change stays, and no new ShiftSlotChange or SettingChange row was left behind.
      expect(await prisma.shiftDateChange.count()).toBe(1)
      expect(await prisma.shiftSlotChange.count()).toBe(1)
      expect(await prisma.settingChange.count()).toBe(1)
    })
  })

  describe('AC-18: stale save refused with nothing written; two admins saving the same thing both succeed with one record', () => {
    test('stale seen is refused and writes nothing; two admins saving identical values both succeed with one record', async () => {
      const { prisma } = database
      const admin1 = await addUser(prisma, { role: ['ADMIN'] })
      const admin2 = await addUser(prisma, { role: ['ADMIN'] })
      const slot = await createFridaySlot()

      // Admin 1 saves cap 2; Admin 2 with stale seen (null) tries cap 3 -> refused, nothing written.
      const saved = await shiftDateService.change(
        slot.id,
        TARGET_DATE,
        { closed: false, riderCap: 2, note: 'First' },
        null,
        admin1.id,
        now
      )
      await expect(
        shiftDateService.change(
          slot.id,
          TARGET_DATE,
          { closed: false, riderCap: 3, note: 'Second' },
          null,
          admin2.id,
          now
        )
      ).rejects.toThrow('This date just changed. Look again.')

      expect(await prisma.shiftDateChange.findUnique({ where: { id: saved.id } })).toMatchObject({
        riderCap: 2,
        note: 'First',
      })
      expect(await prisma.shiftSlotChange.count({ where: { shiftSlotId: slot.id } })).toBe(1)
      expect(await prisma.settingChange.count({ where: { key: SHIFT_DATE_KEY, subject: slot.id } })).toBe(1)

      // Now two admins concurrently save the EXACT same close with the same `seen`: both succeed, only one new record.
      const [r1, r2] = await Promise.all([
        shiftDateService.change(
          slot.id,
          TARGET_DATE,
          { closed: true, riderCap: null, note: 'Same' },
          saved.updatedAt,
          admin1.id,
          now
        ),
        shiftDateService.change(
          slot.id,
          TARGET_DATE,
          { closed: true, riderCap: null, note: 'Same' },
          saved.updatedAt,
          admin2.id,
          now
        ),
      ])
      expect(r1.closed).toBe(true)
      expect(r2.closed).toBe(true)
      expect(r1.id).toBe(r2.id)
      // Total records: 1 from the first edit + 1 from the shared close = 2 (never 3).
      expect(await prisma.shiftSlotChange.count({ where: { shiftSlotId: slot.id } })).toBe(2)
      expect(await prisma.settingChange.count({ where: { key: SHIFT_DATE_KEY, subject: slot.id } })).toBe(2)
    })
  })

  describe('AC-19: concurrent booking and close on real Postgres, both lock orders forced deterministically', () => {
    test('order 1: close takes the lock first -> booking waits on the lock -> close commits -> booking is refused', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const rider = await addRider(prisma, { firstName: 'Eleni' })
      const slot = await createFridaySlot(6, null)

      const closeHoldingLock = deferred()
      const releaseClose = deferred()
      const realSave = dateChanges.save.bind(dateChanges)
      // Hold the transaction open right after saving the close, while lockOccurrence is still held in Postgres.
      jest.spyOn(dateChanges, 'save').mockImplementationOnce(async (...args) => {
        const result = await realSave(...args)
        closeHoldingLock.resolve()
        await releaseClose.promise
        return result
      })

      const closePromise = shiftDateService.change(
        slot.id,
        TARGET_DATE,
        { closed: true, riderCap: null, note: 'Storm' },
        null,
        admin.id,
        now
      )
      await closeHoldingLock.promise

      let bookFinished = false
      const bookPromise = shiftBookingService
        .book(rider.id, slot.id, TARGET_DATE, now)
        .finally(() => {
          bookFinished = true
        })

      try {
        // Prove Postgres actually blocked book() behind close()'s advisory lock.
        await waitForLockWaiter(prisma, () => bookFinished)
      } finally {
        releaseClose.resolve()
        await closePromise
      }

      const error = await bookPromise.catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ConflictException)
      expect((error as Error).message).toBe('This shift is closed on that date.')

      // Date is closed and zero bookings were created.
      expect(await prisma.shiftDateChange.findUnique({ where: { shiftSlotId_date: { shiftSlotId: slot.id, date: TARGET_DATE } } })).toMatchObject({
        closed: true,
        note: 'Storm',
      })
      expect(await prisma.shiftBooking.count({ where: { shiftSlotId: slot.id, date: TARGET_DATE } })).toBe(0)
    })

    test('order 2: booking takes the lock first -> close waits on the lock -> booking commits -> close commits (booking kept, nobody can book after)', async () => {
      const { prisma } = database
      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const rider1 = await addRider(prisma, { firstName: 'First' })
      const rider2 = await addRider(prisma, { firstName: 'Second' })
      const slot = await createFridaySlot(6, null)

      const bookHoldingLock = deferred()
      const releaseBook = deferred()
      const realCreateBooking = bookings.createBooking.bind(bookings)
      // Hold the booking transaction open right after inserting the booking, while lockOccurrence is still held.
      jest.spyOn(bookings, 'createBooking').mockImplementationOnce(async (...args) => {
        const result = await realCreateBooking(...args)
        bookHoldingLock.resolve()
        await releaseBook.promise
        return result
      })

      const bookPromise = shiftBookingService.book(rider1.id, slot.id, TARGET_DATE, now)
      await bookHoldingLock.promise

      let closeFinished = false
      const closePromise = shiftDateService
        .change(slot.id, TARGET_DATE, { closed: true, riderCap: null, note: 'Storm' }, null, admin.id, now)
        .finally(() => {
          closeFinished = true
        })

      try {
        // Prove Postgres actually blocked change() behind book()'s advisory lock.
        await waitForLockWaiter(prisma, () => closeFinished)
      } finally {
        releaseBook.resolve()
        await bookPromise
      }

      const closed = await closePromise
      expect(closed.closed).toBe(true)

      // Rider 1's booking landed before the close and stays BOOKED; date is closed; Rider 2 cannot book after it.
      const rows = await prisma.shiftBooking.findMany({ where: { shiftSlotId: slot.id, date: TARGET_DATE } })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ courierId: rider1.id, status: EnumShiftBookingStatus.BOOKED })

      await expect(shiftBookingService.book(rider2.id, slot.id, TARGET_DATE, now)).rejects.toThrow(
        'This shift is closed on that date.'
      )
    })
  })
})
