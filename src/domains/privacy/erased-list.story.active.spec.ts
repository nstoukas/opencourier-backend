import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { addCustomer, ADMIN, NOW, openRequest, requestWorld, RequestWorld } from './data-request-fixtures.spec'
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

  test('a rider erased, come back, then backed up is not erased again by the second restore (B)', async () => {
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
    // A rider's record waits until the nightly step that erases the name too has marked it; here that has happened.
    for (const record of live.db.tables.erasedRecord ?? []) Object.assign(record, { erasedAt: NOW })
    const list = await writeList(live, null, new Date(NOW.getTime() + HOUR_MS))
    expect(keys(parseErasedList(list).records)).toContain('COURIER rider-r')

    // The rider comes back after the erase, and then the backup is made: it holds the erase and an active rider.
    Object.assign(live.db.get('courier', 'rider-r'), { deactivatedAt: null })
    Object.assign(live.db.get('user', 'user-r'), { email: 'nikos-new@example.gr' })
    const { world, eraseAgain } = restoredFrom(live.db.tables)

    const result = await eraseAgain.eraseAgain(parseErasedList(list).records, new Date(NOW.getTime() + 2 * HOUR_MS))

    expect(result.left).toEqual([])
    expect(result.alreadyErased).toBeGreaterThanOrEqual(1)
    expect(world.db.get('user', 'user-r').email).toBe('nikos-new@example.gr')
  })
})
