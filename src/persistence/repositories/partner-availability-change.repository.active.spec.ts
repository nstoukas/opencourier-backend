import {
  EnumDataRequestActionKind,
  EnumDataRequestKind,
  EnumDataRequestOutcome,
  EnumDataRequestStatus,
  EnumErasedRecordType,
  EnumPartnerAvailabilityAction,
  EnumUserRole,
  Prisma,
} from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import {
  PartnerAvailabilityChangeData,
  PartnerAvailabilityChangeRepository,
} from './partner-availability-change.repository'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'

// Spec 0029, AC-10: Partner update and change row written in the same $transaction.
// AC-9: findLatest joins actor emails from User.
describe('PartnerAvailabilityChangeRepository (spec 0029, AC-9, AC-10)', () => {
  let repository: PartnerAvailabilityChangeRepository
  let mockPrisma: any

  const NOW = new Date('2026-11-09T12:00:00.000Z')

  const sampleLocationDbRow = {
    id: 'loc-1',
    addressLine1: null,
    addressLine2: null,
    city: 'Volos',
    state: 'Magnesia',
    street: 'Iasonos',
    zipCode: '38221',
    countryCode: 'GR',
    stateCode: 'Magnesia',
    houseNumber: '12',
    longitude: 22.944,
    latitude: 39.362,
    formattedAddress: 'Iasonos 12, Volos',
    createdAt: NOW,
    updatedAt: NOW,
  }

  const samplePartnerDbRow = {
    id: 'partner-1',
    name: 'To Steki',
    logo: null,
    phoneNumber: '+302421012345',
    webhookUrl: null,
    usualPrepMinutes: 15,
    busyExtraMinutes: 15,
    pausedUntil: null,
    disabledAt: null,
    disabledReason: null,
    userId: 'user-1',
    pickupLocationId: 'loc-1',
    createdAt: NOW,
    updatedAt: NOW,
    // Included relations (spec 0029, AC-10; spec 0037, AC-5)
    user: { email: 'kitchen@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
    pickupLocation: sampleLocationDbRow,
  }

  beforeEach(() => {
    mockPrisma = {
      $transaction: jest.fn(),
      partner: {
        update: jest.fn(),
      },
      partnerAvailabilityChange: {
        create: jest.fn(),
        findMany: jest.fn(),
      },
      user: {
        findMany: jest.fn(),
      },
    }

    repository = new PartnerAvailabilityChangeRepository(mockPrisma as unknown as PrismaService)
  })

  describe('applyChange (AC-10)', () => {
    test('executes partner update and change create in a single $transaction array and returns PartnerEntity', async () => {
      const partnerData = { busyExtraMinutes: 15 }
      const changeData: PartnerAvailabilityChangeData = {
        action: EnumPartnerAvailabilityAction.BUSY_ON,
        actorRole: EnumUserRole.PARTNER,
        actorUserId: 'user-1',
        extraMinutes: 15,
      }

      // $transaction receives an array of promises: [partner.update, partnerAvailabilityChange.create]
      mockPrisma.partner.update.mockReturnValue('partner-update-promise')
      mockPrisma.partnerAvailabilityChange.create.mockReturnValue('change-create-promise')
      mockPrisma.$transaction.mockResolvedValue([samplePartnerDbRow, { id: 'ch-1' }])

      const result = await repository.applyChange('partner-1', partnerData, changeData)

      expect(mockPrisma.partner.update).toHaveBeenCalledWith({
        where: { id: 'partner-1' },
        data: partnerData,
        include: { user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } }, pickupLocation: true },
      })
      expect(mockPrisma.partnerAvailabilityChange.create).toHaveBeenCalledWith({
        data: {
          ...changeData,
          partnerId: 'partner-1',
        },
      })
      expect(mockPrisma.$transaction).toHaveBeenCalledWith([
        'partner-update-promise',
        'change-create-promise',
      ])

      expect(result).toBeInstanceOf(PartnerEntity)
      expect(result.id).toBe('partner-1')
      expect(result.busyExtraMinutes).toBe(15)
      // Spec 0029, agy bug 1: update include hydrates userEmail and pickupLocation
      expect(result.userEmail).toBe('kitchen@volos.gr')
      // Row 162: userApiKeyRemovedByResetAt hydrated from user relation
      expect(result.userApiKeyRemovedByResetAt).toBeNull()
      expect(result.pickupLocation).toBeDefined()
      expect(result.pickupLocation?.id).toBe('loc-1')
      expect(result.pickupLocation?.formattedAddress).toBe('Iasonos 12, Volos')
    })

    test('Row 162: applyChange hydrates userApiKeyRemovedByResetAt when reset removed the key', async () => {
      const partnerData = { pausedUntil: new Date('2026-11-25T15:00:00Z') }
      const changeData = {
        action: EnumPartnerAvailabilityAction.PAUSED,
        actorUserId: 'user-1',
        actorRole: EnumUserRole.PARTNER,
      }
      const resetTime = new Date('2026-11-25T14:05:00Z')
      const rowWithReset = {
        ...samplePartnerDbRow,
        user: { email: 'kitchen@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: resetTime },
      }
      mockPrisma.partner.update.mockReturnValue('update-p')
      mockPrisma.partnerAvailabilityChange.create.mockReturnValue('create-p')
      mockPrisma.$transaction.mockResolvedValue([rowWithReset, { id: 'ch-2' }])

      const result = await repository.applyChange('partner-1', partnerData, changeData)

      expect(result.userApiKeyRemovedByResetAt).toEqual(resetTime)
    })
  })

  // Spec 0078 (AC-19, AC-20), row 296: enabling a restaurant locks the restaurant and no request before it,
  // refuses a fully erased one without writing anything, enables a disabled one with its name intact, settles any waiting
  // PARTNER erase record with its last ERASED action date, and closes every open erase request of theirs as WITHDRAWN.
  describe('enable (spec 0078, AC-19, AC-20, row 296, row 297)', () => {
    let tx: {
      $queryRaw: jest.Mock
      partner: { findUniqueOrThrow: jest.Mock; update: jest.Mock }
      user: { findUnique: jest.Mock; update: jest.Mock }
      partnerAvailabilityChange: { create: jest.Mock }
      erasedRecord: { findFirst: jest.Mock; update: jest.Mock; delete: jest.Mock; deleteMany: jest.Mock }
      dataRequest: { findMany: jest.Mock; updateMany: jest.Mock }
      dataRequestAction: { create: jest.Mock }
    }

    const lastErasedActionAt = new Date('2026-10-05T09:00:00.000Z')
    const waitingRecord = {
      id: 'er-partner-1',
      requestId: 'req-partner-1',
      createdAt: new Date('2026-10-02T09:00:00.000Z'),
      recordType: EnumErasedRecordType.PARTNER,
      recordId: 'partner-1',
      erasedAt: null,
      request: { actions: [{ createdAt: lastErasedActionAt }] },
    }

    const disabledPartnerRow = {
      ...samplePartnerDbRow,
      disabledAt: new Date('2026-10-01T10:00:00.000Z'),
      disabledReason: 'Closed for autumn',
      personalErasedAt: null,
    }

    beforeEach(() => {
      tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'partner-1' }]),
        partner: {
          findUniqueOrThrow: jest.fn().mockResolvedValue(disabledPartnerRow),
          update: jest.fn().mockResolvedValue({ ...disabledPartnerRow, disabledAt: null, disabledReason: null }),
        },
        // Default login still has an email and is a plain PARTNER user.
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'user-1',
            email: 'kitchen@volos.gr',
            role: [EnumUserRole.PARTNER],
          }),
          update: jest.fn().mockResolvedValue({ id: 'user-1', email: 'new@volos.gr' }),
        },
        partnerAvailabilityChange: { create: jest.fn().mockResolvedValue({ id: 'ch-enabled' }) },
        erasedRecord: {
          findFirst: jest.fn().mockResolvedValue(null),
          update: jest.fn().mockResolvedValue({}),
          delete: jest.fn(),
          deleteMany: jest.fn(),
        },
        dataRequest: {
          findMany: jest.fn().mockResolvedValue([]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        dataRequestAction: { create: jest.fn().mockResolvedValue({ id: 'act-closed' }) },
      }
      mockPrisma.$transaction.mockImplementation((work: (client: typeof tx) => unknown) => work(tx))
    })

    test('locks Partner first, and only then looks for what it asked to erase (matches the erase lock order)', async () => {
      tx.erasedRecord.findFirst.mockResolvedValue(waitingRecord)
      tx.dataRequest.findMany.mockResolvedValue([{ id: 'req-partner-1' }])

      await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW)

      const first = Prisma.sql(tx.$queryRaw.mock.calls[0][0], ...tx.$queryRaw.mock.calls[0].slice(1))
      expect(first.sql).toContain('FROM "Partner"')
      expect(first.sql).toContain('FOR UPDATE')
      expect(first.values).toEqual(['partner-1'])
      // Read before the lock, a request another admin runs meanwhile would be missed.
      const partnerLock = tx.$queryRaw.mock.invocationCallOrder[0] ?? Infinity
      for (const read of [tx.erasedRecord.findFirst, tx.dataRequest.findMany, tx.dataRequest.updateMany]) {
        expect(read).toHaveBeenCalled()
        expect(read.mock.invocationCallOrder[0]).toBeGreaterThan(partnerLock)
      }
    })

    test("returns 'ERASED' and writes or closes nothing when the restaurant's name was already erased", async () => {
      tx.erasedRecord.findFirst.mockResolvedValue(waitingRecord)
      tx.dataRequest.findMany.mockResolvedValue([{ id: 'req-partner-1' }])
      tx.partner.findUniqueOrThrow.mockResolvedValue({
        ...disabledPartnerRow,
        name: 'Πρώην κατάστημα',
        personalErasedAt: new Date('2026-10-15T02:40:00.000Z'),
      })

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW)

      expect(result).toBe('ERASED')
      // Locked FOR UPDATE before checking personalErasedAt.
      const partnerLock = tx.$queryRaw.mock.calls.map(([strings, ...values]) => Prisma.sql(strings, ...values))
      expect(partnerLock[partnerLock.length - 1]?.sql).toContain('FROM "Partner"')
      expect(partnerLock[partnerLock.length - 1]?.sql).toContain('FOR UPDATE')
      expect(partnerLock[partnerLock.length - 1]?.values).toEqual(['partner-1'])

      expect(tx.partner.update).not.toHaveBeenCalled()
      expect(tx.partnerAvailabilityChange.create).not.toHaveBeenCalled()
      expect(tx.erasedRecord.update).not.toHaveBeenCalled()
      expect(tx.dataRequest.updateMany).not.toHaveBeenCalled()
      expect(tx.dataRequestAction.create).not.toHaveBeenCalled()
    })

    test('enables a disabled restaurant that still has its name, records ENABLED, and locks or closes no request when nothing waits', async () => {
      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW)

      expect(result).toBeInstanceOf(PartnerEntity)
      expect((result as PartnerEntity).disabledAt).toBeNull()
      expect((result as PartnerEntity).disabledReason).toBeNull()
      expect((result as PartnerEntity).userEmail).toBe('kitchen@volos.gr')
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
      expect(tx.partner.update).toHaveBeenCalledWith({
        where: { id: 'partner-1' },
        data: { disabledAt: null, disabledReason: null },
        include: {
          user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
          pickupLocation: true,
        },
      })
      expect(tx.partnerAvailabilityChange.create).toHaveBeenCalledWith({
        data: {
          partnerId: 'partner-1',
          action: EnumPartnerAvailabilityAction.ENABLED,
          actorRole: EnumUserRole.ADMIN,
          actorUserId: 'admin-1',
        },
      })
      expect(tx.erasedRecord.update).not.toHaveBeenCalled()
      expect(tx.dataRequest.updateMany).not.toHaveBeenCalled()
      expect(tx.dataRequestAction.create).not.toHaveBeenCalled()
    })

    test('settles a waiting PARTNER erase record with its last ERASED action date and closes its open request as WITHDRAWN', async () => {
      tx.erasedRecord.findFirst.mockResolvedValue(waitingRecord)
      tx.dataRequest.findMany.mockResolvedValue([{ id: 'req-partner-1' }])

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW)

      expect(result).toBeInstanceOf(PartnerEntity)
      expect(tx.erasedRecord.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-1', erasedAt: null },
        })
      )
      expect(tx.erasedRecord.update).toHaveBeenCalledWith({
        where: { id: 'er-partner-1' },
        data: { erasedAt: lastErasedActionAt },
      })
      expect(tx.erasedRecord.delete).not.toHaveBeenCalled()
      expect(tx.erasedRecord.deleteMany).not.toHaveBeenCalled()
      // This restaurant's open erase requests, whichever they are, and no other kind.
      expect(tx.dataRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { partnerId: 'partner-1', kind: EnumDataRequestKind.ERASURE, status: EnumDataRequestStatus.OPEN },
        })
      )
      expect(tx.dataRequest.updateMany).toHaveBeenCalledTimes(1)
      expect(tx.dataRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 'req-partner-1', status: EnumDataRequestStatus.OPEN },
        data: {
          status: EnumDataRequestStatus.CLOSED,
          outcome: EnumDataRequestOutcome.WITHDRAWN,
          closedAt: NOW,
          closedByUserId: 'admin-1',
        },
      })
      expect(tx.dataRequestAction.create).toHaveBeenCalledTimes(1)
      expect(tx.dataRequestAction.create).toHaveBeenCalledWith({
        data: {
          requestId: 'req-partner-1',
          adminUserId: 'admin-1',
          action: EnumDataRequestActionKind.CLOSED,
          counts: { waiting: 0 },
        },
      })
    })

    test('when another admin closes the request meanwhile, settles the record and writes no CLOSED action', async () => {
      tx.erasedRecord.findFirst.mockResolvedValue(waitingRecord)
      tx.dataRequest.findMany.mockResolvedValue([{ id: 'req-partner-1' }])
      tx.dataRequest.updateMany.mockResolvedValue({ count: 0 })

      await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW)

      expect(tx.erasedRecord.update).toHaveBeenCalledWith({
        where: { id: 'er-partner-1' },
        data: { erasedAt: lastErasedActionAt },
      })
      expect(tx.dataRequest.updateMany).toHaveBeenCalledTimes(1)
      expect(tx.dataRequestAction.create).not.toHaveBeenCalled()
    })

    test('if another admin already enabled it, returns the partner without writing a second change, settling or closing anything', async () => {
      tx.erasedRecord.findFirst.mockResolvedValue(waitingRecord)
      tx.dataRequest.findMany.mockResolvedValue([{ id: 'req-partner-1' }])
      tx.partner.findUniqueOrThrow.mockResolvedValue({ ...samplePartnerDbRow, disabledAt: null, personalErasedAt: null })

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW)

      expect(result).toBeInstanceOf(PartnerEntity)
      expect(tx.partner.update).not.toHaveBeenCalled()
      expect(tx.partnerAvailabilityChange.create).not.toHaveBeenCalled()
      expect(tx.erasedRecord.update).not.toHaveBeenCalled()
      expect(tx.dataRequest.updateMany).not.toHaveBeenCalled()
      expect(tx.dataRequestAction.create).not.toHaveBeenCalled()
    })

    // Row 297 (a): a restaurant whose login was erased cannot be enabled without a new email.
    test("returns 'NEEDS_EMAIL' under the Partner lock and writes nothing when login has no email and no newEmail is given", async () => {
      tx.user.findUnique.mockResolvedValue({ id: 'user-1', email: null, role: [EnumUserRole.PARTNER] })
      tx.erasedRecord.findFirst.mockResolvedValue(waitingRecord)
      tx.dataRequest.findMany.mockResolvedValue([{ id: 'req-partner-1' }])

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW, null)

      expect(result).toBe('NEEDS_EMAIL')
      // Login is checked only after locking the Partner row FOR UPDATE.
      const partnerLock = tx.$queryRaw.mock.invocationCallOrder[0] ?? Infinity
      expect(tx.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        select: { id: true, email: true, role: true },
      })
      expect(tx.user.findUnique.mock.invocationCallOrder[0]).toBeGreaterThan(partnerLock)

      expect(tx.user.update).not.toHaveBeenCalled()
      expect(tx.partner.update).not.toHaveBeenCalled()
      expect(tx.partnerAvailabilityChange.create).not.toHaveBeenCalled()
      expect(tx.erasedRecord.update).not.toHaveBeenCalled()
      expect(tx.dataRequest.updateMany).not.toHaveBeenCalled()
      expect(tx.dataRequestAction.create).not.toHaveBeenCalled()
    })

    // Row 297 (b): saving the new email, clearing any password or API key made while there was no email, and setting
    // credentialsChangedAt all happen under the Partner lock in the same transaction as the enable.
    test('saves newEmail with credentialsChangedAt and clears password, username and API key in the same transaction under the Partner lock', async () => {
      tx.user.findUnique.mockResolvedValue({ id: 'user-1', email: null, role: [EnumUserRole.PARTNER] })
      tx.partner.update.mockResolvedValue({
        ...disabledPartnerRow,
        disabledAt: null,
        disabledReason: null,
        user: { email: 'back@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
      })

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW, 'back@volos.gr')

      expect(result).toBeInstanceOf(PartnerEntity)
      expect((result as PartnerEntity).userEmail).toBe('back@volos.gr')
      expect((result as PartnerEntity).userApiKeyCreatedAt).toBeNull()

      // Lock first, then update user before reading the updated user via partner.update.
      const partnerLockOrder = tx.$queryRaw.mock.invocationCallOrder[0] ?? Infinity
      const userUpdateOrder = tx.user.update.mock.invocationCallOrder[0] ?? -1
      const partnerUpdateOrder = tx.partner.update.mock.invocationCallOrder[0] ?? -1
      expect(userUpdateOrder).toBeGreaterThan(partnerLockOrder)
      expect(partnerUpdateOrder).toBeGreaterThan(userUpdateOrder)

      // Exact payload: clears password, username, apiKeyHash and apiKeyCreatedAt, sets email and credentialsChangedAt.
      expect(tx.user.update).toHaveBeenCalledTimes(1)
      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: {
          email: 'back@volos.gr',
          username: null,
          password: null,
          apiKeyHash: null,
          apiKeyCreatedAt: null,
          credentialsChangedAt: NOW,
        },
      })
      // Availability change record never stores an email.
      const changeCall = tx.partnerAvailabilityChange.create.mock.calls[0]?.[0]
      expect(JSON.stringify(changeCall)).not.toContain('back@volos.gr')
    })

    // Row 297 (d): a restaurant that still has its login is never touched even if a newEmail is passed.
    test('does not update user when login already has an email, even if newEmail is passed', async () => {
      tx.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'kitchen@volos.gr',
        role: [EnumUserRole.PARTNER],
      })

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW, 'ignored@volos.gr')

      expect(result).toBeInstanceOf(PartnerEntity)
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(tx.partner.update).toHaveBeenCalledTimes(1)
    })

    // Row 297 (d): a login that is also an admin's is never touched, with or without a newEmail.
    test.each([null, 'attempted@volos.gr'])(
      'leaves a login that also has the ADMIN role untouched and enables the restaurant (newEmail=%p)',
      async (newEmail) => {
        tx.user.findUnique.mockResolvedValue({
          id: 'user-admin-partner',
          email: null,
          role: [EnumUserRole.ADMIN, EnumUserRole.PARTNER],
        })

        const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW, newEmail)

        expect(result).toBeInstanceOf(PartnerEntity)
        expect(tx.user.update).not.toHaveBeenCalled()
        expect(tx.partner.update).toHaveBeenCalledTimes(1)
      }
    )

    // Row 297 (d): a restaurant with no login row at all (userId null) is enabled without looking up or updating User.
    test('enables a restaurant with no login at all (userId null) without touching User', async () => {
      tx.partner.findUniqueOrThrow.mockResolvedValue({
        ...disabledPartnerRow,
        userId: null,
        user: null,
      })
      tx.partner.update.mockResolvedValue({
        ...disabledPartnerRow,
        userId: null,
        user: null,
        disabledAt: null,
        disabledReason: null,
      })

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW, null)

      expect(result).toBeInstanceOf(PartnerEntity)
      expect(tx.user.findUnique).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(tx.partner.update).toHaveBeenCalledTimes(1)
    })

    // Row 297 (e): ERASED still wins even when newEmail is given and login has no email.
    test("returns 'ERASED' without touching User when personalErasedAt is set, even if newEmail is given", async () => {
      tx.partner.findUniqueOrThrow.mockResolvedValue({
        ...disabledPartnerRow,
        name: 'Πρώην κατάστημα',
        personalErasedAt: new Date('2026-10-15T02:40:00.000Z'),
        user: { email: null, apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
      })

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW, 'new@volos.gr')

      expect(result).toBe('ERASED')
      expect(tx.user.findUnique).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(tx.partner.update).not.toHaveBeenCalled()
    })

    // Row 297 (e): already enabled returns as is even when newEmail is passed, without touching User.
    test('returns an already-enabled restaurant as is without touching User even if newEmail is passed', async () => {
      tx.partner.findUniqueOrThrow.mockResolvedValue({
        ...samplePartnerDbRow,
        disabledAt: null,
        personalErasedAt: null,
        user: { email: null, apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
      })

      const result = await repository.enable('partner-1', EnumUserRole.ADMIN, 'admin-1', NOW, 'new@volos.gr')

      expect(result).toBeInstanceOf(PartnerEntity)
      expect(tx.user.findUnique).not.toHaveBeenCalled()
      expect(tx.user.update).not.toHaveBeenCalled()
      expect(tx.partner.update).not.toHaveBeenCalled()
    })
  })

  describe('findLatest (AC-9)', () => {
    test('queries changes ordered by createdAt desc and maps actorEmail from User', async () => {
      const rows = [
        {
          id: 'ch-1',
          partnerId: 'partner-1',
          action: EnumPartnerAvailabilityAction.PAUSED,
          actorRole: EnumUserRole.PARTNER,
          actorUserId: 'user-kitchen',
          extraMinutes: null,
          pausedUntil: new Date('2026-11-09T13:00:00.000Z'),
          reason: null,
          createdAt: new Date('2026-11-09T12:00:00.000Z'),
        },
        {
          id: 'ch-2',
          partnerId: 'partner-1',
          action: EnumPartnerAvailabilityAction.DISABLED,
          actorRole: EnumUserRole.ADMIN,
          actorUserId: 'user-admin',
          extraMinutes: null,
          pausedUntil: null,
          reason: 'Late payments',
          createdAt: new Date('2026-11-09T11:00:00.000Z'),
        },
        {
          id: 'ch-3',
          partnerId: 'partner-1',
          action: EnumPartnerAvailabilityAction.BUSY_ON,
          actorRole: EnumUserRole.PARTNER,
          actorUserId: 'user-unknown',
          extraMinutes: 10,
          pausedUntil: null,
          reason: null,
          createdAt: new Date('2026-11-09T10:00:00.000Z'),
        },
      ]

      mockPrisma.partnerAvailabilityChange.findMany.mockResolvedValue(rows)
      mockPrisma.user.findMany.mockResolvedValue([
        { id: 'user-kitchen', email: 'kitchen@volos.gr', displayName: null },
        // Row 268: an admin who set a display name.
        { id: 'user-admin', email: 'admin@opencourier.coop', displayName: 'Anna Admin' },
      ])

      const result = await repository.findLatest('partner-1', 50)

      expect(mockPrisma.partnerAvailabilityChange.findMany).toHaveBeenCalledWith({
        where: { partnerId: 'partner-1' },
        orderBy: { createdAt: 'desc' },
        take: 50,
      })

      // Unique user ids queried
      expect(mockPrisma.user.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['user-kitchen', 'user-admin', 'user-unknown'] } },
        // Row 268: with the display name, which the dashboard shows before the email.
        select: { id: true, email: true, displayName: true },
      })

      expect(result).toHaveLength(3)
      const [first, second, third] = result
      expect(first?.actorEmail).toBe('kitchen@volos.gr')
      expect(second?.actorEmail).toBe('admin@opencourier.coop')
      expect(third?.actorEmail).toBeNull() // When user not found in User table
      // Row 268: the acting admin's display name beside the email; null when not set or not found.
      expect(first?.actorName).toBeNull()
      expect(second?.actorName).toBe('Anna Admin')
      expect(third?.actorName).toBeNull()
    })
  })
})
