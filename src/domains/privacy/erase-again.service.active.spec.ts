import { Logger } from '@nestjs/common'
import { EnumDataRequestActionKind, EnumErasedRecordType } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { eventText } from 'src/domains/delivery-event/event-text'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { DataRequestRepository, ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { addCustomer, daysAgo, NOW, requestWorld, RequestWorld } from './data-request-fixtures.spec'
import { EraseAgainService } from './erase-again.service'
import { addEvent } from './privacy-fixtures.spec'

// Spec 0078 (row 46 slice 5), AC-28 and decision 46.64: erasing again, after a restore, what the erased list names.
// The real service on the real repositories on the fake database (privacy-fixtures.spec.ts); only the photo store is
// stood in for. Every test asks "what is left in the rows?". The customer of data-request-fixtures.spec.ts has
// d-ended and d-ended-2 (delivered), d-way (under way), d-case (an open complaint) and d-other (another person, on no
// list below), so a wrong rule leaves something behind or touches what it must not.

const { DELIVERY, QUOTE, SAVED_CUSTOMER, COURIER, PARTNER } = EnumErasedRecordType
// The moment every record on the test lists was erased: after the (restored) copy was made, a day before NOW.
const ERASED_AT = new Date(NOW.getTime() - 24 * 60 * 60 * 1000)
const onList = (recordType: EnumErasedRecordType, recordId: string, erasedAt: Date = ERASED_AT): ErasedRecordEntry => ({
  recordType,
  recordId,
  erasedAt,
})

describe('Erase again (spec 0078, AC-28)', () => {
  let world: RequestWorld
  let service: EraseAgainService
  let photosDeleted: string[]

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    world = requestWorld()
    addCustomer(world)
    photosDeleted = []
    const prisma = world.db.prisma
    const settings = { instanceConfig: { getTownName: async () => 'Βόλος' } } as unknown as ConfigDomainService
    const photoStorage = { delete: async (key: string) => void photosDeleted.push(key) } as unknown as StorageProvider
    service = new EraseAgainService(
      new DataSubjectRepository(prisma),
      new CustomerErasureRepository(prisma, new LocationRepository(prisma)),
      new CaseTextErasureRepository(prisma),
      settings,
      photoStorage,
      new DataRequestRepository(prisma)
    )
  })

  afterEach(() => jest.restoreAllMocks())

  // A case row with its words; the table name is the fake database's name for the Prisma model.
  const addCase = (table: string, id: string, deliveryId: string, extra: Record<string, unknown> = {}) =>
    world.db.add(table, { id, deliveryId, textErasedAt: null, ...extra })

  // Pay, status, who rode, and which deliveries and events exist: none of it may move.
  const ledger = () => ({
    deliveries: world.db.tables.delivery?.map((d) => [d.id, d.status, d.pay, d.fee, d.totalCompensation, d.courierId]),
    events: world.db.tables.deliveryEvent?.map((e) => [e.id, e.deliveryId, e.type]),
  })

  describe('a delivery', () => {
    test('one still under way in the restored copy is erased, and its pay, status and events stay as they are', async () => {
      const before = ledger()
      const result = await service.eraseAgain([onList(DELIVERY, 'd-way')], NOW)

      expect(result).toEqual({
        erased: 1,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(world.db.get('delivery', 'd-way')).toMatchObject({
        dropoffName: '',
        dropoffNotes: null,
        customerErasedAt: NOW,
        status: 'PICKED_UP',
        pay: 350,
      })
      expect(JSON.stringify(world.db.get('deliveryQuote', 'quote-d-way'))).not.toContain('Eleni')
      expect(ledger()).toEqual(before)
    })

    test('one with a case still open loses every case word and the photo too', async () => {
      Object.assign(world.db.get('complaint', 'c-open'), { photoKey: 'complaints/c-open.jpg' })
      addCase('deliveryIssue', 'issue-open', 'd-case', { note: 'Eleni was rude', handledAt: null })
      addCase('sosIncident', 'sos-open', 'd-case', { note: 'Eleni shouted', closedAt: null })
      addCase('reviewRequest', 'review-open', 'd-case', { status: 'OPEN', note: 'Eleni asks', answer: null })
      addCase('deliveryRemovalRequest', 'removal-open', 'd-case', { status: 'OPEN', note: 'Eleni wants out' })
      addCase('splitRequest', 'split-open', 'd-case', { status: 'OPEN', adminNote: 'Eleni lives far' })
      addCase('productReport', 'report-open', 'd-case', { note: 'Eleni says cold', resolution: null })
      const before = ledger()

      const result = await service.eraseAgain([onList(DELIVERY, 'd-case')], NOW)

      expect(result.erased).toBe(1)
      expect(world.db.get('complaint', 'c-open')).toMatchObject({ text: '', photoKey: null, textErasedAt: NOW })
      expect(photosDeleted).toEqual(['complaints/c-open.jpg'])
      expect(world.db.get('deliveryIssue', 'issue-open')).toMatchObject({ note: null, textErasedAt: NOW })
      expect(world.db.get('sosIncident', 'sos-open')).toMatchObject({ note: null, textErasedAt: NOW })
      expect(world.db.get('reviewRequest', 'review-open')).toMatchObject({ note: '', textErasedAt: NOW })
      expect(world.db.get('deliveryRemovalRequest', 'removal-open')).toMatchObject({ note: null, textErasedAt: NOW })
      expect(world.db.get('splitRequest', 'split-open')).toMatchObject({ adminNote: null, textErasedAt: NOW })
      expect(world.db.get('productReport', 'report-open')).toMatchObject({ note: null, textErasedAt: NOW })
      expect(world.db.get('delivery', 'd-case')).toMatchObject({ dropoffName: '', customerErasedAt: NOW })
      expect(ledger()).toEqual(before)
    })

    test('the notes on its events go too, and the events stay', async () => {
      addEvent(world.db, 'n-way', 'd-way', daysAgo(1), {
        type: 'CANCELED',
        ...eventText('REASSIGNED_WITH_NOTE', {
          droppedCourierId: 'rider-1',
          newCourierId: 'rider-2',
          policy: 'FULL_COMPENSATION',
          amount: 307,
          currency: 'EUR',
          note: 'Eleni asked for the side door',
          awardId: 'award-n-way',
        }),
      })
      await service.eraseAgain([onList(DELIVERY, 'd-way')], NOW)

      expect(JSON.stringify(world.db.get('deliveryEvent', 'n-way'))).not.toContain('side door')
      expect(world.db.get('deliveryEvent', 'n-way').messageCode).toBeTruthy()
    })

    test('a delivery that is not on the list is left whole, with its own open case', async () => {
      addCase('deliveryIssue', 'issue-other', 'd-other', { note: 'John was kind', handledAt: null })
      addCase('complaint', 'c-other-open', 'd-other', {
        status: 'OPEN',
        text: 'John waits',
        photoKey: 'complaints/john.jpg',
      })
      const untouched = () =>
        JSON.stringify([
          world.db.get('delivery', 'd-other'),
          world.db.get('deliveryQuote', 'quote-d-other'),
          world.db.get('complaint', 'c-other'),
          world.db.get('complaint', 'c-other-open'),
          world.db.get('deliveryIssue', 'issue-other'),
          world.db.get('deliveryEvent', 'n-other'),
          world.db.get('delivery', 'd-ended'),
        ])
      const before = untouched()

      await service.eraseAgain([onList(DELIVERY, 'd-case'), onList(DELIVERY, 'd-way')], NOW)

      expect(untouched()).toBe(before)
      expect(photosDeleted).not.toContain('complaints/john.jpg')
    })

    test('one already erased in the copy loses only the words of closed cases; an open one keeps its words', async () => {
      Object.assign(world.db.get('delivery', 'd-ended-2'), { customerErasedAt: daysAgo(30), dropoffName: '' })
      const complaintOn = { riderReply: null, outcome: null, withdrawnReason: null, withdrawnAt: null }
      addCase('complaint', 'c-closed-2', 'd-ended-2', {
        ...complaintOn,
        status: 'DECIDED',
        text: 'Eleni was upset',
        photoKey: 'complaints/c-closed-2.jpg',
        decidedAt: daysAgo(2),
        createdAt: daysAgo(5),
      })
      addCase('complaint', 'c-open-2', 'd-ended-2', {
        ...complaintOn,
        status: 'OPEN',
        text: 'Eleni opened this after the backup',
        photoKey: 'complaints/c-open-2.jpg',
        decidedAt: null,
        createdAt: daysAgo(1),
      })

      const result = await service.eraseAgain([onList(DELIVERY, 'd-ended-2')], NOW)

      expect(result).toEqual({
        erased: 1,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(world.db.get('complaint', 'c-closed-2')).toMatchObject({ text: '', photoKey: null, textErasedAt: NOW })
      expect(world.db.get('complaint', 'c-open-2')).toMatchObject({
        text: 'Eleni opened this after the backup',
        photoKey: 'complaints/c-open-2.jpg',
        textErasedAt: null,
      })
      expect(photosDeleted).toEqual(['complaints/c-closed-2.jpg'])
      // The delivery itself is not erased again: its erase time is the one it already had.
      expect(world.db.get('delivery', 'd-ended-2').customerErasedAt).toEqual(daysAgo(30))
    })

    test('a delivery not in this database counts as gone', async () => {
      const result = await service.eraseAgain([onList(DELIVERY, 'never-existed')], NOW)
      expect(result).toEqual({
        erased: 0,
        alreadyErased: 0,
        gone: 1,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
    })
  })

  describe('a quote and a saved customer', () => {
    test('a quote nobody ordered from is deleted, and one an order was made from is blanked', async () => {
      await service.eraseAgain([onList(QUOTE, 'q-unused'), onList(QUOTE, 'quote-d-way')], NOW)

      expect(world.db.has('deliveryQuote', 'q-unused')).toBe(false)
      expect(world.db.has('deliveryQuote', 'quote-d-way')).toBe(true)
      expect(world.db.get('deliveryQuote', 'quote-d-way')).toMatchObject({
        dropoffName: null,
        dropoffPhoneNumber: null,
      })
      expect(world.db.has('delivery', 'd-way')).toBe(true)
    })

    test("a saved customer is deleted, another restaurant's stays, and no chat line is written", async () => {
      const result = await service.eraseAgain([onList(SAVED_CUSTOMER, 'sc-1')], NOW)

      expect(result).toMatchObject({ erased: 1, alreadyErased: 0, gone: 0 })
      expect(world.db.has('savedCustomer', 'sc-1')).toBe(false)
      expect(world.db.has('savedCustomer', 'sc-2')).toBe(true)
      expect(world.chat.messages).toEqual([])
      expect(world.db.tables.chatMessage).toEqual([])
      expect(world.sent).not.toHaveBeenCalled()
    })

    test('a quote or a saved customer already gone is counted as gone', async () => {
      const result = await service.eraseAgain([onList(QUOTE, 'no-quote'), onList(SAVED_CUSTOMER, 'no-saved')], NOW)
      expect(result).toEqual({
        erased: 0,
        alreadyErased: 0,
        gone: 2,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
    })
  })

  describe('a rider and a restaurant', () => {
    const addRider = (id: string, deactivatedAt: Date | null) => {
      world.db.add('user', {
        id: `user-${id}`,
        role: ['COURIER'],
        email: `${id}@example.gr`,
        username: id,
        password: 'hash',
        credentialsChangedAt: null,
      })
      world.db.add('courier', { id, userId: `user-${id}`, deactivatedAt })
      world.db.add('chatThread', { id: `thread-${id}`, courierId: id, partnerId: null })
    }
    const addRestaurant = (id: string, disabledAt: Date | null) => {
      world.db.add('user', {
        id: `user-${id}`,
        role: ['PARTNER'],
        email: `${id}@example.gr`,
        username: null,
        password: 'hash',
        apiKeyHash: 'key',
        credentialsChangedAt: null,
      })
      world.db.add('partner', {
        id,
        name: 'Souvlaki Bar',
        userId: `user-${id}`,
        disabledAt,
        phoneNumber: '+302421012345',
        webhookUrl: 'https://x.example/hook',
      })
      world.db.add('chatThread', { id: `thread-${id}`, courierId: null, partnerId: id })
    }

    test('a deactivated rider is erased, and no request or action is written', async () => {
      addRider('rider-gone', daysAgo(30))
      const actionsBefore = world.db.tables.dataRequestAction?.length

      const result = await service.eraseAgain([onList(COURIER, 'rider-gone')], NOW)

      expect(result).toEqual({
        erased: 1,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(world.db.has('chatThread', 'thread-rider-gone')).toBe(false)
      expect(world.db.get('user', 'user-rider-gone')).toMatchObject({
        email: null,
        password: null,
        credentialsChangedAt: NOW,
      })
      expect(world.db.tables.dataRequestAction?.length).toBe(actionsBefore)
      expect(world.db.tables.dataRequest).toEqual([])
    })

    test('a rider still active in the copy is answered in left, and nothing of theirs is erased', async () => {
      addRider('rider-active', null)

      const result = await service.eraseAgain([onList(COURIER, 'rider-active')], NOW)

      expect(result).toEqual({
        erased: 0,
        alreadyErased: 0,
        gone: 0,
        left: [onList(COURIER, 'rider-active')],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(world.db.has('chatThread', 'thread-rider-active')).toBe(true)
      expect(world.db.get('user', 'user-rider-active').email).toBe('rider-active@example.gr')
    })

    test('a disabled restaurant is erased and named in restaurantsToAskAgain', async () => {
      addRestaurant('partner-gone', daysAgo(30))

      const result = await service.eraseAgain([onList(PARTNER, 'partner-gone')], NOW)

      expect(result).toEqual({
        erased: 1,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [onList(PARTNER, 'partner-gone')],
      })
      expect(world.db.has('chatThread', 'thread-partner-gone')).toBe(false)
      expect(world.db.get('partner', 'partner-gone')).toMatchObject({ phoneNumber: null, webhookUrl: null })
      expect(world.db.get('user', 'user-partner-gone')).toMatchObject({ email: null, apiKeyHash: null })
    })

    test('a restaurant still open in the copy is answered in left, and nothing of theirs is erased', async () => {
      addRestaurant('partner-open', null)

      const result = await service.eraseAgain([onList(PARTNER, 'partner-open')], NOW)

      expect(result).toEqual({
        erased: 0,
        alreadyErased: 0,
        gone: 0,
        left: [onList(PARTNER, 'partner-open')],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(world.db.has('chatThread', 'thread-partner-open')).toBe(true)
      expect(world.db.get('partner', 'partner-open').webhookUrl).toBe('https://x.example/hook')
    })

    test('restaurantsToAskAgain holds each restaurant erased again, and never a rider, open, gone, failed or already erased restaurant', async () => {
      addRestaurant('partner-erased-1', daysAgo(30))
      addRestaurant('partner-erased-2', daysAgo(20))
      addRestaurant('partner-open', null)
      addRestaurant('partner-fails', daysAgo(15))
      addRestaurant('partner-already', daysAgo(10))
      addRider('rider-gone', daysAgo(30))

      // partner-already was already erased by a real request in this database (ERASED action, erasedAt still null).
      world.db.add('dataRequest', { id: 'req-already' })
      world.db.add('erasedRecord', {
        id: 'er-already',
        requestId: 'req-already',
        recordType: PARTNER,
        recordId: 'partner-already',
        erasedAt: null,
      })
      world.db.add('dataRequestAction', {
        id: 'act-already',
        requestId: 'req-already',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: ERASED_AT,
      })

      world.db.failOn = (write, where) =>
        write === 'partner.update' && (where as { id?: string }).id === 'partner-fails'

      const result = await service.eraseAgain(
        [
          onList(PARTNER, 'partner-erased-1'),
          onList(PARTNER, 'partner-erased-2'),
          onList(COURIER, 'rider-gone'),
          onList(PARTNER, 'partner-open'),
          onList(PARTNER, 'partner-missing'),
          onList(PARTNER, 'partner-fails'),
          onList(PARTNER, 'partner-already'),
        ],
        NOW
      )

      expect(result).toEqual({
        erased: 3,
        alreadyErased: 1,
        gone: 1,
        left: [onList(PARTNER, 'partner-open')],
        failed: [onList(PARTNER, 'partner-fails')],
        restaurantsToAskAgain: [onList(PARTNER, 'partner-erased-1'), onList(PARTNER, 'partner-erased-2')],
      })
    })

    test('a rider or a restaurant not in this database counts as gone', async () => {
      const result = await service.eraseAgain([onList(COURIER, 'no-rider'), onList(PARTNER, 'no-restaurant')], NOW)
      expect(result).toEqual({
        erased: 0,
        alreadyErased: 0,
        gone: 2,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
    })
  })

  describe('running it twice, with a rider and a restaurant on the list', () => {
    const addPeopleToErase = () => {
      world.db.add('user', {
        id: 'user-r',
        role: ['COURIER'],
        email: 'nikos@example.gr',
        username: 'nikos',
        password: 'hash',
        credentialsChangedAt: null,
      })
      world.db.add('courier', { id: 'rider-r', userId: 'user-r', deactivatedAt: daysAgo(30) })
      world.db.add('chatThread', { id: 'thread-r', courierId: 'rider-r', partnerId: null })
      world.db.add('user', {
        id: 'user-p',
        role: ['PARTNER'],
        email: 'souvlaki@example.gr',
        username: null,
        password: 'hash',
        apiKeyHash: 'key',
        credentialsChangedAt: null,
      })
      world.db.add('partner', {
        id: 'partner-p',
        name: 'Souvlaki Bar',
        userId: 'user-p',
        disabledAt: daysAgo(30),
        phoneNumber: '+302421012345',
        webhookUrl: 'https://x.example/hook',
      })
      world.db.add('chatThread', { id: 'thread-p', courierId: null, partnerId: 'partner-p' })
    }
    const list = [onList(COURIER, 'rider-r'), onList(PARTNER, 'partner-p'), onList(DELIVERY, 'd-way')]

    test('the second run brings back no personal value and reports nothing in failed or left', async () => {
      addPeopleToErase()
      await service.eraseAgain(list, NOW)
      const afterFirst = JSON.parse(JSON.stringify(world.db.tables))
      const later = new Date(NOW.getTime() + 60_000)

      const second = await service.eraseAgain(list, later)

      expect(second).toMatchObject({ failed: [], left: [], gone: 0 })
      // Nothing personal is back.
      expect(world.db.get('user', 'user-r')).toMatchObject({ email: null, username: null, password: null })
      expect(world.db.get('user', 'user-p')).toMatchObject({ email: null, password: null, apiKeyHash: null })
      expect(world.db.get('partner', 'partner-p')).toMatchObject({ phoneNumber: null, webhookUrl: null })
      expect(world.db.has('chatThread', 'thread-r')).toBe(false)
      expect(world.db.has('chatThread', 'thread-p')).toBe(false)
      // The one thing that does change: erasing a login again stamps credentialsChangedAt with the second run's time
      // (the rider and the restaurant are erased again, not skipped). Everything else is as the first run left it.
      for (const id of ['user-r', 'user-p']) {
        expect(world.db.get('user', id).credentialsChangedAt).toEqual(later)
        Object.assign(world.db.get('user', id), { credentialsChangedAt: NOW })
      }
      expect(JSON.parse(JSON.stringify(world.db.tables))).toEqual(afterFirst)
    })
  })

  describe('a restored database that already holds the erase (B)', () => {
    // The database's own record of an erase: `erasedAt` null is a record that waits again.
    const databaseKnows = (recordType: EnumErasedRecordType, recordId: string, erasedAt: Date | null) => {
      if (!world.db.has('dataRequest', 'request-1')) world.db.add('dataRequest', { id: 'request-1' })
      return world.db.add('erasedRecord', {
        id: `known-${recordId}`,
        requestId: 'request-1',
        recordType,
        recordId,
        erasedAt,
      })
    }
    const addRider = (id: string, deactivatedAt: Date | null) => {
      world.db.add('user', {
        id: `user-${id}`,
        role: ['COURIER'],
        email: `${id}@example.gr`,
        username: id,
        password: 'hash',
        credentialsChangedAt: null,
      })
      world.db.add('courier', { id, userId: `user-${id}`, deactivatedAt })
      world.db.add('chatThread', { id: `thread-${id}`, courierId: id, partnerId: null })
    }
    const before = (hours: number) => new Date(ERASED_AT.getTime() - hours * 60 * 60 * 1000)
    const after = (hours: number) => new Date(ERASED_AT.getTime() + hours * 60 * 60 * 1000)

    test('a rider erased, come back, then backed up is neither erased nor in left: the same moment counts', async () => {
      addRider('rider-back', null)
      databaseKnows(COURIER, 'rider-back', ERASED_AT)

      const result = await service.eraseAgain([onList(COURIER, 'rider-back')], NOW)

      expect(result).toEqual({
        erased: 0,
        alreadyErased: 1,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(world.db.get('user', 'user-rider-back').email).toBe('rider-back@example.gr')
      expect(world.db.has('chatThread', 'thread-rider-back')).toBe(true)
    })

    test('the same when the database holds a LATER erase than the list', async () => {
      addRider('rider-back', null)
      databaseKnows(COURIER, 'rider-back', after(5))

      const result = await service.eraseAgain([onList(COURIER, 'rider-back')], NOW)

      expect(result).toMatchObject({ erased: 0, alreadyErased: 1, left: [] })
      expect(world.db.get('user', 'user-rider-back').email).toBe('rider-back@example.gr')
    })

    test('a delivery the database already shows erased is left exactly as it is', async () => {
      databaseKnows(DELIVERY, 'd-way', ERASED_AT)
      const untouched = JSON.stringify([
        world.db.get('delivery', 'd-way'),
        world.db.get('deliveryQuote', 'quote-d-way'),
      ])

      const result = await service.eraseAgain([onList(DELIVERY, 'd-way')], NOW)

      expect(result).toMatchObject({ erased: 0, alreadyErased: 1, failed: [] })
      expect(JSON.stringify([world.db.get('delivery', 'd-way'), world.db.get('deliveryQuote', 'quote-d-way')])).toBe(
        untouched
      )
    })

    test("a deactivated rider whose earlier erase the database holds, but not the list's later one, is erased", async () => {
      addRider('rider-again', daysAgo(40))
      databaseKnows(COURIER, 'rider-again', before(5))

      const result = await service.eraseAgain([onList(COURIER, 'rider-again')], NOW)

      expect(result).toEqual({
        erased: 1,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(world.db.get('user', 'user-rider-again').email).toBeNull()
      expect(world.db.has('chatThread', 'thread-rider-again')).toBe(false)
    })

    test('a record that waits again in the database (no erase time) is erased', async () => {
      addRider('rider-waits', daysAgo(40))
      databaseKnows(COURIER, 'rider-waits', null)

      const result = await service.eraseAgain([onList(COURIER, 'rider-waits')], NOW)

      expect(result).toMatchObject({ erased: 1, alreadyErased: 0 })
      expect(world.db.get('user', 'user-rider-waits').email).toBeNull()
    })

    test('an earlier erase in the database does not save a rider who is still active: they are left', async () => {
      addRider('rider-active', null)
      databaseKnows(COURIER, 'rider-active', before(5))

      const result = await service.eraseAgain([onList(COURIER, 'rider-active')], NOW)

      expect(result).toMatchObject({ erased: 0, alreadyErased: 0, left: [onList(COURIER, 'rider-active')] })
    })
  })

  describe('failures and running it again', () => {
    test('a record that fails is in failed and the records after it are still erased', async () => {
      world.db.failOn = (write, where) => write === 'delivery.update' && (where as { id?: string }).id === 'd-way'

      const result = await service.eraseAgain(
        [
          onList(QUOTE, 'q-unused'),
          onList(DELIVERY, 'd-way'),
          onList(DELIVERY, 'd-ended'),
          onList(SAVED_CUSTOMER, 'sc-1'),
        ],
        NOW
      )

      expect(result).toEqual({
        erased: 3,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [onList(DELIVERY, 'd-way')],
        restaurantsToAskAgain: [],
      })
      // All or nothing for the one that failed.
      expect(world.db.get('delivery', 'd-way')).toMatchObject({ dropoffName: 'Eleni Papadaki', customerErasedAt: null })
      expect(world.db.get('delivery', 'd-ended').customerErasedAt).toEqual(NOW)
      expect(world.db.has('savedCustomer', 'sc-1')).toBe(false)
    })

    test('the log names the type and id of a failure and never the customer', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error')
      world.db.failOn = (write) => write === 'delivery.update'

      await service.eraseAgain([onList(DELIVERY, 'd-way')], NOW)

      const text = logged.mock.calls.map((call) => String(call[0])).join('\n')
      expect(text).toContain('DELIVERY d-way')
      expect(text).not.toContain('Eleni')
    })

    test('a delivery the erase finds nothing to do on is a failure, not a silent success', async () => {
      // Another run erased it between the state read and the erase, so the rule finds nothing to do.
      world.db.onLock = (_table, id) => {
        if (id === 'd-way') Object.assign(world.db.get('delivery', 'd-way'), { customerErasedAt: daysAgo(1) })
      }
      const result = await service.eraseAgain([onList(DELIVERY, 'd-way')], NOW)
      expect(result).toEqual({
        erased: 0,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [onList(DELIVERY, 'd-way')],
        restaurantsToAskAgain: [],
      })
    })

    test('running it twice changes nothing more the second time', async () => {
      const list = [
        onList(DELIVERY, 'd-case'),
        onList(DELIVERY, 'd-way'),
        onList(QUOTE, 'q-unused'),
        onList(SAVED_CUSTOMER, 'sc-1'),
      ]
      await service.eraseAgain(list, NOW)
      const afterFirst = JSON.stringify(world.db.tables)

      const second = await service.eraseAgain(list, new Date(NOW.getTime() + 60_000))

      expect(JSON.stringify(world.db.tables)).toBe(afterFirst)
      // Both deliveries are erased already; the quote and the saved customer are gone.
      expect(second).toEqual({
        erased: 2,
        alreadyErased: 0,
        gone: 2,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
    })

    test('an empty list does nothing and answers zeros', async () => {
      const before = JSON.stringify(world.db.tables)
      expect(await service.eraseAgain([], NOW)).toEqual({
        erased: 0,
        alreadyErased: 0,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
      expect(JSON.stringify(world.db.tables)).toBe(before)
    })
  })
})
