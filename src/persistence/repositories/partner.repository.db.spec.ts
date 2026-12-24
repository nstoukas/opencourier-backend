import { ConflictException, Logger } from '@nestjs/common'
import { EnumCountryCode, EnumErasedRecordType, EnumUserRole } from '@prisma/types'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { ERASED_PARTNER_VALUES } from 'src/domains/privacy/former-people'
import { codeForSentence } from 'src/localization/error-sentences'
import { PartnerAdminRestApiService } from 'src/rest-api/partner/admin/partner.admin.rest-api.service'
import { PartnerWebhookAdminService } from 'src/rest-api/partner/admin/partner-webhook.admin.service'
import { makeKey, secretService } from 'src/services/partner-webhooks/partner-webhook-fixtures.spec'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { freshDatabase } from '../test-database.spec'
import { addDataRequest, addLocation, addRestaurant, addUser, daysAgo, NOW } from '../test-rows.spec'
import { FormerPeopleErasureRepository } from './former-people-erasure.repository'
import { LocationRepository } from './location.repository'
import { PartnerRepository } from './partner.repository'

// Scope row 302 (spec 0078, AC-19): an admin's edit of a restaurant writes nothing when an erase lands between
// the read and the write, leaves no new pickup Location row and no log line behind, and answers 409 RESTAURANT_ERASED.
// Also exercises PartnerRepository.findManyPaginated's raw SQL search on a real Postgres (spec 0080, AC-10).

const NEW_PICKUP = {
  street: 'Ermou',
  houseNumber: '5',
  city: 'Volos',
  state: 'Magnesia',
  stateCode: 'Magnesia',
  zipCode: '38221',
  countryCode: EnumCountryCode.GR,
  latitude: 39.363,
  longitude: 22.945,
  formattedAddress: 'Ermou 5, Volos',
}

// Deferred promise so concurrent database work is ordered deterministically without any sleep().
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

// Polls pg_locks joined with pg_stat_activity for this test's database until a transaction blocks on a row lock.
// (A Postgres transactionid row-lock wait has pg_locks.database = NULL, so we filter by pg_stat_activity.datname.)
async function waitForLockWaiter(prisma: PrismaService, hasFinished: () => boolean): Promise<void> {
  for (let tries = 0; tries < 2000; tries++) {
    if (hasFinished()) throw new Error('Expected the edit write to wait for the open erase lock')
    const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting
      FROM pg_locks l
      JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()
    `
    if ((rows[0]?.waiting ?? 0) > 0) return
  }
  throw new Error('Timed out waiting for a transaction to block on a row lock')
}

// A disabled restaurant with a waiting erasure record, ready for FormerPeopleErasureRepository.eraseRestaurant.
async function seedErasableRestaurant(prisma: PrismaService) {
  const user = await addUser(prisma, {
    role: [EnumUserRole.PARTNER],
    email: 'taverna@volos.gr',
    password: 'hashed-password',
  })
  const pickup = await addLocation(prisma, {
    street: 'Iasonos',
    houseNumber: '12',
    city: 'Volos',
    state: 'Magnesia',
    zipCode: '38221',
    latitude: 39.362,
    longitude: 22.944,
    formattedAddress: 'Iasonos 12, Volos',
  })
  const partner = await addRestaurant(prisma, {
    name: 'Taverna Volos',
    phoneNumber: '+302421000000',
    userId: user.id,
    pickupLocationId: pickup.id,
    disabledAt: daysAgo(10),
    personalErasedAt: null,
  })
  // AC-19: only a restaurant with a waiting erasure record is erased by the nightly job.
  const request = await addDataRequest(prisma, { subjectKind: 'RESTAURANT', partnerId: partner.id })
  await prisma.erasedRecord.create({
    data: {
      requestId: request.id,
      recordType: EnumErasedRecordType.PARTNER,
      recordId: partner.id,
      erasedAt: null,
    },
  })
  return { partner, pickup, user }
}

describe('PartnerRepository on a real Postgres (row 302, spec 0078 AC-19, spec 0080)', () => {
  const database = freshDatabase()

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('update: happy path and erase race (row 302)', () => {
    test('saves fields and creates a new pickup Location row inside the transaction on an unerased restaurant', async () => {
      const { prisma } = database
      const { partner, pickup } = await seedErasableRestaurant(prisma)
      const repository = new PartnerRepository(prisma)

      const updated = await repository.update(
        partner.id,
        { name: 'Taverna Volos Renamed', phoneNumber: '+302421000099', usualPrepMinutes: 25 },
        NEW_PICKUP
      )

      expect(updated.name).toBe('Taverna Volos Renamed')
      expect(updated.phoneNumber).toBe('+302421000099')
      expect(updated.usualPrepMinutes).toBe(25)
      expect(updated.pickupLocationId).not.toBe(pickup.id)
      expect(updated.pickupLocation?.street).toBe('Ermou')
      // The old Location row stays untouched because orders and quotes may share it.
      const oldLocation = await prisma.location.findUniqueOrThrow({ where: { id: pickup.id } })
      expect(oldLocation.street).toBe('Iasonos')
      expect(await prisma.location.count()).toBe(2)
    })

    test('clauses (1) & (2): real erase landing between read and write answers 409 RESTAURANT_ERASED, writes nothing, leaves no new Location row and logs nothing', async () => {
      const { prisma } = database
      const { partner, pickup } = await seedErasableRestaurant(prisma)
      const locationCountBefore = await prisma.location.count()

      // Capture every log line emitted during the edit, including PartnerWebhookAdminService.
      const logged: string[] = []
      for (const level of ['log', 'warn', 'error'] as const) {
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation(((line: unknown) => void logged.push(String(line))) as never)
      }

      const partnerRepository = new PartnerRepository(prisma)
      const partnerDomainService = new PartnerDomainService(partnerRepository)
      const locationDomainService = new LocationDomainService(new LocationRepository(prisma))
      const webhookAdminService = new PartnerWebhookAdminService(
        {} as any,
        {} as any,
        secretService(makeKey()),
        {} as any
      )
      const adminService = new PartnerAdminRestApiService(
        partnerDomainService,
        locationDomainService,
        {} as any,
        {} as any,
        webhookAdminService
      )

      // Land the REAL nightly erase right after updateRestaurant reads the partner and prepares the write,
      // and right before PartnerRepository.update runs.
      const realUpdate = partnerDomainService.update.bind(partnerDomainService)
      let erasedBetweenReadAndWrite = false
      jest.spyOn(partnerDomainService, 'update').mockImplementation(async (id, data, newPickup) => {
        erasedBetweenReadAndWrite = await new FormerPeopleErasureRepository(prisma).eraseRestaurant(
          partner.id,
          daysAgo(1),
          NOW
        )
        return realUpdate(id, data, newPickup)
      })

      let caught: unknown
      try {
        await adminService.updateRestaurant(
          partner.id,
          {
            name: 'Typed Back Name',
            phoneNumber: '+302421999999',
            webhookUrl: 'https://restaurant.example/webhook',
            pickupAddress: {
              street: 'Ermou',
              houseNumber: '5',
              city: 'Volos',
              state: 'Magnesia',
              zipCode: '38221',
              countryCode: EnumCountryCode.GR,
              latitude: 39.363,
              longitude: 22.945,
            },
          },
          'admin-1'
        )
      } catch (error) {
        caught = error
      }

      expect(erasedBetweenReadAndWrite).toBe(true)
      expect(caught).toBeInstanceOf(ConflictException)
      expect((caught as ConflictException).getStatus()).toBe(409)
      expect((caught as ConflictException).message).toBe(RESTAURANT_ERASED_SENTENCE)
      expect(codeForSentence((caught as ConflictException).message)).toBe('RESTAURANT_ERASED')

      // Nothing the admin typed was saved on the erased restaurant.
      const stored = await prisma.partner.findUniqueOrThrow({ where: { id: partner.id } })
      expect(stored.name).toBe(ERASED_PARTNER_VALUES.name)
      expect(stored.phoneNumber).toBeNull()
      expect(stored.logo).toBeNull()
      expect(stored.webhookUrl).toBeNull()
      expect(stored.webhookSecretEncrypted).toBeNull()
      expect(stored.webhookSecretCreatedAt).toBeNull()
      expect(stored.pickupLocationId).toBe(pickup.id)
      expect(stored.personalErasedAt).toEqual(NOW)

      // Clause (2): the new pickup Location was undone with the transaction, and no log line was written.
      expect(await prisma.location.count()).toBe(locationCountBefore)
      expect(logged).toEqual([])
    })

    test('clause (1) & (2): PartnerRepository.update itself refuses an erased restaurant with 409 RESTAURANT_ERASED and rolls back newPickup', async () => {
      const { prisma } = database
      const { partner, pickup } = await seedErasableRestaurant(prisma)
      const erased = await new FormerPeopleErasureRepository(prisma).eraseRestaurant(partner.id, daysAgo(1), NOW)
      expect(erased).toBe(true)
      const locationCountBefore = await prisma.location.count()

      const repository = new PartnerRepository(prisma)
      const call = repository.update(
        partner.id,
        {
          name: 'Overwritten Name',
          phoneNumber: '+302421888888',
          webhookUrl: 'https://restaurant.example/hook',
          webhookSecretEncrypted: 'v1:iv:tag:cipher',
          webhookSecretCreatedAt: NOW,
        },
        NEW_PICKUP
      )

      await expect(call).rejects.toBeInstanceOf(ConflictException)
      await expect(call).rejects.toMatchObject({ status: 409, message: RESTAURANT_ERASED_SENTENCE })

      const stored = await prisma.partner.findUniqueOrThrow({ where: { id: partner.id } })
      expect(stored.name).toBe(ERASED_PARTNER_VALUES.name)
      expect(stored.phoneNumber).toBeNull()
      expect(stored.webhookUrl).toBeNull()
      expect(stored.webhookSecretEncrypted).toBeNull()
      expect(stored.pickupLocationId).toBe(pickup.id)
      // The transaction rolled back the Location row created inside update().
      expect(await prisma.location.count()).toBe(locationCountBefore)
    })

    test('waits while an erase transaction holds the restaurant row lock, then refuses with 409 RESTAURANT_ERASED once it commits', async () => {
      const { prisma } = database
      const { partner, pickup } = await seedErasableRestaurant(prisma)
      const locationCountBefore = await prisma.location.count()

      const eraseHoldsLock = deferred()
      const releaseErase = deferred()

      // Hold the same FOR UPDATE lock that FormerPeopleErasureRepository.eraseRestaurant takes, and mark erased.
      const eraseTx = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Partner" WHERE "id" = ${partner.id} FOR UPDATE`
        await tx.partner.update({
          where: { id: partner.id },
          data: { ...ERASED_PARTNER_VALUES, personalErasedAt: NOW },
        })
        eraseHoldsLock.resolve()
        await releaseErase.promise
      })

      await eraseHoldsLock.promise

      let editFinished = false
      const editPromise = new PartnerRepository(prisma)
        .update(partner.id, { name: 'Typed While Erasing' }, NEW_PICKUP)
        .finally(() => {
          editFinished = true
        })

      try {
        // Wait deterministically via pg_locks until PartnerRepository.update is blocked on the row lock.
        await waitForLockWaiter(prisma, () => editFinished)
        expect(editFinished).toBe(false)
      } finally {
        releaseErase.resolve()
        await eraseTx
      }

      await expect(editPromise).rejects.toBeInstanceOf(ConflictException)
      await expect(editPromise).rejects.toMatchObject({ status: 409, message: RESTAURANT_ERASED_SENTENCE })

      const stored = await prisma.partner.findUniqueOrThrow({ where: { id: partner.id } })
      expect(stored.name).toBe(ERASED_PARTNER_VALUES.name)
      expect(stored.pickupLocationId).toBe(pickup.id)
      expect(await prisma.location.count()).toBe(locationCountBefore)
    })
  })

  // Spec 0080 (AC-10): covers the one raw SQL call in PartnerRepository (matchingIds in findManyPaginated).
  describe('findManyPaginated raw SQL search (row 106, spec 0080)', () => {
    test('matches folded Greek accents across name, pickup address and email with AND semantics, and escapes LIKE wildcards', async () => {
      const { prisma } = database
      const user1 = await addUser(prisma, { role: [EnumUserRole.PARTNER], email: 'nosh@volos.gr' })
      const loc1 = await addLocation(prisma, { street: 'Ιάσονος', city: 'Βόλος', formattedAddress: 'Ιάσονος 12, Βόλος' })
      const nosh = await addRestaurant(prisma, { name: 'Νόσης 50% Grill', userId: user1.id, pickupLocationId: loc1.id })

      const user2 = await addUser(prisma, { role: [EnumUserRole.PARTNER], email: 'other@volos.gr' })
      const loc2 = await addLocation(prisma, { street: 'Ερμού', city: 'Βόλος', formattedAddress: 'Ερμού 5, Βόλος' })
      await addRestaurant(prisma, { name: 'Νόσης 500 Grill', userId: user2.id, pickupLocationId: loc2.id })

      const repository = new PartnerRepository(prisma)

      // Accents and final sigma folded across name + street: only nosh has both.
      const byNameAndStreet = await repository.findManyPaginated(1, 10, 'ΝΟΣΗΣ ιασονος')
      expect(byNameAndStreet.data.map((p) => p.id)).toEqual([nosh.id])

      // Email match.
      const byEmail = await repository.findManyPaginated(1, 10, 'NOSH@Volos.GR')
      expect(byEmail.data.map((p) => p.id)).toEqual([nosh.id])

      // Literal '%' must NOT act as a LIKE wildcard (otherwise '500' would also match '50%').
      const byPercent = await repository.findManyPaginated(1, 10, '50%')
      expect(byPercent.data.map((p) => p.id)).toEqual([nosh.id])
    })

    // Spec 0108 (AC-6): a dispatcher may not learn a login email by searching for it.
    test("a dispatcher's search matches the name and address but never the login email, an admin's matches it", async () => {
      const { prisma } = database
      const user = await addUser(prisma, { role: [EnumUserRole.PARTNER], email: 'secretbox@volos.gr' })
      const pickup = await addLocation(prisma, { street: 'Ιάσονος', city: 'Βόλος', formattedAddress: 'Ιάσονος 12, Βόλος' })
      const taverna = await addRestaurant(prisma, { name: 'Taverna', userId: user.id, pickupLocationId: pickup.id })
      const repository = new PartnerRepository(prisma)
      // The fourth argument is whether the login emails are searched too.
      const found = async (search: string, emails: boolean) =>
        (await repository.findManyPaginated(1, 10, search, emails)).data.map((p) => p.id)

      expect(await found('secretbox', true)).toEqual([taverna.id])
      expect(await found('secretbox', false)).toEqual([])
      expect(await found('secretbox@volos.gr', false)).toEqual([])
      expect(await found('taverna ιασονος', false)).toEqual([taverna.id])
    })
  })
})
