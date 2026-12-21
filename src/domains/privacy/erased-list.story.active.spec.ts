import { EnumDataRequestOutcome, EnumDataRequestStatus, EnumErasedRecordType, EnumUserRole } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CourierAccountRepository } from 'src/persistence/repositories/courier-account.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { FormerPeopleErasureRepository } from 'src/persistence/repositories/former-people-erasure.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { PartnerAvailabilityChangeRepository } from 'src/persistence/repositories/partner-availability-change.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import {
  addCustomer,
  ADMIN,
  NOW,
  openRequest,
  recordsOf,
  requestWorld,
  RequestWorld,
} from './data-request-fixtures.spec'
import { EraseAgainService } from './erase-again.service'
import { erasedListJson, erasedListSince, mergedErasedList, parseErasedList } from './erased-list'
import { CUSTOMER_SECRETS } from './privacy-fixtures.spec'

// Spec 0078 (row 46 slice 5), AC-28, the operator's decision of 18 December: the whole story in one test. A backup is
// taken; a customer asks to be erased; the list is written; the database is restored from the backup, which has
// forgotten both the erase and the request; erase again repeats it; the list is written from the RESTORED database and
// must still hold the person; the database is restored a second time from the same backup; erase again, from the second
// list, erases the person again. The real services and repositories on the fake database; only the files are text.
//
// The scripts themselves are covered in privacy-scripts.active.spec.ts. Here each script's work is done by the same
// functions they call: findErasedSince, mergedErasedList, erasedListJson, parseErasedList and EraseAgainService.

const HOUR_MS = 60 * 60 * 1000

describe('A person erased on request stays erased across two restores (AC-28)', () => {
  // Fake timers pin DataRequestAction.createdAt (which defaults to `new Date()`) to NOW so tests never depend on the wall clock.
  beforeEach(() => {
    jest.useFakeTimers('modern')
    jest.setSystemTime(NOW)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  // What is stored of the customer (their phone, name and address) in the rows of their delivery and its quote.
  const customerLeftIn = (world: RequestWorld, deliveryId: string) => {
    const delivery = world.db.get('delivery', deliveryId)
    const quote = world.db.get('deliveryQuote', `quote-${deliveryId}`)
    const rows = [
      delivery,
      quote,
      ...(world.db.tables.location ?? []).filter((row) =>
        [delivery.dropoffLocationId, quote.dropoffLocationId].includes(row.id)
      ),
    ]
    return CUSTOMER_SECRETS.filter((secret) => JSON.stringify(rows).includes(secret))
  }

  // A database restored from the backup: the same rows as when the backup was made, and nothing since.
  function restoredFrom(backup: RequestWorld['db']['tables']): { world: RequestWorld; eraseAgain: EraseAgainService } {
    const world = requestWorld()
    world.db.tables = structuredClone(backup)
    const prisma = world.db.prisma
    const eraseAgain = new EraseAgainService(
      new DataSubjectRepository(prisma),
      new CustomerErasureRepository(prisma, new LocationRepository(prisma)),
      new CaseTextErasureRepository(prisma),
      { instanceConfig: { getTownName: async () => 'Βόλος' } } as unknown as ConfigDomainService,
      { delete: async () => undefined } as unknown as StorageProvider,
      world.requests
    )
    return { world, eraseAgain }
  }

  // What scripts/privacyErasedList.ts does: read the file there, ask the database, merge, write.
  async function writeList(world: RequestWorld, fileText: string | null, now: Date): Promise<string> {
    const last = fileText === null ? [] : parseErasedList(fileText).records
    const known = await world.requests.findErasedSince(erasedListSince(now))
    return erasedListJson(mergedErasedList(known, last, now), now)
  }

  const keys = (records: ErasedRecordEntry[]) => records.map((r) => `${r.recordType} ${r.recordId}`).sort()

  test('backup, erase on request, list, restore, erase again, list, second restore, erase again', async () => {
    // 1. The live database holds the customer, and the backup is taken.
    const live = requestWorld()
    addCustomer(live)
    const backup = structuredClone(live.db.tables)
    expect(customerLeftIn(live, 'd-ended').length).toBeGreaterThan(0)

    // 2. The customer asks to be erased, and it is done.
    const request = await openRequest(live, { confirmed: true })
    await live.service.erase(request, true, ADMIN, NOW)
    expect(customerLeftIn(live, 'd-ended')).toEqual([])
    expect(live.db.has('deliveryQuote', 'q-unused')).toBe(false)
    expect(live.db.has('savedCustomer', 'sc-1')).toBe(false)

    // 3. The list is written (the first one, so there is no file before it).
    const list1 = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    const erasedOnRequest = parseErasedList(list1).records
    expect(keys(erasedOnRequest)).toEqual(
      expect.arrayContaining(['DELIVERY d-ended', 'DELIVERY d-ended-2', 'QUOTE q-unused', 'SAVED_CUSTOMER sc-1'])
    )
    // Every record has the moment it was really erased.
    for (const record of erasedOnRequest) expect(record.erasedAt).toEqual(NOW)

    // 4. The database is restored from the backup: the customer is back, and it knows nothing of the request.
    const first = restoredFrom(backup)
    expect(customerLeftIn(first.world, 'd-ended').length).toBeGreaterThan(0)
    expect(await first.world.requests.findErasedSince(erasedListSince(NOW))).toEqual([])

    // 5. Erase again, from the list: the customer is gone again, and the other person is untouched.
    const firstResult = await first.eraseAgain.eraseAgain(
      parseErasedList(list1).records,
      new Date(NOW.getTime() + 2 * HOUR_MS)
    )
    expect(firstResult).toMatchObject({ failed: [], left: [] })
    expect(firstResult.erased).toBeGreaterThanOrEqual(4)
    expect(customerLeftIn(first.world, 'd-ended')).toEqual([])
    expect(customerLeftIn(first.world, 'd-ended-2')).toEqual([])
    expect(first.world.db.has('deliveryQuote', 'q-unused')).toBe(false)
    expect(first.world.db.has('savedCustomer', 'sc-1')).toBe(false)
    expect(first.world.db.get('delivery', 'd-other').customerErasedAt).toBeNull()
    expect(first.world.db.get('delivery', 'd-other').dropoffName).toBe('John Smith')

    // 6. The list is written from the RESTORED database, which knows nothing of the request: the person must stay.
    const list2 = await writeList(first.world, list1, new Date(NOW.getTime() + 3 * HOUR_MS))
    expect(keys(parseErasedList(list2).records)).toEqual(keys(erasedOnRequest))
    for (const record of parseErasedList(list2).records) expect(record.erasedAt).toEqual(NOW)

    // 7. The database is restored a second time from the same backup, and erase again reads the second list.
    const second = restoredFrom(backup)
    expect(customerLeftIn(second.world, 'd-ended').length).toBeGreaterThan(0)
    const secondResult = await second.eraseAgain.eraseAgain(
      parseErasedList(list2).records,
      new Date(NOW.getTime() + 4 * HOUR_MS)
    )

    // 8. The person is gone, and still on the list.
    expect(secondResult).toMatchObject({ failed: [], left: [] })
    expect(secondResult.erased).toBe(firstResult.erased)
    expect(customerLeftIn(second.world, 'd-ended')).toEqual([])
    expect(customerLeftIn(second.world, 'd-ended-2')).toEqual([])
    expect(second.world.db.has('savedCustomer', 'sc-1')).toBe(false)
    const list3 = await writeList(second.world, list2, new Date(NOW.getTime() + 5 * HOUR_MS))
    expect(keys(parseErasedList(list3).records)).toEqual(keys(erasedOnRequest))
  })

  test('the person leaves the list only 90 days after the erase, restored or not', async () => {
    const live = requestWorld()
    addCustomer(live)
    const request = await openRequest(live, { confirmed: true })
    await live.service.erase(request, true, ADMIN, NOW)
    const list1 = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    const restored = restoredFrom(live.db.tables).world
    restored.db.tables.erasedRecord = []

    const justInside = new Date(NOW.getTime() + 90 * 24 * HOUR_MS)
    const justOutside = new Date(NOW.getTime() + 90 * 24 * HOUR_MS + 1)

    expect(keys(parseErasedList(await writeList(restored, list1, justInside)).records)).toContain('DELIVERY d-ended')
    expect(keys(parseErasedList(await writeList(restored, list1, justOutside)).records)).not.toContain(
      'DELIVERY d-ended'
    )
  })

  test('a rider erased by a real run is listed at once, erased again after restore, and stays on the restored list', async () => {
    const live = requestWorld()
    live.db.add('user', {
      id: 'user-r',
      role: ['COURIER'],
      email: 'nikos@example.gr',
      username: 'nikos',
      password: 'hash',
      credentialsChangedAt: null,
    })
    live.db.add('courier', {
      id: 'rider-r',
      userId: 'user-r',
      deactivatedAt: new Date(NOW.getTime() - 30 * 24 * HOUR_MS),
    })
    live.db.add('chatThread', { id: 'thread-r', courierId: 'rider-r', partnerId: null })
    live.db.add('locationNote', { id: 'note-r', courierId: 'rider-r', note: 'Side gate' })
    const backup = structuredClone(live.db.tables)

    // 1. Real erase via DataRequestService.erase: record's own erasedAt stays null, yet it is listed at once.
    const request = await openRequest(live, { courierId: 'rider-r', confirmed: true })
    await live.service.erase(request, true, ADMIN, NOW)
    expect(recordsOf(live, request)).toEqual([
      expect.objectContaining({ recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: null }),
    ])

    const list1 = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    expect(parseErasedList(list1).records).toEqual([
      { recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: NOW },
    ])

    // 2. Older backup restored: login, chat and address note are back, and the DB knows no request.
    const restored = restoredFrom(backup)
    expect(restored.world.db.get('user', 'user-r').email).toBe('nikos@example.gr')
    expect(restored.world.db.has('chatThread', 'thread-r')).toBe(true)
    expect(restored.world.db.has('locationNote', 'note-r')).toBe(true)
    expect(await restored.world.requests.findErasedSince(erasedListSince(NOW))).toEqual([])

    // 3. Erase again clears login, chat and address note, and does not add a rider to restaurantsToAskAgain.
    const result = await restored.eraseAgain.eraseAgain(
      parseErasedList(list1).records,
      new Date(NOW.getTime() + 2 * HOUR_MS)
    )
    expect(result).toEqual({
      erased: 1,
      alreadyErased: 0,
      gone: 0,
      left: [],
      failed: [],
      restaurantsToAskAgain: [],
    })
    expect(restored.world.db.get('user', 'user-r')).toMatchObject({ email: null, username: null, password: null })
    expect(restored.world.db.has('chatThread', 'thread-r')).toBe(false)
    expect(restored.world.db.has('locationNote', 'note-r')).toBe(false)

    // 4. A list written from the restored database still holds the rider, dated by the original run.
    const list2 = await writeList(restored.world, list1, new Date(NOW.getTime() + 3 * HOUR_MS))
    expect(parseErasedList(list2).records).toEqual([
      { recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: NOW },
    ])
  })

  test('a restaurant erased by a real run is listed at once, erased again after restore, stays on the list, and a new request restores its 5-year erase', async () => {
    const live = requestWorld()
    const disabledAt = new Date(NOW.getTime() - 30 * 24 * HOUR_MS)
    live.db.add('user', {
      id: 'user-p',
      role: ['PARTNER'],
      email: 'taverna@example.gr',
      username: null,
      password: 'hash',
      apiKeyHash: 'secret-key-hash',
      credentialsChangedAt: null,
    })
    live.db.add('partner', {
      id: 'partner-r',
      name: 'Volos Taverna',
      userId: 'user-p',
      disabledAt,
      personalErasedAt: null,
      phoneNumber: '+302421099999',
      webhookUrl: 'https://taverna.example.gr/hook',
    })
    live.db.add('chatThread', { id: 'thread-p', courierId: null, partnerId: 'partner-r' })
    live.db.add('savedCustomer', {
      id: 'sc-p',
      partnerId: 'partner-r',
      name: 'Kostas',
      phone: '+306900000000',
    })
    const backup = structuredClone(live.db.tables)

    // 1. Real erase via DataRequestService.erase: record's own erasedAt stays null, yet it is listed at once.
    const request = await openRequest(live, { partnerId: 'partner-r', confirmed: true })
    await live.service.erase(request, true, ADMIN, NOW)
    expect(recordsOf(live, request)).toEqual([
      expect.objectContaining({ recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: null }),
    ])

    const list1 = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    expect(parseErasedList(list1).records).toEqual([
      { recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: NOW },
    ])

    // 2. Older backup restored: saved customer, chat, phone and login are back.
    const restored = restoredFrom(backup)
    expect(restored.world.db.has('savedCustomer', 'sc-p')).toBe(true)
    expect(restored.world.db.has('chatThread', 'thread-p')).toBe(true)
    expect(restored.world.db.get('partner', 'partner-r').phoneNumber).toBe('+302421099999')
    expect(restored.world.db.get('user', 'user-p').email).toBe('taverna@example.gr')
    expect(await restored.world.requests.findErasedSince(erasedListSince(NOW))).toEqual([])

    // 3. Erase again clears saved customers, chat, phone and login, and names the restaurant in restaurantsToAskAgain.
    const result = await restored.eraseAgain.eraseAgain(
      parseErasedList(list1).records,
      new Date(NOW.getTime() + 2 * HOUR_MS)
    )
    expect(result).toEqual({
      erased: 1,
      alreadyErased: 0,
      gone: 0,
      left: [],
      failed: [],
      restaurantsToAskAgain: [{ recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: NOW }],
    })
    expect(restored.world.db.has('savedCustomer', 'sc-p')).toBe(false)
    expect(restored.world.db.has('chatThread', 'thread-p')).toBe(false)
    expect(restored.world.db.get('partner', 'partner-r')).toMatchObject({ phoneNumber: null, webhookUrl: null })
    expect(restored.world.db.get('user', 'user-p')).toMatchObject({
      email: null,
      password: null,
      apiKeyHash: null,
    })

    // 4. A list written from the restored database still holds the restaurant.
    const list2 = await writeList(restored.world, list1, new Date(NOW.getTime() + 3 * HOUR_MS))
    expect(parseErasedList(list2).records).toEqual([
      { recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: NOW },
    ])

    // 5. Before a new request is run, the 5-year step does not find the restaurant; after a real new request, erase
    //    again no longer names it and FormerPeopleErasureRepository.findRestaurantsDue finds it.
    const formerPeople = new FormerPeopleErasureRepository(restored.world.db.prisma)
    const futureCutoff = new Date(NOW.getTime() + HOUR_MS)
    expect(await formerPeople.findRestaurantsDue(futureCutoff)).toEqual([])

    const later = new Date(NOW.getTime() + 4 * HOUR_MS)
    jest.setSystemTime(later)
    const newRequest = await openRequest(restored.world, { partnerId: 'partner-r', confirmed: true })
    await restored.world.service.erase(newRequest, true, ADMIN, later)

    const afterNewRequest = await restored.eraseAgain.eraseAgain(
      parseErasedList(list2).records,
      new Date(NOW.getTime() + 5 * HOUR_MS)
    )
    expect(afterNewRequest).toEqual({
      erased: 0,
      alreadyErased: 1,
      gone: 0,
      left: [],
      failed: [],
      restaurantsToAskAgain: [],
    })
    expect(await formerPeople.findRestaurantsDue(futureCutoff)).toEqual(['partner-r'])
  })

  test('a rider erased by a real run, come back with a new email, then backed up is alreadyErased and untouched', async () => {
    const live = requestWorld()
    addCustomer(live)
    live.db.add('user', {
      id: 'user-r',
      role: ['COURIER'],
      email: 'nikos@example.gr',
      username: 'nikos',
      password: 'hash',
      credentialsChangedAt: null,
    })
    live.db.add('courier', {
      id: 'rider-r',
      userId: 'user-r',
      deactivatedAt: new Date(NOW.getTime() - 30 * 24 * HOUR_MS),
    })
    const request = await openRequest(live, { courierId: 'rider-r', confirmed: true })
    await live.service.erase(request, true, ADMIN, NOW)
    // The record's own erasedAt stays null until the 5-year step; never set by hand.
    expect(recordsOf(live, request)).toEqual([
      expect.objectContaining({ recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: null }),
    ])
    const list = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    expect(parseErasedList(list).records).toEqual([
      { recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: NOW },
    ])

    // The rider comes back after the erase, and then the backup is made: it holds the erase and an active rider.
    Object.assign(live.db.get('courier', 'rider-r'), { deactivatedAt: null })
    Object.assign(live.db.get('user', 'user-r'), { email: 'nikos-new@example.gr', password: 'new-hash' })
    live.db.add('chatThread', { id: 'thread-r-new', courierId: 'rider-r', partnerId: null })
    const { world, eraseAgain } = restoredFrom(live.db.tables)
    const before = JSON.stringify(world.db.tables)

    const result = await eraseAgain.eraseAgain(parseErasedList(list).records, new Date(NOW.getTime() + 2 * HOUR_MS))

    expect(result).toEqual({
      erased: 0,
      alreadyErased: 1,
      gone: 0,
      left: [],
      failed: [],
      restaurantsToAskAgain: [],
    })
    expect(world.db.get('user', 'user-r').email).toBe('nikos-new@example.gr')
    expect(world.db.has('chatThread', 'thread-r-new')).toBe(true)
    expect(JSON.stringify(world.db.tables)).toBe(before)
  })

  // Row 296 (review): a rider erased on request who comes back through the real CourierAccountRepository.reactivate,
  // then erased list -> restore -> erase again answers alreadyErased and leaves the database untouched (both on a
  // backup taken after the return and on one taken between the erase and the return).
  test('a rider erased on request, reactivated through the real repository, listed and restored is alreadyErased and untouched', async () => {
    const live = requestWorld()
    live.db.add('user', {
      id: 'user-r',
      role: ['COURIER'],
      email: 'nikos@example.gr',
      username: 'nikos',
      password: 'hash',
      credentialsChangedAt: null,
    })
    live.db.add('courier', {
      id: 'rider-r',
      userId: 'user-r',
      deactivatedAt: new Date(NOW.getTime() - 30 * 24 * HOUR_MS),
      personalErasedAt: null,
    })
    live.db.add('chatThread', { id: 'thread-r', courierId: 'rider-r', partnerId: null })

    // 1. Erase on request at NOW.
    const request = await openRequest(live, { courierId: 'rider-r', confirmed: true })
    await live.service.erase(request, true, ADMIN, NOW)
    expect(recordsOf(live, request)).toEqual([
      expect.objectContaining({ recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: null }),
    ])
    const listBeforeReturn = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    const backupBetween = structuredClone(live.db.tables)

    // 2. Later, the rider comes back through the REAL CourierAccountRepository.reactivate.
    const returnAt = new Date(NOW.getTime() + 2 * HOUR_MS)
    jest.setSystemTime(returnAt)
    const accounts = new CourierAccountRepository(live.db.prisma)
    const reactivated = await accounts.reactivate('rider-r', ADMIN, 'Came back', returnAt, 'nikos-back@example.gr')
    expect(reactivated).toEqual({ outcome: 'DONE', userId: 'user-r' })

    // The waiting record is settled with the real erase date (not waiting and not dated today), and the request closed.
    expect(recordsOf(live, request)).toEqual([
      expect.objectContaining({ recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: NOW }),
    ])
    expect(live.db.get('dataRequest', request)).toMatchObject({
      status: EnumDataRequestStatus.CLOSED,
      outcome: EnumDataRequestOutcome.WITHDRAWN,
      closedByUserId: ADMIN,
      closedAt: returnAt,
    })

    // Post-return activity on the working rider, then backup and list.
    live.db.add('chatThread', { id: 'thread-r-back', courierId: 'rider-r', partnerId: null })
    const backupAfterReturn = structuredClone(live.db.tables)
    const listAfterReturn = await writeList(live, null, new Date(NOW.getTime() + 3 * HOUR_MS))
    expect(parseErasedList(listAfterReturn).records).toEqual([
      { recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: NOW },
    ])

    // 3. Restoring the post-return backup: erase again answers alreadyErased and touches nothing.
    const afterReturn = restoredFrom(backupAfterReturn)
    const afterReturnBefore = JSON.stringify(afterReturn.world.db.tables)
    for (const list of [listAfterReturn, listBeforeReturn]) {
      const result = await afterReturn.eraseAgain.eraseAgain(
        parseErasedList(list).records,
        new Date(NOW.getTime() + 4 * HOUR_MS)
      )
      expect(result).toEqual({
        erased: 0,
        alreadyErased: 1,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
    }
    expect(afterReturn.world.db.get('user', 'user-r').email).toBe('nikos-back@example.gr')
    expect(afterReturn.world.db.has('chatThread', 'thread-r-back')).toBe(true)
    expect(JSON.stringify(afterReturn.world.db.tables)).toBe(afterReturnBefore)

    // 4. Restoring a backup taken between erase and return: if the settled record had been dated returnAt instead of
    //    NOW, listAfterReturn would carry returnAt > NOW and eraseAgain would wrongly repeat the erase here.
    const between = restoredFrom(backupBetween)
    const betweenBefore = JSON.stringify(between.world.db.tables)
    const betweenResult = await between.eraseAgain.eraseAgain(
      parseErasedList(listAfterReturn).records,
      new Date(NOW.getTime() + 4 * HOUR_MS)
    )
    expect(betweenResult).toEqual({
      erased: 0,
      alreadyErased: 1,
      gone: 0,
      left: [],
      failed: [],
      restaurantsToAskAgain: [],
    })
    expect(JSON.stringify(between.world.db.tables)).toBe(betweenBefore)
  })

  // Row 296 (review): the same real-return story for a restaurant through PartnerAvailabilityChangeRepository.enable.
  test('a restaurant erased on request, enabled through the real repository, listed and restored is alreadyErased and untouched', async () => {
    const live = requestWorld()
    const disabledAt = new Date(NOW.getTime() - 30 * 24 * HOUR_MS)
    live.db.add('user', {
      id: 'user-p',
      role: ['PARTNER'],
      email: 'taverna@example.gr',
      username: null,
      password: 'hash',
      apiKeyHash: 'secret-key-hash',
      apiKeyCreatedAt: disabledAt,
      apiKeyRemovedByResetAt: null,
      credentialsChangedAt: null,
    })
    live.db.add('partner', {
      id: 'partner-r',
      name: 'Volos Taverna',
      logo: null,
      userId: 'user-p',
      pickupLocationId: 'restaurant-2',
      usualPrepMinutes: 15,
      busyExtraMinutes: null,
      pausedUntil: null,
      disabledAt,
      disabledReason: 'Closed for winter',
      personalErasedAt: null,
      phoneNumber: '+302421099999',
      webhookUrl: 'https://taverna.example.gr/hook',
      createdAt: disabledAt,
      updatedAt: disabledAt,
    })
    live.db.add('chatThread', { id: 'thread-p', courierId: null, partnerId: 'partner-r' })
    live.db.add('savedCustomer', { id: 'sc-p', partnerId: 'partner-r', name: 'Kostas', phone: '+306900000000' })

    // 1. Erase on request at NOW.
    const request = await openRequest(live, { partnerId: 'partner-r', confirmed: true })
    await live.service.erase(request, true, ADMIN, NOW)
    expect(recordsOf(live, request)).toEqual([
      expect.objectContaining({ recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: null }),
    ])
    const listBeforeReturn = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    const backupBetween = structuredClone(live.db.tables)

    // 2. Later, an admin enables the restaurant through the REAL PartnerAvailabilityChangeRepository.enable with a new email (row 297).
    const returnAt = new Date(NOW.getTime() + 2 * HOUR_MS)
    jest.setSystemTime(returnAt)
    const availability = new PartnerAvailabilityChangeRepository(live.db.prisma)
    const enabled = await availability.enable(
      'partner-r',
      EnumUserRole.ADMIN,
      ADMIN,
      returnAt,
      'taverna-back@example.gr'
    )
    expect(enabled).not.toBe('ERASED')
    expect(enabled).not.toBe('NEEDS_EMAIL')
    expect(live.db.get('partner', 'partner-r').disabledAt).toBeNull()
    expect(live.db.get('user', 'user-p').email).toBe('taverna-back@example.gr')

    // The waiting record is settled with the real erase date (not waiting and not dated today), and the request closed.
    expect(recordsOf(live, request)).toEqual([
      expect.objectContaining({ recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: NOW }),
    ])
    expect(live.db.get('dataRequest', request)).toMatchObject({
      status: EnumDataRequestStatus.CLOSED,
      outcome: EnumDataRequestOutcome.WITHDRAWN,
      closedByUserId: ADMIN,
      closedAt: returnAt,
    })

    // Post-return activity on the working restaurant, then backup and list.
    live.db.get('partner', 'partner-r').phoneNumber = '+302421088888'
    live.db.add('chatThread', { id: 'thread-p-back', courierId: null, partnerId: 'partner-r' })
    live.db.add('savedCustomer', { id: 'sc-p-back', partnerId: 'partner-r', name: 'Anna', phone: '+306911111111' })
    const backupAfterReturn = structuredClone(live.db.tables)
    const listAfterReturn = await writeList(live, null, new Date(NOW.getTime() + 3 * HOUR_MS))
    expect(parseErasedList(listAfterReturn).records).toEqual([
      { recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: NOW },
    ])

    // 3. Restoring the post-return backup: erase again answers alreadyErased and touches nothing.
    const afterReturn = restoredFrom(backupAfterReturn)
    const afterReturnBefore = JSON.stringify(afterReturn.world.db.tables)
    for (const list of [listAfterReturn, listBeforeReturn]) {
      const result = await afterReturn.eraseAgain.eraseAgain(
        parseErasedList(list).records,
        new Date(NOW.getTime() + 4 * HOUR_MS)
      )
      expect(result).toEqual({
        erased: 0,
        alreadyErased: 1,
        gone: 0,
        left: [],
        failed: [],
        restaurantsToAskAgain: [],
      })
    }
    expect(afterReturn.world.db.get('partner', 'partner-r').phoneNumber).toBe('+302421088888')
    expect(afterReturn.world.db.has('chatThread', 'thread-p-back')).toBe(true)
    expect(afterReturn.world.db.has('savedCustomer', 'sc-p-back')).toBe(true)
    expect(JSON.stringify(afterReturn.world.db.tables)).toBe(afterReturnBefore)

    // 4. Restoring a backup taken between erase and return: if the settled record had been dated returnAt instead of
    //    NOW, listAfterReturn would carry returnAt > NOW and eraseAgain would wrongly repeat the erase here.
    const between = restoredFrom(backupBetween)
    const betweenBefore = JSON.stringify(between.world.db.tables)
    const betweenResult = await between.eraseAgain.eraseAgain(
      parseErasedList(listAfterReturn).records,
      new Date(NOW.getTime() + 4 * HOUR_MS)
    )
    expect(betweenResult).toEqual({
      erased: 0,
      alreadyErased: 1,
      gone: 0,
      left: [],
      failed: [],
      restaurantsToAskAgain: [],
    })
    expect(JSON.stringify(between.world.db.tables)).toBe(betweenBefore)
  })

  // Row 296, agy's review, gap 4: erased twice, with a return between. The backup is from while they worked again: it
  // knows the first erase only, so the second one must not read as done already. They are still a member in that copy, so
  // erase again leaves them and names them (decision 46.64's `left`); once an admin ends the membership, it erases them.
  describe('erased, back, gone and erased again, then a backup from between is restored', () => {
    const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR_MS)
    const NOTHING = { erased: 0, alreadyErased: 0, gone: 0, left: [], failed: [], restaurantsToAskAgain: [] }

    test('a rider: left, not alreadyErased; erased once deactivated in the restored copy', async () => {
      const live = requestWorld()
      live.db.add('user', {
        id: 'user-r',
        role: ['COURIER'],
        email: 'nikos@example.gr',
        username: 'nikos',
        password: 'hash',
        credentialsChangedAt: null,
      })
      live.db.add('courier', { id: 'rider-r', userId: 'user-r', deactivatedAt: at(-720), personalErasedAt: null })

      // 1. The first erase, and the list written after it.
      const firstRequest = await openRequest(live, { courierId: 'rider-r', confirmed: true })
      await live.service.erase(firstRequest, true, ADMIN, NOW)
      const list1 = await writeList(live, null, at(1))

      // 2. They come back; the backup is taken while they work.
      jest.setSystemTime(at(2))
      const accounts = new CourierAccountRepository(live.db.prisma)
      const back = await accounts.reactivate('rider-r', ADMIN, null, at(2), 'nikos-back@example.gr')
      expect(back).toEqual({ outcome: 'DONE', userId: 'user-r' })
      live.db.add('chatThread', { id: 'thread-r-back', courierId: 'rider-r', partnerId: null })
      const backup = structuredClone(live.db.tables)

      // 3. They leave, ask again and are erased again: the list now has the second erase's moment.
      jest.setSystemTime(at(4))
      live.db.get('courier', 'rider-r').deactivatedAt = at(3)
      const secondRequest = await openRequest(live, { courierId: 'rider-r', confirmed: true })
      await live.service.erase(secondRequest, true, ADMIN, at(4))
      expect(live.db.has('chatThread', 'thread-r-back')).toBe(false)
      const list2 = await writeList(live, list1, at(5))
      const secondErase = { recordType: EnumErasedRecordType.COURIER, recordId: 'rider-r', erasedAt: at(4) }
      expect(parseErasedList(list2).records).toEqual([secondErase])

      // 4. That backup is restored: an active rider, and only the first erase is known.
      const restored = restoredFrom(backup)
      expect(await restored.world.requests.findErasedAt(secondErase)).toEqual(NOW)
      const before = JSON.stringify(restored.world.db.tables)
      const answer = await restored.eraseAgain.eraseAgain(parseErasedList(list2).records, at(6))
      expect(answer).toEqual({ ...NOTHING, left: [secondErase] })
      expect(JSON.stringify(restored.world.db.tables)).toBe(before)

      // 5. An admin deactivates them again, and erase again now does it.
      restored.world.db.get('courier', 'rider-r').deactivatedAt = at(7)
      const afterLeaving = await restored.eraseAgain.eraseAgain(parseErasedList(list2).records, at(8))
      expect(afterLeaving).toEqual({ ...NOTHING, erased: 1 })
      expect(restored.world.db.get('user', 'user-r')).toMatchObject({ email: null, password: null })
      expect(restored.world.db.has('chatThread', 'thread-r-back')).toBe(false)
    })

    test('a restaurant: left, not alreadyErased; erased once disabled in the restored copy, and to be asked for again', async () => {
      const live = requestWorld()
      live.db.add('user', {
        id: 'user-p',
        role: ['PARTNER'],
        email: 'taverna@example.gr',
        username: null,
        password: 'hash',
        apiKeyHash: 'secret-key-hash',
        apiKeyCreatedAt: at(-720),
        apiKeyRemovedByResetAt: null,
        credentialsChangedAt: null,
      })
      live.db.add('partner', {
        id: 'partner-r',
        name: 'Volos Taverna',
        logo: null,
        userId: 'user-p',
        pickupLocationId: 'restaurant-2',
        usualPrepMinutes: 15,
        busyExtraMinutes: null,
        pausedUntil: null,
        disabledAt: at(-720),
        disabledReason: 'Closed for winter',
        personalErasedAt: null,
        phoneNumber: '+302421099999',
        webhookUrl: 'https://taverna.example.gr/hook',
        createdAt: at(-720),
        updatedAt: at(-720),
      })

      // 1. The first erase, and the list written after it.
      const firstRequest = await openRequest(live, { partnerId: 'partner-r', confirmed: true })
      await live.service.erase(firstRequest, true, ADMIN, NOW)
      const list1 = await writeList(live, null, at(1))

      // 2. It is enabled again with a new email (row 297); the backup is taken while it works.
      jest.setSystemTime(at(2))
      const availability = new PartnerAvailabilityChangeRepository(live.db.prisma)
      const returned = await availability.enable('partner-r', EnumUserRole.ADMIN, ADMIN, at(2), 'taverna-back@example.gr')
      expect(returned).not.toBe('ERASED')
      expect(returned).not.toBe('NEEDS_EMAIL')
      live.db.get('partner', 'partner-r').phoneNumber = '+302421088888'
      live.db.add('savedCustomer', { id: 'sc-p-back', partnerId: 'partner-r', name: 'Anna', phone: '+306911111111' })
      const backup = structuredClone(live.db.tables)

      // 3. It is disabled, asks again and is erased again: the list now has the second erase's moment.
      jest.setSystemTime(at(4))
      live.db.get('partner', 'partner-r').disabledAt = at(3)
      const secondRequest = await openRequest(live, { partnerId: 'partner-r', confirmed: true })
      await live.service.erase(secondRequest, true, ADMIN, at(4))
      expect(live.db.has('savedCustomer', 'sc-p-back')).toBe(false)
      const list2 = await writeList(live, list1, at(5))
      const secondErase = { recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-r', erasedAt: at(4) }
      expect(parseErasedList(list2).records).toEqual([secondErase])

      // 4. That backup is restored: an open restaurant, and only the first erase is known.
      const restored = restoredFrom(backup)
      expect(await restored.world.requests.findErasedAt(secondErase)).toEqual(NOW)
      const before = JSON.stringify(restored.world.db.tables)
      const answer = await restored.eraseAgain.eraseAgain(parseErasedList(list2).records, at(6))
      expect(answer).toEqual({ ...NOTHING, left: [secondErase] })
      expect(JSON.stringify(restored.world.db.tables)).toBe(before)

      // 5. An admin disables it again, and erase again now does it. The copy forgot the second request, the one the
      //    later step needs, so an admin is told to open and run a new one (AC-28).
      restored.world.db.get('partner', 'partner-r').disabledAt = at(7)
      const afterLeaving = await restored.eraseAgain.eraseAgain(parseErasedList(list2).records, at(8))
      expect(afterLeaving).toEqual({ ...NOTHING, erased: 1, restaurantsToAskAgain: [secondErase] })
      expect(restored.world.db.get('partner', 'partner-r')).toMatchObject({ phoneNumber: null, webhookUrl: null })
      expect(restored.world.db.has('savedCustomer', 'sc-p-back')).toBe(false)
    })
  })
})
