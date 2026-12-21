import { ConflictException, Logger } from '@nestjs/common'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { ACCOUNT_SENTENCES } from 'src/domains/courier/account-upkeep'
import { CourierAccountRepository } from 'src/persistence/repositories/courier-account.repository'
import { FormerPeopleErasureRepository } from 'src/persistence/repositories/former-people-erasure.repository'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { FormerPeopleEraserService } from './former-people-eraser.service'
import { addDelivery, FakeDatabase, Row } from './privacy-fixtures.spec'

const NOW = new Date('2026-12-16T02:40:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const CUTOFF = new Date('2021-12-16T02:40:00Z')
const OLD = new Date(CUTOFF.getTime() - DAY_MS)
const LATER = new Date(CUTOFF.getTime() + DAY_MS)

const RIDER_SECRETS = [
  'Nikos',
  'Pappas',
  '+306900000001',
  'nikos@example.gr',
  'nikos-login',
  'hash',
  'Maria',
  '+306900000002',
  'acct_1',
]

describe('people who left (spec 0078, AC-11, AC-19)', () => {
  let db: FakeDatabase
  let years: number
  let service: FormerPeopleEraserService
  let accounts: CourierAccountRepository

  beforeEach(() => {
    for (const level of ['log', 'error', 'warn'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    }
    years = 5
    db = new FakeDatabase()
    const prisma = db.prisma
    accounts = new CourierAccountRepository(prisma)
    service = new FormerPeopleEraserService(new FormerPeopleErasureRepository(prisma), {
      instanceConfig: { getRecordsRetentionYears: async () => years },
    } as unknown as ConfigDomainService)
  })

  afterEach(() => jest.restoreAllMocks())

  // A rider with everything the co-op can hold about them.
  const rider = (id: string, extra: Partial<Row> = {}, role: string[] = ['COURIER']) => {
    db.add('user', {
      id: `user-${id}`,
      email: 'nikos@example.gr',
      username: 'nikos-login',
      password: 'hash',
      role,
      language: 'el',
      credentialsChangedAt: null,
    })
    db.add('courierDevice', { id: `device-${id}`, courierId: id, token: 'push-token' })
    db.add('courierSetting', {
      id: `setting-${id}`,
      courierId: id,
      preferredAreas: ['Κέντρο'],
      foodPreferences: ['vegan'],
    })
    const edit = (field: string, oldValue: string, newValue: string) =>
      db.add('courierAccountChange', {
        id: `${id}-${field}`,
        courierId: id,
        kind: 'FIELD_EDITED',
        field,
        oldValue,
        newValue,
        reason: null,
        actorUserId: 'admin-1',
        createdAt: OLD,
      })
    edit('emergencyContactName', 'Maria', 'Maria Pappa')
    edit('emergencyContactPhone', '+306900000002', '+306900000003')
    edit('lastName', 'Papas', 'Pappas')
    return db.add('courier', {
      id,
      userId: `user-${id}`,
      firstName: 'Nikos',
      lastName: 'Pappas',
      phoneNumber: '+306900000001',
      emergencyContactName: 'Maria',
      emergencyContactPhone: '+306900000002',
      stripeAccountId: 'acct_1',
      status: 'OFFLINE',
      currentLocation: 'POINT(22.94 39.36)',
      currentLocationAt: NOW,
      createdAt: OLD,
      deactivatedAt: null,
      deactivatedByUserId: null,
      personalErasedAt: null,
      ...extra,
    })
  }

  describe('the day a rider is deactivated (AC-11)', () => {
    const leave = (id = 'r1') => accounts.deactivate(id, 'admin-1', 'left the co-op', NOW)

    test('emergency contact, push tokens, preferences and position go at once, and the past contacts with them', async () => {
      rider('r1')
      rider('r2')
      expect(await leave()).toMatchObject({ outcome: 'DONE' })

      expect(db.get('courier', 'r1')).toMatchObject({
        deactivatedAt: NOW,
        emergencyContactName: null,
        emergencyContactPhone: null,
        currentLocation: null,
        currentLocationAt: null,
      })
      expect(db.has('courierDevice', 'device-r1')).toBe(false)
      expect(db.has('courierSetting', 'setting-r1')).toBe(false)
      for (const field of ['emergencyContactName', 'emergencyContactPhone']) {
        // The row stays, with who and when: only its two values go.
        expect(db.get('courierAccountChange', `r1-${field}`)).toEqual({
          id: `r1-${field}`,
          courierId: 'r1',
          kind: 'FIELD_EDITED',
          field,
          oldValue: null,
          newValue: null,
          reason: null,
          actorUserId: 'admin-1',
          createdAt: OLD,
        })
      }
    })

    test('the name, the phone, the login and the other past edits stay for their own period', async () => {
      rider('r1')
      await leave()
      expect(db.get('courier', 'r1')).toMatchObject({
        firstName: 'Nikos',
        lastName: 'Pappas',
        phoneNumber: '+306900000001',
      })
      expect(db.get('user', 'user-r1')).toMatchObject({ email: 'nikos@example.gr', username: 'nikos-login' })
      expect(db.get('courierAccountChange', 'r1-lastName')).toMatchObject({ oldValue: 'Papas', newValue: 'Pappas' })
    })

    test('nobody else loses anything', async () => {
      rider('r1')
      rider('r2')
      const of = (id: string) => [
        { ...db.get('courier', id) },
        { ...db.get('courierDevice', `device-${id}`) },
        { ...db.get('courierSetting', `setting-${id}`) },
        { ...db.get('courierAccountChange', `${id}-emergencyContactName`) },
      ]
      const other = of('r2')
      await leave()
      expect(of('r2')).toEqual(other)
    })

    test('a rider who can not be deactivated, because of a job in hand, keeps everything', async () => {
      rider('r1')
      db.add('delivery', {
        id: 'd',
        courierId: 'r1',
        matchedCourierId: 'r1',
        status: 'ON_THE_WAY',
        deliveryQuoteId: null,
      })
      const all = JSON.stringify(db.tables)
      expect(await leave()).toEqual({ outcome: 'HOLDS_JOB' })
      expect(JSON.stringify(db.tables)).toBe(all)
    })

    test('a failure in the middle leaves the rider as they were, not half erased', async () => {
      rider('r1')
      const all = JSON.stringify(db.tables)
      db.failOn = (write) => write === 'courierAccountChange.updateMany'
      await expect(leave()).rejects.toThrow()
      expect(JSON.stringify(db.tables)).toBe(all)
    })

    test('a reactivated rider starts again from the default preferences', async () => {
      rider('r1')
      await leave()
      expect(await accounts.reactivate('r1', 'admin-1', null, NOW)).toMatchObject({ outcome: 'DONE' })
      const settings = (db.tables.courierSetting ?? []).filter((row) => row.courierId === 'r1')
      expect(settings).toHaveLength(1)
      // The database's defaults, which the write must leave alone.
      expect(settings[0]).toMatchObject({ preferredAreas: [], foodPreferences: [], deliverySpeed: 'REGULAR' })
      expect(db.get('courier', 'r1')).toMatchObject({ deactivatedAt: null, emergencyContactName: null })
    })

    // Row 296 (d): reactivating a rider who asked to be erased settles their waiting record with the last ERASED
    // action on that request (not today, and keeping the record) and closes the open request as WITHDRAWN;
    // an already dated record keeps its date, and its request, if still open, is closed too.
    test('reactivating settles a waiting erase record with its last ERASED action date, keeping the row, and closes the open request', async () => {
      const ranAt = new Date('2026-10-05T11:00:00Z')
      rider('r1')
      await leave()
      db.add('dataRequest', {
        id: 'req-r1',
        kind: 'ERASURE',
        courierId: 'r1',
        partnerId: null,
        status: 'OPEN',
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('dataRequestAction', { id: 'act-r1', requestId: 'req-r1', action: 'ERASED', createdAt: ranAt })
      db.add('erasedRecord', {
        id: 'er-r1',
        requestId: 'req-r1',
        recordType: 'COURIER',
        recordId: 'r1',
        erasedAt: null,
        createdAt: ranAt,
      })

      expect(await accounts.reactivate('r1', 'admin-1', null, NOW)).toMatchObject({ outcome: 'DONE' })

      expect(db.has('erasedRecord', 'er-r1')).toBe(true)
      expect(db.get('erasedRecord', 'er-r1').erasedAt).toEqual(ranAt)
      expect(db.get('erasedRecord', 'er-r1').erasedAt).not.toEqual(NOW)
      expect(db.get('dataRequest', 'req-r1')).toMatchObject({
        status: 'CLOSED',
        outcome: 'WITHDRAWN',
        closedByUserId: 'admin-1',
        closedAt: NOW,
      })
      const closedActions = (db.tables.dataRequestAction ?? []).filter(
        (action) => action.requestId === 'req-r1' && action.action === 'CLOSED'
      )
      expect(closedActions).toHaveLength(1)
      expect(closedActions[0]).toMatchObject({ adminUserId: 'admin-1', counts: { waiting: 0 } })
    })

    test('reactivating leaves an already dated erase record with its existing date, and still closes the open request', async () => {
      const existingDate = new Date('2026-08-10T09:00:00Z')
      rider('r1')
      await leave()
      db.add('dataRequest', {
        id: 'req-r1',
        kind: 'ERASURE',
        courierId: 'r1',
        partnerId: null,
        status: 'OPEN',
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('dataRequestAction', { id: 'act-r1', requestId: 'req-r1', action: 'ERASED', createdAt: OLD })
      db.add('erasedRecord', {
        id: 'er-r1',
        requestId: 'req-r1',
        recordType: 'COURIER',
        recordId: 'r1',
        erasedAt: existingDate,
        createdAt: existingDate,
      })

      expect(await accounts.reactivate('r1', 'admin-1', null, NOW)).toMatchObject({ outcome: 'DONE' })

      expect(db.get('erasedRecord', 'er-r1').erasedAt).toEqual(existingDate)
      // Every erase request still open is closed on a return, run or not (AC-19).
      expect(db.get('dataRequest', 'req-r1')).toMatchObject({
        status: 'CLOSED',
        outcome: 'WITHDRAWN',
        closedByUserId: 'admin-1',
        closedAt: NOW,
      })
    })
  })

  describe('5 years after a rider left (AC-11)', () => {
    test('the name, the phone and the login go; their pay and everything they did stay', async () => {
      rider('r1', { deactivatedAt: OLD })
      addDelivery(db, 'd1', OLD, { courierId: 'r1' })
      db.add('courierCompensation', { id: 'p1', courierId: 'r1', amount: 350 })
      const kept = JSON.stringify([
        db.tables.delivery,
        db.tables.deliveryQuote,
        db.tables.deliveryEvent,
        db.tables.courierCompensation,
      ])

      expect(await service.eraseDue(NOW)).toBe(1)

      expect(db.get('courier', 'r1')).toMatchObject({
        firstName: 'Πρώην διανομέας',
        lastName: '',
        phoneNumber: null,
        stripeAccountId: null,
        personalErasedAt: NOW,
        deactivatedAt: OLD,
      })
      expect(db.get('user', 'user-r1')).toMatchObject({ email: null, username: null, password: null })
      const about = JSON.stringify([
        db.tables.courier,
        db.tables.user,
        db.tables.courierAccountChange,
        db.tables.courierDevice,
        db.tables.courierSetting,
      ])
      for (const secret of [...RIDER_SECRETS, 'push-token', 'vegan']) expect(about).not.toContain(secret)
      expect(
        JSON.stringify([
          db.tables.delivery,
          db.tables.deliveryQuote,
          db.tables.deliveryEvent,
          db.tables.courierCompensation,
        ])
      ).toBe(kept)
    })

    test('one who left a day less than 5 years ago, and one who never left, are untouched', async () => {
      rider('late', { deactivatedAt: LATER })
      rider('active')
      const all = JSON.stringify(db.tables)
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(JSON.stringify(db.tables)).toBe(all)
      years = 4
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.get('courier', 'active').firstName).toBe('Nikos')
    })

    test('when the login has become an admin’s since, the login stays', async () => {
      rider('r1', { deactivatedAt: OLD }, ['COURIER', 'ADMIN'])
      const login = { ...db.get('user', 'user-r1') }
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.get('courier', 'r1').firstName).toBe('Πρώην διανομέας')
      expect(db.get('user', 'user-r1')).toEqual(login)
    })

    test('a request they made stops waiting; one about somebody else does not', async () => {
      rider('r1', { deactivatedAt: OLD })
      const record = (id: string, recordType: string, recordId: string) =>
        db.add('erasedRecord', { id, requestId: 'q', recordType, recordId, erasedAt: null })
      record('mine', 'COURIER', 'r1')
      record('other', 'COURIER', 'r2')
      record('same-id-other-kind', 'DELIVERY', 'r1')
      await service.eraseDue(NOW)
      expect(['mine', 'other', 'same-id-other-kind'].map((id) => db.get('erasedRecord', id).erasedAt)).toEqual([
        NOW,
        null,
        null,
      ])
    })

    test('an admin who reactivates the rider just before the erasing wins, and nothing is erased', async () => {
      rider('r1', { deactivatedAt: OLD })
      db.onLock = (table, id) => {
        if (table === 'Courier') db.get('courier', id).deactivatedAt = null
      }
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(db.get('courier', 'r1')).toMatchObject({ firstName: 'Nikos', personalErasedAt: null })
      expect(db.get('user', 'user-r1').email).toBe('nikos@example.gr')
    })

    test('can not be brought back: 409, and nothing is written', async () => {
      rider('r1', { deactivatedAt: OLD })
      await service.eraseDue(NOW)
      const all = JSON.stringify(db.tables)
      // The refusal comes before anything else of the service is used, so only its repository is given.
      const admin: CourierAccountService = Object.assign(Object.create(CourierAccountService.prototype), { accounts })
      const reactivation = admin.reactivate('r1', 'admin-1', 'came back')
      await expect(reactivation).rejects.toBeInstanceOf(ConflictException)
      await expect(reactivation).rejects.toThrow(ACCOUNT_SENTENCES.erased)
      expect(JSON.stringify(db.tables)).toBe(all)
    })

    test('one that fails is left whole, the next is erased, and the next night finishes', async () => {
      for (const id of ['r1', 'r2']) rider(id, { deactivatedAt: OLD })
      const whole = { ...db.get('courier', 'r1') }
      db.failOn = (write, where) => write === 'user.update' && where.id === 'user-r1'
      await expect(service.eraseDue(NOW)).rejects.toThrow('former riders')
      expect(db.get('courier', 'r1')).toEqual(whole)
      expect(db.get('courier', 'r2').firstName).toBe('Πρώην διανομέας')
      db.failOn = null
      expect(await service.eraseDue(NOW)).toBe(1)
    })
  })

  describe('a restaurant that asked to be erased, at the last step (AC-19)', () => {
    // A disabled restaurant with two ended orders, the newest made at `lastOrderAt`.
    const shop = (id: string, disabledAt: Date | null, lastOrderAt: Date, asked = true) => {
      db.add('partner', {
        id,
        name: 'Nosh',
        logo: 'nosh.png',
        phoneNumber: '2421000000',
        webhookUrl: 'https://nosh.example/hook',
        // Spec 0079: its signing secrets, current and previous, go with its address.
        webhookSecretEncrypted: 'v1:iv:tag:current-ciphertext',
        webhookSecretCreatedAt: new Date('2019-05-01T10:00:00Z'),
        webhookPreviousSecretEncrypted: 'v1:iv:tag:previous-ciphertext',
        webhookPreviousSecretUntil: new Date('2019-05-02T10:00:00Z'),
        disabledAt,
        disabledReason: 'closed for good',
        pickupLocationId: 'restaurant',
        personalErasedAt: null,
      })
      for (const [n, at] of [
        [1, new Date('2019-05-05T18:00:00Z')],
        [2, lastOrderAt],
      ] as const) {
        addDelivery(db, `${id}-${n}`, at, { partnerId: id, createdAt: at })
        Object.assign(db.get('deliveryQuote', `quote-${id}-${n}`), {
          partnerId: id,
          pickupName: 'Nosh',
          pickupPhoneNumber: '2421000000',
        })
      }
      db.add('partnerBill', { id: `bill-${id}`, partnerId: id, month: '2021-03', reference: 'A-1' })
      if (asked)
        db.add('erasedRecord', {
          id: `asked-${id}`,
          requestId: 'q',
          recordType: 'PARTNER',
          recordId: id,
          erasedAt: null,
        })
    }

    test('the name and the contacts go from it and from its orders; the pickup address, pay and bills stay', async () => {
      shop('p1', OLD, OLD)
      const order = { ...db.get('delivery', 'p1-1') }
      const quote = { ...db.get('deliveryQuote', 'quote-p1-1') }
      const still = JSON.stringify([db.tables.location, db.tables.deliveryEvent, db.tables.partnerBill])

      expect(await service.eraseDue(NOW)).toBe(1)

      expect(db.get('partner', 'p1')).toEqual({
        id: 'p1',
        name: 'Πρώην κατάστημα',
        logo: null,
        phoneNumber: null,
        webhookUrl: null,
        webhookSecretEncrypted: null,
        webhookSecretCreatedAt: null,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
        disabledAt: OLD,
        disabledReason: null,
        pickupLocationId: 'restaurant',
        personalErasedAt: NOW,
      })
      expect(db.get('delivery', 'p1-1')).toEqual({
        ...order,
        pickupBusinessName: 'Πρώην κατάστημα',
        pickupName: '',
        pickupPhoneNumber: '',
      })
      // Erasing changes no time, and `updatedAt` is the last thing that tells when an order ended.
      expect(db.get('delivery', 'p1-1').updatedAt).toEqual(order.updatedAt)
      expect(db.get('deliveryQuote', 'quote-p1-1')).toEqual({ ...quote, pickupName: '', pickupPhoneNumber: '' })
      expect(db.get('delivery', 'p1-2').pickupBusinessName).toBe('Πρώην κατάστημα')
      expect(JSON.stringify([db.tables.location, db.tables.deliveryEvent, db.tables.partnerBill])).toBe(still)
      expect(db.get('erasedRecord', 'asked-p1').erasedAt).toEqual(NOW)
    })

    test.each([
      ['never asked', OLD, OLD, false],
      ['was disabled less than 5 years ago', LATER, OLD, true],
      ['had an order less than 5 years ago, though disabled before', OLD, LATER, true],
      ['is open again', null, OLD, true],
    ])('one that %s is untouched', async (_why, disabledAt, lastOrderAt, asked) => {
      shop('p1', disabledAt, lastOrderAt, asked)
      const all = JSON.stringify(db.tables)
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(JSON.stringify(db.tables)).toBe(all)
    })

    test('the orders of another restaurant keep its name', async () => {
      shop('p1', OLD, OLD)
      shop('p2', null, OLD, false)
      await service.eraseDue(NOW)
      expect(db.get('partner', 'p2').name).toBe('Nosh')
      expect(['p2-1', 'p2-2'].map((id) => db.get('delivery', id).pickupBusinessName)).toEqual(['Nosh', 'Nosh'])
      expect(db.get('deliveryQuote', 'quote-p2-1').pickupName).toBe('Nosh')
    })

    test('a failure in the middle changes nothing of it', async () => {
      shop('p1', OLD, OLD)
      const all = JSON.stringify(db.tables)
      db.failOn = (write) => write === 'deliveryQuote.sql update'
      await expect(service.eraseDue(NOW)).rejects.toThrow('former restaurants')
      expect(JSON.stringify(db.tables)).toBe(all)
    })

    // Row 296 (e), operator decision 19 December: a restaurant that asked to be erased, came back (settling its
    // record), and left again later keeps its name unless it asks again.
    test('a restaurant that came back (record settled) and left again later keeps its name unless it asks again', async () => {
      shop('p1', OLD, OLD, true)
      // Settled when the restaurant was enabled again earlier (non-null erasedAt, name still intact).
      db.get('erasedRecord', 'asked-p1').erasedAt = new Date('2021-01-10T09:00:00Z')
      const all = JSON.stringify(db.tables)

      expect(await service.dryRun(NOW)).toEqual({ years: 5, riders: 0, restaurants: 0 })
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(JSON.stringify(db.tables)).toBe(all)
      expect(db.get('partner', 'p1').name).toBe('Nosh')
      expect(db.get('partner', 'p1').personalErasedAt).toBeNull()
    })

    // Row 296 (review): a password or an API key an admin made between the request and the yearly step goes once the
    // name goes; a login that is also an admin's stays untouched.
    test('clears a password and an API key an admin made after the request once the name goes, and ends every session', async () => {
      shop('p1', OLD, OLD, true)
      shop('p2', null, OLD, false)
      db.add('user', {
        id: 'user-p1',
        role: ['PARTNER'],
        email: null,
        username: null,
        password: 'password-made-after-request',
        apiKeyHash: 'key-hash-made-after-request',
        apiKeyCreatedAt: LATER,
        credentialsChangedAt: OLD,
      })
      db.get('partner', 'p1').userId = 'user-p1'
      db.add('user', {
        id: 'user-p2',
        role: ['PARTNER'],
        email: 'other@example.gr',
        username: 'other-shop',
        password: 'other-password',
        apiKeyHash: 'other-key-hash',
        apiKeyCreatedAt: OLD,
        credentialsChangedAt: OLD,
      })
      db.get('partner', 'p2').userId = 'user-p2'

      expect(await service.eraseDue(NOW)).toBe(1)

      expect(db.get('partner', 'p1')).toMatchObject({ name: 'Πρώην κατάστημα', personalErasedAt: NOW })
      expect(db.get('user', 'user-p1')).toMatchObject({
        email: null,
        username: null,
        password: null,
        apiKeyHash: null,
        apiKeyCreatedAt: null,
        // Agy's review, finding 3: a token issued before this moment is refused (spec 0013).
        credentialsChangedAt: NOW,
      })
      // Another restaurant's login is untouched.
      expect(db.get('user', 'user-p2')).toMatchObject({
        email: 'other@example.gr',
        username: 'other-shop',
        password: 'other-password',
        apiKeyHash: 'other-key-hash',
        apiKeyCreatedAt: OLD,
        credentialsChangedAt: OLD,
      })
    })

    test("leaves alone a restaurant login that is also an admin's while still erasing the restaurant's name", async () => {
      shop('p1', OLD, OLD, true)
      const adminLogin = db.add('user', {
        id: 'user-p1-admin',
        role: ['PARTNER', 'ADMIN'],
        email: 'admin-shop@coop.gr',
        username: 'admin-shop',
        password: 'admin-password-hash',
        apiKeyHash: 'admin-key-hash',
        apiKeyCreatedAt: OLD,
        credentialsChangedAt: OLD,
      })
      db.get('partner', 'p1').userId = 'user-p1-admin'
      const loginBefore = { ...adminLogin }

      expect(await service.eraseDue(NOW)).toBe(1)

      expect(db.get('partner', 'p1')).toMatchObject({ name: 'Πρώην κατάστημα', personalErasedAt: NOW })
      expect(db.get('user', 'user-p1-admin')).toEqual(loginBefore)
      // Not signed out either: no write to the login at all.
      expect(db.log).not.toContain('user.update')
    })

    // Row 296 (e): checked again under the Partner lock — if the waiting record is settled just before the lock
    // (e.g. an enable ran concurrently, even if disabled again), nothing is erased.
    test('re-checks under the Partner lock that the record is still waiting, and erases nothing if settled meanwhile', async () => {
      shop('p1', OLD, OLD, true)
      db.onLock = (table, id) => {
        if (table === 'Partner' && id === 'p1') {
          db.get('erasedRecord', 'asked-p1').erasedAt = new Date('2021-01-10T09:00:00Z')
        }
      }

      expect(await service.eraseDue(NOW)).toBe(0)
      expect(db.get('partner', 'p1').name).toBe('Nosh')
      expect(db.get('partner', 'p1').personalErasedAt).toBeNull()
      expect(db.get('delivery', 'p1-1').pickupBusinessName).toBe('Nosh')
    })
  })

  test('running it again changes nothing, and the dry run before it counted the same', async () => {
    rider('r1', { deactivatedAt: OLD })
    rider('r2', { deactivatedAt: LATER })
    const untouched = JSON.stringify(db.tables)
    expect(await service.dryRun(NOW)).toEqual({ years: 5, riders: 1, restaurants: 0 })
    expect(JSON.stringify(db.tables)).toBe(untouched)
    expect(await service.eraseDue(NOW)).toBe(1)
    const once = JSON.stringify(db.tables)
    expect(await service.eraseDue(new Date(NOW.getTime() + DAY_MS / 24))).toBe(0)
    expect(JSON.stringify(db.tables)).toBe(once)
  })
})
